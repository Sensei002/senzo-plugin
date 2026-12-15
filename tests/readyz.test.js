import test from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../src/server.js'

test('readyz reports process readiness without scraping upstream providers', async () => {
  const app = createApp()
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  try {
    const response = await fetch('http://127.0.0.1:' + address.port + '/readyz')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.name, 'senzo-plugin')
    assert.equal(typeof body.version, 'string')
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
