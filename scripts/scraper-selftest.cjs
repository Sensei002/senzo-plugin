/**
 * Harness for the local scrapers in providers/.
 *
 * The app runs these files inside its own JS engine; this script runs the same
 * files in plain Node so a provider change can be checked before pushing.
 *
 *   node scripts/scraper-selftest.cjs                 # all enabled scrapers, movie + episode
 *   node scripts/scraper-selftest.cjs novahd          # one scraper
 *   node scripts/scraper-selftest.cjs --load          # parse + export check, no network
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
  if (/(\/p\/|\/m\/|\/i\/)[A-Za-z0-9][A-Za-z0-9._-]{11,}/.test(u)) return true;
  if (/[?&]e=[A-Za-z0-9_-]{16,}/.test(u) && !/\/(watch|play|embed)\//i.test(u)) return true;
  return false;
}

function settingsFor() {
  const s = {};
  if (process.env.TMDB_API_KEY) s.tmdbApiKey = process.env.TMDB_API_KEY;
  return s;
}

/**
 * Load a scraper the way the app does. Some bundles end with
 * `module.exports = { getStreams }`, others only assign `global.getStreams`,
 * so the file is evaluated in a scope that provides both and the export is
 * read from whichever one the file used.
 *
 * A few bundles import packages the app bundles but plain Node does not have
 * (cheerio-without-node-native, crypto-js). Those are reported by name instead
 * of surfacing a generic "module not found" from deep inside a bundle.
 */
const HOST_MODULES = ['cheerio-without-node-native', 'crypto-js'];

function loadScraper(file) {
  const src = fs.readFileSync(file, 'utf8');
  const mod = { exports: {} };
  const shim = (name) => {
    try {
      return require(name);
    } catch (err) {
      if (HOST_MODULES.includes(name) || err.code === 'MODULE_NOT_FOUND') {
        const e = new Error('needs host module "' + name + '"');
        e.hostModule = name;
        throw e;
      }
      throw err;
    }
  };

  delete globalThis.getStreams;
  delete globalThis.onSettings;

  let threw = null;
  try {
    const run = new Function('module', 'exports', 'require', 'globalThis', 'global', 'Buffer', 'process',
      '"use strict";' + src + '\n;return module.exports;');
    run(mod, mod.exports, shim, globalThis, globalThis, Buffer, process);
  } catch (err) {
    threw = err;
  }

  const getStreams = (mod.exports && mod.exports.getStreams) || globalThis.getStreams;
  const onSettings = (mod.exports && mod.exports.onSettings) || globalThis.onSettings;
  delete globalThis.getStreams;
  delete globalThis.onSettings;

  if (typeof getStreams !== 'function') {
    if (threw) throw threw;
    throw new Error('no getStreams export');
  }
  return { getStreams, onSettings };
}

async function runScraper(scraper, samples) {
  const file = path.join(ROOT, scraper.filename);
  if (!fs.existsSync(file)) throw new Error('missing ' + scraper.filename);

  const results = [];
  for (const sample of samples) {
    // fresh module + fresh settings object per call, like the app does per lookup
    globalThis.SCRAPER_SETTINGS = settingsFor(scraper.id);
    const mod = loadScraper(file);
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
  if (process.argv.includes('--load')) {
    // Parse-and-export check only: no network, no lookups.
    const ok = [], needPkg = [], broken = [];
    for (const s of wanted) {
      try {
        const mod = loadScraper(path.join(ROOT, s.filename));
        ok.push(s.id);
      } catch (err) {
        if (err.hostModule) needPkg.push(`${s.id} (${err.hostModule})`);
        else broken.push(`${s.id}: ${err.message}`);
      }
    }
    console.log(`loaded ${ok.length}/${wanted.length} scrapers`);
    if (needPkg.length) console.log('needs a package the app bundles: ' + needPkg.join(', '));
    if (broken.length) console.log('BROKEN: ' + broken.join('; '));
    process.exit(broken.length ? 1 : 0);
  }

  console.log('running local scrapers: ' + wanted.map((s) => s.id).join(', '));

  const rows = [];
  for (const scraper of wanted) {
    try {
      rows.push(...await runScraper(scraper, SAMPLES));
    } catch (err) {
      console.error(`\n${scraper.id} FAILED to load: ${err.message}`);
      rows.push({ id: scraper.id, sample: '-', direct: 0, pages: 0, ms: 0, loadError: err.message, hostModule: err.hostModule });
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

  const ids = new Set(rows.map((r) => r.id));
  const alive = new Set(rows.filter((r) => r.direct > 0).map((r) => r.id));
  const needHost = rows.filter((r) => r.hostModule);
  const loadFail = rows.filter((r) => r.loadError && !r.hostModule);
  const empty = rows.filter((r) => !r.direct && !r.loadError);

  console.log(`\nreturned a direct stream here: ${alive.size}/${ids.size} scrapers`);
  if (needHost.length) {
    console.log('needs a package the app bundles but Node lacks: ' +
      needHost.map((r) => `${r.id} (${r.hostModule})`).join(', '));
  }
  if (loadFail.length) console.log('failed to load: ' + loadFail.map((r) => `${r.id}: ${r.loadError}`).join('; '));
  if (empty.length) console.log('loaded but returned nothing: ' + [...new Set(empty.map((r) => r.id))].join(', '));

  // Only NovaHD is a hard gate: the other sites are third-party upkeep, so a
  // dead one is reported, not treated as a broken repo.
  const novahd = rows.filter((r) => r.id === 'novahd');
  const problems = [];
  if (novahd.length > 0 && novahd.every((r) => r.direct === 0)) {
    problems.push('NovaHD returned no direct stream (site changed or blocked)');
  }
  for (const r of novahd) {
    if (r.ms > MAX_MS) problems.push(`NovaHD/${r.sample} took ${r.ms}ms - the app reports "Timed out"`);
  }
  console.log(problems.length ? '\nverdict: ' + problems.join('; ') : '\nverdict: ok');
  process.exit(problems.length ? 1 : 0);
})();
