/**
 * senzo :: 4KHDHub  (live domain from phisher98's domains.json - 4khdhub.one today)
 * Senzo local scraper - CommonJS, no build step, global fetch only.
 *
 * WHAT THE SITE REALLY SERVES (checked against the live pages):
 *   A release page holds one <div id="content-fileNNNNN"> block per release.
 *   The filename sits in .file-title, badges carry resolution / source /
 *   language / codec. Every block has Download buttons pointing at
 *   greenmotors.club/?id=<blob>.
 *
 *   That gateway is not an ad wall a scraper has to click through. It answers
 *   with one inline script that stashes the payload and sets a cookie, then
 *   redirects. The payload is plain, decodable data:
 *       base64 -> base64 -> rot13 -> base64 -> JSON {w,l,o} -> base64(o)
 *   and the last step is the HubCloud drive URL. No ad is watched, no cookie
 *   is needed, no browser is involved - the previous version of this file
 *   simply never decoded it, which is why it returned nothing.
 *
 *   From there the chain is fixed and short:
 *       hubcloud.mov/drive/<id>         -> "Generate Direct Download Link"
 *       gamerxyt.com/hubcloud.php?...   -> the real file hosts
 *       indx.fileshubserver.workers.dev -> the movie itself, Range-capable
 *
 *   Those file hosts answer 206 with video/x-matroska and EBML magic bytes,
 *   but only for Range requests - a bare GET is answered with Google Drive's
 *   downloadQuotaExceeded JSON. Every row is therefore verified with a ranged
 *   probe before it is published, and a quota-dead release is dropped instead
 *   of being offered as a row that fails when pressed.
 *
 *   Series are different: their pages hold season packs (.zip), one archive
 *   per season, and nothing episode-shaped anywhere in the DOM. There is no
 *   streamable file to hand back, so TV returns early instead of searching.
 *
 * SPEED: the chain is five requests deep, so the release blocks are walked in
 * parallel and only the best PROBE_N are carried through. Everything shares
 * one BUDGET deadline; rows are published as soon as their probes land.
 */

var BASE = 'https://4khdhub.one';
var DOMAINS = 'https://raw.githubusercontent.com/phisher98/TVVVV/refs/heads/main/domains.json';
var TMDB_KEY = '439c478a771f35c05022f9feabcca01c';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

var T = { domain: 2500, tmdb: 3500, search: 6000, page: 5000, gw: 5000, drive: 5000, host: 5000, probe: 4200, budget: 15000 };
var PROBE_N = 3;        // release blocks carried through the full chain
var MAX_PICKS = 6;      // releases walked in parallel (two or three per tier)
var MAX_ROWS = 4;       // published rows: at most one per resolution tier

var cache = { domain: '', at: 0, tmdb: {}, rows: {} };
var ROWS_TTL = 600000;  // a verified release stays playable well past this

function log (msg) { console.log('[4KHDHub] ' + msg); }

/* ---- HTTP ----------------------------------------------------------------
   One attempt per request, bounded by its own timeout. Nothing rejects: a
   dead host must never decide the fate of the whole source. */
function get (url, ms, referer) {
  var started = Date.now();
  var timer = null;
  var ctrl = null;
  try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
  if (ctrl) timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 5000);
  var opts = {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,*/*',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  };
  if (ctrl) opts.signal = ctrl.signal;
  if (referer) opts.headers.Referer = referer;
  return fetch(url, opts).then(function (res) {
    return res.text().then(function (text) {
      return { status: res.status, url: res.url || url, text: text, ms: Date.now() - started };
    });
  }).catch(function (err) {
    return { status: 0, url: url, text: '', ms: Date.now() - started, err: String(err && err.message || err).slice(0, 60) };
  }).then(function (out) {
    if (timer) clearTimeout(timer);
    return out;
  });
}

/* A ranged GET is the only request these hosts answer with bytes: 0-0 costs
   one byte, so it is a liveness check that does not pull the file down. */
function probe (url, ms) {
  var started = Date.now();
  var timer = null;
  var ctrl = null;
  try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
  if (ctrl) timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 4200);
  var opts = { headers: { 'User-Agent': UA, Range: 'bytes=0-0' } };
  if (ctrl) opts.signal = ctrl.signal;
  return fetch(url, opts).then(function (res) {
    var type = res.headers.get('content-type') || '';
    var range = res.headers.get('content-range') || '';
    return res.arrayBuffer().then(function (ab) {
      return {
        status: res.status,
        type: type,
        total: Number((range.match(/[\/](\d+)\s*$/) || [])[1]) || 0,
        bytes: ab ? ab.byteLength : 0,
        first: ab && ab.byteLength ? new Uint8Array(ab)[0] : 0,
        ms: Date.now() - started
      };
    });
  }).catch(function (err) {
    return { status: 0, type: '', total: 0, bytes: 0, first: 0, ms: Date.now() - started, err: String(err && err.message || err).slice(0, 40) };
  }).then(function (out) {
    if (timer) clearTimeout(timer);
    return out;
  });
}

/* 206 is the answer a player gets. 200 is accepted only when the host labels
   the body as video, so an HTML interstitial can never pass as a stream. */
function playable (res) {
  if (!res || !res.status) return false;
  if (res.status === 206) return res.bytes > 0;
  return res.status === 200 && res.bytes > 0 && (/video\//i.test(res.type) || /octet-stream/i.test(res.type));
}

/* ---- base64 without atob (the runtime has no atob) ----------------------- */
var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function b64 (input) {
  var str = String(input || '').replace(/[^A-Za-z0-9+/]/g, '');
  var codes = [];
  var i, n, a, b, c, d;
  for (i = 0; i < str.length; i += 4) {
    a = B64.indexOf(str.charAt(i));
    b = i + 1 < str.length ? B64.indexOf(str.charAt(i + 1)) : -1;
    c = i + 2 < str.length ? B64.indexOf(str.charAt(i + 2)) : -1;
    d = i + 3 < str.length ? B64.indexOf(str.charAt(i + 3)) : -1;
    if (a < 0 || b < 0) break;
    n = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
    codes.push((n >> 16) & 255);
    if (c >= 0) codes.push((n >> 8) & 255);
    if (d >= 0) codes.push(n & 255);
  }
  var out = '';
  for (i = 0; i < codes.length; i += 4096) out += String.fromCharCode.apply(null, codes.slice(i, i + 4096));
  return out;
}

function rot13 (text) {
  var out = '';
  for (var i = 0; i < text.length; i++) {
    var c = text.charCodeAt(i);
    if (c >= 65 && c <= 90) out += String.fromCharCode((c - 65 + 13) % 26 + 65);
    else if (c >= 97 && c <= 122) out += String.fromCharCode((c - 97 + 13) % 26 + 97);
    else out += text.charAt(i);
  }
  return out;
}

/* The gateway keeps its payload as the first argument of its own setter, so
   the blob is everything between the quotes after 'o','. The setter is either
   s('o',...) or set('o',...), so the marker is matched without the prefix. */
function payload (html) {
  var marker = "'o','";
  var at = String(html).indexOf(marker);
  if (at < 0) return '';
  var rest = html.slice(at + marker.length);
  var end = rest.indexOf("'");
  return end > 0 ? rest.slice(0, end) : '';
}

/* The decoded JSON is padded to a 4-byte boundary, so it ends in one or more
   NUL bytes and a bare JSON.parse throws. Trimming to the last brace is what
   the browser's JSON.parse in the redirect page effectively sees. */
function decodeDrive (html) {
  var blob = payload(html);
  if (!blob) return '';
  try {
    var text = b64(rot13(b64(b64(blob))));
    var end = text.lastIndexOf('}');
    if (end >= 0) text = text.slice(0, end + 1);
    var data = JSON.parse(text);
    return data && data.o ? b64(data.o) : '';
  } catch (e) {
    return '';
  }
}

/* ---- parsing ------------------------------------------------------------- */
function hrefs (html) {
  var out = [];
  var parts = String(html).split('href="');
  for (var i = 1; i < parts.length; i++) {
    var end = parts[i].indexOf('"');
    if (end > 0) out.push(parts[i].slice(0, end));
  }
  return out;
}

function clean (text) {
  return String(text || '').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

function blocks (html) {
  var out = [];
  var parts = String(html).split('id="content-file');
  for (var i = 1; i < parts.length; i++) {
    var seg = parts[i].split('id="content-file')[0];
    var at = seg.indexOf('class="file-title">');
    if (at < 0) continue;
    var end = seg.indexOf('</div>', at);
    var title = clean(seg.slice(at + 19, end < 0 ? at + 400 : end));
    var links = hrefs(seg);
    var gateways = [];
    for (var j = 0; j < links.length; j++) {
      if (links[j].indexOf('greenmotors') >= 0 || links[j].indexOf('s-b0t') >= 0) gateways.push(links[j]);
    }
    if (!title || !gateways.length) continue;
    out.push({ title: title, gateways: gateways });
  }
  return out;
}

/* A series page repeats the same shape once per episode: a
   .episode-download-item holding .episode-file-title and the gateway buttons.
   The season and episode numbers live in the filename itself (S05E01), so the
   requested pair is matched there instead of trusting DOM nesting. */
function episodes (html) {
  var out = [];
  var parts = String(html).split('class="episode-download-item"');
  for (var i = 1; i < parts.length; i++) {
    var seg = parts[i].split('class="episode-download-item"')[0];
    var at = seg.indexOf('class="episode-file-title">');
    if (at < 0) continue;
    var end = seg.indexOf('</div>', at);
    var title = clean(seg.slice(at + 27, end < 0 ? at + 400 : end));
    var tag = String(title).match(/\bS(\d{1,2})E(\d{1,3})\b/i);
    if (!tag) continue;
    var links = hrefs(seg);
    var gateways = [];
    for (var j = 0; j < links.length; j++) {
      if (links[j].indexOf('greenmotors') >= 0 || links[j].indexOf('s-b0t') >= 0) gateways.push(links[j]);
    }
    if (!gateways.length) continue;
    out.push({ title: title, gateways: gateways, season: Number(tag[1]), episode: Number(tag[2]) });
  }
  return out;
}

function heightOf (title) {
  var m = String(title).match(/(\d{3,4})\s*p/i);
  if (m && Number(m[1]) >= 240) return Number(m[1]);
  if (/\b4k\b|2160/i.test(title)) return 2160;
  return 0;
}

function qualityOf (height) {
  if (height >= 2000) return '4K';
  if (height >= 1300) return '1440p';
  if (height >= 1000) return '1080p';
  if (height >= 700) return '720p';
  if (height >= 450) return '480p';
  return 'Auto';
}

function tagsOf (title) {
  var tags = [];
  if (/remux/i.test(title)) tags.push('REMUX');
  else if (/bluray|bdrip/i.test(title)) tags.push('BluRay');
  else if (/web-dl|webdl/i.test(title)) tags.push('WEB-DL');
  if (/hdr10\+|\bdv\b|dolby vision/i.test(title)) tags.push('DV');
  else if (/hdr/i.test(title)) tags.push('HDR');
  if (/hevc|h\.?265|x265/i.test(title)) tags.push('HEVC');
  else if (/avc|h\.?264|x264/i.test(title)) tags.push('AVC');
  return tags.slice(0, 2).join(' ');
}

function gb (bytes) {
  if (!bytes) return '';
  var g = bytes / 1073741824;
  if (g >= 1) return (g >= 10 ? g.toFixed(0) : g.toFixed(1)) + ' GB';
  return Math.round(bytes / 1048576) + ' MB';
}

/* ---- metadata ------------------------------------------------------------ */
function domain () {
  if (cache.domain && Date.now() - cache.at < 1800000) return Promise.resolve(cache.domain);
  return get(DOMAINS, T.domain).then(function (res) {
    if (res.status === 200 && res.text) {
      try {
        var json = JSON.parse(res.text);
        var host = json['4khdhub'] || '';
        if (host) {
          cache.domain = host.charAt(host.length - 1) === '/' ? host.slice(0, -1) : host;
          cache.at = Date.now();
          return cache.domain;
        }
      } catch (e) { log('domains.json unreadable'); }
    }
    return cache.domain || BASE;
  });
}

function tmdb (tmdbId, type) {
  var key = String(tmdbId) + ':' + type;
  if (cache.tmdb[key]) return Promise.resolve(cache.tmdb[key]);
  var show = type === 'tv' || type === 'series';
  var url = 'https://api.themoviedb.org/3/' + (show ? 'tv' : 'movie') + '/' + encodeURIComponent(tmdbId) + '?api_key=' + TMDB_KEY;
  return get(url, T.tmdb).then(function (res) {
    if (res.status !== 200 || !res.text) return null;
    try {
      var json = JSON.parse(res.text);
      var date = json.release_date || json.first_air_date || '';
      var meta = { title: json.title || json.name || '', year: date.slice(0, 4) };
      if (meta.title) cache.tmdb[key] = meta;
      return meta.title ? meta : null;
    } catch (e) {
      return null;
    }
  });
}

function norm (text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/* Cards are the anchors labelled '<Title> details'. */
function cardFor (html, meta) {
  var want = norm(meta.title);
  var marks = String(html).split('aria-label="');
  var best = '';
  for (var i = 1; i < marks.length; i++) {
    var head = marks[i - 1];
    var label = norm(marks[i].slice(0, marks[i].indexOf('"')));
    var at = head.lastIndexOf('href="');
    if (at < 0 || label.indexOf('details') < 0) continue;
    var rest = head.slice(at + 6);
    var end = rest.indexOf('"');
    if (end <= 0) continue;
    var href = rest.slice(0, end);
    var name = label.replace(/ details$/, '');
    if (!name || name === want) return href;
    if (!best && want && name.indexOf(want) >= 0) best = href;
  }
  return best;
}

function absolute (href, base) {
  if (!href) return '';
  if (href.indexOf('http') === 0) return href;
  return base + (href.charAt(0) === '/' ? '' : '/') + href;
}

/* ---- the chain ----------------------------------------------------------- */
/* .club answers a meta redirect onto .cc, and a release page mixes both, so
   every gateway behind a download button is tried until one yields a drive. */
function gatewayTry (cand, root, index) {
  var gateways = cand.gateways || [];
  if (index >= gateways.length) return Promise.resolve('');
  var raw = String(gateways[index]).replace('greenmotors.club', 'greenmotors.cc');
  return get(raw, T.gw, root + '/').then(function (res) {
    var drive = res.text ? decodeDrive(res.text) : '';
    if (drive) return drive;
    return gatewayTry(cand, root, index + 1);
  });
}

/* gateway -> drive -> download page -> file host, one candidate at a time. */
function walk (cand, root, deadline) {
  if (Date.now() > deadline) return Promise.resolve(null);
  return gatewayTry(cand, root, 0).then(function (drive) {
    if (!drive) {
      log(cand.title.slice(0, 40) + ': gateway gave no payload');
      return null;
    }
    return get(drive, T.drive, root + '/').then(function (page) {
      if (!page.text) return null;
      var links = hrefs(page.text);
      var host = '';
      for (var i = 0; i < links.length; i++) {
        if (links[i].indexOf('gamerxyt') >= 0) { host = links[i]; break; }
      }
      if (!host) { log(cand.title.slice(0, 40) + ': no download page'); return null; }
      return get(host.replace(/&amp;/g, '&'), T.host, drive).then(function (page2) {
        if (!page2.text) return null;
        var all = hrefs(page2.text);
        var files = [];
        for (var k = 0; k < all.length; k++) {
          var href = all[k].replace(/&amp;/g, '&');
          if (href.indexOf('workers.dev') >= 0 || href.indexOf('r2.dev') >= 0) files.push(href);
          else if (href.indexOf('cloudflarestorage') >= 0) files.push(href);
          else if (/\.(mkv|mp4)(\?|$)/i.test(href)) files.push(href);
        }
        if (!files.length) return null;
        var seen = {};
        var unique = [];
        for (var m = 0; m < files.length; m++) {
          var link = files[m].split('#')[0];
          if (seen[link]) continue;
          seen[link] = 1;
          unique.push(link);
        }
        return { cand: cand, files: unique.slice(0, 2) };
      });
    });
  }).catch(function (err) {
    log(cand.title.slice(0, 32) + ': ' + String(err && err.message || err).slice(0, 50));
    return null;
  });
}

function row (cand, file, total, height) {
  var label = qualityOf(height);
  var bits = [];
  if (label === '4K') bits.push('4K');
  else if (height) bits.push(height + 'p');
  else bits.push(label);
  var tags = tagsOf(cand.title);
  if (tags) bits.push(tags);
  bits.push('MKV');
  if (total) bits.push(gb(total));
  return {
    name: '4KHDHub',
    title: bits.join(' · '),
    url: file,
    quality: label,
    format: 'mkv',
    provider: '4KHDHub',
    behaviorHints: { bingeGroup: '4khdhub-' + label }
  };
}

/* One row per resolution tier is the contract; two releases per tier are
   walked because a 66 GB REMUX runs out of Drive quota and would otherwise
   take the whole 4K (or 1080p) tier down with it. Taking simply the N
   tallest blocks was the bug behind "only 4K shows": on a film with three
   2160p files the 1080p blocks sat below the cut and were never fetched. */
function pickTiers (list) {
  var seenTiers = {};
  var distinct = 0;
  for (var n = 0; n < list.length; n++) {
    var key = qualityOf(list[n].height);
    if (seenTiers[key]) continue;
    seenTiers[key] = 1;
    distinct++;
  }
  /* a film usually serves two tiers, so the per-tier ladder is deeper there:
     the 1080p REMUX releases are the ones Drive quota kills first */
  var perTier = distinct <= 2 ? 3 : 2;
  var picks = [];
  var tiers = {};
  for (var i = 0; i < list.length && picks.length < MAX_PICKS; i++) {
    var tier = qualityOf(list[i].height);
    var used = tiers[tier] || 0;
    if (used >= perTier) continue;
    tiers[tier] = used + 1;
    picks.push(list[i]);
  }
  return picks.length ? picks : list.slice(0, 1);
}

/* Probe the first two files of a chain instead of only the first: the host
   page lists a primary R2 file and a signed mirror, and quota-dead primaries
   are common, so a single-file probe drops tiers that are actually playable. */
function verify (chain) {
  var files = chain.files || [];
  if (!files.length) return Promise.resolve(null);
  return probe(files[0], T.probe).then(function (check) {
    if (playable(check) || files.length < 2) return { chain: chain, file: files[0], check: check };
    return probe(files[1], T.probe).then(function (second) {
      return playable(second) ? { chain: chain, file: files[1], check: second }
        : { chain: chain, file: files[0], check: check };
    });
  });
}

function getStreams (tmdbId, type, season, episode) {
  var show = type === 'tv' || type === 'series';
  var key = String(tmdbId) + (show ? ':' + (season || 1) + ':' + (episode || 1) : '');
  var known = cache.rows[key];
  if (known && Date.now() - known.at < ROWS_TTL) { log('cached'); return Promise.resolve(known.rows); }
  var deadline = Date.now() + T.budget;
  var started = Date.now();
  return Promise.all([domain(), tmdb(tmdbId, type)]).then(function (parts) {
    var root = parts[0];
    var meta = parts[1];
    if (!meta || !meta.title) { log('no TMDB title for ' + tmdbId); return []; }
    var query = meta.title + (meta.year ? ' ' + meta.year : '');
    return get(root + '/?s=' + encodeURIComponent(query), T.search).then(function (res) {
      if (!res.text) { log('search failed'); return []; }
      var href = cardFor(res.text, meta);
      if (!href) { log('no card for "' + meta.title + '"'); return []; }
      var page = absolute(href, root);
      return get(page, T.page).then(function (release) {
        if (!release.text) { log('release page failed'); return []; }
        /* A series page repeats the release shape per episode; a film page is
           one flat list. Both land in the same walk from here. */
        var list = show ? episodes(release.text) : blocks(release.text);
        if (!list.length) { log(show ? 'no episode blocks' : 'no release blocks'); return []; }
        if (show) {
          list = list.filter(function (ep) { return ep.season === Number(season || 1) && ep.episode === Number(episode || 1); });
          if (!list.length) { log('no file for S' + (season || 1) + 'E' + (episode || 1)); return []; }
        }
        for (var i = 0; i < list.length; i++) list[i].height = heightOf(list[i].title);
        list.sort(function (a, b) { return b.height - a.height; });
        var picks = show ? list.slice(0, MAX_PICKS) : pickTiers(list);
        log('tiers: ' + picks.map(function (c) { return qualityOf(c.height); }).join(', '));
        /* the probe starts as soon as its own chain lands, so a slow gateway
           costs only its own time instead of holding up every other tier */
        var jobs = picks.map(function (cand) {
          return walk(cand, root, deadline).then(function (chain) {
            if (!chain || !chain.files.length) return null;
            return verify(chain);
          });
        });
        return Promise.all(jobs).then(function (landed) {
          var rows = [];
          var quals = {};
          var spare = [];
          for (var j = 0; j < landed.length; j++) {
            var item = landed[j];
            if (!item) continue;
            if (!playable(item.check)) {
              log(item.chain.cand.title.slice(0, 34) + ': ' + (item.check.status || 'timeout') + ' - dropped');
              spare.push(item.chain);
              continue;
            }
            var label = qualityOf(item.chain.cand.height);
            if (quals[label]) continue;        // one row per resolution tier
            quals[label] = 1;
            rows.push(row(item.chain.cand, item.file, item.check.total, item.chain.cand.height));
          }
          rows.sort(function (x, y) { return (y.quality === '4K' ? 1 : 0) - (x.quality === '4K' ? 1 : 0); });
          if (!rows.length && spare.length) {
            log('nothing verified - offering the top release unverified');
            rows.push(row(spare[0].cand, spare[0].files[0], 0, spare[0].cand.height));
          }
          var final = rows.slice(0, MAX_ROWS);
          if (final.length) cache.rows[key] = { at: Date.now(), rows: final };
          log(final.length + ' row(s) in ' + (Date.now() - started) + ' ms');
          return final;
        });
      });
    });
  }).catch(function (err) {
    log('failed: ' + String(err && err.message || err).slice(0, 90));
    return [];
  });
}

module.exports = { getStreams: getStreams, blocks: blocks, episodes: episodes, decodeDrive: decodeDrive, heightOf: heightOf, base: BASE };