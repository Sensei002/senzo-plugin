/**
 * senzo :: HollyMovieHD  (https://hollymoviehd.cc)
 * Senzo local scraper - CommonJS, no build step, global fetch only.
 *
 * WHAT THE CHAIN IS (walked end to end on the live site):
 *
 *   hollymoviehd.cc/{slug}-{year}/              a WordPress post, one per film
 *   hollymoviehd.cc/series/{slug}-season-{n}/   season page -> /episode/... links
 *   hollymoviehd.cc/episode/{slug}-episode-{m}/
 *        #player2[data-streamkey][data-wpnonce]  <- the only two inputs
 *
 *   POST /wp-admin/admin-ajax.php  action=ajax_getlinkstream
 *        streamkey=&nonce=&imdbid=  ->  { servers_iframe:{...}, mq:[...] }
 *        servers_iframe is a map of playable label -> goodstream embed URL.
 *        mq[] is the release ladder: every file it holds, with its name
 *        ("Dune.Part.Two.2024.1080p.WEB-DL.x264.ESub.Hollymoviehd.mp4").
 *
 *   goodstream.cc/embed/{id}[?e=token]          the player page
 *        POST (form file={id}) -> {sources:[{file,label,type}]}
 *        two sources, two CDNs of the same file:
 *          LS-25  /streamsvr/{id}/1-{d}     media playlist, segments on *.papacdnNN.shop
 *          GS-25  /pl/{key}/0-{d}           master playlist, variants back on goodstream
 *
 *   /streamsvr/{id}/1-{d}                       #EXTM3U, 1900+ #EXTINF, VOD
 *        segments  https://rr-sv26.papacdnNN.shop/{id}/{height}/{id}NNN.png
 *        PNG bytes that are really MPEG-TS, the same still-image disguise
 *        NovaHD's CDN uses.
 *
 * WHAT THIS DOES DIFFERENTLY FROM THE BUILD THAT WAS REMOVED (and why it was dead):
 *   - The old one guessed the streamsvr range (/0-31, /0-9, /0-1) and dropped any
 *     reply that was not #EXTM3U. The range is per release (1-5 for Dune, 1-17
 *     for The Odyssey) and only the embed POST knows it, so the guess never
 *     matched and the scraper always came back empty.
 *   - The embed POST is the hop the old build was missing entirely. It is also
 *     the quality proof: one embed id per file, so a title with a 720p and a
 *     1080p encode yields two ids and the ladder comes out for free.
 *   - ?e=<token> is not needed. /streamsvr/{id}/1-{d} and /pl/{key}/0-{d} answer
 *     200 with no query at all, and an *empty* ?e= actually 403s, so the token
 *     is stripped rather than forwarded.
 *
 * AUTHENTICATION: requests are deliberately attempted without cookies first.
 * Some visitors can open and play the site without a visible challenge, so do
 * not assume a browser cookie is required. If a request is challenged, optional
 * per-zone Cookie settings can be supplied by the host app:
 *
 *   hollymoviehd.cc   Cookie -> the post and ajax call
 *   goodstream.cc     Cookie -> the embed POST and playlist
 *
 * Cookie values are fallback credentials, not a prerequisite for attempting
 * the provider. A clearance cookie may be tied to the visitor IP and UA.
 *
 * MEDIA HEADERS: every playlist and every segment needs
 *   Referer: https://goodstream.cc/
 * (a bare GET is 403 "Attention Required", the exact same Referer is 200), and
 * the playlist itself needs the goodstream Cookie. Both travel in the row's
 * headers, which is the only shape a player can honour here.
 */
'use strict';

var BASE = 'https://hollymoviehd.cc';
var PLAY = 'https://goodstream.cc';
var AJAX = BASE + '/wp-admin/admin-ajax.php';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
var PROVIDER = 'HollyMovieHD';
var BUDGET = 12000;      // whole-scrape ceiling
var PAGE_MS = 6000;      // post + ajax are the two slow hops on a cold cookie
var AJAX_MS = 5000;
var EMBED_MS = 5000;     // embed POST: JSON, ~300 B
var PLAYLIST_MS = 6000;  // 160-200 KB media playlist
var MIN_DISTINCT = 4;    // a real file has hundreds; 4 is the repo's decoy floor

/* ---- settings ---- */

function settings () { return globalThis.SCRAPER_SETTINGS || {}; }

var ZONE_HOST = { holly: 'hollymoviehd.cc', stream: 'goodstream.cc' };

/**
 * Senzo may hand over the cookie jar of a browser that has already passed the
 * challenge (SCRAPER_COOKIES = { 'host': 'cookie header' }, optionally as a
 * function(host)). When it does, nothing has to be pasted by hand, and the
 * source keeps working after a restart. Older builds have neither, so the
 * settings fields remain the fallback.
 */
function bridged (host) {
  var bag = globalThis.SCRAPER_COOKIES;
  if (typeof bag === 'function') {
    try { return String(bag(host) || ''); } catch (e) { return ''; }
  }
  if (!bag || typeof bag !== 'object') return '';
  var keys = [host, 'https://' + host, 'www.' + host, host.replace(/^www\./, '')];
  for (var i = 0; i < keys.length; i++) if (bag[keys[i]]) return String(bag[keys[i]]);
  return '';
}

function cookieFor (zone) {
  var s = settings();
  var raw = zone === 'holly' ? (s.cookies || s.hollyCookie || '') : (s.streamCookies || s.playCookie || '');
  if (!String(raw || '').trim()) raw = bridged(ZONE_HOST[zone] || '');
  raw = String(raw || '').trim();
  // A pasted header often arrives as "Cookie: ..." or wrapped in quotes by the
  // settings sheet; both are harmless to strip.
  raw = raw.replace(/^cookie\s*:\s*/i, '').replace(/^['"]|['"]$/g, '').trim();
  return raw;
}

function ua () {
  // The clearance cookie is bound to the user-agent that solved the challenge,
  // so a browser-provided UA has to win over the built-in one.
  return String(settings().userAgent || globalThis.SCRAPER_USER_AGENT || '').trim() || UA;
}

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

function pageHeaders (extra) {
  var h = {
    'User-Agent': ua(),
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Upgrade-Insecure-Requests': '1'
  };
  var c = cookieFor('holly');
  if (c) h.Cookie = c;
  return Object.assign(h, extra || {});
}

function playHeaders (extra) {
  var h = {
    'User-Agent': ua(),
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: PLAY + '/',
    Origin: PLAY
  };
  var c = cookieFor('stream') || cookieFor('holly');
  if (c) h.Cookie = c;
  return Object.assign(h, extra || {});
}

/** true when Cloudflare answered instead of the site. */
function chl (status, text) {
  var head = String(text || '').slice(0, 4000);
  return status === 403 || status === 503 ||
    /Just a moment|cf-chl|Attention Required|Enable JavaScript and cookies to continue|Checking your browser/i.test(head);
}

function bodyOf (res) {
  return res.text().then(function (t) { return { status: res.status, text: t }; });
}

/* ---- tmdb ---- */

var TMDB_KEY = '439c478a771f35c05022f9feabcca01c'; // the public read key 4khdhub ships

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
      year: String(resolvedMeta.year || ''),
      imdb: String(resolvedMeta.imdb || '')
    }
    TMDB_CACHE[memo] = resolved
    return Promise.resolve(resolved)
  }
  if (TMDB_CACHE[memo]) return Promise.resolve(TMDB_CACHE[memo]);
  var path = kind === 'tv' ? 'tv' : 'movie';
  var key = String(settings().tmdbApiKey || '').trim() || TMDB_KEY;
  var url = 'https://api.themoviedb.org/3/' + path + '/' + id[0] + '?api_key=' + key + '&language=en-US';
  return timedFetch(url, { headers: { 'User-Agent': ua(), Accept: 'application/json' } }, 5000)
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (!d) return null;
      var out = {
        title: d.title || d.name || '',
        alt: d.original_title || d.original_name || '',
        year: String(d.release_date || d.first_air_date || '').slice(0, 4),
        imdb: d.imdb_id || ''
      };
      TMDB_CACHE[memo] = out;
      return out;
    }, function () { return null; });
}

/* ---- slugs ---- */

function slug (title) {
  var s = String(title || '');
  try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
  return s.replace(/[\u2018\u2019\u02bc']/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

/* ---- search (only used when a guessed URL is not a post) ---- */

function searchLinks (html) {
  var out = [], seen = {};
  var re = /<a[^>]+href="(?:https?:\/\/hollymoviehd\.cc)?\/([a-z0-9][a-z0-9\-]*?)-(\d{4})\/?"[^>]*>([\s\S]{0,160}?)<\/a>/gi;
  var m;
  while ((m = re.exec(html))) {
    var path = m[1] + '-' + m[2];
    if (seen[path]) continue;
    seen[path] = 1;
    out.push({
      url: BASE + '/' + path + '/',
      path: path,
      year: Number(m[2]) || 0,
      title: String(m[3] || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    });
  }
  return out;
}

function bestMatch (items, title, year) {
  var want = slug(title).replace(/-/g, '');
  var scored = (items || []).map(function (it) {
    var have = String(it.path || '').replace(/-\d+$/, '').replace(/-/g, '');
    var score = 0;
    if (have === want) score += 100;
    else if (have.indexOf(want) === 0 || want.indexOf(have) === 0) score += 60;
    else if (have.indexOf(want) >= 0 || want.indexOf(have) >= 0) score += 25;
    if (year && it.year === Number(year)) score += 40;
    else if (year && it.year) score -= Math.min(20, Math.abs(it.year - Number(year)) * 4);
    return { it: it, score: score };
  });
  scored.sort(function (a, b) { return b.score - a.score; });
  return scored.length && scored[0].score > 0 ? scored[0].it : null;
}

function searchPage (query) {
  var url = BASE + '/search/' + encodeURIComponent(String(query).trim().replace(/\s+/g, '+')) + '/';
  return timedFetch(url, { headers: pageHeaders() }, PAGE_MS)
    .then(bodyOf)
    .then(function (res) {
      if (chl(res.status, res.text)) return { blocked: true, html: '' };
      return { html: String(res.text || '') };
    }, function () { return { html: '' }; });
}

/* ---- post page ---- */

function postMeta (html, status) {
  var key = (html.match(/data-streamkey=["']([^"']+)["']/i) || [])[1] || '';
  var nonce = (html.match(/data-wpnonce=["']([^"']+)["']/i) || [])[1] || '';
  var imdb = (html.match(/tt\d{7,8}/) || [])[0] || '';
  var title = ((String(html).match(/<title[^>]*>([^<]*)/i) || [])[1] || '').replace(/&amp;/g, '&').trim();
  var inline = [], seen = {};
  var re = /goodstream\.cc\/embed\/([A-Za-z0-9_\-]+)/g, m;
  while ((m = re.exec(String(html)))) if (!seen[m[1]]) { seen[m[1]] = 1; inline.push(m[1]); }
  return { status: status, key: key, nonce: nonce, imdb: imdb, title: title, inline: inline, html: String(html) };
}

function postPage (url) {
  return timedFetch(url, { headers: pageHeaders({ Referer: BASE + '/' }) }, PAGE_MS)
    .then(bodyOf)
    .then(function (res) {
      if (chl(res.status, res.text)) return { blocked: true, status: res.status };
      var meta = postMeta(res.text, res.status);
      meta.url = url;
      // A 404 page carries the theme's <title>, so "it parsed" is not "it is
      // the post": a film post always exposes the player markup.
      meta.hit = !!(meta.key || meta.inline.length);
      return meta;
    }, function (e) { return { blocked: true, error: e && e.message }; });
}

/* ---- ajax ---- */

function ajax (meta, referer, tmdbId) {
  if (!meta || !meta.key) return Promise.resolve(null);
  var form = 'action=ajax_getlinkstream' +
    '&streamkey=' + encodeURIComponent(meta.key) +
    '&nonce=' + encodeURIComponent(meta.nonce || '') +
    '&imdbid=' + encodeURIComponent(meta.imdb || '') +
    '&tmdbid=' + encodeURIComponent(String(tmdbId || '').replace(/\D/g, ''));
  return timedFetch(AJAX, {
    method: 'POST',
    body: form,
    headers: pageHeaders({
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Origin: BASE,
      Referer: referer || BASE + '/'
    })
  }, AJAX_MS).then(bodyOf).then(function (res) {
    if (chl(res.status, res.text)) return null;
    var t = String(res.text || '').trim();
    if (!t || t === '0' || t.charAt(0) !== '{') return null;
    try { return JSON.parse(t); } catch (e) { return null; }
  }, function () { return null; });
}

/** { servers_iframe, mq } -> [{ id, label, quality }] best first. */
function embedCandidates (payload, fallbackIds) {
  var byId = {}, order = [];
  function qualityOf (text) {
    var m = String(text || '').match(/(\d{3,4})p/i);
    return m ? m[1] + 'p' : '';
  }
  function idOf (url) {
    var m = String(url || '').match(/\/embed\/([A-Za-z0-9_\-]+)/);
    return m ? m[1] : '';
  }
  function note (id, label, quality) {
    if (!id) return;
    if (!byId[id]) { byId[id] = { id: id, label: label || '', quality: quality || '' }; order.push(id); }
    else if (quality && !byId[id].quality) byId[id].quality = quality;
  }

  ((payload && payload.mq) || []).forEach(function (item) {
    var q = qualityOf(item && item.title);
    var inner = (item && item.servers_iframe) || {};
    Object.keys(inner).forEach(function (name) { note(idOf(inner[name]), name, q); });
  });

  var top = (payload && payload.servers_iframe) || {};
  Object.keys(top).forEach(function (name) { note(idOf(top[name]), name, qualityOf(name)); });

  (fallbackIds || []).forEach(function (id) { note(id, 'player', ''); });

  return order.map(function (id) { return byId[id]; }).filter(function (c) {
    // Every other label the player offers (hydrax, ...) is a third-party embed
    // this scraper cannot resolve; streamsvr is the one that leads to the file.
    return c.id && (!c.label || c.label === 'player' || /streamsvr/i.test(c.label));
  }).sort(function (a, b) {
    return (Number((b.quality || '').replace('p', '')) || 0) - (Number((a.quality || '').replace('p', '')) || 0);
  });
}

/* ---- embed -> playlist ---- */

/**
 * POST /embed/{id} -> [{ file, label }]. This is what mints the
 * /streamsvr/{id}/1-{d} range; there is no way to guess {d}.
 */
function embedSources (id) {
  var url = PLAY + '/embed/' + id;
  return timedFetch(url, {
    method: 'POST',
    body: 'file=' + encodeURIComponent(id) + '&csrf_token=',
    headers: playHeaders({
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: url,
      Accept: 'application/json, text/javascript, */*; q=0.01'
    })
  }, EMBED_MS).then(bodyOf).then(function (res) {
    if (chl(res.status, res.text)) return { blocked: true };
    var t = String(res.text || '').trim();
    if (t.charAt(0) !== '{') return null;
    var json;
    try { json = JSON.parse(t); } catch (e) { return null; }
    var out = [];
    ((json && json.sources) || []).forEach(function (s) {
      var file = String((s && s.file) || '');
      if (!file) return;
      // The token is dead weight: the same resource answers without it, and an
      // empty ?e= 403s, so strip it instead of forwarding it.
      file = file.replace(/[?&]e=[^&]*$/, '').replace(/[?&]$/, '');
      if (!/^https?:\/\//i.test(file)) file = PLAY + (file.charAt(0) === '/' ? file : '/' + file);
      out.push({ file: file, label: String((s && s.label) || ''), type: String((s && s.type) || '') });
    });
    return { sources: out };
  }, function () { return null; });
}

function parsePlaylist (text) {
  var lines = String(text).split(/\r?\n/);
  var segs = {}, seconds = 0, height = 0, variant = '', variantHeight = 0;
  var wantVariant = false;
  var i, l, h;
  for (i = 0; i < lines.length; i++) {
    l = String(lines[i]).trim();
    if (!l) continue;
    if (l.indexOf('#EXTINF:') === 0) {
      seconds += Number((l.match(/#EXTINF:([0-9.]+)/) || [])[1] || 0);
      continue;
    }
    if (l.indexOf('#EXT-X-STREAM-INF:') === 0) {
      h = Number((l.match(/RESOLUTION=\d+x(\d{3,4})/) || [])[1] || 0);
      wantVariant = h >= variantHeight;
      if (wantVariant) variantHeight = h;
      continue;
    }
    if (l.charAt(0) === '#') continue;
    if (wantVariant) { variant = l; wantVariant = false; continue; }
    segs[l] = 1;
    h = Number((l.match(/\/(\d{3,4})\//) || [])[1] || 0);
    if (h >= 240 && h <= 4320) height = Math.max(height, h);
  }
  return {
    distinct: Object.keys(segs).length,
    seconds: Math.round(seconds),
    height: height || variantHeight,
    variant: variantHeight ? variant : ''
  };
}

/** A playlist is real only if it carries a full, distinct segment list. */
function probePlaylist (url, depth) {
  return timedFetch(url, { headers: playHeaders() }, PLAYLIST_MS)
    .then(bodyOf)
    .then(function (res) {
      if (chl(res.status, res.text)) return { blocked: true };
      var text = String(res.text || '');
      if (text.indexOf('#EXTM3U') < 0) return null;
      var info = parsePlaylist(text);
      if (info.distinct >= MIN_DISTINCT) return { segments: info.distinct, seconds: info.seconds, height: info.height };
      // A master is a menu, not a file: follow its best rendition once.
      if (info.variant && !depth) {
        var v = /^https?:\/\//i.test(info.variant) ? info.variant : PLAY + (info.variant.charAt(0) === '/' ? '' : '/') + info.variant;
        return probePlaylist(v, 1).then(function (sub) {
          if (!sub || sub.blocked) return null;
          sub.height = sub.height || info.height;
          return sub;
        });
      }
      return null;
    }, function () { return null; });
}

function qualityFromHeight (h) {
  h = Number(h) || 0;
  return h >= 2160 ? '4K' : h >= 1440 ? '1440p' : h >= 1080 ? '1080p'
    : h >= 720 ? '720p' : h >= 480 ? '480p' : h ? h + 'p' : '';
}

function qualityRank (q) {
  var s = String(q || '').toLowerCase();
  if (s === '4k' || s.indexOf('2160') >= 0) return 2160;
  var m = s.match(/(\d{3,4})/);
  return m ? Number(m[1]) : 0;
}

/* ---- page -> post (film: one page; series: season page -> episode page) ---- */

function seriesLinks (html) {
  var out = [], seen = {};
  var re = /\/(?:series|tv)\/([a-z0-9][a-z0-9\-]*?)-season-(\d+)\/?/gi, m;
  while ((m = re.exec(String(html)))) {
    if (seen[m[1]]) continue;
    seen[m[1]] = 1;
    out.push({ path: m[1], season: Number(m[2]), url: BASE + '/series/' + m[1] + '-season-' + m[2] + '/' });
  }
  return out;
}

function bestSeries (items, title, season) {
  var want = slug(title).replace(/-/g, '');
  var scored = (items || []).map(function (it) {
    var have = String(it.path || '').replace(/-/g, '');
    var score = 0;
    if (have === want) score += 100;
    else if (have.indexOf(want) === 0 || want.indexOf(have) === 0) score += 60;
    else if (have.indexOf(want) >= 0 || want.indexOf(have) >= 0) score += 25;
    if (season && it.season === Number(season)) score += 40;
    return { it: it, score: score };
  });
  scored.sort(function (a, b) { return b.score - a.score; });
  return scored.length && scored[0].score > 0 ? scored[0].it : null;
}

/** The season page has no player; it lists /episode/<slug>-episode-<n>/ links. */
function episodeFrom (seasonHtml, episode) {
  var re = /\/episode\/([a-z0-9][a-z0-9\-]*?-episode-(\d+))\/?/gi, m, target = '';
  while ((m = re.exec(String(seasonHtml)))) {
    if (Number(m[2]) === Number(episode)) { target = m[1]; break; }
  }
  if (!target) return Promise.resolve(null);
  var url = BASE + '/episode/' + target + '/';
  return postPage(url).then(function (res) {
    return res && res.hit ? res : null;
  });
}

function browserPageUrl (meta, kind, season, episode) {
  var titleSlug = slug(meta && meta.title);
  if (!titleSlug) return '';
  if (kind === 'tv') {
    return BASE + '/series/' + titleSlug + '-season-' + Math.max(1, Number(season) || 1) + '/';
  }
  return BASE + '/' + titleSlug + (meta.year ? '-' + meta.year : '') + '/';
}

function browserPageRow (meta, kind, season, episode) {
  var url = browserPageUrl(meta, kind, season, episode);
  if (!url) return null;
  return {
    name: PROVIDER + ' · browser player',
    title: [meta.title, meta.year, 'Open in SENZO player'].filter(Boolean).join(' · '),
    browserUrl: url,
    format: 'embed',
    quality: 'auto',
    provider: PROVIDER
  };
}

function browserEmbedRow (candidate) {
  if (!candidate || !candidate.id) return null;
  return {
    name: PROVIDER + ' · browser player',
    title: [candidate.quality || 'Auto', 'Open in SENZO player'].join(' · '),
    browserUrl: PLAY + '/embed/' + encodeURIComponent(candidate.id),
    format: 'embed',
    quality: String(candidate.quality || 'auto').toLowerCase(),
    provider: PROVIDER
  };
}

function findPost (meta, kind, season, episode) {
  var guesses = [];
  var names = [meta.title, meta.alt].filter(function (t, i, a) { return t && slug(t) && a.indexOf(t) === i; });

  if (kind === 'movie') {
    names.forEach(function (name) {
      var sl = slug(name);
      if (!sl) return;
      if (meta.year) guesses.push(BASE + '/' + sl + '-' + meta.year + '/');
      guesses.push(BASE + '/' + sl + '/');
    });
  } else {
    names.forEach(function (name) {
      var sl = slug(name);
      if (!sl) return;
      guesses.push(BASE + '/series/' + sl + '-season-' + Math.max(1, Number(season) || 1) + '/');
    });
  }

  var challenged = false;

  function tryGuess (i) {
    if (i >= guesses.length) return viaSearch();
    return postPage(guesses[i]).then(function (res) {
      // A challenge is host-wide, not path-wide: no other slug will answer.
      if (res && res.blocked) { challenged = true; return viaSearch(); }
      if (!res) return tryGuess(i + 1);
      if (kind === 'movie') return res.hit ? res : tryGuess(i + 1);
      return episodeFrom(res.html, episode).then(function (ep) {
        return ep || tryGuess(i + 1);
      });
    });
  }

  function viaSearch () {
    return searchPage(meta.title + (meta.year ? ' ' + meta.year : '')).then(function (r) {
      return r.html ? r : searchPage(meta.title);
    }).then(function (r) {
      if (r.blocked) return { blocked: true };
      var html = r.html;
      if (!html) return null;
      if (kind === 'tv') {
        // Search lists seasons, not the show: /series/<slug>-season-<n>/.
        var pick = bestSeries(seriesLinks(html), meta.title, season);
        if (!pick) return null;
        return postPage(pick.url).then(function (res) {
          return res && !res.blocked ? episodeFrom(res.html, episode) : null;
        });
      }
      var hit = bestMatch(searchLinks(html), meta.title, meta.year);
      if (!hit) return null;
      return postPage(hit.url).then(function (res) {
        return res && res.hit ? res : null;
      });
    });
  }

  return tryGuess(0).then(function (found) {
    return found || (challenged ? { blocked: true } : null);
  });
}

/* ---- main ---- */

function getStreams (tmdbId, mediaType, season, episode, resolvedMeta) {
  var kind = String(mediaType || '').toLowerCase() === 'tv' ? 'tv' : 'movie';
  var s = settings();
  var maxQ = Math.max(1, Math.min(6, Number(s.maxQualities) || 3));
  var hasCookie = !!(cookieFor('holly') || cookieFor('stream'));

  return new Promise(function (resolveOut) {
    var done = false;
    var timer = setTimeout(function () { finish([]); }, Number(s.budget) || BUDGET);
    function finish (rows) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!rows.length && !hasCookie) {
        console.warn('[HollyMovieHD] no cookie configured - the site answers a Cloudflare ' +
          'challenge instead of the post. Paste the Cookie header of a browser that has ' +
          'already passed it (cf_clearance) into this scraper\'s settings.');
      }
      resolveOut(rows || []);
    }

    tmdb(tmdbId, kind, resolvedMeta).then(function (meta) {
      if (!meta || !meta.title) return finish([]);
      return findPost(meta, kind, season, episode);
    }).then(function (post) {
      if (!post || post.blocked) {
        if (post && post.blocked) console.error('[HollyMovieHD] ' + tmdbId + ': Cloudflare refused the post page; offering a browser-native page candidate');
        else console.error('[HollyMovieHD] ' + tmdbId + ': no post resolved server-side; offering a browser-native page candidate');
        var fallback = browserPageRow(meta, kind, season, episode);
        return finish(fallback ? [fallback] : []);
      }
      return ajax(post, post.url, tmdbId).then(function (payload) {
        var cands = embedCandidates(payload, post.inline).slice(0, maxQ);
        if (!cands.length) {
          console.error('[HollyMovieHD] ' + tmdbId + ': the player listed no streamsvr embed; offering its browser-native page');
          var pageCandidate = browserPageRow(meta, kind, season, episode);
          return finish(pageCandidate ? [pageCandidate] : []);
        }
        return Promise.all(cands.map(function (c) {
          return embedSources(c.id).then(function (src) {
            if (!src || src.blocked || !src.sources || !src.sources.length) return null;
            var hls = src.sources.filter(function (x) { return /\/streamsvr\//i.test(x.file); })[0] ||
              src.sources.filter(function (x) { return x.type === 'hls'; })[0] || src.sources[0];
            if (!hls) return null;
            return probePlaylist(hls.file).then(function (info) {
              if (!info || info.blocked) return null;
              return { cand: c, file: hls.file, info: info };
            });
          });
        })).then(function (found) {
          var rows = [], seen = {};
          // Load the provider's own post page in the browser. This preserves
          // its first-party page -> player -> media-host request chain and lets
          // the browser apply its own HollyMovieHD session where permitted.
          rows.push({
            name: PROVIDER + ' · browser player',
            title: [meta.title, meta.year, 'Provider player'].filter(Boolean).join(' · '),
            browserUrl: post.url,
            format: 'embed',
            quality: 'auto',
            provider: PROVIDER
          });
          (found || []).forEach(function (f) {
            if (!f) return;
            var q = f.cand.quality || qualityFromHeight(f.info.height) || 'auto';
            var key = q.toLowerCase() + '|' + f.file;
            if (seen[key]) return;
            seen[key] = 1;
            var cookie = cookieFor('stream') || cookieFor('holly') || '';
            var headers = { 'User-Agent': ua(), Referer: PLAY + '/' };
            if (cookie) headers.Cookie = cookie;
            rows.push({
              name: PROVIDER + ' \u00b7 ' + (q === 'auto' ? 'HLS' : q.toUpperCase()),
              title: [(q === 'auto' ? 'HLS' : q.toUpperCase()), 'HLS',
                f.info.segments + ' segs',
                f.info.seconds ? Math.round(f.info.seconds / 60) + ' min' : ''
              ].filter(Boolean).join(' \u00b7 '),
              url: f.file,
              quality: q.toLowerCase(),
              format: 'hls',
              // The playlist needs the goodstream cookie; the *.papacdn segments
              // need this Referer. Each host ignores the header meant for the
              // other, so one header set serves both hops.
              headers: headers,
              provider: PROVIDER
            });
          });
          rows.sort(function (a, b) { return qualityRank(b.quality) - qualityRank(a.quality); });
          return finish(rows);
        });
      });
    }).catch(function (e) {
      console.error('[HollyMovieHD] ' + ((e && e.message) || e));
      return finish([]);
    });
  });
}

module.exports = {
  getStreams: getStreams,
  slug: slug,
  embedCandidates: embedCandidates,
  parsePlaylist: parsePlaylist,
  base: BASE,
  onSettings: function () {
    return [
      { type: 'header', label: 'HollyMovieHD — automatic no-cookie test' },
      {
        type: 'paragraph',
        label: 'The provider first tries HollyMovieHD and its player host without cookies. Leave these fields empty for the first test. Only if the site refuses requests should you add optional Cookie headers from a browser session; if you do, use the matching browser User-Agent.'
      },
      { type: 'input', key: 'cookies', label: 'Optional hollymoviehd.cc cookie', description: 'Only needed if the site refuses cookie-free requests.' },
      { type: 'input', key: 'streamCookies', label: 'Optional media-host cookie', description: 'Only needed if the player host refuses cookie-free requests.' },
      { type: 'input', key: 'userAgent', label: 'Optional matching browser User-Agent', description: 'Only set this when supplying browser cookies.' },
      { type: 'input', key: 'maxQualities', label: 'Max qualities', description: '1-6, best first. Default 3.' },
      { type: 'input', key: 'tmdbApiKey', label: 'TMDB API key (optional)' }
    ];
  }
};
