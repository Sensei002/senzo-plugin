// GET /configure - plain HTML settings page (no build step, no framework).
// It only produces an install URL: {base}/{config}/manifest.json
import { env, PROVIDER_IDS, PROVIDER_LABELS } from '../config.js'
import { publicBase } from './proxy.js'
import { version } from '../version.js'

// `base` comes from the Host header, so it must not be able to close the
// <script> block it is embedded in.
function jsJson (value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function providerCards () {
  return PROVIDER_IDS.map(id => {
    const checked = env.providers.includes(id) ? 'checked' : ''
    return `<label class="prov">
      <input type="checkbox" name="providers" value="${id}" ${checked}>
      <span class="pname">${PROVIDER_LABELS[id]}</span>
      <span class="phint">${HINTS[id]}</span>
    </label>`
  }).join('')
}

const HINTS = {
  novahd: 'direct HLS + subtitles from the site JSON API - best hit-rate, no config needed',
  hollymoviehd: 'Cloudflare site: without cookies/FlareSolverr it only yields "open in browser" links; with them it returns GoodStream/Hydrax media URLs',
  flexplay: '1flex.org metadata + their player-server list (viduki, vidlink, vidfast, vidy, vidrock, vidzee); mostly links to the web players'
}

export function configurePage (req) {
  const base = publicBase(req)
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Senzo Plugin - configure</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box }
  body { margin: 0; padding: 32px 20px 64px; font: 15px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
         background: #0b0d12; color: #e8ecf5; max-width: 860px; margin-inline: auto; }
  h1 { font-size: 24px; margin: 0 0 4px }
  h1 span { color: #7aa2ff }
  p.lead { color: #9aa4b8; margin: 0 0 24px }
  fieldset { border: 1px solid #1e2432; border-radius: 12px; padding: 16px; margin: 0 0 18px; background: #0f1320 }
  legend { padding: 0 8px; font-weight: 600; color: #c3ccdd }
  .prov { display: flex; gap: 10px; align-items: flex-start; padding: 8px 10px; border-radius: 10px; cursor: pointer }
  .prov:hover { background: #151b2b }
  .prov input { margin-top: 4px; accent-color: #7aa2ff }
  .pname { font-weight: 600 }
  .phint { display: block; color: #8b96ab; font-size: 13px; font-weight: 400 }
  .prov span { flex: 1 }
  label.row { display: block; margin: 10px 0; font-size: 14px; color: #b9c3d6 }
  select, input[type=text], textarea { width: 100%; margin-top: 4px; padding: 9px 10px; border-radius: 8px;
        border: 1px solid #26304a; background: #0b0f1a; color: #e8ecf5; font: inherit }
  textarea { min-height: 64px; font-family: ui-monospace, Menlo, monospace; font-size: 12px }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 14px }
  .out { border: 1px dashed #2b3654; border-radius: 12px; padding: 14px; background: #0d1220; word-break: break-all; font-family: ui-monospace, Menlo, monospace; font-size: 12px; color: #9fd0a2 }
  .btns { display: flex; gap: 10px; flex-wrap: wrap; margin: 16px 0 }
  button, a.btn { font: inherit; border: 0; border-radius: 10px; padding: 11px 16px; cursor: pointer; text-decoration: none;
        background: #7aa2ff; color: #06122e; font-weight: 700 }
  button.ghost, a.btn.ghost { background: #1a2233; color: #dbe3f2 }
  small { color: #77839a }
  @media (max-width: 640px) { .grid { grid-template-columns: 1fr } }
</style></head><body>
<h1>Senzo <span>Plugin</span></h1>
<p class="lead">Pick the scrapers you want, then install. The same URL works in Stremio, Nuvio and Senzo.</p>
<form id="f" onsubmit="return false">
  <fieldset><legend>Providers</legend>${providerCards()}</fieldset>
  <fieldset><legend>Behaviour</legend>
    <div class="grid">
      <label class="row">Quality filter
        <select name="quality"><option value="all">all</option><option>4k</option><option>1080p</option><option>720p</option><option>480p</option></select>
      </label>
      <label class="row">Max streams
        <select name="maxstreams"><option>8</option><option selected>12</option><option>20</option><option>40</option></select>
      </label>
      <label class="row">Proxy
        <select name="proxy"><option value="auto" selected>auto (only when headers needed)</option><option value="on">always through senzo proxy</option><option value="off">never (direct)</option></select>
      </label>
      <label class="row">Web-player links
        <select name="external"><option value="true" selected>include</option><option value="false">hide</option></select>
      </label>
      <label class="row">Catalog item ids
        <select name="idmode"><option value="tmdb" selected>tmdb:&lt;id&gt; (fast, offline map)</option><option value="imdb">imdb (filmot lookup)</option></select>
      </label>
    </div>
  </fieldset>
  <fieldset><legend>HollyMovieHD - Cloudflare session (optional)</legend>
    <label class="row">Cookies from the browser (needs at least <code>cf_clearance</code>)
      <textarea name="hollycookies" placeholder="cf_clearance=...; PHPSESSID=..."></textarea>
    </label>
    <label class="row">User agent that was used when those cookies were issued
      <input type="text" name="hollyua" placeholder="Mozilla/5.0 ... Chrome/126 ... Safari/537.36">
    </label>
    <small>Cookies are embedded in your personal addon URL - treat it like a password. Prefer the env
      variables from <code>.env.example</code> if you share this addon.</small>
  </fieldset>
  <div class="btns">
    <a class="btn" id="install" href="#">Install to Stremio / Nuvio / Senzo</a>
    <button class="ghost" id="copy">Copy URL</button>
    <button class="ghost" id="reset">Reset</button>
  </div>
  <div class="out" id="url"></div>
</form>
<script>
const BASE = ${jsJson(base)};
const f = document.getElementById('f'), out = document.getElementById('url'), install = document.getElementById('install');
function build () {
  const p = new URLSearchParams();
  const provs = [...f.querySelectorAll('input[name=providers]:checked')].map(i => i.value);
  if (provs.length) p.set('providers', provs.join(','));
  // emit only non-default values so the install URL stays readable
  const defaults = { quality: 'all', maxstreams: '12', proxy: 'auto', external: 'true', idmode: 'tmdb' };
  for (const k of Object.keys(defaults)) {
    const v = f.elements[k].value;
    if (v && v !== defaults[k]) p.set(k, v);
  }
  const ck = f.elements.hollycookies.value.trim(); if (ck) p.set('hollycookies', ck);
  const ua = f.elements.hollyua.value.trim(); if (ua) p.set('hollyua', ua);
  const qs = p.toString();
  // url-safe base64 (no +, / or = so the path segment survives any transport)
  const seg = btoa(qs).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const url = BASE + '/' + seg + '/manifest.json';
  out.textContent = url;
  return url;
}
f.addEventListener('change', () => { build(); setInstallHref(); });
f.addEventListener('input', () => { build(); setInstallHref(); });
function setInstallHref () { const url = out.textContent; install.href = 'stremio://' + url.replace(/^https?:\\/\\//,''); }
document.getElementById('copy').onclick = async () => { try { await navigator.clipboard.writeText(out.textContent) } catch {}; document.getElementById('copy').textContent = 'Copied'; setTimeout(()=>document.getElementById('copy').textContent='Copy URL',1500) };
document.getElementById('reset').onclick = () => { location.href = BASE + '/configure' };
build(); setInstallHref();
</script>
<p><small>senzo-plugin v${version} - self-hosted scraper addon. Add <code>/healthz</code> for provider status, <code>/providers</code> for capabilities.</small></p>
</body></html>`
}
