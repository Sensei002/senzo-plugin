/**
 * senzo :: Cno  (https://cno.to  /  https://fli.cx)
 * Senzo local scraper - CommonJS, no build step, global fetch only.
 *
 * WHAT THE SITE IS: Cno is a TMDB-keyed VOD site with a second deployment on
 * fli.cx. The two halves are the same library but different apps, and each one
 * only serves half of what this scraper needs:
 *
 *   catalog  https://beta.cno.to/screen-api/{movie|tv}/<tmdbId>   (~16 KB, JSON)
 *            Returns the whole TMDB record for a numeric id, including imdbId.
 *   playback https://fli.cx/api/sources/<imdbId>[?s=&e=]           (~3 KB, JSON)
 *            Returns every server the player offers, each with a sealed HLS
 *            token. The `Flicx` entries (group "dedicated") are their own
 *            encode: a 4K master with a full 2160/1080/720/480 ladder.
 *
 * WHY THE TWO-HALF DANCE: /api/sources answers {"error":"an IMDb id (tt...)"}
 * for a TMDB id, and the site's own movie pages are keyed by slug
 * ("fight-club-1999"), which cannot be derived from a numeric id reliably. The
 * catalog record carries imdbId, so TMDB id -> imdbId -> sources is the only
 * exact path. /api/sources?tmdbId=, /api/find/, /api/resolve/, /api/meta/ and
 * the other numeric guesses all answer 404 on the player, so this hop is not
 * replaceable. imdbId is cached per title, which makes episode switching cost a
 * single request.
 *
 * WHAT THE SEALED TOKEN IS: the player page ships its source as
 *   /api/s/EBIW4L2nms1q_....m3u8
 * an opaque base64url path with no query string and no signature parameter -
 * the path itself is the credential, minted per request. It needs no Referer,
 * no cookie and no UA: the master, every variant playlist and every segment
 * answer to a bare GET, which is exactly what SENZO's desktop proxy requires
 * (headers on a media URL turn it into a /proxy/... URL that 400s).
 *
 * WHY ONLY THE MASTER IS RETURNED, NEVER A VARIANT OR A SEGMENT: the variant
 * tokens under s.fli.cx expire on their own schedule - a 4K variant that
 * answered 200 with 1392 segments was answering 404 minutes later, while the
 * /api/s/ master minted a fresh working one on every request. The master is
 * also the only URL that carries the ladder, so the player's ABR keeps every
 * rendition reachable (2160/1080/720/480, 16.2/6.1/3.1/1.3 Mbps, H.264 + AAC).
 *
 * WHY EVERY MASTER IS FOLLOWED INTO ITS TOP VARIANT: a master is a menu, not a
 * stream. Breaking Bad S01E03 has been served a master that looks perfect - 200,
 * #EXTM3U, one RESOLUTION=1920x1080 rendition - whose variant playlist is the
 * same dead segment path repeated 289 times, and its variant tokens expire
 * independently of the master (a 4K variant that answered 200 with 1392
 * segments was answering 404 minutes later). A master-only check ships a row
 * that plays nothing, so the top variant is fetched once and judged the way
 * NovaHD judges its cards: fewer than 4 distinct segment URIs, or under 120s of
 * #EXTINF, and the row is dropped rather than offered. Byte-verified ladders:
 * Fight Club 1392 distinct segments, Breaking Bad S01E01 584, Interstellar 1691.
 * Nothing here reads media bytes: a card that advertises a full, distinct
 * playlist and then never sends data is indistinguishable at playlist level,
 * and this CDN answers repeated ranged segment GETs with 503, so a segment
 * probe would drop good streams more often than it catches dead ones.
 *
 * WHAT THE LADDER CHECK COSTS: the master is 1.3 KB and 18-230 ms. This CDN
 * ignores Range on playlists, so the top variant is downloaded whole - 276 KB
 * for a 4K movie, 57 KB for a 1080p episode, 20-900 ms - and parsed in memory.
 * It is one extra request per source, and it is what stands between the user
 * and a dead row.
 *
 * WHY THE ROW QUALITY IS MEASURED, NOT TRUSTED: the server list labels every
 * entry "4K", but Interstellar's own master tops out at 2560x1600, and Rigel /
 * Altair are labelled 1080p while their masters declare 800p. The label on the
 * row comes from the master's highest RESOLUTION instead.
 *
 * WHY ONLY THE OWN SERVER (measured, this is the whole performance story):
 *   Flicx  /api/s/  master   61-233 ms   2160p 4 renditions
 *   Vega   4K external      1410-4420 ms  2160p
 *   Sirius 4K external      1465-6410 ms  2160p
 *   Rigel  1080p external   2876-5069 ms  800p
 *   Aldebaran 4K external   never answers (connection accepted, no reply)
 * The "external" rows are the same sealed player pointed at other upstreams,
 * and they take 1.4-6.6 s just to return a 1.3 KB playlist. Waiting for them
 * would multiply the scrape time by six for a strictly worse or equal ladder,
 * so the row list is the site's own encode; the externals are still probed,
 * with a longer deadline, if their own server refuses or is a decoy - that is
 * the only case where their latency buys anything.
 *
 * SPEED: catalog ~290-450 ms, sources ~80-190 ms, master ~60-230 ms, ladder
 * ~200-950 ms. A cold title answers in ~1.0-1.7 s, a cached one (same title,
 * next episode) in ~0.3-1.2 s. The budget only exists so a hung catalog or CDN
 * cannot pin the sheet open.
 */
'use strict';

var CATALOG = 'https://beta.cno.to'; // TMDB-keyed catalog, answers JSON
var MIRROR = 'https://cno.to';       // apex: same library, but /screen-api 404s there
var PLAY = 'https://fli.cx';         // player origin: /api/sources + sealed /api/s/*.m3u8
var CDN = 'https://s.fli.cx';        // media origin: variant playlists and /f/ segments
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
var PROVIDER = 'Cno';
var BUDGET = 12000;        // hard ceiling for the whole scrape
var OWN_DEADLINE = 2500;   // their own master answers in <250 ms; this is the outer bound
var LADDER_DEADLINE = 4000; // 276 KB of 4K variant playlist is ~950 ms
var EXT_DEADLINE = 9000;   // externals are 1.4-6.6 s, only ever probed as a fallback
var MIN_DISTINCT = 4;      // a real ladder has hundreds of distinct segment URIs
var MIN_SECONDS = 120;     // anything shorter is a card, not an episode

/* ---- http ---- */

function timedFetch (url, options, ms) {
  var ctrl = null, timer = null;
  try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
  if (ctrl) {
    timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 8000);
    options = Object.assign({}, options || {}, { signal: ctrl.signal });
  }
  return fetch(url, options).then(function (r) { if (timer) clearTimeout(timer); return r; },
    function (e) { if (timer) clearTimeout(timer); throw e; });
}

function headers (accept) {
  return { 'User-Agent': UA, Accept: accept || 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9' };
}

function getJson (url, ms) {
  return timedFetch(url, { headers: headers('application/json, text/plain, */*') }, ms)
    .then(function (r) {
      if (!r || !r.ok) return null;
      return r.text().then(function (t) {
        t = String(t || '').trim();
        if (t.charAt(0) !== '{') return null; // SPA fallback HTML, not an API reply
        try { return JSON.parse(t); } catch (e) { return null; }
      });
    }, function () { return null; });
}

function absolute (url) {
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  return PLAY + (url.charAt(0) === '/' ? url : '/' + url);
}

/** Playlist-internal paths (/s/... and /f/...) live on the media origin, not on fli.cx. */
function mediaUrl (url) {
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  return CDN + (url.charAt(0) === '/' ? url : '/' + url);
}

function uniq (list) {
  var seen = {}, out = [];
  (list || []).forEach(function (v) { if (v && !seen[v]) { seen[v] = 1; out.push(v); } });
  return out;
}

function qualityFromHeight (h) {
  h = Number(h) || 0;
  return h >= 2160 ? '4k' : h >= 1440 ? '1440p' : h >= 1080 ? '1080p'
    : h >= 720 ? '720p' : h >= 480 ? '480p' : h ? h + 'p' : '';
}

function mapQuality (v) {
  var s = String(v || '').toUpperCase();
  if (/2160|4K|UHD/.test(s)) return '4k';
  if (/FHD|1080/.test(s)) return '1080p';
  if (/^HD$|720/.test(s)) return '720p';
  if (/480/.test(s)) return '480p';
  if (/360/.test(s)) return '360p';
  return '';
}

function linesOf (text) { return String(text || '').split('\n'); }

/** Segment URIs and declared duration of a variant playlist. */
function playlistShape (text) {
  var lines = linesOf(text);
  var refs = [];
  var seconds = 0;
  var re = /#EXTINF:([\d.]+)/g, m;
  while ((m = re.exec(text))) seconds += Number(m[1]) || 0;
  for (var i = 0; i < lines.length; i++) {
    var l = String(lines[i]).trim();
    if (l && l.charAt(0) !== '#') refs.push(l);
  }
  return {
    segments: refs.length,
    distinct: uniq(refs).length,
    seconds: Math.round(seconds),
    first: refs.length ? refs[0] : '',
    byterange: /#EXT-X-BYTERANGE:/.test(text)
  };
}

/* ---- TMDB id -> imdbId ---- */

var imdbCache = new Map(); // 'show:1396' -> { imdb, title, year }

function recordPath (kind, tmdbId) {
  return (kind === 'show' ? '/screen-api/tv/' : '/screen-api/movie/') + encodeURIComponent(String(tmdbId));
}

/**
 * The catalog is the only place the site publishes its own IMDb id, and
 * /api/sources refuses anything else. beta.cno.to is the deployment that
 * exposes /screen-api; the apex answers that prefix with the SPA shell (HTTP
 * 404 + HTML), which the JSON probe in getJson() rejects before it can be
 * mistaken for a record.
 */
function lookup (kind, tmdbId) {
  var key = kind + ':' + String(tmdbId);
  if (imdbCache.has(key)) return Promise.resolve(imdbCache.get(key));
  var hosts = [CATALOG, MIRROR];
  function attempt (i) {
    if (i >= hosts.length) return null;
    return getJson(hosts[i] + recordPath(kind, tmdbId), 3500).then(function (j) {
      var imdb = j && String(j.imdbId || '');
      if (imdb && /^tt\d{6,9}$/.test(imdb)) {
        return { imdb: imdb, title: j.title || '', year: j.year || '' };
      }
      return attempt(i + 1);
    });
  }
  return Promise.resolve(attempt(0)).then(function (hit) {
    if (hit) imdbCache.set(key, hit);
    return hit;
  });
}

/* ---- source list ---- */

function sourcesUrl (kind, imdb, season, episode) {
  var url = PLAY + '/api/sources/' + imdb;
  if (kind === 'show') {
    // Verified shape: ?s=1&e=1 answers with season/episode echoed back and 13
    // servers. ?season=&episode= is silently ignored and returns the 11 sources
    // of the show itself, i.e. a stream for the wrong episode.
    var s = Math.max(1, Number(season) || 1);
    var e = Math.max(1, Number(episode) || 1);
    url += '?s=' + s + '&e=' + e;
  }
  return url;
}

/**
 * Keep only HLS entries the API itself marked available, tagged as own
 * (group "dedicated") or external.
 */
function pickSources (list) {
  var seen = {}, seenServer = {}, out = [];
  (list || []).forEach(function (s) {
    if (!s || String(s.kind || '') !== 'hls' || !s.src) return;
    if (s.has === false) return;
    var url = absolute(String(s.src));
    if (!/^https?:\/\//i.test(url) || seen[url]) return;
    seen[url] = 1;
    var server = String(s.name || 'Server').slice(0, 24);
    if (seenServer[server]) return;
    seenServer[server] = 1;
    out.push({
      url: url,
      server: server,
      dedicated: String(s.group || '') === 'dedicated',
      quality: mapQuality(s.quality)
    });
  });
  return out;
}

/* ---- playlist checks ---- */

/**
 * The master: is it HLS, and what ladder does it actually declare? Returns the
 * highest rendition's playlist URL so the caller can look one level deeper.
 */
function probeMaster (url, ms) {
  return timedFetch(url, { headers: headers('application/vnd.apple.mpegurl, */*') }, ms)
    .then(function (r) {
      if (!r || !r.ok) return null;
      return r.text().then(function (text) {
        text = String(text || '');
        if (!/#EXTM3U/.test(text.slice(0, 4096))) return null;
        var lines = linesOf(text);
        var height = 0, renditions = 0, ladder = [], top = '', topHeight = 0;
        for (var i = 0; i < lines.length; i++) {
          if (!/^#EXT-X-STREAM-INF:/.test(String(lines[i]).trim())) continue;
          var uri = '';
          for (var j = i + 1; j < lines.length; j++) {
            var l = String(lines[j]).trim();
            if (l) { uri = l; break; }
          }
          renditions++;
          var h = Number((lines[i].match(/RESOLUTION=\d+x(\d{3,4})/) || [])[1] || 0);
          if (h) { ladder.push(h); if (h > height) height = h; }
          if (uri && h >= topHeight) { topHeight = h; top = mediaUrl(uri); }
        }
        return {
          height: height,
          renditions: renditions,
          ladder: uniq(ladder).sort(function (a, b) { return b - a; }),
          top: top
        };
      });
    }, function () { return null; });
}

/**
 * The variant: a real episode is hundreds of distinct segment URIs totalling
 * the runtime. The card fli.cx serves for a missing episode repeats one dead
 * URI for the whole duration, so it passes every master-level check and fails
 * here. Returns null when the playlist cannot even be fetched.
 */
function probeLadder (masterInfo, ms) {
  if (!masterInfo || !masterInfo.top) return Promise.resolve(null);
  return timedFetch(masterInfo.top, { headers: headers('application/vnd.apple.mpegurl, */*') }, ms)
    .then(function (r) {
      if (!r || !r.ok) return null;
      return r.text().then(function (text) {
        text = String(text || '');
        if (!/#EXTM3U/.test(text.slice(0, 4096))) return null;
        var shape = playlistShape(text);
        if (shape.first) shape.first = mediaUrl(shape.first);
        shape.decoy = !shape.byterange && (shape.distinct < MIN_DISTINCT || shape.seconds < MIN_SECONDS);
        return shape;
      });
    }, function () { return null; });
}

/* ---- getStreams ---- */

function getStreams (tmdbId, mediaType, season, episode, resolvedMeta) {
  var kind = String(mediaType || '').toLowerCase() === 'tv' ? 'show' : 'movie';
  var settings = globalThis.SCRAPER_SETTINGS || {};
  var maxServers = Math.max(1, Math.min(8, Number(settings.maxServers) || 3));
  var verify = settings.verify !== false;
  var out = [];
  var seenRows = {};
  var closed = false;
  var resolve_;
  var promise = new Promise(function (res) { resolve_ = res; });

  function finish () {
    if (closed) return;
    closed = true;
    clearTimeout(budget);
    out.sort(function (a, b) { return (b._h || 0) - (a._h || 0); });
    out.forEach(function (e) { delete e._h; });
    resolve_(out.slice());
  }

  function add (entry) {
    if (closed || !entry || !entry.url) return;
    for (var i = 0; i < out.length; i++) if (out[i].url === entry.url) return;
    out.push(entry);
  }

  function pushRow (source, info) {
    var quality = qualityFromHeight(info.master && info.master.height) || source.quality || 'auto';
    var rowKey = source.server + '|' + quality;
    // The list repeats its own server (a /api/s/ master and the s.fli.cx master
    // behind it) and would otherwise fill the sheet with the same row twice.
    if (seenRows[rowKey]) return;
    seenRows[rowKey] = 1;
    var master = info.master || {};
    // A master that declares no RESOLUTION and a single rendition is not a
    // ladder, whatever the server list calls it.
    if (!master.height && master.renditions <= 1) { console.error('[Cno] ' + source.server + ': no ladder - skipped'); return; }
    var ladder = master.ladder && master.ladder.length ? master.ladder.join('/') : '';
    var segs = info.ladder && info.ladder.segments ? info.ladder.segments + ' segs' : '';
    add({
      name: PROVIDER + ' \u00b7 ' + source.server + (quality === 'auto' ? '' : ' ' + quality.toUpperCase()),
      title: [quality === 'auto' ? 'HLS' : quality.toUpperCase(), 'HLS', ladder, segs].filter(Boolean).join(' \u00b7 '),
      url: source.url,
      quality: quality,
      format: 'hls',
      // A sealed master needs no UA, no Referer and no cookie. Attaching any
      // header here would make SENZO's desktop proxy rewrite the URL and 400.
      provider: PROVIDER,
      behaviorHints: { bingeGroup: 'cno-' + quality },
      _h: master.height || 0
    });
  }

  /** Master + one level down, for one source. Returns {source, master, ladder} or null. */
  function probeSource (s, masterMs, ladderMs) {
    return probeMaster(s.url, masterMs).then(function (master) {
      if (!master) { console.error('[Cno] ' + s.server + ': master refused'); return null; }
      return probeLadder(master, ladderMs).then(function (ladder) {
        if (!ladder) { console.error('[Cno] ' + s.server + ': variant playlist refused'); return null; }
        if (ladder.decoy) {
          console.error('[Cno] ' + s.server + ': decoy card (' + ladder.distinct + ' distinct / ' + ladder.seconds + 's) - skipped');
          return null;
        }
        return { source: s, master: master, ladder: ladder };
      });
    }, function () { return null; });
  }

  function probeAll (batch, masterMs, ladderMs) {
    return Promise.all(batch.map(function (s) { return probeSource(s, masterMs, ladderMs); }))
      .then(function (rows) { return rows.filter(Boolean); });
  }

  var budget = setTimeout(finish, Number(settings.budget) || BUDGET);

  var knownImdb = resolvedMeta && /^tt[0-9]{6,9}$/.test(String(resolvedMeta.imdb || ''))
    ? { imdb: String(resolvedMeta.imdb), title: resolvedMeta.title || '', year: resolvedMeta.year || '' }
    : null;

  // Prefer the IMDb id resolved through SENZO API. The CNO catalog lookup is
  // retained as a fallback for standalone scraper users without this context.
  (knownImdb ? Promise.resolve(knownImdb) : lookup(kind, tmdbId)).then(function (hit) {
    if (!hit) { console.error('[Cno] no IMDb id for TMDB ' + tmdbId); finish(); return; }
    return getJson(sourcesUrl(kind, hit.imdb, season, episode), 4000).then(function (payload) {
      var list = pickSources(payload && payload.sources);
      if (!list.length) { console.error('[Cno] ' + hit.imdb + ': no servable source'); return []; }
      var own = list.filter(function (s) { return s.dedicated; });
      var others = list.filter(function (s) { return !s.dedicated; });
      // If the site ever drops the "dedicated" tag, treat the head of the list
      // as own instead of returning nothing.
      var primary = own.length ? own : others.slice(0, maxServers);
      var backup = own.length ? others.slice(0, maxServers) : [];
      if (!verify) return primary.map(function (s) { return { source: s, master: null, ladder: null }; });
      return probeAll(primary, OWN_DEADLINE, LADDER_DEADLINE).then(function (rows) {
        if (rows.length || !backup.length) return rows;
        console.error('[Cno] own server unusable - probing ' + backup.length + ' external servers');
        return probeAll(backup, EXT_DEADLINE, LADDER_DEADLINE);
      });
    });
  }).then(function (rows) {
    (rows || []).forEach(function (r) { pushRow(r.source, r); });
    finish();
  }, function (e) {
    console.error('[Cno] ' + (e && e.message));
    finish();
  });

  return promise;
}

module.exports = {
  getStreams: getStreams,
  probeMaster: probeMaster,
  probeLadder: probeLadder,
  lookup: lookup,
  pickSources: pickSources,
  sourcesUrl: sourcesUrl,
  catalog: CATALOG,
  base: PLAY,
  onSettings: function () {
    return [
      { type: 'header', label: 'Cno' },
      {
        type: 'switch', key: 'verify', label: 'Verify every playlist',
        description: 'Fetch each master and its top variant once, so a refused token or a decoy card never becomes a dead row. Turn off to answer with the server list as-is.',
        defaultValue: true
      },
      {
        type: 'input', key: 'maxServers', label: 'Fallback servers',
        description: 'How many external servers to try if the site\'s own encode refuses or is a decoy (default 3). They take 1.4-6.6 s each, so they are never probed while the own server answers.',
      }
    ];
  }
};
