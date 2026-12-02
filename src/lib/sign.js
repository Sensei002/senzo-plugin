// Signed helper for /proxy: prevents the endpoint from becoming an open proxy.
// The signature covers the URL + the header names that will be re-attached.
import crypto from 'node:crypto'

const SECRET = process.env.SENZO_SECRET ||
  crypto.createHash('sha256').update(`senzo-plugin:${process.pid}:${Date.now()}`).digest('hex')

export function sign (url, headers) {
  const h = headers ? Object.keys(headers).sort().join(',') : ''
  return crypto.createHmac('sha256', SECRET).update(`${url}\n${h}`).digest('base64url').slice(0, 22)
}

export function verify (url, headers, sig) {
  if (!sig) return false
  const expected = sign(url, headers)
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(sig).slice(0, 32)))
  } catch {
    return false
  }
}

export function encodeHeaders (headers) {
  if (!headers || !Object.keys(headers).length) return ''
  return Buffer.from(JSON.stringify(headers), 'utf8').toString('base64url')
}

export function decodeHeaders (token) {
  if (!token) return {}
  try {
    const obj = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'))
    const out = {}
    for (const [k, v] of Object.entries(obj || {})) {
      // never forward hop-by-hop or oversized values
      if (/^(host|connection|keep-alive|content-length|transfer-encoding|upgrade)$/i.test(k)) continue
      if (typeof v === 'string' && v.length < 4096) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}
