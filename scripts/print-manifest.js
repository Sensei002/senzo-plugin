// Prints the manifest that the running (or about-to-run) addon serves.
//   node scripts/print-manifest.js | pbcopy
import { createRequire } from 'node:module'
import { buildConfig, env } from '../src/config.js'
import { catalogsFor } from '../src/registry.js'
import { version } from '../src/version.js'

const require = createRequire(import.meta.url)
const cfg = buildConfig({})

const manifest = {
  id: `community.senzo-plugin.${cfg.providers.join('.')}`,
  version,
  name: 'Senzo Plugin',
  description: `Direct streams from: ${cfg.providers.join(', ')}`,
  transportInterface: 'http',
  resources: ['stream', 'catalog'],
  types: ['movie', 'series'],
  idPrefixes: ['tt', 'tmdb', 'tmdbid', 'kitsu'],
  catalogs: catalogsFor(),
  behaviorHints: { configurable: true, configurationRequired: false }
}

console.log(JSON.stringify(manifest, null, 2))
console.error(`# base url: ${env.publicUrl || `http://localhost:${env.port}`}`)
