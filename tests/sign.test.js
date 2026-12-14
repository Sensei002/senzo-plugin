import test from 'node:test'
import assert from 'node:assert/strict'
import { decodeHeaders, encodeHeaders, sign, verify } from '../src/lib/sign.js'

test('proxy signature authenticates both URL and headers', () => {
  const headers = { Referer: 'https://example.com/', Cookie: 'session=abc' }
  const signature = sign('https://cdn.example.com/video.m3u8', headers)
  assert.equal(verify('https://cdn.example.com/video.m3u8', headers, signature), true)
  assert.equal(verify('https://cdn.example.com/other.m3u8', headers, signature), false)
  assert.equal(verify('https://cdn.example.com/video.m3u8', { ...headers, Cookie: 'session=changed' }, signature), false)
  assert.equal(verify('https://cdn.example.com/video.m3u8', headers, signature + '!'), false)
})

test('header decoder drops hop-by-hop, proxy and malformed values', () => {
  const token = encodeHeaders({
    Referer: 'https://example.com/',
    Cookie: 'session=abc',
    Host: '127.0.0.1',
    'Proxy-Authorization': 'Basic secret',
    'Transfer-Encoding': 'chunked',
    'Bad Header': 'nope',
    'X-Test': 'safe\r\nInjected: yes'
  })
  assert.deepEqual(decodeHeaders(token), {
    Referer: 'https://example.com/',
    Cookie: 'session=abc'
  })
})

test('oversized header tokens are ignored', () => {
  assert.deepEqual(decodeHeaders('a'.repeat(16385)), {})
})
