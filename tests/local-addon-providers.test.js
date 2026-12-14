import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildConfig, PROVIDER_IDS } from '../src/config.js'
import { list, moduleFor, supports } from '../src/registry.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function fixture (name) {
  return fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', name), 'utf8')
}

function json (value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}

function media () {
  return new Response(Uint8Array.from([0x47, 0x00, 0x00, 0x00]), {
    status: 206,
    headers: {
      'content-type': 'video/mp2t',
      'content-range': 'bytes 0-3/12345678900'
    }
  })
}

test('the optional addon registry exposes all seven providers and media capabilities', () => {
  const providers = list()
  assert.deepEqual(PROVIDER_IDS, [
    'novahd', 'cno', '4khdhub', 'ctgmovies', 'desiflix', 'vixsrc', 'hollymoviehd'
  ])
  assert.deepEqual(providers.map(provider => provider.id), PROVIDER_IDS)
  assert.equal(supports('4khdhub', 'movie'), true)
  assert.equal(supports('4khdhub', 'series'), false)
  for (const id of ['cno', 'ctgmovies', 'desiflix', 'vixsrc', 'hollymoviehd']) {
    assert.equal(supports(id, 'movie'), true, id)
    assert.equal(supports(id, 'series'), true, id)
    assert.equal(typeof moduleFor(id).getStreams, 'function', id)
  }
})

test('addon configuration preserves NovaHD default and accepts every local provider', () => {
  assert.deepEqual(buildConfig({}).providers, ['novahd'])
  const cfg = buildConfig({
    providers: 'novahd,cno,4khdhub,ctgmovies,desiflix,vixsrc,hollymoviehd'
  })
  assert.deepEqual(cfg.providers, PROVIDER_IDS)
})

test('DesiFlix addon adapter converts local scraper rows into Stremio stream objects', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async input => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (url.hostname === 'api.themoviedb.org' && url.pathname === '/3/movie/157336') {
      return json({
        title: 'Interstellar',
        release_date: '2014-11-07',
        imdb_id: 'tt0816692',
        external_ids: { imdb_id: 'tt0816692' }
      })
    }
    if (url.hostname === 'manifest.desitvhub.eu.org' &&
        url.pathname === '/stream/movie/tt0816692.json') {
      return json(JSON.parse(fixture('desiflix/streams.json')))
    }
    if (url.hostname === 'cdn.example.invalid') return media()
    throw new Error('Unexpected addon adapter request: ' + url.href)
  }

  try {
    const provider = moduleFor('desiflix')
    const result = await provider.getStreams(
      'movie',
      { tmdb: 157336 },
      {},
      buildConfig({ providers: 'desiflix' })
    )
    assert.equal(result.streams.length, 2)
    assert.equal(result.streams[0]._meta.provider, 'desiflix')
    assert.equal(result.streams[0]._meta.kind, 'mp4')
    assert.equal(result.streams[0].quality, '1080P')
    assert.ok(result.streams.every(stream => /^https:\/\//.test(stream.url)))
    assert.ok(result.streams.every(stream => stream.name.startsWith('DesiFlix')))
  } finally {
    globalThis.fetch = originalFetch
  }
})
