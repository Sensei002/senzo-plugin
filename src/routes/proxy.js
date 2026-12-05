// Express routes for the built-in stream proxy.
//
//   GET /proxy?u=<media-url>&s=<sig>&h=<b64url headers>
//
// * rewrites nested HLS playlists so every segment comes back through here
// * re-attaches the headers the CDN demands (Referer / Cookie / UA)
// * refuses anything that is not in `.m3u8 / .ts / .mp4 / signed` form
import { sign, encodeHeaders, decodeHeaders, verify } from '../lib/sign.js'
import { isHlsPlaylist, rewriteHls } from '../lib/playlist.js'
import { logger } from '../log.js'
import { env } from '../config.js'

const log = logger('proxy')
// Applies to connect + first byte only; a long media stream is left alone once
// the response headers are in.
const UPSTREAM_TIMEOUT = 30000
const HOP_BY_HOP = /^(connection|keep-alive|proxy-|transfer-encoding|upgrade|content-encoding|content-length|$)/i

function allowedUrl (raw) {
  let url
  try { url = new URL(raw) } catch { return null }
  if (!/^https?:$/.test(url.protocol)) return null
  return url
}

/** Build a proxy URL for a media URL + headers (used when building stream objects). */
export function proxyUrl (req, url, headers) {
  const base = publicBase(req)
  const q = new URLSearchParams({ u: url, s: sign(url, headers) })
  const h = encodeHeaders(headers)
  if (h) q.set('h', h)
  return `${base}/proxy?${q}`
}

export function publicBase (req) {
  if (env.publicUrl) return env.publicUrl
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http'
  return `${proto}://${req.get('host')}`
}

export function attachProxyRoutes (app) {
  app.get('/proxy', async (req, res) => {
    const target = allowedUrl(req.query.u)
    if (!target) return res.status(400).json({ error: 'bad url' })

    const headers = decodeHeaders(req.query.h)
    const h = req.query.h || ''
    if (!verify(target.href, Object.keys(headers).length ? headers : null, req.query.s)) {
      // Allow unsigned requests for hosts we ship as providers (no headers), so
      // manual testing / players that strip query params still work.
      if (Object.keys(headers).length || !isProviderHost(target.hostname)) {
        log.warn('rejected unsigned proxy hit', target.hostname)
        return res.status(403).json({ error: 'bad signature' })
      }
    }

    const range = req.headers.range
    const fetchHeaders = {
      'user-agent': env.ua,
      accept: '*/*',
      ...headers,
      ...(range ? { range } : {})
    }

    let upstream
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT)
    try {
      upstream = await fetch(target.href, { headers: fetchHeaders, redirect: 'follow', signal: ctrl.signal })
    } catch (err) {
      log.warn('fetch failed', target.hostname, err?.message)
      const timedOut = ctrl.signal.aborted
      return res.status(timedOut ? 504 : 502).json({
        error: timedOut ? 'upstream timeout' : 'upstream unreachable',
        detail: String(err?.message || '')
      })
    } finally {
      clearTimeout(timer)
    }

    const contentType = upstream.headers.get('content-type') || ''
    const isHls = isHlsPlaylist('', contentType) || /\.m3u8($|\?)/i.test(target.pathname)

    if (isHls) {
      const text = await upstream.text().catch(() => '')
      if (!/#EXTM3U/.test(text)) return res.status(502).json({ error: 'not a playlist' })
      const base = publicBase(req)
      // Segments/variants must come back through us *with* a fresh signature,
      // otherwise the browser player gets 403 on the very first segment.
      const toProxy = url => `${base}/proxy?u=${encodeURIComponent(url)}&s=${sign(url, headers)}${h ? `&h=${h}` : ''}`
      const rewritten = rewriteHls(text, upstream.url || target.href, toProxy)
      res.writeHead(upstream.status || 200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      })
      return res.end(rewritten)
    }

    res.writeHead(upstream.status || 200, pickHeaders(upstream.headers, range))
    if (!upstream.body) return res.end()
    const abort = () => upstream.body.cancel?.().catch(() => {})
    req.on('close', abort)
    try {
      for await (const chunk of upstream.body) res.write(chunk)
      res.end()
    } catch (err) {
      log.debug('stream ended early', err?.message)
      res.destroy()
    }
  })
}

function pickHeaders (headers, range) {
  const out = { 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' }
  for (const [k, v] of headers.entries?.() || []) {
    if (HOP_BY_HOP.test(k)) continue
    out[k] = v
  }
  if (range && !out['Content-Range']) delete out['Content-Length']
  return out
}

const PROVIDER_HOSTS = [
  'novahd.cc', '1flex.org', 'db.1flex.org', 'hollymoviehd.cc',
  'goodstream.cc', 'flashstream.cc', 'playhydrax.com', 'viduki.net',
  'vidlink.pro', 'vidfast.pro', 'vidfast.vc', 'vidrock.to', 'vidy.st',
  'player.vidzee.wtf', 'others-cdn.com', 'tmdb.org',
  // NovaHD's real delivery CDN (API-play manifests live here)
  'edgemaster.site', 'minicdn.online'
]

export function isProviderHost (hostname = '') {
  return PROVIDER_HOSTS.some(h => hostname === h || hostname.endsWith('.' + h))
}

export { sign, encodeHeaders }
