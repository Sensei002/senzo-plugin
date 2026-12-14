#!/usr/bin/env node
/**
 * Optional real-network health check for local scraper providers.
 * Kept separate from required CI: third-party outages must not block code changes.
 * Never prints URLs, cookies, tokens or response bodies.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const IDS = ['novahd', '4khdhub', 'ctgmovies', 'desiflix', 'cno', 'vixsrc', 'hollymoviehd'];
const SAMPLES = [
  { label: 'Fight Club (movie)', tmdbId: 550, mediaType: 'movie' },
  { label: 'Interstellar (movie)', tmdbId: 157336, mediaType: 'movie' },
  { label: 'Breaking Bad S01E03', tmdbId: 1396, mediaType: 'tv', season: 1, episode: 3 }
];

function bool (value, fallback) {
  if (value == null || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

globalThis.SCRAPER_SETTINGS = {
  tmdbApiKey: process.env.TMDB_API_KEY || process.env.TMDB_KEY || '',
  userAgent: process.env.HOLLY_UA || process.env.UA || '',
  verify: bool(process.env.SCRAPER_VERIFY, true),
  keepUnverified: bool(process.env.DESIFLIX_KEEP_UNVERIFIED, false),
  maxServers: 3,
  maxQualities: 3,
  budget: Number(process.env.SCRAPER_BUDGET_MS) || 18000,
  cookies: process.env.HOLLY_COOKIES || '',
  streamCookies: process.env.HOLLY_STREAM_COOKIES || ''
};
globalThis.SCRAPER_USER_AGENT = globalThis.SCRAPER_SETTINGS.userAgent;
globalThis.SCRAPER_COOKIES = {
  'hollymoviehd.cc': globalThis.SCRAPER_SETTINGS.cookies,
  'goodstream.cc': globalThis.SCRAPER_SETTINGS.streamCookies
};

const modules = Object.fromEntries(IDS.map(id => [
  id,
  require(path.join(ROOT, 'providers', id + '.js'))
]));

async function checkSample (id, scraper, sample) {
  const started = Date.now();
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  // Provider diagnostics can contain request URLs. Suppress them; the summary
  // below reports only static provider/sample names, counts and elapsed time.
  console.log = console.info = console.warn = console.error = () => {};
  try {
    const rows = await scraper.getStreams(
      sample.tmdbId, sample.mediaType, sample.season, sample.episode
    );
    const direct = (Array.isArray(rows) ? rows : []).filter(row =>
      row && typeof row.url === 'string' && /^https?:\/\//i.test(row.url)
    );
    return {
      provider: id,
      sample: sample.label,
      streams: direct.length,
      durationMs: Date.now() - started,
      ok: direct.length > 0
    };
  } catch {
    return {
      provider: id,
      sample: sample.label,
      streams: 0,
      durationMs: Date.now() - started,
      ok: false
    };
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
  }
}

function writeSummary (rows) {
  const summary = [
    '# Live provider health',
    '',
    '| Provider | Sample | Direct streams | Duration | Result |',
    '|---|---|---:|---:|---|',
    ...rows.map(row =>
      `| ${row.provider} | ${row.sample} | ${row.streams} | ${row.durationMs} ms | ${row.skipped ? 'skipped' : row.ok ? 'healthy' : 'no stream'} |`
    )
  ].join('\n') + '\n';
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  process.stdout.write(summary);
}

(async () => {
  const rows = [];
  for (const id of IDS) {
    if (id === 'hollymoviehd' &&
        (!globalThis.SCRAPER_SETTINGS.cookies || !globalThis.SCRAPER_SETTINGS.streamCookies || !globalThis.SCRAPER_SETTINGS.userAgent)) {
      rows.push({
        provider: id, sample: 'credentials', streams: 0, durationMs: 0, ok: true, skipped: true
      });
      continue;
    }

    const samples = id === '4khdhub'
      ? SAMPLES.filter(sample => sample.mediaType === 'movie')
      : SAMPLES;

    for (const sample of samples) rows.push(await checkSample(id, modules[id], sample));
  }

  const checked = rows.filter(row => !row.skipped);
  writeSummary(rows);
  const failed = IDS.filter(id => {
    const providerRows = checked.filter(row => row.provider === id);
    return providerRows.length && !providerRows.some(row => row.ok);
  });
  if (failed.length) {
    process.stderr.write('Providers returned no direct streams for any sample: ' + failed.join(', ') + '\n');
    process.exitCode = 1;
  }
})().catch(error => {
  process.stderr.write('Provider health check failed: ' + String(error?.message || error) + '\n');
  process.exitCode = 1;
});
