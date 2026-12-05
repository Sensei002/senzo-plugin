// Provider orchestration: fan out to enabled providers, apply timeouts,
// merge/normalise results.
import { logger } from './log.js'
import { env } from './config.js'
import * as novahd from './providers/novahd.js'
import * as hollymoviehd from './providers/hollymoviehd.js'
import * as flexplay from './providers/flexplay.js'

const log = logger('registry')

const REGISTRY = new Map(Object.entries({ novahd, hollymoviehd, flexplay }))

/** Wrap a provider call so a slow/broken site never sinks the whole response. */
function withTimeout (promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out`), { timeout: true })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export function list () {
  return [...REGISTRY.keys()].map(id => ({ id, ...(REGISTRY.get(id).info ? REGISTRY.get(id).info() : {}) }))
}

export function catalogsFor (providerId) {
  const ids = providerId ? [providerId] : [...REGISTRY.keys()]
  const out = []
  for (const pid of ids) {
    for (const c of REGISTRY.get(pid)?.catalogs || []) out.push({ ...c, provider: pid })
  }
  return out
}

export function moduleFor (providerId) {
  const mod = REGISTRY.get(providerId)
  if (!mod) throw new Error(`unknown provider ${providerId}`)
  return mod
}

export function supports (providerId, type) {
  const info = REGISTRY.get(providerId)?.info?.()
  return !info?.supports || info.supports.includes(type)
}

/**
 * @returns {Promise<{streams: object[], subtitles: object[], errors: object{}}>}
 */
export async function getStreamsFor (providerIds, type, ids, opts, cfg) {
  const all = { streams: [], subtitles: [], errors: {} }
  const active = providerIds.filter(pid => REGISTRY.has(pid) && supports(pid, type))
  if (!active.length) return all

  const results = await Promise.allSettled(active.map(pid => {
    const provider = REGISTRY.get(pid)
    return withTimeout(
      provider.getStreams(type, ids, opts, cfg, { name: opts.name, extras: opts.extras }),
      cfg.providerTimeout + 4000,
      pid
    ).then(r => ({ pid, ...normalize(r) })).catch(err => {
      all.errors[pid] = err?.timeout ? 'timeout' : (err?.message || String(err))
      if (!err?.timeout) log.warn(pid, 'failed:', err?.message)
      return { pid, streams: [] }
    })
  }))

  for (const res of results) {
    if (res.status !== 'fulfilled') continue
    const { pid, streams, subtitles } = res.value
    const list = streams || []
    all.streams.push(...list)
    // "no streams" is a diagnosis, not a non-event: without this an addon that
    // resolved nothing looks exactly like one that was never installed.
    if (!list.length && !all.errors[pid]) all.errors[pid] = 'no streams'
    if (subtitles?.length && !all.subtitles.length) {
      all.subtitles = subtitles.map(x => typeof x === 'string' ? { url: x } : x)
    }
    log.debug(pid, '->', list.length, 'streams')
  }
  return all
}

function normalize (value) {
  if (Array.isArray(value)) return { streams: value, subtitles: [] }
  return { streams: value?.streams || [], subtitles: value?.subtitles || [] }
}

/** Provider health, used by /healthz and the config page. */
export async function health (providerIds = env.providers) {
  const out = {}
  await Promise.all(providerIds.map(async pid => {
    const p = REGISTRY.get(pid)
    if (!p) return
    try {
      out[pid] = p.ping ? await withTimeout(p.ping({ ...env, providerTimeout: 8000 }), 12000, pid) : { ok: true, note: 'no ping' }
    } catch (err) {
      out[pid] = { ok: false, error: err?.message }
    }
  }))
  return out
}

export { REGISTRY }
