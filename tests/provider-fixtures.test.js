import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as cheerio from 'cheerio'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES = path.join(ROOT, 'tests', 'fixtures')

function fixture (name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8')
}

const HOST_MODULES = { 'cheerio-without-node-native': cheerio }

function loadProvider (id) {
  const file = path.join(ROOT, 'providers', id + '.js')
  const source = fs.readFileSync(file, 'utf8')
  const mod = { exports: {} }
  const localRequire = name => {
    if (HOST_MODULES[name]) return HOST_MODULES[name]
    throw new Error('Unexpected dependency in standalone provider ' + id + ': ' + name)
  }
  const run = new Function(
    'module', 'exports', 'require', 'globalThis', 'global', 'Buffer', 'process',
    '"use strict";\n' + source + '\n;return module.exports;'
  )
  run(mod, mod.exports, localRequire, globalThis, globalThis, Buffer, process)
  return mod.exports
}

function withFixtureFetch (handler, fn) {
  const original = globalThis.fetch
  globalThis.fetch = (input) => handler(new URL(typeof input === 'string' ? input : input.url))
  return Promise.resolve().then(fn).finally(() => { globalThis.fetch = original })
}

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json' }
})
const text = (value, status = 200) => new Response(value, {
  status,
  headers: { 'content-type': 'text/html; charset=utf-8' }
})
const media = () => new Response(Uint8Array.from([0x47, 0x00, 0x00, 0x00]), {
  status: 206,
  headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-3/12345678900' }
})

test('NovaHD inspects a recorded master playlist and rejects its placeholder card', async () => {
  const provider = loadProvider('novahd')
  const url = 'https://fixtures.example.invalid/novahd/master.m3u8'
  const placeholderUrl = 'https://fixtures.example.invalid/novahd/placeholder.m3u8'

  await withFixtureFetch(async requested => {
    const name = String(requested).includes('placeholder') ? 'novahd/placeholder.m3u8' : 'novahd/master.m3u8'
    return new Response(fixture(name), { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
  }, async () => {
    const master = await provider.inspectHls(url, {}, 1000, true)
    assert.equal(master.placeholder, false)
    assert.equal(master.height, 1080)
    assert.equal(master.distinct, 5)
    assert.equal(master.seconds, 160)
    assert.deepEqual(master.audios, ['en', 'hi'])
    assert.deepEqual(master.subs, ['en'])

    const placeholder = await provider.inspectHls(placeholderUrl, {}, 1000, true)
    assert.equal(placeholder.placeholder, true)
    assert.equal(placeholder.distinct, 1)
  })
})

test('4KHDHub resolves the gateway through mocked hops and returns a 2160p row', async () => {
  await withFixtureFetch(async url => {
    const host = url.hostname
    if (host === 'raw.githubusercontent.com') {
      return json({ '4khdhub': 'https://4khdhub.one' })
    }
    if (host === 'api.themoviedb.org') {
      return json({ title: 'Interstellar', release_date: '2014-11-07' })
    }
    if (host === '4khdhub.one' && url.pathname === '/') {
      return text('<a class="movie-card" href="/interstellar"><div class="movie-card-format">Movies</div><div class="movie-card-meta">2014</div><div class="movie-card-title">Interstellar</div></a>')
    }
    if (host === '4khdhub.one' && url.pathname.replace(/\/$/, '') === '/interstellar') {
      return text(fixture('4khdhub/release-blocks.html'))
    }
    if (host === 'greenmotors.cc' || host === 'greenmotors.club') {
      return text(fixture('4khdhub/gateway.html'))
    }
    if (host === 'hubcloud.example') {
      return text("<script>var url = 'https://gamerxyt.com/hubcloud.php?host=hubcloud&id=abc&token=def';</script>")
    }
    if (host === 'gamerxyt.com') {
      return text('<a href="https://r2.dev/interstellar-4k.mkv">Download</a>')
    }
    if (host === 'r2.dev') return media()
    throw new Error('Unexpected 4KHDHub request: ' + url.href)
  }, async () => {
    const provider = loadProvider('4khdhub')
    const rows = await provider.getStreams(157336, 'movie')
    assert.equal(rows.length, 1, 'one release tier should yield one row')
    assert.equal(rows[0].url, 'https://r2.dev/interstellar-4k.mkv')
    assert.match(rows[0].quality, /2160p/)
    assert.match(rows[0].name, /4KHDHub/)
  })
})

test('4KHDHub selects the requested series episode from episode blocks', async () => {
  const provider = loadProvider('4khdhub')
  await withFixtureFetch(async url => {
    const host = url.hostname
    if (host === 'raw.githubusercontent.com') return json({ '4khdhub': 'https://4khdhub.one' })
    if (host === 'api.themoviedb.org') {
      return json({ name: 'Interstellar', first_air_date: '2014-11-07', imdb_id: 'tt0816692' })
    }
    if (host === '4khdhub.one' && url.pathname === '/') {
      return text('<a class="movie-card" href="/interstellar-series"><div class="movie-card-format">Series</div><div class="movie-card-meta">2014</div><div class="movie-card-title">Interstellar</div></a>')
    }
    if (host === '4khdhub.one') {
      return text(fixture('4khdhub/series-episodes.html'))
    }
    if (host === 'greenmotors.cc' || host === 'greenmotors.club') {
      return text(fixture('4khdhub/gateway.html'))
    }
    if (host === 'hubcloud.example') {
      return text("<script>var url = 'https://gamerxyt.com/hubcloud.php?host=hubcloud&id=abc&token=def';</script>")
    }
    if (host === 'gamerxyt.com') {
      return text('<a href="https://r2.dev/episode-file.mkv">Download</a>')
    }
    if (host === 'r2.dev') return media()
    throw new Error('Unexpected 4KHDHub request: ' + url.href)
  }, async () => {
    const rows = await provider.getStreams(157336, 'tv', 1, 1)
    assert.ok(rows.length >= 1, 'the requested episode should yield rows')
    assert.ok(rows.every(row => /^https:\/\//.test(row.url)))
  })
})

test('CTGMovies ranks the exact TMDB result and normalizes movie and episode links', () => {
  const provider = loadProvider('ctgmovies')
  const results = JSON.parse(fixture('ctgmovies/search-results.json'))
  const ranked = provider.rank(results, 157336, 'Interstellar', '2014')
  assert.equal(ranked[0].slug, 'interstellar')
  assert.equal(ranked[0].tmdb_id, 157336)

  const movie = JSON.parse(fixture('ctgmovies/movie-record.json'))
  const movieLinks = provider.linksFor('movie', movie)
  assert.deepEqual(movieLinks.map(item => item.quality), [
    '2160p WEB-DL HEVC', '1080p WEB-DL x264', '1080p WEB-DL x265', '720p WEB-DL'
  ])
  assert.match(movieLinks[1].url, /\.mp4$/)
  assert.equal(movieLinks.some(item => item.url.includes('moved')), false)

  const series = JSON.parse(fixture('ctgmovies/series-record.json'))
  const episodeLinks = provider.linksFor('show', series, 1, 3)
  assert.equal(episodeLinks.length, 2)
  assert.ok(episodeLinks.every(item => item.url.includes('s01e03')))
  assert.equal(provider.linksFor('show', series, 2, 3).length, 0)
})

test('DesiFlix removes duplicate and non-playable entries and labels audio/size', () => {
  const provider = loadProvider('desiflix')
  const payload = JSON.parse(fixture('desiflix/streams.json'))
  const candidates = provider.candidates(payload.streams)
  assert.equal(candidates.length, 2)
  assert.equal(candidates[0].h, 1080)
  assert.equal(candidates[1].h, 720)

  const row = provider.row(payload.streams.find(item => item.url.includes('1080-dual')))
  assert.equal(row.quality, '1080p')
  assert.equal(row.format, 'mkv')
  assert.match(row.title, /Hindi \+ English/)
  assert.match(row.title, /2\.00 GB/)
})

test('Cno keeps only unique available HLS servers and inspects master/variant fixtures', async () => {
  const provider = loadProvider('cno')
  const sources = JSON.parse(fixture('cno/sources.json'))
  const picked = provider.pickSources(sources)
  assert.equal(picked.length, 3)
  assert.equal(picked[0].dedicated, true)
  assert.equal(picked[0].quality, '4k')
  assert.deepEqual(picked.map(item => item.server), ['Dedicated', 'Server 1', 'Server 2'])
  assert.equal(provider.sourcesUrl('show', 'tt0903747', 2, 5), provider.base + '/api/sources/tt0903747?s=2&e=5')

  const masterUrl = 'https://fixtures.example.invalid/cno/master.m3u8'
  const variantUrl = 'https://fixtures.example.invalid/1080/index.m3u8'
  await withFixtureFetch(async requested => {
    const name = String(requested).includes('master.m3u8') ? 'cno/master.m3u8' : 'cno/variant.m3u8'
    return new Response(fixture(name), { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } })
  }, async () => {
    const master = await provider.probeMaster(masterUrl, 1000)
    assert.equal(master.height, 2160)
    assert.deepEqual(master.ladder, [2160, 1080, 720])
    assert.equal(master.top, 'https://media.example.invalid/2160/index.m3u8')

    // Feed the highest variant fixture as the second hop.
    const ladder = await provider.probeLadder({ top: variantUrl }, 1000)
    assert.equal(ladder.distinct, 4)
    assert.equal(ladder.seconds, 160)
    assert.equal(ladder.decoy, false)
  })
})

test('VixSrc reads the available rendition ladder from a recorded master', () => {
  const provider = loadProvider('vixsrc')
  const master = provider.parseMaster(fixture('vixsrc/master.m3u8'))
  assert.equal(master.height, 2160)
  assert.equal(master.top, 'https://vixsrc.to/playlist/4k.m3u8')
  assert.deepEqual(master.ladder, [2160, 1080, 720])
  assert.equal(master.renditions, 3)
  assert.equal(provider.parseMaster('#EXTM3U\n#EXT-X-ENDLIST').renditions, 0)
})

test('HollyMovieHD selects StreamSVR candidates and parses the recorded playlist', () => {
  const provider = loadProvider('hollymoviehd')
  const payload = JSON.parse(fixture('hollymoviehd/player.json'))
  const candidates = provider.embedCandidates(payload)
  assert.deepEqual(candidates.map(item => item.quality), ['1080p', '720p', ''])
  assert.ok(candidates.every(item => item.id.startsWith('stream')))

  const parsed = provider.parsePlaylist(fixture('hollymoviehd/playlist.m3u8'))
  assert.equal(parsed.distinct, 4)
  assert.equal(parsed.seconds, 160)
  assert.equal(parsed.height, 1080)
  assert.equal(parsed.variant, '/streamsvr/stream1080/1080/index.m3u8')
  assert.equal(provider.slug('Amélie & The Rock ’n’ Roll'), 'amelie-and-the-rock-n-roll')
})
