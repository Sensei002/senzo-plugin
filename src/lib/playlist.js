// HLS playlist + embed-page scraping helpers used by /proxy and lib/embeds.js.

export function isHlsPlaylist (text = '', contentType = '') {
  return /#EXTM3U/.test(text.slice(0, 2048)) || /mpegurl|vnd\.apple/i.test(contentType)
}

/**
 * Rewrite an HLS playlist so every URI (variant, segment, subtitle) is fetched
 * through the addon proxy.
 * @param {string} text raw playlist body
 * @param {string} baseUrl URL the playlist was fetched from
 * @param {string|function} via proxy endpoint ("https://host/proxy") or a
 *        function absoluteUrl -> proxiedUrl (so it can carry a fresh signature)
 * @returns {string}
 */
export function rewriteHls (text, baseUrl, via) {
  const toProxy = typeof via === 'function'
    ? via
    : (u => String(via).replace(/[?]+$/, '') + '?u=' + encodeURIComponent(u))

  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out = lines.map(line => {
    const trimmed = line.trim()
    if (!trimmed) return line

    // Tag lines: rewrite URI="..." attributes (variants, subtitles, captions)
    if (trimmed.startsWith('#')) {
      if (!/URI="/i.test(trimmed)) return line
      return line.replace(/URI="([^"]+)"/g, (m, uri) => {
        const absolute = abs(uri, baseUrl)
        if (!/^https?:/i.test(absolute)) return `URI="${absolute}"`
        return `URI="${toProxy(absolute)}"`
      })
    }

    // Everything else is a URI: media segment or variant playlist. Nova and the
    // 1flex relayers serve bare relative names, so make them absolute first.
    const absolute = abs(trimmed, baseUrl)
    if (!/^https?:/i.test(absolute)) return line
    return toProxy(absolute)
  })
  return out.join('\n')
}

export function abs (uri, baseUrl) {
  try {
    return new URL(uri, baseUrl).href
  } catch {
    return uri
  }
}

// --- candidate filtering -----------------------------------------------------

// Hosts that only ever serve tracking/analytics - never media.
const TRACKER_HOSTS = [
  'cloudflareinsights.com', 'google-analytics.com', 'googletagmanager.com',
  'doubleclick.net', 'googletagservices.com', 'googleadservices.com',
  'mc.yandex.ru', 'yandex.ru', 'hotjar.com', 'clarity.ms', 'scorecardresearch.com',
  'casalemedia.com', 'amazon-adsystem.com', 'facebook.net', 'rtmark.net',
  'wsrv.nl', 'sentry.io', 'umami', 'disable-devtool', 'gstatic.com', 'typekit'
]
const NON_MEDIA_EXT = /\.(png|jpe?g|webp|gif|svg|ico|css|js|json|map|woff2?|ttf|mp3|aac|m4a|vtt|srt|ass|txt|xml)(\?|$)/i
const MEDIA_EXT = /\.(m3u8|mp4|mkv|webm|ts|m4v|flv|mpd)(\?|$)/i
const MEDIA_PATH = /\/(hls|dash|stream|streams|streamsvr|playlist|manifest|media|storage)\//i
const MEDIA_HOSTS = /storage\.googleapis\.com|persist\.vt\.digital|cdn\.jwplayer\.com|\.papacdn|megacloud|\.mystream|vidguard|jwpltx/i

/**
 * Heuristic gate: does this URL look like playable media rather than a beacon,
 * a poster image or an analytics script? Keeps junk out of the stream list.
 */
export function isMediaUrl (url = '') {
  let parsed
  try { parsed = new URL(url) } catch { return false }
  const host = parsed.hostname
  const path = parsed.pathname
  if (TRACKER_HOSTS.some(t => host === t || host.endsWith('.' + t) || host.includes(t))) return false
  if (MEDIA_EXT.test(path)) return true
  if (MEDIA_PATH.test(path) && /\.(m3u8|mp4|ts|mkv|webm)(\?|$)/i.test(url)) return true
  if (MEDIA_HOSTS.test(host) && /\.(m3u8|mp4|ts)(\?|$)/i.test(url)) return true
  // segment-looking path behind a media directory (…/720/0001.png is a real
  // thing these CDNs do), but never a plain static asset.
  if (MEDIA_PATH.test(path) && !NON_MEDIA_EXT.test(path)) return true
  return false
}

/**
 * Find playable media inside an arbitrary embed page's HTML/JS.
 * Covers the shapes used by the providers wired into this addon.
 * @returns {{streams:{url:string,kind:string}[], nested:string[]}}
 */
export function extractCandidates (html = '', baseUrl = '') {
  const found = new Map()
  const push = (raw, kindHint = '') => {
    if (!raw || typeof raw !== 'string') return
    let url = raw.replace(/\\\//g, '/').replace(/&amp;/g, '&').trim()
    if (url.startsWith('//')) url = 'https:' + url
    if (!/^https?:\/\//i.test(url)) return
    url = abs(url, baseUrl)
    if (!isMediaUrl(url)) return
    const kind = /\.m3u8(\?|#|$)/i.test(url) ? 'hls' : (kindHint || (/\.mp4(\?|#|$)/i.test(url) ? 'mp4' : 'hls'))
    if (!found.has(url)) found.set(url, { url, kind })
  }

  // 1. plain media URLs in the markup
  for (const m of html.matchAll(/["'(]?(https?:\/\/[^"')\s<]+?\.(?:m3u8|mp4|mpd)(?:\?[^"')\s<]*)?)/gi)) push(m[1])

  // 2. jwplayer / videojs / plyr style configs
  for (const m of html.matchAll(/\b(?:file|src|url|sources?)\s*[:=]\s*["'](https?:\/\/[^"']+)["']/gi)) push(m[1])

  // 3. data-* attributes on iframes / buttons
  for (const m of html.matchAll(/data-(?:src|file|url|video|embed|mp4|hls)\s*=\s*["']([^"']+)["']/gi)) push(m[1])

  // 4. escaped JSON (player config stored inside a script string)
  for (const m of html.matchAll(/(?:file|url|src)\s*:\s*\\?["'](https?:\\?\/\\?\/[^"'\\]{6,400})/gi)) push(m[1])

  // 5. base64 blobs that decode into a stream URL (goodstream/hydrax tricks)
  for (const m of html.matchAll(/["']([A-Za-z0-9+/]{28,}={0,2})["']/g)) {
    try {
      const decoded = Buffer.from(m[1], 'base64').toString('utf8')
      if (/^https?:\/\/\S+\.(m3u8|mp4)/i.test(decoded) || /(\/hls\.m3u8|index\.m3u8|\/file\.m3u8)/.test(decoded)) push(decoded)
    } catch { /* not base64 */ }
  }

  // 6. iframes pointing at another embed host (one hop deeper)
  const nested = []
  for (const m of html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)) {
    const url = abs(m[1], baseUrl)
    if (/^https?:/i.test(url)) nested.push(url)
  }

  return { streams: [...found.values()], nested }
}
