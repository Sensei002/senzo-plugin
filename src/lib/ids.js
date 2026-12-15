// Stremio video-id handling + cross-database resolution (imdb <-> tmdb).
//
// Stremio hands the addon a video id that is one of:
//   "tt0468569"                  -> movie or series (IMDb id)
//   "tt0468569:2:5"              -> series, season 2 / episode 5
//   "tmdb:1396" / "tmdbid:1396"  -> used by TMDB-driven catalogs
//   "kitsu:3426"                 -> anime
// NovaHD speaks TMDB and catalog ids are usually IMDb, so everything is
// normalized into { imdb, tmdb, season, episode, name, year }.
import { getJson } from './http.js'
import { idCache } from './cache.js'
import { env } from '../config.js'
import { logger } from '../log.js'

const log = logger('ids')

export const CINEMETA = ['https://v3-cinemeta.strem.io', 'https://cinemeta.strem.io']
export const FILMOT = ['https://www.filmot.io', 'https://filmot.com']
export const TMDB_API = 'https://api.themoviedb.org/3'

// Only send the entitlement header when there actually is a key.
const IDS_KEY = process.env.SENZO_IDS_KEY || ''
const ENTITLEMENT_HEADERS = IDS_KEY ? { 'x-api-key': IDS_KEY } : undefined

/** Split "tt123:2:5" style ids into parts. */
export function parseVideoId (rawId, type = 'movie') {
  const id = String(rawId || '').trim().replace(/\.json$/i, '')
  const out = { imdb: null, tmdb: null, kitsu: null, season: null, episode: null, raw: id }
  if (!id) return out

  const parts = id.split(':')
  let head = parts[0]
  let prefix = null
  if (parts.length > 1 && !/^tt\d+$/i.test(parts[0])) {
    prefix = parts[0].toLowerCase()
    head = parts[1] ?? ''
  }
  const nums = (prefix ? parts.slice(2) : parts.slice(1)).filter(p => /^\d+$/.test(p)).map(Number)

  if (/^tt\d{6,9}$/i.test(head)) out.imdb = head.toLowerCase()
  else if (prefix === 'tmdb' || prefix === 'tmdbid' || /^\d+$/.test(head)) out.tmdb = Number(head)
  if (prefix === 'kitsu') { out.kitsu = Number(head); out.tmdb = null }
  if (prefix === 'imdb' && /^\d+$/.test(head)) out.imdb = `tt${head.padStart(7, '0')}`

  if (nums.length) out.season = nums[0]
  if (nums.length > 1) out.episode = nums[1]
  if (type === 'movie') { out.season = null; out.episode = null }
  return out
}

/** Cinemeta exposes `moviedb_id`, which is the TMDB id for movies *and* series. */
async function cinemetaFetch (type, imdbId) {
  for (const base of CINEMETA) {
    for (const t of (type === 'series' ? ['series', 'movie'] : ['movie', 'series'])) {
      try {
        const data = await getJson(`${base}/meta/${t}/${imdbId}.json`, {
          timeout: 8000, retries: 1, accept: 'json', headers: ENTITLEMENT_HEADERS
        })
        const m = data?.meta
        if (m && (m.name || m.moviedb_id)) return m
      } catch (err) {
        log.debug('cinemeta fail', base, imdbId, err?.message)
      }
    }
  }
  return null
}

// Resolve TMDB metadata through the existing SENZO API first. Its token stays
// server-side in senzo-api; addon instances never need to hold or expose it.
async function tmdbMetaFromSenzoApi (type, tmdbId) {
  if (!tmdbId) return null
  const kind = type === 'series' || type === 'tv' ? 'tv' : 'movie'
  const key = `senzo-tmdb:${kind}:${tmdbId}`
  const cached = idCache.get(key)
  if (cached !== undefined) return cached

  try {
    let base = String(env.senzoApiBase || 'https://senzo-api.vercel.app')
    while (base.endsWith('/')) base = base.slice(0, -1)
    const data = await getJson(`${base}/api/tmdb/${kind}/${encodeURIComponent(String(tmdbId))}`, {
      timeout: 8000, retries: 1, accept: 'json'
    })
    if (!data || typeof data !== 'object') return null
    const candidate = data.imdb_id || data.external_ids?.imdb_id || ''
    const imdb = /^tt[0-9]{6,9}$/.test(String(candidate)) ? String(candidate) : null
    const name = data.title || data.name || null
    const originalTitle = data.original_title || data.original_name || name
    const year = String(data.release_date || data.first_air_date || '').slice(0, 4) || undefined
    const result = { imdb, name, originalTitle, year, tmdb: Number(tmdbId) }
    if (imdb || name) idCache.set(key, result, env.cacheTtl.ids)
    return result
  } catch (err) {
    log.debug('SENZO API TMDB metadata lookup failed', kind, tmdbId, err?.message)
    return null
  }
}

// Positive results only: a transient Cinemeta blip must not pin a title to
// "no metadata" for the whole id TTL.
async function cinemetaMeta (type, imdbId) {
  const key = `cm:${type}:${imdbId}`
  const hit = idCache.get(key)
  if (hit !== undefined) return hit
  const value = await cinemetaFetch(type, imdbId)
  if (value) idCache.set(key, value, env.cacheTtl.ids)
  return value
}

export async function tmdbFromImdb (imdbId) {
  if (!imdbId) return null
  const key = `i2t:${imdbId}`
  return idCache.wrap(key, async () => {
    const meta = await cinemetaMeta('movie', imdbId)
    const direct = Number(meta?.moviedb_id)
    if (Number.isFinite(direct) && direct > 0) return direct
    // Optional fallback: TMDB's /find endpoint when the user supplies a key.
    if (env.tmdbKey) {
      try {
        const qs = new URLSearchParams({ api_key: String(env.tmdbKey), external_source: 'imdb_id' })
        const data = await getJson(TMDB_API + '/find/' + encodeURIComponent(imdbId) + '?' + qs.toString(),
          { timeout: 8000, retries: 1, accept: 'json' })
        const hit = (data && (data.movie_results || data.tv_results) || [])[0]
        if (hit && hit.id) return Number(hit.id)
      } catch (err) { log.debug('tmdb find fail', imdbId, err && err.message) }
    }
    return null
  }, env.cacheTtl.ids)
}

/**
 * TMDB -> IMDb. filmot is the only keyless service that does this; it may be
 * unreachable, in which case catalogs fall back to "tmdb:<id>" entries (the
 * addon still streams those because manifest.idPrefixes includes "tmdb").
 */
export async function imdbFromTmdb (provider, providerId, mediaType = 'movie') {
  if (!providerId) return null
  const key = `r2:${provider}:${mediaType}:${providerId}`
  return idCache.wrap(key, async () => {
    if (provider === 'tmdb') {
      const meta = await tmdbMetaFromSenzoApi(mediaType, providerId)
      if (meta?.imdb) return meta.imdb
    }
    for (const base of FILMOT) {
      for (const path of [`/api/v1/id/${provider}/${providerId}`, `/id/${provider}/${providerId}`]) {
        try {
          const url = `${base}${path}?corr_type=imdb_id&fields=imdb_id`
          const data = await getJson(url, { timeout: 7000, retries: 0, accept: 'json', headers: ENTITLEMENT_HEADERS })
          const rows = Array.isArray(data) ? data : (data?.data ?? data?.results ?? [])
          for (const row of rows || []) {
            const cand = row?.imdb_id || row?.corr_id || row?.id
            if (typeof cand === 'string' && /^tt\d{6,9}$/.test(cand)) return cand
          }
        } catch (err) { log.debug('filmot fail', base, providerId, err?.message) }
      }
    }
    return null
  }, env.cacheTtl.ids)
}

/** Light metadata (name/year/tmdb) used by title-based scrapers. */
export async function lookupMeta (type, ids) {
  const imdb = ids.imdb
  if (imdb) {
    const m = await cinemetaMeta(type, imdb)
    if (m) {
      return {
        name: m.name,
        year: String(m.releaseInfo || m.released || m.year || '').slice(0, 4) || undefined,
        tmdb: m.moviedb_id ? Number(m.moviedb_id) : ids.tmdb || null,
        genres: m.genres || []
      }
    }
  }
  return { name: null, year: null, tmdb: ids.tmdb || null, genres: [] }
}

/**
 * Full resolution used by the stream handler.
 * @returns {Promise<{imdb:string|null, tmdb:number|null, season:number|null, episode:number|null, name?:string, year?:string}>}
 */
export async function resolveIds (type, rawId) {
  const parsed = parseVideoId(rawId, type)
  let { imdb, tmdb } = parsed
  let name
  let originalTitle
  let year

  if (imdb && !tmdb) {
    const m = await cinemetaMeta(type, imdb)
    tmdb = m?.moviedb_id ? Number(m.moviedb_id) : null
    name = m?.name
    year = String(m?.releaseInfo || m?.released || m?.year || '').slice(0, 4) || undefined
  } else if (tmdb && !imdb) {
    const meta = await tmdbMetaFromSenzoApi(type, tmdb)
    imdb = meta?.imdb || await imdbFromTmdb('tmdb', tmdb, type)
    name = meta?.name || undefined
    originalTitle = meta?.originalTitle || undefined
    year = meta?.year
  } else if (parsed.kitsu && !tmdb) {
    const m = await cinemetaMeta('series', `kitsu:${parsed.kitsu}`)
    name = m?.name
    tmdb = m?.moviedb_id ? Number(m.moviedb_id) : null
  }

  if (!name || !year) {
    const light = await lookupMeta(type, { imdb, tmdb })
    name = name || light.name
    year = year || light.year
    tmdb = tmdb || light.tmdb
  }
  return { imdb, tmdb: tmdb ? Number(tmdb) : null, season: parsed.season, episode: parsed.episode, kitsu: parsed.kitsu, name, originalTitle, year }
}
