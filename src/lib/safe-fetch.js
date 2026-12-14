// Network helper for the media proxy. Every hop is resolved and pinned to a
// public address before connecting, so redirects cannot pivot into private
// services and DNS rebinding cannot change the address after validation.
import dns from 'node:dns/promises'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'

const REDIRECTS = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

export class SafeFetchError extends Error {
  constructor (message, code = 'UPSTREAM_ERROR') {
    super(message)
    this.name = 'SafeFetchError'
    this.code = code
  }
}

function ipv4Number (address) {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return parts.reduce((value, part) => (value << 8n) | BigInt(part), 0n)
}

function inCidr (address, network, prefix, bits) {
  const shift = BigInt(bits - prefix)
  return (address >> shift) === (network >> shift)
}

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
].map(([address, prefix]) => [ipv4Number(address), prefix])

function isPublicV4 (address) {
  const value = typeof address === 'bigint' ? address : ipv4Number(address)
  if (value === null) return false
  return !V4_BLOCKED.some(([network, prefix]) => inCidr(value, network, prefix, 32))
}

function ipv6Number (raw) {
  let address = String(raw).toLowerCase().split('%')[0]
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':')
    const v4 = address.slice(lastColon + 1)
    const value = ipv4Number(v4)
    if (value === null) return null
    const high = Number((value >> 16n) & 0xffffn).toString(16)
    const low = Number(value & 0xffffn).toString(16)
    address = address.slice(0, lastColon + 1) + high + ':' + low
  }

  const halves = address.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - left.length - right.length
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null
  const groups = [...left, ...new Array(missing).fill('0'), ...right]
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return null
  return groups.reduce((value, group) => (value << 16n) | BigInt('0x' + group), 0n)
}

/** True only for globally routable IPv4/IPv6 addresses. */
export function isPublicIp (address) {
  const family = net.isIP(String(address))
  if (family === 4) return isPublicV4(address)
  if (family !== 6) return false

  const value = ipv6Number(address)
  if (value === null) return false

  // IPv4-mapped IPv6 must pass the IPv4 policy too.
  if ((value >> 32n) === 0xffffn) return isPublicV4(value & 0xffffffffn)

  // Permit global-unicast 2000::/3 only. Exclude documentation,
  // protocol-assignment, and 6to4 ranges that are not general destinations.
  if ((value >> 125n) !== 1n) return false
  if (inCidr(value, ipv6Number('2001:db8::'), 32, 128)) return false
  if (inCidr(value, ipv6Number('2001::'), 23, 128)) return false
  if (inCidr(value, ipv6Number('2002::'), 16, 128)) return false
  return true
}

function hostnameOf (url) {
  return url.hostname.replace(/^\[|\]$/g, '')
}

/** Validate syntax and policy before any DNS lookup or connection. */
export function validateTargetUrl (raw, previousProtocol = null) {
  let url
  try {
    url = raw instanceof URL ? new URL(raw.href) : new URL(String(raw))
  } catch {
    throw new SafeFetchError('Invalid upstream URL', 'UNSAFE_TARGET')
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SafeFetchError('Only HTTP(S) upstreams are allowed', 'UNSAFE_TARGET')
  }
  if (!url.hostname || url.username || url.password) {
    throw new SafeFetchError('Upstream URL contains a forbidden authority', 'UNSAFE_TARGET')
  }
  if (url.port) {
    const expected = url.protocol === 'https:' ? '443' : '80'
    if (url.port !== expected) {
      throw new SafeFetchError('Non-standard upstream ports are blocked', 'UNSAFE_TARGET')
    }
  }
  if (previousProtocol === 'https:' && url.protocol !== 'https:') {
    throw new SafeFetchError('HTTPS-to-HTTP redirects are blocked', 'UNSAFE_TARGET')
  }

  const hostname = hostnameOf(url)
  const family = net.isIP(hostname)
  if (family && !isPublicIp(hostname)) {
    throw new SafeFetchError('Private or reserved IP destinations are blocked', 'UNSAFE_TARGET')
  }
  if (!family && (!hostname.includes('.') || /\.(localhost|local|internal|test|invalid)$/i.test(hostname))) {
    throw new SafeFetchError('Local hostnames are blocked', 'UNSAFE_TARGET')
  }

  url.hash = ''
  return url
}

async function resolvePublicAddresses (hostname, timeout) {
  const family = net.isIP(hostname)
  if (family) {
    if (!isPublicIp(hostname)) throw new SafeFetchError('Private or reserved IP destinations are blocked', 'UNSAFE_TARGET')
    return [{ address: hostname, family }]
  }

  let timer
  try {
    const records = await Promise.race([
      dns.lookup(hostname, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new SafeFetchError('DNS lookup timed out', 'UPSTREAM_TIMEOUT')), timeout)
      })
    ])
    if (!records.length || records.some(record => !isPublicIp(record.address))) {
      throw new SafeFetchError('Hostname resolves to a private or reserved address', 'UNSAFE_TARGET')
    }
    // Prefer IPv4 where both families are available; many hosted app
    // environments do not have reliable outbound IPv6 connectivity.
    return records.sort((a, b) => a.family === b.family ? 0 : a.family === 4 ? -1 : 1)
  } catch (error) {
    if (error instanceof SafeFetchError) throw error
    throw new SafeFetchError('Unable to resolve upstream hostname', 'DNS_ERROR')
  } finally {
    clearTimeout(timer)
  }
}

function requestOnce (url, addresses, headers, signal, timeout) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new SafeFetchError('Request aborted', 'ABORT_ERR'))

    const hostname = hostnameOf(url)
    const address = addresses[0]
    const lookup = (_host, options, callback) => {
      if (options && options.all) callback(null, [address])
      else callback(null, address.address, address.family)
    }
    const transport = url.protocol === 'https:' ? https : http
    const options = {
      protocol: url.protocol,
      hostname,
      port: url.port || undefined,
      method: 'GET',
      path: url.pathname + url.search,
      headers,
      lookup
    }
    if (url.protocol === 'https:' && !net.isIP(hostname)) options.servername = hostname

    const request = transport.request(options)
    const onAbort = () => request.destroy(new SafeFetchError('Request aborted', 'ABORT_ERR'))
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    signal?.addEventListener('abort', onAbort, { once: true })

    request.setTimeout(timeout, () => {
      request.destroy(new SafeFetchError('Upstream timed out', 'UPSTREAM_TIMEOUT'))
    })
    request.once('error', error => {
      cleanup()
      reject(error)
    })
    request.once('response', response => resolve({ response, request, cleanup }))
    request.end()
  })
}

function withoutCredentials (headers) {
  const out = { ...headers }
  for (const key of Object.keys(out)) {
    if (/^(cookie|authorization|proxy-authorization|host)$/i.test(key)) delete out[key]
  }
  return out
}

/**
 * GET an upstream URL with DNS-pinned public destinations and manually
 * validated redirects. The caller owns and must consume/destroy response.body.
 */
export async function fetchSafe (rawUrl, {
  headers = {},
  signal,
  timeout = 30000,
  maxRedirects = MAX_REDIRECTS
} = {}) {
  let current = validateTargetUrl(rawUrl)
  let currentHeaders = { ...headers }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (signal?.aborted) throw new SafeFetchError('Request aborted', 'ABORT_ERR')
    const hostname = hostnameOf(current)
    const addresses = await resolvePublicAddresses(hostname, timeout)
    const opened = await requestOnce(current, addresses, currentHeaders, signal, timeout)
    const status = opened.response.statusCode || 502
    const location = opened.response.headers.location

    if (!REDIRECTS.has(status) || !location) {
      return {
        status,
        headers: opened.response.headers,
        body: opened.response,
        url: current.href,
        cleanup: opened.cleanup
      }
    }

    if (hop === maxRedirects) {
      opened.response.destroy()
      opened.cleanup()
      throw new SafeFetchError('Too many upstream redirects', 'TOO_MANY_REDIRECTS')
    }

    let next
    try {
      next = validateTargetUrl(new URL(location, current), current.protocol)
    } catch (error) {
      opened.response.destroy()
      opened.cleanup()
      throw error
    }

    opened.response.destroy()
    opened.cleanup()
    if (next.origin !== current.origin) currentHeaders = withoutCredentials(currentHeaders)
    current = next
  }

  throw new SafeFetchError('Too many upstream redirects', 'TOO_MANY_REDIRECTS')
}
