/**
 * senzo :: VixSrc  (https://vixsrc.to)
 * Senzo local scraper - CommonJS, no build step, global fetch only.
 *
 * WHAT THE SITE IS: a TMDB-keyed embed host. Its own front end is a small
 * Next.js app, but the player is the interesting part, because it publishes
 * everything a scraper needs as plain strings in the embed page:
 *
 *   metadata  GET https://vixsrc.to/api/movie/<tmdbId>          (~130 B, JSON)
 *             GET https://vixsrc.to/api/tv/<tmdbId>/<s>/<e>    (~180 B, JSON)
 *             -> {"src":"/embed/170060?token=...&expires=...&lang=en"}
 *   player    GET https://vixsrc.to/embed/<id>?token=...       (~7 KB, HTML)
 *             -> window.streams[0].url  and
 *                window.masterPlaylist = { params: { token, expires },
 *                                          url: '.../playlist/<id>' }
 *   playlist  GET <masterPlaylist.url>?token=<t>&expires=<e>  (~1 KB, HLS)
 *
 * WHY THE EMBED PAGE IS READ AT ALL: the API answers with a token that only
 * the embed page exchanges for a playlist token. `/playlist/<id>` on its own,
 * with a missing or stale token, answers 403 - the query pair is the whole
 * credential, so both halves have to be carried through.
 *
 * WHY EVERY URL IS RANGE-FREE AND HEADER-FREE: the master, its variants and
 * its segments all answer a bare GET with no Referer, no cookie and no UA -
 * which is exactly what SENZO's desktop proxy requires. Attaching a header to
 * a returned media URL makes the app rewrite it as /proxy/... and 400, so the
 * one request here that does need a Referer (the embed page, hotlink-guarded)
 * happens inside the scraper and is never part of a row.
 *
 * WHY THE ROW IS A MASTER AND NOT A VARIANT: the master carries the ladder and
 * lets the player's ABR pick between renditions. Variant playlists are also
 * the only place where a decoy shows up, so the top rendition is fetched once
 * and a playlist with fewer than four segment URIs is dropped instead of being
 * offered as a row that plays nothing.
 *
 * WHY THERE IS NO 1080p ROW: the current playlist service serves a 480p + 720p
 * ladder for every title sampled (Fight Club, The Dark Knight, Dune 2,
 * Inception, Oppenheimer, Spider-Verse, The Odyssey, Breaking Bad), and the
 * full-HD flag is gated - `?canPlayFHD=1` on the embed answers 403 - so this
 * source is a fast 720p fallback, not a replacement for the 4K sources.
 */

'use strict'

var PROVIDER = 'VixSrc'
var BASE = 'https://vixsrc.to'
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

var T = { api: 7000, embed: 7000, master: 6000, variant: 6000 }
var BUDGET = 14000

function withTimeout (ms) {
  var ctl = new AbortController()
  var id = setTimeout(function () { ctl.abort() }, ms)
  return { signal: ctl.signal, done: function () { clearTimeout(id) } }
}

/** One GET. Resolves null on any failure - a dead hop is not an exception. */
function get (url, headers, ms) {
  var timer = withTimeout(ms)
  return fetch(url, {
    headers: Object.assign({ 'user-agent': UA, accept: '*/*' }, headers || {}),
    signal: timer.signal,
    redirect: 'follow'
  }).then(function (r) {
    if (!r.ok) { timer.done(); return null }
    return r.text().then(function (t) { timer.done(); return { status: r.status, text: t } })
  }, function () { timer.done(); return null })
}

function json (url, headers, ms) {
  return get(url, Object.assign({ accept: 'application/json' }, headers || {}), ms).then(function (r) {
    if (!r) return null
    try { return JSON.parse(r.text) } catch (e) { return null }
  })
}

function field (html, re) {
  var m = String(html || '').match(re)
  return m ? m[1] : ''
}

function mediaUrl (uri) {
  try { return new URL(String(uri).trim(), BASE).href } catch (e) { return '' }
}

function qualityFromHeight (h) {
  h = Number(h) || 0
  if (h >= 2000) return '4k'
  if (h >= 1400) return '1440p'
  if (h >= 1000) return '1080p'
  if (h >= 700) return '720p'
  if (h >= 500) return '576p'
  if (h >= 400) return '480p'
  return 'auto'
}

/** Reads the ladder out of a master playlist. */
function parseMaster (text) {
  var lines = String(text || '').split(/\r?\n/)
  var ladder = [], height = 0, top = '', renditions = 0
  for (var i = 0; i < lines.length; i++) {
    var l = String(lines[i]).trim()
    if (l.indexOf('#EXT-X-STREAM-INF:') !== 0) continue
    var h = Number((l.match(/RESOLUTION=\d+x(\d{3,4})/) || [])[1] || 0)
    var uri = ''
    for (var j = i + 1; j < lines.length; j++) {
      var n = String(lines[j]).trim()
      if (n) { uri = n; break }
    }
    renditions++
    if (h) {
      ladder.push(h)
      if (h >= height) { height = h; top = mediaUrl(uri) }
    }
  }
  ladder = ladder.filter(function (v, i, a) { return a.indexOf(v) === i }).sort(function (a, b) { return b - a })
  return { height: height, top: top, ladder: ladder, renditions: renditions }
}

/** A variant playlist is real only if it carries a full, distinct segment list. */
function probeVariant (url, ms) {
  if (!url) return Promise.resolve(null)
  return get(url, null, ms).then(function (r) {
    if (!r) return null
    var lines = String(r.text).split(/\r?\n/)
    var segs = {}, seconds = 0, last = 0
    for (var i = 0; i < lines.length; i++) {
      var l = String(lines[i]).trim()
      if (!l) continue
      if (l.indexOf('#EXTINF:') === 0) { last = Number((l.match(/#EXTINF:([0-9.]+)/) || [])[1] || 0); seconds += last; continue }
      if (l.charAt(0) === '#') continue
      segs[mediaUrl(l)] = 1
    }
    var distinct = Object.keys(segs).length
    if (distinct < 4) return null
    return { segments: distinct, seconds: Math.round(seconds) }
  })
}

/** TMDB id -> embed page -> { token, expires, master }. */
function resolve (tmdbId, mediaType, season, episode) {
  var id = String(tmdbId || '').match(/\d+/)
  if (!id) return Promise.resolve(null)
  var apiUrl = mediaType === 'tv'
    ? BASE + '/api/tv/' + id[0] + '/' + Number(season || 1) + '/' + Number(episode || 1)
    : BASE + '/api/movie/' + id[0]
  return json(apiUrl, null, T.api).then(function (meta) {
    if (!meta || !meta.src) {
      console.error('[VixSrc] ' + id[0] + ': no embed src')
      return null
    }
    var embed = mediaUrl(meta.src)
    if (!embed) return null
    // The embed page is hotlink-guarded; the referer stays inside this request.
    return get(embed, { referer: BASE + '/' }, T.embed).then(function (page) {
      if (!page) { console.error('[VixSrc] ' + id[0] + ': embed refused'); return null }
      var token = field(page.text, /'token'\s*:\s*'([^']+)'/)
      var expires = field(page.text, /'expires'\s*:\s*'([^']+)'/)
      var base = field(page.text, /url\s*:\s*'([^']+)'/)
      if (!base) { console.error('[VixSrc] ' + id[0] + ': no master playlist'); return null }
      // /playlist/<id> answers #EXTM3U, but SENZO sorts a row into "media URL"
      // or "page to open in a browser" by looking at the path, and a path with
      // no extension reads as a page. The same resource answers on
      // /playlist/<id>.m3u8, so the row is handed over with the extension.
      var master = base.indexOf('.m3u8') >= 0 ? base : base + '.m3u8'
      var qs = []
      if (token) qs.push('token=' + encodeURIComponent(token))
      if (expires) qs.push('expires=' + encodeURIComponent(expires))
      // Without this the master marks the Italian audio track DEFAULT; every
      // row here is an English encode, so ask for English.
      qs.push('lang=en')
      master += (master.indexOf('?') >= 0 ? '&' : '?') + qs.join('&')
      return { master: master }
    })
  })
}

function getStreams (tmdbId, mediaType, season, episode) {
  var settings = globalThis.SCRAPER_SETTINGS || {}
  var budget = Number(settings.budget) || BUDGET
  var started = Date.now()
  return new Promise(function (resolveOut) {
    var done = false
    var timer = setTimeout(function () { finish([]) }, budget)
    function finish (rows) {
      if (done) return
      done = true
      clearTimeout(timer)
      resolveOut(rows || [])
    }
    resolve(tmdbId, mediaType, season, episode).then(function (found) {
      if (!found) return finish([])
      return get(found.master, null, T.master).then(function (m) {
        if (!m || String(m.text).indexOf('#EXTM3U') < 0) {
          console.error('[VixSrc] ' + tmdbId + ': master refused')
          return finish([])
        }
        var master = parseMaster(m.text)
        if (!master.renditions) {
          console.error('[VixSrc] ' + tmdbId + ': no ladder')
          return finish([])
        }
        return probeVariant(master.top, T.variant).then(function (variant) {
          if (!variant) {
            console.error('[VixSrc] ' + tmdbId + ': variant playlist dead - skipped')
            return finish([])
          }
          var quality = qualityFromHeight(master.height)
          var ladder = master.ladder.map(function (h) { return h + 'p' }).join('/')
          finish([{
            name: PROVIDER + ' \u00b7 ' + (quality === 'auto' ? 'HLS' : quality.toUpperCase()),
            title: [(quality === 'auto' ? 'HLS' : quality.toUpperCase()), 'HLS', ladder, variant.segments + ' segs'].filter(Boolean).join(' \u00b7 '),
            url: found.master,
            quality: quality,
            format: 'hls',
            provider: PROVIDER,
            // No media URL above needs a header; see the header comment.
            behaviorHints: { bingeGroup: 'vixsrc-' + quality },
            _ms: Date.now() - started
          }])
        })
      })
    }, function () { finish([]) })
  }).then(function (rows) {
    rows.forEach(function (r) { delete r._ms })
    return rows
  })
}

module.exports = {
  getStreams: getStreams,
  parseMaster: parseMaster,
  resolve: resolve,
  base: BASE
}
