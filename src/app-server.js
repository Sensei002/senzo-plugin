// HTTP server assembly: express + Stremio addon-protocol routes + /configure + /proxy.
import express from 'express'
import { buildConfig, describeConfig, env, PROVIDER_IDS } from './config.js'
import { logger, setLogLevel } from './log.js'
import { getStreamsFor, catalogsFor, list as providerList, health, moduleFor } from './registry.js'
import { resolveIds } from './lib/ids.js'
import { finalize, applyProxy, publicStream, label } from './lib/streams.js'
import { attachProxyRoutes, publicBase } from './routes/proxy.js'
import { configurePage } from './routes/configure.js'
import { version } from './version.js'

const log = logger('http')

const BASE_MANIFEST = {
  id: 'community.senzo-plugin',
  version,
  name: 'Senzo Plugin',
  description: 'Direct movie and TV streams from seven configurable Senzo scraper providers. Install in Stremio or Senzo.',
  transportInterface: 'http',
  resources: ['catalog', 'stream'],
  types: ['movie', 'series'],
  idPrefixes: ['tt', 'tmdb', 'tmdbid', 'kitsu'],
  behaviorHints: { configurable: true, configurationRequired: false }
}

/**
 * Config can arrive three ways; later wins:
 *   /manifest.json?providers=nova  (query)
 *   /providers=novahd/manifest.json  (raw path segment)
 *   /<base64 of "providers=nova,holly">/manifest.json  (what /configure emits)
 */
function decodeConfigSegment (segment) {
  if (!segment) return {}
  // plain "providers=novahd&quality=1080p" path segment
  if (segment.includes('=')) return Object.fromEntries(new URLSearchParams(segment))
  // url-safe base64 of that query string (what /configure emits)
  try {
    const raw = Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    if (raw && /^[ -~]+$/.test(raw) && raw.includes('=')) return Object.fromEntries(new URLSearchParams(raw))
  } catch { /* not base64 */ }
  return {}
}

function manifestFor (cfg) {
  const catalogs = cfg.providers.flatMap(catalogsFor)
  return {
    ...BASE_MANIFEST,
    id: `community.senzo-plugin.${cfg.providers.join('.')}`,
    name: `Senzo Plugin${cfg.providers.length === 1 ? ` (${cfg.providers.map(label).join(' + ')})` : ''}`,
    resources: catalogs.length ? ['catalog', 'stream'] : ['stream'],
    catalogs,
    logo: `${env.novahd.base}/favicon.ico`
  }
}

export function createApp () {
  const app = express()
  app.set('trust proxy', true)
  app.disable('x-powered-by')

  const RESERVED = new Set(['manifest.json', 'stream', 'catalog', 'metas', 'subtitles',
    'configure', 'proxy', 'healthz', 'readyz', 'providers', 'favicon.ico'])
  const RESOURCE_SEGMENTS = new Set(['manifest.json', 'stream', 'catalog', 'metas', 'subtitles'])
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, Content-Type')
    // A leading path segment that isn't a known route is the encoded config.
    const segs = req.path.split('/').filter(Boolean)
    const isConfigPath = !!segs[0] && !RESERVED.has(segs[0]) && (RESOURCE_SEGMENTS.has(segs[1]) || segs.length === 1)
    req.senzoParams = { ...(isConfigPath ? decodeConfigSegment(segs[0]) : {}), ...req.query }
    next()
  })

  const cfgOf = req => buildConfig(req.senzoParams)

  // ------------------------------------------------------------ manifest ---
  const sendManifest = (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'max-age=300, public')
    res.end(JSON.stringify(manifestFor(cfgOf(req))))
  }
  app.get('/manifest.json', sendManifest)
  app.get('/:cfg/manifest.json', sendManifest)

  // -------------------------------------------------------------- stream ---
  const handleStream = async (req, res) => {
    const cfg = cfgOf(req)
    const type = req.params.type === 'series' ? 'series' : 'movie'
    const rawId = String(req.params.id || '').replace(/\.json$/i, '')
    const base = publicBase(req)
    const started = Date.now()
    try {
      const ids = await resolveIds(type, rawId)
      const { streams, subtitles, errors } = await getStreamsFor(
        cfg.providers,
        type,
        ids,
        { season: ids.season, episode: ids.episode, name: ids.name, year: ids.year },
        cfg
      )
      let list = applyProxy(finalize(streams, cfg), cfg, base)
      list = list.map(publicStream)
      if (subtitles.length) {
        // external entries have no `url`, so this only ever hits real media
        for (const s of list.filter(x => x.url).slice(0, 8)) s.subtitles = subtitles
      }
      if (cfg.debug) list = [...list, debugStream(cfg, ids, base)]
      log.info(`${type}/${rawId} -> ${list.length} streams in ${Date.now() - started}ms`,
        Object.keys(errors).length ? `(errors: ${Object.entries(errors).map(([k, v]) => k + '=' + v).join(', ')})` : '')
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'max-age=3600, stale-while-revalidate=86400, public')
      res.end(JSON.stringify({ streams: list, ...(Object.keys(errors).length ? { senzoErrors: errors } : {}) }))
    } catch (err) {
      log.error('stream handler', rawId, err?.stack || err)
      res.status(500).json({ streams: [], error: String(err?.message || err) })
    }
  }
  app.get('/stream/:type/:id.json', handleStream)
  app.get('/:cfg/stream/:type/:id.json', handleStream)

  // ------------------------------------------------------------- catalog ---
  const handleCatalog = async (req, res) => {
    const cfg = cfgOf(req)
    const catalogId = String(req.params.id || '').replace(/\.json$/i, '')
    const meta = catalogsFor().find(c => c.id === catalogId)
    if (!meta) return res.status(404).json({ metas: [], error: `unknown catalog ${catalogId}` })
    try {
      const provider = moduleFor(meta.provider)
      const metas = await provider.getCatalog(catalogId, req.senzoParams, cfg)
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'max-age=3600, public')
      res.end(JSON.stringify({ metas: metas || [] }))
    } catch (err) {
      log.error('catalog handler', catalogId, err?.message)
      res.status(500).json({ metas: [] })
    }
  }
  app.get('/catalog/:type/:id.json', handleCatalog)
  app.get('/:cfg/catalog/:type/:id.json', handleCatalog)

  // -------------------------------------------------------------- extras ---
  app.get('/configure', (req, res) => res.setHeader('Content-Type', 'text/html; charset=utf-8').send(configurePage(req)))
  app.get('/configure/', (req, res) => res.redirect(302, '/configure'))
  app.get('/', (req, res) => res.redirect('/configure'))
  // Probing every provider costs a real scrape (NovaHD's ping resolves a full
  // stream), so keep the result around for a minute and a half instead of
  // re-scraping on every healthcheck tick.
  let healthCache = { at: 0, value: null }
  const cachedHealth = async () => {
    if (healthCache.value && Date.now() - healthCache.at < 90_000) return healthCache.value
    const value = await health()
    healthCache = { at: Date.now(), value }
    return value
  }
  // Lightweight liveness/readiness endpoint for Render and container health checks.
  // Keep provider scrapes on /healthz so routine health checks do not trigger upstream work.
  app.get('/readyz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.json({ ok: true, name: 'senzo-plugin', version })
  })
  app.get('/healthz', async (req, res) => {
    let providers = {}
    try {
      providers = await cachedHealth()
    } catch (err) {
      log.warn('health check failed', err?.message)
    }
    const up = Object.values(providers).filter(p => p?.ok).length
    res.setHeader('Cache-Control', 'no-store')
    res.json({
      ok: true, // the process is serving; provider state is reported separately
      name: 'senzo-plugin',
      version,
      providersUp: `${up}/${Object.keys(providers).length}`,
      providers,
      defaults: describeConfig(buildConfig({}))
    })
  })
  app.get('/providers', (_req, res) => res.json(providerList()))
  attachProxyRoutes(app)

  app.use((_req, res) => res.status(404).json({ errors: [{ code: 'not_found', message: 'senzo-plugin: try /manifest.json, /configure, /readyz, /healthz, /providers' }] }))
  return app
}

function debugStream (cfg, ids, base) {
  return {
    name: 'Senzo debug',
    title: `imdb=${ids.imdb || '-'} tmdb=${ids.tmdb || '-'} ${ids.season ? `S${ids.season}E${ids.episode}` : ''} providers=${cfg.providers.join('/')} proxy=${cfg.useProxy}`,
    externalUrl: `${base}/healthz`,
    _meta: { provider: 'debug', kind: 'external' }
  }
}

export function start () {
  // .env is already loaded by ./env.js (imported first from index.js).
  setLogLevel(process.env.LOG_LEVEL)
  const boot = logger('boot')
  const server = createApp().listen(env.port, () => {
    const base = env.publicUrl || `http://127.0.0.1:${env.port}`
    boot.info(`senzo-plugin v${version} listening on ${base}`)
    boot.info(`manifest  ${base}/manifest.json`)
    boot.info(`configure ${base}/configure`)
    boot.info(`providers ${env.providers.join(' > ')}`)
  })
  const shutdown = sig => {
    boot.info(sig, 'shutting down')
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(1), 4000).unref()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  return server
}
