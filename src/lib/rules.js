// Host-specific "how do I get from the embed page to real media" rules.
//
// Each rule receives the embed page URL + its HTML and returns candidate media
// URLs (plus the headers needed to fetch them). Candidates are verified with a
// ranged GET before being returned as streams, so a stale guess never reaches
// Stremio as a dead entry.
import { abs, isMediaUrl } from './playlist.js'
import { logger } from '../log.js'

const log = logger('rules')

const TS_FROM_HTML = html => {
  const out = []
  const keep = url => isMediaUrl(url) ? url : null
  for (const m of html.matchAll(/(?:^|[^a-zA-Z.])((?:https?:)?\/\/[^"'()\s]+?\.m3u8(?:\?[^"'()\s]*)?)/g)) {
    if (isMediaUrl(m[1].startsWith('//') ? 'https:' + m[1] : m[1])) out.push({ url: m[1], kind: 'hls' })
  }
  for (const m of html.matchAll(/["']?file["']?\s*[:=]\s*["']([^"']+\.m3u8[^"']*)["']/gi)) {
    if (keep(m[1]) && !out.some(o => o.url === m[1])) out.push({ url: m[1], kind: 'hls' })
  }
  return out.filter(c => isMediaUrl(c.url))
}

export const rules = {
  // goodstream.cc == the HollyMovieHD upload CDN. The <embed/{id}?e={e}> page is
  // a shell: the player loads /streamsvr/{id}/{start}-{end}?e={e}, which is an
  // HLS playlist whose segments live on *.papacdn*.shop etc.
  'goodstream.cc': {
    headers: pageUrl => ({ Referer: pageUrl, Origin: new URL(pageUrl).origin }),
    build (pageUrl, html) {
      const m = pageUrl.match(/\/embed\/([A-Za-z0-9_\-]+)(\?|&)?(.*)/)
      if (!m) return TS_FROM_HTML(html)
      const id = m[1]
      const e = (new URL(pageUrl).searchParams.get('e') || '')
      const q = new URLSearchParams()
      if (e) q.set('e', e)
      const origin = new URL(pageUrl).origin
      const out = [...TS_FROM_HTML(html)]
      // the default range used by their player; also probed with common guesses
      for (const range of ['0-31', '0-9', '0-1']) {
        out.push({ url: `${origin}/streamsvr/${id}/${range}?${q}`, quality: '', kind: 'hls' })
      }
      return out
    }
  },
  'flashstream.cc': {
    headers: pageUrl => ({ Referer: pageUrl, Origin: new URL(pageUrl).origin }),
    build: (pageUrl, html) => rules['goodstream.cc'].build(pageUrl, html)
  },
  // hydrax/abyss host the file itself: <iframe src=".../e/{id}"> then a JSON blob
  // with `sources:[{file}]` inside the page.
  'playhydrax.com': {
    headers: pageUrl => ({ Referer: pageUrl }),
    build: (pageUrl, html) => TS_FROM_HTML(html)
  },
  'abyss.to': {
    headers: pageUrl => ({ Referer: pageUrl }),
    build: (pageUrl, html) => TS_FROM_HTML(html)
  },
  // 1flex player hosts. Their media URL is assembled in-page (vidlink even signs
  // it with a wasm blob), so we only harvest what is already visible.
  'vidlink.pro': { build: (u, html) => TS_FROM_HTML(html) },
  'viduki.net': {
    headers: () => ({ Referer: 'https://www.1flex.org/' }),
    build: (u, html) => TS_FROM_HTML(html)
  },
  'vidy.st': { build: (u, html) => TS_FROM_HTML(html) },
  'vidfast.pro': { build: (u, html) => TS_FROM_HTML(html) },
  'vidfast.vc': { build: (u, html) => TS_FROM_HTML(html) },
  'vidrock.to': { build: (u, html) => TS_FROM_HTML(html) },
  'player.vidzee.wtf': { build: (u, html) => TS_FROM_HTML(html) }
}

/** Direct, host-agnostic extraction used as the last resort. */
export function genericCandidates (html, baseUrl) {
  const found = TS_FROM_HTML(html).map(c => ({ ...c, url: abs(c.url, baseUrl) }))
  if (!found.length) log.debug('no generic candidate in', baseUrl)
  return found
}

export function ruleFor (hostKey) {
  return rules[hostKey] || null
}
