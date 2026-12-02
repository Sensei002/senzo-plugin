// 1Flex provider - https://www.1flex.org
//
// Next.js app. Two useful back-ends (verified against the public build):
//   GET https://db.1flex.org/movie/{tmdbId}          -> TMDB-shaped detail (+imdb_id)
//   GET https://db.1flex.org/tv/{tmdbId}             -> series detail
//   GET https://db.1flex.org/tv/{tmdbId}/season/{n}  -> episodes
//   GET https://api.viduki.net/embed_providers?site=1flex
//        -> { providers: [ { id, name, movie, tv } ] }   (also ships { stream: {url} })
// Watch pages: {base}/play?id={tmdbId}&type=movie&token=1flex
//
// The `providers[].movie|tv` values are iframe URLs of player hosts (vidlink.pro,
// vidfast, vidzee, viduki). Those players build the media URL client-side, so we
// try to extract it with generic rules and otherwise return the page as an
// externalUrl. Direct results are served with the Referer the host expects
// (or through /proxy, which injects it).
import { getJson, request } from '../lib/http.js'
import { streamCache } from '../lib/cache.js'
import { resolveEmbed, hostLabel, fill } from '../lib/embeds.js'
import { makeStream, label } from '../lib/streams.js'
import { logger } from '../log.js'

const log = logger('flexplay')
export const id = 'flexplay'

const state = { providers: null, at: 0 }

export function info () {
  return {
    id,
    label: label(id),
    homepage: 'https://www.1flex.org',
    supports: ['movie', 'series'],
    style: 'Next.js app + separate metadata/player hosts',
    sources: ['viduki', 'vidlink', 'vidfast', 'vidy', 'vidrock', 'vidzee'],
    returnTypes: ['external (player page)', 'hls when a rule cracks the embed'],
    strengths: 'clean metadata API (db.1flex.org) + a rotating player-server list',
    weakness: 'player hosts build the media URL client-side (vidlink even signs it with wasm), so most entries are player pages'
  }
}

function base (cfg) {
  return cfg.flexplay.base
}
function api (cfg) {
  return cfg.flexplay.api
}

async function detail (type, tmdbId, cfg) {
  const path = type === 'series' ? `/tv/${tmdbId}` : `/movie/${tmdbId}`
  const key = `flex:detail:${path}`
  return streamCache.wrap(key, () => getJson(`${api(cfg)}${path}`, {
    timeout: cfg.providerTimeout, retries: 1, accept: 'json',
    origin: base(cfg), referer: base(cfg) + '/'
  }), cfg.cacheTtl.ids)
}

/** The live server list, cached in module state as the site does in localStorage. */
export async function embedProviders (cfg, force = false) {
  if (!force && state.providers && Date.now() - state.at < 10 * 60 * 1000) return state.providers
  try {
    const data = await getJson(`${cfg.flexplay.embedApi}/embed_providers?site=1flex`, {
      timeout: cfg.providerTimeout, retries: 1, accept: 'json',
      origin: base(cfg), referer: base(cfg) + '/'
    })
    const list = Array.isArray(data?.providers) ? data.providers : []
    if (list.length) {
      state.providers = list
      state.at = Date.now()
    }
    return list
  } catch (err) {
    log.warn('embed_providers failed', err?.message)
    return state.providers || []
  }
}

const FALLBACK_TEMPLATES = [
  { id: 'VIDLINK', name: 'VidLink', movie: 'https://vidlink.pro/movie/{tmdb}', tv: 'https://vidlink.pro/tv/{tmdb}/{season}/{episode}' },
  { id: 'VIDFAST', name: 'VidFast', movie: 'https://vidfast.pro/movie/{tmdb}?autoPlay=true', tv: 'https://vidfast.pro/tv/{tmdb}/{season}/{episode}?autoPlay=true' },
  { id: 'VIDZEE', name: 'VidZee', movie: 'https://player.vidzee.wtf/movie/{tmdb}', tv: 'https://player.vidzee.wtf/tv/{tmdb}/{season}/{episode}' }
]

export async function getStreams (type, ids, opts, cfg, ctx = {}) {
  const { tmdb } = ids
  if (!tmdb) return { streams: [] }
  const season = opts.season || ids.season || 1
  const episode = opts.episode || ids.episode || 1
  const kind = type === 'series' ? 'tv' : 'movie'

  const providers = await embedProviders(cfg)
  const list = providers.length ? providers : FALLBACK_TEMPLATES
  // 1flex templates use {id}/{tmdb} for the TMDB id and {s}/{e} for S/E.
  const vars = { tmdb, id: tmdb, season, episode, s: season, e: episode, name: '' }
  const out = []
  const seen = new Set()

  // Resolve every embed at once: a sequential loop over 8 hosts can never
  // finish inside the registry's per-provider budget.
  const jobs = []
  for (const p of list.slice(0, 8)) {
    const template = kind === 'tv' ? (p.tv || p.series) : (p.movie || p.film)
    if (!template || typeof template !== 'string') continue
    let url
    try { url = fill(template, vars) } catch { continue }
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue
    seen.add(url)
    jobs.push((async () => {
      const meta = await resolveEmbed(url, {
        cookies: cfg.flexplay.cookies,
        solver: cfg.cfSolver,
        depth: 1,
        timeout: Math.min(4000, cfg.providerTimeout || 4000)
      }).catch(err => { log.debug('embed failed', url, err?.message); return null })

      const found = meta?.streams || []
      if (found.length) {
        return found.slice(0, 2).map(cand => makeStream({
          provider: id,
          kind: /\.m3u8/i.test(cand.url) ? 'hls' : 'mp4',
          url: cand.url,
          name: `1Flex · ${p.name || p.id || hostLabel(url)}`,
          title: [cand.quality, hostLabel(url)].filter(Boolean).join(' · '),
          quality: cand.quality,
          headers: meta.headers && Object.keys(meta.headers).length ? meta.headers : { Referer: base(cfg) + '/' },
          bingeGroup: `senzo-flex-${String(p.id || 'x').toLowerCase()}`
        }))
      }
      if (cfg.externalUrls) {
        return [makeStream({
          provider: id,
          kind: 'external',
          externalUrl: url,
          name: `1Flex · ${p.name || p.id || hostLabel(url)}`,
          title: meta?.blocked ? 'player page (Cloudflare, open in browser)' : 'player page (open in browser)'
        })]
      }
      return []
    })())
  }
  for (const group of await Promise.all(jobs)) out.push(...group)

  // The native watch page is the most robust "it just works" entry.
  if (cfg.externalUrls) {
    out.push(makeStream({
      provider: id,
      kind: 'external',
      externalUrl: `${base(cfg)}/play?id=${tmdb}&type=${kind === 'tv' ? 'tv' : 'movie'}&token=${cfg.flexplay.token}&server=MAIN_1`,
      name: '1Flex · web player',
      title: 'open in browser'
    }))
  }
  return { streams: out }
}

/**
 * Catalog helper: 1Flex has no public search API, but its sitemap exposes every
 * playable TMDB id, which we turn into IMDb ids for Stremio catalogs.
 */
export async function idsFromSitemap (cfg, kind = 'movie', page = 0) {
  const url = `${base(cfg)}/${kind === 'tv' ? 'tv' : 'movie'}/sitemap/${page}.xml`
  const key = `flex:sitemap:${url}`
  return streamCache.wrap(key, async () => {
    const text = await request(url, { timeout: cfg.providerTimeout, retries: 1, accept: 'any' }).then(r => r.body)
    const ids = [...new Set([...text.matchAll(/[?&]id=(\d+)&type=(?:movie|tv)/g)].map(m => Number(m[1])))]
    return ids
  }, 24 * 60 * 60 * 1000).catch(err => { log.warn('sitemap failed', err?.message); return [] })
}

/**
 * Catalog helper: 1Flex has no public search API, but its sitemap exposes every
 * playable TMDB id. Kept for tooling (`/api-usage`), not mounted as a catalog.
 */
export async function ping (cfg = { flexplay: { base: 'https://www.1flex.org', api: 'https://db.1flex.org', embedApi: 'https://api.viduki.net' }, providerTimeout: 9000, cacheTtl: { streams: 0, ids: 0 } }) {
  const meta = await detail('movie', 550, cfg).catch(() => null)
  const providers = await embedProviders(cfg, true).catch(() => [])
  return {
    ok: !!meta?.id,
    imdb: meta?.imdb_id || null,
    title: meta?.title,
    servers: providers.length ? providers.map(p => p.id) : (providers && providers.length === 0 ? 'unavailable' : 'unavailable')
  }
}

export { detail }
