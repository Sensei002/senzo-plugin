import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveIds } from '../src/lib/ids.js'

test('TMDB movie IDs resolve IMDb and title metadata through SENZO API', async () => {
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    requests.push(url.pathname)
    assert.equal(url.hostname, 'senzo-api.vercel.app')
    assert.equal(url.pathname, '/api/tmdb/movie/969681')
    return new Response(JSON.stringify({
      id: 969681,
      imdb_id: 'tt22084616',
      title: 'Spider-Man: Brand New Day',
      original_title: 'Spider-Man: Brand New Day',
      release_date: '2026-07-29'
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  try {
    const ids = await resolveIds('movie', 'tmdb:969681')
    assert.equal(ids.tmdb, 969681)
    assert.equal(ids.imdb, 'tt22084616')
    assert.equal(ids.name, 'Spider-Man: Brand New Day')
    assert.equal(ids.originalTitle, 'Spider-Man: Brand New Day')
    assert.equal(ids.year, '2026')
    assert.deepEqual(requests, ['/api/tmdb/movie/969681'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('TMDB series IDs use the TV external IMDb identifier and preserve episode numbers', async () => {
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    requests.push(url.pathname)
    assert.equal(url.hostname, 'senzo-api.vercel.app')
    assert.equal(url.pathname, '/api/tmdb/tv/66732')
    return new Response(JSON.stringify({
      id: 66732,
      external_ids: { imdb_id: 'tt4574334' },
      name: 'Stranger Things',
      original_name: 'Stranger Things',
      first_air_date: '2016-07-15'
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  try {
    const ids = await resolveIds('series', 'tmdb:66732:2:5')
    assert.equal(ids.tmdb, 66732)
    assert.equal(ids.imdb, 'tt4574334')
    assert.equal(ids.name, 'Stranger Things')
    assert.equal(ids.year, '2016')
    assert.equal(ids.season, 2)
    assert.equal(ids.episode, 5)
    assert.deepEqual(requests, ['/api/tmdb/tv/66732'])
  } finally {
    globalThis.fetch = originalFetch
  }
})
