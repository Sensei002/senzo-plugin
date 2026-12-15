// Runtime configuration: environment defaults, overridable per-request through
// the query string of /manifest.json (that is how Stremio stores addon config).
export const PROVIDER_IDS = [
  'novahd',
  'cno',
  '4khdhub',
  'ctgmovies',
  'desiflix',
  'vixsrc',
  'hollymoviehd'
]

export const PROVIDER_LABELS = {
  novahd: 'NovaHD',
  cno: 'Cno',
  '4khdhub': '4KHDHub',
  ctgmovies: 'CTGMovies',
  desiflix: 'DesiFlix',
  vixsrc: 'VixSrc',
  hollymoviehd: 'HollyMovieHD'
}

function trimTrailingSlashes (value) {
  let result = String(value || '')
  while (result.endsWith('/')) result = result.slice(0, -1)
  return result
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
  // Keep NovaHD as the backwards-compatible default. Opt into the other local
  // scrapers with PROVIDERS or select them in /configure.
  providers: normalizeProviders(csv(process.env.PROVIDERS, 'novahd')),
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
  tmdbKey: process.env.TMDB_API_KEY || process.env.TMDB_KEY || '',
  idsKey: process.env.FILMOT_API_KEY || process.env.SENZO_IDS_KEY || '',
  // Reuse SENZO's server-side TMDB proxy; the TMDB token stays in senzo-api.
  senzoApiBase: trimTrailingSlashes(process.env.SENZO_API_BASE_URL || 'https://senzo-api.vercel.app'),
  novahd: {
    base: (process.env.NOVAHD_BASE || 'https://novahd.cc').replace(/\/+$/, '')
  }
}

/**
 * Merge per-request query config over the environment defaults.
 * Supported keys: providers, quality, maxstreams, proxy, external, timeout,
 * novabase, tmdbkey, idkey, nocache, debug
 */
export function buildConfig (query = {}) {
  const q = {}
  for (const [k, v] of Object.entries(query)) q[k.toLowerCase()] = v

  const cfg = {
    ...structuredCloneLite(env),
    providers: normalizeProviders(csv(q.providers, env.providers.join(','))),
    maxStreams: num(q.maxstreams ?? q.max, env.maxStreams),
    providerTimeout: num(q.timeout ?? q.t, env.providerTimeout),
    externalUrls: bool(q.external ?? q.externalurl, env.externalUrls),
    useProxy: String(q.proxy ?? env.useProxy).toLowerCase(),
    qualityFilter: (q.quality || 'all').toLowerCase(),
    idMode: (q.idmode || process.env.ID_MODE || 'tmdb').toLowerCase(),
    languageFilter: (q.language || q.lang || 'all').toLowerCase(),
    debug: bool(q.debug, false)
  }

  // novabase arrives in a public request query string. Keep host selection under
  // operator control (NOVAHD_BASE); callers may only adjust a path on that same
  // origin, never make the server fetch an arbitrary host.
  if (typeof q.novabase === 'string' && q.novabase) {
    try {
      const trusted = new URL(env.novahd.base)
      const requested = new URL(q.novabase, trusted)
      if (requested.origin === trusted.origin && !requested.username && !requested.password) {
        requested.search = ''
        requested.hash = ''
        cfg.novahd.base = requested.href.replace(/\/+$/, '')
      }
    } catch { /* ignore untrusted or malformed per-request host overrides */ }
  }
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
