/**
 * senzo :: CTGMovies  (https://ctgmovies.com)
 * Senzo local scraper - CommonJS, no build step, global fetch only.
 *
 * WHAT THE SITE IS: CTGMovies is a TMDB-keyed library that publishes its whole
 * catalogue as JSON. There is no HTML to parse and no player page to walk:
 *
 *   search  /api/v1/movies?search=<title>     -> { movies: [ ... ] }
 *           /api/v1/tv?search=<title>         -> [ ... ]        (a bare array)
 *   record  /api/v1/movies/<slug>             -> { ..., links: [ ... ] }
 *           /api/v1/tv/<slug>                 -> { ..., episodes: [ ... ] }
 *
 * TWO REQUESTS PER TITLE, ONE FOR A WHOLE SERIES. The TV record carries every
 * episode of every season with its links attached (Breaking Bad: 62 episodes,
 * 144 KB), so switching episodes costs nothing after the first call.
 *
 * WHY THE TMDB ROUND TRIP IS NOT OPTIONAL: every endpoint is keyed by a slug
 * ("dune-part-two") or the site's own id, never by a numeric TMDB id, and the
 * slug cannot be derived from the id. The search endpoint is keyed by title and
 * returns tmdb_id on every hit, so TMDB title -> search -> exact tmdb_id match
 * -> slug is the only exact path. Guessing the slug from the title works for
 * most films and silently picks the wrong release for a remake, so the id match
 * is required and the search is retried with the original title.
 *
 * WHAT THE LINKS ARE: direct files on the site's own drives
 * (movie.ctgfun.com/disk<N>/..., ftp.ctgfun.com/...), MP4 for the x264 encodes
 * and MKV for the x265/HEVC ones. They answer Range requests in 30-110 ms and
 * start playing on the first byte, so this is a click-to-play source, not an
 * embed. A 4K tier exists (Deadpool & Wolverine: 2160p WEB-DL, 23.9 GB) but not
 * for every title; the ladder is usually 1080p + 720p on a film and 1080p +
 * 720p per episode on a series.
 *
 * WHY EVERY LINK IS PROBED BEFORE IT IS PUBLISHED: the records keep links for
 * releases that have since been moved to another drive, and those answer
 * 200 with a body that never arrives or a redirect to a missing path. The probe
 * is a 1 KB Range GET and the disks answer it in 30-110 ms, so dropping the
 * dead ones costs one round trip and removes the rows that would have stalled
 * in the player.
 *
 * WHY THE MP4 IS PREFERRED AT AN EQUAL TIER: an equal-quality pair is usually
 * the same film encoded twice, once x264 (MP4) and once x265 (MKV). The MP4
 * plays everywhere; the HEVC MKV depends on the player. The taller release is
 * always kept - the MP4 preference only breaks ties inside one quality tier.
 */

var PROVIDER = 'CTGMovies';
var BASE = 'https://ctgmovies.com';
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
 * just the headers: a drive that answers 200 and then stalls would otherwise
 * hold the scrape open forever, which is exactly what these drives do for a
 * release that has been moved off the disk.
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

function apiHeaders () {
  return { 'User-Agent': ua(), Accept: 'application/json', Referer: BASE + '/' };
}

/** JSON or null. A Cloudflare HTML interstitial and the SPA shell are not JSON. */
function getJson (url, ms) {
  return timedFetch(url, { headers: apiHeaders() }, ms, function (r) { return r.text(); })
    .then(function (t) {
      t = String(t || '').trim();
      if (t.charAt(0) !== '{' && t.charAt(0) !== '[') return null;
      try { return JSON.parse(t); } catch (e) { return null; }
    }, function () { return null; });
}

/** 1 KB ranged GET. True only when the host actually sends bytes. */
function hasBytes (url, ms) {
  return timedFetch(url, {
    headers: { 'User-Agent': ua(), Range: 'bytes=0-1023' }
  }, ms || 4000, function (r) {
    if (!r || (r.status !== 200 && r.status !== 206)) return false;
    return r.arrayBuffer().then(function (b) { return !!b && b.byteLength > 0; }, function () { return false; });
  }).then(function (v) { return v === true; }, function () { return false; });
}

/* ---- tmdb ---- */

var TMDB_CACHE = {};

function tmdb (tmdbId, kind, resolvedMeta) {
  var id = String(tmdbId || '').match(/\d+/);
  if (!id) return Promise.resolve(null);
  var memo = kind + ':' + id[0];
  var resolvedTitle = String(resolvedMeta && resolvedMeta.title || '').trim()
  if (resolvedTitle) {
    var resolved = {
      title: resolvedTitle,
      alt: String(resolvedMeta.originalTitle || resolvedTitle),
      year: String(resolvedMeta.year || '')
    }
    TMDB_CACHE[memo] = resolved
    return Promise.resolve(resolved)
  }
  if (TMDB_CACHE[memo]) return Promise.resolve(TMDB_CACHE[memo]);
  var path = kind === 'show' ? 'tv' : 'movie';
  var key = String(settings().tmdbApiKey || '').trim() || TMDB_KEY;
  var url = 'https://api.themoviedb.org/3/' + path + '/' + id[0] + '?api_key=' + key + '&language=en-US';
  return getJson(url, 5000).then(function (d) {
    if (!d) return null;
    var out = {
      title: d.title || d.name || '',
      alt: d.original_title || d.original_name || '',
      year: String(d.release_date || d.first_air_date || '').slice(0, 4)
    };
    TMDB_CACHE[memo] = out;
    return out;
  });
}

/* ---- catalogue ---- */

var SEARCH_CACHE = {};

/** The title as TMDB writes it, then the part before the colon, then de-punctuated. */
function titleVariants (title) {
  var out = [], seen = {};
  function add (t) {
    t = String(t || '').trim();
    if (!t || seen[t] || out.length >= 3) return;
    seen[t] = 1; out.push(t);
  }
  add(title);
  add(String(title || '').split(/[:\u2013\u2014-]/)[0]);
  add(String(title || '').replace(/[:\u2019'.,!?]/g, ' ').replace(/\s+/g, ' ').trim());
  return out;
}

function search (kind, query, ms) {
  var memo = kind + '|' + query;
  if (SEARCH_CACHE[memo]) return Promise.resolve(SEARCH_CACHE[memo]);
  var url = BASE + '/api/v1/' + (kind === 'show' ? 'tv' : 'movies') + '?search=' + encodeURIComponent(query);
  return getJson(url, ms || 5000).then(function (j) {
    var list = [];
    if (Array.isArray(j)) list = j;
    else if (j && Array.isArray(j.movies)) list = j.movies;
    else if (j && Array.isArray(j.shows)) list = j.shows;
    else if (j && Array.isArray(j.results)) list = j.results;
    // Films carry slug + tmdb_id. Series carry neither: only the site's own
    // id, and their tmdb_id appears one level down in the record.
    list = list.filter(function (x) { return x && (x.slug || x.id); });
    if (list.length) SEARCH_CACHE[memo] = list;
    return list;
  });
}

function normTitle (s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Candidates, best first. Films are exact on tmdb_id; series are not - their
 * search hits carry only the site id, so a title + first-air-year match is the
 * strongest signal available at this level and the record is verified by its
 * own tmdb_id before anything is published.
 */
function rank (list, tmdbId, title, year) {
  var id = String(tmdbId || '').match(/\d+/);
  var want = normTitle(title);
  var scored = [];
  for (var i = 0; i < (list || []).length; i++) {
    var x = list[i];
    if (!x) continue;
    var score = 0;
    if (id && String(x.tmdb_id) === id[0]) score += 100;
    var t = normTitle(x.title || x.name);
    if (t === want) score += 40;
    else if (want && t.indexOf(want) === 0) score += 20;
    var y = String(x.year || x.release_date || x.first_air_date || '').slice(0, 4);
    if (year && y === year) score += 10;
    if (score > 0) scored.push({ x: x, score: score, i: i });
  }
  scored.sort(function (a, b) { return b.score - a.score || a.i - b.i; });
  return scored.map(function (e) { return e.x; });
}

function recordUrl (kind, hit) {
  var key = hit.slug || hit.id;
  return BASE + '/api/v1/' + (kind === 'show' ? 'tv' : 'movies') + '/' + encodeURIComponent(String(key));
}

function recordFor (kind, hit, deadline) {
  if (!hit || !(hit.slug || hit.id)) return Promise.resolve(null);
  return getJson(recordUrl(kind, hit), Math.max(3000, deadline - Date.now()));
}

function findRecord (kind, tmdbId, title, alt, year, deadline) {
  // A foreign release is often indexed under its English title and sometimes
  // under the original one, so both are tried before the lookup is abandoned.
  var variants = [], seenVariant = {};
  titleVariants(title).concat(titleVariants(alt)).forEach(function (v) {
    if (seenVariant[v]) return;
    seenVariant[v] = 1;
    variants.push(v);
  });
  var want = String(tmdbId || '').match(/\d+/);

  function tryRecord (ranked, j, nextQuery) {
    if (j >= ranked.length) return nextQuery();
    return recordFor(kind, ranked[j], deadline).then(function (record) {
      if (!record) return tryRecord(ranked, j + 1, nextQuery);
      var got = String(record.tmdb_id || '');
      // A slug guessed from the title can land on another release of the same
      // name; the record's own tmdb_id is the only proof it is this title.
      if (want && got && got !== want[0]) return tryRecord(ranked, j + 1, nextQuery);
      return { record: record, hit: ranked[j] };
    });
  }

  function attempt (i) {
    if (i >= variants.length) return Promise.resolve(null);
    return search(kind, variants[i], Math.max(2500, deadline - Date.now())).then(function (list) {
      var ranked = rank(list, tmdbId, title, year).slice(0, 3);
      if (!ranked.length) return attempt(i + 1);
      return tryRecord(ranked, 0, function () { return attempt(i + 1); });
    });
  }
  return Promise.resolve(attempt(0));
}

/* ---- rows ---- */

function qualityOf (label, url) {
  var s = String(label || '').toUpperCase() + ' ' + String(url || '').toUpperCase();
  if (/2160|\b4K\b|UHD/.test(s)) return '4k';
  if (/1080|FHD/.test(s)) return '1080p';
  if (/720/.test(s)) return '720p';
  if (/480/.test(s)) return '480p';
  if (/360/.test(s)) return '360p';
  return '';
}

function fmtOf (url) { return /\.mkv(\?|$)/i.test(String(url || '')) ? 'mkv' : 'mp4'; }

function gb (bytes) {
  var n = Number(bytes) || 0;
  if (!n) return '';
  return (n / 1e9 >= 1 ? (n / 1e9).toFixed(1) + ' GB' : Math.round(n / 1e6) + ' MB');
}

/* CTG tags every release with its rewrite in brackets; the film title is not useful. */
function tagOf (quality) {
  var m = String(quality || '').match(/\b(BluRay|Blu-Ray|WEB-?DL|WEB-?Rip|HDRip|HDTV|REMUX|HEVC|x264|x265)\b/i);
  return m ? m[1].toUpperCase().replace('BLU-RAY', 'BLURAY').replace('WEB-DL', 'WEB-DL') : '';
}

function row (link) {
  var quality = qualityOf(link.quality, link.url) || 'auto';
  var bits = [];
  bits.push(quality === 'auto' ? String(link.quality || 'FILE') : quality.toUpperCase());
  var tag = tagOf(link.quality);
  if (tag && quality !== 'auto') bits.push(tag);
  var lang = String(link.language || '').trim();
  var size = gb(link.size_bytes);
  if (size) bits.push(size);
  return {
    name: PROVIDER + (lang ? ' \u00b7 ' + lang : ''),
    title: bits.join(' \u00b7 '),
    url: String(link.url),
    quality: quality,
    format: fmtOf(link.url),
    provider: PROVIDER,
    behaviorHints: { bingeGroup: 'ctgmovies-' + quality }
  };
}

/** Every distinct file in a record, best tier first. */
function linksFor (kind, record, season, episode) {
  if (!record) return [];
  var links = [];
  if (kind === 'show') {
    var eps = Array.isArray(record.episodes) ? record.episodes : [];
    var s = Math.max(1, Number(season) || 1);
    var e = Math.max(1, Number(episode) || 1);
    var hit = null, i;
    for (i = 0; i < eps.length; i++) {
      if (Number(eps[i].season_number) === s && Number(eps[i].episode_number) === e) { hit = eps[i]; break; }
    }
    if (!hit) {
      for (i = 0; i < eps.length; i++) {
        if (Number(eps[i].episode_number) === e && Number(eps[i].season_number) === s) { hit = eps[i]; break; }
      }
    }
    if (!hit) return [];
    links = Array.isArray(hit.links) ? hit.links : [];
  } else {
    links = Array.isArray(record.links) ? record.links : [];
  }
  var out = [], seen = {};
  for (var n = 0; n < links.length; n++) {
    var l = links[n];
    if (!l || l.broken) continue;
    var url = String(l.url || l.hls_url || '');
    if (!/^https?:\/\//i.test(url) || seen[url]) continue;
    seen[url] = 1;
    out.push({
      url: url,
      quality: String(l.quality || ''),
      language: String(l.language || ''),
      size_bytes: Number(l.size_bytes) || 0
    });
  }
  out.sort(function (a, b) {
    var qa = heightOf(a.quality), qb = heightOf(b.quality);
    if (qa !== qb) return qb - qa;
    var fa = fmtOf(a.url) === 'mp4' ? 1 : 0, fb = fmtOf(b.url) === 'mp4' ? 1 : 0;
    if (fa !== fb) return fb - fa;
    return b.size_bytes - a.size_bytes;
  });
  return out;
}

function heightOf (q) {
  var s = String(q || '').toUpperCase();
  if (/2160|4K|UHD/.test(s)) return 2160;
  if (/1080/.test(s)) return 1080;
  if (/720/.test(s)) return 720;
  if (/480/.test(s)) return 480;
  if (/360/.test(s)) return 360;
  return 0;
}

/* ---- getStreams ---- */

function getStreams (tmdbId, mediaType, season, episode, resolvedMeta) {
  var kind = String(mediaType || '').toLowerCase() === 'tv' ? 'show' : 'movie';
  var opts = settings();
  var verify = opts.verify !== false;
  var budget = setTimeout(function () {}, 0);
  clearTimeout(budget);

  var started = Date.now();
  var deadline = started + 18000;

  return tmdb(tmdbId, kind, resolvedMeta).then(function (meta) {
    if (!meta || !meta.title) {
      console.error('[CTGMovies] no TMDB record for ' + tmdbId);
      return [];
    }
    return findRecord(kind, tmdbId, meta.title, meta.alt, meta.year, deadline).then(function (found) {
      if (!found) {
        console.error('[CTGMovies] no catalogue hit for "' + meta.title + '" (' + meta.year + ')');
        return [];
      }
      var hit = found.hit;
      var record = found.record;
      var links = linksFor(kind, record, season, episode);
      if (!links.length) {
        console.error('[CTGMovies] ' + (hit.slug || hit.id) + ': no links for this ' + (kind === 'show' ? 'episode' : 'release'));
        return [];
      }
      if (!verify) return links.map(row).slice(0, 8);
      return Promise.all(links.slice(0, 6).map(function (l) {
        return hasBytes(l.url, 4000).then(function (ok) { return ok ? l : null; });
      })).then(function (probed) {
        var good = probed.filter(Boolean);
        if (!good.length) {
          console.error('[CTGMovies] ' + (hit.slug || hit.id) + ': every file refused the probe');
          return [];
        }
        return good.map(row);
      });
    });
  }).then(function (rows) {
    return rows || [];
  }, function (e) {
    console.error('[CTGMovies] ' + (e && e.message));
    return [];
  });
}

module.exports = {
  getStreams: getStreams,
  tmdb: tmdb,
  search: search,
  rank: rank,
  linksFor: linksFor,
  qualityOf: qualityOf,
  row: row,
  base: BASE,
  onSettings: function () {
    return [
      { type: 'header', label: 'CTGMovies' },
      {
        type: 'switch', key: 'verify', label: 'Probe every file',
        description: 'Send a 1 KB Range request to each drive before publishing the row. The drives answer in 30-110 ms, so this costs almost nothing and removes releases that were moved off disk.',
        defaultValue: true
      },
      {
        type: 'input', key: 'tmdbApiKey', label: 'TMDB API key (optional)',
        description: 'Only used to turn the TMDB id into the title the site indexes. The public read key is built in.'
      }
    ];
  }
};
