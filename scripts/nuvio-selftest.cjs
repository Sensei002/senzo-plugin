/**
 * Harness for the All-in-One-Nuvio style local scrapers.
 *
 * Nuvio / Senzo run these files inside their own JS engine; this script runs the
 * same files in plain Node so a provider change can be checked before pushing.
 *
 *   node scripts/nuvio-selftest.js                 # all enabled scrapers, movie + episode
 *   node scripts/nuvio-selftest.js novahd          # one scraper
 *   HOLLY_COOKIES="cf_clearance=..." node scripts/nuvio-selftest.js hollymoviehd
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

const SAMPLES = [
  { label: 'Fight Club (1999)', tmdbId: 550, mediaType: 'movie' },
  { label: 'Breaking Bad S01E03', tmdbId: 1396, mediaType: 'tv', season: 1, episode: 3 },
  { label: 'Interstellar (2014)', tmdbId: 157336, mediaType: 'movie' }
];

const QUALITY_RANK = { '4k': 5, '2160p': 5, '1440p': 4, '1080p': 3, '720p': 2, '480p': 1, '': 0, auto: 0 };

/**
 * "direct" = a media URL: either an extension or a tokenised HLS endpoint
 * (Nova serves `.../p/<blob>` and `workers.dev/?e=<blob>` with no extension).
 * "page" = an HTML watch/player page the app would have to open in a browser.
 */
function isDirect(url) {
  const u = String(url || '');
  if (/\.(m3u8|mp4|mkv|webm|ts|mpd)(\?|$)/i.test(u)) return true;
  if (/(\/p\/|\/m\/|\/i\/)[0-9a-f]{12,}/i.test(u)) return true;
  if (/[?&]e=[A-Za-z0-9_-]{16,}/.test(u) && !/\/(watch|play|embed)\//i.test(u)) return true;
  return false;
}

function settingsFor(id) {
  const s = {};
  if (id === 'hollymoviehd') {
    if (process.env.HOLLY_COOKIES) s.cookies = process.env.HOLLY_COOKIES;
    if (process.env.HOLLY_UA) s.userAgent = process.env.HOLLY_UA;
  }
  if (process.env.TMDB_API_KEY) s.tmdbApiKey = process.env.TMDB_API_KEY;
  return s;
}

async function runScraper(scraper, samples) {
  const file = path.join(ROOT, scraper.filename);
  if (!fs.existsSync(file)) throw new Error('missing ' + scraper.filename);

  const results = [];
  for (const sample of samples) {
    // fresh module + fresh settings object per call, like the app does per lookup
    delete require.cache[require.resolve(file)];
    globalThis.SCRAPER_SETTINGS = settingsFor(scraper.id);
    const mod = require(file);
    if (typeof mod.getStreams !== 'function') throw new Error(scraper.id + ': no getStreams export');
    if (scraper.supportedTypes.indexOf(sample.mediaType) < 0) continue;

    const started = Date.now();
    let streams = [];
    let failure = null;
    try {
      streams = (await mod.getStreams(sample.tmdbId, sample.mediaType, sample.season, sample.episode)) || [];
    } catch (err) {
      failure = err;
    }
    const ms = Date.now() - started;

    const direct = streams.filter((s) => s && isDirect(s.url));
    const pages = streams.filter((s) => s && !isDirect(s.url));
    direct.sort((a, b) => (QUALITY_RANK[b.quality] || 0) - (QUALITY_RANK[a.quality] || 0));

    console.log(
      `\n${scraper.id} · ${sample.label} → ${streams.length} streams ` +
      `(direct=${direct.length}, pages=${pages.length}) in ${ms}ms` +
      (failure ? ' ERROR ' + failure.message : '')
    );
    direct.slice(0, 4).forEach((s) => console.log(`   [${s.quality || 'auto'}] ${s.name} :: ${String(s.url).slice(0, 92)}`));
    pages.slice(0, 2).forEach((s) => console.log(`   [page] ${s.name} :: ${String(s.url).slice(0, 92)}`));
    results.push({ id: scraper.id, sample: sample.label, direct: direct.length, pages: pages.length, ms });
  }
  return results;
}

(async () => {
  const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  const wanted = only.length ? manifest.scrapers.filter((s) => only.includes(s.id)) : manifest.scrapers.filter((s) => s.enabled);
  if (!wanted.length) {
    console.error('no scrapers selected; ids: ' + manifest.scrapers.map((s) => s.id + (s.enabled ? '' : ' (disabled)')).join(', '));
    process.exit(1);
  }
  console.log('running local scrapers: ' + wanted.map((s) => s.id).join(', '));

  const rows = [];
  for (const scraper of wanted) {
    try {
      rows.push(...await runScraper(scraper, SAMPLES));
    } catch (err) {
      console.error(`\n${scraper.id} FAILED to load: ${err.message}`);
      rows.push({ id: scraper.id, sample: '-', direct: 0, pages: 0, ms: 0 });
    }
  }

  console.log('\n---- summary ----');
  // The app's Test button abandons a scraper after a few seconds, so a slow
  // scrape is a functional failure even when it does return streams.
  const MAX_MS = Number(process.env.SELFTEST_MAX_MS || 3500);
  for (const r of rows) {
    const slow = r.ms > MAX_MS ? '  SLOW (>' + MAX_MS + 'ms)' : '';
    console.log(`${r.id.padEnd(14)} ${String(r.sample).padEnd(24)} direct=${r.direct} pages=${r.pages} ${r.ms}ms${slow}`);
  }

  const novahd = rows.filter((r) => r.id === 'novahd');
  const problems = [];
  if (novahd.length > 0 && novahd.every((r) => r.direct === 0)) {
    problems.push('NovaHD returned no direct stream (site changed or blocked)');
  }
  for (const r of rows) {
    if (r.ms > MAX_MS) problems.push(`${r.id}/${r.sample} took ${r.ms}ms - the app reports "Timed out"`);
  }
  console.log(problems.length ? '\nverdict: ' + problems.join('; ') : '\nverdict: ok');
  process.exit(problems.length ? 1 : 0);
})();
