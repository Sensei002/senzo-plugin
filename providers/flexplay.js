/**
 * senzo :: 1Flex  (https://www.1flex.org)
 * Nuvio / Senzo local scraper - CommonJS, global fetch only, no build step.
 *
 * Flow (verified against the live app):
 *   GET https://db.1flex.org/movie/{tmdbId}        -> TMDB-shaped metadata (+imdb_id)
 *   GET https://db.1flex.org/tv/{tmdbId}/season/{n}-> episode rows
 *   GET https://api.viduki.net/embed_providers?site=1flex
 *       -> { providers: [ { id, movie, tv } ] } iframe templates (vidy/viduki/vidfast/
 *          vidlink/vidrock/player.vidzee) which is exactly the server list the site shows.
 *   Watch page: {base}/play?id={tmdbId}&type=movie|tv&token=1flex[&server=MAIN_1]
 *
 * Most of those player hosts assemble the media URL client-side (vidlink.pro even
 * signs it through a wasm blob), so we scrape what is already reachable inside the
 * embed document and otherwise return the embed / watch page with correct Referer.
 */
'use strict';

var SITE = 'https://www.1flex.org';
var META = 'https://db.1flex.org';
var EMBED_API = 'https://api.viduki.net';
var TOKEN = '1flex';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
var PROVIDER = '1Flex';

var cache = { providers: null, at: 0 };

function h(extra) {
  return Object.assign({
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    Origin: SITE,
    Referer: SITE + '/'
  }, extra || {});
}

function timedFetch(url, options, ms) {
  var ctrl = null, timer = null;
  try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
  if (ctrl) {
    timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 9000);
    options = Object.assign({}, options || {}, { signal: ctrl.signal });
  }
  return fetch(url, options).then(function (r) { if (timer) clearTimeout(timer); return r; },
    function (e) { if (timer) clearTimeout(timer); throw e; });
}

/** TMDB detail through 1Flex's own metadata host (free, keyless). */
function detail(kind, tmdbId) {
  var path = kind === 'tv' ? '/tv/' + tmdbId : '/movie/' + tmdbId;
  return timedFetch(META + path, { headers: h() }, 8000).then(function (res) {
    if (!res.ok) throw new Error('db.1flex HTTP ' + res.status);
    return res.json();
  });
}

function embedProviders(force) {
  if (!force && cache.providers && Date.now() - cache.at < 10 * 60 * 1000) return Promise.resolve(cache.providers);
  return timedFetch(EMBED_API + '/embed_providers?site=' + TOKEN, { headers: h() }, 8000)
    .then(function (res) { return res.ok ? res.json() : {}; })
    .then(function (data) {
      var list = (data && Array.isArray(data.providers)) ? data.providers : [];
      if (list.length) { cache.providers = list; cache.at = Date.now(); }
      return list.length ? list : (cache.providers || []);
    })
    .catch(function (e) {
      console.error('[1Flex] embed_providers: ' + (e && e.message));
      return cache.providers || [];
    });
}

/** {id} / {tmdb} / {season} / {episode} templates -> concrete iframe url. */
function fill(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, function (match, key) {
    var v = vars[key];
    return v === undefined || v === null ? match : encodeURIComponent(String(v));
  });
}

function hostLabel(url) {
  try { return decodeURIComponent(url).replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, ''); }
  catch (e) { return url; }
}

/** A really long-lived CORS blockade would show up as a challenge document. */
function looksBlocked(text) {
  return /Just a moment|Attention Required|cf-chl|Enable JavaScript and cookies to continue/i.test(String(text || '').slice(0, 4000));
}

/**
 * Pull playable URLs out of a player document.
 * Covers: "file":"...m3u8", sources:[{file:...}], src="...mp4", swf/object params,
 * and base64 `?indicator=/MTIzLm1zdWo...`-style payloads used by viduki/vidy clones.
 */
function extractMedia(text, baseUrl) {
  var out = [];
  var seen = {};
  function push(url, quality) {
    if (!url) return;
    url = String(url).replace(/\\u002F/gi, '/').replace(/\\\//g, '/').trim();
    if (/^\/\//.test(url)) url = 'https:' + url;
    if (!/^https?:\/\//i.test(url)) {
      if (!url || url.charAt(0) !== '/') return;
      try { url = new URL(url, baseUrl).href; } catch (e) { return; }
    }
    if (!/\.(m3u8|mp4|mkv|webm|ts)(\?|$)/i.test(url) || seen[url]) return;
    seen[url] = 1;
    out.push({ url: url, quality: quality || '' });
  }

  var m;
  // json-ish: {"file":"https://...m3u8","label":"1080p"}
  var re1 = /["']?(?:file|url|src|sources?|link|video|playbackUrl)["']?\s*[:=]\s*["']([^"']+\.(?:m3u8|mp4|mkv|webm)(?:\?[^"']*)?)["'](?:\s*,\s*["']?(?:label|title|quality|resolution)["']?\s*[:=]\s*["']([^"']+)["'])?/gi;
  while ((m = re1.exec(text))) push(m[1], qualityFrom(m[2] || m[1]));

  // bare urls in scripts / data attributes
  var re2 = /((?:https?:)?\/\/[^"'\s<>\\]+?\.(?:m3u8|mp4|mkv|webm)(?:\?[^"'\s<>\\]*)?)/gi;
  while ((m = re2.exec(text))) push(m[1].indexOf('//') === 0 ? 'https:' + m[1] : m[1]);

  // <source src="/hls/x.m3u8">
  var re3 = /<source[^>]+src=["']([^"']+)["']/gi;
  while ((m = re3.exec(text))) push(m[1]);
  return out;
}

function qualityFrom(text) {
  var m = String(text || '').match(/(2160|1440|1080|720|480|360)\s*p?/i);
  if (m) return (m[1] === '2160' ? '4k' : m[1].toLowerCase() + 'p');
  return /4k|uhd/i.test(String(text || '')) ? '4k' : '';
}

/** base64 payloads some of these hosts park in a data attribute / script string. */
function decodeHops(text) {
  var found = [];
  var re = /["'(]([A-Za-z0-9+/=%_.-]{20,}={0,2})["')]/g;
  var m, n = 0;
  while ((m = re.exec(text)) && n < 120) {
    n++;
    var raw = m[1];
    if (!/[A-Za-z0-9+/]{20,}/.test(raw)) continue;
    var decoded = '';
    try { decoded = atob(raw.replace(/[-_]/g, '/')); } catch (e) { continue; }
    if (/\.(m3u8|mp4)/i.test(decoded)) found.push(decoded);
    else if (/^https?:\/\//i.test(decoded)) found.push(decoded);
  }
  return found;
}

function streams() { return []; }

/*
 * Same rule as the NovaHD scraper: fan the work out in parallel and answer
 * with whatever resolved before the deadline (settings.timeoutMs, default
 * BUDGET_MS). Sequential per-server hops are what made the app report
 * "Timed out".
 */
var BUDGET_MS = 2500;
var FETCH_MS = 1500;
var EARLY_GOOD = 3;

function getStreams(tmdbId, mediaType, season, episode) {
  var kind = String(mediaType).toLowerCase() === 'tv' ? 'tv' : 'movie';
  var settings = globalThis.SCRAPER_SETTINGS || {};
  var budget = Math.max(800, Number(settings.timeoutMs) || BUDGET_MS);
  var perFetch = Number(settings.resolveTimeout) || FETCH_MS;
  var allowPages = settings.keepPlayerPages !== false;
  var wantedSeason = Number(season) || 1;
  var wantedEpisode = Number(episode) || 1;
  var watch = SITE + '/play?id=' + tmdbId + '&type=' + kind + '&token=' + TOKEN +
    (kind === 'tv' ? '&season=' + wantedSeason + '&episode=' + wantedEpisode : '');

  var out = [];
  var seen = {};
  var titles = { title: 'TMDB ' + tmdbId, imdb: '' };
  var early = null;

  function push(entry, url) {
    if (!url || seen[url]) return;
    seen[url] = 1;
    out.push(entry);
    if (entry.url && !entry.external && out.filter(function (x) { return x.url && !x.external; }).length >= EARLY_GOOD && early) {
      var fire = early; early = null; fire();
    }
  }

  function directFrom(html, baseUrl, label) {
    var inner = extractMedia(html, baseUrl);
    decodeHops(html).forEach(function (candidate) {
      if (/^https?:\/\/[^ ]+\.(m3u8|mp4)/i.test(candidate)) inner.push({ url: candidate });
      else if (/^\/\//.test(candidate)) inner.push({ url: 'https:' + candidate });
      else inner = inner.concat(extractMedia(candidate, baseUrl));
    });
    var direct = inner.filter(function (c) { return /\.(m3u8|mp4|mkv|webm)(\?|$)/i.test(c.url); }).slice(0, 3);
    direct.forEach(function (c) {
      push({
        name: PROVIDER + ' · ' + label,
        title: (c.quality ? c.quality.toUpperCase() + ' · ' : '') + hostLabel(c.url),
        url: c.url,
        quality: c.quality || qualityFrom(c.url) || 'auto',
        headers: { 'User-Agent': UA, Referer: baseUrl },
        provider: PROVIDER
      }, c.url);
    });
    return direct.length;
  }

  function probe(url, label) {
    return timedFetch(url, { headers: h({ Referer: watch }) }, perFetch).then(function (res) { return res.text(); }, function () { return ''; })
      .then(function (html) {
        if (!html) { if (allowPages) push(pageStream(url, label, 'player page', titles), url); return; }
        if (looksBlocked(html)) { if (allowPages) push(pageStream(url, label + ' (Cloudflare)', 'open in browser', titles), url); return; }
        if (directFrom(html, url, label)) return;
        // one nested iframe hop, then whatever we have
        var src = (html.match(/<iframe[^>]+src=["']([^"']+)["']/i) || [])[1];
        if (!src) { if (allowPages) push(pageStream(url, label, 'player page', titles), url); return; }
        var abs = /^https?:/.test(src) ? src : new URL(src, url).href;
        return timedFetch(abs, { headers: h({ Referer: url }) }, perFetch).then(function (r) { return r.text(); }, function () { return ''; })
          .then(function (text) {
            if (!text || !directFrom(text, abs, label)) { if (allowPages) push(pageStream(url, label, 'player page', titles), url); }
          });
      })
      .catch(function (e) { console.error('[1Flex] ' + label + ': ' + (e && e.message)); });
  }

  var meta = detail(kind, tmdbId).then(function (m) {
    titles.title = (m && (m.title || m.name)) || titles.title;
    titles.imdb = (m && m.imdb_id) || '';
  }, function () {});

  var job = embedProviders(false).then(function (list) {
    var usable = list.filter(function (p) { return p && (kind === 'tv' ? p.tv : p.movie); });
    var wanted = String(settings.serverFilter || '').toLowerCase().split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    if (wanted.length) {
      var pinned = usable.filter(function (p) {
        var key = String(p.id || '').toLowerCase();
        return wanted.some(function (w) { return key.indexOf(w) >= 0; });
      });
      if (pinned.length) usable = pinned.concat(usable.filter(function (p) { return pinned.indexOf(p) < 0; }));
    }
    var vars = { id: tmdbId, tmdb: tmdbId, movie: tmdbId, season: wantedSeason, episode: wantedEpisode, s: wantedSeason, e: wantedEpisode };
    var urls = [];
    usable.slice(0, Number(settings.maxServers || 6)).forEach(function (p) {
      var url = fill(kind === 'tv' ? p.tv : p.movie, vars);
      if (!/^https?:\/\//i.test(url) || seen[url]) return;
      var label = p.id ? String(p.id).replace(/_/g, ' ') : hostLabel(url);
      urls.push({ url: url, label: label });
    });
    // all embed pages at once, not one after another
    return Promise.all(urls.map(function (u) { return probe(u.url, u.label); }));
  }, function (e) { console.error('[1Flex] embed_providers: ' + (e && e.message)); });

  var stop = new Promise(function (r) {
    early = function () { r(); };
    setTimeout(function () { r(); }, budget);
  });

  return Promise.race([Promise.allSettled([job, meta]).then(function () { return out; }), stop]).then(function () {
    var streams = out.slice();
    if (allowPages && !streams.some(function (x) { return x.external; })) streams.push(pageStream(watch, 'web player', 'open in browser', titles));
    if (!streams.length) {
      streams.push({
        name: PROVIDER + ' · web player', title: '1Flex watch page (browser)', url: watch,
        quality: 'auto', headers: { 'User-Agent': UA }, provider: PROVIDER, external: true
      });
    }
    return streams;
  }).catch(function (e) {
    console.error('[1Flex] ' + (e && e.message || e));
    return out.slice();
  });
}

function pageStream(url, label, note, titles) {
  return {
    name: PROVIDER + ' · ' + label,
    title: (titles && titles.title ? titles.title + (titles.imdb ? ' [' + titles.imdb + ']' : '') : PROVIDER) + ' · ' + note,
    url: url,
    quality: 'auto',
    headers: { 'User-Agent': UA, Referer: SITE + '/' },
    provider: PROVIDER,
    external: true
  };
}

/** Discover/listing helper for hosts that let scrapers supply catalogs. */
function discover(kind, page) {
  var path = kind === 'tv' ? '/api/tv?page=' : '/api/movie?page=';
  return timedFetch(SITE + path + (Number(page) || 1), { headers: h() }, 9000)
    .then(function (res) { return res.ok ? res.json() : {}; })
    .then(function (data) {
      var rows = data && (data.results || data.items || data.data) || [];
      return rows.map(function (r) {
        var id = r.tmdb_id || r.tmdbId || r.id;
        return {
          id: String(id),
          tmdbId: Number(id),
          name: r.title || r.name,
          type: kind === 'tv' ? 'tv' : 'movie',
          year: String(r.release_date || r.first_air_date || '').slice(0, 4),
          poster: r.poster_path ? 'https://image.tmdb.org/t/p/w500' + r.poster_path : ''
        };
      });
    })
    .catch(function () { return []; });
}

module.exports = {
  getStreams: getStreams,
  detail: detail,
  embedProviders: embedProviders,
  discover: discover,
  onSettings: function () {
    return [
      { type: 'header', label: '1Flex' },
      {
        type: 'input', key: 'timeoutMs', label: 'Time budget (ms)',
        description: 'Hard deadline for the whole scrape. Whatever resolved by then is returned, so the app never reports "Timed out". Default 2500.'
      },
      {
        type: 'input', key: 'maxServers', label: 'Max servers',
        description: 'How many embed servers to probe in parallel (default 6).'
      },
      {
        type: 'input', key: 'serverFilter', label: 'Preferred servers',
        description: 'Comma separated substrings of the server id (MAIN_1, PREMIUM, VIDUKI...). Leave empty for the site order.'
      },
      {
        type: 'switch', key: 'keepPlayerPages', label: 'Keep player/watch pages as entries',
        description: '1Flex hosts mostly build the media URL client-side. When disabled only verified .m3u8/.mp4 are returned.',
        defaultValue: true
      }
    ];
  }
};
