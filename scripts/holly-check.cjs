#!/usr/bin/env node
/**
 * HollyMovieHD chain checker.
 *
 * Runs the real provider against the live site and says which hop failed, so a
 * "no sources" report can be narrowed down without guesswork. It never prints
 * the cookies themselves, only their length.
 *
 *   $env:HOLLY_COOKIES='cf_clearance=...; __cf_bm=...'        # hollymoviehd.cc
 *   $env:HOLLY_STREAM_COOKIES='cf_clearance=...; __cf_bm=...' # goodstream.cc
 *   $env:HOLLY_UA='Mozilla/5.0 (...) Chrome/131.0.0.0 Safari/537.36'
 *   node scripts/holly-check.cjs 693134 movie
 *   node scripts/holly-check.cjs 1396 tv 1 3
 */
'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const [tmdbId, mediaType = 'movie', season = '1', episode = '1'] = process.argv.slice(2);

const cookies = process.env.HOLLY_COOKIES || '';
const streamCookies = process.env.HOLLY_STREAM_COOKIES || '';
const userAgent = process.env.HOLLY_UA || '';

if (!tmdbId) {
  console.error('usage: node scripts/holly-check.cjs <tmdbId> [movie|tv] [season] [episode]');
  process.exit(1);
}

globalThis.SCRAPER_SETTINGS = {
  cookies,
  streamCookies,
  userAgent,
  maxQualities: 3,
  budget: 25000
};

const show = (v) => (v ? v.length + ' chars' : 'MISSING');
console.log('hollymoviehd.cc cookie : ' + show(cookies));
console.log('goodstream.cc cookie   : ' + show(streamCookies));
console.log('user-agent             : ' + (userAgent ? userAgent.slice(0, 40) + '...' : 'default (may not match the cookie)'));
console.log('');

const mod = require(path.join(ROOT, 'providers', 'hollymoviehd.js'));
const started = Date.now();

mod.getStreams(tmdbId, mediaType, season, episode).then(async (rows) => {
  const ms = Date.now() - started;
  if (!rows.length) {
    console.log('');
    console.log('NO ROWS after ' + ms + ' ms. Read the [HollyMovieHD] line above:');
    console.log('  "Cloudflare refused the post page"  -> cookie expired, or UA does not match it');
    console.log('  "no post for this title"            -> the site does not carry that title');
    console.log('  "the player listed no streamsvr..." -> page layout changed, the regexes need a look');
    process.exitCode = 1;
    return;
  }

  console.log('ROWS (' + ms + ' ms)');
  rows.forEach((r, i) => {
    console.log('  ' + (i + 1) + '. ' + r.name + '  ->  ' + r.url);
    console.log('     title: ' + r.title);
    console.log('     headers: ' + Object.keys(r.headers || {}).join(', '));
  });

  // Playback proof: the playlist must answer #EXTM3U and the first segment must
  // send bytes. This is the hop a player fails on when headers are dropped.
  const top = rows[0];
  const headers = Object.assign({}, top.headers);
  console.log('');
  console.log('PLAYBACK CHECK');
  try {
    const pl = await fetch(top.url, { headers });
    const text = await pl.text();
    const segs = (text.match(/#EXTINF/g) || []).length;
    console.log('  playlist ' + pl.status + '  #EXTINF x' + segs);
    const first = text.split('\n').map((l) => l.trim()).find((l) => l && l[0] !== '#');
    if (!first) {
      console.log('  no segment URI in the playlist');
      process.exitCode = 1;
      return;
    }
    const seg = await fetch(first, { headers: Object.assign({}, top.headers, { Range: 'bytes=0-2047' }) });
    const buf = Buffer.from(await seg.arrayBuffer());
    const head = buf.subarray(0, 4).toString('hex');
    const kind = head.startsWith('4740') || head.startsWith('47')
      ? 'MPEG-TS'
      : buf.subarray(4, 8).toString('latin1') === 'ftyp' ? 'fMP4' : 'not media';
    console.log('  segment  ' + seg.status + '  ' + buf.length + ' bytes  ' + kind + ' (' + head + ')');
    if (seg.status !== 200 && seg.status !== 206) {
      console.log('  -> segments are refused: the player is not sending these headers');
      process.exitCode = 1;
    }
  } catch (err) {
    console.log('  ERR ' + err.message);
    process.exitCode = 1;
  }
}, (err) => {
  console.error('scraper threw: ' + (err && err.message));
  process.exitCode = 1;
});
