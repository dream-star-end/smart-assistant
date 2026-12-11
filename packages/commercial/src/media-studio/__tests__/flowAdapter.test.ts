import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import type { Pool, PoolClient } from 'pg'

import { signAccess } from '../../auth/jwt.js'
import { dispatchStudioRoute } from '../http.js'
import { StudioStore } from '../store.js'
import { FlowBridgeHub, deterministicFlowJobId } from '../../flow/hub.js'
import { estimateFlowJobQuote, resolveFlowPricingConfig, sha256Hex } from '../../flow/protocol.js'
import { dispatchRequest } from '../orchestrator/advance.js'
import { estimatePlan } from '../orchestrator/execute.js'
import type { BuiltinAdapterDeps } from '../providers/adapters/deps.js'
import { flowImageAdapter, flowVideoAdapter } from '../providers/adapters/flow.js'
import { type AdapterFactory, createProviderRegistry } from '../providers/registry.js'
import type { MediaRunContext } from '../providers/types.js'

const user = { id: '247' }
const context: MediaRunContext = {
  userId: 247n,
  execRequestId: 'studio:test',
  maxCostCredits: 100n,
  signal: new AbortController().signal,
  readInput: async () => Buffer.from('89504e470d0a1a0a', 'hex'),
}

// Exercise the real hub, wire messages, owner-scoped fileFor and long polling; only its DB and
// external bridge peer are stand-ins. No credentials, network access or real charges.
function bridge(root = '') {
  const pricing = resolveFlowPricingConfig()
  const settlements: string[] = []
  const hub = new FlowBridgeHub({
    stateRoot: root,
    allowedUids: new Set([user.id]),
    concurrency: 1,
    queueMax: 2,
    queueWaitMs: 10_000,
    userInflightMax: 1,
    orphanGraceMs: 5000,
    quotas: { imagePerHour: 10, imagePerDay: 10, videoPerHour: 10, videoPerDay: 10 },
    store: {
      findJob: async () => null,
      countRecent: async () => ({ hour: 0, day: 0 }),
      openCredits: async () => 0n,
      insertJob: async () => {},
      finishJob: async () => {},
      touchCredential: async () => {},
      markDispatched: async () => {},
      markRunning: async () => {},
      failOrphans: async () => 0,
      findCredential: async () => null,
    },
    billing: {
      pricing,
      quote: (input) => estimateFlowJobQuote(input, pricing),
      ensureBalance: async () => {},
      async settle(input) {
        settlements.push(input.jobId)
        return {
          flowCredits: 5,
          costCredits: 50n,
          debitedCredits: 40n,
          clamped: true,
          ledgerId: 1n,
        }
      },
      outcome: async () => {
        throw new Error('unexpected outcome lookup')
      },
    },
  })
  return {
    hub,
    settlements,
    online: () => hub.hello({ credentialId: 'test', bridgeVersion: '1', hostnameHash: null }),
  }
}

const other: AdapterFactory<BuiltinAdapterDeps> = {
  adapter: 'other',
  kind: 'video',
  label: 'Other',
  models: () => [{ id: 'other-default', label: 'Other', ops: ['video.from_image'] }],
  create: () => ({
    status: () => null,
    estimateMaxCost: () => 7n,
    chargedFor: async () => 0n,
    run: async () => {
      throw new Error('not used')
    },
  }),
}

function registry(hub: FlowBridgeHub, pool?: Pool) {
  return createProviderRegistry({
    entries: [other, flowVideoAdapter, flowImageAdapter].map((f, i) => ({
      id: f.adapter,
      adapter: f.adapter,
      enabled: true,
      priority: i,
    })),
    factories: [other, flowVideoAdapter, flowImageAdapter],
    deps: { flowHub: hub, pool },
    warn: (msg) => assert.fail(msg),
  })
}

it('quotes both image models, per-second clips and the Veo ceiling; plans use individual shot durations', async () => {
  const { hub, online } = bridge()
  await online()
  const r = registry(hub)
  const img = r.get('flow-image')!
  for (const model of ['nano3', 'nano-pro']) {
    assert.equal(img.estimateMaxCost({ op: 'image.generate', model }), 10n)
  }
  const video = r.get('flow-video')!
  assert.equal(video.affinity(), null)
  const catalog = r.describe(user).kinds.flatMap((k) => k.providers)
  assert.deepEqual(catalog.find((p) => p.id === 'flow-video')!.models[0]!.pricing, {
    mode: 'per_second',
    creditsPerSec: 30,
    minSec: 3,
    maxSec: 15,
  })
  for (const [sec, credits] of [
    [2, 90],
    [6.1, 210],
    [15, 450],
    [16, 450],
  ] as const)
    assert.equal(
      video.estimateMaxCost({ op: 'video.from_image', durationSec: sec }),
      BigInt(credits),
    )
  const plan = {
    title: 'Test',
    narration: null,
    music: null,
    bible: [],
    shots: [3, 8].map((durationSec) => ({
      title: 'Shot',
      framing: 'Wide',
      action: 'Run',
      durationSec,
    })),
  }
  const settings = {
    imageProvider: 'flow-image',
    imageModel: 'nano-pro',
    videoProvider: 'flow-video',
  }
  assert.equal(estimatePlan(plan, r, user, '16:9', settings), 20n + 330n)
  assert.equal(
    estimatePlan(plan, r, user, '16:9', { ...settings, videoModel: 'veo-lite' }),
    20n + 200n,
  )
})

it('returns the actual clamped debit and bytes, and reuses the deterministic job on replay', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-flow-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { hub, settlements, online } = bridge(dir)
  const { session_id } = await online()
  const id = deterministicFlowJobId(context.execRequestId)
  const pool = {
    async query(sql: string, params: unknown[]) {
      assert.match(sql, /FROM credit_ledger/)
      assert.deepEqual(params, ['flow_media_job', [id]])
      return { rows: [{ debited: '40' }] }
    },
  } as unknown as Pool
  const p = registry(hub, pool).get('flow-video')!
  const req = {
    op: 'video.from_image',
    model: 'veo-lite',
    prompt: 'Pan',
    durationSec: 10,
    inputs: [{ role: 'first_frame', blobSha: 'frame' }],
  } as const
  const run = () => p.run(context, { ...req, inputs: [...req.inputs] })
  const [result] = await Promise.all([
    run(),
    (async () => {
      const job = await hub.poll(session_id, 1000)
      assert.ok(job)
      assert.equal(job.job_id, id)
      assert.equal(job.mode, 'i2v')
      assert.equal(job.source_refs[0]?.role, 'initial_frame')
      assert.equal(job.duration_sec, 8)
      await hub.heartbeat(id, job.job_nonce, session_id)
      const bytes = Buffer.from('0000001866747970', 'hex')
      const sha256 = sha256Hex(bytes)
      await hub.putChunk(id, job.job_nonce, session_id, 0, 0, bytes, sha256)
      await hub.result(id, session_id, {
        ok: true,
        job_nonce: job.job_nonce,
        flow_credits: 5,
        files: [{ idx: 0, chunks: 1, mime: 'video/mp4', bytes: bytes.length, sha256 }],
      })
    })(),
  ])
  assert.deepEqual(result.outputs, [
    { bytes: Buffer.from('0000001866747970', 'hex'), mime: 'video/mp4', durationMs: 8000 },
  ])
  assert.equal(result.costCredits, 40n)
  assert.equal(result.charged, true)
  assert.deepEqual(result.providerRef, { table: 'flow_media_jobs', id })
  const replay = await run()
  assert.equal(replay.charged, false)
  assert.equal(replay.costCredits, await p.chargedFor(context.userId, context.execRequestId))
  assert.deepEqual(settlements, [id])
})

it('exposes an offline bridge as retryable and a disallowed account as disabled', async () => {
  const p = registry(bridge().hub).get('flow-image')!
  assert.deepEqual(p.status(user), { state: 'offline', reason: 'BRIDGE_OFFLINE' })
  assert.deepEqual(p.status({ id: '99' }), { state: 'disabled', reason: 'NOT_ALLOWED_FOR_USER' })
  await assert.rejects(p.run(context, { op: 'image.generate', prompt: 'Draw' }), {
    code: 'FLOW_BRIDGE_OFFLINE',
    retryable: true,
  })
})

it('freezes and reserves the selected model, or the compatible fallback default after failure', async () => {
  const { hub, online } = bridge()
  await online()
  const providers = registry(hub)
  const d = { ownerKind: 'shot_video', ownerId: 'shot', op: 'video.from_image' } as const
  for (const fallback of [false, true]) {
    const expected = fallback ? ['other', 'other-default', '7'] : ['flow-video', 'veo-lite', '100']
    let queued = false
    const client = {
      async query(sql: string, args: unknown[]) {
        if (sql.includes('SET reserved_credits')) assert.equal(args[1], expected[2])
        if (sql.includes('INSERT INTO studio_takes'))
          assert.deepEqual(args.slice(5, 7), expected.slice(0, 2))
        if (sql.includes('INSERT INTO studio_tasks')) {
          const task = JSON.parse(String(args[3]))
          assert.deepEqual([task.providerId, task.request.model, args[8]], expected)
          queued = true
        }
        return { rows: [{ next: 1 }], rowCount: 1 }
      },
    } as unknown as PoolClient
    const settings = { videoProvider: 'flow-video', videoModel: 'veo-lite' }
    assert.equal(
      await dispatchRequest(
        client,
        { providers, pool: {} as Pool },
        { id: 'project', userId: user.id, settings },
        { ...d, exclude: fallback ? ['flow-video'] : [] },
        { op: d.op, durationSec: 5, ...(fallback ? { model: 'veo-lite' } : {}) },
      ),
      'queued',
    )
    assert.ok(queued)
  }
})

it('binds whitelisted POST/PATCH selections, distinguishing omission from an explicit clear', async () => {
  const jwtSecret = randomBytes(32)
  const { token } = await signAccess({ sub: user.id, role: 'user' }, jwtSecret)
  const id = randomUUID()
  const writes: unknown[] = []
  const store = new StudioStore({
    connect: async () => ({
      release() {},
      async query(sql: string, args: unknown[]) {
        if (sql.includes('INSERT INTO studio_projects')) writes.push(JSON.parse(String(args[8])))
        if (sql.includes('UPDATE studio_projects SET'))
          writes.push([args[8], JSON.parse(String(args[9]))])
        return { rows: [{ id, n: '0', status: 'draft', rev: 1, spent: '0', reserved: '0' }] }
      },
    }),
  } as unknown as Pool)
  const send = async (method: 'PATCH' | 'POST', body: unknown) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method,
      url: '/api/studio/projects' + (method === 'PATCH' ? '/' + id : ''),
      headers: { authorization: 'Bearer ' + token },
    })
    await dispatchStudioRoute(
      req as unknown as IncomingMessage,
      { setHeader() {}, end() {} } as unknown as ServerResponse,
      {} as never,
      {
        jwtSecret,
        studio: { store, blobs: {} as never, access: { enabled: true, allows: () => true } },
      },
    )
  }
  const selections = {
    imageProvider: 'flow-image',
    imageModel: 'nano-pro',
    videoProvider: 'flow-video',
    videoModel: 'veo-lite',
  }
  await send('POST', { settings: { ...selections, resumeTo: 'running' } })
  await send('PATCH', { expectedRev: 1, imageModel: 'nano3', settings: { videoModel: null } })
  await assert.rejects(send('PATCH', { expectedRev: 1, settings: { videoProvider: [] } }), {
    code: 'BAD_REQUEST',
  })
  assert.deepEqual(writes, [selections, [['videoModel'], { imageModel: 'nano3' }]])
})
