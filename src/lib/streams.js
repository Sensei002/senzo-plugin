// Stremio stream-object builder + ranking helpers.
import { logger } from '../log.js'
import { sign, encodeHeaders } from './sign.js'

const log = logger('streams')

const QUALITY_ORDER = { '4k': 7, '2160p': 7, '1440p': 6, '1080p': 5, '720p': 4, '480p': 3, '360p': 2, sd: 1 }

export function detectQuality (text = '') {
  const s = String(text).toLowerCase()
  if (/2160|\b4k\b|uhd/.test(s)) return '4k'
  if (/1440/.test(s)) return '1440p'
  if (/1080/.test(s)) return '1080p'
  if (/720/.test(s)) return '720p'
  if (/480/.test(s)) return '480p'
  if (/360|36p/.test(s)) return '360p'
  return ''
}

export function qualityRank (q = '') {
  return QUALITY_ORDER[String(q).toLowerCase()] ?? 0
}

/**
 * One shape for everything a provider found.
 * kind: 'hls' | 'mp4' | 'external'
 */
export function makeStream ({
  provider,
  kind = 'hls',
  url,
  externalUrl,
  name,
  title,
  quality,
  lang,
  size,
  headers,
  bingeGroup,
  notWebReady,
  forceProxy = false,
  flags = [],
  extra
}) {
  const q = (quality || detectQuality([name, title, url].filter(Boolean).join(' '))).toUpperCase()
  const st = {
    _meta: {
      provider,
      kind,
      lang: lang || '',
      flags,
      via: extra?.via || '',
      popcorn: !!extra?.popcorn,
      forceProxy: forceProxy === true
    }
  }
  if (kind === 'external') st.externalUrl = externalUrl || url
  else st.url = url

  st.name = name || `Senzo · ${label(provider)}`
  st.title = title || [q, kind === 'external' ? 'open in browser' : lang].filter(Boolean).join(' · ')
  if (q && !st.title.toUpperCase().includes(q)) st.title = [q, st.title].filter(Boolean).join(' · ')
  if (size) st.size = size
  if (bingeGroup) (st.behaviorHints ||= {}).bingeGroup = bingeGroup

  // Header-carrying streams cannot be played directly by the Stremio web app,
  // so route them through our proxy (or hand Stremio proxyHeaders).
  if (headers && Object.keys(headers).length && kind !== 'external') {
    st._meta.headers = headers
    if ((st.behaviorHints ||= {})) {
      st.behaviorHints.notWebReady = true
      st.behaviorHints.proxyHeaders = { request: headers }
    }
  }
  if (notWebReady) (st.behaviorHints ||= {}).notWebReady = true
  return st
}

/**
 * Route a stream through our own /proxy endpoint. Needed when the media URL
 * only plays with special request headers (Referer/Cookie) that Stremio cannot
 * attach itself, or when the caller forced proxy=on.
 */
export function applyProxy (streams, cfg, baseURL) {
  const mode = cfg.useProxy || 'auto'
  if (mode === 'off' || mode === 'false' || mode === 'never') return streams
  if (!baseURL) return streams
  for (const s of streams) {
    if (s._meta?.kind === 'external' || !s.url) continue
    const headers = s._meta?.headers
    const needsHeaders = !!(headers && Object.keys(headers).length)
    const force = s._meta?.forceProxy === true
    if (mode !== 'on' && mode !== 'true' && mode !== 'always' && !needsHeaders && !force) continue
    let via
    try { via = new URL('/proxy', baseURL) } catch { continue }
    via.searchParams.set('u', s.url)
    via.searchParams.set('s', sign(s.url, headers || null))
    const encoded = encodeHeaders(headers)
    if (encoded) via.searchParams.set('h', encoded)
    s.internalUrl = s.url
    s.url = via.href
    // A proxied URL is web-ready again: the proxy attaches the headers instead.
    if (s.behaviorHints) {
      delete s.behaviorHints.proxyHeaders
      delete s.behaviorHints.notWebReady
    }
  }
  return streams
}

const PROVIDER_LABELS = { novahd: 'NovaHD' }
export function label (provider) {
  return PROVIDER_LABELS[provider] || provider
}

/**
 * Sort: higher quality first, direct streams before external ones, then keep
 * provider priority (order in which they were returned) as a tie-break.
 */
export function rank (a, b) {
  const score = s => {
    let v = qualityRank(s._meta?.kind === 'external' ? '' : (s.title || s.name || ''))
    if (s._meta?.kind === 'external') v -= 100
    if (s._meta?.flags?.includes('premium')) v += 3
    if (s._meta?.lang === 'multi' || s._meta?.lang === 'sub') v += 1
    return v
  }
  return score(b) - score(a)
}

/** Remove duplicates by URL + by provider/quality pair so the list stays readable. */
export function dedupe (streams) {
  const byUrl = new Set()
  const byExact = new Set()
  const out = []
  for (const s of streams) {
    const target = s.url || s.externalUrl
    if (!target) continue
    const urlKey = target.split('#')[0]
    const exact = `${s._meta?.provider}|${s.name}|${(s.title || '').replace(/\s+/g, ' ')}`
    if (byUrl.has(urlKey) || byExact.has(exact)) continue
    byUrl.add(urlKey)
    byExact.add(exact)
    out.push(s)
  }
  return out
}

/** Remove our bookkeeping fields before the response leaves the server. */
export function publicStream (s) {
  const { _meta, internalUrl, ...rest } = s
  return rest
}

export function finalize (streams, cfg) {
  const filtered = cfg.qualityFilter && cfg.qualityFilter !== 'all'
    ? streams.filter(s => s._meta?.kind === 'external' || (s.title || s.name || '').toUpperCase().includes(cfg.qualityFilter.toUpperCase()))
    : streams
  return dedupe(filtered).sort(rank).slice(0, cfg.maxStreams)
}
