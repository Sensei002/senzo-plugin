import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as cheerio from 'cheerio'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES = path.join(ROOT, 'tests', 'fixtures')

// The app bundles cheerio-without-node-native; plain Node only has the
// published package, so the harness resolves that name to the real parser.
const HOST_MODULES = { 'cheerio-without-node-native': cheerio }

function fixture (name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8')
}

function loadProvider (id) {
  const source = fs.readFileSync(path.join(ROOT, 'providers', id + '.js'), 'utf8')
  const mod = { exports: {} }
  const run = new Function(
    'module', 'exports', 'require', 'globalThis', 'global', 'Buffer', 'process',
    '"use strict";\n' + source + '\n;return module.exports;'
  )
  run(mod, mod.exports, name => {
    if (HOST_MODULES[name]) return HOST_MODULES[name]
    throw new Error('Unexpected dependency in ' + id + ': ' + name)
  }, globalThis, globalThis, Buffer, process)
  assert.equal(typeof mod.exports.getStreams, 'function', id + ' must export getStreams')
  return mod.exports
}

function response (body, status = 200, headers = {}) {
  return new Response(body, { status, headers })
}

function json (value, status = 200) {
  return response(JSON.stringify(value), status, { 'content-type': 'application/json' })
}

function text (value, status = 200, headers = {}) {
  return response(value, status, { 'content-type': 'text/html; charset=utf-8', ...headers })
}

function media () {
  return response(Uint8Array.from([0x47, 0x00, 0x00, 0x00]), 206, {
    'content-type': 'video/mp2t',
    'content-range': 'bytes 0-3/12345678900'
  })
}

/**
 * Replace global fetch with a strict request router. Any request not explicitly
 * covered by a test fails instead of escaping to the public internet.
 */
async function withMockedFetch (handler, fn, settings = {}) {
  const oldFetch = globalThis.fetch
  const hadSettings = Object.prototype.hasOwnProperty.call(globalThis, 'SCRAPER_SETTINGS')
  const oldSettings = globalThis.SCRAPER_SETTINGS
  const hadCookies = Object.prototype.hasOwnProperty.call(globalThis, 'SCRAPER_COOKIES')
  const oldCookies = globalThis.SCRAPER_COOKIES
  const requests = []

  globalThis.SCRAPER_SETTINGS = settings
  globalThis.SCRAPER_COOKIES = {}
  globalThis.fetch = async (input, options = {}) => {
    const rawUrl = typeof input === 'string' ? input : input.url
    const url = new URL(rawUrl)
    requests.push({ url, options })
    const result = await handler(url, options, requests)
    if (!(result instanceof Response)) {
      throw new Error('Mock did not return a Response for ' + url.href)
    }
    return result
  }

  try {
    return await fn(requests)
  } finally {
    globalThis.fetch = oldFetch
    if (hadSettings) globalThis.SCRAPER_SETTINGS = oldSettings
    else delete globalThis.SCRAPER_SETTINGS
    if (hadCookies) globalThis.SCRAPER_COOKIES = oldCookies
    else delete globalThis.SCRAPER_COOKIES
  }
}

function tmdbResponse (kind, title, date, imdbId = 'tt0816692') {
  return {
    title: kind === 'movie' ? title : undefined,
    name: kind === 'tv' ? title : undefined,
    original_title: kind === 'movie' ? title : undefined,
    original_name: kind === 'tv' ? title : undefined,
    release_date: kind === 'movie' ? date : undefined,
    first_air_date: kind === 'tv' ? date : undefined,
    imdb_id: imdbId,
    external_ids: { imdb_id: imdbId }
  }
}

test('NovaHD getStreams executes the TV source API flow and returns normalized HLS rows', async () => {
  await withMockedFetch(async (url, options) => {
    if (url.hostname === 'novahd.cc' && url.pathname === '/api/play/premium') {
      assert.equal(options.method, 'POST')
      const body = JSON.parse(options.body)
      assert.equal(body.type, 'show')
      assert.equal(body.tmdbId, 1396)
      assert.equal(body.season, 1)
      assert.equal(body.episode, 3)
      return json({ servable: false, reason: 'not_held' })
    }
    if (url.hostname === 'novahd.cc' && url.pathname === '/api/sources') {
      assert.equal(url.searchParams.get('type'), 'show')
      assert.equal(url.searchParams.get('tmdbId'), '1396')
      assert.equal(url.searchParams.get('season'), '1')
      assert.equal(url.searchParams.get('episode'), '3')
      return json({
        sources: [{
          provider: 'Rive',
          name: 'Hindi',
          language: 'Hindi',
          quality: '1080p',
          type: 'hls',
          url: 'https://media.example.invalid/novahd/breaking-bad.m3u8'
        }],
        subtitles: [{
          url: 'https://media.example.invalid/subtitles/breaking-bad-en.vtt',
          language: 'English',
          label: 'English'
        }]
      })
    }
    throw new Error('Unexpected NovaHD request: ' + url.href)
  }, async requests => {
    const provider = loadProvider('novahd')
    const rows = await provider.getStreams(1396, 'tv', 1, 3)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].provider, 'NovaHD')
    assert.equal(rows[0].quality, '1080p')
    assert.equal(rows[0].language, 'hi')
    assert.match(rows[0].title, /1080P/)
    assert.equal(rows[0].format, 'hls')
    assert.equal(rows[0].subtitles[0].lang, 'en')
    assert.equal(requests.length, 2)
  }, { verify: false, maxServers: 8 })
})


test('NovaHD getStreams verifies a successful premium master and returns it for alternate audio tracks', async () => {
  const masterUrl = 'https://media.example.invalid/novahd/premium-master.m3u8'
  await withMockedFetch(async (url, options) => {
    if (url.hostname === 'novahd.cc' && url.pathname === '/api/play/premium') {
      const body = JSON.parse(options.body)
      assert.equal(body.type, 'movie')
      assert.equal(body.tmdbId, 157336)
      return json({
        servable: true,
        manifestUrl: masterUrl,
        runtimeSec: 7200,
        codec: 'hevc',
        sourceTier: 'premium'
      })
    }
    if (url.hostname === 'media.example.invalid' && url.pathname === '/novahd/premium-master.m3u8') {
      assert.equal(options.headers.Range, 'bytes=0-65535')
      return text(fixture('novahd/master.m3u8'), 200, {
        'content-type': 'application/vnd.apple.mpegurl'
      })
    }
    if (url.hostname === 'novahd.cc' && url.pathname === '/api/sources') {
      return json({ sources: [], subtitles: [] })
    }
    throw new Error('Unexpected NovaHD premium request: ' + url.href)
  }, async requests => {
    const provider = loadProvider('novahd')
    const rows = await provider.getStreams(157336, 'movie')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].url, masterUrl)
    assert.equal(rows[0].quality, '1080p')
    assert.equal(rows[0].format, 'hls')
    assert.match(rows[0].title, /HEVC/)
    assert.match(rows[0].title, /audio/)
    assert.equal(requests.length, 3)
  }, { maxQualities: 3 })
})

test('4KHDHub getStreams follows TMDB, search, release, gateway, host and file-probe hops', async () => {
  await withMockedFetch(async url => {
    if (url.hostname === 'raw.githubusercontent.com') {
      return json({ '4khdhub': 'https://4khdhub.one' })
    }
    if (url.hostname === 'api.themoviedb.org') {
      return json(tmdbResponse('movie', 'Interstellar', '2014-11-07'))
    }
    if (url.hostname === '4khdhub.one' && url.pathname === '/') {
      return text('<a class="movie-card" href="/interstellar"><div class="movie-card-format">Movies</div><div class="movie-card-meta">2014</div><div class="movie-card-title">Interstellar</div></a>')
    }
    if (url.hostname === '4khdhub.one' && url.pathname.replace(/\/$/, '') === '/interstellar') {
      return text(fixture('4khdhub/release-blocks.html'))
    }
    if (url.hostname === 'greenmotors.cc' || url.hostname === 'greenmotors.club') {
      return text(fixture('4khdhub/gateway.html'))
    }
    if (url.hostname === 'hubcloud.example') {
      return text("<script>var url = 'https://gamerxyt.com/hubcloud.php?host=hubcloud&id=abc&token=def';</script>")
    }
    if (url.hostname === 'gamerxyt.com') {
      return text('<a href="https://r2.dev/interstellar-4k.mkv">Download</a>')
    }
    if (url.hostname === 'r2.dev') return media()
    throw new Error('Unexpected 4KHDHub request: ' + url.href)
  }, async requests => {
    const provider = loadProvider('4khdhub')
    const rows = await provider.getStreams(157336, 'movie')
    assert.ok(rows.length >= 1, 'the mocked gateway chain should produce a playable row')
    assert.ok(rows.some(row => /2160p/.test(row.quality)))
    assert.ok(rows.every(row => /4KHDHub/.test(row.name)))
    assert.ok(requests.some(r => r.url.hostname === 'api.themoviedb.org'))
    assert.ok(requests.some(r => r.url.hostname === 'raw.githubusercontent.com'))
    assert.ok(requests.some(r => r.url.hostname === 'greenmotors.cc'))
    assert.ok(requests.some(r => r.url.hostname === 'hubcloud.example'))
    assert.ok(requests.some(r => r.url.hostname === 'gamerxyt.com'))
    assert.ok(requests.some(r => r.url.hostname === 'gamerxyt.com'))
    assert.ok(rows.some(row => row.url === 'https://r2.dev/interstellar-4k.mkv'), 'the row should carry the file URL')
    assert.ok(requests.some(r => r.url.searchParams.get('s') === 'Interstellar 2014'))
    assert.deepEqual(await provider.getStreams(157336, 'tv', 1, 1), [])
  })
})

test('CTGMovies getStreams resolves TMDB movie and TV records into playable rows', async () => {
  await withMockedFetch(async url => {
    if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/movie/157336') {
      return json(tmdbResponse('movie', 'Interstellar', '2014-11-07'))
    }
    if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/tv/1396') {
      return json(tmdbResponse('tv', 'Breaking Bad', '2008-01-20', 'tt0903747'))
    }
    if (url.hostname === 'ctgmovies.com' && url.pathname === '/api/v1/movies') {
      return text(fixture('ctgmovies/search-results.json'), 200, { 'content-type': 'application/json' })
    }
    if (url.hostname === 'ctgmovies.com' && url.pathname === '/api/v1/movies/interstellar') {
      return text(fixture('ctgmovies/movie-record.json'), 200, { 'content-type': 'application/json' })
    }
    if (url.hostname === 'ctgmovies.com' && url.pathname === '/api/v1/tv') {
      return json([{ id: 'breaking-bad', name: 'Breaking Bad', year: '2008' }])
    }
    if (url.hostname === 'ctgmovies.com' && url.pathname === '/api/v1/tv/breaking-bad') {
      return text(fixture('ctgmovies/series-record.json'), 200, { 'content-type': 'application/json' })
    }
    if (url.hostname === 'files.example.invalid') return media()
    throw new Error('Unexpected CTGMovies request: ' + url.href)
  }, async requests => {
    const provider = loadProvider('ctgmovies')
    const movieRows = await provider.getStreams(157336, 'movie')
    assert.equal(movieRows.length, 4)
    assert.equal(movieRows[0].quality, '4k')
    assert.ok(movieRows.every(row => row.provider === 'CTGMovies'))
    assert.equal(movieRows.some(row => row.url.includes('moved.mp4')), false)

    const episodeRows = await provider.getStreams(1396, 'tv', 1, 3)
    assert.equal(episodeRows.length, 2)
    assert.ok(episodeRows.every(row => row.url.includes('s01e03')))
    assert.ok(requests.some(r => r.url.pathname === '/api/v1/tv/breaking-bad'))
  })
})

test('DesiFlix getStreams resolves IMDb manifests and verifies movie and episode files', async () => {
  await withMockedFetch(async url => {
    if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/movie/157336') {
      return json(tmdbResponse('movie', 'Interstellar', '2014-11-07'))
    }
    if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/tv/1396') {
      return json(tmdbResponse('tv', 'Breaking Bad', '2008-01-20', 'tt0903747'))
    }
    if (url.hostname === 'manifest.desitvhub.eu.org' &&
        (url.pathname === '/stream/movie/tt0816692.json' ||
         url.pathname === '/stream/series/tt0903747:1:3.json')) {
      return text(fixture('desiflix/streams.json'), 200, { 'content-type': 'application/json' })
    }
    if (url.hostname === 'cdn.example.invalid') return media()
    throw new Error('Unexpected DesiFlix request: ' + url.href)
  }, async requests => {
    const provider = loadProvider('desiflix')
    const movieRows = await provider.getStreams(157336, 'movie')
    assert.equal(movieRows.length, 2)
    assert.deepEqual(movieRows.map(row => row.quality), ['1080p', '720p'])
    assert.ok(movieRows.every(row => row.provider === 'DesiFlix'))

    const episodeRows = await provider.getStreams(1396, 'tv', 1, 3)
    assert.equal(episodeRows.length, 2)
    assert.ok(episodeRows.every(row => row.provider === 'DesiFlix'))
    assert.ok(requests.some(r => r.url.pathname === '/stream/series/tt0903747:1:3.json'))
    assert.ok(requests.filter(r => r.url.hostname === 'cdn.example.invalid').length >= 4)
  })
})

test('Cno getStreams resolves the catalog and validates the dedicated movie and TV HLS ladders', async () => {
  await withMockedFetch(async url => {
    if (url.hostname === 'beta.cno.to' && url.pathname === '/screen-api/movie/157336') {
      return json({ imdbId: 'tt0816692', title: 'Interstellar', year: '2014' })
    }
    if (url.hostname === 'beta.cno.to' && url.pathname === '/screen-api/tv/1396') {
      return json({ imdbId: 'tt0903747', title: 'Breaking Bad', year: '2008' })
    }
    if (url.hostname === 'fli.cx' && url.pathname === '/api/sources/tt0816692') {
      return json({ sources: JSON.parse(fixture('cno/sources.json')) })
    }
    if (url.hostname === 'fli.cx' && url.pathname === '/api/sources/tt0903747') {
      assert.equal(url.searchParams.get('s'), '1')
      assert.equal(url.searchParams.get('e'), '3')
      return json({ sources: JSON.parse(fixture('cno/sources.json')) })
    }
    if (url.hostname === 'media.example.invalid' && url.pathname === '/own/master.m3u8') {
      return text(fixture('cno/master.m3u8'), 200, { 'content-type': 'application/vnd.apple.mpegurl' })
    }
    if (url.hostname === 'media.example.invalid' && url.pathname === '/2160/index.m3u8') {
      return text(fixture('cno/variant.m3u8'), 200, { 'content-type': 'application/vnd.apple.mpegurl' })
    }
    throw new Error('Unexpected Cno request: ' + url.href)
  }, async requests => {
    const provider = loadProvider('cno')
    const movieRows = await provider.getStreams(157336, 'movie')
    assert.equal(movieRows.length, 1)
    assert.equal(movieRows[0].quality, '4k')
    assert.equal(movieRows[0].provider, 'Cno')
    assert.match(movieRows[0].title, /2160\/1080\/720/)

    const episodeRows = await provider.getStreams(1396, 'tv', 1, 3)
    assert.equal(episodeRows.length, 1)
    assert.equal(episodeRows[0].quality, '4k')
    assert.ok(requests.some(r => r.url.pathname === '/screen-api/tv/1396'))
    assert.ok(requests.some(r => r.url.pathname === '/api/sources/tt0903747' && r.url.search === '?s=1&e=3'))
  }, { budget: 2500 })
})

test('VixSrc getStreams resolves movie and episode embeds and validates the top variant', async () => {
  await withMockedFetch(async url => {
    if (url.hostname === 'vixsrc.to' && url.pathname === '/api/movie/157336') {
      return json({ src: 'https://vixsrc.to/embed/interstellar' })
    }
    if (url.hostname === 'vixsrc.to' && url.pathname === '/api/tv/1396/1/3') {
      return json({ src: 'https://vixsrc.to/embed/breaking-bad-s01e03' })
    }
    if (url.hostname === 'vixsrc.to' && url.pathname.startsWith('/embed/')) {
      return text("const player = { 'token': 'fixture-token', 'expires': '1700000000', url: 'https://vixsrc.to/playlist/fixture' }")
    }
    if (url.hostname === 'vixsrc.to' && url.pathname === '/playlist/fixture.m3u8') {
      return text(fixture('vixsrc/master.m3u8'), 200, { 'content-type': 'application/vnd.apple.mpegurl' })
    }
    if (url.hostname === 'vixsrc.to' && url.pathname === '/playlist/4k.m3u8') {
      return text(fixture('cno/variant.m3u8'), 200, { 'content-type': 'application/vnd.apple.mpegurl' })
    }
    throw new Error('Unexpected VixSrc request: ' + url.href)
  }, async requests => {
    const provider = loadProvider('vixsrc')
    const movieRows = await provider.getStreams(157336, 'movie')
    assert.equal(movieRows.length, 1)
    assert.equal(movieRows[0].quality, '4k')
    assert.equal(movieRows[0].provider, 'VixSrc')
    assert.match(movieRows[0].url, /fixture-token/)
    const episodeRows = await provider.getStreams(1396, 'tv', 1, 3)
    assert.equal(episodeRows.length, 1)
    assert.equal(episodeRows[0].quality, '4k')
    assert.ok(requests.some(r => r.url.pathname === '/api/tv/1396/1/3'))
    assert.equal(requests.filter(r => r.url.pathname === '/playlist/4k.m3u8').length, 2)
  })
})

test('HollyMovieHD getStreams executes the cookie-backed movie and episode player flow', async () => {
  const postHtml = '<html><head><title>Fixture Player</title></head><body data-streamkey="fixture-key" data-wpnonce="fixture-nonce">tt0816692</body></html>'
  const seriesHtml = '<a href="/episode/breaking-bad-episode-3/">Episode 3</a>'
  await withMockedFetch(async (url, options) => {
    if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/movie/550') {
      return json(tmdbResponse('movie', 'Interstellar', '2014-11-07'))
    }
    if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/tv/1396') {
      return json(tmdbResponse('tv', 'Breaking Bad', '2008-01-20', 'tt0903747'))
    }
    if (url.hostname === 'hollymoviehd.cc' && url.pathname === '/interstellar-2014/') {
      assert.match(options.headers.Cookie, /holly-cookie=fixture/)
      return text(postHtml)
    }
    if (url.hostname === 'hollymoviehd.cc' && url.pathname === '/series/breaking-bad-season-1/') {
      return text(seriesHtml)
    }
    if (url.hostname === 'hollymoviehd.cc' && url.pathname === '/episode/breaking-bad-episode-3/') {
      return text(postHtml)
    }
    if (url.hostname === 'hollymoviehd.cc' && url.pathname === '/wp-admin/admin-ajax.php') {
      assert.match(options.body, /streamkey=fixture-key/)
      return text(fixture('hollymoviehd/player.json'), 200, { 'content-type': 'application/json' })
    }
    if (url.hostname === 'goodstream.cc' && url.pathname.startsWith('/embed/')) {
      const id = url.pathname.split('/').filter(Boolean)[1]
      assert.match(options.headers.Cookie, /stream-cookie=fixture/)
      return json({ sources: [{ file: '/streamsvr/' + id + '/master.m3u8', type: 'hls' }] })
    }
    if (url.hostname === 'goodstream.cc' && url.pathname.includes('/streamsvr/')) {
      return text(fixture('hollymoviehd/playlist.m3u8'), 200, { 'content-type': 'application/vnd.apple.mpegurl' })
    }
    throw new Error('Unexpected HollyMovieHD request: ' + url.href)
  }, async requests => {
    const provider = loadProvider('hollymoviehd')
    const movieRows = await provider.getStreams(550, 'movie')
    assert.ok(movieRows.length >= 2)
    assert.ok(movieRows.every(row => row.url && !row.browserUrl && row.format === 'hls'))
    const movieMediaRows = movieRows
    assert.ok(movieMediaRows.some(row => row.quality === '1080p'))
    assert.ok(movieMediaRows.some(row => row.quality === '720p'))
    assert.ok(movieRows.every(row => row.provider === 'HollyMovieHD'))
    assert.ok(movieMediaRows.every(row => row.headers.Cookie === 'stream-cookie=fixture'))

    const episodeRows = await provider.getStreams(1396, 'tv', 1, 3)
    assert.ok(episodeRows.length >= 2)
    assert.ok(episodeRows.every(row => row.url && !row.browserUrl && row.format === 'hls'))
    assert.ok(episodeRows.every(row => row.provider === 'HollyMovieHD'))
    assert.ok(requests.some(r => r.url.pathname === '/episode/breaking-bad-episode-3/'))
    assert.ok(requests.filter(r => r.url.pathname === '/wp-admin/admin-ajax.php').length >= 2)
  }, {
    cookies: 'holly-cookie=fixture',
    streamCookies: 'stream-cookie=fixture',
    userAgent: 'Senzo-Fixture-Agent',
    budget: 3000
  })
})

test('HollyMovieHD attempts the complete movie flow without cookies', async () => {
  const postHtml = '<html><head><title>Fixture Player</title></head><body data-streamkey="fixture-key" data-wpnonce="fixture-nonce">tt0816692</body></html>'
  await withMockedFetch(async (url, options) => {
    if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/movie/550') {
      return json(tmdbResponse('movie', 'Interstellar', '2014-11-07'))
    }
    if (url.hostname === 'hollymoviehd.cc' && url.pathname === '/interstellar-2014/') {
      assert.equal(options.headers.Cookie, undefined)
      return text(postHtml)
    }
    if (url.hostname === 'hollymoviehd.cc' && url.pathname === '/wp-admin/admin-ajax.php') {
      assert.equal(options.headers.Cookie, undefined)
      return text(fixture('hollymoviehd/player.json'), 200, { 'content-type': 'application/json' })
    }
    if (url.hostname === 'goodstream.cc' && url.pathname.startsWith('/embed/')) {
      assert.equal(options.headers.Cookie, undefined)
      const id = url.pathname.split('/').filter(Boolean)[1]
      return json({ sources: [{ file: '/streamsvr/' + id + '/master.m3u8', type: 'hls' }] })
    }
    if (url.hostname === 'goodstream.cc' && url.pathname.includes('/streamsvr/')) {
      assert.equal(options.headers.Cookie, undefined)
      return text(fixture('hollymoviehd/playlist.m3u8'), 200, { 'content-type': 'application/vnd.apple.mpegurl' })
    }
    throw new Error('Unexpected cookie-free HollyMovieHD request: ' + url.href)
  }, async requests => {
    const provider = loadProvider('hollymoviehd')
    const rows = await provider.getStreams(550, 'movie')
    assert.ok(rows.length >= 2)
    assert.ok(rows.every(row => row.url && !row.browserUrl && row.format === 'hls'))
    assert.ok(rows.every(row => row.provider === 'HollyMovieHD'))
    assert.ok(rows.filter(row => row.url).every(row => !row.headers.Cookie))
    assert.ok(requests.some(r => r.url.hostname === 'hollymoviehd.cc'))
    assert.ok(requests.some(r => r.url.hostname === 'goodstream.cc'))
  }, { budget: 3000 })
})

test('all seven getStreams pipelines fail closed when upstream services are unavailable', async () => {
  const cases = [
    ['novahd', provider => provider.getStreams(1396, 'tv', 1, 3), { verify: false }],
    ['4khdhub', provider => provider.getStreams(157336, 'movie'), {}],
    ['ctgmovies', provider => provider.getStreams(157336, 'movie'), {}],
    ['desiflix', provider => provider.getStreams(157336, 'movie'), {}],
    ['cno', provider => provider.getStreams(157336, 'tv', 1, 3), { budget: 2000 }],
    ['vixsrc', provider => provider.getStreams(157336, 'movie'), { budget: 2000 }],
    ['hollymoviehd', provider => provider.getStreams(157336, 'movie'), { budget: 2000 }]
  ]

  for (const [id, invoke, settings] of cases) {
    await withMockedFetch(async () => text('upstream unavailable', 503), async () => {
      const rows = await invoke(loadProvider(id))
      assert.deepEqual(rows, [], id + ' should return an empty list on upstream failure')
    }, settings)
  }
})
