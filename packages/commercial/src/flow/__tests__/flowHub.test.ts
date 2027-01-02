import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { Pool } from 'pg'

import type { CommercialConfig } from '../../config.js'
import { createLeaderBundle } from '../../deploy/leaderBundle.js'
import { FLOW_DEFAULT_ORPHAN_GRACE_SEC, createFlowFromConfig } from '../assemble.js'
import type { FlowBilling, FlowSettleInput, FlowSettleResult } from '../billing.js'
import { makeFlowBridgeHttpHandler } from '../bridgeHttp.js'
import { FlowBridgeHub } from '../hub.js'
import { FlowServicePool, POOL_VERSION } from '../servicePool.js'
import {
  FLOW_BRIDGE_API,
  FLOW_DEFAULT_MAX_VIDEO_FLOW_CREDITS,
  FlowError,
  computeSettledPlatformCredits,
  estimateFlowJobQuote,
  parseFlowAllowedUids,
  parseFlowSubmission,
  resolveFlowPricingConfig,
  sha256Bytes,
  sha256Hex,
} from '../protocol.js'
import {
  type FlowJobFinish,
  type FlowJobInsert,
  type FlowJobRecord,
  type FlowStore,
  createPgFlowStore,
} from '../store.js'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082',
  'hex',
)
const TINY_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom'),
  Buffer.alloc(32, 0x11),
])

function makeMemoryStore(validToken: string): FlowStore & { jobs: Map<string, FlowJobRecord> } {
  const credHash = sha256Bytes(validToken)
  const jobs = new Map<string, FlowJobRecord>()
  return {
    jobs,
    async insertJob(row: FlowJobInsert) {
      if (jobs.has(row.id)) return
      jobs.set(row.id, {
        id: row.id,
        userId: row.userId,
        kind: row.kind,
        mode: row.mode,
        model: row.model,
        aspect: row.aspect,
        durationSec: row.durationSec,
        status: 'queued',
        errorCode: null,
        upstreamErrorCode: null,
        files: null,
        flowMediaIds: null,
        flowProjectId: null,
        flowCredits: null,
        priceCredits: row.priceCredits,
        costCredits: null,
        debitedCredits: null,
        ledgerId: null,
        queuedAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
      })
    },
    async markDispatched(id) {
      const r = jobs.get(id)
      if (r && r.status === 'queued') r.status = 'dispatched'
    },
    async markRunning(id) {
      const r = jobs.get(id)
      if (r && (r.status === 'queued' || r.status === 'dispatched')) {
        r.status = 'running'
        r.startedAt = new Date().toISOString()
      }
    },
    async finishJob(id, fin: FlowJobFinish) {
      const r = jobs.get(id)
      if (!r) return
      if (r.status === 'succeeded' || r.status === 'failed' || r.status === 'cancelled') return
      r.status = fin.status
      r.errorCode = fin.errorCode
      r.upstreamErrorCode = fin.upstreamErrorCode
      r.files = fin.files
      r.flowMediaIds = fin.flowMediaIds
      r.flowProjectId = fin.flowProjectId
      r.flowCredits = fin.flowCredits
      r.finishedAt = new Date().toISOString()
    },
    async findJob(userId, id) {
      const r = jobs.get(id)
      return r && r.userId === userId ? r : null
    },
    async countRecent(userId, kind) {
      let c = 0
      for (const r of jobs.values()) {
        if (r.userId === userId && r.kind === kind && r.status !== 'cancelled') c++
      }
      return { hour: c, day: c }
    },
    async openCredits(userId) {
      let sum = 0n
      for (const r of jobs.values()) {
        if (
          r.userId === userId &&
          (r.status === 'queued' || r.status === 'dispatched' || r.status === 'running') &&
          r.priceCredits !== null
        ) {
          sum += r.priceCredits
        }
      }
      return sum
    },
    async failOrphans() {
      return 0
    },
    async findCredential(hash) {
      return hash.equals(credHash) ? { id: 'cred-1' } : null
    },
    async touchCredential() {
      // noop
    },
  }
}

function makeFakeBilling(
  store: FlowStore & { jobs: Map<string, FlowJobRecord> },
  initialBalances: Record<string, bigint>,
  maxVideoFlowCredits?: number,
): FlowBilling & { balances: Map<string, bigint>; settledCalls: FlowSettleInput[] } {
  const pricing = resolveFlowPricingConfig({
    multiplier: 10,
    imagePriceCredits: 10,
    ...(maxVideoFlowCredits !== undefined ? { maxVideoFlowCredits } : {}),
  })
  const balances = new Map<string, bigint>(Object.entries(initialBalances))
  const settledCalls: FlowSettleInput[] = []
  return {
    pricing,
    balances,
    settledCalls,
    quote(input) {
      return estimateFlowJobQuote(input, pricing)
    },
    async ensureBalance(userId, required) {
      const bal = balances.get(userId) ?? 0n
      if (bal < required) {
        throw new FlowError(402, 'FLOW_INSUFFICIENT_CREDITS', `balance=${bal} required=${required}`)
      }
    },
    async settle(input): Promise<FlowSettleResult> {
      settledCalls.push(input)
      const { flowCredits, platformCredits } = computeSettledPlatformCredits(
        {
          kind: input.kind,
          reportedFlowCredits: input.reportedFlowCredits,
          estimatedFlowCredits: input.estimatedFlowCredits,
        },
        pricing,
      )
      const cur = balances.get(input.userId) ?? 0n
      const debited = cur >= platformCredits ? platformCredits : cur
      balances.set(input.userId, cur - debited)
      const row = store.jobs.get(input.jobId)
      if (row) {
        row.status = 'succeeded'
        row.files = input.files
        row.flowMediaIds = input.flowMediaIds
        row.flowProjectId = input.flowProjectId
        row.flowCredits = flowCredits
        row.costCredits = platformCredits
        row.debitedCredits = debited
        row.ledgerId = 9001n
      }
      return {
        flowCredits,
        costCredits: platformCredits,
        debitedCredits: debited,
        ledgerId: 9001n,
        clamped: debited < platformCredits,
      }
    },
    async outcome(jobId) {
      const row = store.jobs.get(jobId)
      const charged = row?.status === 'succeeded' && row.costCredits !== null
      return {
        charged,
        costCredits: charged ? row.costCredits : null,
        debitedCredits: charged ? row.debitedCredits : null,
      }
    },
  }
}

describe('Flow protocol pricing & validation (OCV5-1206)', () => {
  it('matches Omni single-output quotes across the 10s tier, including custom multipliers', () => {
    const pricing = resolveFlowPricingConfig({ multiplier: 7 })
    // Observed Flow price links (not derived from the model catalog).
    const samples = [9, 12, 15, 18, 21, 24, 27, 30, 36, 42, 48, 54, 60]
    for (const [index, expected] of samples.entries()) {
      const durationSec = index + 3
      assert.deepEqual(estimateFlowJobQuote({ kind: 'video', durationSec }, pricing), {
        estimatedFlowCredits: expected,
        estimatedPlatformCredits: BigInt(expected * 7),
      }, `Omni ${durationSec}s`)
    }
    assert.equal(estimateFlowJobQuote({ kind: 'video', durationSec: 10.1 }, pricing).estimatedFlowCredits, 36)
  })

  it('computes 1 Flow credit = 10 platform credits for videos and fixed 10 credits for images', () => {
    const pricing = resolveFlowPricingConfig()
    assert.equal(FLOW_DEFAULT_MAX_VIDEO_FLOW_CREDITS, 0)
    assert.equal(pricing.maxVideoFlowCredits, 0)
    assert.equal(resolveFlowPricingConfig({ maxVideoFlowCredits: 0 }).maxVideoFlowCredits, 0)
    assert.equal(resolveFlowPricingConfig({ maxVideoFlowCredits: -5 }).maxVideoFlowCredits, 0)
    assert.equal(resolveFlowPricingConfig({ maxVideoFlowCredits: 60 }).maxVideoFlowCredits, 60)
    assert.deepEqual(estimateFlowJobQuote({ kind: 'image', model: 'nano3' }, pricing), {
      estimatedFlowCredits: 0,
      estimatedPlatformCredits: 10n,
    })
    assert.deepEqual(
      estimateFlowJobQuote({ kind: 'video', model: 'omni-1.2-flash', durationSec: 5 }, pricing),
      {
        estimatedFlowCredits: 15,
        estimatedPlatformCredits: 150n,
      },
    )
    assert.deepEqual(
      estimateFlowJobQuote({ kind: 'video', model: 'veo-lite', durationSec: 6 }, pricing),
      {
        estimatedFlowCredits: 10,
        estimatedPlatformCredits: 100n,
      },
    )
    // Actual upstream reported Flow credits override estimate on settlement (e.g. Ultra 5 credits for veo-lite -> 50 platform credits)
    assert.deepEqual(
      computeSettledPlatformCredits(
        { kind: 'video', reportedFlowCredits: 5, estimatedFlowCredits: 10 },
        pricing,
      ),
      { flowCredits: 5, platformCredits: 50n },
    )
    // Images always settle at fixed 10 platform credits even when Flow credits = 0
    assert.deepEqual(
      computeSettledPlatformCredits(
        { kind: 'image', reportedFlowCredits: 0, estimatedFlowCredits: 0 },
        pricing,
      ),
      { flowCredits: 0, platformCredits: 10n },
    )
  })

  it('direct Flow accepts only discrete Veo durations without narrowing Omni', () => {
    const video = { kind: 'video', prompt: 'orbit', model: 'veo-lite' }
    assert.equal(parseFlowSubmission(video).durationSec, 6)
    for (const duration_sec of [4, 6, 8]) {
      assert.equal(parseFlowSubmission({ ...video, duration_sec }).durationSec, duration_sec)
    }
    for (const duration_sec of [5, 7, 3, 9]) {
      assert.throws(
        () => parseFlowSubmission({ ...video, duration_sec }),
        (err: unknown) => err instanceof FlowError && err.status === 400 && err.code === 'FLOW_INVALID_REQUEST',
        String(duration_sec),
      )
    }
    const omni = { ...video, model: 'omni-1.2-flash' }
    assert.equal(parseFlowSubmission(omni).durationSec, 5)
    for (const duration_sec of [3, 5, 7, 15]) {
      assert.equal(parseFlowSubmission({ ...omni, duration_sec }).durationSec, duration_sec)
    }
  })

  it('parses allowlist and rejects invalid aspect/duration combinations', () => {
    assert.equal(parseFlowAllowedUids(undefined), 'all')
    assert.equal(parseFlowAllowedUids(['all']), 'all')
    const set = parseFlowAllowedUids(['3', '4', '42'])
    assert.notEqual(set, 'all')
    if (set !== 'all') {
      assert.equal(set.has('3'), true)
      assert.equal(set.has('4'), false)
      assert.equal(set.has('42'), true)
    }
    assert.throws(
      () =>
        parseFlowSubmission({
          kind: 'video',
          prompt: 'test',
          aspect: '1:1',
        }),
      (err: unknown) => err instanceof FlowError && err.code === 'FLOW_INVALID_REQUEST',
    )
  })
})

describe('FlowBridgeHub + bridgeHttp end-to-end', () => {
  const dirs: string[] = []
  const servers: Server[] = []
  const hubs: FlowBridgeHub[] = []

  afterEach(async () => {
    for (const h of hubs.splice(0)) await h.stop()
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true })
    }
  })

  const gen = (kind: 'image' | 'video') => parseFlowSubmission({
    kind, prompt: 'night sky', aspect: '16:9',
    ...(kind === 'image' ? { model: 'nano3' } : { model: 'omni-1.2-flash', duration_sec: 5 }),
  })

  async function poolFixture(slots: number, userInflightMax = 10, queueMax = 20, personalStudio = false) {
    const stateRoot = await mkdtemp(join(tmpdir(), 'flow-dispatch-'))
    dirs.push(stateRoot)
    const store = makeMemoryStore('offline')
    const billing = makeFakeBilling(store, { '1': 5000n, '2': 5000n, '3': 150n })
    const hub = new FlowBridgeHub({
      stateRoot, servicePool: new FlowServicePool(stateRoot, async () => true), personalStudio,
      store, billing, allowedUids: 'all',
      concurrency: 4, queueMax, queueWaitMs: 60_000, userInflightMax,
      quotas: { imagePerHour: 30, imagePerDay: 100, videoPerHour: 15, videoPerDay: 50 },
      orphanGraceMs: 0,
    })
    hubs.push(hub)
    await hub.start()
    const hello = async (credentialId: string, maxConcurrency = 4) => hub.hello({
      credentialId, bridgeVersion: POOL_VERSION, hostnameHash: null, maxConcurrency,
    })
    const session = await hello('bridge-a')
    for (const slot of [1, 2, 3, 4] as const) {
      if (slot <= slots) await hub.configurePool(slot, true)
    }
    const poll = (sid = session.session_id) => hub.poll(sid, 0)
    return { hub, store, billing, hello, session, poll, stateRoot }
  }

  it('admits the 15s Omni quote only within both the wallet and site cap, and sends exactly 60', async () => {
    const { hub, store, billing, poll } = await poolFixture(1)
    const spec = parseFlowSubmission({
      kind: 'video', model: 'omni-1.2-flash', mode: 't2v', duration_sec: 15, aspect: '16:9', prompt: 'pollen',
    })
    billing.pricing.maxVideoFlowCredits = 59
    await assert.rejects(hub.submit('1', null, spec), { code: 'FLOW_QUOTE_EXCEEDS_CAP' })
    billing.pricing.maxVideoFlowCredits = 60
    billing.balances.set('1', 599n)
    await assert.rejects(hub.submit('1', null, spec), { code: 'FLOW_INSUFFICIENT_CREDITS' })
    assert.equal(store.jobs.size, 0)
    billing.balances.set('1', 600n)
    const id = await hub.submit('1', null, spec)
    const job = await poll()
    assert.equal(job?.job_id, id)
    assert.equal(job?.max_flow_credits, 60)
    assert.equal(store.jobs.get(id)?.priceCredits, 600n)
    assert.equal(billing.settledCalls.length, 0)
    assert.equal(hub.pricingSummary().video_examples['omni-1.2-flash_15s_credits'], 600)
  })

  for (const kind of ['image', 'video'] as const) {
    it(`admits three ${kind} jobs per tenant across simultaneous polls, and queues the rest independently`, async () => {
      const { hub, hello, poll, session } = await poolFixture(4)
      const other = await hello('bridge-b')
      const ids = await Promise.all(Array.from({ length: 4 }, () => hub.submit('1', null, gen(kind))))
      const wave = await Promise.all([poll(), poll(other.session_id), poll(), poll(other.session_id)])
      assert.deepEqual(wave.map(j => j?.job_id), [...ids.slice(0, 3), undefined])
      assert.equal(new Set(wave.slice(0, 3).map(j => j?.pool_slot)).size, 3)
      assert.equal((await hub.view('1', ids[3]!, 0))?.status, 'queued')
      const first = wave[0]!
      await hub.heartbeat(first.job_id, first.job_nonce, session.session_id)
      assert.equal(await poll(), null)
      const sibling = await hub.submit('1', null, gen(kind === 'image' ? 'video' : 'image'))
      const fourth = await poll()
      assert.equal(fourth?.job_id, sibling)
      assert.ok(!wave.some(job => job?.pool_slot === fourth?.pool_slot))
      const secondTenant = await hub.submit('2', null, gen(kind))
      assert.equal(await poll(), null)
      await hub.cancel('1', sibling)
      assert.equal((await poll())?.job_id, secondTenant)
      await hub.cancel('1', ids[1]!)
      assert.equal((await poll())?.job_id, ids[3])
    })
  }

  it('keeps a single window serial, rotates queued tenants, and honors window changes', async () => {
    const { hub, poll, session } = await poolFixture(1)
    const a = await hub.submit('1', null, gen('video'))
    const b = await hub.submit('1', null, gen('video'))
    const c = await hub.submit('2', null, gen('video'))
    const first = await poll()
    assert.equal(first?.job_id, a)
    assert.equal(await poll(), null)
    const waiting = hub.poll(session.session_id, 2500)
    await hub.configurePool(2, true)
    const next = await waiting
    assert.equal(next?.job_id, c)
    assert.equal(next?.pool_slot, 2)
    // Pausing is allowed while in use. It prevents new work without cancelling
    // existing work; revalidating an occupied browser is not allowed.
    await hub.configurePool(2, false)
    await assert.rejects(hub.configurePool(2, true), { code: 'FLOW_BUSY' })
    assert.equal((await hub.view('2', c, 0))?.status, 'dispatched')
    await hub.cancel('2', c)
    assert.equal(await poll(), null)
    await hub.cancel('1', a)
    assert.equal((await poll())?.job_id, b)
  })

  it('does not release a running browser to another worker while cancellation drains', async () => {
    const { hub, poll, session, hello } = await poolFixture(1)
    const other = await hello('bridge-b')
    const first = await hub.submit('1', null, gen('image'))
    const next = await hub.submit('2', null, gen('video'))
    const wire = await poll()
    assert.ok(wire)
    await hub.heartbeat(first, wire.job_nonce, session.session_id)
    await hub.cancel('1', first)
    assert.equal(await poll(other.session_id), null)
    assert.deepEqual(await hub.heartbeat(first, wire.job_nonce, session.session_id), { cancel: true })
    const replacement = await poll()
    assert.equal(replacement?.job_id, next)
    assert.ok(replacement)
    await hub.heartbeat(next, replacement.job_nonce, session.session_id)
    assert.equal((await hub.view('2', next, 0))?.status, 'running')
  })

  it('never treats a single personal editor or CLI profile rotation as extra pool windows', async () => {
    const { hub, poll, session, hello } = await poolFixture(0, 10, 20, true)
    assert.equal(session.pool_parallel, true)
    const first = await hub.submit('3', null, gen('image'))
    const second = await hub.submit('3', null, gen('image'))
    const wire = await poll()
    assert.equal(wire?.studio_browser, true)
    assert.equal(wire?.pool_slot, undefined)
    assert.equal(await poll(), null)
    const other = await hello('bridge-b')
    assert.equal(await poll(other.session_id), null)
    await hub.cancel('3', first)
    assert.equal((await poll())?.job_id, second)
    await hub.cancel('3', second)
    await hub.configurePool(1, true)
    const cli = parseFlowSubmission({ kind: 'image', mode: 'svg', model: 'nano3', prompt: 'Vector' })
    await hub.submit('1', null, cli)
    await hub.submit('1', null, cli)
    assert.equal((await poll())?.studio_browser, undefined)
    assert.equal(await poll(), null)
    const fromPool = await hub.submit('1', null, gen('image'))
    assert.equal((await poll())?.job_id, fromPool)
  })

  it('drops only terminal payloads and keeps source metadata and shared inputs intact', async () => {
    const { hub, poll, session } = await poolFixture(2)
    const shared = parseFlowSubmission({
      kind: 'video', prompt: 'orbit', aspect: '16:9', duration_sec: 5,
      sources: [{ base64: TINY_PNG.toString('base64'), role: 'initial_frame' }],
    })
    const first = await hub.submit('1', null, shared)
    const next = await hub.submit('1', null, shared)
    await hub.cancel('1', first)
    const retained = hub['jobs'].get(first)?.spec
    assert.equal(retained?.prompt, '')
    assert.equal(retained?.sources.length, 1)
    assert.equal(retained?.sources[0]?.role, 'initial_frame')
    assert.equal(retained?.sources[0]?.bytes.length, 0)
    const second = await poll()
    assert.ok(second)
    assert.equal(second.prompt, 'orbit')
    assert.deepEqual(hub.sourceFor(next, second.job_nonce, session.session_id, 0).bytes, TINY_PNG)
    await hub.result(next, session.session_id, { ok: false, job_nonce: second.job_nonce, error_code: 'FLOW_STUDIO_BROWSER_SETUP' })
    assert.equal(hub['jobs'].get(next)?.spec.sources[0]?.bytes.length, 0)
    assert.deepEqual(shared.sources[0]?.bytes, TINY_PNG)
  })

  it('serializes only admission of simultaneous submissions; does not double book capacity or credit', async () => {
    const { hub, store, poll } = await poolFixture(4, 2)
    const spec = gen('video')
    const replay = await Promise.all([1, 2].map(() => hub.submit('1', null, spec, { jobId: 'same' })))
    assert.deepEqual(replay, ['same', 'same'])
    assert.equal((await poll())?.job_id, 'same')
    const results = await Promise.allSettled([1, 2].map(() => hub.submit('1', null, spec)))
    assert.deepEqual(results.map(r => r.status === 'fulfilled' ? 'ok' : r.reason.code), ['ok', 'FLOW_BUSY'])
    const credits = await Promise.allSettled([1, 2].map(() => hub.submit('3', null, spec)))
    assert.deepEqual(credits.map(r => r.status === 'fulfilled' ? 'ok' : r.reason.code), ['ok', 'FLOW_INSUFFICIENT_CREDITS'])
    assert.equal(store.jobs.size, 3)
  })

  it('reserves the last waiting position atomically across tenants and releases it on cancel', async () => {
    const { hub, store } = await poolFixture(1, 10, 1)
    const results = await Promise.allSettled(['1', '2'].map(uid => hub.submit(uid, null, gen('image'))))
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    assert.ok(results.some(r => r.status === 'rejected' && r.reason.code === 'FLOW_BUSY'))
    const [only] = [...store.jobs.values()]
    assert.ok(only)
    await hub.cancel(only.userId, only.id)
    assert.ok(await hub.submit('2', null, gen('image')))
  })

  it('runs video i2v end-to-end via bridge HTTP, charges reported Flow credits * 10, and never charges on failure', async () => {
    const token = 'fbr_test_token_0123456789abcdef'
    const dir = await mkdtemp(join(tmpdir(), 'flow-hub-test-'))
    dirs.push(dir)

    const store = makeMemoryStore(token)
    const billing = makeFakeBilling(store, { '100': 500n, '200': 20n })
    const hub = new FlowBridgeHub({
      store,
      billing,
      stateRoot: dir,
      allowedUids: 'all',
      concurrency: 2,
      queueMax: 10,
      queueWaitMs: 60_000,
      userInflightMax: 5,
      quotas: { imagePerHour: 30, imagePerDay: 100, videoPerHour: 15, videoPerDay: 50 },
      orphanGraceMs: 0,
    })
    await hub.start()
    hubs.push(hub)

    const handler = makeFlowBridgeHttpHandler({ store, hub })
    const srv = createServer((req, res) => {
      void handler(req, res, { clientIp: '127.0.0.1', requestId: 'req-1' })
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
    servers.push(srv)
    const port = (srv.address() as { port: number }).port
    const base = `http://127.0.0.1:${port}${FLOW_BRIDGE_API}`

    // 1. Invalid token rejected
    const badRes = await fetch(`${base}/hello`, {
      method: 'POST',
      headers: { Authorization: 'Bearer fbr_wrong_token_000000000000000' },
      body: '{}',
    })
    assert.equal(badRes.status, 401)

    // 2. Valid bridge hello
    const helloRes = await fetch(`${base}/hello`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridge_version: '0.1.0', hostname_hash: 'host1', max_concurrency: 2 }),
    })
    assert.equal(helloRes.status, 200)
    const hello = (await helloRes.json()) as { session_id: string }
    assert.ok(hello.session_id.startsWith('fbs_'))

    // 3. Insufficient balance rejected (402) before enqueueing
    const lowSpec = parseFlowSubmission({
      kind: 'video',
      model: 'omni-1.2-flash',
      duration_sec: 5,
      aspect: '16:9',
      prompt: 'lighthouse',
    })
    await assert.rejects(
      () => hub.submit('200', 'c2', lowSpec),
      (err: unknown) => err instanceof FlowError && err.code === 'FLOW_INSUFFICIENT_CREDITS',
    )
    assert.equal(billing.balances.get('200'), 20n)

    // 4. Submit i2v video (5s Omni = estimated 15 Flow credits = 150 platform credits)
    const spec = parseFlowSubmission({
      kind: 'video',
      model: 'omni-1.2-flash',
      duration_sec: 5,
      aspect: '16:9',
      prompt: 'slow push in toward glass lighthouse',
      sources: [{ base64: TINY_PNG.toString('base64'), role: 'initial_frame' }],
    })
    const jobId = await hub.submit('100', 'c1', spec)

    // 5. Bridge polls job
    const pollRes = await fetch(`${base}/poll`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Flow-Bridge-Session': hello.session_id,
      },
      body: '{}',
    })
    assert.equal(pollRes.status, 200)
    const { job } = (await pollRes.json()) as {
      job: { job_id: string; job_nonce: string; max_flow_credits: number; source_refs: Array<{ idx: number }> }
    }
    assert.equal(job.job_id, jobId)
    assert.equal(job.max_flow_credits, 15)
    assert.equal(job.source_refs.length, 1)

    // 6. Source download with Range support
    const srcRes = await fetch(`${base}/jobs/${jobId}/sources/0`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Flow-Bridge-Session': hello.session_id,
        'X-Job-Nonce': job.job_nonce,
        Range: 'bytes=0-15',
      },
    })
    assert.equal(srcRes.status, 206)
    const part = Buffer.from(await srcRes.arrayBuffer())
    assert.equal(part.length, 16)
    assert.deepEqual(part, TINY_PNG.subarray(0, 16))

    // 7. Heartbeat acks job -> running
    const hbRes = await fetch(`${base}/jobs/${jobId}/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Flow-Bridge-Session': hello.session_id,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ job_nonce: job.job_nonce }),
    })
    assert.equal(hbRes.status, 200)
    assert.deepEqual(await hbRes.json(), { cancel: false })

    // 8. Upload result chunk + commit result with reported flow_credits = 12 (=> 120 platform credits)
    const mp4Sha = sha256Hex(TINY_MP4)
    const putRes = await fetch(`${base}/jobs/${jobId}/files/0/chunks/0`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Flow-Bridge-Session': hello.session_id,
        'X-Job-Nonce': job.job_nonce,
        'X-Chunk-Sha256': mp4Sha,
      },
      body: TINY_MP4,
    })
    assert.equal(putRes.status, 200)

    const doneRes = await fetch(`${base}/jobs/${jobId}/result`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Flow-Bridge-Session': hello.session_id,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        job_nonce: job.job_nonce,
        ok: true,
        flow_credits: 12,
        flow_media_ids: ['media-uuid-1'],
        flow_project_id: 'proj-uuid-1',
        files: [{ idx: 0, mime: 'video/mp4', bytes: TINY_MP4.length, sha256: mp4Sha, chunks: 1 }],
      }),
    })
    assert.equal(doneRes.status, 200)
    assert.equal(hub['jobs'].get(jobId)?.spec.sources[0]?.bytes.length, 0)

    // 9. Verify view, debited credits (500 - 120 = 380), and exact stored file bytes
    const view = await hub.view('100', jobId, 0)
    assert.equal(view?.status, 'succeeded')
    assert.equal(view?.flow_credits, 12)
    assert.equal(view?.cost_credits, 120)
    assert.equal(view?.debited_credits, 120)
    assert.equal(billing.balances.get('100'), 380n)

    const stored = await hub.fileFor('100', jobId, 0)
    assert.ok(stored)
    const diskBytes = await readFile(stored.path)
    assert.deepEqual(diskBytes, TINY_MP4)

    // 10. Failed job charges 0 credits
    const imgSpec = parseFlowSubmission({
      kind: 'image',
      model: 'nano3',
      aspect: '16:9',
      prompt: 'test failure',
    })
    const failId = await hub.submit('100', 'c1', imgSpec)
    const poll2 = await fetch(`${base}/poll`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Flow-Bridge-Session': hello.session_id,
      },
      body: '{}',
    })
    const { job: job2 } = (await poll2.json()) as { job: { job_id: string; job_nonce: string } }
    assert.equal(job2.job_id, failId)
    await fetch(`${base}/jobs/${failId}/result`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Flow-Bridge-Session': hello.session_id,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        job_nonce: job2.job_nonce,
        ok: false,
        error_code: 'FLOW_UPSTREAM_REFUSED',
      }),
    })
    const failView = await hub.view('100', failId, 0)
    assert.equal(failView?.status, 'failed')
    assert.equal(failView?.cost_credits, null)
    assert.equal(billing.balances.get('100'), 380n)
    assert.equal(billing.settledCalls.length, 1)
  })

  it('defaults video credit cap and hourly/daily quotas to 0 (unlimited) while preserving balance and inflight guards', async () => {
    const assembleDir = await mkdtemp(join(tmpdir(), 'flow-assemble-default-'))
    dirs.push(assembleDir)
    const fakePool = {
      query: async () => ({ rows: [], rowCount: 0 }),
    } as unknown as Pool
    const assembled = await createFlowFromConfig(
      {
        OC_FLOW_BRIDGE_ENABLED: true,
        OC_FLOW_STATE_ROOT: assembleDir,
      } as CommercialConfig,
      fakePool,
    )
    assert.ok(assembled.hub)
    hubs.push(assembled.hub)
    assert.equal(assembled.hub.pricingSummary().max_video_flow_credits, 0)
    assert.equal((assembled.hub as unknown as { queueMax: number }).queueMax, 60)
    assert.equal((assembled.hub as unknown as { userInflightMax: number }).userInflightMax, 12)
    assert.deepEqual((assembled.hub as unknown as { quotas: unknown }).quotas, {
      imagePerHour: 0,
      imagePerDay: 0,
      videoPerHour: 0,
      videoPerDay: 0,
    })

    const assembledPool = await createFlowFromConfig(
      {
        OC_FLOW_BRIDGE_ENABLED: true,
        OC_FLOW_STATE_ROOT: assembleDir,
        OC_FLOW_POOL_UID: 3,
      } as CommercialConfig,
      fakePool,
    )
    assert.ok(assembledPool.hub)
    hubs.push(assembledPool.hub)
    assert.equal((assembledPool.hub as unknown as { queueMax: number }).queueMax, 60)
    assert.equal((assembledPool.hub as unknown as { userInflightMax: number }).userInflightMax, 24)

    const assembledOverride = await createFlowFromConfig(
      {
        OC_FLOW_BRIDGE_ENABLED: true,
        OC_FLOW_STATE_ROOT: assembleDir,
        OC_FLOW_POOL_UID: 3,
        OC_FLOW_QUEUE_MAX: 15,
        OC_FLOW_USER_INFLIGHT_MAX: 7,
      } as CommercialConfig,
      fakePool,
    )
    assert.ok(assembledOverride.hub)
    hubs.push(assembledOverride.hub)
    assert.equal((assembledOverride.hub as unknown as { queueMax: number }).queueMax, 15)
    assert.equal((assembledOverride.hub as unknown as { userInflightMax: number }).userInflightMax, 7)

    const dir = await mkdtemp(join(tmpdir(), 'flow-unlimited-'))
    dirs.push(dir)
    const store = makeMemoryStore('fbr_unlimited_token_0123456789abcdef')
    let countRecentCalls = 0
    store.countRecent = async () => {
      countRecentCalls++
      return { hour: 500, day: 5_000 }
    }
    const baseBilling = makeFakeBilling(store, { rich: 5_000n, poor: 800n })
    assert.equal(baseBilling.pricing.maxVideoFlowCredits, 0)
    // Simulate a high-credit video quote (90 Flow credits = 900 platform credits, above legacy 60/600 cap).
    const billing: FlowBilling = {
      ...baseBilling,
      quote(input) {
        if (input.kind === 'video') {
          return { estimatedFlowCredits: 90, estimatedPlatformCredits: 900n }
        }
        return baseBilling.quote(input)
      },
    }
    const hub = new FlowBridgeHub({
      store,
      billing,
      stateRoot: dir,
      allowedUids: 'all',
      concurrency: 2,
      queueMax: 10,
      queueWaitMs: 60_000,
      userInflightMax: 2,
      quotas: { imagePerHour: 0, imagePerDay: 0, videoPerHour: 0, videoPerDay: 0 },
      orphanGraceMs: 0,
    })
    await hub.start()
    hubs.push(hub)
    const session = await hub.hello({
      credentialId: 'cred-unlimited',
      bridgeVersion: '0.1.0',
      hostnameHash: null,
      maxConcurrency: 2,
    })

    const highVideo = parseFlowSubmission({
      kind: 'video',
      model: 'omni-1.2-flash',
      duration_sec: 15,
      aspect: '16:9',
      prompt: 'long high-credit shot',
    })
    // Real wallet balance check is still enforced.
    await assert.rejects(
      () => hub.submit('poor', null, highVideo),
      (err: unknown) => err instanceof FlowError && err.code === 'FLOW_INSUFFICIENT_CREDITS',
    )

    // Rich account submits high-credit video + image despite high historical counts; neither cap nor quota blocks.
    const videoJobId = await hub.submit('rich', null, highVideo)
    const imgJobId = await hub.submit('rich', null, gen('image'))
    assert.equal(countRecentCalls, 0)

    // Physical per-user inflight protection still holds (2 in-flight -> 3rd gets FLOW_BUSY).
    await assert.rejects(
      () => hub.submit('rich', null, gen('image')),
      (err: unknown) => err instanceof FlowError && err.code === 'FLOW_BUSY',
    )

    const wireVideo = await hub.poll(session.session_id, 0)
    assert.equal(wireVideo?.job_id, videoJobId)
    assert.equal(wireVideo?.max_flow_credits, 90)
    const wireImg = await hub.poll(session.session_id, 0)
    assert.equal(wireImg?.job_id, imgJobId)
    assert.equal(wireImg?.max_flow_credits, 0)
  })

  it('still enforces explicit positive maxVideoFlowCredits and hourly/daily quotas when configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flow-explicit-caps-'))
    dirs.push(dir)
    const store = makeMemoryStore('fbr_capped_token_0123456789abcdef')
    const billing = makeFakeBilling(store, { u1: 5_000n, u2: 5_000n }, 12)
    const hub = new FlowBridgeHub({
      store,
      billing,
      stateRoot: dir,
      allowedUids: 'all',
      concurrency: 2,
      queueMax: 10,
      queueWaitMs: 60_000,
      userInflightMax: 5,
      quotas: { imagePerHour: 1, imagePerDay: 0, videoPerHour: 0, videoPerDay: 1 },
      orphanGraceMs: 0,
    })
    await hub.start()
    hubs.push(hub)
    const session = await hub.hello({
      credentialId: 'cred-capped',
      bridgeVersion: '0.1.0',
      hostnameHash: null,
      maxConcurrency: 2,
    })

    // 5s omni-1.2-flash estimates 15 Flow credits > explicit cap 12 -> FLOW_QUOTE_EXCEEDS_CAP
    await assert.rejects(
      () => hub.submit('u1', null, gen('video')),
      (err: unknown) => err instanceof FlowError && err.code === 'FLOW_QUOTE_EXCEEDS_CAP',
    )

    // veo-lite estimates 10 Flow credits <= 12 -> admitted; daily video quota = 1 blocks 2nd video
    const veoSpec = parseFlowSubmission({
      kind: 'video',
      model: 'veo-lite',
      duration_sec: 6,
      aspect: '16:9',
      prompt: 'short veo clip',
    })
    const vid1 = await hub.submit('u1', null, veoSpec)
    const wireVid = await hub.poll(session.session_id, 0)
    assert.equal(wireVid?.job_id, vid1)
    assert.equal(wireVid?.max_flow_credits, 10)
    await assert.rejects(
      () => hub.submit('u1', null, veoSpec),
      (err: unknown) => err instanceof FlowError && err.code === 'FLOW_QUOTA_DAILY',
    )

    // Hourly image quota = 1 blocks 2nd image
    await hub.submit('u2', null, gen('image'))
    await assert.rejects(
      () => hub.submit('u2', null, gen('image')),
      (err: unknown) => err instanceof FlowError && err.code === 'FLOW_QUOTA_HOURLY',
    )
  })

  it('maps pooled RESUME_TIMEOUT preflight failure to FLOW_POOL_RESUME_TIMEOUT without holding slot or leaking upstream reason', async () => {
    const { hub, poll, session } = await poolFixture(1)
    const jobId = await hub.submit('1', null, gen('video'))
    const wire = await poll()
    assert.ok(wire)
    await hub.result(jobId, session.session_id, {
      ok: false,
      job_nonce: wire.job_nonce,
      error_code: 'FLOW_STUDIO_BROWSER_SETUP',
      upstream_error_code: 'RESUME_TIMEOUT',
      flow_project_id: 'private_project',
    })
    const view = await hub.view('1', jobId, 0)
    assert.equal(view?.status, 'failed')
    assert.equal(view?.error_code, 'FLOW_POOL_RESUME_TIMEOUT')
    assert.equal(view?.upstream_error_code, null)
    assert.equal(view?.debited_credits, null)
    assert.equal(hub.poolView()?.members[0]?.status, 'active')
  })

  it('defers failOrphans to leaderBundle activation with >=900s default grace and COALESCE(started_at, queued_at)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flow-leader-orphan-'))
    dirs.push(dir)
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const fakePool = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params })
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Pool

    const leaderBundle = createLeaderBundle()
    const assembled = await createFlowFromConfig(
      {
        OC_FLOW_BRIDGE_ENABLED: true,
        OC_FLOW_STATE_ROOT: dir,
        OC_FLOW_ALLOWED_UIDS: 'all',
      } as unknown as CommercialConfig,
      fakePool,
      false,
      leaderBundle,
    )
    assert.ok(assembled.hub)
    hubs.push(assembled.hub)

    // Standby warmup must NOT execute failOrphans against shared PG
    assert.equal(
      queries.some((q) => q.sql.includes("error_code = 'FLOW_MASTER_RESTARTED'")),
      false,
      'standby slot must not sweep orphans before leaderBundle activates',
    )

    // Leadership activation triggers failOrphans with >=900s grace and COALESCE(started_at, queued_at)
    await leaderBundle.start()
    await new Promise((r) => setTimeout(r, 20))
    const sweep = queries.find((q) => q.sql.includes("error_code = 'FLOW_MASTER_RESTARTED'"))
    assert.ok(sweep, 'leader activation must sweep orphans')
    assert.match(sweep.sql, /COALESCE\(started_at,\s*queued_at\)/)
    assert.ok(FLOW_DEFAULT_ORPHAN_GRACE_SEC >= 900)
    assert.equal(sweep.params[0], FLOW_DEFAULT_ORPHAN_GRACE_SEC)
    await leaderBundle.stopAndDrain(1_000)

    // Direct store check confirms COALESCE(started_at, queued_at)
    queries.length = 0
    const pgStore = createPgFlowStore(fakePool)
    await pgStore.failOrphans(900_000, ['fj_own'])
    assert.equal(queries.length, 1)
    assert.match(queries[0]!.sql, /COALESCE\(started_at,\s*queued_at\)/)
    assert.equal(queries[0]!.params[0], 900)
    assert.deepEqual(queries[0]!.params[1], ['fj_own'])
  })

  it('releases live job state, slot, and staged files if billing.settle throws FLOW_JOB_NOT_RUNNING', async () => {
    const { hub, poll, session, billing } = await poolFixture(1)
    const jobId = await hub.submit('1', null, gen('image'))
    const wire = await poll()
    assert.ok(wire)
    const sha = sha256Hex(TINY_PNG)
    await hub.putChunk(jobId, wire.job_nonce, session.session_id, 0, 0, TINY_PNG, sha)

    billing.settle = async () => {
      throw new Error('FLOW_JOB_NOT_RUNNING')
    }

    await assert.rejects(
      () =>
        hub.result(jobId, session.session_id, {
          ok: true,
          job_nonce: wire.job_nonce,
          flow_credits: 0,
          files: [{ idx: 0, chunks: 1, bytes: TINY_PNG.length, sha256: sha, mime: 'image/png' }],
        }),
      { message: 'FLOW_JOB_NOT_RUNNING' },
    )

    // Job transitioned out of running and slot 1 is immediately free for the next job
    const view = await hub.view('1', jobId, 0)
    assert.equal(view?.status, 'failed')
    assert.equal(view?.error_code, 'FLOW_SETTLE_FAILED')
    assert.equal(hub.poolView()?.members[0]?.busy, false)

    const nextId = await hub.submit('1', null, gen('image'))
    const nextWire = await poll()
    assert.equal(nextWire?.job_id, nextId)
  })

  it('runs periodic orphan sweeps while leader and awaits in-flight sweep on step-down', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flow-periodic-orphan-'))
    dirs.push(dir)
    const store = makeMemoryStore('periodic')
    let sweepCalls = 0
    let releaseSecondSweep: (() => void) | null = null
    let secondSweepResolved = false
    store.failOrphans = async () => {
      sweepCalls++
      if (sweepCalls === 2) {
        await new Promise<void>((resolve) => {
          releaseSecondSweep = () => {
            secondSweepResolved = true
            resolve()
          }
        })
      }
      return 0
    }
    const billing = makeFakeBilling(store, { '1': 500n })
    const hub = new FlowBridgeHub({
      stateRoot: dir,
      store,
      billing,
      allowedUids: 'all',
      concurrency: 1,
      queueMax: 4,
      queueWaitMs: 60_000,
      userInflightMax: 2,
      quotas: { imagePerHour: 0, imagePerDay: 0, videoPerHour: 0, videoPerDay: 0 },
      orphanGraceMs: 900_000,
    })
    hubs.push(hub)
    await hub.start({ skipOrphanSweep: true })
    assert.equal(sweepCalls, 0)

    const loop = hub.startOrphanSweepLoop(15)
    // Wait until periodic second sweep is in flight
    const deadline = Date.now() + 2_000
    while (!releaseSecondSweep && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.ok(releaseSecondSweep, 'periodic sweep must fire while leader holds lease')

    let stopCompleted = false
    const stopPromise = loop.stop().then(() => {
      stopCompleted = true
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(stopCompleted, false, 'stop() must await in-flight orphan sweep before returning')
    releaseSecondSweep!()
    await stopPromise
    assert.equal(secondSweepResolved, true)
    assert.equal(stopCompleted, true)
    const callsAfterStop = sweepCalls
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(sweepCalls, callsAfterStop, 'no further sweeps after stop()')
  })

  it('preserves paid output files when billing.settle throws after commit or outcome is unknown', async () => {
    // Case A: settle throws (e.g. post-COMMIT disconnect) but billing.outcome reports charged=true
    const f1 = await poolFixture(1)
    const job1 = await f1.hub.submit('1', null, gen('image'))
    const wire1 = await f1.poll()
    assert.ok(wire1)
    const sha = sha256Hex(TINY_PNG)
    await f1.hub.putChunk(job1, wire1.job_nonce, f1.session.session_id, 0, 0, TINY_PNG, sha)
    f1.billing.settle = async () => {
      throw new Error('post-commit socket reset')
    }
    f1.billing.outcome = async () => ({ charged: true, costCredits: 10n, debitedCredits: 10n })

    await f1.hub.result(job1, f1.session.session_id, {
      ok: true,
      job_nonce: wire1.job_nonce,
      flow_credits: 0,
      files: [{ idx: 0, chunks: 1, bytes: TINY_PNG.length, sha256: sha, mime: 'image/png' }],
    })
    const view1 = await f1.hub.view('1', job1, 0)
    assert.equal(view1?.status, 'succeeded')
    assert.equal(view1?.debited_credits, 10)
    const saved1 = await f1.hub.fileFor('1', job1, 0)
    assert.ok(saved1, 'paid file must remain readable')
    assert.ok((await readFile(saved1.path)).equals(TINY_PNG))

    // Case B: settle throws and billing.outcome also fails (unknown DB state) -> files MUST NOT be deleted
    const f2 = await poolFixture(1)
    const job2 = await f2.hub.submit('1', null, gen('image'))
    const wire2 = await f2.poll()
    assert.ok(wire2)
    await f2.hub.putChunk(job2, wire2.job_nonce, f2.session.session_id, 0, 0, TINY_PNG, sha)
    f2.billing.settle = async () => {
      throw new Error('db unreachable')
    }
    f2.billing.outcome = async () => {
      throw new Error('db still unreachable')
    }
    await assert.rejects(
      () =>
        f2.hub.result(job2, f2.session.session_id, {
          ok: true,
          job_nonce: wire2.job_nonce,
          flow_credits: 0,
          files: [{ idx: 0, chunks: 1, bytes: TINY_PNG.length, sha256: sha, mime: 'image/png' }],
        }),
      { message: 'db unreachable' },
    )
    // Staged file on disk was preserved rather than unlinked
    const jobDir2 = join(f2.stateRoot, 'files', job2)
    const entries2 = await readdir(jobDir2)
    assert.equal(entries2.length, 1)
    assert.ok((await readFile(join(jobDir2, entries2[0]!))).equals(TINY_PNG))
    assert.equal(f2.hub.poolView()?.members[0]?.busy, false)
  })
})
