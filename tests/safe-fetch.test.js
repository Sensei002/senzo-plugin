import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchSafe, isPublicIp, validateTargetUrl } from '../src/lib/safe-fetch.js'

test('public address policy rejects private, local, mapped-private and reserved IPs', () => {
  for (const ip of [
    '0.0.0.0', '10.1.2.3', '100.64.1.1', '127.0.0.1',
    '169.254.169.254', '172.16.0.1', '192.168.1.1',
    '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fe80::1', 'ff02::1',
    '::ffff:127.0.0.1', '2001:db8::1', '2002::1'
  ]) assert.equal(isPublicIp(ip), false, ip)
})

test('public IPv4 and global IPv6 addresses pass the address policy', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2001:4860:4860::8888']) {
    assert.equal(isPublicIp(ip), true, ip)
  }
})

test('URL policy rejects non-HTTP schemes, credentials and non-standard ports', () => {
  for (const url of [
    'file:///etc/passwd',
    'ftp://example.com/file',
    'http://user:pass@example.com/',
    'http://example.com:8080/',
    'https://127.0.0.1/'
  ]) assert.throws(() => validateTargetUrl(url), { code: 'UNSAFE_TARGET' })
})

test('HTTPS redirects cannot downgrade to HTTP', () => {
  assert.throws(
    () => validateTargetUrl('http://example.com/media.mp4', 'https:'),
    { code: 'UNSAFE_TARGET' }
  )
})

test('private IP targets are rejected before a network connection is attempted', async () => {
  await assert.rejects(fetchSafe('http://127.0.0.1/'), { code: 'UNSAFE_TARGET' })
  await assert.rejects(fetchSafe('http://[::1]/'), { code: 'UNSAFE_TARGET' })
})

test('public URL syntax is accepted for later DNS validation', () => {
  assert.equal(validateTargetUrl('https://example.com/media.m3u8').href, 'https://example.com/media.m3u8')
})
