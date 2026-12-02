// Memory cache with TTL + LRU cap and single-flight de-duplication.
const NULL = Symbol('null')
// Good enough for a self-hosted addon; swap for Redis later if you cluster it.
import { logger } from '../log.js'

const log = logger('cache')

class TtlCache {
  constructor ({ max = 800, ttl = 6 * 60 * 60 * 1000 } = {}) {
    this.map = new Map()
    this.max = max
    this.defaultTtl = ttl
    this.inflight = new Map()
    this.stats = { hits: 0, misses: 0, stale: 0 }
  }

  get (key) {
    const entry = this.map.get(key)
    if (!entry) {
      this.stats.misses++
      return undefined
    }
    if (entry.expires <= Date.now()) {
      this.map.delete(key)
      this.stats.stale++
      return undefined
    }
    // refresh recency
    this.map.delete(key)
    this.map.set(key, entry)
    this.stats.hits++
    return entry.value === NULL ? null : entry.value
  }

  set (key, value, ttl = this.defaultTtl) {
    if (!ttl || ttl <= 0) return value
    this.map.set(key, { value, expires: Date.now() + ttl })
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value)
    return value
  }

  /**
   * Return cached value, else run `fn` exactly once even when many requests
   * ask for the same key at the same time.
   */
  async wrap (key, fn, ttl) {
    const hit = this.get(key)
    if (hit !== undefined) return hit
    if (this.inflight.has(key)) return this.inflight.get(key)
    const p = (async () => {
      try {
        const value = await fn()
        // cache null too: negative id-mapping lookups are common and expensive
        if (value !== undefined) this.set(key, value === null ? NULL : value, ttl)
        return value
      } finally {
        this.inflight.delete(key)
      }
    })()
    this.inflight.set(key, p)
    return p
  }

  prune () {
    const now = Date.now()
    let n = 0
    for (const [k, v] of this.map) if (v.expires <= now) { this.map.delete(k); n++ }
    return n
  }
}

export const streamCache = new TtlCache({ max: 1500, ttl: 6 * 60 * 60 * 1000 })
export const catalogCache = new TtlCache({ max: 400, ttl: 60 * 60 * 1000 })
export const idCache = new TtlCache({ max: 4000, ttl: 7 * 24 * 60 * 60 * 1000 })
export const embedCache = new TtlCache({ max: 900, ttl: 30 * 60 * 1000 })

setInterval(() => {
  const removed = streamCache.prune() + idCache.prune() + embedCache.prune()
  if (removed > 50) log.debug('pruned', removed, 'entries', JSON.stringify(streamCache.stats))
}, 5 * 60 * 1000).unref?.()

export { TtlCache }
