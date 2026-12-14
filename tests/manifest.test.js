import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'))

test('manifest has a valid repository version and scraper list', () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
  assert.ok(Array.isArray(manifest.scrapers))
  assert.ok(manifest.scrapers.length > 0)
})

test('every scraper has unique metadata and an in-repository provider file', () => {
  const ids = new Set()
  const providerRoot = path.resolve(root, 'providers') + path.sep

  for (const scraper of manifest.scrapers) {
    assert.ok(scraper.id && /^[a-z0-9-]+$/.test(scraper.id), 'invalid scraper id')
    assert.equal(ids.has(scraper.id), false, 'duplicate scraper id: ' + scraper.id)
    ids.add(scraper.id)

    assert.ok(scraper.name, scraper.id + ' is missing a name')
    assert.match(scraper.version, /^\d+\.\d+\.\d+$/, scraper.id + ' has an invalid version')
    assert.equal(typeof scraper.enabled, 'boolean', scraper.id + ' must declare enabled')
    assert.ok(Array.isArray(scraper.supportedTypes), scraper.id + ' must declare supportedTypes')
    assert.ok(scraper.supportedTypes.length > 0, scraper.id + ' has no supported media types')
    assert.ok(scraper.supportedTypes.every(type => ['movie', 'tv'].includes(type)), scraper.id + ' has an unknown media type')

    const file = path.resolve(root, scraper.filename || '')
    assert.ok(file.startsWith(providerRoot), scraper.id + ' points outside providers/')
    assert.ok(fs.statSync(file).isFile(), scraper.id + ' provider file is missing')
  }
})

test('all currently declared providers are represented in the manifest', () => {
  const files = fs.readdirSync(path.join(root, 'providers')).filter(file => file.endsWith('.js'))
  const declared = new Set(manifest.scrapers.map(scraper => path.basename(scraper.filename)))
  for (const file of files) assert.ok(declared.has(file), file + ' is not registered in manifest.json')
})
