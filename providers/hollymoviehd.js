/**
 * senzo :: HollyMovieHD  (https://hollymoviehd.cc)
 * Nuvio / Senzo local scraper - CommonJS, global fetch only, no build step.
 *
 * Flow (verified against the live site markup):
 *   1) tmdbId            -> title + year (TMDB API)
 *   2) GET {base}/search/{title+year}/   -> post links  /{slug}-{year}/
 *   3) GET {base}/{slug}-{year}/         -> data-streamkey + data-wpnonce (or inline
 *      goodstream/flashstream embed urls)
 *   4) POST {base}/wp-admin/admin-ajax.php
 *      action=ajax_getlinkstream&streamkey=&nonce=&imdbid=&tmdbid=
 *      -> { servers_iframe:{streamsvr,...}, subtitles:[], mq:[{title,servers_iframe}] }
 *   5) streamsvr is an embed page -> real .m3u8 lives 1 hop away.
 *
 * Cloudflare: this site answers plain requests with a "Just a moment" interstitial.
 * Put the cookies + UA of a browser that already passed the challenge into the
 * scraper settings and this returns deep .m3u8/.mp4; without them the scraper
 * yields nothing (Nuvio local scrapers cannot render JS challenges).
 */
'use strict';

var BASE = 'https://hollymoviehd.cc';
var AJAX = '/wp-admin/admin-ajax.php';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// public read-only v3 key that circulates in the Nuvio/Senzo scraper ecosystem.
var TMDB_KEY_FALLBACK = '439c478a771f35c05022f9feabcca01c';
var PROVIDER = 'HollyMovieHD';

function headers(extra) {
  var s = globalThis.SCRAPER_SETTINGS || {};
  return Object.assign({
    'User-Agent': s.userAgent || UA,
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Origin: BASE,
    Referer: BASE + '/',
    Cookie: s.cookies || ''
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

function blocked(text) {
  return /Just a moment|cf-chl|Attention Required|Enable JavaScript and cookies to continue/i.test(String(text || '').slice(0, 6000));
}

/* ---------------------------------------------------------------- tmdb meta -- */

function tmdbMeta(kind, tmdbId) {
  var s = globalThis.SCRAPER_SETTINGS || {};
  var key = s.tmdbApiKey || TMDB_KEY_FALLBACK;
  var path = kind === 'tv' ? 'tv' : 'movie';
  return timedFetch('https://api.themoviedb.org/3/' + path + '/' + tmdbId + '?api_key=' + key + '&language=en-US',
    { headers: { 'User-Agent': UA, Accept: 'application/json' } }, 8000)
    .then(function (res) {
      if (!res.ok) throw new Error('TMDB HTTP ' + res.status);
      return res.json();
    })
    .then(function (d) {
      return {
        title: d.title || d.name || '',
        year: String(d.release_date || d.first_air_date || '').slice(0, 4),
        imdb: d.imdb_id || ''
      };
    });
}

/* ------------------------------------------------------------------ search -- */

function cleanTitle(name) {
  return String(name || '')
    .replace(/\s*\((?:\d{4}|TV)\)\s*$/, '')
    .replace(/[’']/g, '')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function search(query) {
  var url = BASE + '/search/' + encodeURIComponent(String(query).trim().replace(/\s+/g, '+')) + '/';
  return timedFetch(url, { headers: headers() }, 10000).then(function (res) {
    return res.text().then(function (html) {
      if (blocked(html) || !res.ok) throw Object.assign(new Error('cloudflare'), { code: 'CF' });
      var items = [];
      var seen = {};
      var re = /<a[^>]+href=["']https?:\/\/[^\/]+\/([a-z0-9][a-z0-9\-]*?)-(\d{4})\/?["'][^>]*>(?:\s*<[^>]+>)*([^<"]{2,90})/gi;
      var m;
      var reserved = /^(search|page|genre|director|stars|release-year|movies|shows|anime|top-movies|most-viewed|recommended|most-popular-movies|imdb-top-250|top-box-office|request|account|dmca|contact|about|feed|sample-page|wp-login|wp-json)$/i;
      while ((m = re.exec(html))) {
        var slug = m[1].toLowerCase();
        if (seen[slug] || reserved.test(slug) || slug.length < 3) continue;
        seen[slug] = 1;
        items.push({
          url: BASE + '/' + m[1] + '-' + m[2] + '/',
          title: (m[3] || m[1]).replace(/\s+/g, ' ').trim(),
          year: Number(m[2])
        });
      }
      return items;
    });
  });
}

/* ------------------------------------------------------------- player keys -- */

function playerKeys(postUrl) {
  return timedFetch(postUrl, { headers: headers() }, 10000).then(function (res) {
    return res.text().then(function (html) {
      if (blocked(html) || !res.ok) throw Object.assign(new Error('cloudflare'), { code: 'CF' });
      var globalNonce = (html.match(/data-(?:wp)?nonce=["']([a-z0-9]{6,20})["']/i) || [])[1] || '';
      var pairs = [];
      var re = /<[a-z]+[^>]*data-streamkey=["']([^"']+)["'][^>]*>/gi;
      var m;
      while ((m = re.exec(html))) {
        var tag = m[0];
        pairs.push({
          streamkey: m[1],
          nonce: (tag.match(/data-(?:wp)?nonce=["']([a-z0-9]{6,20})["']/i) || [])[1] || globalNonce,
          title: (tag.match(/data-(?:title|name)=["']([^"']+)["']/i) || [])[1] || ''
        });
      }
      var inline = [];
      var re2 = /https?:\/\/(?:goodstream|flashstream)\.cc\/embed\/[A-Za-z0-9_\-]+[^\s"'<>]*/gi;
      while ((m = re2.exec(html))) if (inline.indexOf(m[0]) < 0) inline.push(m[0]);
      return { pairs: pairs, inline: inline };
    });
  });
}

/* ----------------------------------------------------------- ajax linkstream -- */

function ajaxGetLinkStream(keys, imdb, tmdb, referer) {
  var form = 'action=ajax_getlinkstream' +
    '&streamkey=' + encodeURIComponent(keys.streamkey) +
    '&nonce=' + encodeURIComponent(keys.nonce) +
    '&imdbid=' + encodeURIComponent(imdb || '') +
    '&tmdbid=' + encodeURIComponent(tmdb || '');
  return timedFetch(BASE + AJAX, {
    method: 'POST',
    body: form,
    headers: headers({
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: referer
    })
  }, 11000).then(function (res) { return res.text(); }).then(function (text) {
    if (!text || text.trim() === '0') return {};
    try { return JSON.parse(text); } catch (e) { return {}; }
  });
}

/** { servers_iframe, mq:[...] } -> flat [{name,url,quality}] */
function collectServers(payload) {
  var out = [];
  var seen = {};
  function add(name, url, quality) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return;
    var k = url.split('#')[0];
    if (seen[k]) return;
    seen[k] = 1;
    var q = quality || (url.match(/(\d{3,4})p/i) || [])[1] || '';
    out.push({ name: String(name || 'server').toLowerCase(), url: url, quality: String(q).toLowerCase() });
  }
  var si = (payload && payload.servers_iframe) || {};
  Object.keys(si).forEach(function (name) { add(name, si[name], name === 'streamsvr' ? '' : name); });
  ((payload && payload.mq) || []).forEach(function (item) {
    var q = (((item && item.title) || '').match(/(\d{3,4})p/i) || [])[1] || '';
    var inner = (item && item.servers_iframe) || {};
    Object.keys(inner).forEach(function (name) { add(item.title || name, inner[name], q); });
    if (item && item.url) add(item.title || 'download', item.url, q);
  });
  return out;
}

function pickSubtitles(payload) {
  var out = [];
  var seen = {};
  function push(list) {
    (list || []).forEach(function (s) {
      var url = typeof s === 'string' ? s : (s && (s.url || s.file || s.link)) || '';
      if (!url || !/\.(vtt|srt|ass)(\?|$)/i.test(url) || seen[url]) return;
      seen[url] = 1;
      out.push({ url: url, lang: (s && s.lang) || 'en', display: (s && (s.label || s.name)) || 'Subtitles' });
    });
  }
  push(payload && payload.subtitles);
  ((payload && payload.mq) || []).forEach(function (item) { push(item && item.subtitles); });
  return out;
}

/* ------------------------------------------------ embed page -> direct media -- */

var EMBED_HOSTS = ['goodstream.cc', 'flashstream.cc', 'playhydrax.com', 'abyss.to'];

function extractMedia(html, pageUrl) {
  var out = [];
  var seen = {};
  function push(url, quality) {
    if (!url) return;
    url = url.replace(/\\u002F/g, '/').replace(/\\\//g, '/');
    if (/^\/\//.test(url)) url = 'https:' + url;
    if (url.charAt(0) === '/') { try { url = new URL(url, pageUrl).href; } catch (e) { return; } }
    if (!/^https?:\/\//i.test(url) || !/\.(m3u8|mp4|mkv|webm)(\?|$)/i.test(url) || seen[url]) return;
    seen[url] = 1;
    out.push({ url: url, quality: quality || '' });
  }
  var m;
  var re1 = /["']?(?:file|url|src)["']?\s*[:=]\s*["']([^"']+\.(?:m3u8|mp4|mkv)(?:\?[^"']*)?)["'](?:\s*,\s*["']?(?:label|title|quality)["']?\s*[:=]\s*["']([^"']+)["'])?/gi;
  while ((m = re1.exec(html))) push(m[1], (m[2] || m[1]).match(/(\d{3,4})p/i) ? RegExp.$1 + 'p' : '');
  var re2 = /((?:https?:)?\/\/[^"'\s<>\\]+?\.(?:m3u8|mp4|mkv)(?:\?[^"'\s<>\\]*)?)/gi;
  while ((m = re2.exec(html))) push(m[1]);
  return out;
}

/** goodstream/flashstream need the /streamsvr/{id}/{start}-{end} hop, not the /embed page. */
function embedHop(url) {
  var m = url.match(/^(https?:\/\/[^/]+)\/embed\/([A-Za-z0-9_\-]+)(?:[?&](.*))?/i);
  if (!m) return [];
  var q = '';
  var e = ((m[3] || '').match(/(?:^|&)e=([^&]+)/) || [])[1];
  if (e) q = '?e=' + e;
  return ['/0-31', '/0-9', '/0-1'].map(function (range) { return m[1] + '/streamsvr/' + m[2] + range + q; });
}

function resolveEmbed(embedUrl, referer) {
  var hop = embedHost(embedUrl);
  var jobs = [];
  jobs.push(timedFetch(embedUrl, { headers: headers({ Referer: referer }) }, 9000)
    .then(function (res) { return res.text(); }, function () { return ''; })
    .then(function (html) { return blocked(html) ? [] : extractMedia(html, embedUrl); }, function () { return []; }));

  if (hop && /goodstream|flashstream/i.test(embedUrl)) {
    embedHop(embedUrl).forEach(function (candidate) {
      jobs.push(timedFetch(candidate, { headers: headers({ Referer: embedUrl }) }, 8000)
        .then(function (res) {
          if (!res.ok) return [];
          return res.text().then(function (text) {
            if (text.indexOf('#EXTM3U') < 0) return [];
            return [{ url: candidate, quality: '', playlist: text }];
          });
        }, function () { return []; }));
    });
  }
  return Promise.all(jobs).then(function (lists) {
    var flat = [];
    lists.forEach(function (l) { flat = flat.concat(l || []); });
    return flat;
  });
}

function embedHost(url) {
  for (var i = 0; i < EMBED_HOSTS.length; i++) {
    if (url.indexOf(EMBED_HOSTS[i]) >= 0) return EMBED_HOSTS[i];
  }
  return '';
}

/* ------------------------------------------------------------------- main -- */

function getStreams(tmdbId, mediaType, season, episode) {
  var kind = String(mediaType).toLowerCase() === 'tv' ? 'tv' : 'movie';
  if (kind === 'tv') return Promise.resolve([]);   // the site is movie-only

  var out = [];
  var seen = {};
  var cf = false;

  return tmdbMeta('movie', tmdbId).then(function (meta) {
    var queries = [];
    var title = cleanTitle(meta.title);
    if (title) {
      queries.push(meta.year ? title + ' ' + meta.year : title);
      queries.push(title);
    }
    if (meta.imdb) queries.push(meta.imdb);

    function nextQuery(i) {
      if (i >= queries.length || out.length || cf) return Promise.resolve();
      return search(queries[i]).then(function (found) {
        if (found && found.length) return usePosts(found, meta);
        return nextQuery(i + 1);
      }, function (err) {
        if (err && err.code === 'CF') { cf = true; return Promise.resolve(); }
        return nextQuery(i + 1);
      });
    }

    function usePosts(found) {
      var norm = function (v) { return String(v || '').toLowerCase().replace(/[^a-z0-9]/g, ''); };
      found.sort(function (a, b) {
        var ea = norm(a.title) === norm(meta.title) ? 0 : 1;
        var eb = norm(b.title) === norm(meta.title) ? 0 : 1;
        if (ea !== eb) return ea - eb;
        return Math.abs((a.year || 0) - Number(meta.year || 0)) - Math.abs((b.year || 0) - Number(meta.year || 0));
      });
      var posts = found.slice(0, 2);

      function nextPost(i) {
        if (i >= posts.length || out.length || cf) return Promise.resolve();
        return playerKeys(posts[i].url).then(function (keys) {
          var jobs = keys.pairs.length
            ? keys.pairs.slice(0, 3).map(function (p) {
              return ajaxGetLinkStream(p, meta.imdb, tmdbId, posts[i].url).then(function (payload) {
                return { payload: payload, referer: posts[i].url };
              });
            })
            : keys.inline.map(function (url) {
              return Promise.resolve({ payload: { servers_iframe: { streamsvr: url } }, referer: posts[i].url });
            });

          return jobs.reduce(function (chain, job) {
            return chain.then(function () {
              if (out.length) return Promise.resolve();
              return job.then(function (r) {
                var subs = pickSubtitles(r.payload);
                var servers = collectServers(r.payload);
                return servers.slice(0, 3).reduce(function (c2, server) {
                  return c2.then(function () {
                    if (out.length >= 6) return Promise.resolve();
                    return resolveEmbed(server.url, server.referer || r.referer).then(function (media) {
                      media.slice(0, 3).forEach(function (cand) {
                        if (seen[cand.url]) return;
                        seen[cand.url] = 1;
                        out.push({
                          name: PROVIDER + ' · ' + (server.name || 'server'),
                          title: (cand.quality || server.quality || 'auto') + ' · ' + hostOf(cand.url),
                          url: cand.url,
                          quality: cand.quality || server.quality || 'auto',
                          headers: { 'User-Agent': (globalThis.SCRAPER_SETTINGS || {}).userAgent || UA, Referer: server.referer || r.referer },
                          subtitles: subs,
                          provider: PROVIDER
                        });
                      });
                    });
                  });
                }, Promise.resolve());
              });
            });
          }, Promise.resolve());
        }, function (err) {
          if (err && err.code === 'CF') { cf = true; return Promise.resolve(); }
          return nextPost(i + 1);
        });
      }
      return nextPost(0);
    }

    return nextQuery(0);
  }).then(function () {
    var s = globalThis.SCRAPER_SETTINGS || {};
    if (cf && !out.length && s.websiteFallback !== false) {
      console.warn('[HollyMovieHD] Cloudflare interstitial: paste the cookies + user-agent of a browser ' +
        'that passed the challenge into this scraper\'s settings to unlock direct streams.');
    }
    return out;
  }).catch(function (e) {
    console.error('[HollyMovieHD] ' + (e && e.message || e));
    return out;
  });
}

function hostOf(url) {
  try { return url.replace(/^https?:\/\//, '').split('/')[0].replace(/^www\./, ''); } catch (e) { return url; }
}

module.exports = {
  getStreams: getStreams,
  search: search,
  collectServers: collectServers,
  base: BASE,
  onSettings: function () {
    return [
      { type: 'header', label: 'HollyMovieHD' },
      {
        type: 'paragraph',
        label: 'The site sits behind a Cloudflare "Just a moment" page. Open hollymoviehd.cc once in your ' +
          'browser, copy the Cookie header (needs cf_clearance) and the exact user-agent DevTools used, paste both here.'
      },
      { type: 'input', key: 'cookies', label: 'Cookie header', description: 'cf_clearance=...; PHPSESSID=...' },
      { type: 'input', key: 'userAgent', label: 'User-Agent', description: 'Must match the one that got cf_clearance.' },
      { type: 'switch', key: 'websiteFallback', label: 'Log a hint when Cloudflare blocks', defaultValue: true }
    ];
  }
};
