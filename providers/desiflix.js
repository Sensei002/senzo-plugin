/**
 * senzo :: DesiFlix  (manifest.desitvhub.eu.org)
 * Senzo local scraper - CommonJS, no build step, global fetch only.
 *
 * WHAT IT IS: a Stremio addon that publishes a stream manifest per title. Two
 * requests, no page, no player, no cookie:
 *
 *   movie   /stream/movie/<imdbId>.json            -> { streams: [ ... ] }
 *   series  /stream/series/<imdbId>:<s>:<e>.json   -> { streams: [ ... ] }
 *
 * and every entry in `streams` is already the final file:
 *
 *   { "title":   "1080p FHD (bullet) 3.83GB (bullet) Server 1",
 *     "url":     "https://<cdn>/dl/<token>/Fight_Club_1999..._Hindi.mkv",
 *     "behaviorHints": { "filename": "...mkv", "notWebReady": false } }
 *
 *   The separator is a real bullet (U+2022) and the size is prefixed with the
 *   floppy glyph (U+1F4BE); the code matches both by codepoint, not literally.
 *
 * WHY THE IMDb ID: the addon has no TMDB entry point - it keys the manifest on
 * an IMDb id, which TMDB publishes on the record (movies natively, series under
 * external_ids). tmdb id -> imdb id -> manifest is the whole scrape, and it is
 * the fastest chain in this repo: about 0.4-1.4 s including the TMDB hop.
 *
 * WHAT THE ROWS ARE: direct MKV files on the addon's own CDN, one per quality
 * tier (1080p FHD, 720p HD, 540p/480p SD), with the audio track named in the
 * title line ("Audio: English") or implied by the file name (Hindi, Tamil,
 * Dual-Audio, ORG). Multi-audio releases are common for Indian titles, and a
 * 4K tier is not offered.
 *
 * WHY EVERY ROW IS PROBED BYTE-BY-BYTE: the CDN is honest about what exists and
 * silent about what does not. A moved release still answers 206 with a correct
 * Content-Range within 11-330 ms (Breaking Bad S01E01 1080p: "bytes 0-1 /
 * 1057201443"), and then sends zero bytes of body - for twelve seconds and
 * counting. A live file on the same title served 1 MB in 115 ms (8.9 MB/s).
 * Header checks therefore prove nothing here; only reading a kilobyte does.
 * Rows that fail are dropped rather than offered dead.
 *
 * WHY IT IS SLOWER THAN ITS REQUEST COUNT SUGGESTS: the manifest answers in
 * under 100 ms, but each mirror costs a byte probe and dead mirrors burn the
 * whole 4 s cap (they never fail fast). A title where only the 480p copy is
 * live therefore takes ~5 s to answer with one row. The setting drops the probe
 * for speed. The rows are worth it: this is the only source here that carries
 * Indian audio tracks, and its TV path is a single request per episode.
 */

var PROVIDER = 'DesiFlix';
var MANIFEST = 'https://manifest.desitvhub.eu.org';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
var TMDB_KEY = '439c478a771f35c05022f9feabcca01c'; // the public read key 4khdhub ships

function settings () { return globalThis.SCRAPER_SETTINGS || {}; }

function ua () {
  var s = String(settings().userAgent || '').trim();
  return s || (globalThis.SCRAPER_USER_AGENT || UA);
}

/* ---- http ---- */

/**
 * Fetch and consume under one deadline. The abort has to cover the body, not
 * just the headers: this CDN is notorious for answering 200 and then never
 * sending a byte, and a header-only deadline spins on that forever.
 */
function timedFetch (url, opts, ms, consume) {
  var ctl = typeof AbortController === 'function' ? new AbortController() : null;
  var timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } }, ms || 6000);
  var o = opts || {};
  if (ctl) o.signal = ctl.signal;
  function stop (v) { clearTimeout(timer); return v; }
  return fetch(url, o).then(function (r) { return consume ? consume(r) : r; })
    .then(stop, function (e) { clearTimeout(timer); throw e; });
}

function getJson (url, ms) {
  return timedFetch(url, { headers: { 'User-Agent': ua(), Accept: 'application/json' } }, ms,
    function (r) { return r.text(); })
    .then(function (t) {
      t = String(t || '').trim();
      if (t.charAt(0) !== '{' && t.charAt(0) !== '[') return null;
      try { return JSON.parse(t); } catch (e) { return null; }
    }, function () { return null; });
}

/** True only when the host sends the first kilobyte. Headers alone prove nothing here. */
function hasBytes (url, ms) {
  return timedFetch(url, { headers: { 'User-Agent': ua(), Range: 'bytes=0-1023' } }, ms || 5000,
    function (r) {
      if (!r || (r.status !== 200 && r.status !== 206)) return false;
      return r.arrayBuffer().then(function (b) { return !!b && b.byteLength > 0; }, function () { return false; });
    }).then(function (v) { return v === true; }, function () { return false; });
}

/* ---- tmdb ---- */

var TMDB_CACHE = {};

/** The addon is IMDb-keyed, so the record is fetched for its imdb id. */
function imdbFor (tmdbId, kind, resolvedMeta) {
  var id = String(tmdbId || '').match(/\d+/);
  if (!id) return Promise.resolve(null);
  var memo = kind + ':' + id[0];
  var suppliedImdb = resolvedMeta && String(resolvedMeta.imdb || '')
  if (/^tt[0-9]{6,9}$/.test(suppliedImdb)) {
    return Promise.resolve({
      imdb: suppliedImdb,
      title: resolvedMeta.title || '',
      year: String(resolvedMeta.year || '')
    })
  }
  if (TMDB_CACHE[memo]) return Promise.resolve(TMDB_CACHE[memo]);
  var path = kind === 'show' ? 'tv' : 'movie';
  var key = String(settings().tmdbApiKey || '').trim() || TMDB_KEY;
  var url = 'https://api.themoviedb.org/3/' + path + '/' + id[0]
    + '?api_key=' + key + '&language=en-US&append_to_response=external_ids';
  return getJson(url, 5000).then(function (d) {
    if (!d) return null;
    var imdb = String(d.imdb_id || (d.external_ids && d.external_ids.imdb_id) || '');
    if (!/^tt\d{6,9}$/.test(imdb)) return null;
    var out = { imdb: imdb, title: d.title || d.name || '', year: String(d.release_date || d.first_air_date || '').slice(0, 4) };
    TMDB_CACHE[memo] = out;
    return out;
  });
}

function manifestUrl (kind, imdb, season, episode) {
  if (kind === 'show') {
    var s = Math.max(1, Number(season) || 1);
    var e = Math.max(1, Number(episode) || 1);
    return MANIFEST + '/stream/series/' + imdb + ':' + s + ':' + e + '.json';
  }
  return MANIFEST + '/stream/movie/' + imdb + '.json';
}

/* ---- rows ---- */

function heightOf (s) {
  var t = String(s || '').toUpperCase();
  if (/2160|\b4K\b|UHD/.test(t)) return 2160;
  if (/1080|FHD/.test(t)) return 1080;
  if (/720/.test(t)) return 720;
  if (/540/.test(t)) return 540;
  if (/480/.test(t)) return 480;
  if (/360/.test(t)) return 360;
  return 0;
}

function qualityOf (h) {
  return h >= 2160 ? '4k' : h >= 1080 ? '1080p' : h >= 720 ? '720p' : h >= 480 ? '480p' : h ? h + 'p' : '';
}

function sizeOf (title) {
  var m = String(title || '').match(/\ud83d\udcbe\s*([\d.]+)\s*(GB|MB)/i);
  return m ? (m[2].toUpperCase() === 'GB' ? parseFloat(m[1]) : parseFloat(m[1]) / 1024) : 0;
}

/** "Audio: English" wins; otherwise the file name is the only hint. */
function audioOf (title, url) {
  var m = String(title || '').match(/Audio:\s*([A-Za-z ,\-+]+)/i);
  if (m) return m[1].trim().slice(0, 24);
  var f = decodeURIComponent(String(url || '').split('/').pop() || '');
  var s = f.toLowerCase();
  if (/dual/.test(s)) return 'Dual-Audio';
  if (/hindi/.test(s) && /english|eng\b/.test(s)) return 'Hindi + English';
  if (/hindi/.test(s)) return 'Hindi';
  if (/tamil/.test(s)) return 'Tamil';
  if (/telugu/.test(s)) return 'Telugu';
  if (/english|\borg\b/.test(s)) return 'English';
  return '';
}

function tierName (title) {
  var m = String(title || '').match(/^(\d{3,4}p)\s*(FHD|HD|SD)?/i);
  return m ? [m[1].toUpperCase(), m[2] ? m[2].toUpperCase() : ''].filter(Boolean).join(' ') : '';
}

function row (stream) {
  var title = String(stream.title || '');
  var h = heightOf(title) || heightOf(stream.url);
  var quality = qualityOf(h) || 'auto';
  var audio = audioOf(title, stream.url);
  var size = sizeOf(title);
  var server = (String(title).match(/Server\s*(\d+)/i) || [])[1];
  var bits = [];
  if (tierName(title)) bits.push(tierName(title));
  else if (quality !== 'auto') bits.push(quality.toUpperCase());
  if (audio) bits.push(audio);
  if (size) bits.push(size.toFixed(2) + ' GB');
  if (server) bits.push('Server ' + server);
  var fmt = /\.mkv(\?|$)/i.test(String(stream.url)) ? 'mkv' : 'mp4';
  bits.push(fmt.toUpperCase());
  return {
    name: PROVIDER + (audio ? ' \u00b7 ' + audio : ''),
    title: bits.join(' \u00b7 '),
    url: String(stream.url),
    quality: quality,
    format: fmt,
    provider: PROVIDER,
    behaviorHints: { bingeGroup: 'desiflix-' + quality }
  };
}

/** Manifest entries that are real, playable-by-url files, best tier first. */
function candidates (streams) {
  var out = [], seen = {};
  (streams || []).forEach(function (s) {
    if (!s || !s.url) return;
    var url = String(s.url);
    if (!/^https?:\/\//i.test(url) || seen[url]) return;
    if (s.behaviorHints && s.behaviorHints.notWebReady === true) return;
    seen[url] = 1;
    var title = String(s.title || '');
    out.push({ url: url, title: title, h: heightOf(title) || heightOf(url), size: sizeOf(title) });
  });
  out.sort(function (a, b) { return (b.h - a.h) || (b.size - a.size); });
  return out;
}

/**
 * The mirrors that answer, without waiting for the ones that will not. The CDN
 * never fails fast - a moved release stalls until it is aborted - so waiting for
 * every probe to settle would cost the full cap on every title with a dead
 * quality tier. Instead: take everything that answers, stop as soon as `want`
 * have, and after a short settle window once at least one has.
 */
function collect (list, cap, want, settleMs) {
  return new Promise(function (resolve) {
    var rows = [], pending = list.length, done = false, timer = null, settle = null;
    function finish () {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(settle);
      resolve(rows);
    }
    timer = setTimeout(finish, cap);
    if (!pending) { finish(); return; }
    list.forEach(function (c) {
      hasBytes(c.url, cap).then(function (ok) {
        if (done) return;
        if (ok) {
          rows.push(c);
          if (rows.length >= want) { finish(); return; }
          if (rows.length === 1) settle = setTimeout(finish, settleMs);
        }
        if (--pending === 0) finish();
      }, function () {
        if (!done && --pending === 0) finish();
      });
    });
  });
}

/* ---- getStreams ---- */

function getStreams (tmdbId, mediaType, season, episode, resolvedMeta) {
  var kind = String(mediaType || '').toLowerCase() === 'tv' ? 'show' : 'movie';
  var opts = settings();
  var verify = opts.verify !== false;
  var keepDead = opts.keepUnverified === true;

  return imdbFor(tmdbId, kind, resolvedMeta).then(function (meta) {
    if (!meta) {
      console.error('[DesiFlix] no IMDb id for TMDB ' + tmdbId);
      return [];
    }
    var url = manifestUrl(kind, meta.imdb, season, episode);
    return getJson(url, 6000).then(function (payload) {
      var list = candidates(payload && payload.streams);
      if (!list.length) {
        console.error('[DesiFlix] ' + meta.imdb + ': no streams for this ' + (kind === 'show' ? 'episode' : 'release'));
        return [];
      }
      if (!verify) return list.map(row);
      return collect(list.slice(0, 5), 4000, 2, 700).then(function (good) {
        good.sort(function (a, b) { return (b.h - a.h) || (b.size - a.size); });
        if (good.length) return good.map(row);
        // Nothing answered. A row that stalls in the player is worse than no
        // row, but an empty sheet is worse than a slow one - the setting decides.
        if (!keepDead) {
          console.error('[DesiFlix] ' + meta.imdb + ': every mirror stalled - dropped');
          return [];
        }
        return list.slice(0, 2).map(row);
      });
    });
  }).then(function (rows) { return rows || []; }, function (e) {
    console.error('[DesiFlix] ' + (e && e.message));
    return [];
  });
}

module.exports = {
  getStreams: getStreams,
  imdbFor: imdbFor,
  manifestUrl: manifestUrl,
  candidates: candidates,
  collect: collect,
  qualityOf: qualityOf,
  row: row,
  base: MANIFEST,
  onSettings: function () {
    return [
      { type: 'header', label: 'DesiFlix' },
      {
        type: 'switch', key: 'verify', label: 'Probe every mirror',
        description: 'Read the first kilobyte of each file before publishing the row. This CDN answers 206 with a correct Content-Range for a moved release and then sends no body at all, so this is the only way to tell a live mirror from a dead one. Costs one parallel round trip, up to 4 s when the mirrors are dead.',
        defaultValue: true
      },
      {
        type: 'switch', key: 'keepUnverified', label: 'Keep rows when every mirror stalls',
        description: 'Off by default: a row that never sends a byte freezes the player. Turn on if you would rather see the release and retry later.',
        defaultValue: false
      },
      {
        type: 'input', key: 'tmdbApiKey', label: 'TMDB API key (optional)',
        description: 'Only used to turn the TMDB id into the IMDb id the addon keys on. The public read key is built in.'
      }
    ];
  }
};
