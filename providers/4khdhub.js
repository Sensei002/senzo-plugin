/**
 * senzo :: 4KHDHub  (https://4khdhub.one)
 * Senzo local scraper - CommonJS, no build step, global fetch only.
 *
 * WHAT THE SITE DOES NOW (checked against the live pages):
 *   4khdhub.click is dead - the old hardcoded base no longer resolves. The
 *   live domain comes from phisher98's domains.json (4khdhub.one today), so
 *   that lookup runs first and is cached for an hour.
 *
 *   Movies and series both moved to a new layout: <div id="content-fileNNNNN">
 *   blocks, one per release, filename in .file-title, badges for resolution /
 *   language / codec. The old .download-item selector matches nothing any
 *   more, which is why the previous version of this file returned no rows at
 *   all - it was not slow, it was empty.
 *
 *   Every button in those blocks now points at greenmotors.club/?id=<blob>:
 *   an s-b0t link gateway that stores an encrypted payload, plays an ad and
 *   only then runs the JavaScript that turns the blob into a HubCloud URL.
 *   The target is not in the HTML, and the gateway ignores both crawler user
 *   agents and its own bypass cookie, so the ad flow cannot be walked by a
 *   scraper - and imitating it is not something this plugin will do. Those
 *   buttons are dropped instead of being offered as a row that opens an
 *   advertisement. If the site ever serves a playable host again, the same
 *   code picks it up with no change: only the host classification decides.
 *
 * WHAT THIS FILE DOES:
 *   1. four requests, one attempt each (domain, TMDB, search page, release
 *      page) - no retry backoff, which used to add 1s and then 2s of pure
 *      waiting on every failure;
 *   2. parses with regex instead of cheerio. The host module
 *      (cheerio-without-node-native) cannot be loaded outside the app, so
 *      this file could never be run in the self-test harness at all, and
 *      turning 600KB of DOM into a tree cost more than the network did;
 *   3. hands back only URLs that answer with real video bytes. Every
 *      candidate is range-probed in parallel and judged by magic bytes, not
 *      by Content-Type, because these hosts lie about it;
 *   4. orders the survivors HLS first, then by resolution - the order in
 *      which they actually start playing.
 *
 * Every request is bounded by its own timeout and the whole call by BUDGET,
 * so a dead source can never sit in front of a fast one.
 */

var BASE = 'https://4khdhub.one';
var DOMAINS = 'https://raw.githubusercontent.com/phisher98/TVVVV/refs/heads/main/domains.json';
var TMDB_KEY = '439c478a771f35c05022f9feabcca01c';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

var T = { domain: 2500, tmdb: 4000, search: 6000, page: 6000, hop: 4000, probe: 2600, budget: 11000 };
var MAX_ITEMS = 8;      // release blocks per page that are worth a request
var MAX_PROBES = 6;     // candidates probed per release block

var cache = { domain: '', at: 0, tmdb: {} };

function log (msg) { console.log('[4KHDHub] ' + msg); }

/* Resolve to `fallback` on timeout, never reject: one slow host must not
   decide the fate of the whole source. */
function withTimeout (promise, ms, fallback) {
  return new Promise(function (resolve) {
    var done = false;
    var timer = setTimeout(function () { if (!done) { done = true; resolve(fallback); } }, ms);
    function settle (value) { if (!done) { done = true; clearTimeout(timer); resolve(value); } }
    promise.then(settle, function () { settle(fallback); });
  });
}

function signalFor (ms) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
}

/* One attempt. The old fetchText retried twice with 1s/2s backoff and parsed
   JSON off a response it never checked the status of. */
function getText (url, ms, headers) {
  var budget = ms || T.page;
  var init = { headers: Object.assign({ 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*' }, headers || {}) };
  var signal = signalFor(budget);
  if (signal) init.signal = signal;
  var job = fetch(url, init).then(function (res) {
    return res.text().then(function (body) { return { status: res.status, url: res.url || url, body: body }; });
  });
  return withTimeout(job, budget + 500, null);
}

function toText (html) {
  return String(html == null ? '' : html)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function attr (attrs, name) {
  var m = new RegExp('(?:^|[ ])' + name + '="([^"]*)"').exec(attrs);
  return m ? m[1] : '';
}

function abs (href, base) {
  try { return new URL(href, base).href; } catch (e) { return ''; }
}

function hostOf (url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
}

function norm (value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function dist (a, b) {
  if (a === b) return 0;
  var n = a.length, m = b.length;
  if (!n) return m;
  if (!m) return n;
  var row = new Array(m + 1), i, j;
  for (j = 0; j <= m; j++) row[j] = j;
  for (i = 1; i <= n; i++) {
    var prev = row[0];
    row[0] = i;
    for (j = 1; j <= m; j++) {
      var tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
      prev = tmp;
    }
  }
  return row[m];
}

/* ---- site lookup ---- */

function domain () {
  var now = Date.now();
  if (cache.domain && now - cache.at < 3600000) return Promise.resolve(cache.domain);
  return getText(DOMAINS, T.domain).then(function (res) {
    if (res && res.body) {
      try {
        var data = JSON.parse(res.body);
        if (data && data['4khdhub']) {
          cache.domain = String(data['4khdhub']).replace(/\/+$/, '');
          cache.at = now;
        }
      } catch (e) { log('domains.json unreadable: ' + (e && e.message)); }
    }
    return cache.domain || BASE;
  });
}

function tmdb (tmdbId, type) {
  var key = String(tmdbId) + ':' + type;
  if (cache.tmdb[key]) return Promise.resolve(cache.tmdb[key]);
  var series = type === 'series' || type === 'tv';
  var url = 'https://api.themoviedb.org/3/' + (series ? 'tv' : 'movie') + '/' + encodeURIComponent(tmdbId) + '?api_key=' + TMDB_KEY;
  return getText(url, T.tmdb).then(function (res) {
    if (!res || !res.body || res.status >= 400) return null;
    try {
      var data = JSON.parse(res.body);
      var date = series ? data.first_air_date : data.release_date;
      var meta = {
        title: series ? data.name : data.title,
        year: parseInt(String(date || '').slice(0, 4), 10) || 0,
        series: series
      };
      if (!meta.title) return null;
      cache.tmdb[key] = meta;
      return meta;
    } catch (e) { return null; }
  });
}

/* ---- search page ---- */

function cards (html) {
  var out = [], m;
  var re = /<a ([^>]*class="[^"]*movie-card[^"]*"[^>]*)>([^]*?)<\/a>/g;
  while ((m = re.exec(html))) {
    var href = attr(m[1], 'href');
    if (!href) continue;
    var body = m[2];
    var badges = [], b;
    var bre = /movie-card-format"[^>]*>([^<]*)</g;
    while ((b = bre.exec(body))) badges.push(toText(b[1]));
    out.push({
      href: href,
      title: toText((body.match(/movie-card-title"[^>]*>([^]*?)<\/h3>/) || [])[1]),
      year: parseInt(toText((body.match(/movie-card-meta"[^>]*>([^]*?)<\/p>/) || [])[1]), 10) || 0,
      badges: badges.join(' ').toLowerCase()
    });
  }
  return out;
}

function pickCard (list, meta, series) {
  var want = norm(meta.title);
  var kind = series ? 'series' : 'movies';
  var best = null, bestScore = 0;
  for (var i = 0; i < list.length; i++) {
    var card = list[i];
    var score = 0;
    if (card.badges.indexOf(kind) >= 0) score += 6;
    if (!meta.year || !card.year || Math.abs(card.year - meta.year) <= 1) score += 3;
    else score -= 8;
    var got = norm(card.title);
    if (got && got === want) score += 10;
    else if (got && want && (got.indexOf(want) >= 0 || want.indexOf(got) >= 0)) score += 6;
    else if (got && want) score += Math.max(0, 4 - Math.floor(dist(got.slice(0, 40), want.slice(0, 40)) / 2));
    if (score > bestScore) { bestScore = score; best = card; }
  }
  return best;
}

/* ---- release page ---- */

function anchors (block) {
  var out = [], m;
  var re = /<a ([^>]*)>([^]*?)<\/a>/g;
  while ((m = re.exec(block))) {
    var href = attr(m[1], 'href');
    if (!href || href.charAt(0) === '#') continue;
    out.push({ href: href, label: toText(m[2]) });
  }
  return out;
}

function pad2 (value) {
  var n = Number(value);
  if (!isFinite(n) || n <= 0) return '';
  return n < 10 ? '0' + n : String(n);
}

/* New layout: one <div id="content-file..."> per release. Old layout kept as
   a fallback so a revert on the site is not a rewrite here. */
function releaseBlocks (html) {
  var out = [];
  var seen = {};
  function push (chunk) {
    var body = chunk.slice(0, 14000);
    var links = anchors(body);
    if (!links.length) return;
    var title = toText((body.match(/file-title"[^>]*>([^]*?)<\/div>/) || [])[1]);
    var key = title || body.slice(0, 120);
    if (seen[key]) return;
    seen[key] = 1;
    out.push({ title: title, links: links, text: toText(body) });
  }
  var fresh = html.split(/<div id="content-file/);
  for (var i = 1; i < fresh.length; i++) push(fresh[i]);
  if (!out.length) {
    var legacy = html.split(/<div class="download-item"/);
    for (var j = 1; j < legacy.length; j++) push(legacy[j]);
  }
  return out;
}

function forEpisode (blocks, season, episode) {
  var ep = pad2(episode);
  if (!ep) return blocks;
  var token = 'Episode-' + ep;
  var picked = blocks.filter(function (block) {
    return block.text.indexOf(token) >= 0 || block.text.indexOf('E' + ep) >= 0;
  });
  return picked.length ? picked : blocks;
}

/* ---- link classification ---- */

var GATEWAY = /greenmotors|s-b0t|gomovies|linkshub|urlshort/i;
var CLOUD = /hubcloud|hubdrive|hblinks|hubstream/i;

function classify (url) {
  if (/\.(m3u8|mp4|mkv|ts)(\?|$)/i.test(url)) return 'media';
  var host = hostOf(url);
  if (!host) return 'other';
  if (GATEWAY.test(host)) return 'gateway';
  if (CLOUD.test(host)) return 'cloud';
  return 'other';
}

/* HubCloud landing -> var url = '...' -> link page -> the anchors a player
   would click. Two hops, both bounded, nothing retried. */
function resolveCloud (url) {
  return getText(url, T.hop, { Referer: BASE + '/' }).then(function (res) {
    if (!res || !res.body) return [];
    var next = (res.body.match(/var url ?= ?'([^']+)'/) || [])[1];
    if (!next) return anchors(res.body);
    return getText(abs(next, url), T.hop, { Referer: url }).then(function (page) {
      return page && page.body ? anchors(page.body) : [];
    });
  }, function () { return []; });
}

/* ---- byte sniffing ---- */

function kindOf (bytes) {
  var n = bytes.length;
  if (!n) return 'empty';
  var printable = 0, limit = Math.min(n, 200), i;
  for (i = 0; i < limit; i++) {
    var c = bytes[i];
    if ((c >= 32 && c < 127) || c === 9 || c === 10 || c === 13) printable++;
  }
  if (printable === limit) {
    var head = '';
    for (i = 0; i < Math.min(n, 64); i++) head += String.fromCharCode(bytes[i]);
    var text = head.replace(/^\s+/, '');
    return text.indexOf('#EXTM3U') === 0 ? 'hls' : 'text';
  }
  if (n >= 4 && bytes[0] === 26 && bytes[1] === 69 && bytes[2] === 223 && bytes[3] === 163) return 'mkv';
  if (n >= 8 && bytes[4] === 102 && bytes[5] === 116 && bytes[6] === 121 && bytes[7] === 112) return 'mp4';
  if (bytes[0] === 71 && (n < 189 || bytes[188] === 71)) return 'ts';
  if (n >= 3 && bytes[0] === 73 && bytes[1] === 68 && bytes[2] === 51) return 'audio';
  if (n >= 4 && bytes[0] === 79 && bytes[1] === 103 && bytes[2] === 103 && bytes[3] === 83) return 'audio';
  return 'other';
}

function probe (url) {
  var init = { headers: { Range: 'bytes=0-2047' } };
  var signal = signalFor(T.probe);
  if (signal) init.signal = signal;
  var job = fetch(url, init).then(function (res) {
    if (!res || res.status >= 400) return null;
    if (typeof res.arrayBuffer !== 'function') return null;
    return res.arrayBuffer().then(function (buf) {
      return kindOf(new Uint8Array(buf || 0));
    });
  });
  return withTimeout(job, T.probe + 400, null);
}

var RANK = { hls: 3, mp4: 2, ts: 1, audio: 1, mkv: 0 };

function qualityOf (blockTitle, kind) {
  var m = String(blockTitle || '').match(/(2160|1080|720|480)p/i);
  if (m) return m[1] + 'p';
  if (/\b4k\b|uhd/i.test(blockTitle || '')) return '2160p';
  return kind === 'hls' ? '' : '';
}

/* ---- one release block ---- */

function collectBlock (block) {
  var found = [];
  var clouds = [];
  var gateways = 0;
  block.links.forEach(function (link) {
    var kind = classify(link.href);
    if (kind === 'media') found.push({ url: link.href, label: link.label });
    else if (kind === 'cloud') clouds.push(link);
    else if (kind === 'gateway') gateways++;
  });
  if (gateways) log('dropped ' + gateways + ' ad-gateway button(s) in "' + (block.title || 'release') + '"');
  var hops = clouds.map(function (link) {
    return resolveCloud(link.href).then(function (links) {
      (links || []).forEach(function (inner) {
        var url = abs(inner.href || '', link.href);
        if (!url) return;
        var kind = classify(url);
        if (kind === 'media' || /r2\.dev|workers\.dev/i.test(url)) found.push({ url: url, label: inner.label || link.label });
      });
    });
  });
  return Promise.all(hops).then(function () {
    var seen = {}, unique = [];
    found.forEach(function (item) {
      if (!item.url || seen[item.url]) return;
      seen[item.url] = 1;
      unique.push(item);
    });
    if (!unique.length) return [];
    var shortlist = unique.slice(0, MAX_PROBES);
    return Promise.all(shortlist.map(function (item) {
      return probe(item.url).then(function (kind) {
        if (!kind || kind === 'text' || kind === 'empty' || kind === 'other') return null;
        return {
          url: item.url,
          kind: kind,
          label: item.label,
          quality: qualityOf(block.title, kind),
          title: block.title || '',
          score: (RANK[kind] || 0) * 100 + (parseInt(qualityOf(block.title, kind), 10) || 0)
        };
      });
    })).then(function (rows) {
      return rows.filter(function (row) { return !!row; });
    });
  });
}

function hostLabel (url) {
  var host = hostOf(url);
  return host ? host.replace(/^www\./, '') : 'direct';
}

function run (out, tmdbId, type, season, episode) {
  var series = type === 'series' || type === 'tv';
  return Promise.all([domain(), tmdb(tmdbId, type)]).then(function (parts) {
    var root = parts[0];
    var meta = parts[1];
    if (!meta || !meta.title) { log('no TMDB title for ' + tmdbId); return null; }
    var searchUrl = root + '/?s=' + encodeURIComponent(meta.title + (meta.year ? ' ' + meta.year : ''));
    return getText(searchUrl, T.search).then(function (res) {
      if (!res || !res.body) { log('search failed'); return null; }
      var card = pickCard(cards(res.body), meta, series);
      if (!card) { log('no search card for "' + meta.title + '"'); return null; }
      var pageUrl = abs(card.href, root);
      return getText(pageUrl, T.page).then(function (page) {
        if (!page || !page.body) { log('release page failed'); return null; }
        var blocks = releaseBlocks(page.body);
        if (series) blocks = forEpisode(blocks, season, episode);
        if (!blocks.length) { log('no release blocks on the page'); return null; }
        log(blocks.length + ' release block(s) on ' + pageUrl.replace(root, ''));
        return Promise.all(blocks.slice(0, MAX_ITEMS).map(collectBlock)).then(function (lists) {
          var rows = [];
          lists.forEach(function (list) { rows = rows.concat(list); });
          rows.sort(function (a, b) { return b.score - a.score; });
          var seen = {};
          rows.forEach(function (row) {
            if (seen[row.url]) return;
            seen[row.url] = 1;
            out.push({
              name: '4KHDHub - ' + (row.label || hostLabel(row.url)),
              title: (row.title ? row.title + '\n' : '') + hostLabel(row.url) + (row.kind === 'hls' ? ' (HLS)' : ''),
              url: row.url,
              quality: row.quality || undefined,
              behaviorHints: { bingeGroup: '4khdhub-' + hostLabel(row.url) }
            });
          });
          log(out.length + ' playable stream(s)');
          return out;
        });
      });
    });
  });
}

function getStreams (tmdbId, type, season, episode) {
  var out = [];
  var job = run(out, tmdbId, type, season, episode).then(function () { return out; }, function (err) {
    console.error('[4KHDHub] failed: ' + (err && err.message));
    return out;
  });
  return withTimeout(job, T.budget, null).then(function (rows) {
    if (!rows) log('budget of ' + T.budget + 'ms reached');
    return rows || out;
  });
}

module.exports = { getStreams: getStreams };
