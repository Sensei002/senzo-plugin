// Signed helper for /proxy. The HMAC covers the URL and the exact headers
// that will be re-attached, preventing clients from changing either in transit.
import crypto from 'node:crypto'

const SECRET = process.env.SENZO_SECRET || crypto.randomBytes(32).toString('hex')

function fingerprint (headers) {
  if (!headers) return ''
  return Object.keys(headers)
    .sort()
    .map(k => String(k).toLowerCase() + ':' + String(headers[k]))
    .join('\n')
}

export function sign (url, headers) {
  return crypto.createHmac('sha256', SECRET)
    .update(String(url) + '\n' + fingerprint(headers))
    .digest('base64url')
    .slice(0, 22)
}

export function verify (url, headers, sig) {
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(sig)) return false
  const expected = sign(url, headers)
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
  } catch {
    return false
  }
}

export function encodeHeaders (headers) {
  if (!headers || !Object.keys(headers).length) return ''
  return Buffer.from(JSON.stringify(headers), 'utf8').toString('base64url')
}

const BLOCKED_HEADERS = /^(host|connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|content-length)$/i
const HEADER_NAME = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/

/** Decode only bounded, syntactically safe end-to-end request headers. */
export function decodeHeaders (token) {
  if (!token || typeof token !== 'string' || token.length > 16384) return {}
  try {
    const obj = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
    const out = {}
    for (const [key, value] of Object.entries(obj).slice(0, 32)) {
      if (!HEADER_NAME.test(key) || BLOCKED_HEADERS.test(key)) continue
      if (typeof value === 'string' && value.length < 4096 && !/[\r\n]/.test(value)) {
        out[key] = value
      }
    }
    return out
  } catch {
    return {}
  }
}
