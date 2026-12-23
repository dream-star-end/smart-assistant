import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { signAccess } from '../../auth/jwt.js'
import { ConfigError, loadConfig } from '../../config.js'
import {
  FLOW_POOL_BROWSER_ENABLED_ENV_KEY,
  flowPoolBrowserContainerEnv,
  stripHotContainerEnv,
} from '../../agent-sandbox/v3supervisor/containerEnv.js'
import { runIdleSweepTick } from '../../agent-sandbox/v3idleSweep.js'
import { runStaleRuntimeRollPass } from '../../agent-sandbox/v3staleRuntimeRoll.js'
import { apiKeyServices, handleAdminPoolsList } from '../../http/admin/pools.js'
import { extractAgentBrowserAgentId } from '../../http/containerApiProxy.js'
import { handleCreateLiveBrowserStreamTicket } from '../../http/liveBrowserTicket.js'
import { tryHandleContainerApiProxy } from '../../http/routes/preRouteDispatch.js'
import type { CommercialHttpDeps, RequestContext } from '../../http/handlers.js'
import { LiveBrowserTicketStore } from '../../ws/liveBrowserTickets.js'
import type { FlowBilling, FlowSettleInput, FlowSettleResult } from '../billing.js'
import { FlowBridgeHub } from '../hub.js'
import {
  DEFAULT_FLOW_POOL_CONTAINER,
  FLOW_POOL_AGENT_ID_RE,
  assertFlowPoolContainerName,
  flowPoolContainerName,
  isFlowPoolAgentId,
} from '../poolContainer.js'
import type { FlowPoolUpscaleRunner } from '../poolUpscale.js'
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

const JWT_SECRET = 'commercial-flow-pool-test-secret-32chars!'
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082',
  'hex',
)

function makeFakeRes() {
  const headers = new Map<string, string>()
  let statusCode = 0
  let body = ''
  const res = {
    statusCode: 0,
    headersSent: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value))
    },
    writeHead(code: number, hdrs?: Record<string, string | number>) {
      statusCode = code
      ;(res as { statusCode: number }).statusCode = code
      ;(res as { headersSent: boolean }).headersSent = true
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers.set(k.toLowerCase(), String(v))
        }
      }
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += chunk.toString()
      ;(res as { headersSent: boolean }).headersSent = true
    },
  } as unknown as ServerResponse
  return {
    res,
    headers,
    get statusCode() {
      return statusCode || res.statusCode
    },
    json() {
      return body ? JSON.parse(body) : null
    },
  }
}

const noopLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return this
  },
} as any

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

describe('poolContainer utilities & OC_FLOW_POOL_UID config validation', () => {
  it('validates Flow pool agent IDs and container names strictly', () => {
    assert.equal(FLOW_POOL_AGENT_ID_RE.source, '^flow-(?:pool|music)-[1-4]$')
    for (const slot of [1, 2, 3, 4]) {
      assert.equal(isFlowPoolAgentId(`flow-pool-${slot}`), true)
      assert.equal(isFlowPoolAgentId(`flow-music-${slot}`), true)
    }
    for (const bad of ['flow-pool-0', 'flow-pool-5', 'flow-music-0', 'flow-music-5', 'studio-flow', 'main', 'flow-pool-1-extra']) {
      assert.equal(isFlowPoolAgentId(bad), false)
    }
    assert.equal(flowPoolContainerName(3), DEFAULT_FLOW_POOL_CONTAINER)
    assert.equal(flowPoolContainerName(900001), 'oc-v5-u900001')
    for (const badUid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => flowPoolContainerName(badUid), RangeError)
    }
    assert.equal(assertFlowPoolContainerName('oc-v5-u900001'), 'oc-v5-u900001')
    for (const badName of ['oc-v5-u0', 'oc-v5-u01', 'oc-v5-u3;id', 'evil', '']) {
      assert.throws(() => assertFlowPoolContainerName(badName), RangeError)
    }
  })

  it('parses OC_FLOW_POOL_UID as optional positive integer and rejects malformed values', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/db',
      REDIS_URL: 'redis://127.0.0.1:6379/0',
    }
    assert.equal(loadConfig(baseEnv).OC_FLOW_POOL_UID, undefined)
    assert.equal(loadConfig({ ...baseEnv, OC_FLOW_POOL_UID: '   ' }).OC_FLOW_POOL_UID, undefined)
    assert.equal(loadConfig({ ...baseEnv, OC_FLOW_POOL_UID: '900001' }).OC_FLOW_POOL_UID, 900001)
    for (const bad of ['0', '-1', '01', 'abc', '3.14', '12345678901']) {
      assert.throws(() => loadConfig({ ...baseEnv, OC_FLOW_POOL_UID: bad }), ConfigError)
    }
  })
})

describe('Commercial FlowServicePool & FlowBridgeHub (non-personalStudio)', () => {
  const dirs: string[] = []
  const hubs: FlowBridgeHub[] = []

  afterEach(async () => {
    for (const h of hubs.splice(0)) await h.stop()
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  it('supports commercial poolUid container, blocks unprovisioned pool with 503 FLOW_POOL_PAUSED, and runs generation/music/upscale for commercial tenants', async () => {
    const token = 'fbr_commercial_pool_token_0123456789'
    const dir = await mkdtemp(join(tmpdir(), 'flow-commercial-pool-'))
    dirs.push(dir)

    const pool = new FlowServicePool(dir, {
      container: 'oc-v5-u900001',
      verify: async () => true,
    })
    assert.equal(pool.container, 'oc-v5-u900001')
    // Legacy constructor signatures remain intact
    assert.equal(new FlowServicePool(dir, 'oc-v5-u88').container, 'oc-v5-u88')
    assert.equal(new FlowServicePool(dir, async () => true).container, 'oc-v5-u3')

    const store = makeMemoryStore(token)
    const billing = makeFakeBilling(store, { '247': 1000n })
    const upscaleCalls: Array<Parameters<FlowPoolUpscaleRunner>[0]> = []
    const hub = new FlowBridgeHub({
      personalStudio: false,
      poolUid: 900001,
      poolContainer: 'oc-v5-u900001',
      servicePool: pool,
      upscaleRunner: async (input) => {
        upscaleCalls.push(input)
        return { bytes: TINY_PNG, mime: 'image/png' }
      },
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

    assert.equal(hub.poolUid, 900001)
    assert.equal(hub.poolContainer, 'oc-v5-u900001')
    assert.ok(hub.poolView())
    assert.equal(hub.poolView()?.managed, false)

    const hello = await hub.hello({
      credentialId: 'cred-1',
      bridgeVersion: POOL_VERSION,
      hostnameHash: null,
      maxConcurrency: 2,
    })

    // Commercial pool-only mode with 0 configured slots must NOT spill to gflow-cli
    assert.equal(hub.bridgeOnline(), false)
    await assert.rejects(
      hub.submit('247', null, {
        kind: 'image',
        mode: 't2i',
        model: 'nano3',
        prompt: 'commercial cat',
        aspect: '16:9',
        durationSec: null,
        sources: [],
        timeoutSec: 180,
      }),
      (err: unknown) => err instanceof FlowError && err.status === 503 && err.code === 'FLOW_POOL_PAUSED',
    )

    // Activate slot 1 and music channel
    await hub.configurePool(1, true)
    assert.equal(hub.bridgeOnline(), true)
    assert.equal(hub.studioBrowserOnline('247'), true)
    assert.equal(hub.poolUpscaleOnline(), true)
    assert.equal(hub.musicReady(), false)

    await hub.configureMusic(1, true, async () => true)
    assert.equal(hub.musicReady(), true)
    const musicSlot = await hub.withMusic('247', async (slot) => slot)
    assert.equal(musicSlot, 1)

    // Submit & complete pooled image job for non-uid-3 commercial user
    const jobId = await hub.submit('247', null, {
      kind: 'image',
      mode: 't2i',
      model: 'nano3',
      prompt: 'commercial skyline',
      aspect: '16:9',
      durationSec: null,
      sources: [],
      timeoutSec: 180,
    })
    const wire = await hub.poll(hello.session_id, 100)
    assert.ok(wire)
    assert.equal(wire.studio_browser, true)
    assert.equal(wire.pool_slot, 1)

    await hub.heartbeat(wire.job_id, wire.job_nonce, hello.session_id)
    const sha = sha256Hex(TINY_PNG)
    await hub.putChunk(wire.job_id, wire.job_nonce, hello.session_id, 0, 0, TINY_PNG, sha)
    await hub.result(wire.job_id, hello.session_id, {
      job_nonce: wire.job_nonce,
      ok: true,
      flow_credits: 0,
      flow_project_id: 'proj_comm_001',
      flow_media_ids: ['media_comm_001'],
      files: [{ idx: 0, mime: 'image/png', bytes: TINY_PNG.length, sha256: sha, chunks: 1 }],
    })

    // Upscale uses the injected commercial pool container
    const up = await hub.upscalePooled('247', jobId, '4k', new AbortController().signal)
    assert.equal(up.mime, 'image/png')
    assert.equal(upscaleCalls.length, 1)
    assert.equal(upscaleCalls[0]?.container, 'oc-v5-u900001')
  })

  it('preserves personalStudio fallback to personal browser when 0 slots are managed', async () => {
    const token = 'fbr_personal_fallback_token_0123456'
    const dir = await mkdtemp(join(tmpdir(), 'flow-personal-fallback-'))
    dirs.push(dir)

    const pool = new FlowServicePool(dir, async () => true)
    const store = makeMemoryStore(token)
    const billing = makeFakeBilling(store, { '3': 1000n })
    const hub = new FlowBridgeHub({
      personalStudio: true,
      servicePool: pool,
      store,
      billing,
      stateRoot: dir,
      allowedUids: new Set(['3']),
      concurrency: 1,
      queueMax: 10,
      queueWaitMs: 60_000,
      userInflightMax: 5,
      quotas: { imagePerHour: 30, imagePerDay: 100, videoPerHour: 15, videoPerDay: 50 },
      orphanGraceMs: 0,
    })
    await hub.start()
    hubs.push(hub)

    assert.equal(hub.poolUid, 3)
    assert.equal(hub.poolContainer, 'oc-v5-u3')
    const hello = await hub.hello({
      credentialId: 'cred-1',
      bridgeVersion: POOL_VERSION,
      hostnameHash: null,
      maxConcurrency: 1,
    })
    assert.equal(hub.bridgeOnline(), true)
    const jobId = await hub.submit('3', null, {
      kind: 'image',
      mode: 't2i',
      model: 'nano3',
      prompt: 'personal fallback',
      aspect: '16:9',
      durationSec: null,
      sources: [],
      timeoutSec: 180,
    })
    const wire = await hub.poll(hello.session_id, 100)
    assert.equal(wire?.job_id, jobId)
    assert.equal(wire?.studio_browser, true)
    assert.equal(wire?.pool_slot, undefined)
  })
})

describe('Container env isolation & idleSweep/staleRuntimeRoll protection for flowPoolUid', () => {
  it('injects OC_FLOW_POOL_BROWSER_ENABLED=1 ONLY for flowPoolUid and preserves it through hot env stripping', () => {
    assert.deepEqual(flowPoolBrowserContainerEnv(900001, 900001), [`${FLOW_POOL_BROWSER_ENABLED_ENV_KEY}=1`])
    assert.deepEqual(flowPoolBrowserContainerEnv(247, 900001), [])
    assert.deepEqual(flowPoolBrowserContainerEnv(3, 900001), [])
    assert.deepEqual(flowPoolBrowserContainerEnv(3, undefined), [])
    assert.deepEqual(flowPoolBrowserContainerEnv(3, 3), [`${FLOW_POOL_BROWSER_ENABLED_ENV_KEY}=1`])

    const stripped = stripHotContainerEnv(
      [`${FLOW_POOL_BROWSER_ENABLED_ENV_KEY}=1`, 'OC_PROMPT_QUEUE_V1=1'],
      { OC_V3_STRIP_HOT_CONTAINER_ENV: '1' },
    )
    assert.deepEqual(stripped, [`${FLOW_POOL_BROWSER_ENABLED_ENV_KEY}=1`])
  })

  it('never sweeps flowPoolUid in runIdleSweepTick or runStaleRuntimeRollPass', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    let connectCount = 0
    const fakePool = {
      async query(sql: string, params: unknown[] = []) {
        queries.push({ sql, params })
        if (sql.includes('FROM agent_containers c')) {
          return {
            rowCount: 1,
            rows: [{ id: '501', user_id: '900001', container_internal_id: 'docker-pool-501' }],
          }
        }
        return { rowCount: 0, rows: [] }
      },
      async connect() {
        connectCount++
        throw new Error('flowPoolUid row should never enter sweepOneRow')
      },
    }

    const tick = await runIdleSweepTick(
      {
        flowPoolUid: 900001,
        pool: fakePool as any,
        docker: {} as any,
        image: 'openclaude/openclaude-runtime:test',
      },
      { idleCutoffMin: 30, batchLimit: 10 },
    )
    assert.equal(tick.scanned, 0)
    assert.equal(tick.swept, 0)
    assert.equal(connectCount, 0)
    const selectCall = queries.find((q) => q.sql.includes('FROM agent_containers c'))
    assert.ok(selectCall)
    assert.match(selectCall.sql, /AND \(\$4::bigint IS NULL OR c\.user_id <> \$4::bigint\)/)
    assert.equal(selectCall.params[3], '900001')

    // Also verify runStaleRuntimeRollPass excludes and skips flowPoolUid
    const prevChannel = process.env.OC_RUNTIME_CHANNEL
    process.env.OC_RUNTIME_CHANNEL = 'v5'
    try {
      const rollQueries: Array<{ sql: string; params: unknown[] }> = []
      const rollPool = {
        async query(sql: string, params: unknown[] = []) {
          rollQueries.push({ sql, params })
          if (sql.includes('FROM deploy_state')) {
            return { rowCount: 1, rows: [{ phase: 'stable', candidate_slot: null, lock_version: '1' }] }
          }
          if (sql.includes('FROM agent_containers c')) {
            return {
              rowCount: 1,
              rows: [{ id: '501', user_id: '900001', container_internal_id: 'docker-pool-501', update_required: false }],
            }
          }
          return { rowCount: 0, rows: [] }
        },
        async connect() {
          throw new Error('flowPoolUid must never enter stale roll tx')
        },
      }
      const roll = await runStaleRuntimeRollPass(
        {
          flowPoolUid: 900001,
          pool: rollPool as any,
          docker: {
            getContainer() {
              throw new Error('flowPoolUid must never be inspected by stale roll')
            },
          } as any,
          image: 'openclaude/openclaude-runtime:test',
          runtimeTuple: { imageId: 'sha256:new', ccbBaselineReady: true },
        },
        { quietMin: 5, remainingBudget: 5, cursor: { afterId: 0 } },
      )
      assert.equal(roll.scanned, 0)
      assert.equal(roll.swept, 0)
      const rollSelect = rollQueries.find((q) => q.sql.includes('FROM agent_containers c'))
      assert.ok(rollSelect)
      assert.match(rollSelect.sql, /AND \(\$5::bigint IS NULL OR c\.user_id <> \$5::bigint\)/)
      assert.equal(rollSelect.params[4], '900001')
    } finally {
      if (prevChannel === undefined) Reflect.deleteProperty(process.env, 'OC_RUNTIME_CHANNEL')
      else process.env.OC_RUNTIME_CHANNEL = prevChannel
    }
  })
})

describe('Admin pools & Flow-pool LiveBrowser WS/HTTP targeting', () => {
  it('allows non-uid-3 admin to view google_flow & google-audio pools when enabled', async () => {
    const { token } = await signAccess({ sub: '99', role: 'admin' }, JWT_SECRET)
    const fakeRes = makeFakeRes()
    await handleAdminPoolsList(
      { headers: { authorization: `Bearer ${token}` } } as IncomingMessage,
      fakeRes.res,
      {} as RequestContext,
      {
        jwtSecret: JWT_SECRET,
        flowHub: {
          poolView: () => ({ worker: true, managed: true, allUsers: true, members: [], queued: 0 }),
        },
      } as unknown as CommercialHttpDeps,
    )
    assert.equal(fakeRes.statusCode, 200)
    const body = fakeRes.json()
    assert.ok(body.google_flow)
    assert.ok(body.pools.some((p: { service: string }) => p.service === 'google-audio'))

    // Even without flowHub, studioCreativeEnabled exposes google-audio
    const fakeRes2 = makeFakeRes()
    await handleAdminPoolsList(
      { headers: { authorization: `Bearer ${token}` } } as IncomingMessage,
      fakeRes2.res,
      {} as RequestContext,
      {
        jwtSecret: JWT_SECRET,
        studioCreativeEnabled: true,
      } as unknown as CommercialHttpDeps,
    )
    assert.equal(fakeRes2.statusCode, 200)
    const body2 = fakeRes2.json()
    assert.equal(body2.google_flow, undefined)
    assert.ok(body2.pools.some((p: { service: string }) => p.service === 'google-audio'))
    assert.ok(apiKeyServices(true).includes('google-audio'))
    assert.ok(!apiKeyServices(false).includes('google-audio'))
  })

  it('enforces admin-only + DB active admin + poolUid targeting on WS stream-ticket', async () => {
    const tickets = new LiveBrowserTicketStore()
    const { token: userToken } = await signAccess({ sub: '247', role: 'user' }, JWT_SECRET)
    const { token: adminToken } = await signAccess({ sub: '10', role: 'admin' }, JWT_SECRET)
    const fakeCtx = {
      requestId: 'req-lb',
      clientIp: '127.0.0.1',
      authBoundIp: '127.0.0.1',
      userAgent: 'test',
      log: noopLogger,
    } as RequestContext

    const activeAdminPool = {
      async query(_sql: string, params: unknown[]) {
        const roles = params[1] as string[]
        if (params[0] === '10' && roles.includes('admin')) {
          return { rowCount: 1, rows: [{ id: '10', role: 'admin' }] }
        }
        return { rowCount: 0, rows: [] }
      },
    }

    // 1. Non-admin -> 403 for flow-pool-1 and flow-music-2
    for (const agentId of ['flow-pool-1', 'flow-music-2']) {
      await assert.rejects(
        handleCreateLiveBrowserStreamTicket(
          {
            method: 'POST',
            url: `/api/agents/${agentId}/browser/stream-ticket`,
            headers: { authorization: `Bearer ${userToken}` },
          } as IncomingMessage,
          makeFakeRes().res,
          fakeCtx,
          {
            jwtSecret: JWT_SECRET,
            v3Supervisor: { pool: activeAdminPool } as any,
            verifyActiveAccount: async () => true,
            liveBrowserTickets: tickets,
            liveBrowserStreamAvailable: () => true,
            flowHub: { poolUid: 900001 } as any,
          } as unknown as CommercialHttpDeps,
        ),
        { status: 403 },
      )
    }

    // 2. Admin revoked in DB -> 403
    const revokedAdminPool = {
      async query() {
        return { rowCount: 0, rows: [] }
      },
    }
    await assert.rejects(
      handleCreateLiveBrowserStreamTicket(
        {
          method: 'POST',
          url: '/api/agents/flow-pool-1/browser/stream-ticket',
          headers: { authorization: `Bearer ${adminToken}` },
        } as IncomingMessage,
        makeFakeRes().res,
        fakeCtx,
        {
          jwtSecret: JWT_SECRET,
          v3Supervisor: { pool: revokedAdminPool } as any,
          verifyActiveAccount: async () => true,
          liveBrowserTickets: tickets,
          liveBrowserStreamAvailable: () => true,
          flowHub: { poolUid: 900001 } as any,
        } as unknown as CommercialHttpDeps,
      ),
      { status: 403 },
    )

    // 3. Active admin but poolUid unconfigured -> 403
    await assert.rejects(
      handleCreateLiveBrowserStreamTicket(
        {
          method: 'POST',
          url: '/api/agents/flow-pool-1/browser/stream-ticket',
          headers: { authorization: `Bearer ${adminToken}` },
        } as IncomingMessage,
        makeFakeRes().res,
        fakeCtx,
        {
          jwtSecret: JWT_SECRET,
          v3Supervisor: { pool: activeAdminPool } as any,
          verifyActiveAccount: async () => true,
          liveBrowserTickets: tickets,
          liveBrowserStreamAvailable: () => true,
          flowHub: { poolUid: undefined } as any,
        } as unknown as CommercialHttpDeps,
      ),
      { status: 403 },
    )

    // 4. Active DB admin with poolUid=900001 -> ticket minted for 900001n (not admin's 10n!)
    const okRes = makeFakeRes()
    await handleCreateLiveBrowserStreamTicket(
      {
        method: 'POST',
        url: '/api/agents/flow-pool-1/browser/stream-ticket',
        headers: { authorization: `Bearer ${adminToken}` },
      } as IncomingMessage,
      okRes.res,
      fakeCtx,
      {
        jwtSecret: JWT_SECRET,
        v3Supervisor: { pool: activeAdminPool } as any,
        verifyActiveAccount: async () => true,
        liveBrowserTickets: tickets,
        liveBrowserStreamAvailable: () => true,
        flowHub: { poolUid: 900001 } as any,
      } as unknown as CommercialHttpDeps,
    )
    assert.equal(okRes.statusCode, 201)
    const consumed = tickets.consume(okRes.json().ticket)
    assert.equal(consumed?.uid, 900001n)
    assert.equal(consumed?.agentId, 'flow-pool-1')
  })

  it('enforces admin-only + DB active admin + poolUid container routing in tryHandleContainerApiProxy', async () => {
    assert.equal(extractAgentBrowserAgentId('/api/agents/flow-pool-1/browser/live'), 'flow-pool-1')
    assert.equal(extractAgentBrowserAgentId('/api/agents/flow-music-4/browser/action'), 'flow-music-4')
    assert.equal(extractAgentBrowserAgentId('/api/agents/main/skills'), null)

    const { token: userToken } = await signAccess({ sub: '247', role: 'user' }, JWT_SECRET)
    const { token: adminToken } = await signAccess({ sub: '10', role: 'admin' }, JWT_SECRET)
    const extractToken = (req: IncomingMessage) =>
      String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')

    // 1. Non-admin blocked with 403 before ensureContainerReady
    let ensured: bigint[] = []
    const resUser = makeFakeRes()
    const handledUser = await tryHandleContainerApiProxy({
      req: {
        method: 'GET',
        url: '/api/agents/flow-pool-1/browser/live',
        headers: { authorization: `Bearer ${userToken}`, host: 'localhost' },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage,
      res: resUser.res,
      path: '/api/agents/flow-pool-1/browser/live',
      method: 'GET',
      deps: {
        jwtSecret: JWT_SECRET,
        bridgeSecret: 'bridge-secret-test',
        v3Supervisor: { pool: { query: async () => assert.fail('should not query DB for non-admin') } } as any,
        flowHub: { poolUid: 900001 } as any,
        ensureContainerReady: async (uid: bigint) => {
          ensured.push(uid)
        },
      } as unknown as CommercialHttpDeps,
      httpLogger: noopLogger,
      extractToken,
      extractContainerUnready: () => null,
    })
    assert.equal(handledUser, true)
    assert.equal(resUser.statusCode, 403)
    assert.deepEqual(ensured, [])

    // 2. Active DB admin with poolUid=900001 routes BOTH ensureContainerReady AND container lookup to 900001
    ensured = []
    const containerLookupUids: string[] = []
    const resAdmin = makeFakeRes()
    const handledAdmin = await tryHandleContainerApiProxy({
      req: {
        method: 'GET',
        url: '/api/agents/flow-pool-1/browser/live',
        headers: {
          authorization: `Bearer ${adminToken}`,
          host: 'localhost',
          'x-oc-host-scope': '1',
        },
        socket: { remoteAddress: '127.0.0.1' },
        [Symbol.asyncIterator]: async function* () {},
      } as unknown as IncomingMessage,
      res: resAdmin.res,
      path: '/api/agents/flow-pool-1/browser/live',
      method: 'GET',
      deps: {
        jwtSecret: JWT_SECRET,
        bridgeSecret: 'bridge-secret-test',
        v3Supervisor: {
          pool: {
            async query(sql: string, params: unknown[]) {
              if (sql.includes('FROM users')) {
                assert.deepEqual(params, ['10', ['admin']])
                return { rowCount: 1, rows: [{ id: '10', role: 'admin' }] }
              }
              if (sql.includes('FROM agent_containers')) {
                containerLookupUids.push(String(params[0]))
                return { rowCount: 0, rows: [] }
              }
              return { rowCount: 0, rows: [] }
            },
          },
          docker: {} as any,
        } as any,
        flowHub: { poolUid: 900001 } as any,
        ensureContainerReady: async (uid: bigint) => {
          ensured.push(uid)
        },
      } as unknown as CommercialHttpDeps,
      httpLogger: noopLogger,
      extractToken,
      extractContainerUnready: () => null,
    })
    assert.equal(handledAdmin, true)
    assert.deepEqual(ensured, [900001n])
    assert.deepEqual(containerLookupUids, ['900001'])
    assert.equal(resAdmin.statusCode, 503) // container not running in mock DB, after routing to 900001

    // 3. Active DB admin without poolUid -> 403
    ensured = []
    const resNoPool = makeFakeRes()
    const handledNoPool = await tryHandleContainerApiProxy({
      req: {
        method: 'POST',
        url: '/api/agents/flow-music-2/browser/action',
        headers: { authorization: `Bearer ${adminToken}`, host: 'localhost' },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage,
      res: resNoPool.res,
      path: '/api/agents/flow-music-2/browser/action',
      method: 'POST',
      deps: {
        jwtSecret: JWT_SECRET,
        bridgeSecret: 'bridge-secret-test',
        v3Supervisor: {
          pool: {
            async query() {
              return { rowCount: 1, rows: [{ id: '10', role: 'admin' }] }
            },
          },
        } as any,
        flowHub: { poolUid: undefined } as any,
        ensureContainerReady: async (uid: bigint) => {
          ensured.push(uid)
        },
      } as unknown as CommercialHttpDeps,
      httpLogger: noopLogger,
      extractToken,
      extractContainerUnready: () => null,
    })
    assert.equal(handledNoPool, true)
    assert.equal(resNoPool.statusCode, 403)
    assert.deepEqual(ensured, [])
  })
})
