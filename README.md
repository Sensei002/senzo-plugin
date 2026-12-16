# senzo-plugin

Local scrapers for **Senzo**: a root `manifest.json` that lists every source, plus one
self-contained `providers/<id>.js` file per website. **69 sources** ship here.

The seven hand-maintained sources are `novahd` (the first-party source, maintained in this
repo), `cno` (the sealed 4K HLS path), `4khdhub` (the page scraper, which hands back the
largest files: real 4K REMUX MKV streams), `ctgmovies` (the fastest direct-file source - a 4K
MP4/MKV on the site's own drives, no headers), `desiflix` (the Indian-audio archive: direct
MKV, CDN permitting), `vixsrc` (a fast 720p fallback for titles the bigger sources miss) and
`hollymoviehd` (a full quality HLS ladder per title, which needs a pasted cookie - see
[HollyMovieHD](#hollymoviehd-is-the-one-source-that-needs-a-cookie)).

The other 62 are a port of the popular community scraper collection, registered as-is so the
app can list and test them: anime (`allanime`, `animekai`, `hianime`, `animepahe`,
`anime-sama`, `animesalt`, `animetsu`, `reanime`, `kisskh`, ...), Indian/regional film sites
(`hdhub4u`, `uhdmovies`, `vegamovies`, `moviesdrive`, `movies4u`, `hdghartv`, `fibwatch`,
`zinkmovies`, ...), embed hosts (`vidsrc`, `vidlink`, `videasy`, `vidfast`, `vidrock`,
`xpass`, ...) and aggregators (`torrentio`, `moviebox`, `showbox`, `castle`, `netmirror`,
`playimdb`, ...). A few of them `require` a host module the app provides
(`cheerio-without-node-native`, `crypto-js`), so they cannot run in the plain-Node self-test
harness. Their upstream site list is pulled from `domains.json` in this repo, so it can be
refreshed here when a site moves.

| id | site | movie | tv | direct media |
|---|---|---|---|---|
| `novahd` | https://novahd.cc | ✅ | ✅ | ✅ real HLS (`/api/play/premium` + `/api/sources`: Swift/Heron/Rive, multi-audio + subs) |
| `cno` | https://cno.to → playback on https://fli.cx | ✅ | ✅ | ✅ real HLS — one sealed master per title, full 2160/1080/720/480 ladder, no headers needed |
| `4khdhub` | https://4khdhub.one | ✅ | ✅ | ✅ direct MKV, one row per resolution tier (2160p REMUX → 1080p → 720p where the site has it); every row range-probed before it is returned, and each episode's `SxxExx` file is resolved the same way |
| `ctgmovies` | https://ctgmovies.com | ✅ | ✅ | ✅ direct MP4 (x264) + MKV (x265) on the site's own drives, up to a real 2160p WEB-DL at 24 GB; no headers, no proxy; 0.4-1.5 s per film and one request per whole series |
| `desiflix` | https://manifest.desitvhub.eu.org | ✅ | ✅ | ✅ direct MKV, 1080p FHD / 720p HD / 480p SD with Hindi + English audio; every row byte-probed because the CDN answers headers for a moved file and then stalls; ~1 s when the mirrors answer, up to 5 s when none do |
| `vixsrc` | https://vixsrc.to | ✅ | ✅ | ✅ HLS master, 480p + 720p ladder, no headers needed; two hops and one probe, about 1.2 s per title |
| `hollymoviehd` | https://hollymoviehd.cc | ✅ | ✅ | ✅ HLS, one row per quality the title holds (1080p + 720p on everything sampled); **needs two pasted cookies and sends media headers** - the only source here that does |

Two ways to use this repo:

* **Senzo local scrapers** (no server, works straight from GitHub) → [Install](#install-as-senzo-local-scrapers)
* **Stremio-compatible addon server** (`/manifest.json` over HTTP, adds catalogs + a signed
  HLS proxy for streams that need special headers) → [Addon server](#run-the-addon-server-stremio)

## Use it in Senzo

This repository is **built into Senzo**. Both the desktop and Android apps install it on first
launch, keep it on through updates, and show it on the **Plugins** page marked **Built in**, so
there is nothing to add and nothing to set up:

```
https://raw.githubusercontent.com/Sensei002/senzo-plugin/refs/heads/main/manifest.json
```

1. Open **Plugins** in Senzo. The repository is already listed; press **Refresh** only if you
   want the newest manifest immediately after a push here (the app caches it).
2. Press **Test** on a source to check that it still reaches its site.
3. All seven ship **enabled**. `hollymoviehd` answers nothing until two cookies are pasted
   into its settings (see
   [HollyMovieHD](#hollymoviehd-is-the-one-source-that-needs-a-cookie)) and gives up in ~0.7 s
   until then; the app refuses to edit a source its manifest has disabled, so it has to ship on.
   Every enabled source is one more site the Plugins page waits on; `4khdhub` (a five-request
   chain at 2-5 s) and `desiflix` (up to 5 s when its CDN stalls) are the slowest of them, see
   [Which sources still work](#which-sources-still-work), so switch those off if you want the
   fastest possible list.

Because the repository is built in, it cannot be removed as a whole; its sources have their own
switches. On an older build that still asks for a manifest URL, paste the URL above into
**Plugins → Add repository**.

Nothing to host: each `providers/*.js` is plain CommonJS run by the app, no `npm install`
step. No shipped source needs a host module — the app can still supply
`cheerio-without-node-native` or `crypto-js` to a scraper that asks, but a `require` of one
makes that file impossible to run in the self-test harness, so every one of them parses by
hand. Add a site by editing `manifest.json` + dropping a file in `providers/` (local icons
in `assets/`).

### Which sources still work

`novahd` is maintained here and is the fast path: real HLS in under a second, every playlist
verified before it is returned. `4khdhub` is a page scraper, so it lives or dies with the
site's markup - and it works again, because the gateway it was blocked on turned out to be
decodable rather than click-only.

**4KHDHub hands back the biggest files here: direct MKV streams, 4K REMUX down to 1080p WEB.**
Every button on a release page points at `greenmotors.club/?id=<blob>` (or `.cc`), which
answers with one inline script, a cookie and a redirect, and the payload in that script is
plain, decodable data - `base64 -> base64 -> rot13 -> base64 -> JSON -> base64` yields the
HubCloud drive URL. The decoded JSON is NUL-padded to a 4-byte boundary, so it is trimmed at
the last brace before parsing. No ad is watched, no cookie is needed, no browser is involved;
the previous version of this scraper simply never decoded it. Each button carries several
gateways and every one is tried until a payload appears, because the site has changed which of
the pair answers over time. From there the chain is fixed and short: `hubcloud.mov/drive/<id>`
-> `gamerxyt.com/hubcloud.php?...` -> the real file host (`*.r2.cloudflarestorage.com`,
`*.workers.dev`). Those hosts answer a bare GET with Google Drive's `downloadQuotaExceeded` and
only serve bytes for Range requests, so every row is probed with a one-byte range before it is
published - and the signed mirror behind the primary is probed when the primary fails, so a
quota-dead first file no longer takes its whole tier down. A movie lookup costs about 2-4 s and
the answer is cached for ten minutes, so replaying the same title is instant.

**Series work now.** A 4KHDHub series page repeats the release block once per episode, with the
season and episode in the filename (`Breaking Bad S05E01 ... .mkv`), so the requested `SxxExx`
is matched there and walked through the same gateway chain as a film. One episode lookup takes
about 4-6 s because the season page is large, and it is cached per episode.

**Resolutions: 4KHDHub publishes 2160p, 1080p and (on older titles) 720p - never 1440p.** The
list hands back one row per tier that exists for the title, best first, so a film with three
2160p REMUX files and five 1080p encodes now gives a 4K row *and* a 1080p row instead of two
4K rows. Two or three releases are walked per tier in parallel, because Drive quota kills the
largest file first: if every 1080p release on a title is quota-dead that tier is dropped rather
than shown dead, which is why the row count can still move between lookups.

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
`npm run test:scls`: **0.39-0.99 s per title**, one 4K row; the list's eight *external*
servers need 1.4-6.6 s for the same ladder and are only probed if the own encode refuses.

**`vixsrc` is the fallback that always has an answer.** It is the embed host behind a lot of
the sites on the bestfreestreaming list, and its player publishes everything a scraper needs
as plain strings: `/api/movie/<id>` (or `/api/tv/<id>/<season>/<episode>`) returns an embed
path, and that page carries `window.masterPlaylist` with the playlist token. Two hops, one
probe, **1.1-1.5 s per title**, and the master, its variants and its segments all answer a
bare GET - no Referer, no cookie - so nothing goes through the desktop proxy. What it does
not have is resolution: every title sampled ships a 480p + 720p ladder, and full HD is
gated behind a `canPlayFHD` flag that answers 403, so this is a fast 720p row that covers
titles the 4K sources do not index, not a replacement for them. The row is handed over as
`/playlist/<id>.m3u8` rather than `/playlist/<id>` because the app sorts rows into media
URLs and browser pages by the path, and `&lang=en` is appended because the master otherwise
marks the Italian audio track as default.

**`ctgmovies` is the fastest source here that hands back a 4K file.** The site publishes its
catalogue as JSON instead of HTML, so a lookup is TMDB title -> `/api/v1/movies?search=<title>`
-> the record whose `tmdb_id` matches -> `/api/v1/movies/<slug>`, and that is the whole chain:
**two requests, 0.4-1.5 s per film**, no player page, no cookie, no Referer. Series are cheaper
than that after the first call: `/api/v1/tv/<id>` returns every episode of every season with its
links already attached (Breaking Bad: 62 episodes in 144 KB), so switching episode is a local
filter and the lookup for `S01E03` takes 0.4 s. Rows are direct MP4 (x264) and MKV (x265) files
on `movie.ctgfun.com`, `ftp.ctgfun.com` and `dl.ctgfun.com`, and a 1 KB Range GET is answered in
30-110 ms - which is why every file is probed before it is published, since the records keep
links for releases that have since been moved off disk. The ladder is a real one: Deadpool &
Wolverine gives a **2160p WEB-DL at 24 GB**, Dune: Part Two a 1080p WEBRip at 3.3 GB, Fight
Club 1080p + 720p (3.1 GB / 1.4 GB). When two encodes share a tier the MP4 wins, so the player
is never handed an HEVC file while an AVC release of the same height exists.

**`desiflix` is the source for Indian audio, and its CDN is the only unreliable part.** It is a
Stremio manifest keyed by IMDb id: TMDB id -> the record's `imdb_id` -> `/stream/movie/<imdb>.json`
(or `/stream/series/<imdb>:<s>:<e>.json`), and the reply is already the final file - a direct
MKV on `fyvio.songoku.qzz.io`, 3-5 rows per title, 1080p FHD / 720p HD / 540p SD, each naming
its size and its audio track (`Audio: English`, or Hindi / Tamil / Dual-Audio in the file name).
No embeds and no headers. The manifest answers in under 100 ms; the CDN does not always follow:
for a release that has been moved it still answers **206 with a correct `Content-Range`**
(Breaking Bad S01E01 1080p: `bytes 0-1/1057201443`, in 11-330 ms) and then sends **zero bytes**
- twelve seconds and counting - while a live file on the same title served 1 MB in 115 ms
(8.9 MB/s). No header check can tell those two apart, so every row is probed for its first
kilobyte and dropped when nothing arrives; the probe stops as soon as two mirrors answer, so a
healthy title costs ~1 s and a dead one burns the 4 s cap. A title whose every mirror stalls
returns nothing rather than a row that freezes the player - the `Keep rows when every mirror
stalls` setting inverts that if you would rather retry later.

#### HollyMovieHD: cookie-free first, optional session fallback

HollyMovieHD is now tested **without cookies first**. A normal browser visit that plays without
a visible challenge is a good reason to test direct requests before adding browser-session
handling. The provider is enabled in the manifest and its cookie fields are optional. If the
no-cookie request is refused, you can still supply a Cookie header per host:
`hollymoviehd.cc` (post + player AJAX) and the actual embed/media host (currently identified
by the scraper as `goodstream.cc`). If supplying cookies, use the matching browser User-Agent;
Cloudflare clearance may be tied to the visitor IP and UA. Do not paste cookies into public
issues or commit them to the repository.

The chain it walks is the one the removed scraper could never finish: TMDB title -> the
WordPress post (`/dune-part-two-2024/`; for TV the season page, then its `/episode/...` post)
-> `#player2[data-streamkey]` -> `POST /wp-admin/admin-ajax.php` with
`action=ajax_getlinkstream`, which answers **two** useful things: `servers_iframe` (label ->
`goodstream.cc/embed/{id}`) and `mq[]`, the release ladder with one file name per quality.
`servers_iframe` alone is not a stream. Each embed id is POSTed for its `sources`, and the
`LS-25` `/streamsvr/{id}/1-{d}` media playlist is the row. The old build guessed that range
(`/0-31`, `/0-9`, `/0-1`) and threw away every reply that was not `#EXTM3U`, so it never
matched: `{d}` is per release (`1-5` for Dune: Part Two, `1-17` for The Odyssey) and only the
embed POST knows it. The `?e=` token is stripped rather than forwarded - the same playlist
answers 200 without it, and an *empty* `?e=` is a 403.

**Quality:** every title sampled (Dune: Part Two, Sinners, The Odyssey, Breaking Bad) holds a
720p and a 1080p encode and no 4K, and each one gets its own row, best first:
`HollyMovieHD · 1080P`. A row is only published after its playlist answers `#EXTM3U` with a
full, distinct segment list (1900+ `#EXTINF` on a film), because this CDN serves its segments
as `.png` URLs that are really MPEG-TS.

**Headers:** the playlist needs the `goodstream.cc` cookie and every segment needs
`Referer: https://goodstream.cc/` (a bare GET is 403 `Attention Required`), so these are the
only rows in this repo that carry `headers`. They play wherever headers are honoured; a player
that drops them gets a 403 on the first segment. One lookup is 6 requests, ~1.5-2.5 s with
valid cookies, and returns nothing in ~0.7 s when they are missing or stale.

**Can the plugin fetch the cookie itself?** No. A Cloudflare clearance is issued by solving the
challenge in a real browser: the answer is tied to the browser's TLS/HTTP2 fingerprint, its
user-agent and the IP, and the cookie comes back `HttpOnly`, so no page script can read it either.
A scraper only gets `fetch`, and the HTTP client underneath Senzo presents a Rust fingerprint,
not Chromium's, so replaying the challenge from here cannot succeed. Two cookies pasted by hand -
or handed over by the app - is the only route.

**Making it automatic (app side).** The plugin already reads a bridge if the app provides one, so
no scraper change is needed once Senzo grows it:

```js
globalThis.SCRAPER_COOKIES = { 'hollymoviehd.cc': 'cf_clearance=...', 'goodstream.cc': '...' };
globalThis.SCRAPER_USER_AGENT = 'Mozilla/5.0 (...) Chrome/133.0.0.0 Safari/537.36';
```

Both are read before every request, and a bridge value wins over the settings fields (a function
`(host) => cookie` is accepted too). Senzo is a native Rust app with no browser engine today, so
the bridge needs three pieces, one of which is platform work:

1. **Windows:** a hidden WebView2 window (`wry`, or `CreateCoreWebView2EnvironmentWithOptions`)
   pointed at each host. Wait for the challenge to clear (`document.title` no longer
   `Just a moment...`), then read the jar with `ICoreWebView2CookieManager::GetCookies(uri)` -
   that returns `HttpOnly` cookies, which `document.cookie` does not.
2. **Android:** a `WebView` plus `CookieManager.getInstance().getCookie(url)`, same wait.
3. Publish the joined cookie string and the engine's exact `userAgent` into the scraper context
   before `getStreams` runs. The UA matters: a clearance is rejected if the UA changes.

Cache them per host until the clearance expires (hours, not days) and re-run the window when a
scrape comes back empty while the page is challenged, and the "paste two cookies" step disappears.

**Test** on the Plugins page is the fastest way to see what is alive;
`node scripts/scraper-selftest.cjs --load` checks that every bundle still parses and exports
`getStreams`, and `node scripts/scraper-selftest.cjs 4khdhub` runs one against real lookups.
For HollyMovieHD, `scripts/holly-check.cjs` runs the real scraper and prints which hop failed
without echoing the cookies:

```powershell
$env:HOLLY_COOKIES='cf_clearance=...; __cf_bm=...'          # hollymoviehd.cc
$env:HOLLY_STREAM_COOKIES='cf_clearance=...; __cf_bm=...'   # goodstream.cc
$env:HOLLY_UA='Mozilla/5.0 (...) Chrome/131.0.0.0 Safari/537.36'
node scripts/holly-check.cjs 693134 movie                    # Dune: Part Two
node scripts/holly-check.cjs 1396 tv 1 3                     # Breaking Bad S01E03
```

When it finds rows it also fetches the first segment and names its container, which is the one
hop a player fails on when headers are dropped.

### Scraper settings (`globalThis.SCRAPER_SETTINGS`)

Every scraper reads its options from `SCRAPER_SETTINGS` (the app fills them from the fields
returned by `onSettings()`), so behaviour is tunable without editing code:

| scraper | keys |
|---|---|
| `novahd` | `maxServers`, `maxQualities`, `verify`, `hevc` |
| `cno` | `verify`, `maxServers` |
| `vixsrc` | none — the token is per lookup, so there is nothing to tune |
| `4khdhub` | none — it takes no options |
| `hollymoviehd` | `cookies` (hollymoviehd.cc), `streamCookies` (goodstream.cc), `userAgent`, `maxQualities`, `budget` |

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
check. Measured with `npm run test:scls`: 0.6-1.8s per title.

## Run the addon server (Stremio)

The same seven scraper providers can also run through this HTTP addon (Stremio/Senzo URL install).
The server adds provider orchestration, quality ranking/deduplication, timeouts, an in-memory
cache and a signed HLS/header proxy. NovaHD remains the backwards-compatible default; the
other six providers can be enabled in `/configure` or through `PROVIDERS`. All seven cover
movies and series. HollyMovieHD needs its two Cloudflare-cleared cookies and matching user-agent in
the server environment (see `.env.example`).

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

### Provider selection and server-side credentials

Use `/configure` to select any combination of providers, or set
`PROVIDERS=novahd,cno,ctgmovies`. The addon resolves incoming IMDb/TMDB ids before dispatching
to each local scraper and converts its results into standard Stremio stream objects. The
default remains `PROVIDERS=novahd` so existing deployments do not unexpectedly start making
six additional third-party requests.

HollyMovieHD's two cookie values must be supplied as server environment variables
(`HOLLY_COOKIES`, `HOLLY_STREAM_COOKIES`) along with `HOLLY_UA`. Keep them in the host's
secret manager; do not put them in public install URLs. `SCRAPER_VERIFY`, `SCRAPER_BUDGET_MS`,
`CNO_MAX_SERVERS`, `DESIFLIX_KEEP_UNVERIFIED` and `HOLLY_MAX_QUALITIES` tune the
server-side local-scraper adapters.

### Query-string configuration (the app stores it inside the install URL)

| key | default | meaning |
|---|---|---|
| `providers` | `novahd` | comma list, order = priority |
| `quality` | `all` | `4k` / `1080p` / `720p` … filter |
| `maxstreams` | `12` | hard cap per response |
| `proxy` | `auto` | `auto` = only streams needing headers, `on` = all, `off` = never |
| `timeout` | `9000` | per-provider timeout (ms) |
| `external` | `true` | include `externalUrl` (open-in-browser) entries |
| `nocache` | `false` | bypass the in-memory cache |
| `debug` | `false` | extra debug stream + `LOG_LEVEL=debug` |
| `idmode` | `tmdb` | catalog ids as `tmdb:<id>` (fast) or `imdb` via filmot |

Provider-specific env vars are documented in [.env.example](.env.example).

The addon runs on Node.js 22 or newer. CI checks Node.js 22, 24 and 26. The optional
[Provider Live Health](.github/workflows/provider-live-health.yml) workflow runs weekly and
on manual dispatch; it is deliberately separate from required CI so third-party outages do
not block code changes. HollyMovieHD is skipped by live checks until both cookie secrets and
the matching user-agent are configured.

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
node scripts/scraper-selftest.cjs            # all enabled scrapers
node scripts/scraper-selftest.cjs mysite     # just one
npm run test:scls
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
providers/ctgmovies.js        ← local scraper: JSON catalogue -> direct MP4/MKV, no deps
providers/desiflix.js         ← local scraper: IMDb-keyed manifest -> direct MKV, no deps
providers/cno.js              ← local scraper: catalog + sealed HLS, no deps
providers/vixsrc.js           ← local scraper: embed page -> playlist token, no deps
providers/hollymoviehd.js     ← local scraper: cookie-gated HLS, no deps
providers/package.json        "type":"commonjs" so Node can require it (root pkg is ESM)
scripts/scraper-selftest.cjs    runs providers/*.js the way the app does
scripts/selftest.js           runs the HTTP addon end-to-end
src/                          the Stremio-protocol addon server
  index.js app-server.js config.js registry.js log.js version.js env.js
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
* **"HollyMovieHD shows nothing"** — the pasted cookie expired (they last a few hours), or the
  `User-Agent` field does not match the browser that got the cookie. `cf_clearance` is bound to
  both, so a copied cookie with the app's default UA is a challenge page, not a post. The
  console says which one it was: `Cloudflare refused the post page` is the cookie, `the player
  listed no streamsvr embed` is a page layout the regexes no longer match.
* **"HollyMovieHD rows open and fail"** — the player is not forwarding the row's `headers`.
  The playlist needs the `goodstream.cc` cookie and the segments need that Referer; a client
  that strips headers gets 403 on the first segment. Nothing in the scrape can change that,
  because the CDN is what demands it.
* **"4KHDHub shows nothing"** — the old file asked for `.download-item` cards, which the
  site stopped serving when it moved to `#content-file` blocks, so four requests (domain,
  TMDB, search, page) ran and the answer was always empty; its retry backoff added another 1s
  and then 2s per failed request on top. The rebuild parses the live layout, makes one attempt
  per request and is bounded by a hard budget.
* **"4KHDHub rows open and then fail"** — that is Google Drive, not the scraper: these hosts
  answer a bare GET with `downloadQuotaExceeded` and only serve bytes for Range requests, and
  a popular 60 GB REMUX runs out of Drive quota within days. Each row is therefore probed with
  `Range: bytes=0-0` before it is published; a release that fails the probe is dropped, which
  is why the row count moves between lookups. Players open a `.mkv` URL with a Range request,
  so a published row is one that answered 206 at that moment.
* **"4KHDHub only shows 4K"** — the selection took the N tallest release blocks, so on a
  film with three 2160p REMUX files the 1080p blocks sat below the cut and were never fetched.
  It now picks by resolution tier instead (two or three releases per tier, all walked in
  parallel), publishes at most one row per tier, and probes each row before returning it.

## Legal

Technical exercise in scraping public pages for personal use. Not affiliated with the
covered sites; you are responsible for how you use it.


## Deploy the HTTP provider API (Vercel)

SENZO Watch uses this HTTP addon API; the local scraper manifest alone is not a browser
playback endpoint. The Express application is exported from `src/app.js`, so Vercel deploys
it as a Node.js Function with Fluid compute. No separate Render service or Docker host is
required.

1. Import `Sensei002/senzo-plugin` into the same Vercel team as the SENZO website.
2. Set the project root to the repository root and keep the framework as Express (auto-detected).
3. Set the project environment variables below for Preview first. Use a stable random
   `SENZO_SECRET` so signed proxy URLs remain valid across function instances and deployments.
4. Deploy the `development` branch and wait for the preview deployment to become Ready.
5. Verify `/readyz`, `/providers`, and a sample `/stream/movie/tmdb:550.json` request.
6. Set the resulting HTTPS origin as `SENZO_PLUGIN_API_URL` in the SENZO website's Preview
   environment, then redeploy the website preview.

Recommended Vercel environment:

```env
NODE_ENV=production
SENZO_API_BASE_URL=https://senzo-api.vercel.app
PROVIDERS=novahd,cno,4khdhub,ctgmovies,desiflix,vixsrc,hollymoviehd
MAX_STREAMS=24
PROVIDER_TIMEOUT=12000
CACHE_TTL_STREAMS=3600000
USE_PROXY=auto
EXTERNAL_URLS=false
SENZO_SECRET=<stable-random-secret>
```

Keep optional HollyMovieHD cookies (`HOLLY_COOKIES`, `HOLLY_STREAM_COOKIES`) and
matching `HOLLY_UA` only in Vercel's encrypted environment variables if cookie-free requests
are refused. Never commit cookies or put them in public install URLs.

The addon resolves TMDB titles and IMDb identifiers through SENZO API by default
(`SENZO_API_BASE_URL`). Its TMDB read token remains inside the SENZO API deployment; do not
copy it into the plugin or website environment. The plugin falls back to Filmot when the API
cannot supply an external ID.

### Vercel runtime considerations

The provider API and HLS/header proxy run inside Vercel Function execution limits. HLS
playlists are rewritten so each segment request is a separate short proxy invocation.
Headerless progressive MP4/MKV sources should remain direct rather than being forced through
the function proxy; this is why `USE_PROXY=auto` is recommended instead of `on`. Large
progressive streams that require proxying can exceed function duration limits, so they must
be tested on the actual Vercel plan before being treated as supported. The function is
configured for Vercel Hobby's 300-second Fluid Compute maximum duration, and provider
lookups are bounded by the configured provider timeout.

Use Vercel Preview deployments to validate provider lookup, HLS playlist rewriting, byte-range
handling, and actual playback before connecting the API to the website's production environment.
