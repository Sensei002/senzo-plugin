// HLS helpers used by /proxy (playlist rewriting, relative-URI resolution).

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

    // Everything else is a URI: media segment or variant playlist. Nova's
    // relayers serve bare relative names, so make them absolute first.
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
