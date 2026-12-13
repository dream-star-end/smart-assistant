import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { RemoteLaneRequest } from '@openclaude/gateway/cc5-container-runtime'
import { REMOTE_DRIVER_BACKEND } from '@openclaude/protocol'
import { RemoteReleaseDrainCoordinator } from '../account-pool/remotePool/drainGate.js'
import { createRemoteRelayClient, createRemoteRelayPeerClient } from '../agent-sandbox/remoteRelayClient.js'
import { createRemoteRelayRpcServer, type RemoteRelayRuntimeLike } from '../remoteRelay/server.js'

const secret = 'test-only-relay-admission-0123456789abcdef'
const code = 'REMOTE_POOL_DRAINING_RETRY_LATER'
const operationId = '11111111-1111-4111-8111-111111111111'
const lane: RemoteLaneRequest = {
  uid: 3, containerDbId: '101', sessionKey: 'agent:main:swarm:dm:member',
  slotGroupSessionKey: 'agent:main:webchat:dm:parent', engine: 'codex',
  canonicalModel: 'gpt-6-remote', systemPromptSha256: 'a'.repeat(64),
  allowStickyFailover: true,
}

test('OCV5-1254: active socket flip and slow idle release admit the same swarm lane exactly once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-admit-'))
  const active = join(dir, 'active.sock')
  const common = {
    secret,
    pool: () => ({ async query<R>() { return { rows: [{ cnt: '0' }] as unknown as R[] } } }),
  }
  const unused = async (): Promise<never> => { throw new Error('unexpected RPC') }
  const base = {
    prepare: unused, bindCreated: unused, activate: unused, release: unused,
    releaseChat: unused, releaseSessionKey: unused, ensureLane: unused,
  } satisfies RemoteRelayRuntimeLike
  let checks = 0
  let placements = 0
  const old = await createRemoteRelayRpcServer({
    ...common, slot: 'A', instanceId: 'old', socketPath: join(dir, 'a.sock'),
    drainGate: new RemoteReleaseDrainCoordinator(),
    runtime: {
      ...base,
      async releaseSessionIfIdle(key, opts) {
        assert.equal(key, lane.sessionKey)
        assert.equal(opts?.operationId, operationId)
        if (++checks === 1) return { status: 'busy' }
        // The previous 3s peer deadline fired before the stop proof arrived.
        await delay(3150)
        return { status: 'released' }
      },
    },
  })
  t.after(async () => { await old.close(); rmSync(dir, { recursive: true, force: true }) })
  const peer = createRemoteRelayPeerClient({ socketPath: old.socketPath, secret })
  const requests: RemoteLaneRequest[] = []
  const next = await createRemoteRelayRpcServer({
    ...common, slot: 'B', instanceId: 'new', socketPath: join(dir, 'b.sock'),
    drainGate: new RemoteReleaseDrainCoordinator(),
    runtime: {
      ...base,
      async ensureLane(req) {
        requests.push(req)
        const proof = await peer.releaseSessionIfIdle(req.sessionKey, { operationId })
        if (proof?.status !== 'released') throw new Error(code)
        placements++
        return {
          kind: REMOTE_DRIVER_BACKEND, version: 4, engineId: 'codex-app-server',
          driverId: 'codex-v4', driverVersion: '4.1.0', authorityEngine: 'codex',
          operationId: '22222222-2222-4222-8222-222222222222', sessionKey: req.sessionKey,
          generation: '2', profileId: 'prof-1', authEpoch: 'epoch-1',
        }
      },
    },
  })
  t.after(() => next.close())
  symlinkSync(old.socketPath, active)
  old.beginDrain()
  old.server.once('request', (_req, res) => {
    res.once('finish', () => {
      assert.equal(res.statusCode, 503)
      symlinkSync(next.socketPath, active + '.new')
      renameSync(active + '.new', active)
    })
  })
  const backend = await createRemoteRelayClient({ socketPath: active, secret }).ensureLane(lane)
  assert.equal(backend.sessionKey, lane.sessionKey)
  assert.deepEqual(requests, [lane, lane])
  assert.equal(checks, 2)
  assert.equal(placements, 1)
})

test('OCV5-1254: only explicit pre-admission drain refusals can start another ensure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-refusal-'))
  const socketPath = join(dir, 'relay.sock')
  let calls = 0
  let status = 503
  let body: unknown = {}
  const srv = createServer((req, res) => {
    calls++
    req.resume()
    res.writeHead(status).end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => srv.listen(socketPath, resolve))
  t.after(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  })
  const client = createRemoteRelayClient({ socketPath, secret })
  for (const [http, payload] of [
    [503, { ok: false, error: { message: code } }],
    [503, { ok: false, error: { code: 'REMOTE_LANE_UNAVAILABLE' } }],
    [503, { ok: false, error: { code }, result: {} }],
    [500, { ok: false, error: { code } }],
    [503, { error: { code } }],
  ] as const) {
    calls = 0
    status = http
    body = payload
    await assert.rejects(client.ensureLane(lane))
    assert.equal(calls, 1)
  }
  calls = 0
  body = { ok: false, error: { code } }
  await assert.rejects(client.releaseChat(3, 'member'), { code })
  assert.equal(calls, 1)
  calls = 0
  const short = createRemoteRelayClient({ socketPath, secret, requestTimeoutMs: 120 })
  await assert.rejects(short.ensureLane(lane), { code, relayAdmissionHandled: true })
  assert.equal(calls, 1)
})
