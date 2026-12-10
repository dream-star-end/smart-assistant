import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, describe, test } from 'node:test'
import {
  CUTOVER_FENCE_PATH,
  CutoverAdmissionFence,
  DEFAULT_CUTOVER_FENCE_MAX_TTL_MS,
  createInternalCutoverFenceHandler,
} from '../http/routes/internalCutoverFence.js'

describe('CutoverAdmissionFence', () => {
  test('clamps TTL to maxTtlMs (45s) and fails open on expiry', () => {
    let clock = 1_000_000
    const fence = new CutoverAdmissionFence({ now: () => clock })
    assert.equal(fence.maxTtlMs, DEFAULT_CUTOVER_FENCE_MAX_TTL_MS)
    assert.equal(fence.isBlocked(), false)

    const state = fence.engage({ ttlMs: 120_000, reason: 'deploy-flip', owner: 'deploy-v5' })
    assert.equal(state.engaged, true)
    assert.equal(state.remainingMs, 45_000)
    assert.equal(fence.isBlocked(), true)

    clock += 44_999
    assert.equal(fence.isBlocked(), true)
    assert.equal(fence.getState().remainingMs, 1)

    clock += 1
    assert.equal(fence.isBlocked(), false)
    const expired = fence.getState()
    assert.equal(expired.engaged, false)
    assert.equal(expired.autoExpired, true)
    assert.equal(expired.remainingMs, 0)
  })

  test('explicit release clears the fence immediately', () => {
    const clock = 5_000
    const fence = new CutoverAdmissionFence({ now: () => clock })
    fence.engage({ ttlMs: 20_000 })
    assert.equal(fence.isBlocked(), true)

    const released = fence.release()
    assert.equal(released.engaged, false)
    assert.equal(released.autoExpired, false)
    assert.equal(fence.isBlocked(), false)
  })
})

describe('createInternalCutoverFenceHandler', () => {
  const servers: Array<ReturnType<typeof createServer>> = []

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
  })

  async function startTestServer(token: string, fence = new CutoverAdmissionFence()) {
    const handler = createInternalCutoverFenceHandler({ fence, token })
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const handled = await handler(req, res)
      if (!handled) {
        res.statusCode = 404
        res.end('not found')
      }
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    return { baseUrl: `http://127.0.0.1:${addr.port}`, fence }
  }

  test('requires valid token and supports GET / POST engage / DELETE release', async () => {
    const { baseUrl, fence } = await startTestServer('secret-fence-token')

    const unauth = await fetch(`${baseUrl}${CUTOVER_FENCE_PATH}`)
    assert.equal(unauth.status, 401)

    const wrongToken = await fetch(`${baseUrl}${CUTOVER_FENCE_PATH}`, {
      headers: { Authorization: 'Bearer wrong' },
    })
    assert.equal(wrongToken.status, 401)

    const postEngage = await fetch(`${baseUrl}${CUTOVER_FENCE_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-cutover-fence-token': 'secret-fence-token',
      },
      body: JSON.stringify({ action: 'engage', ttlMs: 15_000, reason: 'pre-drain' }),
    })
    assert.equal(postEngage.status, 200)
    const engagedBody = (await postEngage.json()) as { engaged: boolean; reason: string }
    assert.equal(engagedBody.engaged, true)
    assert.equal(engagedBody.reason, 'pre-drain')
    assert.equal(fence.isBlocked(), true)

    const getRes = await fetch(`${baseUrl}${CUTOVER_FENCE_PATH}`, {
      headers: { Authorization: 'Bearer secret-fence-token' },
    })
    assert.equal(getRes.status, 200)
    assert.equal(((await getRes.json()) as { engaged: boolean }).engaged, true)

    const delRes = await fetch(`${baseUrl}${CUTOVER_FENCE_PATH}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer secret-fence-token' },
    })
    assert.equal(delRes.status, 200)
    assert.equal(((await delRes.json()) as { engaged: boolean }).engaged, false)
    assert.equal(fence.isBlocked(), false)
  })

  test('rejects non-loopback requests with 403', async () => {
    const fence = new CutoverAdmissionFence()
    const handler = createInternalCutoverFenceHandler({ fence, token: 'secret' })
    let statusCode = 0
    let body = ''
    const fakeReq = {
      url: CUTOVER_FENCE_PATH,
      method: 'GET',
      headers: { 'x-cutover-fence-token': 'secret' },
      socket: { remoteAddress: '10.0.0.42' },
    } as unknown as IncomingMessage
    const fakeRes = {
      statusCode: 200,
      setHeader() {},
      end(this: { statusCode: number }, chunk?: string) {
        statusCode = this.statusCode
        body = String(chunk ?? '')
      },
    } as unknown as ServerResponse

    const handled = await handler(fakeReq, fakeRes)
    assert.equal(handled, true)
    assert.equal(statusCode, 403)
    assert.match(body, /forbidden_non_loopback/)
  })
})
