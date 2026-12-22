import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import type { FlowBilling, FlowSettleInput, FlowSettleResult } from '../billing.js'
import { FlowBridgeHub, deterministicFlowJobId } from '../hub.js'
import {
  FLOW_POOL_UPSCALE_TTL_MS,
  FlowPoolUpscaleStore,
  UPSCALE_BROWSER,
  parseUpscaleDriverOutput,
  validateUpscaledMedia,
  type FlowPoolUpscaleRunner,
} from '../poolUpscale.js'
import {
  FlowError,
  computeSettledPlatformCredits,
  estimateFlowJobQuote,
  resolveFlowPricingConfig,
  sha256Bytes,
  sha256Hex,
} from '../protocol.js'
import { FlowServicePool, POOL_VERSION } from '../servicePool.js'
import type { FlowJobFinish, FlowJobInsert, FlowJobRecord, FlowStore } from '../store.js'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082',
  'hex',
)
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
const TINY_WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])
const TINY_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom'),
  Buffer.alloc(32, 0x11),
])
const TINY_WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x00, 0x00, 0x00])
const TINY_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>')

const SEAL_A = createHash('sha256').update('seal-a').digest('hex')
const SEAL_B = createHash('sha256').update('seal-b').digest('hex')
const JOB_1 = deterministicFlowJobId('upscale-test-job-1')
const JOB_2 = deterministicFlowJobId('upscale-test-job-2')
const JOB_3 = deterministicFlowJobId('upscale-test-job-3')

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
      if (!r || r.status === 'succeeded' || r.status === 'failed' || r.status === 'cancelled') return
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
    async touchCredential() {},
  }
}

function makeFakeBilling(
  store: FlowStore & { jobs: Map<string, FlowJobRecord> },
  initialBalances: Record<string, bigint>,
): FlowBilling {
  const pricing = resolveFlowPricingConfig()
  const balances = new Map<string, bigint>(Object.entries(initialBalances))
  return {
    pricing,
    quote(input) {
      return estimateFlowJobQuote(input, pricing)
    },
    async ensureBalance(userId, required) {
      const bal = balances.get(userId) ?? 0n
      if (bal < required) {
        throw new FlowError(402, 'FLOW_INSUFFICIENT_CREDITS', `balance=${bal} required=${required}`)
      }
    },
    async settle(input: FlowSettleInput): Promise<FlowSettleResult> {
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

describe('FlowPoolUpscaleStore (OCV5-1546)', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  it('stores atomically with 0700/0600 modes, enforces user isolation & 24h TTL, and prunes expired records', async () => {
    const root = await mkdtemp(join(tmpdir(), 'flow-upscale-store-'))
    dirs.push(root)
    const store = new FlowPoolUpscaleStore(root)
    const t0 = 1_750_000_000_000

    await store.record({
      jobId: JOB_1,
      userId: '100',
      slot: 2,
      epoch: 1001,
      kind: 'video',
      project: 'proj_abc12345',
      seal: SEAL_A,
      count: 2,
      mediaId: 'media_12345678',
      durationSec: 5,
      createdAt: t0,
    })

    const dirStat = await stat(join(root, 'pool-upscale-v1'))
    assert.equal(dirStat.mode & 0o777, 0o700)
    const fileStat = await stat(join(root, 'pool-upscale-v1', `${JOB_1}.json`))
    assert.equal(fileStat.mode & 0o777, 0o600)

    // Exact owner lookup within TTL succeeds
    const found = await store.lookup('100', JOB_1, t0 + FLOW_POOL_UPSCALE_TTL_MS)
    assert.deepEqual(found, {
      jobId: JOB_1,
      userId: '100',
      slot: 2,
      epoch: 1001,
      kind: 'video',
      project: 'proj_abc12345',
      seal: SEAL_A,
      count: 2,
      mediaId: 'media_12345678',
      durationSec: 5,
      createdAt: t0,
    })

    // Cross-tenant lookup rejected
    assert.equal(await store.lookup('200', JOB_1, t0 + 1000), null)
    // Invalid jobId rejected
    assert.equal(await store.lookup('100', '../etc/passwd', t0 + 1000), null)
    // Expired lookup rejected
    assert.equal(await store.lookup('100', JOB_1, t0 + FLOW_POOL_UPSCALE_TTL_MS + 1), null)

    // Subsequent record opportunistically prunes expired entries
    await store.record({
      jobId: JOB_2,
      userId: '100',
      slot: 2,
      epoch: 1001,
      kind: 'image',
      project: 'proj_def67890',
      seal: SEAL_B,
      count: 1,
      mediaId: '../invalid-media-id',
      createdAt: t0 + FLOW_POOL_UPSCALE_TTL_MS + 10_000,
    })
    const remaining = await readdir(join(root, 'pool-upscale-v1'))
    assert.deepEqual(remaining, [`${JOB_2}.json`])
    const found2 = await store.lookup('100', JOB_2, t0 + FLOW_POOL_UPSCALE_TTL_MS + 10_500)
    assert.ok(found2)
    assert.equal(found2.mediaId, undefined)
  })

  it('rejects invalid input on record, ignores corrupt/symlinked files, and supports removeByProject', async () => {
    const root = await mkdtemp(join(tmpdir(), 'flow-upscale-store-'))
    dirs.push(root)
    const store = new FlowPoolUpscaleStore(root)
    const t0 = 1_750_000_000_000

    await assert.rejects(
      store.record({
        jobId: 'bad-id',
        userId: '100',
        slot: 1,
        epoch: 1,
        kind: 'image',
        project: 'proj_12345678',
        seal: SEAL_A,
        count: 1,
      }),
    )
    await assert.rejects(
      store.record({
        jobId: JOB_1,
        userId: '100',
        slot: 1,
        epoch: 1,
        kind: 'image',
        project: '../bad',
        seal: SEAL_A,
        count: 1,
      }),
    )

    await store.record({
      jobId: JOB_1,
      userId: '100',
      slot: 1,
      epoch: 10,
      kind: 'image',
      project: 'proj_shared11',
      seal: SEAL_A,
      count: 1,
      createdAt: t0,
    })
    await store.record({
      jobId: JOB_2,
      userId: '100',
      slot: 2,
      epoch: 10,
      kind: 'image',
      project: 'proj_shared11',
      seal: SEAL_B,
      count: 1,
      createdAt: t0,
    })

    // Corrupt file and symlink must return null
    await writeFile(join(root, 'pool-upscale-v1', `${JOB_3}.json`), '{not-json')
    assert.equal(await store.lookup('100', JOB_3, t0 + 100), null)
    const outside = join(root, 'outside.json')
    await writeFile(outside, JSON.stringify({ jobId: JOB_3 }))
    await rm(join(root, 'pool-upscale-v1', `${JOB_3}.json`))
    await symlink(outside, join(root, 'pool-upscale-v1', `${JOB_3}.json`))
    assert.equal(await store.lookup('100', JOB_3, t0 + 100), null)

    // removeByProject only deletes matching slot + project
    await store.removeByProject(1, 'proj_shared11')
    assert.equal(await store.lookup('100', JOB_1, t0 + 100), null)
    assert.ok(await store.lookup('100', JOB_2, t0 + 100))
  })
})

describe('FlowServicePool.claimUpscale exclusivity (OCV5-1546)', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  it('enforces slot exclusivity across upscale, generation, cleanup, pause, and disk drift', async () => {
    const root = await mkdtemp(join(tmpdir(), 'flow-pool-upscale-'))
    dirs.push(root)
    const pool = new FlowServicePool(root, async () => true)
    await pool.configure(2, true)
    const epoch = pool.retentionEpoch(2)!

    // Wrong epoch or occupied slot cannot claim
    assert.equal(pool.claimUpscale(2, epoch - 1, new Set()), undefined)
    assert.equal(pool.claimUpscale(2, epoch, new Set([2])), undefined)

    // Claim succeeds and blocks pick, claimCleanup, second claimUpscale, and configure
    const release = pool.claimUpscale(2, epoch, new Set())
    assert.ok(release)
    assert.equal(pool.pick(new Set()), undefined)
    assert.equal(pool.claimCleanup(2, epoch), undefined)
    assert.equal(pool.claimUpscale(2, epoch, new Set()), undefined)
    assert.equal(pool.list(new Set()).find((m) => m.slot === 2)?.busy, true)
    await assert.rejects(pool.configure(2, false))

    // Idempotent release restores slot
    release()
    release()
    assert.equal(pool.list(new Set()).find((m) => m.slot === 2)?.busy, false)
    assert.equal(pool.pick(new Set()), 2)

    // Cleanup blocks claimUpscale
    const releaseCleanup = pool.claimCleanup(2, epoch)!
    assert.equal(pool.claimUpscale(2, epoch, new Set()), undefined)
    releaseCleanup()

    // External disk drift blocks claimUpscale
    await new FlowServicePool(root).configure(2, false)
    assert.equal(pool.claimUpscale(2, epoch, new Set()), undefined)
  })
})

describe('parseUpscaleDriverOutput, validateUpscaledMedia & UPSCALE_BROWSER guardrails', () => {
  it('validates MIME strictly and maps driver error codes to FlowError', () => {
    assert.equal(validateUpscaledMedia('video', TINY_MP4).mime, 'video/mp4')
    assert.equal(validateUpscaledMedia('image', TINY_PNG).mime, 'image/png')
    assert.equal(validateUpscaledMedia('image', TINY_JPEG).mime, 'image/jpeg')
    assert.equal(validateUpscaledMedia('image', TINY_WEBP).mime, 'image/webp')

    // Reject wrong MIME / SVG / webm / empty
    for (const [kind, buf] of [
      ['video', TINY_PNG],
      ['video', TINY_WEBM],
      ['video', Buffer.alloc(0)],
      ['image', TINY_MP4],
      ['image', TINY_SVG],
      ['image', Buffer.alloc(0)],
    ] as const) {
      assert.throws(
        () => validateUpscaledMedia(kind, buf),
        (err: unknown) => err instanceof FlowError && err.status === 409 && err.code === 'FLOW_UPSCALE_UNAVAILABLE',
      )
    }

    // Driver protocol framing
    const okVideo = parseUpscaleDriverOutput('video', Buffer.concat([Buffer.from('{"code":"ok"}\n'), TINY_MP4]))
    assert.equal(okVideo.mime, 'video/mp4')
    assert.deepEqual(okVideo.bytes, TINY_MP4)

    assert.throws(
      () => parseUpscaleDriverOutput('video', Buffer.from('{"code":"busy"}\n')),
      (err: unknown) => err instanceof FlowError && err.status === 409 && err.code === 'FLOW_UPSCALE_BUSY',
    )
    assert.throws(
      () => parseUpscaleDriverOutput('video', Buffer.from('{"code":"paid"}\n')),
      (err: unknown) =>
        err instanceof FlowError && err.status === 409 && err.code === 'FLOW_UPSCALE_PAID_NOT_SUPPORTED',
    )
    assert.throws(
      () => parseUpscaleDriverOutput('image', Buffer.from('{"code":"review"}\n')),
      (err: unknown) => err instanceof FlowError && err.status === 409 && err.code === 'FLOW_UPSCALE_UNAVAILABLE',
    )
    assert.throws(
      () => parseUpscaleDriverOutput('image', Buffer.from('not-json')),
      (err: unknown) => err instanceof FlowError && err.status === 409 && err.code === 'FLOW_UPSCALE_UNAVAILABLE',
    )
  })

  it('embeds seal check, zero-credit guardrail (including bare numeric 4K badges), and resolution mapping in UPSCALE_BROWSER', () => {
    assert.match(UPSCALE_BROWSER, /flowProjectSeal/)
    assert.doesNotMatch(UPSCALE_BROWSER, /ctx\.pages\(\)\.some/)
    assert.match(UPSCALE_BROWSER, /else if \(!job\.mediaId\)[\s\S]*review/)
    assert.match(UPSCALE_BROWSER, /aria-disabled/)
    assert.match(UPSCALE_BROWSER, /isEnabled/)
    assert.match(UPSCALE_BROWSER, /个点数\|点数\|积分/)
    assert.match(UPSCALE_BROWSER, /matchAll/)
    assert.match(UPSCALE_BROWSER, /1080p/)
    assert.match(UPSCALE_BROWSER, /4k\|2160p/)
    assert.match(UPSCALE_BROWSER, /2k/)
    assert.match(UPSCALE_BROWSER, /newPage\(\)/)
    assert.match(UPSCALE_BROWSER, /finally[\s\S]*t\.close\(\)/)

    // Verify exact credit-guard regex logic matches bare 4K coin badges & localized credit labels
    const checkPaid = (combinedText: string, maxCredits = 0): boolean => {
      const explicitCredit = /([1-9]\d*)\s*(?:(?:AI\s*)?(?:个点数|点数|积分|credits?|points?))/i.exec(combinedText)
      if (explicitCredit && Number(explicitCredit[1]) > maxCredits) return true
      const stripped = combinedText
        .replace(/\b\d{3,4}\s*[x×]\s*\d{3,4}\b/gi, ' ')
        .replace(/(?<![0-9a-z])(?:270p|360p|480p|720p|1080p|1440p|2160p|1k|2k|4k)(?![0-9a-z])/gi, ' ')
      for (const m of stripped.matchAll(/(?<!\d)([1-9]\d*)(?!\d)/g)) {
        if (Number(m[1]) > maxCredits) return true
      }
      return false
    }
    assert.equal(checkPaid('4K\n50'), true)
    assert.equal(checkPaid('4K (50 AI 积分)'), true)
    assert.equal(checkPaid('4K · 50 credits'), true)
    assert.equal(checkPaid('1080p (Upscaled)'), false)
    assert.equal(checkPaid('2K（高清重塑）'), false)
    assert.equal(checkPaid('1080p (1920x1080)'), false)
    assert.equal(checkPaid('2K (0 credits)'), false)
  })
})

describe('FlowBridgeHub pooled upscale lifecycle (OCV5-1546)', () => {
  const dirs: string[] = []
  const hubs: FlowBridgeHub[] = []

  afterEach(async () => {
    for (const h of hubs.splice(0)) await h.stop()
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  async function completePooledJob(
    hub: FlowBridgeHub,
    sessionId: string,
    jobId: string,
    payload: Buffer,
    mime: string,
    extra: { project: string; seal?: string; mediaId?: string; flowCredits?: number },
  ) {
    const wire = await hub.poll(sessionId, 100)
    assert.ok(wire)
    assert.equal(wire.job_id, jobId)
    await hub.heartbeat(wire.job_id, wire.job_nonce, sessionId)
    const sha = sha256Hex(payload)
    await hub.putChunk(wire.job_id, wire.job_nonce, sessionId, 0, 0, payload, sha)
    await hub.result(wire.job_id, sessionId, {
      job_nonce: wire.job_nonce,
      ok: true,
      flow_credits: extra.flowCredits ?? 0,
      flow_project_id: extra.project,
      flow_media_ids: extra.mediaId ? [extra.mediaId] : [],
      ...(extra.seal ? { project_seal: extra.seal } : {}),
      files: [{ idx: 0, mime, bytes: payload.length, sha256: sha, chunks: 1 }],
    })
  }

  it('records upscale origin without leaking project/mediaId to tenant, runs upscale, enforces busy/expired/offline, and redispatches queued work', async () => {
    const token = 'fbr_pool_upscale_test_token_0123456789'
    const dir = await mkdtemp(join(tmpdir(), 'flow-hub-upscale-'))
    dirs.push(dir)

    const pool = new FlowServicePool(dir, async () => true)
    const store = makeMemoryStore(token)
    const billing = makeFakeBilling(store, { '100': 1000n, '200': 1000n })

    const runnerCalls: Array<Parameters<FlowPoolUpscaleRunner>[0]> = []
    let holdUpscale: (() => void) | null = null
    let upscaleEntered: (() => void) | null = null
    const runner: FlowPoolUpscaleRunner = async (input) => {
      runnerCalls.push(input)
      if (holdUpscale) {
        upscaleEntered?.()
        await new Promise<void>((resolve) => {
          const done = holdUpscale
          holdUpscale = () => {
            done?.()
            resolve()
          }
        })
      }
      return input.kind === 'video'
        ? { bytes: TINY_MP4, mime: 'video/mp4' }
        : { bytes: TINY_PNG, mime: 'image/png' }
    }

    const hub = new FlowBridgeHub({
      personalStudio: true,
      servicePool: pool,
      upscaleRunner: runner,
      store,
      billing,
      stateRoot: dir,
      allowedUids: new Set(['100', '200']),
      concurrency: 2,
      queueMax: 10,
      queueWaitMs: 60_000,
      userInflightMax: 5,
      quotas: { imagePerHour: 30, imagePerDay: 100, videoPerHour: 15, videoPerDay: 50 },
      orphanGraceMs: 0,
    })
    await hub.start()
    hubs.push(hub)

    // Pool not provisioned yet -> offline
    assert.equal(hub.poolUpscaleOnline(), false)
    await assert.rejects(
      hub.upscalePooled('100', JOB_1, '1080p', new AbortController().signal),
      (err: unknown) => err instanceof FlowError && err.status === 503 && err.code === 'FLOW_UPSCALE_UNAVAILABLE',
    )

    // Connect pool worker and activate slot 1
    const hello = await hub.hello({
      credentialId: 'cred-1',
      bridgeVersion: POOL_VERSION,
      hostnameHash: null,
      maxConcurrency: 2,
    })
    await hub.configurePool(1, true)
    assert.equal(hub.poolUpscaleOnline(), true)

    // 1. Complete a pooled video job (with mediaId + seal)
    const videoJobId = await hub.submit('100', null, {
      kind: 'video',
      mode: 't2v',
      model: 'omni-1.2-flash',
      prompt: 'ocean waves',
      aspect: '16:9',
      durationSec: 5,
      sources: [],
      timeoutSec: 180,
    })
    await completePooledJob(hub, hello.session_id, videoJobId, TINY_MP4, 'video/mp4', {
      project: 'proj_video001',
      seal: SEAL_A,
      mediaId: 'media_vid_00001',
      flowCredits: 15,
    })

    // Tenant view & DB row MUST NOT leak flow_project_id or flow_media_ids
    const view = await hub.view('100', videoJobId, 0)
    assert.ok(view)
    assert.equal(view.flow_project_id, null)
    assert.deepEqual(view.flow_media_ids, [])
    const dbRow = await store.findJob('100', videoJobId)
    assert.equal(dbRow?.flowProjectId, null)
    assert.deepEqual(dbRow?.flowMediaIds, [])

    // 2. Upscale video 1080p succeeds with durationMs and maxFlowCredits=0
    const controller = new AbortController()
    const videoUp = await hub.upscalePooled('100', videoJobId, '1080p', controller.signal)
    assert.equal(videoUp.mime, 'video/mp4')
    assert.deepEqual(videoUp.bytes, TINY_MP4)
    assert.equal(videoUp.durationMs, 5000)
    assert.equal(runnerCalls.length, 1)
    assert.deepEqual(runnerCalls[0], {
      slot: 1,
      project: 'proj_video001',
      seal: SEAL_A,
      count: 1,
      kind: 'video',
      scale: '1080p',
      mediaId: 'media_vid_00001',
      maxFlowCredits: 0,
      signal: controller.signal,
    })

    // 3. Cross-tenant & unknown job -> FLOW_UPSCALE_EXPIRED (404)
    await assert.rejects(
      hub.upscalePooled('200', videoJobId, '1080p', controller.signal),
      (err: unknown) => err instanceof FlowError && err.status === 404 && err.code === 'FLOW_UPSCALE_EXPIRED',
    )
    await assert.rejects(
      hub.upscalePooled('100', JOB_3, '1080p', controller.signal),
      (err: unknown) => err instanceof FlowError && err.status === 404 && err.code === 'FLOW_UPSCALE_EXPIRED',
    )

    // 4. Disallowed user -> 503 FLOW_UPSCALE_UNAVAILABLE
    await assert.rejects(
      hub.upscalePooled('999', videoJobId, '1080p', controller.signal),
      (err: unknown) => err instanceof FlowError && err.status === 503 && err.code === 'FLOW_UPSCALE_UNAVAILABLE',
    )

    // 5. Image job upscale omits durationMs AND works with mediaId-only (no seal, e.g. Flow Chats nav UI)
    const imgJobId = await hub.submit('100', null, {
      kind: 'image',
      mode: 't2i',
      model: 'nano3',
      prompt: 'mountain sunrise',
      aspect: '16:9',
      durationSec: null,
      sources: [],
      timeoutSec: 180,
    })
    await completePooledJob(hub, hello.session_id, imgJobId, TINY_PNG, 'image/png', {
      project: 'proj_image001',
      mediaId: 'media_img_00001',
    })
    const imgUp = await hub.upscalePooled('100', imgJobId, '4k', controller.signal)
    assert.equal(imgUp.mime, 'image/png')
    assert.equal('durationMs' in imgUp, false)
    assert.equal(runnerCalls[1]?.seal, undefined)
    assert.equal(runnerCalls[1]?.mediaId, 'media_img_00001')

    // 6. Concurrent upscale conflict -> FLOW_UPSCALE_BUSY (409), and queued job dispatches on release
    let releaseHold!: () => void
    const entered = new Promise<void>((resolve) => {
      upscaleEntered = resolve
    })
    holdUpscale = () => {}
    const pendingUpscale = hub.upscalePooled('100', videoJobId, '4k', controller.signal)
    await entered
    releaseHold = holdUpscale!

    // Second upscale on same slot hits FLOW_UPSCALE_BUSY
    await assert.rejects(
      hub.upscalePooled('100', imgJobId, '1080p', controller.signal),
      (err: unknown) => err instanceof FlowError && err.status === 409 && err.code === 'FLOW_UPSCALE_BUSY',
    )

    // Queue a generation job while slot 1 is busy upscaling; start a poll waiter
    const queuedJobId = await hub.submit('100', null, {
      kind: 'image',
      mode: 't2i',
      model: 'nano3',
      prompt: 'queued while upscaling',
      aspect: '16:9',
      durationSec: null,
      sources: [],
      timeoutSec: 180,
    })
    const pollPromise = hub.poll(hello.session_id, 5000)

    // Release upscale -> finally runs dispatchQueued(), waking poll waiter with queuedJobId
    releaseHold()
    holdUpscale = null
    upscaleEntered = null
    await pendingUpscale
    const dispatched = await pollPromise
    assert.ok(dispatched)
    assert.equal(dispatched.job_id, queuedJobId)

    // While queuedJobId is dispatched/running on slot 1, upscale hits FLOW_UPSCALE_BUSY
    await assert.rejects(
      hub.upscalePooled('100', videoJobId, '1080p', controller.signal),
      (err: unknown) => err instanceof FlowError && err.status === 409 && err.code === 'FLOW_UPSCALE_BUSY',
    )

    // Finish queuedJobId, then pause slot 1 -> upscale hits FLOW_UPSCALE_UNAVAILABLE (409)
    await hub.result(dispatched.job_id, hello.session_id, {
      job_nonce: dispatched.job_nonce,
      ok: false,
      error_code: 'FLOW_STUDIO_BROWSER_SETUP',
    })
    await hub.configurePool(1, false)
    assert.equal(hub.poolUpscaleOnline(), false)
    await assert.rejects(
      hub.upscalePooled('100', videoJobId, '1080p', controller.signal),
      (err: unknown) => err instanceof FlowError && err.status === 409 && err.code === 'FLOW_UPSCALE_UNAVAILABLE',
    )
  })
})
