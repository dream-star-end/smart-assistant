import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSiteEdgeListener } from '../../transport/siteHttp.js'

test('edge listener exposes the bound address, handles bind errors and supports repeated close', async () => {
  const first = createSiteEdgeListener((_req, res) => res.end('site ready'))
  const second = createSiteEdgeListener((_req, res) => res.end('another site'))
  try {
    const bound = await first.listen('127.0.0.1', 0)
    assert.equal(bound.address, '127.0.0.1')
    assert.ok(bound.port > 0)
    assert.equal(first.server.listenerCount('error'), 0)
    await assert.rejects(second.listen(bound.address, bound.port), { code: 'EADDRINUSE' })
    assert.equal(second.server.listening, false)
    const response = await fetch(`http://${bound.address}:${bound.port}/`)
    assert.equal(await response.text(), 'site ready')
    await first.close()
    assert.equal(first.server.listening, false)
  } finally {
    await second.close()
    await first.close()
  }
})
