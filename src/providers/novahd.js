// NovaHD provider - https://novahd.cc
//
// Nova is a SPA over its own JSON API. Two ways in:
//
// POST /api/play/premium {type:movie|show, tmdbId, season?, episode?}
//   headers: x-nova-visitor: <uuid>, referer: watch page
//   -> {servable:true, manifestUrl, runtimeSec, tracks, codec, sourceTier, handle}
//      manifestUrl is an HLS master on v.edgemaster.site with real segments plus
//      #EXT-X-MEDIA audio/subtitle renditions. Without the visitor header the
//      answer is {"servable":false,"reason":"not_a_browser"}.
//
// GET /api/sources?type=&tmdbId=[&season=&episode=]
//   -> {sources:[{url:"/api/hls/index.m3u8?e=…",provider:"Falcon",…}],subtitles:[]}
//   ⚠ that relayer currently hands out a PLACEHOLDER playlist: 100 copies of one
//   6s segment = exactly 600s. Playing it shows "video unavailable" for ten
//   minutes - which is exactly what "I got a NovaHD source and it was garbage"
//   looks like. Every candidate is verified with inspectHls() before being
//   published, so repeated-segment playlists never reach the player.
//
// Catalog endpoints (unchanged): /api/trending /api/movies /api/shows /api/search.
import { getJson, request } from '../lib/http.js'
import { streamCache } from '../lib/cache.js'
import { imdbFromTmdb } from '../lib/ids.js'
import { makeStream, label } from '../lib/streams.js'
import { abs } from '../lib/playlist.js'
import { logger } from '../log.js'
import { env } from '../config.js'

const log = logger('novahd')
export const id = 'novahd'

const TMDB_IMG = 'https://image.tmdb.org/t/p/'
const VISITOR = (globalThis.crypto?.randomUUID?.() ||
  `senzo-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`)
// a legit VOD playlist has hundreds of distinct URIs; the card repeats one
const MIN_DISTINCT = 4
// a card is short; a feature is not
const MIN_SECONDS = 120

const base = cfg => (cfg?.novahd?.base || 'https://novahd.cc').replace(/\/+$/, '')
// Nova fingerprints the requesting client. A request that looks like one of its
// own WebView XHRs (Sec-Fetch-Site/Mode/Dest present) gets the REAL server list
// (Swift / Heron / Rive, hundreds of distinct segments). The same call without
// those markers gets `Falcon`: a placeholder playlist of 100 copies of one 6s
// segment - "video unavailable" for exactly 10 minutes. Keep these headers.
const apiHdrs = cfg => ({
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'x-nova-visitor': VISITOR,
  Origin: base(cfg),
  Referer: `${base(cfg)}/`,
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Dest': 'empty'
})
// The CDN 403s requests with no User-Agent, so every Nova stream carries these
// (which also means they travel through /proxy unless proxy=off).
// segment requests: the tokenise playlist URLs work header-free, but a UA is
// still polite (their CDN 403s some empty-UA clients).
const mediaHeaders = cfg => ({ 'User-Agent': env.ua, Referer: `${base(cfg)}/` })

export function info () {
  return {
    id,
    label: label(id),
    homepage: base(),
    supports: ['movie', 'series'],
    style: 'first-party JSON API (POST /api/play/premium)',
    sources: ['premium/edgemaster HLS (multi-audio, multi-sub)', 'Falcon'],
    returnTypes: ['hls variants', 'external (watch page)'],
    strengths: 'real VOD manifests with several bitrates and audio languages',
    weakness: '/api/sources is a 600s "video unavailable" placeholder today - filtered out'
  }
}

async function apiJson (path, cfg, ttl, opts = {}) {
  const url = `${base(cfg)}${path}`
  const run = () => getJson(url, { headers: apiHdrs(cfg), timeout: cfg.providerTimeout, retries: 1, accept: 'json', ...opts })
  return ttl ? streamCache.wrap(`nova:${url}`, run, ttl) : run()
}

/* ------------------------- playlist verification -------------------------- */

/**
 * Fetch a playlist, prove it is real content (many distinct segment URIs) and
 * read its variant/language metadata.
 * @returns {Promise<null|{url:string,isMaster:boolean,placeholder:boolean,height:number,
 *   segments:number,distinct:number,audios:string[],subs:string[],variants:Array}>}
 */
export async function inspectHls (url, cfg) {
  try {
    // a 64 KB prefix already shows the variant ladder (or the repeated card)
    const res = await request(url, {
      headers: Object.assign({ Range: 'bytes=0-65535' }, mediaHeaders(cfg)),
      accept: 'any',
      timeout: Math.min(2500, cfg.providerTimeout || 2500),
      retries: 0
    })
    const text = String(res.body || '')
    if (!/#EXTM3U/.test(text.slice(0, 4096))) return null

    const refs = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    const distinct = new Set(refs).size
    const variants = [...text.matchAll(/#EXT-X-STREAM-INF:([^\n]*)\n+([^\n#]+)/g)]
      .map(m => ({
        attrs: m[1],
        url: abs(m[2].trim(), url),
        height: Number((m[1].match(/RESOLUTION=\d+x(\d{3,4})/) || [])[1] || 0),
        bandwidth: Number((m[1].match(/BANDWIDTH=(\d+)/) || [])[1] || 0)
      }))
      .filter(v => /^https?:/i.test(v.url))

    const audios = [...new Set([...text.matchAll(/TYPE=AUDIO[^\n]*?LANGUAGE="([^"]+)"/g)].map(m => m[1]))]
    const subs = [...new Set([...text.matchAll(/TYPE=SUBTITLES[^\n]*?LANGUAGE="([^"]+)"/g)].map(m => m[1]))]
    let seconds = 0
    for (const mm of text.matchAll(/#EXTINF:([0-9.]+)/g)) seconds += Number(mm[1])
    // real answers = a ladder of unique segments totalling the runtime;
    // the placeholder card repeats one short segment (100 x 6s = 600s)
    const placeholder = variants.length === 0 && (distinct < MIN_DISTINCT || seconds < MIN_SECONDS)

    return {
      url,
      isMaster: variants.length > 0,
      seconds: Math.round(seconds),
      placeholder,
      variants,
      height: variants.reduce((a, v) => Math.max(a, v.height), 0),
      segments: refs.length,
      distinct,
      audios,
      subs
    }
  } catch (err) {
    log.debug('inspectHls failed', String(url).slice(0, 80), err?.message)
    return null
  }
}

const qualityFromHeight = h => h >= 2160 ? '4k' : h >= 1440 ? '1440p' : h >= 1080 ? '1080p'
  : h >= 720 ? '720p' : h >= 480 ? '480p' : h ? `${h}p` : ''

/* --------------------------------- premium -------------------------------- */

/** POST /api/play/premium with the headers the site insists on. */
export async function premium (kind, tmdb, opts, cfg) {
  const body = { type: kind, tmdbId: Number(tmdb) }
  if (kind === 'show') {
    body.season = Number(opts.season) || 1
    body.episode = Number(opts.episode) || 1
  }
  try {
    const res = await request(`${base(cfg)}/api/play/premium`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { ...apiHdrs(cfg), 'content-type': 'application/json', Referer: watchUrl(cfg, kind, tmdb, opts) },
      accept: 'json',
      timeout: cfg.providerTimeout + 3000,
      retries: 1
    })
    const data = res.json
    if (!data) return { ok: false, reason: `http_${res.status}` }
    if (!data.servable) return { ok: false, reason: data.reason || data.unavailable || 'refused' }
    if (!/^https?:/i.test(data.manifestUrl || '')) return { ok: false, reason: 'no_manifest' }
    return { ok: true, data }
  } catch (err) {
    if (err?.status === 404) return { ok: false, reason: 'not_found' }
    return { ok: false, reason: err?.message || 'error' }
  }
}

/* --------------------------------- stream --------------------------------- */

export async function getStreams (type, ids, opts, cfg) {
  const kind = type === 'series' ? 'show' : 'movie'
  const tmdb = await resolveTmdb(type, ids, cfg)
  if (!tmdb) {
    log.info('no TMDB id for', ids.imdb || ids.raw || '?', '- NovaHD speaks TMDB only')
    return { streams: [] }
  }

  const out = []
  let refused = null

  /* 1) the endpoint the site's own player calls */
  const prem = await premium(kind, tmdb, opts, cfg)
  if (prem.ok) {
    const master = await streamCache.wrap(
      `nova:master:${prem.data.manifestUrl}`,
      () => inspectHls(prem.data.manifestUrl, cfg),
      Math.min(cfg.cacheTtl.streams, 10 * 60 * 1000) // signed urls expire fast
    )
    const mins = Math.round((prem.data.runtimeSec || 0) / 60)
    if (!master) {
      log.warn('premium manifest unreadable')
    } else if (master.placeholder) {
      log.warn('premium manifest is the placeholder card - dropped')
    } else if (master.variants.length) {
      const sorted = [...master.variants].sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))
      for (const v of sorted.slice(0, Math.max(1, cfg.maxStreams))) {
        const q = qualityFromHeight(v.height) || 'auto'
        out.push(makeStream({
          provider: id,
          kind: 'hls',
          url: v.url,
          name: `NovaHD · Premium${q === 'auto' ? '' : ` ${q}`}`,
          title: [q === 'auto' ? 'HLS' : q, mins ? `${mins} min` : '', prem.data.codec?.toUpperCase(),
            master.audios.length > 1 ? `${master.audios.length} audio` : '',
            master.subs.length ? `${master.subs.length} subs` : ''].filter(Boolean).join(' · '),
          quality: q,
          headers: mediaHeaders(cfg),
          bingeGroup: `senzo-nova-premium-${q.toLowerCase()}`,
          extra: { via: 'api/play/premium', tier: prem.data.sourceTier }
        }))
      }
      log.info('premium ok', `${out.length} variants`, `runtime=${prem.data.runtimeSec}s`,
        `audio=${master.audios.length}`, `subs=${master.subs.length}`)
    } else {
      out.push(makeStream({
        provider: id,
        kind: 'hls',
        url: prem.data.manifestUrl,
        name: 'NovaHD · Premium',
        title: [mins ? `${mins} min` : 'HLS', prem.data.sourceTier !== 'unmarked' ? prem.data.sourceTier : '']
          .filter(Boolean).join(' · '),
        quality: 'auto',
        headers: mediaHeaders(cfg),
        bingeGroup: 'senzo-nova-premium-auto',
        extra: { via: 'api/play/premium' }
      }))
    }
  } else {
    refused = prem.reason
    log.info('premium refused', `reason=${refused}`)
  }

  /* 2) legacy /api/sources, published only after inspection */
  const q = new URLSearchParams({ type: kind, tmdbId: String(tmdb) })
  if (kind === 'show') {
    q.set('season', String(opts.season || 1))
    q.set('episode', String(opts.episode || 1))
  }
  const data = await apiJson(`/api/sources?${q}`, cfg, cfg.cacheTtl.streams).catch(err => {
    log.debug('sources failed', err?.message)
    return null
  })

  const subtitles = []
  let placeholders = 0
  if (data) {
    const checked = await Promise.all((data.sources || []).slice(0, 8).map(async (src) => {
      if (!src?.url) return null
      const url = abs(src.url, base(cfg))
      const seen = await streamCache.wrap(`nova:check:${url}`, () => inspectHls(url, cfg), cfg.cacheTtl.streams)
      return { src, url, seen }
    }))
    for (const item of checked) {
      if (!item) continue
      const { src, url, seen } = item
      if (!seen) continue
      if (seen.placeholder) {
        placeholders++
        continue
      }
      const quality = src.quality || qualityFromHeight(seen.height) || matchQuality(src.name)
      const lang = normLang(src.language)
      out.push(makeStream({
        provider: id,
        kind: /\.mp4(\?|$)/i.test(url) ? 'mp4' : 'hls',
        url,
        name: prettyName(src, quality),
        title: describe(src.provider || 'Nova', quality, lang, seen.audios.length),
        quality,
        lang,
        // these tokens carry ip=/ipsig= params: they are minted by *this* host, so
        // keep playback on our egress IP by attaching headers (=> /proxy unless off)
        headers: Object.assign(mediaHeaders(cfg), cleanHeaders(src.headers) || {}),
        bingeGroup: `senzo-nova-${(src.provider || 'x').toLowerCase()}-${(quality || 'auto').toLowerCase()}`,
        extra: { via: src.provider }
      }))
      if (src.ref) {
        const dub = await fetchDub(src, kind, tmdb, opts, cfg).catch(() => [])
        out.push(...dub)
      }
    }

    for (const s of (data.subtitles || []).slice(0, 15)) {
      const url = abs(s.url || s.file || '', base(cfg))
      const lang = normLang(s.code || s.language) || 'eng'
      if (/^https?:/.test(url)) subtitles.push({ url, lang, name: s.language || s.name || 'subtitles' })
    }
  }

  if (placeholders && !out.length) {
    log.info('NovaHD offered only placeholder playlists (600s "video unavailable" card)',
      refused ? `premium: ${refused}` : '')
  }

  if (cfg.externalUrls) {
    out.push(makeStream({
      provider: id,
      externalUrl: watchUrl(cfg, kind, tmdb, opts),
      kind: 'external',
      name: 'NovaHD · web player',
      title: refused ? `open in browser (api: ${refused})` : 'open in browser'
    }))
  }
  return { streams: dedupe(out), subtitles }
}

function dedupe (list) {
  const seen = new Set()
  const out = []
  for (const s of list) {
    const k = s.url || s.externalUrl || ''
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(s)
  }
  return out
}

async function fetchDub (src, kind, tmdb, opts, cfg) {
  const dq = new URLSearchParams({ ref: src.ref, type: kind, tmdbId: String(tmdb) })
  if (kind === 'show') {
    dq.set('season', String(opts.season || 1))
    dq.set('episode', String(opts.episode || 1))
  }
  const dub = await apiJson(`/api/sources/dub?${dq}`, cfg, cfg.cacheTtl.streams).catch(() => null)
  const out = []
  for (const d of dub?.sources || []) {
    if (!d?.url) continue
    const url = abs(d.url, base(cfg))
    const seen = await inspectHls(url, cfg)
    if (!seen || seen.placeholder) continue
    const lang = normLang(d.language)
    out.push(makeStream({
      provider: id,
      kind: 'hls',
      url,
      name: d.name || `NovaHD · dub ${lang || ''}`.trim(),
      title: describe(d.provider || 'Nova', d.quality || qualityFromHeight(seen.height), lang, seen.audios.length) + ' · dub',
      quality: d.quality || qualityFromHeight(seen.height),
      lang,
      headers: Object.assign(mediaHeaders(cfg), cleanHeaders(d.headers) || {}),
      bingeGroup: `senzo-nova-dub-${(lang || 'x').toLowerCase()}`
    }))
  }
  return out
}

function watchUrl (cfg, kind, tmdb, opts) {
  return kind === 'show'
    ? `${base(cfg)}/watch/s/${tmdb}/${opts.season || 1}/${opts.episode || 1}`
    : `${base(cfg)}/watch/m/${tmdb}`
}

async function resolveTmdb (type, ids, cfg) {
  if (ids.tmdb) return Number(ids.tmdb)
  const { tmdbFromImdb } = await import('../lib/ids.js')
  const hit = ids.imdb ? await tmdbFromImdb(ids.imdb) : null
  if (!hit) log.debug('could not map', ids.imdb || ids.tmdb, 'to a TMDB id')
  return hit ? Number(hit) : null
}

/* -------------------------------- catalog --------------------------------- */

// sort values accepted by Nova's API: popularity | releaseDate | createdAt (movies)
// popularity | firstAirDate | createdAt (shows)
const CATALOGS = {
  senzo_trending: { type: 'movie', name: 'NovaHD · Trending', kind: 'trending' },
  senzo_popular: { type: 'movie', name: 'NovaHD · Popular movies', kind: 'list', path: 'movies', sort: 'popularity' },
  senzo_new: { type: 'movie', name: 'NovaHD · Recently added', kind: 'list', path: 'movies', sort: 'createdAt' },
  senzo_series: { type: 'series', name: 'NovaHD · Popular series', kind: 'list', path: 'shows', sort: 'popularity' },
  senzo_series_new: { type: 'series', name: 'NovaHD · New series', kind: 'list', path: 'shows', sort: 'createdAt' }
}

export const catalogs = Object.entries(CATALOGS).map(([cid, c]) => ({
  id: cid,
  type: c.type,
  name: c.name,
  extra: ['search', 'genre', 'year', 'skip'],
  searchable: true,
  provider: id
}))

export async function getCatalog (catalogId, extra = {}, cfg) {
  const spec = CATALOGS[catalogId] || CATALOGS.senzo_trending
  const page = Math.max(1, 1 + Math.floor(Number(extra.skip || 0) / 20))

  let data
  if (extra.search) {
    data = await apiJson(`/api/search?search=${encodeURIComponent(extra.search)}&page=${page}`, cfg, cfg.cacheTtl.catalog)
  } else if (spec.kind === 'trending') {
    data = await apiJson('/api/trending', cfg, cfg.cacheTtl.catalog)
  } else {
    const qs = new URLSearchParams({ page: String(page), sort: spec.sort })
    if (extra.genre) qs.set('genre', extra.genre)
    if (extra.year) qs.set('year', String(extra.year).slice(0, 4))
    data = await apiJson(`/api/${spec.path}?${qs}`, cfg, cfg.cacheTtl.catalog)
  }

  const wantType = spec.type === 'series' ? 'show' : 'movie'
  const results = (data?.results || [])
    .filter(item => item?.tmdbId)
    .filter(item => spec.kind === 'trending' || !item.type || item.type === wantType)
    .slice(0, 40)

  let imdbIds = results.map(() => null)
  if (cfg.idMode === 'imdb') {
    imdbIds = await mapLimit(results, 4, item => imdbFromTmdb('tmdb', item.tmdbId).catch(() => null))
  }
  return results.map((item, i) => toMeta(item, imdbIds[i], cfg))
}

/** Catalog row -> Stremio meta object. */
function toMeta (item, imdb, cfg) {
  const type = item.type ? (item.type === 'show' ? 'series' : 'movie') : (item.seasons ? 'series' : 'movie')
  const year = String(item.releaseDate || item.firstAirDate || '').slice(0, 4)
  return {
    id: imdb || `tmdb:${item.tmdbId}`,
    type,
    name: item.title,
    poster: item.posterPath ? `${TMDB_IMG}w500${item.posterPath}` : undefined,
    background: item.backdropPath ? `${TMDB_IMG}original${item.backdropPath}` : undefined,
    description: item.overview,
    releaseInfo: year || undefined,
    year: year || undefined,
    genres: String(item.genres || '').split(',').map(s => s.trim()).filter(Boolean),
    imdbRating: item.voteAverage ? String(item.voteAverage) : undefined,
    links: [{ name: 'NovaHD', category: 'Senzo', url: `${base(cfg)}/${type === 'series' ? 's' : 'm'}/${item.tmdbId}` }]
  }
}

/* --------------------------------- utils ---------------------------------- */

async function mapLimit (list, limit, fn) {
  const out = new Array(list.length)
  let i = 0
  const workers = new Array(Math.min(limit, list.length || 1)).fill(0).map(async () => {
    while (i < list.length) {
      const idx = i++
      try { out[idx] = await fn(list[idx], idx) } catch { out[idx] = null }
    }
  })
  await Promise.all(workers)
  return out
}

function cleanHeaders (headers) {
  if (!headers || typeof headers !== 'object') return undefined
  const entries = Object.entries(headers).filter(([k, v]) => v && !/^(host|content-length|connection)$/i.test(k))
  return entries.length ? Object.fromEntries(entries) : undefined
}

function matchQuality (text = '') {
  return (String(text).match(/(\d{3,4})p/i) || [])[1]?.toLowerCase() || ''
}

function prettyName (src, quality) {
  const provider = src.provider || src.name || 'NovaHD'
  return `${String(provider).charAt(0).toUpperCase()}${String(provider).slice(1)} · ${quality || src.type || 'stream'}`
}

function describe (provider, quality, lang, audioCount) {
  return [
    quality ? String(quality).toUpperCase() : '',
    provider,
    lang && lang !== 'eng' ? lang.toUpperCase() : '',
    audioCount > 1 ? `${audioCount} audio` : ''
  ].filter(Boolean).join(' · ') || 'HLS'
}

function normLang (v = '') {
  const s = String(v).toLowerCase()
  const table = [
    [/german|deutsch|\bde\b/, 'ger'],
    [/spanish|castell|espa|esla/, 'spa'],
    [/french|francais|\bfr\b/, 'fre'],
    [/italian|\bit\b/, 'ita'],
    [/portug|brazil|\bpt\b/, 'por'],
    [/hindi|tamil|telugu|malayalam/, 'hin'],
    [/japanese|anime|\bja\b|\bjp\b/, 'jpn'],
    [/korean|\bko\b/, 'kor'],
    [/chinese|\bzh\b|\bcn\b/, 'chi'],
    [/turkish|\btr\b/, 'tur'],
    [/bengali|\bbn\b/, 'ben'],
    [/english|\ben\b|multi/, 'eng']
  ]
  for (const [re, code] of table) if (re.test(s)) return code
  return s ? s.slice(0, 3) : ''
}

export async function ping (cfg = { novahd: { base: 'https://novahd.cc' }, providerTimeout: 12000, cacheTtl: { streams: 0 }, externalUrls: false, maxStreams: 4 }) {
  try {
    const r = await getStreams('movie', { tmdb: 550 }, {}, cfg)
    const direct = (r.streams || []).filter(s => s.url)
    return {
      ok: direct.length > 0,
      direct: direct.length,
      note: direct.length ? 'real manifests' : 'reachable, but only placeholder playlists right now',
      sample: direct[0]?.url?.slice(0, 64) || null
    }
  } catch (err) {
    return { ok: false, error: err?.message }
  }
}
