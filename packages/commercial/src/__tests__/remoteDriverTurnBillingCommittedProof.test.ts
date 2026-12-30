/**
 * OCV5-1389 regression suite for `remoteDriverTurnBilling`:
 * 1. Already durably committed turns (`request_finalize_journal.state='committed'` +
 *    `usage_records` + `ledger_id` + matching attribution) idempotently return `proven`
 *    even when `remote_native_threads.pending_request_id` was already cleared, `scope.expiresAt`
 *    advanced, `turnReceiptV5.finalizedAt` differs, or a pre-V5 committed journal has no `turnReceiptV5`.
 * 2. Tampered/mismatched committed readback (wrong cost_credits or wrong price_snapshot stamp)
 *    still fails closed and exposes sanitized `failureStage` + `reason` on both the warn log and
 *    returned `{ state: 'pending', failureStage, reason }`.
 */
import assert from 'node:assert/strict'
import './helpers/selfhostRemoteModels.js'
import { generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  authoritySigningInput,
  buildRemoteReceiptV4,
  encodeAuthorityEnvelope,
  encodeTurnLeaseEnvelope,
  remoteCanonicalSha256,
  turnLeaseSigningInput,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type RemoteDriverUsagePolicy,
  type TurnLease,
} from '@openclaude/protocol'
import { remotePoolBackendOf } from '@openclaude/gateway/remote-pool'
import type { Pool } from 'pg'
import { loadRemoteDriverRegistry } from '../account-pool/remotePool/registry.js'
import { computeCost } from '../billing/calculator.js'
import { ModelCatalogSnapshot } from '../billing/modelCatalog.js'
import type { PreCheckRedis } from '../billing/preCheck.js'
import { buildRemoteDriverTurnReceiptV5, driverReceiptStamp } from '../billing/remoteDriverReceiptV5.js'
import {
  REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
  createRemoteDriverTurnFinance,
} from '../billing/remoteDriverTurnBilling.js'
import {
  matchesCommittedContextV4,
  sanitizeBillingDiagnostic,
  type RemoteDriverJournalContextV4,
} from '../billing/remoteDriverTurnBillingHelpers.js'
import type { CatalogSource } from '../http/proxy/modelAuthorityGate.js'
import { createLogger } from '../logging/logger.js'

const OP_ID = '11111111-1111-4111-8111-111111111111'
const RUN_ID = '22222222-2222-4222-8222-222222222222'
const PROFILE_ID = '33333333-3333-4333-8333-333333333333'
const DISPATCH_ID = '44444444-4444-4444-8444-444444444444'
const NATIVE_SESSION_ID = '55555555-5555-4555-8555-555555555555'
const CANONICAL_MODEL = 'claude-opus-5-5-remote'
const UPSTREAM_MODEL = 'claude-opus-5-5'

const CC_POLICY: RemoteDriverUsagePolicy = {
  semanticsId: 'cc-result-per-turn-v1',
  mode: 'per_turn',
  inputField: 'input_tokens',
  outputField: 'output_tokens',
  cacheReadField: 'cache_read_input_tokens',
  cacheWriteField: 'cache_creation_input_tokens',
  inputIncludesCacheRead: false,
  outputIncludesReasoning: true,
  allowCacheWrite: true,
}

function makeFixture(opts: {
  storedHasV5: boolean
  tamperCost?: boolean
  tamperSnapshot?: boolean
  storedFinalizedAt?: string
  liveFinalizedAt?: string
}) {
  const reg = loadRemoteDriverRegistry().get('cc')!
  const nowMs = Date.parse(opts.liveFinalizedAt ?? '2026-12-19T02:16:25.100Z')
  const kp = generateKeyPairSync('ed25519')
  const keyId = 'k-1389'
  const keyring: AuthorityKeyring = new Map([
    [keyId, new Uint8Array(Buffer.from(kp.publicKey.export({ format: 'jwk' }).x!, 'base64url'))],
  ])

  const binding = {
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId: OP_ID,
    runId: RUN_ID,
    uid: '42',
    containerDbId: '7',
    dockerId: 'a'.repeat(64),
    sessionKey: 'agent:main:webchat:dm:ocv5_1389_committed',
    canonicalModel: CANONICAL_MODEL,
    upstreamModel: UPSTREAM_MODEL,
    driverId: reg.driverId,
    engineId: reg.engineId,
    authorityEngine: reg.authorityEngine,
    driverVersion: reg.driverVersion,
    driverDigest: reg.driverDigest,
    coreDigest: reg.coreDigest,
    probeFingerprint: 'b'.repeat(64),
    manifestSha256: 'c'.repeat(64),
    generation: '1',
    profileId: PROFILE_ID,
    authEpoch: 'epoch-1',
    capability: 'd'.repeat(64),
    expiresAt: nowMs + 600_000,
  } as const

  const authorityTurnId = 'e1e2e3e4e5e6e7e8e9e0a1a2a3a4a5a6'
  const requestId = 'req_ocv5_1389_committed'
  const turnKey = remoteCanonicalSha256({ suite: 'ocv5-1389', requestId })

  const snapshot = new ModelCatalogSnapshot({
    securityEpoch: 575n,
    aliases: new Map(),
    entries: [
      {
        entryId: 1,
        modelId: CANONICAL_MODEL,
        engine: reg.authorityEngine,
        providerId: 'remote-pool',
        upstreamModelId: UPSTREAM_MODEL,
        contextWindow: 200_000,
        capabilityProfile: {
          supportsVision: false,
          reasoning: { supported: ['medium', 'high'], codexModelDefault: null },
          ccb: { capabilityZero: false, supportsThinking: false },
        },
        capabilitySchemaVersion: 1,
        state: 'active',
        lockVersion: 1,
        placement: 'remote_pool',
      },
    ],
    pricing: new Map([
      [
        CANONICAL_MODEL,
        {
          modelId: CANONICAL_MODEL,
          displayName: CANONICAL_MODEL,
          inputPerMtok: 1000n,
          outputPerMtok: 5000n,
          cacheReadPerMtok: 100n,
          cacheWritePerMtok: 1250n,
          multiplier: '1.000',
          visibility: 'public',
          sortOrder: 0,
          defaultEffort: null,
        },
      ],
    ]),
  })
  const executionRevision = snapshot.executionRevision
  const pricing = snapshot.billingPricingFor(CANONICAL_MODEL)!
  const desc = snapshot.resolve(CANONICAL_MODEL)!

  const payload: ModelAuthorityPayload = {
    v: 1,
    keyId,
    uid: 42,
    containerId: 7,
    authorityTurnId,
    connectionChallenge: 'ch-1389',
    canonicalModel: CANONICAL_MODEL,
    engine: reg.authorityEngine,
    billingRequestId: requestId,
    executionBackend: remotePoolBackendOf(binding),
    securityEpoch: 575,
    executionRevision,
    issuedAt: nowMs - 1_000,
    expiresAt: nowMs + 300_000,
    executionDescriptor: {
      capabilityProfile: desc.capabilityProfile as unknown as NonNullable<ModelAuthorityPayload['executionDescriptor']>['capabilityProfile'],
      capabilitySchemaVersion: desc.capabilitySchemaVersion,
      contextWindow: desc.contextWindow ?? 200_000,
      supportedEfforts: [...desc.capabilityProfile.reasoning.supported],
      supportsVision: desc.capabilityProfile.supportsVision,
    },
  }
  const lease: TurnLease = {
    v: 1,
    keyId,
    uid: 42,
    containerId: 7,
    authorityTurnId,
    connectionChallenge: 'ch-1389',
    canonicalModel: CANONICAL_MODEL,
    securityEpoch: 575,
    issuedAt: nowMs - 1_000,
    expiresAt: nowMs + 300_000,
    auxModels: [],
  }
  const authorityEnvelope = encodeAuthorityEnvelope(
    payload,
    new Uint8Array(sign(null, authoritySigningInput(payload), kp.privateKey)),
  )
  const leaseEnvelope = encodeTurnLeaseEnvelope(
    lease,
    new Uint8Array(sign(null, turnLeaseSigningInput(lease), kp.privateKey)),
  )

  const receipt = buildRemoteReceiptV4({
    engineId: binding.engineId,
    driverId: binding.driverId,
    driverVersion: binding.driverVersion,
    driverDigest: binding.driverDigest,
    uid: binding.uid,
    containerDbId: binding.containerDbId,
    dockerId: binding.dockerId,
    operationId: binding.operationId,
    runId: binding.runId,
    sessionKey: binding.sessionKey,
    canonicalModel: CANONICAL_MODEL,
    upstreamModel: UPSTREAM_MODEL,
    profileId: binding.profileId,
    authEpoch: binding.authEpoch,
    authorityTurnId,
    turnKey,
    requestId,
    nativeSessionId: NATIVE_SESSION_ID,
    terminalId: 'turn-b29248bb',
    policy: CC_POLICY,
    countersBaseline: null,
    countersFinal: {
      input_tokens: 1_000_000,
      output_tokens: 200_000,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    nativeStatus: 'success',
    rawEvidenceDigest: '9'.repeat(64),
    provenance: {
      generation: binding.generation,
      manifestHash: binding.manifestSha256,
      coreDigest: binding.coreDigest,
      probeFingerprint: binding.probeFingerprint,
    },
  })

  const { capability: _cap, ...scope } = binding
  const storedV5 = opts.storedHasV5
    ? buildRemoteDriverTurnReceiptV5({
        scope,
        receiptV4: receipt,
        finalizedAt: opts.storedFinalizedAt ?? '2026-12-19T02:16:24.900Z',
      })
    : undefined

  const cost = computeCost(
    {
      input_tokens: receipt.usage.inputTokens,
      output_tokens: receipt.usage.outputTokens,
      cache_read_tokens: receipt.usage.cacheReadTokens,
      cache_write_tokens: receipt.usage.cacheWriteTokens,
    },
    pricing,
  )
  const storedContext: RemoteDriverJournalContextV4 = {
    v: 4,
    // Simulate a refreshed binding expiry timestamp in persisted journal vs live caller!
    scope: { ...scope, expiresAt: scope.expiresAt - 120_000 },
    requestId,
    turnKey,
    authorityTurnId,
    dispatchId: DISPATCH_ID,
    attemptNo: 1,
    sessionId: 'webmxssas5oes2grd',
    pricing: {
      v: 1,
      modelId: CANONICAL_MODEL,
      displayName: CANONICAL_MODEL,
      inputPerMtok: '1000',
      outputPerMtok: '5000',
      cacheReadPerMtok: '100',
      cacheWritePerMtok: '1250',
      multiplier: '1.000',
    },
    billingRevision: snapshot.billingRevision,
    authority: {
      kind: 'bridge_signed',
      executionRevision,
      projectionRevision: null,
      securityEpoch: '575',
    },
    usagePolicy: CC_POLICY,
    hostStartAttempted: true,
    input: { sequence: 1, inputSha256: '8'.repeat(64) },
    native: { sessionId: NATIVE_SESSION_ID, baseline: null },
    receipt,
    ...(storedV5 ? { turnReceiptV5: storedV5 } : {}),
    reserved: true,
    reservedCredits: '100',
  }

  const priceSnapshot = {
    ...cost.snapshot,
    remote_native: opts.tamperSnapshot
      ? { ...driverReceiptStamp(receipt), terminalId: 'tampered' }
      : driverReceiptStamp(receipt),
    ...(storedV5 ? { turn_receipt_v5: storedV5 } : {}),
  }
  const reportedCost = opts.tamperCost ? (cost.cost_credits + 1n).toString() : cost.cost_credits.toString()

  let boundThreadOnce = false
  const warnings: Array<{ msg: string; meta: Record<string, unknown> }> = []
  const log = createLogger({
    out: (line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (parsed.level === 'warn') warnings.push({ msg: String(parsed.msg), meta: parsed })
    },
  })

  const queryHandler = async (sql: string) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.includes('pg_advisory_xact_lock')) {
      return { rowCount: 0, rows: [] }
    }
    if (sql.includes('FROM request_finalize_journal') && sql.includes('LIMIT 1')) {
      return { rowCount: 0, rows: [] }
    }
    if (sql.includes('remote-driver-v4:dispatch')) {
      return {
        rowCount: 1,
        rows: [
          {
            dispatch_id: DISPATCH_ID,
            attempt_no: 1,
            session_id: 'webmxssas5oes2grd',
            owner_id: null,
            client_message_id: null,
            shutdown_ctx: null,
            status: 'accepted',
            lease_epoch: '1',
            turn_key: null,
            authority_turn_key: null,
          },
        ],
      }
    }
    if (sql.includes('remote-driver-v4:bind-turn')) return { rowCount: 1, rows: [] }
    if (sql.includes('INSERT INTO request_finalize_journal')) return { rowCount: 1, rows: [{ request_id: requestId }] }
    if (
      sql.includes('remote-driver-v4:reserved') ||
      sql.includes('remote-driver-v4:host-start') ||
      sql.includes('remote-driver-v4:dispatch-input') ||
      sql.includes('remote-driver-v4:release-boundary')
    ) {
      return { rowCount: 1, rows: [] }
    }
    if (sql.includes('INSERT INTO remote_native_threads')) return { rowCount: 1, rows: [] }
    if (sql.includes('FROM remote_native_threads') && sql.includes('FOR UPDATE')) {
      if (!boundThreadOnce) {
        boundThreadOnce = true
        return {
          rowCount: 1,
          rows: [{ profile_id: binding.profileId, auth_epoch: binding.authEpoch, pending_request_id: null, engine_id: null, usage_mode: null, usage_semantics: null, total: {} }],
        }
      }
      // At terminal() time, simulate concurrent recovery ALREADY committed and cleared pending_request_id!
      return {
        rowCount: 1,
        rows: [{ profile_id: binding.profileId, auth_epoch: binding.authEpoch, pending_request_id: null, total: {} }],
      }
    }
    if (sql.includes('UPDATE remote_native_threads')) return { rowCount: 1, rows: [] }
    if (sql.includes('UPDATE request_finalize_journal') && sql.includes('{remoteDriverV4,native}')) return { rowCount: 1, rows: [] }
    if (sql.includes('FROM remote_agent_bindings')) return { rowCount: 1, rows: [{ native_session_id: null }] }
    if (sql.includes('UPDATE remote_agent_bindings')) return { rowCount: 1, rows: [] }
    if (sql.includes("SELECT j.ctx->'remoteDriverV4' AS persisted")) {
      // Simulate readConcurrentReceipt returning stored row (e.g. missing turnReceiptV5 or different expiresAt).
      return { rowCount: 1, rows: [{ persisted: storedContext }] }
    }
    if (sql.includes('remote-driver-v4:readback')) {
      return {
        rowCount: 1,
        rows: [
          {
            state: 'committed',
            ctx: {
              remoteNativeBillingRecovery: REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
              remoteDriverV4: storedContext,
            },
            usage_id: '54410',
            ledger_id: '51796',
            cost_credits: reportedCost,
            account_id: null,
            model: CANONICAL_MODEL,
            container_id: '7',
            session_id: 'webmxssas5oes2grd',
            turn_key: turnKey,
            dispatch_id: DISPATCH_ID,
            attempt_no: 1,
            status: 'success',
            input_tokens: String(receipt.usage.inputTokens),
            output_tokens: String(receipt.usage.outputTokens),
            cache_read_tokens: String(receipt.usage.cacheReadTokens),
            cache_write_tokens: String(receipt.usage.cacheWriteTokens),
            price_snapshot: priceSnapshot,
            execution_revision: executionRevision,
            security_epoch: '575',
            authority_kind: 'bridge_signed',
          },
        ],
      }
    }
    if (sql.includes('FROM usage_records WHERE user_id=$1 AND request_id=$2')) {
      return {
        rowCount: 1,
        rows: [
          {
            id: '54410',
            ledger_id: '51796',
            cost_credits: reportedCost,
            attribution_credits: reportedCost,
          },
        ],
      }
    }
    throw new Error(`unexpected SQL in OCV5-1389 test: ${sql}`)
  }

  const pool = {
    query: queryHandler,
    async connect() {
      return { query: queryHandler, release() {} }
    },
  } as unknown as Pool

  const catalog: CatalogSource = {
    async assertFresh() {
      return snapshot
    },
  } as unknown as CatalogSource

  const finance = createRemoteDriverTurnFinance(
    {
      pool,
      preCheckRedis: {} as PreCheckRedis,
      catalog,
      keyring,
      loadUserModelAuthz: async (uid) => ({
        uid,
        role: 'user',
        grantedModelIds: new Set<string>(),
        deniedModelIds: new Set<string>(),
        userPlanTier: null,
        orgPlanCode: null,
      }),
      log,
      now: () => nowMs,
    },
    {
      reserve: async () => ({ maxCost: 100n }) as never,
      release: async () => true,
    },
  )

  return { finance, binding, turnKey, authorityEnvelope, leaseEnvelope, receipt, requestId, warnings, storedContext }
}

test('OCV5-1389: already committed turn with different V5 finalizedAt & refreshed scope.expiresAt idempotently returns proven', async () => {
  const f = makeFixture({
    storedHasV5: true,
    storedFinalizedAt: '2026-12-19T02:16:24.900Z',
    liveFinalizedAt: '2026-12-19T02:16:25.425Z',
  })
  const turn = await f.finance.admit({
    binding: f.binding,
    usagePolicy: CC_POLICY,
    sessionKey: f.binding.sessionKey,
    turnKey: f.turnKey,
    authorityEnvelope: f.authorityEnvelope,
    leaseEnvelope: f.leaseEnvelope,
  })
  await turn.beforeHostStart()
  await turn.bindNativeThread(NATIVE_SESSION_ID, true)
  await turn.beforeDispatch({ sequence: 1, inputSha256: '8'.repeat(64) })

  const [o1, o2] = await Promise.all([
    turn.terminal(structuredClone(f.receipt)),
    turn.terminal(structuredClone(f.receipt)),
  ])
  assert.deepEqual(o1, { state: 'proven', requestId: f.requestId })
  assert.deepEqual(o2, { state: 'proven', requestId: f.requestId })
  assert.equal(f.warnings.length, 0)
})

test('OCV5-1389: already committed pre-V5 turn without turnReceiptV5 idempotently returns proven', async () => {
  const f = makeFixture({ storedHasV5: false })
  const turn = await f.finance.admit({
    binding: f.binding,
    usagePolicy: CC_POLICY,
    sessionKey: f.binding.sessionKey,
    turnKey: f.turnKey,
    authorityEnvelope: f.authorityEnvelope,
    leaseEnvelope: f.leaseEnvelope,
  })
  await turn.beforeHostStart()
  await turn.bindNativeThread(NATIVE_SESSION_ID, true)
  await turn.beforeDispatch({ sequence: 1, inputSha256: '8'.repeat(64) })

  const outcome = await turn.terminal(structuredClone(f.receipt))
  assert.deepEqual(outcome, { state: 'proven', requestId: f.requestId })
})

test('OCV5-1389: tampered committed cost or snapshot still fails closed and exposes sanitized failureStage + reason', async () => {
  for (const [opts, expectedReason] of [
    [{ storedHasV5: true, tamperCost: true }, 'PROOF_COST_OR_LEDGER_MISMATCH'],
    [{ storedHasV5: true, tamperSnapshot: true }, 'PROOF_SNAPSHOT_STAMPS_MISMATCH'],
  ] as const) {
    const f = makeFixture(opts)
    const turn = await f.finance.admit({
      binding: f.binding,
      usagePolicy: CC_POLICY,
      sessionKey: f.binding.sessionKey,
      turnKey: f.turnKey,
      authorityEnvelope: f.authorityEnvelope,
      leaseEnvelope: f.leaseEnvelope,
    })
    await turn.beforeHostStart()
    await turn.bindNativeThread(NATIVE_SESSION_ID, true)
    await turn.beforeDispatch({ sequence: 1, inputSha256: '8'.repeat(64) })

    const outcome = await turn.terminal(structuredClone(f.receipt))
    assert.deepEqual(outcome, {
      state: 'pending',
      failureStage: 'persist_receipt_proof',
      reason: expectedReason,
    })
    const warn = f.warnings.find((w) => w.msg === 'remote_driver_v4_receipt_unconfirmed')
    assert.ok(warn, 'must log structured warning')
    assert.equal(warn.meta.failureStage, 'persist_receipt_proof')
    assert.equal(warn.meta.reason, expectedReason)
  }
})

test('OCV5-1389 helpers: sanitizeBillingDiagnostic & matchesCommittedContextV4 enforce invariants strictly', () => {
  assert.equal(sanitizeBillingDiagnostic(new Error('PROOF_COST_OR_LEDGER_MISMATCH')), 'PROOF_COST_OR_LEDGER_MISMATCH')
  assert.equal(sanitizeBillingDiagnostic(Object.assign(new Error('raw sql leak'), { code: '40001' })), 'PG_40001')
  assert.equal(sanitizeBillingDiagnostic(new TypeError('sensitive stack')), 'ERR_TYPEERROR')

  const f = makeFixture({ storedHasV5: true })
  const base = f.storedContext
  assert.equal(matchesCommittedContextV4(base, { ...base, scope: { ...base.scope, expiresAt: base.scope.expiresAt + 99_000 } }), true)
  assert.equal(matchesCommittedContextV4(base, { ...base, reservedCredits: '50' }), true)
  assert.equal(matchesCommittedContextV4(base, { ...base, requestId: 'other_req' }), false)
  assert.equal(
    matchesCommittedContextV4(base, {
      ...base,
      pricing: { ...base.pricing, outputPerMtok: '9999' },
    }),
    false,
  )
})
