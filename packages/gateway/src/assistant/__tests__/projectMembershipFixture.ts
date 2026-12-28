import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { TestContext } from 'node:test'
import { PROJECT_CONTEXT_PATH } from '@openclaude/protocol'

/** Real loopback transport: no ambient user, master, session or project. */
export async function membershipServer(t: TestContext, peer: string, proof: unknown) {
  const state = { calls: 0, redirect: false }
  const server = createServer(async (req, res) => {
    state.calls++
    assert.equal(req.method, 'GET')
    assert.equal(req.url, `${PROJECT_CONTEXT_PATH}?sessionId=${peer}`)
    assert.equal(req.headers.authorization, 'Bearer fixture-only')
    for await (const part of req) assert.equal(part.length, 0)
    if (state.redirect) res.writeHead(307, { location: '/must-not-follow' })
    res.end(JSON.stringify(proof))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const vars = {
    OC_USER_ID: '3', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
    OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${address.port}`,
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture-only',
  }
  for (const [key, value] of Object.entries(vars)) {
    const saved = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (saved === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = saved
    })
  }
  return state
}
