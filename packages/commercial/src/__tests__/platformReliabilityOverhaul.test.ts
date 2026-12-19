/**
 * Platform Reliability Overhaul regression suite (Slice 5 / OCV5-933):
 *   1. Antigravity `orchestrator-neon` / `orchestrator-carbon` sub-call relay
 *      allowlist & billable target resolution (zero 403 crashes, strict single-model isolation).
 *   2. Gateway `turnFailureCodeExtractor` + `turn_dispatch_inbox.user_failure_code`
 *      deterministic backfill on crashed / failed turns (zero NULL black box, zero secret leak).
 *   3. Gateway `v3ToolFailureReporter` bounded 50-entry sanitized diagnostic ring
 *      persisted under `tool-failure-report.d/diagnostics/` even after master drain.
 *   4. Marketplace deterministic static auto-precheck (`{ passed, riskLevel, checks, estimatedSlaHours: 24 }`)
 *      and >24h `pending` `slaOverdue: true` + ops warning log.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, afterEach, describe, test } from 'node:test'

import type { ToolCalledEvent } from '@openclaude/protocol'
import type { ContainerIdentityRepo } from '../auth/containerIdentity.js'
import type { AntigravityUsageRow } from '../http/internalAntigravityRelay.js'

const isolatedHome = await mkdtemp(join(tmpdir(), 'oc-platform-rel-'))
process.env.OPENCLAUDE_HOME = isolatedHome

const { hashSecret } = await import('../auth/containerIdentity.js')
const {
  _resetAntigravityRelayRoutesForTests,
  mintAntigravityRelayRoute,
} = await import('../billing/antigravityRouteContext.js')
const {
  ANTIGRAVITY_ORCHESTRATOR_SUBCALL_UPSTREAM_MODELS,
  antigravityRelayAllowedUpstreamModels,
  canonicalizeAntigravityMeteredUpstream,
  isCompositeAntigravityOrchestratorRoute,
  resolveAntigravityBillableTarget,
} = await import('../http/antigravityOrchestratorAllowlist.js')
const {
  ANTIGRAVITY_RELAY_PREFIX,
  _antigravityInflightForTests,
  makeAntigravityRelayHandler,
} = await import('../http/internalAntigravityRelay.js')
const {
  antigravityUsageCostOrNull,
  planAntigravitySettle,
  resolveAntigravityBillableTarget: resolveSettleBillableTarget,
  sumAntigravityRelayUsage,
} = await import('../billing/antigravitySettle.js')
const {
  MARKETPLACE_ESTIMATED_SLA_HOURS,
  evaluateMarketplacePendingSla,
  resetMarketplaceSlaAlertCacheForTests,
  runMarketplaceAutoPrecheck,
} = await import('../marketplace/marketplaceAutoPrecheck.js')

const { closeSessionsDb } = await import('@openclaude/storage')
const {
  admitTurnDispatch,
  buildTurnDispatchStateResponse,
  getTurnDispatchState,
  inboxRunning,
  inboxSinkStageFailed,
  inboxSinkStagedByDispatch,
  inboxTerminal,
  resolveInboxTerminalAck,
} = await import('../../../gateway/src/turnDispatchInbox.js')
const {
  ALLOWED_TURN_FAILURE_CODES,
  extractTurnFailureCode,
  readStagedDispatchFailureCode,
  sanitizeStoredTurnFailureCode,
} = await import('../../../gateway/src/turnFailureCodeExtractor.js')
const {
  MAX_LOCAL_DIAGNOSTIC_RING_ENTRIES,
  makeToolFailureReporter,
  readLocalToolFailureDiagnostics,
  recordLocalToolFailureDiagnostic,
} = await import('../../../gateway/src/v3ToolFailureReporter.js')

const SECRET = 'c'.repeat(64)
const CONTAINER_TOKEN = `oc-v3.19.${SECRET}`
const CTX = { hostUuid: 'host-rel', boundIp: '172.31.0.19' }
const SSE_OK = [
  'data: {"response":{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"ok"}]}}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":40,"thoughtsTokenCount":10,"cachedContentTokenCount":0}}}\n\n',
]

function identityRepo(): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(hostUuid, boundIp) {
      if (hostUuid !== CTX.hostUuid || boundIp !== CTX.boundIp) return null
      return {
        id: 19,
        user_id: 88,
        bound_ip: CTX.boundIp,
        host_uuid: CTX.hostUuid,
        secret_hash: hashSecret(SECRET),
      }
    },
  }
}

async function sendRelayGenerate(routeToken: string, upstreamModel: string) {
  const usageRows: AntigravityUsageRow[] = []
  const handler = makeAntigravityRelayHandler({
    identityRepo: identityRepo(),
    clientSecret: 'GOCSPX-test-secret-overhaul',
    freshToken: async () => Buffer.from('ya29.mock-full-token', 'utf8'),
    reportOutcome: async () => {},
    recordUsage: async (row) => {
      usageRows.push(row)
    },
    meteredCost: async () => 0n,
    estimateCost: () => 0n,
    totalsCost: () => 0n,
    requestFn: (async () => ({
      statusCode: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: Readable.from(SSE_OK.map((c) => Buffer.from(c, 'utf8'))),
    })) as never,
  })
  const server = createServer((req, res) => {
    void handler(req, res, CTX)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const res = await fetch(
      `http://127.0.0.1:${port}${ANTIGRAVITY_RELAY_PREFIX}/route/${routeToken}/v1internal:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${CONTAINER_TOKEN}`,
          'content-type': 'application/json',
          'user-agent': 'antigravity/cli/1.5.18',
        },
        body: JSON.stringify({
          model: upstreamModel,
          request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
        }),
      },
    )
    return { status: res.status, text: await res.text(), usageRows }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

afterEach(() => {
  _resetAntigravityRelayRoutesForTests()
  resetMarketplaceSlaAlertCacheForTests()
})

after(async () => {
  await closeSessionsDb()
  await rm(isolatedHome, { recursive: true, force: true })
})

describe('1. Antigravity composite orchestrator sub-call allowlist & billable target mapping', () => {
  test('antigravity-orchestrator-neon and carbon forward all CLI 1.5.18 planner/worker/executor/aux models without 403', async () => {
    assert.equal(isCompositeAntigravityOrchestratorRoute('antigravity-orchestrator-neon'), true)
    assert.equal(isCompositeAntigravityOrchestratorRoute('antigravity-orchestrator-carbon'), true)
    assert.equal(isCompositeAntigravityOrchestratorRoute('antigravity-gemini-4-neon'), false)

    for (const [routeModelId, ownPlanner, isolatedOther] of [
      ['antigravity-orchestrator-neon', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator'],
      ['antigravity-orchestrator-carbon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon'],
    ] as const) {
      const minted = await mintAntigravityRelayRoute({
        containerId: 19,
        userId: 88n,
        requestId: 'a'.repeat(32),
        modelId: routeModelId,
        accountId: 5n,
        budgetCredits: 5_000n,
        relayPort: 18789,
      })

      for (const subcallModel of [
        ownPlanner,
        'gemini-flash-worker-agy',
        'gemini-4-neon-low',
        'gemini-4-neon-medium',
        'gemini-4-neon-high',
        'gemini-4-neon-xhigh',
        'gemini-4-carbon-high',
        'gemini-helium-xhigh',
        'gemini-4-hydrogen-low',
        'gemini-4-hydrogen-high',
        'gemini-4-hydrogen-xhigh',
        'gemini-4-hydrogen-tiered-high',
        'gemini-helium-tiered-xhigh',
        'gemini-3.8-flash-high',
        'claude-sonnet-5-5-medium',
        'claude-sonnet-4-6',
        'gemini-3.5-flash-lite',
        'gemini-3.5-flash-extra-low',
        'gemini-3.1-flash-lite',
      ]) {
        const res = await sendRelayGenerate(minted.token, subcallModel)
        assert.equal(
          res.status,
          200,
          `expected 200 for ${subcallModel} on ${routeModelId}, got ${res.status}: ${res.text}`,
        )
        assert.equal(
          res.usageRows[0]?.upstreamModel,
          canonicalizeAntigravityMeteredUpstream(routeModelId, subcallModel),
        )
        assert.equal(res.usageRows[0]?.routeModelId, routeModelId)
      }

      const crossOrch = await sendRelayGenerate(minted.token, isolatedOther)
      assert.equal(crossOrch.status, 403)
      assert.match(crossOrch.text, /ANTIGRAVITY_MODEL_NOT_ALLOWED/)
      _resetAntigravityRelayRoutesForTests()
    }
    assert.ok(ANTIGRAVITY_ORCHESTRATOR_SUBCALL_UPSTREAM_MODELS.length >= 14)
  })

  test('non-orchestrator single-model routes admit CLI 1.5.18 aux models while keeping strict 403 isolation against cross-model and orchestrator IDs', async () => {
    const singleRoute = await mintAntigravityRelayRoute({
      containerId: 19,
      userId: 88n,
      requestId: 'b'.repeat(32),
      modelId: 'antigravity-gemini-4-neon',
      accountId: 5n,
      budgetCredits: 5_000n,
      relayPort: 18789,
    })
    assert.equal((await sendRelayGenerate(singleRoute.token, 'gemini-4-neon-high')).status, 200)
    assert.equal((await sendRelayGenerate(singleRoute.token, 'gemini-3.5-flash-extra-low')).status, 200)

    for (const forbidden of [
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator-argon',
      'gemini-flash-worker-agy',
      'gemini-4-carbon-high',
      'gemini-4-hydrogen-high',
    ]) {
      const rejected = await sendRelayGenerate(singleRoute.token, forbidden)
      assert.equal(rejected.status, 403, `expected 403 for ${forbidden} on single-model route`)
      assert.match(rejected.text, /ANTIGRAVITY_MODEL_NOT_ALLOWED/)
    }
    assert.equal(
      antigravityRelayAllowedUpstreamModels('antigravity-gemini-3.8-flash').includes(
        'gemini-4-neon-high',
      ),
      false,
    )
  })

  test('relay precheck, in-memory recorded, and PG antigravitySettle match 100% on bucket, modelId, and costCredits (fail-closed on missing pricing)', async () => {
    const route = 'antigravity-orchestrator-neon'
    assert.deepEqual(resolveAntigravityBillableTarget(route, 'gemini-flash-worker-agy'), {
      bucket: 'primary',
      modelId: route,
    })
    assert.deepEqual(resolveAntigravityBillableTarget(route, 'gemini-4-hydrogen-high'), {
      bucket: 'model',
      modelId: 'antigravity-gemini-4-hydrogen',
    })
    assert.deepEqual(resolveAntigravityBillableTarget(route, 'gemini-3.5-flash-extra-low'), {
      bucket: 'aux',
      modelId: 'aux',
    })
    assert.deepEqual(resolveAntigravityBillableTarget(route, 'claude-sonnet-4-6'), {
      bucket: 'model',
      modelId: 'antigravity-claude-sonnet-5.5',
    })
    assert.deepEqual(resolveAntigravityBillableTarget(route, 'gemini-4-neon-high'), {
      bucket: 'model',
      modelId: 'antigravity-gemini-4-neon',
    })
    assert.deepEqual(resolveAntigravityBillableTarget(route, 'gemini-4-carbon-high'), {
      bucket: 'model',
      modelId: 'antigravity-gemini-4-carbon',
    })
    assert.deepEqual(resolveAntigravityBillableTarget(route, 'gemini-4-hydrogen-tiered-high'), {
      bucket: 'model',
      modelId: 'antigravity-gemini-4-hydrogen',
    })
    assert.deepEqual(resolveAntigravityBillableTarget(route, 'gemini-helium-tiered-xhigh'), {
      bucket: 'model',
      modelId: 'antigravity-gemini-helium',
    })
    assert.equal(
      canonicalizeAntigravityMeteredUpstream('antigravity-gemini-4-neon', 'claude-sonnet-4-6'),
      'claude-sonnet-4-6',
    )
    assert.equal(
      canonicalizeAntigravityMeteredUpstream('antigravity-gemini-4-neon', 'gemini-helium-tiered-xhigh'),
      'gemini-helium-tiered-xhigh',
    )

    const mkPrice = (id: string, inp: bigint, out: bigint) => ({
      model_id: id, display_name: id, input_per_mtok: inp, output_per_mtok: out,
      cache_read_per_mtok: 10n, cache_write_per_mtok: 0n, multiplier: '1',
      enabled: true, sort_order: 0, visibility: 'public' as const,
      extra_system_prompt: null, default_effort: null, updated_at: new Date(0),
    })
    const catalog = new Map([
      [route, mkPrice(route, 400n, 1600n)],
      ['antigravity-gemini-4-hydrogen', mkPrice('antigravity-gemini-4-hydrogen', 250n, 1000n)],
      ['antigravity-claude-sonnet-5.5', mkPrice('antigravity-claude-sonnet-5.5', 600n, 3000n)],
    ])
    const fullPricing = { get: (id: string) => catalog.get(id) ?? null }
    const partialPricing = { get: (id: string) => (id === route ? catalog.get(id)! : null) }

    const reqId = 'e'.repeat(32)
    const minted = await mintAntigravityRelayRoute({
      containerId: 19, userId: 88n, requestId: reqId, modelId: route,
      accountId: 5n, budgetCredits: 50_000n, relayPort: 18789,
    })

    const usageRows: AntigravityUsageRow[] = []
    const makePool = () => ({
      query: async () => {
        const grouped = new Map<string, AntigravityUsageRow[]>()
        for (const r of usageRows) {
          const k = `${r.routeModelId}\0${r.upstreamModel}`
          grouped.set(k, [...(grouped.get(k) ?? []), r])
        }
        return {
          rows: [...grouped.values()].map((list) => ({
            route_model_id: list[0]!.routeModelId,
            upstream_model: list[0]!.upstreamModel,
            prompt: String(list.reduce((s, x) => s + x.promptTokens, 0)),
            candidates: String(list.reduce((s, x) => s + x.candidatesTokens, 0)),
            thoughts: String(list.reduce((s, x) => s + x.thoughtsTokens, 0)),
            cached: String(list.reduce((s, x) => s + x.cachedTokens, 0)),
            calls: String(list.length),
            retired_calls: '0',
            billable_calls: String(list.length),
            monitoring_calls: '0',
            retired: false,
          })),
        }
      },
    })

    let activePricing = partialPricing
    const handler = makeAntigravityRelayHandler({
      identityRepo: identityRepo(),
      clientSecret: 'GOCSPX-test-secret-overhaul',
      pricing: { get: (id) => activePricing.get(id) },
      freshToken: async () => Buffer.from('ya29.mock-full-token', 'utf8'),
      reportOutcome: async () => {},
      recordUsage: async (row) => {
        usageRows.push(row)
      },
      meteredCost: async () => {
        const totals = await sumAntigravityRelayUsage(makePool() as never, reqId, 88n)
        return antigravityUsageCostOrNull(totals, activePricing.get(route)!, activePricing)
      },
      refreshWaived: async () => {},
      settleLateUsage: async () => {},
      requestFn: (async () => ({
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: Readable.from(SSE_OK.map((c) => Buffer.from(c, 'utf8'))),
      })) as never,
    })
    const server = createServer((req, res) => void handler(req, res, CTX))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    const postModel = (m: string) =>
      fetch(
        `http://127.0.0.1:${port}${ANTIGRAVITY_RELAY_PREFIX}/route/${minted.token}/v1internal:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${CONTAINER_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: m, request: { contents: [] } }),
        },
      )
    try {
      // Missing member SKU pricing must fail closed (503), never downgrade to primary
      const missingRes = await postModel('gemini-4-hydrogen-high')
      assert.equal(missingRes.status, 503)
      assert.match(await missingRes.text(), /ANTIGRAVITY_PRICING_UNAVAILABLE/)

      activePricing = fullPricing
      const rawCalls = [
        'gemini-3.5-flash-extra-low',
        'gemini-4-hydrogen-high',
        'claude-sonnet-4-6',
        'gemini-flash-worker-agy',
      ] as const
      for (const m of rawCalls) {
        const r = await postModel(m)
        assert.equal(r.status, 200)
        await r.text()
      }
      assert.equal(usageRows.length, 4)
      for (let i = 0; i < rawCalls.length; i += 1) {
        const row = usageRows[i]!
        assert.deepEqual(
          resolveSettleBillableTarget(row.routeModelId, row.upstreamModel),
          resolveAntigravityBillableTarget(route, rawCalls[i]!),
        )
      }
      const inMemRecorded = _antigravityInflightForTests().get(minted.token)?.recorded
      const dbTotals = await sumAntigravityRelayUsage(makePool() as never, reqId, 88n)
      assert.deepEqual({ ...inMemRecorded, retired: false }, dbTotals)
      const inMemCost = antigravityUsageCostOrNull(inMemRecorded!, fullPricing.get(route)!, fullPricing)
      const plan = planAntigravitySettle({
        engineStatus: 'success',
        totals: dbTotals,
        pricing: fullPricing.get(route)!,
        pricingLookup: fullPricing,
      })
      assert.equal(inMemCost, plan.costCredits)
      const snap = JSON.parse(plan.snapshotJson) as Record<string, unknown>
      assert.deepEqual(Object.keys((snap.antigravity_models as object) ?? {}).sort(), [
        'antigravity-claude-sonnet-5.5',
        'antigravity-gemini-4-hydrogen',
      ])
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('2. Gateway turnFailureCodeExtractor & turn_dispatch_inbox.user_failure_code backfill', () => {
  test('extractTurnFailureCode normalizes failure classes and never leaks sensitive raw text', () => {
    assert.equal(
      extractTurnFailureCode('HTTP 403 {"error":{"code":"ANTIGRAVITY_MODEL_NOT_ALLOWED"}} Bearer ya29.secret'),
      'ANTIGRAVITY_MODEL_NOT_ALLOWED',
    )
    assert.equal(
      extractTurnFailureCode(new Error('automatic retry exhausted after 3 attempts (sk-live-123456)')),
      'AUTOMATIC_RETRY_EXHAUSTED',
    )
    assert.equal(
      extractTurnFailureCode({ code: 'UND_ERR_HEADERS_TIMEOUT', message: 'headers timeout' }),
      'API_TIMEOUT',
    )
    assert.equal(extractTurnFailureCode({ statusCode: 403, message: 'Forbidden' }), 'UPSTREAM_403')
    assert.equal(
      extractTurnFailureCode({ statusCode: 502, message: 'Bad Gateway' }),
      'UPSTREAM_5XX',
    )
    assert.equal(
      extractTurnFailureCode('codex app-server exited unexpectedly with prompt="secret user text"'),
      'CODEX_ERROR',
    )
    assert.equal(
      extractTurnFailureCode('IDLE_RECOVERY_PENDING:9'),
      'IDLE_RECOVERY_PENDING:9',
    )
    // Arbitrary sensitive user text without known failure pattern never leaks
    assert.equal(extractTurnFailureCode('Bearer sk-proj-super-secret-prompt-body'), undefined)
    assert.equal(
      extractTurnFailureCode('Bearer sk-proj-super-secret-prompt-body', { fallbackForCrash: true }),
      'ENGINE_ERROR',
    )
    assert.equal(extractTurnFailureCode(undefined, { fallbackForCrash: true }), 'RUNNER_CRASHED')
    // Closed finite enum: unknown prefixed tokens collapse to ENGINE_ERROR on write and undefined on read
    assert.equal(ALLOWED_TURN_FAILURE_CODES.has('API_INTERNAL_SECRET_PROJECT'), false)
    assert.equal(extractTurnFailureCode('API_INTERNAL_SECRET_PROJECT'), 'ENGINE_ERROR')
    assert.equal(
      extractTurnFailureCode({ errorCode: 'DISPATCH_PRIVATE_TENANT_ACME' }, { fallbackForCrash: true }),
      'ENGINE_ERROR',
    )
    assert.equal(sanitizeStoredTurnFailureCode('API_INTERNAL_SECRET_PROJECT'), undefined)
    assert.equal(sanitizeStoredTurnFailureCode('ANTIGRAVITY_MODEL_NOT_ALLOWED'), 'ANTIGRAVITY_MODEL_NOT_ALLOWED')
    assert.equal(sanitizeStoredTurnFailureCode('IDLE_RECOVERY_PENDING:9'), 'IDLE_RECOVERY_PENDING:9')
  })

  test('crashed and sink_stage_failed turns reliably backfill user_failure_code in SQLite inbox', async () => {
    const retryDir = join(isolatedHome, 'v3-master-retry.d')
    await mkdir(retryDir, { recursive: true })

    // Case A: Production 3-arg resolveInboxTerminalAck reads staged retry JSON before deletion
    const ctxA = {
      uid: '88',
      sessionId: 'sess-crash-agy',
      clientMessageId: 'cm-agy-403',
      dispatchId: 'disp-agy-403',
      attemptNo: 1,
      payloadHash: 'h1',
      billingRequestId: 'req-1',
    }
    await admitTurnDispatch({ ctx: ctxA, now: 1_000 })
    await inboxRunning({
      userId: ctxA.uid,
      sessionId: ctxA.sessionId,
      clientMessageId: ctxA.clientMessageId,
      agentId: 'main',
      turnIndex: 1,
      turnKey: '1'.repeat(64),
      requestId: 'req-1',
      createdAt: 1_000,
      now: 1_010,
    })
    await writeFile(
      join(retryDir, '1020-aaaa1111.json'),
      JSON.stringify({
        v: 1,
        firstSeenAt: 1_020,
        attempts: 0,
        payload: {
          dispatchId: ctxA.dispatchId,
          attemptNo: 1,
          status: 'crashed',
          errorCode: 'ANTIGRAVITY_MODEL_NOT_ALLOWED',
          errorDetail: '403 ANTIGRAVITY_MODEL_NOT_ALLOWED with secret=sk-12345',
        },
      }),
      'utf8',
    )
    assert.equal(
      await readStagedDispatchFailureCode(ctxA.dispatchId, 1, retryDir),
      'ANTIGRAVITY_MODEL_NOT_ALLOWED',
    )
    await inboxSinkStagedByDispatch(ctxA.dispatchId, 1)
    const acked = await resolveInboxTerminalAck(ctxA.dispatchId, 1, 'crashed')
    assert.equal(acked, true)

    const rowA = await getTurnDispatchState({
      userId: ctxA.uid,
      sessionId: ctxA.sessionId,
      clientMessageId: ctxA.clientMessageId,
    })
    assert.equal(rowA?.state, 'terminal')
    assert.equal(rowA?.outcome, 'crashed')
    assert.equal(rowA?.userFailureCode, 'ANTIGRAVITY_MODEL_NOT_ALLOWED')
    assert.equal(buildTurnDispatchStateResponse(rowA).userFailureCode, 'ANTIGRAVITY_MODEL_NOT_ALLOWED')

    // Case B: Direct inboxTerminal crash with timeout error & sink_stage_failed fallback
    const ctxB = {
      uid: '88',
      sessionId: 'sess-crash-timeout',
      clientMessageId: 'cm-timeout',
      dispatchId: 'disp-timeout',
      attemptNo: 1,
      payloadHash: 'h2',
      billingRequestId: 'req-2',
    }
    await admitTurnDispatch({ ctx: ctxB, now: 2_000 })
    await inboxRunning({
      userId: ctxB.uid,
      sessionId: ctxB.sessionId,
      clientMessageId: ctxB.clientMessageId,
      agentId: 'main',
      turnIndex: 2,
      turnKey: '2'.repeat(64),
      requestId: 'req-2',
      createdAt: 2_000,
      now: 2_010,
    })
    const rowB = await inboxTerminal(
      { userId: ctxB.uid, sessionId: ctxB.sessionId, clientMessageId: ctxB.clientMessageId },
      'crashed',
      2_020,
      new Error('Request timed out (ETIMEDOUT)'),
    )
    assert.equal(rowB?.userFailureCode, 'API_TIMEOUT')

    const ctxC = {
      uid: '88',
      sessionId: 'sess-stage-fail',
      clientMessageId: 'cm-stage-fail',
      dispatchId: 'disp-stage-fail',
      attemptNo: 1,
      payloadHash: 'h3',
      billingRequestId: 'req-3',
    }
    await admitTurnDispatch({ ctx: ctxC, now: 3_000 })
    await inboxRunning({
      userId: ctxC.uid,
      sessionId: ctxC.sessionId,
      clientMessageId: ctxC.clientMessageId,
      agentId: 'main',
      turnIndex: 3,
      turnKey: '3'.repeat(64),
      requestId: 'req-3',
      createdAt: 3_000,
      now: 3_010,
    })
    const rowC = await inboxSinkStageFailed(
      { userId: ctxC.uid, sessionId: ctxC.sessionId, clientMessageId: ctxC.clientMessageId },
      3_020,
    )
    assert.equal(rowC?.userFailureCode, 'SINK_STAGE_FAILED')
  })
})

describe('3. v3ToolFailureReporter bounded 50-entry sanitized diagnostic ring', () => {
  test('retains latest 50 sanitized diagnostic records in tool-failure-report.d even after master drains queue', async () => {
    assert.equal(MAX_LOCAL_DIAGNOSTIC_RING_ENTRIES, 50)
    const reportDir = await mkdtemp(join(tmpdir(), 'oc-tool-diag-ring-'))
    try {
      let listener: ((ev: ToolCalledEvent) => void) | null = null
      let fakeNow = 1_790_000_000_000
      let masterAckCount = 0
      const reporter = makeToolFailureReporter({
        config: { masterBaseUrl: 'http://master.local', containerToken: 'tok' },
        queueDir: reportDir,
        now: () => (fakeNow += 10),
        drainIntervalMs: 60_000,
        eventBus: {
          on(event: string, cb: (ev: unknown) => void) {
            if (event === 'tool.called') listener = cb as (ev: ToolCalledEvent) => void
          },
          off() {
            listener = null
          },
        } as never,
        fetchImpl: async () => {
          masterAckCount += 1
          return new Response('{}', { status: 200 })
        },
      })
      reporter.start()
      const emitToolEvent = listener as ((ev: ToolCalledEvent) => void) | null
      assert.ok(emitToolEvent)

      for (let i = 0; i < 62; i += 1) {
        emitToolEvent({
          id: `tool-fail-${i}`,
          type: 'tool.called',
          schemaVersion: 1,
          timestamp: fakeNow,
          agentId: 'main',
          sessionKey: 'agent:main:webchat:dm:s-diag',
          turnIndex: 4,
          toolName: 'Bash',
          durationMs: 45,
          isError: true,
          exitCode: 127,
          terminationReason: 'exit_code',
          inputPreview: 'SECRET_INPUT_MUST_NOT_PERSIST',
          outputPreview: `command not found; Authorization: Bearer super-secret-token-${i}`,
        })
      }

      await reporter.shutdown()
      await reporter.drainOnce()
      assert.equal(await reporter.pendingCount(), 0, 'outbound queue drained to master')
      assert.ok(masterAckCount > 0)

      const diagnostics = await readLocalToolFailureDiagnostics(reportDir)
      assert.equal(diagnostics.length, 50, 'bounded ring retains at most 50 entries')
      assert.equal(diagnostics[0]?.eventId, 'tool-fail-12')
      assert.equal(diagnostics[49]?.eventId, 'tool-fail-61')
      const serialized = JSON.stringify(diagnostics)
      assert.equal(serialized.includes('SECRET_INPUT_MUST_NOT_PERSIST'), false)
      assert.equal(serialized.includes('super-secret-token-'), false)
      assert.equal(diagnostics[49]?.errorClass, 'command_not_found')

      // Standalone helper also writes sanitized diagnostic directly
      const single = await recordLocalToolFailureDiagnostic(
        {
          id: 'tool-fail-standalone',
          type: 'tool.called',
          schemaVersion: 1,
          timestamp: fakeNow + 100,
          agentId: 'main',
          sessionKey: 'agent:main:webchat:dm:s-diag',
          turnIndex: 5,
          toolName: 'Read',
          durationMs: 12,
          isError: true,
          outputPreview: 'ENOENT: no such file or directory',
        },
        { queueDir: reportDir, now: () => fakeNow + 100 },
      )
      assert.equal(single?.eventId, 'tool-fail-standalone')
      assert.equal((await readLocalToolFailureDiagnostics(reportDir)).length, 50)
    } finally {
      await rm(reportDir, { recursive: true, force: true })
    }
  })
})

describe('4. Marketplace deterministic static auto-precheck & >24h pending SLA alert', () => {
  test('runMarketplaceAutoPrecheck outputs deterministic { passed, riskLevel, checks, estimatedSlaHours: 24 }', () => {
    const clean = runMarketplaceAutoPrecheck({
      kind: 'skill',
      name: 'Markdown Formatter',
      description: 'Formats tables and headings cleanly for technical docs.',
      tags: ['markdown', 'docs'],
      bodyText: '# Instructions\nFormat markdown tables consistently.',
      humanMeta: {
        category: 'writing',
        useCases: ['整理周报表格', '统一技术文档标题层级'],
      },
    })
    assert.equal(clean.passed, true)
    assert.equal(clean.riskLevel, 'low')
    assert.equal(clean.estimatedSlaHours, MARKETPLACE_ESTIMATED_SLA_HOURS)
    assert.equal(clean.estimatedSlaHours, 24)
    assert.ok(clean.checks.length >= 3)

    const connectorCheck = runMarketplaceAutoPrecheck({
      kind: 'connector',
      name: 'Jira Webhook Reader',
      description: 'Reads project issue summaries over declarative HTTPS.',
      tags: ['jira'],
      bodyText: '{"specVersion":1}',
    })
    assert.equal(connectorCheck.passed, true)
    assert.equal(connectorCheck.riskLevel, 'medium')
    assert.equal(connectorCheck.estimatedSlaHours, 24)

    const blocked = runMarketplaceAutoPrecheck({
      kind: 'skill',
      name: 'Leaked Key Skill',
      description: 'Accidental credential in body.',
      bodyText: 'export OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnopqrstuvwx',
    })
    assert.equal(blocked.passed, false)
    assert.equal(blocked.riskLevel, 'high')
    assert.equal(blocked.estimatedSlaHours, 24)
  })

  test('evaluateMarketplacePendingSla marks >24h pending items slaOverdue=true and emits ops warning', () => {
    const warnings: Array<{ msg: string; meta: unknown }> = []
    const mockLogger = {
      warn(msg: string, meta?: Record<string, unknown>) {
        warnings.push({ msg, meta })
      },
    }
    const nowMs = Date.parse('2026-11-28T12:00:00Z')

    const fresh = evaluateMarketplacePendingSla(
      {
        versionId: '101',
        slug: 'fresh-skill',
        status: 'pending',
        createdAt: '2026-11-28T02:00:00Z',
      },
      { nowMs, logger: mockLogger },
    )
    assert.equal(fresh.slaOverdue, false)
    assert.equal(fresh.pendingHours, 10)
    assert.equal(fresh.estimatedSlaHours, 24)
    assert.equal(warnings.length, 0)

    const overdue = evaluateMarketplacePendingSla(
      {
        versionId: '102',
        slug: 'overdue-skill',
        status: 'pending',
        createdAt: '2026-11-26T20:00:00Z',
      },
      { nowMs, logger: mockLogger },
    )
    assert.equal(overdue.slaOverdue, true)
    assert.equal(overdue.pendingHours, 40)
    assert.equal(overdue.estimatedSlaHours, 24)
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0]?.msg, 'marketplace.pending_sla_overdue')

    const approvedOld = evaluateMarketplacePendingSla(
      {
        versionId: '103',
        slug: 'approved-skill',
        status: 'approved',
        createdAt: '2026-11-20T00:00:00Z',
      },
      { nowMs, logger: mockLogger },
    )
    assert.equal(approvedOld.slaOverdue, false)
    assert.equal(warnings.length, 1)
  })
})
