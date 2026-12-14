import test from 'node:test'
import assert from 'node:assert/strict'
import { buildConfig, env } from '../src/config.js'

test('per-request novabase cannot change the operator-configured origin', () => {
  const original = env.novahd.base
  env.novahd.base = 'https://novahd.cc'
  try {
    assert.equal(buildConfig({ novabase: 'https://attacker.example' }).novahd.base, 'https://novahd.cc')
    assert.equal(buildConfig({ novabase: 'http://127.0.0.1' }).novahd.base, 'https://novahd.cc')
    assert.equal(buildConfig({ novabase: 'https://user:pass@novahd.cc' }).novahd.base, 'https://novahd.cc')
    assert.equal(buildConfig({ novabase: 'https://novahd.cc/alternate-api/' }).novahd.base, 'https://novahd.cc/alternate-api')
  } finally {
    env.novahd.base = original
  }
})
