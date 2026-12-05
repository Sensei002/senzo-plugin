/**
 * senzo :: NovaHD  (https://novahd.cc)
 * Senzo local scraper - CommonJS, no build step, global fetch only.
 *
 * WHY THE LAST UPDATE BROKE: GET /api/sources without browser-ish fetch
 * markers answers {"provider":"Falcon"} with a PLACEHOLDER playlist: 100 copies
 * of one 6s segment (600s of a "video unavailable" card). That is exactly the
 * "I played it and got 10 minutes of nothing" bug.
 *
 * Nova fingerprints the requesting client. Sending the headers a WebView XHR
 * sends - Sec-Fetch-Site/Mode/Dest, Origin, Referer, x-nova-visitor - flips the
 * same endpoint to the real list (Swift/Heron/Rive, 400-800 *distinct* segment
 * URIs, subtitles included, playable with no special headers). The visitor
 * value MUST look like an RFC 4122 UUID: non-UUID values get the Falcon decoy.
 * QuickJS (Android) has no crypto.randomUUID, so build one from random bytes.
 *
 *   GET  /api/sources?type=movie|show&tmdbId=&season=&episode=  [verified form]
 *   GET  /api/sources/dub?ref=&type=&tmdbId=&season=&episode=   (dubbed refs)
 *   POST /api/play/premium {type,tmdbId,...}                    (adaptive master)
 *   GET  /api/trending /api/movies /api/shows /api/search       (catalogs)
 *
 * Every playlist that can be reached is still passed through inspectHls(), so
 * a recognised placeholder can never reach the player. A check that times out
 * keeps the API's HLS entry: a slow phone connection must not hide the source
 * the browser would have played.
 *
 * Heron/Rive answer with unencrypted HLS whose "segments" are JPEG stills, and
 * Swift ships the same trick twice: its English/Hindi entries are real MPEG-TS
 * served as image/jpeg, while its unlabelled entry is a 4-rung ladder
 * (2160/1080/720/360) of PNG stills. Judging by Content-Type therefore did both
 * wrong things at once - it dropped the two playable Swift rows and kept the
 * ladder that plays nothing ("SW does not play"). inspectNow() now reads the
 * first bytes (0x47 = MPEG-TS, 'ftyp' = fMP4, PNG/JPEG magic = still frame) and
 * follows the top variant before trusting a master. Keyed playlists are never
 * sniffed: premium is AES-128 and serves encrypted segments as image/png.
 *
 * WHY PREMIUM PLAYED MUTED: the premium master lists one video variant that
 * declares AUDIO="a", and eight #EXT-X-MEDIA:TYPE=AUDIO renditions (en, es,
 * esla, fr, hi, ptbr_r1, ru, ukr) plus fourteen subtitle renditions. The
 * variant playlist itself contains video segments only, so playing a variant
 * URL gives a picture with no sound. The master URL is the only thing that
 * carries the audio, and that is what getStreams returns now.
 *
 * WHY IT WAS ONLY 480P: POST /api/play/premium answers with whatever ladder the
 * client's codec claims justify. The web player sends h265/h264/hs (HEVC and
 * AVC levels); this scraper sent none of them, so the server fell back to a
 * single 1150x480 avc1 rendition while novahd.cc played 2592x1080. Sending the
 * same claims restores the full ladder - the master then lists every rendition
 * and the player picks the one it can decode.
 */
'use strict';

var BASE = 'https://novahd.cc';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
function makeVisitor () {
  var c = (typeof crypto !== 'undefined') ? crypto : null;
  if (c && typeof c.randomUUID === 'function') {
    try { return c.randomUUID(); } catch (e) {}
  }
  var bytes = new Uint8Array(16), i;
  if (c && typeof c.getRandomValues === 'function') {
    try { c.getRandomValues(bytes); } catch (e) { c = null; }
  }
  if (!c || typeof c.getRandomValues !== 'function') {
    for (i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  var hex = '';
  for (i = 0; i < 16; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) +
    '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}
var VISITOR = makeVisitor();
// real VOD => hundreds of distinct URIs / hours of duration; the card repeats
// one short segment (the classic shape is 100 x 6s = exactly 600s)
var MIN_DISTINCT = 4;
var MIN_SECONDS = 120;
var PROVIDER = 'NovaHD';
/*
 * Every request has its own abort deadline and the premium/sources jobs run
 * together. The app receives the streams once both jobs settle; a slow server
 * only costs its own timeout, never the whole scrape.
 */

function sleep (ms) { return new Promise(function (r) { setTimeout(function () { r(); }, ms); }); }

/** The header set Nova treats as "this is my own app". */
function apiHeaders (referer, extra) {
  return Object.assign({
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    Origin: BASE,
    Referer: referer || BASE + '/',
    'x-nova-visitor': VISITOR,
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty'
  }, extra || {});
}

function timedFetch (url, options, ms) {
  var ctrl = null, timer = null;
  try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
  if (ctrl) {
    timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 12000);
    options = Object.assign({}, options || {}, { signal: ctrl.signal });
  }
  return fetch(url, options).then(function (r) { if (timer) clearTimeout(timer); return r; },
    function (e) { if (timer) clearTimeout(timer); throw e; });
}

function absolute (url, from) {
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  if (from && url.charAt(0) === '/') { try { return new URL(url, from).href; } catch (e) {} }
  return BASE + (url.charAt(0) === '/' ? url : '/' + url);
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
  if (/HDR?$|720/.test(s)) return '720p';
  if (/480/.test(s)) return '480p';
  if (/360/.test(s)) return '360p';
  var m = s.match(/(\d{3,4})P/);
  return m ? m[1].toLowerCase() + 'p' : '';
}

function uniq (list) {
  var seen = {}, out = [];
  (list || []).forEach(function (v) { if (v && !seen[v]) { seen[v] = 1; out.push(v); } });
  return out;
}

function langsOf (text, type) {
  var out = [], re = new RegExp('TYPE=' + type + '[^\\n]*?LANGUAGE="([^"]+)"', 'g'), m;
  while ((m = re.exec(text))) out.push(m[1]);
  return uniq(out);
}

/**
 * Fetch + verify a playlist. Returns null for anything that is not HLS and
 * `placeholder:true` for the repeated-segment card.
 */
var inspectCache = new Map(); // url -> {at, info}, avoids re-fetching the same token

function inspectHls (url, headers, ms, noSniff) {
  var hit = inspectCache.get(url);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return Promise.resolve(hit.info);
  return inspectNow(url, headers, ms, noSniff).then(function (info) {
    if (info) { inspectCache.set(url, { at: Date.now(), info: info }); if (inspectCache.size > 60) inspectCache.clear(); }
    return info;
  });
}

/** The container kind from the first bytes. The edge lies about Content-Type:
 * Swift serves real MPEG-TS as image/jpeg to scare scrapers, so a header test
 * drops a playable source, and its still-frame decoy would pass one. The other
 * half of the joke is the decoy ladder, whose variants answer 200 "Forbidden":
 * a lenient default turned that sentence into a playable-looking source, so
 * anything that is not a media container is now reported as text. */
function bytesKind (res) {
  if (!res) return Promise.resolve('unknown');
  if (typeof res.arrayBuffer !== 'function') {
    var ct = String((res.headers && res.headers.get('content-type')) || '').toLowerCase();
    if (/^image\//.test(ct)) return Promise.resolve('image');
    return Promise.resolve(/^text\/|html|json/.test(ct) ? 'garbage' : 'video');
  }
  return res.arrayBuffer().then(function (buf) {
    var b = new Uint8Array(buf || 0), n = b.length, text = true, i;
    if (!n) return 'unknown';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image';              // GIF
    if (b[0] === 0x47 && (n < 189 || b[188] === 0x47)) return 'video';                // MPEG-TS
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image'; // PNG
    if (b[0] === 0xff && b[1] === 0xd8) return 'image';                               // JPEG
    if (n > 11 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image'; // WEBP
    if (n > 11 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'video';   // fMP4
    if (n > 11 && b[4] === 0x73 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'video';   // fMP4 styp
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video';             // webm
    for (i = 0; i < n && i < 64; i++) {
      if (b[i] !== 9 && b[i] !== 10 && b[i] !== 13 && (b[i] < 32 || b[i] > 126)) { text = false; break; }
    }
    return text ? 'garbage' : 'unknown';
  }, function () { return 'unknown'; });
}

function firstRefOf (text, baseUrl) {
  var lines = String(text || '').split('\n');
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    // A ref is a URI, not a sentence: the decoy ladder answers plain text.
    if (l && l.charAt(0) !== '#' && /^(https?:\/\/|\/)/i.test(l)) return absolute(l, baseUrl);
  }
  return '';
}

/** One playlist's first segment, judged by 512 bytes instead of a header. */
function sniffSegment (url, headers, ms) {
  var h = Object.assign({}, headers || {}, { Range: 'bytes=0-511' });
  return timedFetch(url, { headers: h }, ms || 2000).then(function (res) {
    if (!res || !res.ok) return 'unknown';
    return bytesKind(res);
  }, function () { return 'unknown'; });
}

/** A master's variants can be stills too: follow the top one before trusting it. */
function sniffLadder (variantUrl, headers, ms) {
  var h = Object.assign({}, headers || {}, { Range: 'bytes=0-4095' });
  return timedFetch(variantUrl, { headers: h }, ms || 2000).then(function (res) {
    if (!res || !res.ok) return 'unknown';
    return res.text();
  }, function () { return ''; }).then(function (txt) {
    if (!txt) return 'unknown';
    if (/#EXT-X-KEY:/.test(txt)) return 'video';
    var ref = firstRefOf(txt, variantUrl);
    return ref ? sniffSegment(ref, headers, ms) : 'garbage';
  });
}

function inspectNow (url, headers, ms, noSniff) {
  // a 64 KB prefix is enough to see the variant ladder / repeated card and
  // keeps a 900 KB premium master from eating the whole time budget
  var hdr = Object.assign({ 'User-Agent': UA, Range: 'bytes=0-65535' }, headers || {});
  return timedFetch(url, { headers: hdr }, ms || 2000)
    .then(function (res) {
      // An explicit HTTP refusal (expired token, wrong region) is final;
      // a network error or a dead line is not, and is kept by the caller.
      if (!res.ok) return { failed: true, status: res.status, url: url };
      return res.text();
    })
    .then(function (text) {
      if (text && text.failed) return text;
      text = String(text || '');
      if (!/#EXTM3U/.test(text.slice(0, 4096))) return null;
      var lines = text.split('\n').map(function (l) { return l.trim(); });
      var refs = lines.filter(function (l) { return l && l.charAt(0) !== '#'; });
      var seconds = 0;
      var seg = /#EXTINF:([\d.]+)/g, mm;
      while ((mm = seg.exec(text))) seconds += Number(mm[1]);
      var variants = [];
      var height = 0;
      for (var i = 0; i < lines.length; i++) {
        if (!/^#EXT-X-STREAM-INF:/.test(lines[i])) continue;
        var path = '';
        for (var j = i + 1; j < lines.length; j++) { if (lines[j]) { path = lines[j]; break; } }
        var h = Number((lines[i].match(/RESOLUTION=\d+x(\d{3,4})/) || [])[1] || 0);
        var bw = Number((lines[i].match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
        if (path) { height = Math.max(height, h); variants.push({ url: absolute(path, url), height: h, bandwidth: bw }); }
      }
      // NovaHD premium ships video-only variant playlists and puts every
      // language in a separate #EXT-X-MEDIA:TYPE=AUDIO group on the master.
      // A variant URL played on its own is silent, so the caller has to keep
      // the master whenever this group exists.
      var audioLines = lines.filter(function (l) {
        return /^#EXT-X-MEDIA:/.test(l) && /TYPE=AUDIO/.test(l);
      });
      var info = {
        url: url,
        seconds: Math.round(seconds),
        segments: refs.length,
        distinct: uniq(refs).length,
        // real endpoint answers: big ladders of unique segments totalling the runtime.
        // the card reuses one short segment, and dud tokens answer with 3-13 refs.
        placeholder: variants.length === 0 &&
          (uniq(refs).length < MIN_DISTINCT || seconds < MIN_SECONDS),
        variants: variants,
        height: height,
        audios: langsOf(text, 'AUDIO'),
        subs: langsOf(text, 'SUBTITLES'),
        altAudio: audioLines.length > 0,
        audioCount: audioLines.length
      };
      // An unencrypted playlist whose first segment is a still image is the
      // still-frame decoy, not a video - but the edge lies about Content-Type
      // (Swift serves real MPEG-TS as image/jpeg, and its stills as image/png),
      // so the bytes decide. A keyed playlist is never sniffed: premium is
      // AES-128 and ships its encrypted segments as image/png by design.
      if (noSniff || /#EXT-X-KEY:/.test(text)) return info;
      // A master can be the decoy too: Swift's 2160/1080/720/360 ladder
      // replays PNG stills, which is why that row parsed as HLS and played
      // nothing. Follow the top variant before handing the ladder to a player.
      if (variants.length) {
        var top = variants[0];
        for (var k = 1; k < variants.length; k++) {
          if ((variants[k].height || 0) > (top.height || 0)) top = variants[k];
        }
        return sniffLadder(top.url, hdr, Math.max(Number(ms) || 0, 1600)).then(function (kind) {
          if (kind === 'image') info.image = true;
          // A ladder nobody could confirm is the decoy far more often than
          // not: every real edge entry on this API is a plain media playlist.
          // Fail closed here so 'Swift 1080P' cannot come back as 4 segs.
          else if (kind !== 'video') info.ladderUnverified = true;
          return info;
        });
      }
      if (!refs.length) return info;
      return sniffSegment(absolute(refs[0], url), hdr, ms).then(function (kind) {
        if (kind === 'image') info.image = true;
        else if (kind === 'garbage') info.garbage = true;
        return info;
      });
    }, function (e) {
      console.error('[NovaHD] inspect failed: ' + (e && e.message));
      return null;
    });
}

function watchPage (kind, tmdbId, season, episode) {
  return kind === 'show'
    ? BASE + '/watch/s/' + tmdbId + '/' + (Number(season) || 1) + '/' + (Number(episode) || 1)
    : BASE + '/watch/m/' + tmdbId;
}

function getJson (url, headers, ms) {
  return timedFetch(url, { headers: headers }, ms || 2500).then(function (res) {
    if (!res.ok) throw new Error('NovaHD HTTP ' + res.status);
    return res.json();
  });
}

/** /api/sources, real list (Swift/Heron/Rive) or placeholder (Falcon). */
function sources (kind, tmdbId, season, episode, referer) {
  var q = 'type=' + kind + '&tmdbId=' + encodeURIComponent(tmdbId);
  if (kind === 'show') q += '&season=' + (Number(season) || 1) + '&episode=' + (Number(episode) || 1);
  return getJson(BASE + '/api/sources?' + q, apiHeaders(referer));
}

/**
 * POST /api/play/premium -> {servable, manifestUrl, runtimeSec, tracks, codec}.
 *
 * caps are the codec levels the client claims (see premiumCaps). They are not
 * cosmetic: the server builds the master from them, and a request without them
 * is answered with a single 480p h264 rendition.
 */
function premium (kind, tmdbId, season, episode, referer, caps) {
  var body = { type: kind, tmdbId: Number(tmdbId) };
  if (kind === 'show') {
    body.season = Number(season) || 1;
    body.episode = Number(episode) || 1;
  }
  if (caps) for (var c in caps) if (caps[c] != null) body[c] = caps[c];
  return timedFetch(BASE + '/api/play/premium', {
    method: 'POST',
    headers: apiHeaders(referer, { 'content-type': 'application/json' }),
    body: JSON.stringify(body)
  }, 2500).then(function (r) { return r.json(); }, function (e) { return { servable: false, reason: String(e && e.message) }; });
}

function subList (list) {
  var out = [];
  var seen = {};
  (list || []).forEach(function (s) {
    var url = absolute(s && (s.url || s.file || s.link));
    if (!url || seen[url]) return;
    seen[url] = 1;
    out.push({ url: url, lang: normalizeLang((s && (s.lang || s.language || s.label)) || '') || 'en', display: (s && (s.label || s.language || s.name)) || 'Subtitles' });
  });
  return out;
}

function normalizeLang (v) {
  var s = String(v || '').toLowerCase().trim();
  var t = [
    [/english|^en\b|multi/, 'en'], [/hindi|^hi\b/, 'hi'], [/tamil/, 'ta'], [/telugu/, 'te'],
    [/kannada/, 'kn'], [/malayalam/, 'ml'], [/marathi/, 'mr'], [/punjabi/, 'pa'], [/gujarati/, 'gu'],
    [/swahili/, 'sw'], [/urdu/, 'ur'], [/bengali/, 'bn'],
    [/spanish|espa|esla|^es/, 'es'], [/french|^fr/, 'fr'], [/german|^de/, 'de'], [/italian|^it/, 'it'],
    [/portuguese|^pt/, 'pt'], [/japanese|^ja|^jp/, 'ja'], [/korean|^ko/, 'ko'], [/chinese|^zh|^cn/, 'zh'],
    [/turkish|^tr/, 'tr'], [/arabic|^ar/, 'ar'], [/russian|^ru/, 'ru'], [/indonesian/, 'id'],
    [/thai/, 'th'], [/vietnamese/, 'vi'], [/dutch/, 'nl'], [/polish/, 'pl'], [/ukrain/, 'uk']
  ];
  for (var i = 0; i < t.length; i++) if (t[i][0].test(s)) return t[i][1];
  // A bare code ("hi", "kn", "sw") is a language. A word is not: the old
  // two-letter slice turned the server name "Swift" into Swahili, so the row
  // read [SW] and looked like a language nobody asked for.
  return /^[a-z]{2,3}$/.test(s) ? (s === 'jp' ? 'ja' : s) : '';
}

/**
 * WHAT DECIDES THE RESOLUTION: the web player posts the HEVC/AVC levels its
 * device reports, and the server only builds the HD ladder for a client that
 * claims them. The four h265 values are the best supported level for
 * hvc1 Main/Main10 and hev1 Main/Main10 (186 = HEVC level 6.2), h264 is the
 * best AVC level (52 = 3.4) and hs is hardware decoding. Without the fields
 * every title comes back as a lone 480p avc1 rendition - the "website plays
 * 1080p, SENZO only finds 480p" bug.
 */
function premiumCaps (settings) {
  if (settings.hevc === false) {
    // HEVC refused or unsupported: the highest h264 rendition the server offers
    // is 480p, but at least every player can decode it.
    return { h265: '0.0.0.0', h264: '52' };
  }
  return { h265: '186.186.186.186', h264: '52', hs: 1 };
}

function getStreams (tmdbId, mediaType, season, episode) {
  var kind = String(mediaType).toLowerCase() === 'tv' ? 'show' : 'movie';
  var referer = watchPage(kind, tmdbId, season, episode);
  var settings = globalThis.SCRAPER_SETTINGS || {};
  var skipVerify = settings.verify === false;

  var out = [];
  var used = {};
  var subs = [];
  // Flipped when the list is released: anything that resolves afterwards must
  // not mutate a result the app has already been handed.
  var closed = false;

  function add (entry, url) {
    if (closed || !url || used[url]) return;
    used[url] = 1;
    if (subs.length && !entry.subtitles) entry.subtitles = subs;
    out.push(entry);
  }

  function pushServer (source, url, info) {
    var lang = normalizeLang(source.language) || normalizeLang(source.name);
    var quality = mapQuality(source.quality || (info && info.height) || source.name) || 'auto';
    add({
      name: PROVIDER + ' · ' + (source.provider || 'Nova') + (quality === 'auto' ? '' : ' ' + quality.toUpperCase()) + (lang && lang !== 'en' ? ' [' + lang.toUpperCase() + ']' : ''),
      title: [quality === 'auto' ? 'HLS' : quality.toUpperCase(),
        source.type ? String(source.type).toUpperCase() : 'HLS',
        lang ? (lang === 'en' ? 'English' : lang.toUpperCase()) : 'Original audio',
        info && info.segments ? info.segments + ' segs' : ''].filter(Boolean).join(' · '),
      url: url,
      quality: quality,
      language: lang,
      format: 'hls',
      // Do NOT attach request headers to the media URL. SENZO's desktop
      // streaming proxy turns any non-empty header map into a /proxy/... URL,
      // and its path extractor decodes the embedded https:// origin before the
      // proxy parses it (400 Invalid target URL). The signed Nova URLs are
      // IP-pinned and need no UA/Referer, so play them directly.
      provider: PROVIDER
    }, url);
  }

  /* 1) /api/play/premium: adaptive master + multi-audio/subtitle renditions */
  function premiumJob () {
    return premium(kind, tmdbId, season, episode, referer, premiumCaps(settings)).then(function (prem) {
      prem = prem || {};
      if (!prem.servable || !/^https?:\/\//i.test(prem.manifestUrl || '')) {
        if (prem.reason && prem.reason !== 'not_held') console.error('[NovaHD] premium: ' + prem.reason);
        return null;
      }
      var mins = prem.runtimeSec ? Math.round(prem.runtimeSec / 60) + ' min' : '';
      return inspectHls(prem.manifestUrl, apiHeaders(referer), 900, true).then(function (master) {
        if (master && master.failed) {
          console.error('[NovaHD] premium manifest refused with HTTP ' + master.status + ' - skipped');
          return;
        }
        if (master && master.placeholder) {
          console.error('[NovaHD] premium manifest is the placeholder card - skipped');
          return;
        }
        if (!master) {
          // Verification is best-effort: the API already said this master is
          // servable, and a slow mobile network must not hide the only source
          // the browser would have played.
          add({
            name: PROVIDER + ' · Premium',
            title: ['HLS', mins, prem.codec ? String(prem.codec).toUpperCase() : '']
              .filter(Boolean).join(' · '),
            url: prem.manifestUrl,
            quality: 'auto',
            format: 'hls',
            provider: PROVIDER
          }, prem.manifestUrl);
          return;
        }
        // THE "NO SOUND" BUG: a premium variant playlist carries video
        // segments only, while the audio sits in the master's #EXT-X-MEDIA
        // group. Returning v.url handed the player a silent track, so whenever
        // a separate audio group exists the master is the only correct answer.
        if (master.altAudio) {
          var mq = qualityFromHeight(master.height) || 'auto';
          add({
            name: PROVIDER + ' · Premium' + (mq === 'auto' ? '' : ' ' + mq.toUpperCase()),
            title: [mq === 'auto' ? 'HLS' : mq.toUpperCase(), mins,
              prem.codec ? String(prem.codec).toUpperCase() : '',
              master.audioCount > 1 ? master.audioCount + ' audio' : '',
              master.subs.length ? master.subs.length + ' subs' : ''].filter(Boolean).join(' · '),
            url: prem.manifestUrl,
            quality: mq,
            format: 'hls',
            provider: PROVIDER
          }, prem.manifestUrl);
          return;
        }
        var list = master.variants.length ? master.variants.slice() : [{ url: master.url, height: master.height, bandwidth: 0 }];
        list.sort(function (a, b) { return (b.height - a.height) || (b.bandwidth - a.bandwidth); });
        list.slice(0, Number(settings.maxQualities || 3)).forEach(function (v) {
          var quality = qualityFromHeight(v.height) || 'auto';
          add({
            name: PROVIDER + ' · Premium' + (quality === 'auto' ? '' : ' ' + quality.toUpperCase()),
            title: [quality === 'auto' ? 'HLS' : quality.toUpperCase(), mins,
              prem.codec ? String(prem.codec).toUpperCase() : '',
              master.audios.length > 1 ? master.audios.length + ' audio' : '',
              master.subs.length ? master.subs.length + ' subs' : ''].filter(Boolean).join(' · '),
            url: v.url,
            quality: quality,
            format: 'hls',
            provider: PROVIDER
          }, v.url);
        });
      });
    }, function (e) { console.error('[NovaHD] premium: ' + (e && e.message)); });
  }

  /* 2) /api/sources: per-language server list, verified in parallel */
  function sourcesJob () {
    return sources(kind, tmdbId, season, episode, referer).then(function (payload) {
      payload = payload || {};
      subs = subList(payload.subtitles || []);
      var list = [], seenUrl = {};
      (payload.sources || []).forEach(function (source) {
        var url = absolute(source && source.url);
        // Falcon is the decoy family; never ask it for anything
        if (!url || seenUrl[url] || (source && source.provider === 'Falcon')) return;
        seenUrl[url] = 1;
        list.push({ source: source, url: url });
      });
      list = list.slice(0, Number(settings.maxServers || 8));
      return Promise.all(list.map(function (item) {
        if (skipVerify) { pushServer(item.source, item.url, null); return null; }
        return inspectHls(item.url, { 'User-Agent': UA, Referer: BASE + '/' }, 1300).then(function (info) {
          // The API already declared this URL as HLS. Verification may drop an
          // explicit HTTP refusal or the decoy card, but a timeout on a slow
          // phone connection must not hide a real source.
          if (info && info.failed) {
            console.error('[NovaHD] ' + item.source.provider + ': HTTP ' + info.status + ' - skipped');
            return;
          }
          if (!info) {
            // Swift often answers 403 from its edge token. Keeping an
            // unverified Swift row is what produced "SW does not play"; drop
            // it, but still keep slow/unknown providers for a second chance.
            if (/swift/i.test(String(item.source.provider || ''))) {
              console.error('[NovaHD] Swift: unverified - skipped');
              return;
            }
            console.error('[NovaHD] ' + item.source.provider + ': unverified, kept');
            pushServer(item.source, item.url, null);
            return;
          }
          if (info.image) {
            console.error('[NovaHD] ' + item.source.provider + ' is an image-only decoy - skipped');
            return;
          }
          if (info.garbage) {
            console.error('[NovaHD] ' + item.source.provider + ': segment is not video - skipped');
            return;
          }
          if (info.placeholder || info.distinct < MIN_DISTINCT) {
            console.error('[NovaHD] ' + item.source.provider + ' is the placeholder card - skipped');
            return;
          }
          if (info.ladderUnverified) {
            console.error('[NovaHD] ' + item.source.provider + ': ladder unverified - skipped');
            return;
          }
          pushServer(item.source, item.url, info);
        });
      }));
    }, function (e) { console.error('[NovaHD] /api/sources: ' + (e && e.message)); });
  }

  // WHY THIS IS TIME-BOXED: the /api/sources fan-out is the slow half - eight
  // workers.dev playlists cost ~1.5s on their own, before the per-server
  // segment sniff. Premium is the HD path and lands in well under a second, so
  // once it has produced a stream the list is released instead of being held
  // hostage by servers that mostly 403 or answer with image decoys. A title
  // where premium is not held keeps waiting for the fallback list.
  // Never hand a watch page to the player: SENZO would either open the external
  // browser (ads, redirects) or try to decode HTML as video, and this list only
  // ever receives verified HLS URLs.
  var PREMIUM_GRACE = 250;
  var HARD_BUDGET = 2400;
  var premJob = premiumJob();
  var jobs = [premJob, sourcesJob()];
  return new Promise(function (resolve) {
    function finish () {
      if (closed) return;
      closed = true;
      resolve(out.slice());
    }
    Promise.allSettled(jobs).then(finish, finish);
    // Release as soon as premium lands (plus a short grace so a sources batch
    // that is already in flight can finish) instead of waiting for a fixed
    // timer: that path is the whole point of the source and it answers in
    // under a second, while the edge servers need 2s+ to say anything.
    premJob.then(function () {
      setTimeout(function () { if (out.length) finish(); }, PREMIUM_GRACE);
    }, function () {});
    setTimeout(finish, HARD_BUDGET);
  });
}

/* ---- catalog helpers (Discover tabs) ---- */

function catalog (kind, pathQuery) {
  return getJson(BASE + pathQuery, apiHeaders(BASE + '/')).then(function (payload) {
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
  inspectHls: inspectHls,
  sources: sources,
  premium: premium,
  catalog: catalog,
  base: BASE,
  onSettings: function () {
    return [
      { type: 'header', label: 'NovaHD' },
      {
        type: 'input', key: 'maxServers', label: 'Max servers',
        description: 'How many entries of the /api/sources server list to keep (default 8).'
      },
      {
        type: 'switch', key: 'verify', label: 'Re-verify each playlist',
        description: 'Fetch every playlist once to be sure it is not the "video unavailable" placeholder card. Turn off for faster results.',
        defaultValue: true
      },
      {
        type: 'switch', key: 'hevc', label: 'Premium HD (HEVC)',
        description: 'Ask for the full 480/720/1080/1440 ladder the website plays. NovaHD only serves HD as HEVC, so turn this off only if the player shows a black screen instead of video - it then falls back to a 480p H.264 render.',
        defaultValue: true
      }
    ];
  }
};
