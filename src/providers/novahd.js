// NovaHD provider - https://novahd.cc
//
// Nova renders a SPA on top of its own JSON API, which makes it the strongest
// of the three sources here (verified against the live site):
//   GET  /api/search?search={q}&page={n}
//   GET  /api/movies?page=&sort=&genre=&year=          (catalog)
//   GET  /api/shows?page=&sort=&genre=&year=           (catalog)
//   GET  /api/trending
//   GET  /api/movies/{tmdbId}   /api/shows/{tmdbId}    (detail + seasons)
//   GET  /api/sources?type=movie|show&tmdbId=[&season=&episode=][&pre=1][&fallback=]
//   GET  /api/sources/dub?ref=&type=&tmdbId=&season=&episode=
//   GET  /api/config  /api/genres
// /api/sources returns HLS playlists served by Nova's own relayer
// (`/api/hls/index.m3u8?e=...`) that play without extra headers, i.e. they work
// as-is in Stremio/Nuvio/Senzo.
import { getJson, looksLikeChallenge } from '../lib/http.js'
import { streamCache } from '../lib/cache.js'
import { imdbFromTmdb } from '../lib/ids.js'
import { makeStream, label } from '../lib/streams.js'
import { abs } from '../lib/playlist.js'
import { logger } from '../log.js'

const log = logger('novahd')
export const id = 'novahd'

const TMDB_IMG = 'https://image.tmdb.org/t/p/'
const VISITOR = `senzo-${Math.random().toString(36).slice(2, 12)}`

const base = cfg => (cfg?.novahd?.base || 'https://novahd.cc').replace(/\/+$/, '')
const hdrs = cfg => ({ Accept: 'application/json, text/plain, */*', 'X-Nova-Visitor': VISITOR, 'X-Senzo-Client': 'senzo-plugin' })

export function info () {
  return {
    id,
    label: label(id),
    homepage: base(),
    supports: ['movie', 'series'],
    style: 'first-party JSON API (no HTML scraping)',
    sources: ['Falcon', 'Viper', 'Titan', 'Orion', 'Torrent'],
    returnTypes: ['hls', 'external (watch page)', 'subtitles'],
    strengths: "returns ready-to-play HLS from Nova's own relayer; includes subtitles; fast",
    weakness: 'TMDB-keyed, so catalog ids are tmdb:<id> unless a tmdb->imdb map is reachable'
  }
}

async function apiJson (path, cfg, ttl) {
  const url = `${base(cfg)}${path}`
  const key = `nova:${url}`
  const run = () => getJson(url, { headers: hdrs(cfg), timeout: cfg.providerTimeout, retries: 1, accept: 'json' })
  return ttl ? streamCache.wrap(key, run, ttl) : run()
}

/* -------------------------------- stream ---------------------------------- */

export async function getStreams (type, ids, opts, cfg) {
  const kind = type === 'series' ? 'show' : 'movie'
  const tmdb = await resolveTmdb(type, ids, cfg)
  if (!tmdb) return { streams: [] }

  const q = new URLSearchParams({ type: kind, tmdbId: String(tmdb) })
  if (kind === 'show') {
    q.set('season', String(opts.season || 1))
    q.set('episode', String(opts.episode || 1))
  }
  const data = await apiJson(`/api/sources?${q}`, cfg, cfg.cacheTtl.streams).catch(err => {
    log.warn('sources failed', err?.message)
    return null
  })
  if (!data) return { streams: [] }

  const streams = []
  const sources = Array.isArray(data.sources) ? data.sources : []

  for (const src of sources) {
    if (!src?.url) continue
    const quality = src.quality || matchQuality(src.name)
    const lang = normLang(src.language)
    const headers = cleanHeaders(src.headers)
    streams.push(makeStream({
      provider: id,
      kind: src.type === 'mp4' || /\.mp4(\?|$)/i.test(src.url) ? 'mp4' : 'hls',
      url: abs(src.url, base(cfg)),
      name: prettyName(src, quality),
      title: describe(src.provider || 'Nova', '', lang, src.type),
      quality,
      lang,
      headers,
      bingeGroup: `senzo-nova-${(src.provider || 'x').toLowerCase()}-${(quality || 'auto').toLowerCase()}`,
      flags: data.popcorn ? ['premium'] : [],
      extra: { via: src.provider }
    }))

    // Titles offered in "dub" mode expose a second endpoint per source ref.
    if (src.ref) {
      const dub = await fetchDub(src, kind, tmdb, opts, cfg).catch(() => null)
      if (dub) streams.push(...dub)
    }
  }

  const subtitles = (data.subtitles || []).slice(0, 15)
    .map(s => ({
      url: abs(s.url || s.file || '', base(cfg)),
      lang: s.code || normLang(s.language) || 'eng',
      name: s.language || s.name || 'subtitles'
    }))
    .filter(s => /^https?:/.test(s.url))

  if (cfg.externalUrls) {
    streams.push(makeStream({
      provider: id,
      externalUrl: watchUrl(cfg, kind, tmdb, opts),
      kind: 'external',
      name: 'NovaHD · web player',
      title: 'open in browser (no header tricks needed)'
    }))
  }
  return { streams, subtitles }
}

async function fetchDub (src, kind, tmdb, opts, cfg) {
  const q = new URLSearchParams({ ref: src.ref, type: kind, tmdbId: String(tmdb) })
  if (kind === 'show') {
    q.set('season', String(opts.season || 1))
    q.set('episode', String(opts.episode || 1))
  }
  const data = await apiJson(`/api/sources/dub?${q}`, cfg, cfg.cacheTtl.streams)
  const out = []
  for (const d of data?.sources || []) {
    if (!d?.url) continue
    const lang = normLang(d.language)
    out.push(makeStream({
      provider: id,
      kind: 'hls',
      url: abs(d.url, base(cfg)),
      name: d.name || `NovaHD · dub ${lang || ''}`.trim(),
      title: describe(d.provider || 'Nova', '', lang, d.type) + ' · dub',
      quality: d.quality || matchQuality(d.name),
      lang,
      headers: cleanHeaders(d.headers),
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
//                                          popularity | firstAirDate | createdAt (shows)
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

async function genreList (cfg) {
  const data = await apiJson('/api/genres', cfg, 24 * 60 * 60 * 1000).catch(() => null)
  return data || {}
}

export async function getCatalog (catalogId, extra = {}, cfg) {
  const spec = CATALOGS[catalogId] || CATALOGS.senzo_trending
  const page = Math.max(1, 1 + Math.floor(Number(extra.skip || 0) / 20))

  let data
  if (extra.search) {
    data = await apiJson(`/api/search?search=${encodeURIComponent(extra.search)}&page=${page}`, cfg, cfg.cacheTtl.catalog)
  } else if (spec.kind === 'trending') {
    data = await apiJson('/api/trending', cfg, cfg.cacheTtl.catalog)
  } else {
    const q = new URLSearchParams({ page: String(page), sort: spec.sort })
    if (extra.genre) q.set('genre', extra.genre)
    if (extra.year) q.set('year', String(extra.year).slice(0, 4))
    data = await apiJson(`/api/${spec.path}?${q}`, cfg, cfg.cacheTtl.catalog)
  }

  const wantType = spec.type === 'series' ? 'show' : 'movie'
  const results = (data?.results || [])
    .filter(item => item?.tmdbId)
    .filter(item => spec.kind === 'trending' || !item.type || item.type === wantType)
    .slice(0, 40)

  // Catalogs default to `tmdb:<id>` (works: manifest.idPrefixes includes "tmdb").
  // idmode=imdb additionally hops through filmot, which costs a request per item.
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

/** Adds the site's genres as extra catalog rows (nice for Nuvio discover tabs). */
export async function discoverExtras (cfg) {
  const genres = await genreList(cfg)
  return genres
}

/* --------------------------------- utils ---------------------------------- */

/** Small concurrency limiter so catalog mapping stays fast. */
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

function describe (provider, quality, lang, type) {
  return [quality ? quality.toUpperCase() : '', provider, lang && lang !== 'eng' ? lang.toUpperCase() : '', type && type !== 'hls' ? type.toUpperCase() : '']
    .filter(Boolean)
    .join(' · ') || 'HLS'
}

function normLang (v = '') {
  const s = String(v).toLowerCase()
  const table = [
    [/german|deutsch|\bde\b/, 'ger'],
    [/spanish|castell|espa|\bes\b/, 'spa'],
    [/french|francais|\bfr\b/, 'fre'],
    [/italian|\bit\b/, 'ita'],
    [/portug|brazil|\bpt\b/, 'por'],
    [/hindi|tamil|telugu|malyalam/, 'hin'],
    [/japanese|anime|\bja\b|\bjp\b/, 'jpn'],
    [/korean|\bko\b/, 'kor'],
    [/chinese|\bzh\b|\bcn\b/, 'chi'],
    [/turkish|\btr\b/, 'tur'],
    [/english|\ben\b|multi/, 'eng']
  ]
  for (const [re, code] of table) if (re.test(s)) return code
  return s ? s.slice(0, 3) : ''
}

export async function ping (cfg = { novahd: { base: base() }, providerTimeout: 9000, cacheTtl: { streams: 0 } }) {
  try {
    const data = await apiJson('/api/trending', cfg, 0)
    const blocked = looksLikeChallenge(JSON.stringify(data || '').slice(0, 200))
    return { ok: Array.isArray(data?.results) && data.results.length > 0, items: (data?.results || []).length, blocked }
  } catch (err) {
    return { ok: false, error: err?.message }
  }
}
