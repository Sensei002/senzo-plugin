// Tiny leveled logger + .env loader (no dependencies, Node 18+).
import fs from 'node:fs'
import path from 'node:path'

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 }
let threshold = LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? 2

function stamp () {
  return new Date().toISOString().slice(11, 23)
}

function emit (level, scope, args) {
  if ((LEVELS[level] ?? 2) > threshold) return
  const head = `${stamp()} ${level.toUpperCase().padEnd(5)} [${scope}]`
  // eslint-disable-next-line no-console
  console[level === 'debug' ? 'log' : level](head, ...args)
}

export function logger (scope) {
  return {
    error: (...a) => emit('error', scope, a),
    warn: (...a) => emit('warn', scope, a),
    info: (...a) => emit('info', scope, a),
    debug: (...a) => emit('debug', scope, a)
  }
}

export function setLogLevel (level) {
  if (typeof level === 'string' && level in LEVELS) threshold = LEVELS[level.toLowerCase()]
}

/**
 * Minimal `KEY=value` .env reader. Never overwrites real environment variables,
 * ignores comments/blanks, strips surrounding quotes. Returns how many keys were added.
 */
export function loadDotEnv (file = '.env') {
  let added = 0
  try {
    const abs = path.isAbsolute(file) ? file : path.join(process.cwd(), file)
    if (!fs.existsSync(abs)) return 0
    for (const raw of fs.readFileSync(abs, 'utf8').split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq < 1) continue
      const key = line.slice(0, eq).trim()
      let value = line.slice(eq + 1).trim()
      if (/^(".*"|'.*')$/s.test(value)) value = value.slice(1, -1)
      if (key && !(key in process.env)) {
        process.env[key] = value
        added++
      }
    }
  } catch (err) {
    emit('warn', 'env', 'could not read', file, err?.message)
  }
  if (added) setLogLevel(process.env.LOG_LEVEL)
  return added
}
