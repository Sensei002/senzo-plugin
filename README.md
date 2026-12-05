# senzo-plugin

Local scrapers for **Senzo**: a root `manifest.json` that lists every source, plus one
self-contained `providers/<id>.js` file per website. Three sources ship here: `novahd` (the
first-party source, maintained in this repo), `cno` (the 4K path) and `4khdhub` (a page
scraper, shipped disabled).

| id | site | movie | tv | direct media |
|---|---|---|---|---|
| `novahd` | https://novahd.cc | ✅ | ✅ | ✅ real HLS (`/api/play/premium` + `/api/sources`: Swift/Heron/Rive, multi-audio + subs) |
| `cno` | https://cno.to → playback on https://fli.cx | ✅ | ✅ | ✅ real HLS — one sealed master per title, full 2160/1080/720/480 ladder, no headers needed |
| `4khdhub` | https://4khdhub.one | ✅ | ✅ | ⚠️ none right now — ships **disabled**: the site's download buttons moved behind an ad gateway, see [Which sources still work](#which-sources-still-work) |

Two ways to use this repo:

* **Senzo local scrapers** (no server, works straight from GitHub) → [Install](#install-as-senzo-local-scrapers)
* **Stremio-compatible addon server** (`/manifest.json` over HTTP, adds catalogs + a signed
  HLS proxy for streams that need special headers) → [Addon server](#run-the-addon-server-stremio)

## Install as Senzo local scrapers

1. Senzo → **Settings → Local Scrapers → Add**
2. Paste the raw manifest URL:
   ```
   https://raw.githubusercontent.com/Sensei002/senzo-plugin/refs/heads/main/manifest.json
   ```
3. Hit **Refresh** on the Plugins page (the app caches the repository manifest), then press
   **Test** on the sources you want.
4. `novahd` and `cno` ship **enabled** and `4khdhub` ships **disabled** (see
   [Which sources still work](#which-sources-still-work)). Every enabled source is one more
   site the Plugins page waits on, so only switch one on when it returns rows.

Nothing to host: each `providers/*.js` is plain CommonJS run by the app, no `npm install`
step. Neither shipped source needs a host module — the app can still supply
`cheerio-without-node-native` or `crypto-js` to a scraper that asks, but a `require` of one
makes that file impossible to run in the self-test harness, so both parse by hand. Add a site
by editing `manifest.json` + dropping a file in `providers/` (local icons in `assets/`).

### Which sources still work

`novahd` is maintained here and is the fast path: real HLS in under a second, every playlist
verified before it is returned. `4khdhub` is a page scraper, so it lives or dies with the
site's markup - and it ships **disabled** for the reason below: flipping `"enabled"` to
`true` in `manifest.json` is the only change needed the day the site serves a playable host.

**4KHDHub answers with no rows at the moment, on purpose.** Its file hosts are gone: every
button on a release page points at `greenmotors.club/?id=<blob>`, an ad gateway that keeps the
real HubCloud URL encrypted and only decrypts it in the browser after an ad break. The target
is not in the HTML, the gateway ignores crawler user agents and its own bypass cookie, and
imitating the ad flow is not something this repo does. The scraper still finds the page, its
release blocks and the filenames (all logged), drops the gateway buttons rather than offering
rows that open an advertisement, and answers in about half a second. If the site serves a
playable host again, the same file picks it up with no change.

**`cno` is the fastest source here and the only one that answers in 4K.** Cno and Flicx are
the same library on two hosts: `beta.cno.to` publishes the TMDB record (with its `imdbId`),
`fli.cx` publishes playback, and `/api/sources` refuses anything but an IMDb id — so the
scraper bridges TMDB → IMDb through the catalog and caches it per title, which makes the next
episode one request. What comes back is a *sealed* master: an opaque path, no signature, no
Referer, no cookie, so the URL goes to the player as-is (no proxy, no headers). Every master
is then followed into its top variant once, because playlist-level lies are common here — a
variant that 404s minutes after the master minted it, and a "1080p" card whose playlist is
one dead segment URI repeated 289 times. Rows are labelled from the master's declared
`RESOLUTION`, never from the server list's opinion (`Interstellar` is sold as 4K and tops out
at 2560x1600, `Rigel`/`Altair` are sold as 1080p and declare 800p). Measured with
`npm run test:nuvio`: **0.39-0.99 s per title**, one 4K row; the list's eight *external*
servers need 1.4-6.6 s for the same ladder and are only probed if the own encode refuses.

**Test** on the Plugins page is the fastest way to see what is alive;
`node scripts/nuvio-selftest.cjs --load` checks that every bundle still parses and exports
`getStreams`, and `node scripts/nuvio-selftest.cjs 4khdhub` runs one against real lookups.

### Scraper settings (`globalThis.SCRAPER_SETTINGS`)

Every scraper reads its options from `SCRAPER_SETTINGS` (the app fills them from the fields
returned by `onSettings()`), so behaviour is tunable without editing code:

| scraper | keys |
|---|---|
| `novahd` | `maxServers`, `maxQualities`, `verify`, `hevc` |
| `cno` | `verify`, `maxServers` |
| `4khdhub` | none — it takes no options |

`hevc` is on by default and is what gets the full 480/720/1080/1440 ladder: NovaHD only
serves HD as HEVC, and a client that does not claim those levels is answered with a bare
480p H.264 rendition. Turn it off only for a player that cannot decode HEVC.

### Why there is a time budget

The Plugins page calls `getStreams()` and prints **Timed out** when a scraper is still
waiting a few seconds later. NovaHD therefore fans every request out in parallel (`premium`
+ `sources` at the same time), has its own abort deadline on each one, and releases the
list as soon as `premium` answers: that is the HD path and it lands in well under a
second, while the `/api/sources` fan-out (eight `workers.dev` playlists plus a segment
sniff each) needs 1.5s+ and mostly ends in 403s or decoy cards, so it only fills in when
it gets there in time. A title where premium is not held waits for it instead.
Verification is bounded, never skipped: everything returned has still passed the decoy
check. Measured with `npm run test:nuvio`: 0.6-1.8s per title.

## Run the addon server (Stremio)

The NovaHD scraper exposed as a real HTTP addon (Stremio/Senzo URL install), with extra
machinery a local scraper can't have: catalogs, quality ranking/dedupe, timeouts, cache and a
signed HLS proxy that attaches the `Referer`/`Origin` that NovaHD's CDN demands. The addon
server still serves **NovaHD only** — `4khdhub` and `cno` are local-scraper only.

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
| `providers` | `novahd` | comma list, order = priority |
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

### as a local scraper (Senzo)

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
and list the id in `src/config.js` (`PROVIDER_IDS` / `PROVIDER_LABELS`) and `src/registry.js`.
Manifest, timeouts, dedupe, ranking, proxy and config page come for free.

## Layout

```
manifest.json                 local-scraper registry (paste its raw URL in the app)
providers/novahd.js           ← local scraper: CommonJS, fetch-only, no deps
providers/4khdhub.js          ← local scraper: page parser, no deps either
providers/cno.js              ← local scraper: catalog + sealed HLS, no deps
providers/package.json        "type":"commonjs" so Node can require it (root pkg is ESM)
scripts/nuvio-selftest.cjs    runs providers/*.js the way the app does
scripts/selftest.js           runs the HTTP addon end-to-end
src/                          the Stremio-protocol addon server
  index.js server.js config.js registry.js log.js version.js env.js
  providers/novahd.js         (server-side variant, with catalogs)
  lib/ http ids cache playlist streams sign
  routes/ proxy.js configure.js
```

`novahd` is the same API-driven scraper on both sides; `src/providers/*` add catalogs, the
proxy and Stremio stream objects, `providers/*` return the plain shape the app expects.

## Known traps (already handled)

* **"10 minutes of 'video unavailable'"** — NovaHD fingerprints the caller. A request that
  does not look like its own WebView XHR gets the decoy server `Falcon`, whose playlist is
  **100 copies of one 6s segment** — exactly 600s of an error card, which is what played for
  you. Both the local scraper and the addon server now send the markers Nova expects
  (`x-nova-visitor: <uuid>`, `Sec-Fetch-Site/Mode/Dest`, same-origin `Origin`/`Referer`),
  which yields the real list (`Swift` / `Heron` / `Rive`: 400-900 **distinct** segments,
  multiple bitrates, multi-language audio, subtitle renditions). On top of that every
  playlist is checked with `inspectHls()` (unique segment count + summed duration) before it
  is returned, so a decoy is dropped. A check that cannot finish — a slow phone connection,
  for example — keeps the entry instead of hiding a source the browser would play.
* **"the Swift row does not play"** — `Swift` is two different things behind one name. The
  English/Hindi entries are real MPEG-TS served as `image/jpeg`, while the unlabelled entry
  is a 4-rung ladder (2160/1080/720/360) whose segments are PNG stills. A `Content-Type`
  test therefore did both wrong things at once: it dropped the two playable rows and kept
  the one that plays nothing. `inspectHls()` now reads the first bytes (`0x47 0x40` =
  MPEG-TS, `ftyp`/`styp` = fMP4, PNG/JPEG magic = a still, plain text = the ladder's
  `Forbidden` answer) and follows the top variant before trusting a master, so the dead row
  is gone and Swift's dubs play.
* Nova's real tokens are visitor/IP-pinned, so those streams are published with
  `User-Agent` + `Referer`. On the addon server that also routes them through `/proxy`
  (which keeps the minting egress IP and rewrites nested segment URIs with fresh signatures);
  Stremio desktop/web additionally gets `behaviorHints.proxyHeaders`.
* **"4KHDHub shows nothing"** (and "it is slow") — this was one failure, not two. The old
  file asked for `.download-item` cards, which the site stopped serving when it moved to
  `#content-file` blocks, so four requests (domain, TMDB, search, page) ran and the answer was
  always empty; its retry backoff added another 1s and then 2s per failed request on top. The
  rewrite parses the live layout, makes one attempt per request and is bounded by a hard
  budget, so an empty answer takes 0.5-1.1s instead of several seconds of dead waiting. Rows
  only ever come from hosts that answer with real video bytes (`#EXTM3U`, `ftyp`/`styp`,
  MPEG-TS `0x47`, EBML), probed in parallel. What it cannot do is follow `greenmotors.club`,
  the ad gateway every button now points at — see
  [Which sources still work](#which-sources-still-work).

## Legal

Technical exercise in scraping public pages for personal use. Not affiliated with the
covered sites; you are responsible for how you use it.
