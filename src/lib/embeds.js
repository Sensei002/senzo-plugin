// Generic "embed host -> direct stream" resolver.
//
// Most streaming sites hand the player an iframe; the real .m3u8 appears one hop
// later (in page JS, in a data attribute, or from a JSON call the player makes).
// `resolveEmbed()` walks those hops:
//   fetch page -> rules.js (host-specific) -> generic extraction -> nested iframes
// and optionally clears a Cloudflare interstitial through a FlareSolverr session.
import { request, looksLikeChallenge } from './http.js'
import { extractCandidates, abs } from './playlist.js'
import { embedCache } from './cache.js'
import { rules, genericCandidates } from './rules.js'
import * as cf from './cfsolver.js'
import { logger } from '../log.js'

const log = logger('embeds')

/**
 * host: matched by hostname suffix. `required` are headers the *player* must
 * send; they get attached to behaviorHints.proxyHeaders and to our /proxy.
 */
export const hosts = {
  'goodstream.cc': {
    label: 'GoodStream',
    movie: 'https://goodstream.cc/embed/{id}',
    required: { Referer: 'https://hollymoviehd.cc/' },
    qualityHint: '1080p'
  },
  'flashstream.cc': {
    label: 'FlashStream',
    movie: 'https://flashstream.cc/embed/{id}',
    required: { Referer: 'https://hollymoviehd.cc/' }
  },
  'playhydrax.com': { label: 'Hydrax', movie: 'https://playhydrax.com/?v={id}', required: { Referer: 'https://hollymoviehd.cc/' } },
  'abyss.to': { label: 'Abyss', movie: 'https://abyss.to/video-{id}', required: { Referer: 'https://hollymoviehd.cc/' } },
  'vidlink.pro': {
    label: 'VidLink',
    note: 'media URL is derived by a wasm blob in the page -> usually externalUrl',
    movie: 'https://vidlink.pro/movie/{tmdb}',
    tv: 'https://vidlink.pro/tv/{tmdb}/{season}/{episode}',
    required: { Referer: 'https://www.1flex.org/' }
  },
  'vidfast.pro': {
    label: 'VidFast',
    movie: 'https://vidfast.pro/movie/{tmdb}?autoPlay=true',
    tv: 'https://vidfast.pro/tv/{tmdb}/{season}/{episode}?autoPlay=true',
    required: { Referer: 'https://www.1flex.org/' }
  },
  'vidfast.vc': {
    label: 'VidFast',
    movie: 'https://vidfast.vc/movie/{tmdb}?autoPlay=true',
    tv: 'https://vidfast.vc/tv/{tmdb}/{season}/{episode}?autoPlay=true',
    required: { Referer: 'https://www.1flex.org/' }
  },
  'player.vidzee.wtf': {
    label: 'VidZee',
    movie: 'https://player.vidzee.wtf/movie/{tmdb}',
    tv: 'https://player.vidzee.wtf/tv/{tmdb}/{season}/{episode}',
    required: { Referer: 'https://www.1flex.org/' }
  },
  'vidrock.to': {
    label: 'VidRock',
    movie: 'https://vidrock.to/movie/{tmdb}',
    tv: 'https://vidrock.to/cv/{tmdb}/{season}/{episode}',
    required: { Referer: 'https://www.1flex.org/' }
  },
  'vidy.st': { label: 'VidY', movie: 'https://vidy.st/movie/{tmdb}', tv: 'https://vidy.st/tv/{tmdb}/{season}/{episode}' },
  'viduki.net': { label: 'Viduki', player: 'https://viduki.net/{kind}/{tmdb}', required: { Referer: 'https://www.1flex.org/' } }
}

const REQUIRED_HEADERS = new Set(['referer', 'origin', 'cookie', 'user-agent', 'x-origin', 'authorization'])

/** Fill {placeholders} in a template. Unknown tokens are left alone. */
export function fill (template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? encodeURIComponent(String(vars[k])) : m))
}

export function embedUrl (rule, kind, vars) {
  const tpl = kind === 'tv' ? (rule.tv || (rule.player && rule.player.replace('{kind}', 'tv'))) : (rule.movie || (rule.player && rule.player.replace('{kind}', 'movie')))
  if (!tpl) return null
  return fill(tpl, { ...vars, kind: kind === 'tv' ? 'tv' : 'movie' })
}

export function matchHost (url) {
  let host
  try { host = new URL(url).hostname } catch { return null }
  const keys = Object.keys(hosts).sort((a, b) => b.length - a.length)
  // Hostname borders only: `includes()` let "notviduki.net" match "viduki.net".
  for (const key of keys) {
    const bare = key.replace(/^https?:\/\//, '').replace(/^www\./, '')
    if (host === bare || host.endsWith('.' + bare)) return { key, rule: hosts[key] }
  }
  return null
}

/** Minimal per-host cookie store (filled by the solver or by set-cookie parsing). */
export function createJar (initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    raw (url) { try { return map.get(new URL(url).hostname) || '' } catch { return '' } },
    get (url) { return this.raw(url) },
    set (url, value) {
      if (!value) return
      try {
        const host = new URL(url).hostname
        map.set(host, mergeCookies(map.get(host) || '', value))
      } catch { /* ignore */ }
    },
    dump () { return Object.fromEntries(map) }
  }
}

function mergeCookies (a, b) {
  const out = {}
  for (const src of [a, b]) {
    for (const part of String(src).split(/;\s*/)) {
      if (!part || !part.includes('=')) continue
      const [k, ...rest] = part.split('=')
      if (!/^(path|domain|expires|max-age|secure|httponly|samesite)$/i.test(k)) out[k] = rest.join('=')
    }
  }
  return Object.entries(out).map(([k, v]) => `${k}=${v}`).join('; ')
}

/**
 * @returns {Promise<{streams:Array, headers:object, blocked:boolean, host:string|null}>}
 */
export async function resolveEmbed (url, opts = {}) {
  const { depth = 2, cookies = '', timeout = 11000, useCache = true, headers = {}, seen = new Set(), solver = '', jar = createJar() } = opts
  if (seen.has(url)) return { streams: [], headers: {}, seen }
  seen.add(url)

  const key = `embed:${url}${cookies ? ':' + String(cookies).slice(-16) : ''}`
  if (useCache) {
    const hit = embedCache.get(key)
    if (hit) return { ...hit, seen }
  }

  const matched = matchHost(url)
  const required = { ...(matched?.rule?.required || {}), ...headers }
  const cookieFor = () => required.Cookie || jar.get(url) || cookies
  const doFetch = extra => request(url, {
    headers: { ...required, ...extra, ...(cookieFor() || extra?.Cookie ? { Cookie: extra?.Cookie || cookieFor() } : {}) },
    timeout,
    retries: 0,
    referer: required.Referer
  })

  let res
  try {
    res = await doFetch()
  } catch (err) {
    if (!solver) throw err
  }

  if (!res || looksLikeChallenge(res.body)) {
    if (!solver) {
      return { streams: [], headers: playerHeadersFor(url, matched?.rule), blocked: true, host: matched?.key || null }
    }
    const solved = await cf.solve(solver, url, { session: 'embeds' })
    if (!solved || (!solved.cookies && !solved.ua)) return { streams: [], headers: {}, blocked: true, host: matched?.key || null }
    if (solved.cookies) { jar.set(url, solved.cookies); embedCache.set(key + ':cookies', solved.cookies, 30 * 60 * 1000) }
    res = await doFetch({ Cookie: solved.cookies || cookieFor() })
    log.info('embed unlocked via solver', safeHost(url))
  }

  const rule = matched ? rules[matched.key] : null
  let streams = []
  if (rule?.build) {
    try {
      streams = await applyRule(rule, url, res.body, { jar, timeout, verify: opts.verify !== false })
    } catch (err) { log.debug('rule failed', matched?.key, err?.message) }
  }
  if (!streams.length) streams = extractCandidates(res.body, res.url).streams

  let headersOut = playerHeadersFor(url, matched?.rule)
  const storedCookie = jar.raw(url)
  if (storedCookie) headersOut = { ...headersOut, Cookie: storedCookie }

  const result = { streams, headers: headersOut, blocked: false, host: matched?.key || null }

  // Nothing visible? Follow nested iframes one more hop.
  if (!streams.length && depth > 0) {
    const nested = extractCandidates(res.body, res.url).nested.filter(u => matchHost(u) || /\.(m3u8|mp4)/i.test(u))
    for (const next of nested.slice(0, 3)) {
      try {
        const sub = await resolveEmbed(next, { ...opts, depth: depth - 1, seen, jar, solver, cookies })
        if (sub.streams.length) {
          result.streams = sub.streams
          result.headers = { ...headersOut, ...sub.headers }
          result.via = next
          break
        }
      } catch (err) { log.debug('nested embed fail', next, err?.message) }
    }
  }

  if (result.streams.length) embedCache.set(key, result, opts.ttl || 20 * 60 * 1000)
  return result
}

async function applyRule (rule, pageUrl, html, ctx) {
  const built = (rule.build(pageUrl, html, ctx) || []).map(item => (typeof item === 'string' ? { url: item } : item))
  const out = []
  const headers = { ...(rule.headers ? rule.headers(pageUrl) : {}), ...(ctx.jar.raw(pageUrl) ? { Cookie: ctx.jar.raw(pageUrl) } : {}) }
  for (const cand of built.slice(0, 6)) {
    if (!cand?.url || !/^https?:/i.test(cand.url)) continue
    const ok = ctx.verify === false ? true : await verifyMedia(cand.url, { ...headers, ...(cand.headers || {}) }, ctx)
    if (!ok) { log.debug('candidate rejected', cand.url.slice(0, 80)); continue }
    out.push({
      url: cand.url,
      kind: /\.m3u8(\?|$)/i.test(cand.url) ? 'hls' : 'mp4',
      quality: cand.quality || rule.qualityHint || ''
    })
  }
  return out
}

async function verifyMedia (url, headers, ctx) {
  try {
    const r = await request(url, { headers: { ...headers, Range: 'bytes=0-2047' }, timeout: ctx.timeout || 9000, retries: 0 })
    const head = r.body.slice(0, 600)
    return /#EXTM3U/.test(head) || r.status === 206 || (r.status === 200 && r.body.length >= 256) || looksLikeMp4(head)
  } catch {
    return false
  }
}

function looksLikeMp4 (head = '') {
  return head.includes('ftyp') || head.includes('moov')
}

/** Headers a *download client* must send for this host. */
export function playerHeadersFor (url, rule) {
  const out = {}
  for (const [name, value] of Object.entries(rule?.required || {})) {
    if (REQUIRED_HEADERS.has(name.toLowerCase()) && value) out[name] = value
  }
  return out
}

export function hostLabel (url, fallback = 'embed') {
  const m = matchHost(url)
  if (m) return m.rule.label
  return safeHost(url, fallback)
}

function safeHost (url, fallback = 'embed') {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return fallback }
}

export { REQUIRED_HEADERS, abs, genericCandidates }
