// Optional Cloudflare helper: talks to a self-hosted FlareSolverr session and
// hands back the cookies + user agent that passed the "Just a moment" challenge.
//
//   docker run -d --name flaresolverr -p 8191:8191 ghcr.io/flaresolverr/flaresolverr:latest
//   SENZO_CF_SOLVER=http://127.0.0.1:8191/v1
import { logger } from '../log.js'
import { getJson, request } from './http.js'

const log = logger('cfsolver')
const sessions = new Map()

export function isConfigured (url) {
  return !!url && /\/v\d+$/.test(String(url))
}

async function createSession (solver, name) {
  try {
    const res = await request(solver, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd: 'sessions.create', session: name }),
      timeout: 70000,
      retries: 0,
      accept: 'json'
    })
    return res.json?.status === 'ok' || res.json?.session === name
  } catch (err) {
    log.warn('session create failed', err?.message)
    return false
  }
}

/**
 * @returns {Promise<{cookies:string, ua:string, html?:string}|null>}
 */
export async function solve (solver, url, { session = 'senzo' } = {}) {
  if (!isConfigured(solver)) return null
  if (!sessions.has(session)) sessions.set(session, await createSession(solver, session))

  try {
    const res = await request(solver, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd: 'request.get', url, maxTimeout: 60000, session }),
      timeout: 75000,
      retries: 0,
      accept: 'json'
    })
    const sol = res.json?.solution
    if (!sol) return null
    const cookies = (sol.cookies || [])
      .filter(c => c && c.name)
      .map(c => `${c.name}=${c.value}`)
      .join('; ')
    sessions.set(session, true)
    return { cookies, ua: sol.userAgent || '', html: sol.response }
  } catch (err) {
    log.warn('solve failed for', url, err?.message)
    sessions.delete(session)
    return null
  }
}

/** Cheap reachability probe used by /healthz. */
export async function ping (solver) {
  if (!isConfigured(solver)) return { ok: false, error: 'not configured' }
  try {
    const info = await getJson(String(solver).replace(/\/v\d+.*$/, '/'), { timeout: 5000, retries: 0, accept: 'json' })
    return { ok: true, version: info?.version || info?.name || 'flaresolverr' }
  } catch (err) {
    return { ok: false, error: err?.message }
  }
}
