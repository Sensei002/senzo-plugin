# senzo-plugin

Three streaming sites as scrapers for **Nuvio / Senzo / Stremio**, in the same shape as
[All-in-One-Nuvio](https://github.com/NuvioPlugin/All-in-One-Nuvio): a root `manifest.json`
that lists scrapers, plus one self-contained `providers/<id>.js` file per website.

| id | site | movie | tv | direct media |
|---|---|---|---|---|
| `novahd` | https://novahd.cc | ✅ | ✅ | ✅ real HLS (`/api/play/premium` + `/api/sources`: Swift/Heron/Rive, multi-audio + subs) |
| `flexplay` | https://www.1flex.org | ✅ | ✅ | ⚠ mostly player pages (their players build the URL client-side) |
| `hollymoviehd` | https://hollymoviehd.cc | ✅ | – | ⚠ needs Cloudflare cookies in scraper settings |

Two ways to use this repo:

* **Nuvio / Senzo local scrapers** (no server, works straight from GitHub) → [Install](#install-as-nuvio--senzo-local-scrapers)
* **Stremio-compatible addon server** (`/manifest.json` over HTTP, adds catalogs + a signed
  HLS proxy for streams that need special headers) → [Addon server](#run-the-addon-server-stremio)

## Install as Nuvio / Senzo local scrapers

1. Nuvio → **Settings → Local Scrapers → Add**
2. Paste the raw manifest URL:
   ```
   https://raw.githubusercontent.com/Sensei002/senzo-plugin/refs/heads/main/manifest.json
   ```
3. Hit **Refresh** on the Plugins page (the app caches the repository manifest), then press
   **Test** on each source.
4. All three sources ship **enabled**. `HollyMovieHD` still returns nothing until you paste a
   Cloudflare session into its settings (tap the source → *Configure*): the site answers
   plain requests with a "Just a moment" interstitial, and an empty result beats a broken
   stream.

Nothing to host: each `providers/*.js` is plain CommonJS using only the global `fetch`, and
Nuvio runs it in-app. Add/remove sites by editing `manifest.json` + dropping a file in
`providers/` (icons live in `assets/`; regenerate with `node scripts/make-logos.cjs`).

### Scraper settings (`globalThis.SCRAPER_SETTINGS`)

Every scraper reads its options from `SCRAPER_SETTINGS` (the app fills them from the fields
returned by `onSettings()`), so behaviour is tunable without editing code:

| scraper | keys |
|---|---|
| `novahd` | `maxServers`, `maxQualities`, `verify`, `returnWatchPage` |
| `flexplay` | `timeoutMs` (default 2500), `serverFilter` (`MAIN_1,VIDUKI,…` order/pin), `maxServers`, `resolveTimeout`, `keepPlayerPages` |
| `hollymoviehd` | `cookies`, `userAgent` (Cloudflare session), `tmdbApiKey`, `websiteFallback` |

### Why there is a time budget

The Plugins page calls `getStreams()` and prints **Timed out** when a scraper is still
waiting a few seconds later. Both scrapers therefore fan every request out in parallel
(NovaHD: `premium` + `sources` + playlist verification at the same time; 1Flex: all embed
pages at once). 1Flex answers with whatever verified before `timeoutMs`, exiting early
once a few good streams are in. NovaHD returns once both jobs settle; every request has
its own abort deadline, so a slow CDN costs only that request. Verification is bounded,
never skipped: everything returned has still passed the decoy check. Measured with
`npm run test:nuvio`: NovaHD 0.5-2s, 1Flex 1.2-1.9s.

## Run the addon server (Stremio)

Same three providers, exposed as a real HTTP addon (Stremio/Nuvio/Senzo URL install), with
extra machinery a local scraper can't have: catalogs, quality ranking/dedupe, timeouts, cache
and a signed HLS proxy that attaches the `Referer`/`Origin` some hosts demand.

```bash
cd senzo-plugin
npm install
cp .env.example .env      # optional
npm start                 # → http://127.0.0.1:7000/configure
```

Then install `http://<host>:7000/manifest.json` (or use `/configure` to tick providers and get
a per-config install link).

```bash
curl http://127.0.0.1:7000/stream/movie/tt0137523.json      # Fight Club
curl http://127.0.0.1:7000/stream/series/tt0903747:1:3.json # Breaking Bad 1x3
curl http://127.0.0.1:7000/catalog/movie/senzo_trending.json
npm run selftest        # hits every endpoint and plays one segment through /proxy
```

### Query-string configuration (the app stores it inside the install URL)

| key | default | meaning |
|---|---|---|
| `providers` | `novahd,hollymoviehd,flexplay` | comma list, order = priority |
| `quality` | `all` | `4k` / `1080p` / `720p` … filter |
| `maxstreams` | `12` | hard cap per response |
| `proxy` | `auto` | `auto` = only streams needing headers, `on` = all, `off` = never |
| `t` | `9000` | per-provider timeout (ms) |
| `external` | `true` | include `externalUrl` (open-in-browser) entries |
| `nocache` | `false` | bypass the in-memory cache |
| `debug` | `false` | extra debug stream + `LOG_LEVEL=debug` |
| `idmode` | `tmdb` | catalog ids as `tmdb:<id>` (fast) or `imdb` via filmot |

Provider-specific env vars are documented in [.env.example](.env.example).

## Adding a website

### as a local scraper (Nuvio / Senzo)

Create `providers/mysite.js` — CommonJS, global `fetch` only, no npm deps, no build step:

```js
'use strict';
var PROVIDER = 'MySite';

function getStreams (tmdbId, mediaType, season, episode) {
  var settings = globalThis.SCRAPER_SETTINGS || {};
  return fetch('https://mysite.example/api/sources?tmdb=' + tmdbId, {
    headers: { Accept: 'application/json', 'User-Agent': settings.userAgent || 'Mozilla/5.0' }
  })
    .then(function (res) { return res.ok ? res.json() : []; })
    .then(function (data) {
      return (data.sources || []).map(function (s) {
        return {
          name: PROVIDER + ' · ' + s.server,
          title: (s.quality || 'auto') + ' · ' + s.type,
          url: s.url,                       // .m3u8 / .mp4 you verified yourself
          quality: s.quality || 'auto',
          headers: { Referer: 'https://mysite.example/' },
          provider: PROVIDER
        };
      });
    })
    .catch(function (e) { console.error('[' + PROVIDER + '] ' + e.message); return []; });
}

module.exports = {
  getStreams: getStreams,
  onSettings: function () {                 // optional - app renders a settings sheet
    return [{ type: 'input', key: 'cookies', label: 'Cookie header' }];
  }
};
```

Then register it in `manifest.json`:

```json
{
  "id": "mysite", "name": "MySite", "description": "…", "version": "1.0.0",
  "author": "you", "supportedTypes": ["movie", "tv"],
  "filename": "providers/mysite.js", "enabled": true, "hasSettings": true,
  "resources": ["stream"], "formats": ["m3u8", "mp4"],
  "logo": "https://www.google.com/s2/favicons?domain=mysite.example&sz=128",
  "contentLanguage": ["en"]
}
```

Check it locally before pushing (Node 18+, same contract the app uses):

```bash
node scripts/nuvio-selftest.cjs            # all enabled scrapers
node scripts/nuvio-selftest.cjs mysite     # just one
npm run test:nuvio
```

### as an addon-server provider

Add `src/providers/mysite.js` exporting `{ id, info(), getStreams(type, ids, opts, cfg), ping() }`
and list the id in `src/registry.js` + `PROVIDERS` in `.env`. Manifest, timeouts, dedupe,
ranking, proxy and config page come for free. If the site only hands out *embeds*, add a rule
to `src/lib/rules.js` (`build(pageUrl, html)` returning candidate media URLs + the `Referer`
the host demands) instead of writing a provider: `src/lib/embeds.js` walks the hops, verifies
each candidate with a ranged GET and only then publishes it.

## Layout

```
manifest.json                 Nuvio/Senzo local-scraper registry (paste its raw URL in the app)
providers/novahd.js           ← local scrapers: CommonJS, fetch-only, no deps
providers/flexplay.js
providers/hollymoviehd.js
providers/package.json        "type":"commonjs" so Node can require them (root pkg is ESM)
scripts/nuvio-selftest.cjs    runs providers/*.js the way the app does
scripts/selftest.js           runs the HTTP addon end-to-end
src/                          the Stremio-protocol addon server
  index.js server.js config.js registry.js log.js version.js
  providers/ novahd.js hollymoviehd.js flexplay.js   (server-side variants, with catalogs)
  lib/ http ids cache playlist embeds rules streams sign cfsolver
  routes/ proxy.js configure.js
```

`novahd` is the same API-driven scraper on both sides; `src/providers/*` add catalogs, the
proxy and Stremio stream objects, `providers/*` return the plain shape Nuvio expects.

## Known traps (already handled)

* **"10 minutes of 'video unavailable'"** — NovaHD fingerprints the caller. A request that
  does not look like its own WebView XHR gets the decoy server `Falcon`, whose playlist is
  **100 copies of one 6s segment** — exactly 600s of an error card, which is what played for
  you. Both the local scraper and the addon server now send the markers Nova expects
  (`x-nova-visitor: <uuid>`, `Sec-Fetch-Site/Mode/Dest`, same-origin `Origin`/`Referer`),
  which yields the real list (`Swift` / `Heron` / `Rive`: 400-900 **distinct** segments,
  multiple bitrates, multi-language audio, subtitle renditions). On top of that every
  playlist is verified with `inspectHls()` (unique segment count + summed duration) before it
  is returned, so a decoy can never reach playback again.
* Nova's real tokens are visitor/IP-pinned, so those streams are published with
  `User-Agent` + `Referer`. On the addon server that also routes them through `/proxy`
  (which keeps the minting egress IP and rewrites nested segment URIs with fresh signatures);
  Stremio desktop/web additionally gets `behaviorHints.proxyHeaders`.
* **HollyMovieHD** and its embed hosts answer plain requests with a "Just a moment"
  interstitial, so direct `.m3u8` extraction needs a browser-cleared session: scraper
  settings `cookies` + `userAgent` for the local scraper, or
  `HOLLYMOVIEHD_COOKIES`/`HOLLYMOVIEHD_UA` / `HOLLYMOVIEHD_SOLVER` (FlareSolverr) on the
  server. Without them the scraper returns nothing rather than a broken stream.
* **1Flex**'s player hosts (vidlink.pro, viduki, vidy, vidfast, vidrock, vidzee) assemble the
  media URL client-side (vidlink signs it in wasm), so the honest default is the player/watch
  page with the right `Referer`. Anything that does resolve to `.m3u8`/`.mp4` is returned
  first; `keepPlayerPages:false` (or `external=false` on the server) hides the page entries.

## Legal

Technical exercise in scraping public pages for personal use. Not affiliated with the
covered sites; you are responsible for how you use it.
