// Express routes for the built-in stream proxy.
//
//   GET /proxy?u=<media-url>&s=<sig>&h=<b64url headers>
//
// HLS playlists are rewritten so nested playlists, segments and subtitle tracks
// also pass through the signed proxy. Upstream redirects are manually checked,
// DNS-pinned to public IPs, and streamed with an idle timeout.
import { pipeline } from 'node:stream/promises'
import { sign, encodeHeaders, decodeHeaders, verify } from '../lib/sign.js'
import { fetchSafe } from '../lib/safe-fetch.js'
import { isHlsPlaylist, rewriteHls } from '../lib/playlist.js'
import { logger } from '../log.js'
import { env } from '../config.js'

const log = logger('proxy')
const UPSTREAM_TIMEOUT = 30000
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'
])

/** Build a signed proxy URL for a media URL + headers. */
export function proxyUrl (req, url, headers) {
  const base = publicBase(req)
  const q = new URLSearchParams({ u: url, s: sign(url, headers) })
  const h = encodeHeaders(headers)
  if (h) q.set('h', h)
  return base + '/proxy?' + q
}

export function publicBase (req) {
  if (env.publicUrl) return env.publicUrl
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http'
  return proto + '://' + req.get('host')
}

export function attachProxyRoutes (app) {
  app.get('/proxy', async (req, res) => {
    const rawUrl = typeof req.query.u === 'string' ? req.query.u : ''
    let target
    try { target = new URL(rawUrl) } catch { return res.status(400).json({ error: 'bad url' }) }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return res.status(400).json({ error: 'bad url' })
    }

    const headerToken = typeof req.query.h === 'string' ? req.query.h : ''
    if (headerToken.length > 16384 || (req.query.h && !headerToken)) {
      return res.status(400).json({ error: 'bad headers' })
    }
    const headers = decodeHeaders(headerToken)
    const signature = typeof req.query.s === 'string' ? req.query.s : ''
    if (!verify(target.href, Object.keys(headers).length ? headers : null, signature)) {
      log.warn('rejected unsigned or invalid proxy hit', target.hostname)
      return res.status(403).json({ error: 'bad signature' })
    }

    const range = typeof req.headers.range === 'string' ? req.headers.range : ''
    const fetchHeaders = {
      'user-agent': env.ua,
      accept: '*/*',
      ...headers,
      ...(range ? { range } : {})
    }

    const controller = new AbortController()
    const onClientClose = () => {
      if (!res.writableEnded) controller.abort(new Error('client disconnected'))
    }
    res.once('close', onClientClose)

    let upstream
    try {
      upstream = await fetchSafe(target.href, {
        headers: fetchHeaders,
        signal: controller.signal,
        timeout: UPSTREAM_TIMEOUT
      })

      const contentType = upstream.headers['content-type'] || ''
      const finalPath = new URL(upstream.url).pathname
      const isHls = isHlsPlaylist('', String(contentType)) || /\.m3u8$/i.test(finalPath)

      if (isHls) {
        const text = await readLimitedText(upstream.body, MAX_PLAYLIST_BYTES)
        if (!/#EXTM3U/.test(text)) {
          return res.status(502).json({ error: 'not a playlist' })
        }
        const base = publicBase(req)
        const encodedHeaders = headerToken ? '&h=' + headerToken : ''
        const toProxy = url => base + '/proxy?u=' + encodeURIComponent(url) +
          '&s=' + sign(url, headers) + encodedHeaders
        const rewritten = rewriteHls(text, upstream.url, toProxy)
        res.writeHead(upstream.status, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        })
        return res.end(rewritten)
      }

      res.writeHead(upstream.status, pickHeaders(upstream.headers, range))
      await pipeline(upstream.body, res)
    } catch (error) {
      if (res.headersSent) {
        res.destroy()
        return
      }
      const timedOut = error?.code === 'UPSTREAM_TIMEOUT'
      const rejected = error?.code === 'UNSAFE_TARGET'
      const status = rejected ? 403 : timedOut ? 504 : 502
      log.warn('upstream failed', target.hostname, error?.code || error?.name || 'error')
      return res.status(status).json({
        error: rejected ? 'upstream target rejected' : timedOut ? 'upstream timeout' : 'upstream unreachable'
      })
    } finally {
      res.off('close', onClientClose)
      upstream?.cleanup?.()
    }
  })
}

async function readLimitedText (stream, maxBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > maxBytes) {
      stream.destroy()
      const error = new Error('Playlist is too large')
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function pickHeaders (headers, range) {
  const out = { 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' }
  const connectionTokens = new Set(String(headers.connection || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    if (HOP_BY_HOP.has(name) || connectionTokens.has(name) || name === 'set-cookie') continue
    out[name] = value
  }
  if (range && !out['content-range']) delete out['content-length']
  return out
}

export { sign, encodeHeaders }
