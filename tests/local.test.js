import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeStream, LOCAL_PROVIDER_DEFINITIONS } from '../src/providers/local.js'

test('HollyMovieHD exposes a browser-native player plus its signed-media fallback', () => {
  const rows = normalizeStream('hollymoviehd', LOCAL_PROVIDER_DEFINITIONS.hollymoviehd, {
    name: 'HollyMovieHD · 1080p',
    title: '1080p · HLS · 500 segments',
    url: 'https://goodstream.cc/streamsvr/example/1-abcd',
    format: 'hls',
    headers: { Referer: 'https://goodstream.cc/' },
    browserUrl: 'https://hollymoviehd.cc/example-movie-2026/'
  })

  assert.equal(rows.length, 2)
  const media = rows.find(row => row.url)
  const browser = rows.find(row => row.format === 'embed')
  assert.ok(media)
  assert.equal(media._meta.kind, 'hls')
  assert.equal(media._meta.headers.Referer, 'https://goodstream.cc/')
  assert.ok(browser)
  assert.equal(browser._meta.kind, 'external')
  assert.equal(browser.externalUrl, 'https://hollymoviehd.cc/example-movie-2026/')
})

test('browser player URLs are restricted to HollyMovieHD and Goodstream origins', () => {
  const rows = normalizeStream('hollymoviehd', LOCAL_PROVIDER_DEFINITIONS.hollymoviehd, {
    url: 'https://goodstream.cc/streamsvr/example/1-abcd',
    format: 'hls',
    browserUrl: 'https://evil.example/embed/steal'
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0]._meta.kind, 'hls')
})

test('other providers cannot inject browser iframe URLs', () => {
  const rows = normalizeStream('cno', LOCAL_PROVIDER_DEFINITIONS.cno, {
    url: 'https://cdn.example/master.m3u8',
    format: 'hls',
    browserUrl: 'https://goodstream.cc/embed/example'
  })

  assert.equal(rows.length, 1)
  assert.equal(rows[0]._meta.kind, 'hls')
})
