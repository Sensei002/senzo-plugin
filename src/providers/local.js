// Adapters that expose the standalone CommonJS scrapers through the optional
// Stremio HTTP addon server. The local SENZO plugin contract remains unchanged.
import { createRequire } from 'node:module'
import { makeStream } from '../lib/streams.js'

const require = createRequire(import.meta.url)

const DEFINITIONS = {
  cno: {
    label: 'Cno',
    homepage: 'https://cno.to',
    supports: ['movie', 'series'],
    description: 'Sealed HLS masters with verified resolution ladders.'
  },
  '4khdhub': {
    label: '4KHDHub',
    homepage: 'https://4khdhub.one',
    supports: ['movie'],
    description: 'Movie releases with direct, range-verified MP4/MKV downloads.',
    weakness: 'Movie-only: the site publishes season ZIP archives rather than episode files.'
  },
  ctgmovies: {
    label: 'CTGMovies',
    homepage: 'https://ctgmovies.com',
    supports: ['movie', 'series'],
    description: 'Direct MP4/MKV catalog streams with per-file byte verification.'
  },
  desiflix: {
    label: 'DesiFlix',
    homepage: 'https://manifest.desitvhub.eu.org',
    supports: ['movie', 'series'],
    description: 'IMDb-keyed direct streams with audio and file-size labels.'
  },
  vixsrc: {
    label: 'VixSrc',
    homepage: 'https://vixsrc.to',
    supports: ['movie', 'series'],
    description: 'HLS master playlists resolved through the provider embed API.'
  },
  hollymoviehd: {
    label: 'HollyMovieHD',
    homepage: 'https://hollymoviehd.cc',
    supports: ['movie', 'series'],
    description: 'Quality-specific HLS playlists; tests cookie-free access first, with optional session-cookie fallback.'
  }
}

const MODULES = {
  '4khdhub': require('../../providers/4khdhub.js'),
  ctgmovies: require('../../providers/ctgmovies.js'),
  desiflix: require('../../providers/desiflix.js'),
  cno: require('../../providers/cno.js'),
  vixsrc: require('../../providers/vixsrc.js'),
  hollymoviehd: require('../../providers/hollymoviehd.js')
}

function bool (value, fallback) {
  if (value == null || value === '') return fallback
  return /^(1|true|yes|on)$/i.test(String(value))
}

function number (value, fallback, min, max) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, parsed))
}

// Legacy providers read the same global settings contract as SENZO. Set it
// once from the server environment so concurrent addon requests never race
// while changing a shared settings object.
const scraperSettings = {
  ...(globalThis.SCRAPER_SETTINGS && typeof globalThis.SCRAPER_SETTINGS === 'object'
    ? globalThis.SCRAPER_SETTINGS
    : {}),
  tmdbApiKey: process.env.TMDB_API_KEY || process.env.TMDB_KEY || '',
  userAgent: process.env.HOLLY_UA || process.env.UA || '',
  verify: bool(process.env.SCRAPER_VERIFY, true),
  keepUnverified: bool(process.env.DESIFLIX_KEEP_UNVERIFIED, false),
  maxServers: number(process.env.CNO_MAX_SERVERS, 3, 1, 8),
  maxQualities: number(process.env.HOLLY_MAX_QUALITIES, 3, 1, 6),
  budget: number(process.env.SCRAPER_BUDGET_MS, 12000, 1000, 30000),
  cookies: process.env.HOLLY_COOKIES || process.env.HOLLY_COOKIE || '',
  streamCookies: process.env.HOLLY_STREAM_COOKIES || process.env.HOLLY_STREAM_COOKIE || ''
}
globalThis.SCRAPER_SETTINGS = scraperSettings
globalThis.SCRAPER_USER_AGENT = scraperSettings.userAgent || process.env.UA || ''
if (typeof globalThis.SCRAPER_COOKIES !== 'function') {
  globalThis.SCRAPER_COOKIES = {
    ...(globalThis.SCRAPER_COOKIES && typeof globalThis.SCRAPER_COOKIES === 'object'
      ? globalThis.SCRAPER_COOKIES
      : {}),
    'hollymoviehd.cc': scraperSettings.cookies,
    'goodstream.cc': scraperSettings.streamCookies
  }
}

function normalizeStream (id, definition, row) {
  const streams = []
  const url = String(row?.url || '')
  const name = row.name || `Senzo · ${definition.label}`
  const title = row.title || row.name || definition.label
  const quality = row.quality || undefined

  if (/^https?:\/\//i.test(url)) {
    const format = String(row.format || '').toLowerCase()
    const kind = format === 'hls' || format === 'm3u8' || /\.m3u8(?:$|[?#])/i.test(url)
      ? 'hls'
      : 'mp4'

    const stream = makeStream({
      provider: id,
      kind,
      url,
      name,
      title,
      quality,
      lang: row.language || row.lang || '',
      size: row.size || undefined,
      headers: row.headers && typeof row.headers === 'object' ? row.headers : undefined,
      bingeGroup: row.behaviorHints?.bingeGroup,
      notWebReady: row.behaviorHints?.notWebReady === true,
      extra: { via: row.provider || definition.label }
    })

    if (Array.isArray(row.subtitles) && row.subtitles.length) stream.subtitles = row.subtitles
    streams.push(stream)
  }

  // Browser-owned provider players are a separate delivery mode. Only Holly's
  // known player origins are accepted; never turn scraper output into an
  // arbitrary iframe URL. The original media URL remains available as fallback.
  const browserUrl = String(row?.browserUrl || '')
  if (id === 'hollymoviehd' && browserUrl) {
    try {
      const target = new URL(browserUrl)
      if (target.protocol === 'https:' && ['hollymoviehd.cc', 'goodstream.cc'].includes(target.hostname)) {
        const frame = makeStream({
          provider: id,
          kind: 'external',
          externalUrl: target.href,
          name,
          title: title + ' · Browser player',
          quality,
          extra: { via: definition.label }
        })
        frame.format = 'embed'
        streams.push(frame)
      }
    } catch { /* Ignore malformed browser player URLs. */ }
  }

  return streams
}

function createProvider (id, definition) {
  const scraper = MODULES[id]

  return {
    id,
    catalogs: [],
    info () {
      return {
        id,
        label: definition.label,
        homepage: definition.homepage,
        supports: definition.supports,
        style: 'standalone CommonJS local scraper adapter',
        returnTypes: ['direct MP4/MKV', 'HLS'],
        strengths: definition.description,
        ...(definition.weakness ? { weakness: definition.weakness } : {})
      }
    },
    async getStreams (type, ids, opts = {}) {
      if (!definition.supports.includes(type)) return { streams: [] }
      const tmdbId = Number(ids?.tmdb)
      if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return { streams: [] }

      const mediaType = type === 'series' ? 'tv' : 'movie'
      const season = Number(opts.season ?? ids.season) || 1
      const episode = Number(opts.episode ?? ids.episode) || 1
      // Share the canonical TMDB -> IMDb/title mapping with provider scrapers.
      // This avoids each provider doing a separate, sometimes unreliable TMDB lookup.
      const resolvedMeta = {
        imdb: typeof ids?.imdb === 'string' && /^tt[0-9]{6,9}$/.test(ids.imdb) ? ids.imdb : '',
        title: String(opts.name || ids?.name || ''),
        originalTitle: String(ids?.originalTitle || opts.originalTitle || ''),
        year: String(opts.year || ids?.year || '')
      }
      const rows = await scraper.getStreams(tmdbId, mediaType, season, episode, resolvedMeta)
      const streams = (Array.isArray(rows) ? rows : [])
        .flatMap(row => normalizeStream(id, definition, row))

      return { streams, subtitles: [] }
    },
    async ping () {
      try {
        const result = await this.getStreams('movie', { tmdb: 550 }, {})
        const direct = result.streams.length
        return {
          ok: direct > 0,
          direct,
          note: direct ? 'direct streams returned' : (id === 'hollymoviehd'
            ? 'no-cookie request returned no streams; inspect provider logs before adding optional cookies'
            : 'site returned no playable streams')
        }
      } catch (error) {
        return { ok: false, error: String(error?.message || error).slice(0, 180) }
      }
    }
  }
}

export const localProviders = Object.fromEntries(
  Object.entries(DEFINITIONS).map(([id, definition]) => [id, createProvider(id, definition)])
)

export { DEFINITIONS as LOCAL_PROVIDER_DEFINITIONS, normalizeStream }
