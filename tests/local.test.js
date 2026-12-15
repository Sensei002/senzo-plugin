import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeStream, LOCAL_PROVIDER_DEFINITIONS } from '../src/providers/local.js'
import { applyProxy, makeStream } from '../src/lib/streams.js'

test('HollyMovieHD exposes only the verified media URL, never its website page', () => {
  const rows = normalizeStream('hollymoviehd', LOCAL_PROVIDER_DEFINITIONS.hollymoviehd, {
    name: 'HollyMovieHD · 1080p',
    title: '1080p · HLS · 500 segments',
    url: 'https://goodstream.cc/streamsvr/example/1-abcd',
    format: 'hls',
    headers: { Referer: 'https://goodstream.cc/' },
    browserUrl: 'https://hollymoviehd.cc/example-movie-2026/'
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0]._meta.kind, 'hls')
  assert.equal(rows[0]._meta.headers.Referer, 'https://goodstream.cc/')
  assert.equal(rows[0].url, 'https://goodstream.cc/streamsvr/example/1-abcd')
  assert.equal(rows[0].externalUrl, undefined)
})

test('other providers cannot inject external browser pages', () => {
  const rows = normalizeStream('cno', LOCAL_PROVIDER_DEFINITIONS.cno, {
    url: 'https://cdn.example/master.m3u8',
    format: 'hls',
    browserUrl: 'https://goodstream.cc/embed/example'
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0]._meta.kind, 'hls')
})

test('4KHDHub MKV sources are marked for byte-range playback through the proxy', () => {
  const rows = normalizeStream('4khdhub', LOCAL_PROVIDER_DEFINITIONS['4khdhub'], {
    name: '4KHDHub',
    title: '1080p · REMUX AVC · MKV · 32 GB',
    url: 'https://storage.example/hub/movie.mkv?signature=fixture',
    format: 'mkv'
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0]._meta.forceProxy, true)
  assert.equal(rows[0].url, 'https://storage.example/hub/movie.mkv?signature=fixture')
})

test('auto proxy turns forced MKV sources into signed SENZO range URLs', () => {
  const upstream = 'https://storage.example/hub/movie.mkv?signature=fixture'
  const stream = makeStream({
    provider: '4khdhub',
    kind: 'mp4',
    url: upstream,
    title: '1080p · REMUX AVC · MKV · 32 GB',
    forceProxy: true
  })

  const [proxied] = applyProxy([stream], { useProxy: 'auto' }, 'https://plugin.example')
  const proxyUrl = new URL(proxied.url)

  assert.equal(proxyUrl.origin, 'https://plugin.example')
  assert.equal(proxyUrl.pathname, '/proxy')
  assert.equal(proxyUrl.searchParams.get('u'), upstream)
  assert.match(proxyUrl.searchParams.get('s') || '', /^[A-Za-z0-9_-]{22}$/)
})
