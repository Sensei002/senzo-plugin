// HollyMovieHD provider - https://hollymoviehd.cc
//
// A Cloudflare-fronted WordPress site with an IMDb/TMDB-tagged catalogue:
//   GET  {base}/search/{query}/                 -> post slugs  /{title}-{year}/
//   GET  {base}/{slug}-{year}/                  -> markup with data-streamkey + data-wpnonce
//   POST {base}/wp-admin/admin-ajax.php
//        action=ajax_getlinkstream&streamkey&nonce&imdbid&tmdbid
//        -> { servers_iframe: { streamsvr, ... }, subtitles: [], mq: [ { title, servers_iframe } ] }
//   `streamsvr` is an embed page (goodstream.cc / flashstream.cc / playhydrax.com);
//   lib/embeds.js turns those into .m3u8/.mp4 links.
//
// Cloudflare: a bare fetch is answered with a "Just a moment" interstitial, so
// direct streams need either HOLLYMOVIEHD_COOKIES(+HOLLYMOVIEHD_UA) or a
// FlareSolverr at HOLLYMOVIEHD_SOLVER. Without that, the provider still exposes
// the post pages as externalUrl streams, which always work in a browser.
import * as cheerio from 'cheerio'
import { request, looksLikeChallenge } from '../lib/http.js'
import { streamCache } from '../lib/cache.js'
import { resolveEmbed, hostLabel } from '../lib/embeds.js'
import { makeStream, label } from '../lib/streams.js'
import * as cf from '../lib/cfsolver.js'
import { logger } from '../log.js'

const log = logger('hollymoviehd')
export const id = 'hollymoviehd'

const AJAX_PATH = '/wp-admin/admin-ajax.php'
const BLOCKED_WORDS = /^(search|page|genre|director|stars|release-year|movies|shows|anime|top-movies|most-viewed|recommended|most-popular-movies|imdb-top-250|top-box-office|request|account|dmca|contact|about|feed|sample-page|wp-login|wp-json)$/i

/** Cleared CF session, shared by every request of this process. */
const state = { cookies: '', ua: '', at: 0, challenged: false }

export function info () {
  return {
    id,
    label: label(id),
    homepage: 'https://hollymoviehd.cc',
    supports: ['movie'],
    style: 'WordPress + admin-ajax player endpoints',
    sources: ['goodstream.cc', 'flashstream.cc', 'playhydrax.com'],
    returnTypes: ['hls/mp4 via rules.js (needs a CF session)', 'external (post page)'],
    strengths: 'big movie library, several servers per title, subtitles attached',
    weakness: 'Cloudflare interstitial on both the site and its embed hosts - cookies or FlareSolverr required for deep links'
  }
}

function cfgDefault () {
  return { base: 'https://hollymoviehd.cc', cookies: '', ua: '', solver: '', extraEmbeds: [] }
}

function h (cfg) {
  return { ...cfgDefault(), ...(cfg?.hollywood || {}) }
}

function sessionHeaders (cfg) {
  const c = h(cfg)
  const cookie = c.cookies || state.cookies
  const ua = c.ua || state.ua || cfg.ua
  return { cookie, ua }
}

async function get (url, cfg, { method = 'GET', body, headers, accept = 'html' } = {}) {
  const c = h(cfg)
  const { cookie, ua } = sessionHeaders(cfg)
  const opts = {
    method,
    body,
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(headers || {}) },
    ua,
    referer: c.base + '/',
    timeout: cfg.providerTimeout + 3000,
    retries: 0,
    accept
  }
  const res = await request(url, opts)
  if (!looksLikeChallenge(res.body)) { state.challenged = false; return res }

  state.challenged = true
  if (c.solver && Date.now() - state.at > 10 * 60 * 1000) {
    const solved = await cf.solve(c.solver, url, { session: 'hollymoviehd' })
    if (solved?.cookies || solved?.ua) {
      state.cookies = solved.cookies || state.cookies
      state.ua = solved.ua || state.ua
      state.at = Date.now()
      log.info('cloudflare solved via FlareSolverr, retrying request')
      const retry = await request(url, {
        ...opts,
        headers: { Cookie: solved.cookies || cookie, ...(headers || {}) },
        ua: solved.ua || ua
      })
      state.challenged = looksLikeChallenge(retry.body)
      return retry
    }
  }
  return res
}

/** Search page -> candidate posts. */
export async function search (query, cfg) {
  const c = h(cfg)
  const url = `${c.base}/search/${encodeURIComponent(String(query).trim().replace(/\s+/g, '+'))}/`
  const key = `holly:search:${url}`
  const run = async () => {
    const res = await get(url, cfg)
    if (looksLikeChallenge(res.body)) throw Object.assign(new Error('cloudflare challenge'), { code: 'CF' })
    const $ = cheerio.load(res.body)
    const items = []
    const seen = new Set()
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || ''
      const m = href.match(/^https?:\/\/[^/]+\/([a-z0-9][a-z0-9\-]*?)-(\d{4})\/?$/i)
      if (!m) return
      const slug = m[1].toLowerCase()
      if (seen.has(slug) || BLOCKED_WORDS.test(slug) || slug.length < 3) return
      seen.add(slug)
      const img = $(el).find('img').first()
      items.push({
        slug: `${m[1]}-${m[2]}`,
        url: `${c.base}/${m[1]}-${m[2]}/`,
        title: ($(el).text() || img.attr('alt') || m[1]).replace(/\s+/g, ' ').trim(),
        year: Number(m[2]),
        poster: img.attr('src') || img.attr('data-src') || undefined
      })
    })
    return items
  }
  return (cfg.cacheTtl.catalog ? streamCache.wrap(key, run, cfg.cacheTtl.catalog) : run())
    .catch(err => {
      if (err?.code === 'CF') throw err
      log.warn('search failed', err?.message)
      return []
    })
}

/** Player keys (`data-streamkey` / `data-wpnonce`) inside a post page. */
async function findPlayerKeys (postUrl, cfg) {
  const key = `holly:keys:${postUrl}`
  return streamCache.wrap(key, async () => {
    const res = await get(postUrl, cfg)
    if (looksLikeChallenge(res.body)) throw Object.assign(new Error('cloudflare challenge'), { code: 'CF' })
    const pairs = []
    const globalNonce = (res.body.match(/data-(?:wp)?nonce=["']([a-z0-9]{6,20})["']/i) || [])[1] || ''
    for (const m of res.body.matchAll(/<[a-z]+[^>]*data-streamkey=["']([^"']+)["'][^>]*>/gi)) {
      const tag = m[0]
      pairs.push({
        streamkey: m[1],
        nonce: (tag.match(/data-(?:wp)?nonce=["']([a-z0-9]{6,20})["']/i) || [])[1] || globalNonce,
        title: (tag.match(/data-(?:title|name)=["']([^"']+)["']/i) || [])[1] || ''
      })
    }
    const inline = [...new Set([...res.body.matchAll(/https?:\/\/(?:goodstream|flashstream)\.cc\/embed\/[A-Za-z0-9_\-]+[^\s"'<>]*/gi)].map(m => m[0]))]
    return { pairs, inline }
  }, cfg.cacheTtl.streams)
}

/** The ajax call that converts a streamkey into server iframe URLs. */
async function getLinkStream ({ streamkey, nonce, imdb, tmdb, referer }, cfg) {
  const c = h(cfg)
  const { cookie, ua } = sessionHeaders(cfg)
  const form = new URLSearchParams({
    action: 'ajax_getlinkstream',
    streamkey,
    nonce,
    imdbid: imdb || '',
    tmdbid: tmdb ? String(tmdb) : ''
  })
  const res = await request(`${c.base}${AJAX_PATH}`, {
    method: 'POST',
    body: form.toString(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      ...(cookie ? { Cookie: cookie } : {})
    },
    ua,
    referer,
    origin: c.base,
    timeout: cfg.providerTimeout + 2000,
    retries: 1,
    accept: 'json'
  })
  if (typeof res.body === 'string' && res.body.trim() === '0') return {}
  return res.json || {}
}

/** Flatten the ajax payload into `[{name, url, quality}]` servers. */
export function collectServers (payload, cfg) {
  const c = h(cfg)
  const servers = new Map()
  const add = (name, url, quality) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return
    const key = url.split('#')[0]
    if (servers.has(key)) return
    const q = quality || (url.match(/(\d{3,4})p/i) || [])[1] || ''
    servers.set(key, { url, name: String(name || hostLabel(url)).toLowerCase(), quality: q.toLowerCase() })
  }

  add('primary', payload?.servers_iframe?.streamsvr)
  for (const [name, url] of Object.entries(payload?.servers_iframe || {})) {
    if (name !== 'streamsvr') add(name, url)
  }
  for (const item of payload?.mq || []) {
    const quality = (item?.title || '').match(/(\d{3,4})p/i)?.[1]?.toLowerCase() || String(item?.tag || '').toLowerCase()
    for (const [name, url] of Object.entries(item?.servers_iframe || {})) add(name, url, quality)
    add(item?.title || 'download', item?.url, quality)
  }
  // Operator-supplied templates: e.g. "https://flashstream.cc/download/{keyid}"
  const keyid = payload?.mq?.[0]?.keyid || payload?.servers_iframe?.streamsvr?.match(/embed\/([^/?#]+)/)?.[1] || ''
  const e = payload?.servers_iframe?.streamsvr?.match(/[?&]e=([^&]+)/)?.[1] || ''
  for (const tpl of c.extraEmbeds) {
    const url = String(tpl).replace(/\{keyid\}/g, keyid).replace(/\{e\}/g, e).replace(/\{streamkey\}/g, keyid)
    if (url && !url.includes('{')) add('custom', url)
  }
  return [...servers.values()]
}

export function subtitlesOf (payload) {
  const out = []
  const push = list => {
    for (const s of list || []) {
      const url = typeof s === 'string' ? s : (s?.url || s?.file || s?.link)
      if (!url || !/\.(vtt|srt|ass)(\?|$)/i.test(url)) continue
      out.push({ url, lang: (typeof s === 'object' && s?.lang) || 'eng', name: (typeof s === 'object' && (s?.label || s?.name)) || 'subtitles' })
    }
  }
  push(payload?.subtitles)
  for (const item of payload?.mq || []) push(item?.subtitles)
  const seen = new Set()
  return out.filter(s => (seen.has(s.url) ? false : (seen.add(s.url), true)))
}

export async function getStreams (type, ids, opts, cfg) {
  if (type === 'series') return { streams: [] } // the site is movie-only
  const out = []
  const c = h(cfg)
  const name = cleanTitle(ids.name || '')
  const queries = []
  if (name) {
    if (ids.year) queries.push(`${name} ${ids.year}`)
    queries.push(name)
  }
  if (ids.imdb) queries.push(ids.imdb)

  let candidates = []
  let cfHit = false
  for (const q of queries) {
    try {
      const found = await search(q, cfg)
      if (found.length) {
        // Prefer an exact title match, then closest year.
        const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '')
        candidates = found.sort((a, b) => {
          const exa = norm(a.title) === norm(name) ? 0 : 1
          const exb = norm(b.title) === norm(name) ? 0 : 1
          if (exa !== exb) return exa - exb
          return Math.abs((a.year || 0) - (ids.year || 0)) - Math.abs((b.year || 0) - (ids.year || 0))
        }).slice(0, 3)
        break
      }
    } catch (err) {
      if (err?.code === 'CF') { cfHit = true; break }
    }
  }

  for (const post of candidates) {
    try {
      const { pairs, inline } = await findPlayerKeys(post.url, cfg)
      const jobs = pairs.length
        ? pairs.map(p => ({ ...p, referer: post.url }))
        : inline.map(url => ({ direct: url, referer: post.url }))

      for (const job of jobs.slice(0, 3)) {
        let payload
        if (job.direct) {
          payload = { servers_iframe: { streamsvr: job.direct } }
        } else if (!job.streamkey || !job.nonce) {
          continue
        } else {
          payload = await getLinkStream({ ...job, imdb: ids.imdb, tmdb: ids.tmdb }, cfg)
        }
        const subs = subtitlesOf(payload)
        for (const server of collectServers(payload, cfg)) {
          out.push(...await toStreams(server, post.url, cfg))
        }
        if (out.length) {
          if (subs.length) for (const s of out.slice(0, 4)) s.subtitles = subs
          break
        }
      }
      if (out.length) break
    } catch (err) {
      if (err?.code === 'CF') { cfHit = true; break }
      log.debug('post failed', post.url, err?.message)
    }
  }

  if (cfHit && !out.length) {
    log.warn('HollyMovieHD is behind Cloudflare: set HOLLYMOVIEHD_COOKIES (+HOLLYMOVIEHD_UA) or HOLLYMOVIEHD_SOLVER to unlock direct streams')
  }

  if (cfg.externalUrls) {
    for (const post of candidates.slice(0, 1)) {
      out.push(makeStream({
        provider: id,
        kind: 'external',
        externalUrl: post.url,
        name: 'HollyMovieHD · web player',
        title: `open in browser${post.year ? ` · ${post.year}` : ''}`
      }))
    }
    // Blocked or nothing found - the search page is still the best deep link we
    // can build without a Cloudflare session, and it resolves in a browser.
    if (!out.length && name) {
      out.push(makeStream({
        provider: id,
        kind: 'external',
        externalUrl: `${c.base}/search/${encodeURIComponent(name.replace(/\s+/g, '+'))}/`,
        name: 'HollyMovieHD · search the site',
        title: cfHit
          ? 'browser only - Cloudflare blocked this server (add cookies or a FlareSolverr)'
          : 'open in browser'
      }))
    }
  }
  return { streams: out }
}

async function toStreams (server, referer, cfg) {
  const c = h(cfg)
  const streams = []
  try {
    const resolved = await resolveEmbed(server.url, {
      cookies: c.cookies || state.cookies,
      solver: c.solver || cfg.cfSolver,
      headers: { Referer: referer },
      depth: 1,
      timeout: cfg.providerTimeout,
      verify: true
    })
    for (const cand of resolved.streams.slice(0, 4)) {
      streams.push(makeStream({
        provider: id,
        kind: /\.m3u8/i.test(cand.url) ? 'hls' : 'mp4',
        url: cand.url,
        name: `HollyMovieHD · ${server.name || hostLabel(cand.url)}`,
        title: [server.quality || cand.quality || '', hostLabel(cand.url)].filter(Boolean).join(' · '),
        quality: server.quality || cand.quality,
        headers: resolved.headers,
        bingeGroup: `senzo-holly-${(server.name || 'x').toLowerCase()}-${(server.quality || 'auto').toLowerCase()}`,
        extra: { via: server.url }
      }))
    }
    if (!streams.length) {
      streams.push(makeStream({
        provider: id,
        kind: 'external',
        externalUrl: server.url,
        name: `HollyMovieHD · ${server.name || 'embed'}`,
        title: 'embed page (browser only)'
      }))
    }
  } catch (err) {
    log.debug('embed resolve failed', server.url, err?.message)
  }
  return streams
}

/** Clean a Stremio meta name into something the site's search understands. */
export function cleanTitle (s = '') {
  return String(s)
    .replace(/\s*\((?:\d{4}|TV)\)\s*$/, '')
    .replace(/\s+\d{4}$/, '')
    .replace(/[’']/g, '')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
}

export async function ping (cfg = { hollywood: cfgDefault(), providerTimeout: 8000, cacheTtl: { streams: 0, catalog: 0 } }) {
  const c = h(cfg)
  try {
    const res = await get(`${c.base}/top-movies/`, cfg)
    const challenged = looksLikeChallenge(res.body)
    return {
      ok: !challenged,
      status: res.status,
      cloudflare: challenged,
      note: challenged ? 'cookies/solver required for direct streams' : 'readable',
      sessionCookies: !!(c.cookies || state.cookies),
      solver: !!c.solver
    }
  } catch (err) {
    return { ok: false, error: err?.message }
  }
}
