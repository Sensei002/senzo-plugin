// Runtime configuration: environment defaults, overridable per-request through
// the query string of /manifest.json (that is how Stremio stores addon config).
import { logger } from './log.js'

const log = logger('config')

export const PROVIDER_IDS = ['novahd', 'hollymoviehd', 'flexplay']

export const PROVIDER_LABELS = {
  novahd: 'NovaHD',
  hollymoviehd: 'HollyMovieHD',
  flexplay: '1Flex'
}

const num = (v, def) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : def
}
const bool = (v, def) => {
  if (v === undefined || v === null || v === '') return def
  return /^(1|true|yes|on)$/i.test(String(v))
}

function csv (v, def) {
  const list = String(v ?? def ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  return list.length ? list : def ? String(def).split(',').map(s => s.trim()) : []
}

function normalizeProviders (list) {
  const seen = new Set()
  const out = []
  for (const p of list) {
    const id = PROVIDER_IDS.find(x => x === p || x.startsWith(p))
    if (id && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out.length ? out : ['novahd']
}

export const env = {
  port: num(process.env.PORT, 7000),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  providers: normalizeProviders(csv(process.env.PROVIDERS, 'novahd,hollymoviehd,flexplay')),
  maxStreams: num(process.env.MAX_STREAMS, 12),
  providerTimeout: num(process.env.PROVIDER_TIMEOUT, 9000),
  cacheTtl: {
    streams: num(process.env.CACHE_TTL_STREAMS, 6 * 60 * 60 * 1000),
    catalog: num(process.env.CACHE_TTL_CATALOG, 60 * 60 * 1000),
    ids: num(process.env.CACHE_TTL_IDS, 7 * 24 * 60 * 60 * 1000)
  },
  useProxy: (process.env.USE_PROXY || 'auto').toLowerCase(),
  externalUrls: bool(process.env.EXTERNAL_URLS, true),
  ua: process.env.UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  // Global FlareSolverr, used for any Cloudflare-fronted embed host.
  cfSolver: process.env.SENZO_CF_SOLVER || '',
  // Optional: TMDB v3 key (imdb->tmdb fallback) and filmot key (tmdb->imdb, used
  // by catalogs). The addon works without either.
  tmdbKey: process.env.TMDB_API_KEY || process.env.TMDB_KEY || '',
  idsKey: process.env.FILMOT_API_KEY || process.env.SENZO_IDS_KEY || '',
  novahd: {
    base: (process.env.NOVAHD_BASE || 'https://novahd.cc').replace(/\/+$/, '')
  },
  hollywood: {
    base: (process.env.HOLLYMOVIEHD_BASE || 'https://hollymoviehd.cc').replace(/\/+$/, ''),
    cookies: process.env.HOLLYMOVIEHD_COOKIES || '',
    ua: process.env.HOLLYMOVIEHD_UA || process.env.UA || '',
    solver: process.env.HOLLYMOVIEHD_SOLVER || process.env.SENZO_CF_SOLVER || '',
    extraEmbeds: csv(process.env.HOLLYMOVIEHD_EMBEDS, '')
  },
  flexplay: {
    base: (process.env.FLEXPLAY_BASE || 'https://www.1flex.org').replace(/\/+$/, ''),
    api: (process.env.FLEXPLAY_API || 'https://db.1flex.org').replace(/\/+$/, ''),
    embedApi: (process.env.FLEXPLAY_EMBED_API || 'https://api.viduki.net').replace(/\/+$/, ''),
    cookies: process.env.FLEXPLAY_COOKIES || '',
    token: process.env.FLEXPLAY_TOKEN || '1flex'
  }
}

/**
 * Merge per-request query config over the environment defaults.
 * Supported keys: providers, quality, maxstreams, proxy, external, timeout,
 * hollycookies, hollyua, novapasskey, debug
 */
export function buildConfig (query = {}) {
  const q = {}
  for (const [k, v] of Object.entries(query)) q[k.toLowerCase()] = v

  const cfg = {
    ...structuredCloneLite(env),
    providers: normalizeProviders(csv(q.providers, env.providers.join(','))),
    maxStreams: num(q.maxstreams ?? q.max, env.maxStreams),
    providerTimeout: num(q.timeout, env.providerTimeout),
    externalUrls: bool(q.external ?? q.externalurl, env.externalUrls),
    useProxy: String(q.proxy ?? env.useProxy).toLowerCase(),
    qualityFilter: (q.quality || 'all').toLowerCase(),
    // 'tmdb' (default, offline-friendly) | 'imdb' (filmot hop per catalog item)
    idMode: (q.idmode || process.env.ID_MODE || 'tmdb').toLowerCase(),
    languageFilter: (q.language || q.lang || 'all').toLowerCase(),
    debug: bool(q.debug, false)
  }

  if (q.hollycookies) cfg.hollywood.cookies = decodeURIComponent(String(q.hollycookies))
  if (q.hollyua) cfg.hollywood.ua = decodeURIComponent(String(q.hollyua))
  if (q.hollybase) cfg.hollywood.base = String(q.hollybase).replace(/\/+$/, '')
  if (q.novabase) cfg.novahd.base = String(q.novabase).replace(/\/+$/, '')
  if (q.flexbase) cfg.flexplay.base = String(q.flexbase).replace(/\/+$/, '')
  if (q.tmdbkey) cfg.tmdbKey = String(q.tmdbkey)
  if (q.idkey || q.filmotkey) cfg.idsKey = String(q.idkey || q.filmotkey)

  cfg.cache = !bool(q.nocache, false)
  return cfg
}

function structuredCloneLite (value) {
  return JSON.parse(JSON.stringify(value))
}

export function describeConfig (cfg) {
  return {
    providers: cfg.providers.join(','),
    quality: cfg.qualityFilter,
    maxStreams: cfg.maxStreams,
    proxy: cfg.useProxy,
    idMode: cfg.idMode,
    external: cfg.externalUrls
  }
}

export function warnIfStale (cfg) {
  if (cfg.hollywood.cookies && !cfg.hollywood.ua) {
    log.warn('HOLLYMOVIEHD_COOKIES set without HOLLYMOVIEHD_UA - cf_clearance is bound to the UA that minted it')
  }
}
