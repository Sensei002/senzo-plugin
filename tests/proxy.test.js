import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { attachProxyRoutes } from '../src/routes/proxy.js'
import { sign } from '../src/lib/sign.js'

async function withProxyServer (fn) {
  const app = express()
  attachProxyRoutes(app)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  try {
    await fn('http://127.0.0.1:' + address.port)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

test('proxy requires a valid signature even for formerly exempt provider hosts', async () => {
  await withProxyServer(async base => {
    for (const target of [
      'https://novahd.cc/media/index.m3u8',
      'https://account.workers.dev/media/index.m3u8',
      'https://example.com/media/index.m3u8'
    ]) {
      const response = await fetch(base + '/proxy?u=' + encodeURIComponent(target))
      assert.equal(response.status, 403, target)
      assert.deepEqual(await response.json(), { error: 'bad signature' })
    }
  })
})

test('a correctly signed request still cannot reach a private IP destination', async () => {
  await withProxyServer(async base => {
    const target = 'http://127.0.0.1/'
    const signature = sign(target, null)
    const query = new URLSearchParams({ u: target, s: signature })
    const response = await fetch(base + '/proxy?' + query)
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: 'upstream target rejected' })
  })
})
