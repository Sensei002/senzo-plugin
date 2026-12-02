/**
 * senzo :: NovaHD  (https://novahd.cc)
 * Nuvio / Senzo local scraper - CommonJS, no build step, uses global fetch only.
 *
 * Nova renders a SPA on top of its own JSON API, so we can ask it directly for
 * playable sources instead of scraping HTML:
 *   GET /api/sources?type=movie|show&tmdbId={id}[&season=&episode=]
 *   GET /api/sources/dub?ref={ref}&type=&tmdbId=[&season=&episode=]
 *   GET /api/movies/{tmdbId} /api/shows/{tmdbId}   (metadata + seasons)
 *   GET /api/movies|shows?page=&sort=&genre=&year=  (catalogs)
 *   GET /api/trending  /api/search?search=&page=
 * The returned url is Nova's own HLS relayer (/api/hls/index.m3u8?e=...), which
 * plays without special headers - that makes this scraper the most reliable one.
 */
'use strict';

const BASE = 'https://novahd.cc';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const VISITOR = 'senzo-' + Math.random().toString(36).slice(2, 12);
const PROVIDER = 'NovaHD';

function headers(extra) {
  return Object.assign({
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    Origin: BASE,
    Referer: BASE + '/',
    'X-Nova-Visitor': VISITOR
  }, extra || {});
}

function withTimeout(url, options, ms) {
  var ctrl = null;
  try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
  var timer = null;
  if (ctrl) {
    timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 9000);
    options = Object.assign({}, options, { signal: ctrl.signal });
  }
  return fetch(url, options).then(function (res) {
    if (timer) clearTimeout(timer);
    return res;
  }, function (err) {
    if (timer) clearTimeout(timer);
    throw err;
  });
}

function getJson(path, ms) {
  return withTimeout(BASE + path, { headers: headers() }, ms || 9000).then(function (res) {
    if (!res.ok) throw new Error('NovaHD HTTP ' + res.status);
    return res.json();
  });
}

function absolute(url) {
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  return BASE + (url.charAt(0) === '/' ? url : '/' + url);
}

/** "1080p" / "4K" / "720p" out of any label the site gives us. */
function qualityOf(source) {
  var raw = String(source.quality || source.name || source.provider || '');
  var m = raw.match(/(2160|1440|1080|720|480|360)\s*p?/i);
  if (m) return (m[1] === '2160' ? '4k' : m[1].toLowerCase() + 'p');
  if (/4k|uhd/i.test(raw)) return '4k';
  return '';
}

function normalizeLang(value) {
  var s = String(value || '').toLowerCase();
  var table = [
    [/ english|eng\b|^en$/, 'en'],
    [/(spanish|castell| ESPA|\besp\b)/, 'es'],
    [/(french|francais|\bfr\b)/, 'fr'],
    [/(german|deutsch|\bde\b)/, 'de'],
    [/(italian|\bit\b)/, 'it'],
    [/(portug|brazil|\bpt\b)/, 'pt'],
    [/(hindi|tamil|telugu|\bin\b)/, 'hi'],
    [/(japanese|\bja\b|\bjp\b)/, 'ja'],
    [/(korean|\bko\b)/, 'ko'],
    [/(chinese|\bzh\b|\bcn\b)/, 'zh'],
    [/(turkish|\btr\b)/, 'tr']
  ];
  for (var i = 0; i < table.length; i++) {
    if (table[i][0].test(s)) return table[i][1];
  }
  return s ? s.slice(0, 2) : '';
}

function subtitles(list) {
  var out = [];
  var seen = {};
  (list || []).forEach(function (s) {
    var url = absolute(s.url || s.file || s.link || (typeof s === 'string' ? s : ''));
    if (!url || seen[url]) return;
    seen[url] = 1;
    out.push({
      url: url,
      lang: normalizeLang(s.code || s.language || s.name) || 'en',
      display: s.language || s.name || 'Subtitles'
    });
  });
  return out;
}

function toStream(source, opts) {
  var url = absolute(source.url);
  if (!url) return null;
  var quality = qualityOf(source);
  var lang = normalizeLang(source.language);
  var player = String(source.provider || source.name || PROVIDER).replace(/\s*·.*$/, '');
  var h = {};
  Object.keys(source.headers || {}).forEach(function (k) {
    if (/^(host|content-length|connection|accept-encoding)$/i.test(k)) return;
    h[k] = source.headers[k];
  });
  return {
    name: (opts.suffix ? player + ' [DUB]' : player),
    title: [quality ? quality.toUpperCase() : 'AUTO', lang && lang !== 'en' ? lang.toUpperCase() : '', (opts.dub ? 'dub' : 'HLS'), url.indexOf('/api/hls/') >= 0 ? 'NovaHD' : 'external']
      .filter(Boolean).join(' · '),
    url: url,
    quality: quality || (source.type === 'mp4' ? 'auto' : 'auto'),
    size: quality ? quality.toUpperCase() + ' · ' + (opts.dub ? 'Dub' : player) : player,
    headers: h,
    provider: PROVIDER,
    language: lang || 'en',
    external: !!opts.external,
    embedUrl: source.ref || ''
  };
}

/** movie|tv -> Nova's own `movie|show` vocabulary. */
function novaType(mediaType) {
  return String(mediaType).toLowerCase() === 'tv' ? 'show' : 'movie';
}

function sourcePath(tmdbId, mediaType, season, episode) {
  var kind = novaType(mediaType);
  var q = 'type=' + kind + '&tmdbId=' + encodeURIComponent(tmdbId);
  if (kind === 'show') q += '&season=' + (Number(season) || 1) + '&episode=' + (Number(episode) || 1);
  return '/api/sources?' + q;
}

function getStreams(tmdbId, mediaType, season, episode) {
  var kind = novaType(mediaType);
  return getJson(sourcePath(tmdbId, kind, season, episode))
    .then(function (payload) {
      var subs = subtitles(payload.subtitles);
      var sources = Array.isArray(payload.sources) ? payload.sources : [];
      var streams = [];
      var seen = {};

      sources.forEach(function (source) {
        if (!source || !source.url) return;
        var item = toStream(source, {});
        if (!item || seen[item.url]) return;
        if (subs.length) item.subtitles = subs;
        seen[item.url] = 1;
        streams.push(item);
      });

      // Some Nova titles expose audio dubs through a second endpoint per source.
      var dubs = payload.dubs || payload.dubSources || [];
      var pending = sources.filter(function (s) { return s && s.ref; }).slice(0, 3).map(function (source) {
        var q = 'ref=' + encodeURIComponent(source.ref) + '&type=' + kind + '&tmdbId=' + encodeURIComponent(tmdbId);
        if (kind === 'show') q += '&season=' + (Number(season) || 1) + '&episode=' + (Number(episode) || 1);
        return getJson('/api/sources/dub?' + q, 7000)
          .then(function (res) { dubs = dubs.concat(res && res.sources || []); })
          .catch(function () { /* dub is optional */ });
      });

      return Promise.all(pending).then(function () {
        dubs.forEach(function (source) {
          if (!source || !source.url) return;
          var item = toStream(source, { dub: true, suffix: true });
          if (!item || seen[item.url]) return;
          seen[item.url] = 1;
          streams.push(item);
        });

        var settings = globalThis.SCRAPER_SETTINGS || {};
        if (settings.returnWatchPage !== false && !streams.length) {
          streams.push(watchPage(tmdbId, kind, season, episode));
        }
        return streams;
      });
    })
    .catch(function (error) {
      console.error('[NovaHD] ' + (error && error.message || error));
      return [];
    });
}

/** The native web player - last resort, opens in the app's browser view. */
function watchPage(tmdbId, kind, season, episode) {
  var url = kind === 'show'
    ? BASE + '/watch/s/' + tmdbId + '/' + (Number(season) || 1) + '/' + (Number(episode) || 1)
    : BASE + '/watch/m/' + tmdbId;
  return {
    name: PROVIDER + ' · web player',
    title: 'NovaHD watch page (browser)',
    url: url,
    quality: 'auto',
    headers: { 'User-Agent': UA },
    provider: PROVIDER,
    external: true
  };
}

/* ---- catalog helpers (used by scripts/nuvio-selftest.js and Discover tab work) ---- */

function catalog(kind, pathQuery) {
  return getJson(pathQuery, 9000).then(function (payload) {
    return (payload.results || []).filter(function (r) { return r && r.tmdbId; }).map(function (r) {
      return {
        id: String(r.tmdbId),
        tmdbId: Number(r.tmdbId),
        name: r.title,
        type: r.type === 'show' || kind === 'shows' ? 'tv' : 'movie',
        year: String(r.releaseDate || r.firstAirDate || '').slice(0, 4),
        poster: r.posterPath ? 'https://image.tmdb.org/t/p/w500' + r.posterPath : '',
        description: r.overview || ''
      };
    });
  });
}

module.exports = {
  getStreams: getStreams,
  catalog: catalog,
  base: BASE,
  onSettings: function () {
    return [
      { type: 'header', label: 'NovaHD' },
      {
        type: 'switch',
        key: 'returnWatchPage',
        label: 'Fallback to the NovaHD web player',
        description: 'When no direct stream is found, offer the watch page as an external link.',
        defaultValue: true
      }
    ];
  }
};
