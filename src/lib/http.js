// Shared HTTP layer: browser-ish headers, timeouts, retries, optional
// cookie/CF-solver injection. Uses global fetch (Node 18+).
import { logger } from '../log.js'
import { env } from '../config.js'

const log = logger('http')

export class HttpError extends Error {
  constructor (message, { status, url, body } = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.url = url
    this.body = body
  }
}

// Query params that must never appear in a log line or an HTTP response.
const SECRET_PARAM = /^(api_?key|key|apikey|token|access_?token|auth|sig|signature|secret|password|pass)$/i

/** Strip credential-bearing query values from a URL used in a message. */
export function redactUrl (raw) {
  const text = String(raw ?? '')
  try {
    const u = new URL(text)
    let changed = false
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_PARAM.test(k)) {
        u.searchParams.set(k, '***')
        changed = true
      }
    }
    return changed ? u.href : text
  } catch {
    return text
  }
}

const BROWSER_ACCEPTS = {
  html: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  json: 'application/json, text/plain, */*',
  any: '*/*'
}

/** Build the header set a real browser would send for a same-site XHR. */
export function browserHeaders ({ referer, origin, accept = 'html', cookie, ua, extra } = {}) {
  const headers = {
    'User-Agent': ua || env.ua,
    Accept: BROWSER_ACCEPTS[accept] || accept,
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
    'Upgrade-Insecure-Requests': '1',
    ...extra
  }
  if (accept === 'json') delete headers['Upgrade-Insecure-Requests']
  if (referer) headers.Referer = referer
  if (origin) headers.Origin = origin
  if (cookie) headers.Cookie = cookie
  return headers
}

function withTimeout (signal, ms) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), ms)
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason)
    else signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true })
  }
  return { signal: ctrl.signal, done: () => clearTimeout(timer) }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

/**
 * fetch() with retry/backoff and a friendly error type.
 * @returns {Promise<{status:number, body:string, json:any, headers:Headers, url:string}>}
 */
export async function request (url, opts = {}) {
  const {
    method = 'GET',
    headers,
    body,
    timeout = 12000,
    retries = 2,
    backoff = 450,
    accept = 'html',
    referer,
    origin,
    cookie,
    ua,
    signal,
    cacheBust = false
  } = opts

  const finalHeaders = { ...browserHeaders({ accept, referer, origin, cookie, ua }), ...(headers || {}) }
  if (cacheBust) finalHeaders['X-Senzo-Req'] = Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
  // never clobber a content-type the caller already set (header names are
  // case-insensitive: passing 'content-type' must not be overwritten) 
  const hasCT = Object.keys(finalHeaders).some(k => k.toLowerCase() === 'content-type')
  if (body && !hasCT && typeof body === 'string') {
    finalHeaders['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8'
  }

  let lastErr
  for (let attempt = 0; attempt <= retries; attempt++) {
    const t = withTimeout(signal, timeout)
    const started = Date.now()
    try {
      const res = await fetch(url, { method, headers: finalHeaders, body, redirect: 'follow', signal: t.signal })
      const text = await res.text().catch(() => '')
      log.debug(method, res.status, url, `${Date.now() - started}ms`, `attempt ${attempt + 1}`)
      if (res.ok) {
        return {
          status: res.status,
          body: text,
          json: safeJson(text),
          headers: res.headers,
          url: res.url || url
        }
      }
      // 4xx is usually final (bad path / blocked) except rate limiting.
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        throw new HttpError(`HTTP ${res.status} for ${redactUrl(url)}`, { status: res.status, url, body: text.slice(0, 500) })
      }
      lastErr = new HttpError(`HTTP ${res.status} for ${redactUrl(url)}`, { status: res.status, url, body: text.slice(0, 500) })
    } catch (err) {
      if (err instanceof HttpError) throw err
      lastErr = err
      if (signal?.aborted) throw err
    } finally {
      t.done()
    }
    if (attempt < retries) await sleep(backoff * (attempt + 1) + Math.random() * 200)
  }
  throw lastErr || new HttpError(`request failed: ${redactUrl(url)}`, { url })
}

export const getJson = (url, opts = {}) =>
  request(url, { ...opts, accept: 'json' }).then(r => r.json)

export const getText = (url, opts = {}) => request(url, { ...opts, accept: 'any' }).then(r => r.body)

export function postForm (url, data, opts = {}) {
  const body = new URLSearchParams(data).toString()
  return request(url, { ...opts, method: 'POST', body, accept: 'json' })
}

export function safeJson (text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Cookie header string built from a {name: value} map (used by CF flows). */
export function cookieHeader (map) {
  return Object.entries(map || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

/**
 * Best-effort Cloudflare detection so callers can log a useful hint instead of
 * silently returning zero streams.
 */
export function looksLikeChallenge (text = '') {
  return /Just a moment|cf-chl|challenge-platform|Attention Required!|__cf_chl_opt/i.test(text.slice(0, 4000))
}

/** HEAD/GET a stream URL to confirm it is alive and guess its type. */
export async function probeStream (url, { headers, timeout = 8000 } = {}) {
  try {
    const res = await request(url, {
      headers: { ...(headers || {}), Range: 'bytes=0-1023' },
      timeout,
      retries: 0
    })
    const head = res.body.slice(0, 256)
    return {
      ok: true,
      status: res.status,
      contentType: res.headers.get('content-type') || '',
      isHls: /#EXTM3U/.test(head),
      isTs: head.charCodeAt(0) === 71 // 'G' sync byte of MPEG-TS
    }
  } catch (err) {
    return { ok: false, error: err?.message }
  }
}
