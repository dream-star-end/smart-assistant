/**
 * OCV5-1525 red/green regression suite for `remoteDriverTurnBilling.bindNativeThreadV4`:
 *
 * Green (L2 graceful stale-epoch rotation):
 * 1. Antigravity (`per_turn`) existing `remote_native_threads` row with rotated 64-hex `auth_epoch`
 *    (same uid, operation_id, native_thread_id, profile_id, pending_request_id = NULL) rotates
 *    `auth_epoch` atomically, logs `remote_driver_v4_auth_epoch_rotated` with 12-char redacted
 *    prefixes, completes `beforeDispatch -> terminal -> proven` (no `RUNNER_CRASHED` / no journal
 *    `aborted`), releases `pending_request_id`, and heals subsequent turns without re-rotating.
 * 2. Cumulative (`codex`) stale-epoch rotation preserves the authoritative `total` baseline
 *    (never resets cumulative usage counters).
 *
 * Red (L1 diagnostics & fail-closed boundaries):
 * 3. Real concurrent busy (`pending_request_id` occupied) fails closed with
 *    `REMOTE_SESSION_BOUNDARY_PENDING_BUSY` (`reason = 'pending_request_busy'`) even when
 *    `auth_epoch` also changed, never mutates the row, and logs desensitized diagnostics.
 * 4. Cross-profile (`profile_id` mismatch) fails closed with
 *    `REMOTE_SESSION_BOUNDARY_PROFILE_MISMATCH` (`reason = 'profile_mismatch'`).
 * 5. Cross-user / missing thread row (`!row`) fails closed with
 *    `REMOTE_SESSION_BOUNDARY_NOT_FOUND` (`reason = 'thread_not_found'`).
 * 6. Empty/corrupted `auth_epoch` and incompatible `usage_mode`/`engine_id` fail closed without
 *    rotating `auth_epoch`.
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
  zeroCountersForUsagePolicy,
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
import { buildRemoteDriverTurnReceiptV5 } from '../billing/remoteDriverReceiptV5.js'
import {
  REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION,
  RemoteSessionBoundaryError,
  createRemoteDriverTurnFinance,
} from '../billing/remoteDriverTurnBilling.js'
import {
  parseContextV4,
  redactAuthEpochPrefix,
  sanitizeBillingDiagnostic,
  type RemoteDriverJournalContextV4,
} from '../billing/remoteDriverTurnBillingHelpers.js'
import type { CatalogSource } from '../http/proxy/modelAuthorityGate.js'
import { createLogger } from '../logging/logger.js'

const OP_ID = '11111111-1111-4111-8111-111111111525'
const RUN_ID = '22222222-2222-4222-8222-222222221525'
const PROFILE_ID = 'agy-profile-1'
const OTHER_PROFILE_ID = 'agy-profile-2'
const DISPATCH_ID = '44444444-4444-4444-8444-444444441525'
const NATIVE_SESSION_ID = 'conv-agy-stale-epoch-1525'
const OLD_EPOCH = 'a1b2c3d4e5f60123456789abcdef0123456789abcdef0123456789abcdef0123'
const NEW_EPOCH = 'f9e8d7c6b5a4fedcba9876543210fedcba9876543210fedcba9876543210fedc'

const AGY_POLICY: RemoteDriverUsagePolicy = {
  semanticsId: 'antigravity-result-per-turn-v1',
  mode: 'per_turn',
  inputField: 'input_tokens',
  outputField: 'output_tokens',
  cacheReadField: 'cache_read_input_tokens',
  cacheWriteField: 'cache_creation_input_tokens',
  inputIncludesCacheRead: false,
  outputIncludesReasoning: true,
  allowCacheWrite: true,
}

const CODEX_POLICY: RemoteDriverUsagePolicy = {
  semanticsId: 'codex-thread-cumulative-v1',
  mode: 'cumulative',
  inputField: 'inputTokens',
  outputField: 'outputTokens',
  cacheReadField: 'cachedInputTokens',
  cacheWriteField: 'cacheWriteInputTokens',
  reasoningField: 'reasoningOutputTokens',
  inputIncludesCacheRead: true,
  outputIncludesReasoning: true,
  allowCacheWrite: true,
}

interface StoredThreadRow {
  uid: string
  operation_id: string
  native_thread_id: string
  profile_id: string
  auth_epoch: string | null
  upstream_model: string
  total: Record<string, number>
  last_native_turn_id: string | null
  pending_request_id: string | null
  engine_id: string | null
  driver_id: string | null
  usage_semantics: string | null
  usage_mode: string | null
}

function makeFixture(opts: {
  driverId: 'antigravity' | 'codex'
  codexModel?: string
  bindingAuthEpoch?: string
  uid?: string
  profileId?: string
  initialThread: StoredThreadRow | null
}) {
  const reg = loadRemoteDriverRegistry().get(opts.driverId)!
  const upstreamModel = opts.driverId === 'antigravity' ? 'gemini-4-carbon' : opts.codexModel ?? 'gpt-5-4-codex'
  const canonicalModel = `${upstreamModel}-remote`
  const usagePolicy = opts.driverId === 'antigravity' ? AGY_POLICY : CODEX_POLICY
  const nowMs = Date.parse('2026-12-22T03:00:00.000Z')
  const kp = generateKeyPairSync('ed25519')
  const keyId = 'k-1525'
  const keyring: AuthorityKeyring = new Map([
    [keyId, new Uint8Array(Buffer.from(kp.publicKey.export({ format: 'jwk' }).x!, 'base64url'))],
  ])
  const uid = opts.uid ?? '42'
  const profileId = opts.profileId ?? PROFILE_ID
  const authEpoch = opts.bindingAuthEpoch ?? NEW_EPOCH

  const binding = {
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId: OP_ID,
    runId: RUN_ID,
    uid,
    containerDbId: '7',
    dockerId: 'a'.repeat(64),
    sessionKey: `agent:main:webchat:dm:ocv5_1525_${opts.driverId}`,
    canonicalModel,
    upstreamModel,
    driverId: reg.driverId,
    engineId: reg.engineId,
    authorityEngine: reg.authorityEngine,
    driverVersion: reg.driverVersion,
    driverDigest: reg.driverDigest,
    coreDigest: reg.coreDigest,
    probeFingerprint: 'b'.repeat(64),
    manifestSha256: 'c'.repeat(64),
    generation: '2',
    profileId,
    authEpoch,
    capability: 'd'.repeat(64),
    expiresAt: nowMs + 600_000,
  } as const

  const snapshot = new ModelCatalogSnapshot({
    securityEpoch: 700n,
    aliases: new Map(),
    entries: [
      {
        entryId: 1,
        modelId: canonicalModel,
        engine: reg.authorityEngine,
        providerId: 'remote-pool',
        upstreamModelId: upstreamModel,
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
        canonicalModel,
        {
          modelId: canonicalModel,
          displayName: canonicalModel,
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
  const desc = snapshot.resolve(canonicalModel)!
  const pricing = snapshot.billingPricingFor(canonicalModel)!

  const threadRow: StoredThreadRow | null = opts.initialThread ? structuredClone(opts.initialThread) : null
  let bindingNativeSessionId: string | null = opts.initialThread ? NATIVE_SESSION_ID : null
  let threadUpdateCount = 0
  let rollbackCount = 0
  let journalState: 'inflight' | 'finalizing' | 'committed' | 'aborted' = 'inflight'
  let journalCtx: { remoteNativeBillingRecovery: string; remoteDriverV4: RemoteDriverJournalContextV4 } | null = null
  let settledUsage: {
    usageId: string
    ledgerId: string
    costCredits: string
    requestId: string
    snapshot: Record<string, unknown>
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    turnKey: string
    status: string
  } | null = null

  const logs: Array<Record<string, unknown>> = []
  const log = createLogger({
    level: 'info',
    out: (line) => {
      try {
        logs.push(JSON.parse(line) as Record<string, unknown>)
      } catch {
        /* ignore non-json test log line */
      }
    },
  })

  const queryImpl = async (sql: string, params?: unknown[]) => {
    if (sql === 'BEGIN' || sql === 'COMMIT') return { rowCount: 0, rows: [] }
    if (sql === 'ROLLBACK') {
      rollbackCount += 1
      return { rowCount: 0, rows: [] }
    }
    if (sql.includes('pg_advisory_xact_lock')) return { rowCount: 1, rows: [] }
    if (sql.includes('FROM request_finalize_journal') && sql.includes('LIMIT 1')) {
      return { rowCount: 0, rows: [] }
    }
    if (sql.includes('remote-driver-v4:dispatch-input')) {
      if (journalCtx && typeof params?.[4] === 'string') {
        journalCtx.remoteDriverV4.input = JSON.parse(params[4])
      }
      return { rowCount: 1, rows: [] }
    }
    if (sql.includes('remote-driver-v4:dispatch')) {
      return {
        rowCount: 1,
        rows: [
          {
            dispatch_id: DISPATCH_ID,
            attempt_no: 1,
            session_id: 'web-ocv5-1525',
            owner_id: 'web-ui',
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
    if (sql.includes('INSERT INTO request_finalize_journal')) {
      journalState = 'inflight'
      const rawCtx = params?.find(
        (p) => typeof p === 'string' && p.includes('remoteNativeBillingRecovery'),
      ) as string | undefined
      if (rawCtx) {
        journalCtx = JSON.parse(rawCtx) as typeof journalCtx
      }
      return { rowCount: 1, rows: [{ request_id: params?.[0] }] }
    }
    if (sql.includes('remote-driver-v4:reserved')) {
      if (journalCtx && typeof params?.[3] === 'string') {
        journalCtx.remoteDriverV4 = JSON.parse(params[3]) as RemoteDriverJournalContextV4
      }
      return { rowCount: 1, rows: [] }
    }
    if (sql.includes('remote-driver-v4:host-start')) {
      if (journalCtx) journalCtx.remoteDriverV4.hostStartAttempted = true
      return { rowCount: 1, rows: [] }
    }
    if (sql.includes('FROM remote_native_threads') && sql.includes('FOR UPDATE')) {
      const qUid = String(params?.[0] ?? '')
      const qOp = String(params?.[1] ?? '')
      const qTid = String(params?.[2] ?? '')
      if (
        threadRow &&
        threadRow.uid === qUid &&
        threadRow.operation_id === qOp &&
        threadRow.native_thread_id === qTid
      ) {
        return { rowCount: 1, rows: [structuredClone(threadRow)] }
      }
      return { rowCount: 0, rows: [] }
    }
    if (sql.includes('UPDATE remote_native_threads') && sql.includes('pending_request_id = NULL')) {
      if (threadRow && threadRow.pending_request_id === params?.[3]) {
        threadRow.pending_request_id = null
        return { rowCount: 1, rows: [] }
      }
      return { rowCount: 0, rows: [] }
    }
    if (sql.includes('UPDATE remote_native_threads') && sql.includes('SET pending_request_id = $4')) {
      threadUpdateCount += 1
      assert.ok(
        sql.includes('auth_epoch = $10') &&
          sql.includes('profile_id = $11') &&
          sql.includes('pending_request_id IS NULL'),
        'bind UPDATE must atomically guard profile_id + pending_request_id IS NULL and rotate auth_epoch',
      )
      if (
        !threadRow ||
        threadRow.uid !== String(params?.[0]) ||
        threadRow.operation_id !== String(params?.[1]) ||
        threadRow.native_thread_id !== String(params?.[2]) ||
        threadRow.profile_id !== String(params?.[10]) ||
        threadRow.pending_request_id !== null
      ) {
        return { rowCount: 0, rows: [] }
      }
      threadRow.pending_request_id = String(params?.[3])
      threadRow.upstream_model = String(params?.[4])
      threadRow.engine_id = threadRow.engine_id ?? String(params?.[5])
      threadRow.driver_id = threadRow.driver_id ?? String(params?.[6])
      threadRow.usage_semantics = threadRow.usage_semantics ?? String(params?.[7])
      threadRow.usage_mode = threadRow.usage_mode ?? String(params?.[8])
      threadRow.auth_epoch = String(params?.[9])
      return { rowCount: 1, rows: [] }
    }
    if (sql.includes('UPDATE remote_native_threads') && sql.includes('SET total = $4::jsonb')) {
      if (threadRow) {
        threadRow.total = JSON.parse(String(params?.[3])) as Record<string, number>
        threadRow.last_native_turn_id = String(params?.[4])
      }
      return { rowCount: 1, rows: [] }
    }
    if (sql.includes('UPDATE request_finalize_journal') && sql.includes('{remoteDriverV4,native}')) {
      if (journalCtx && typeof params?.[3] === 'string') {
        journalCtx.remoteDriverV4.native = JSON.parse(params[3])
      }
      return { rowCount: 1, rows: [] }
    }
    if (sql.includes('FROM remote_agent_bindings') && sql.includes('FOR UPDATE')) {
      return { rowCount: 1, rows: [{ native_session_id: bindingNativeSessionId }] }
    }
    if (sql.includes('UPDATE remote_agent_bindings')) {
      bindingNativeSessionId = String(params?.[2] ?? bindingNativeSessionId)
      return { rowCount: 1, rows: [] }
    }
    if (sql.includes('FROM remote_native_turns')) return { rowCount: 0, rows: [] }
    if (sql.includes('INSERT INTO remote_native_turns')) return { rowCount: 1, rows: [] }
    if (sql.includes('UPDATE request_finalize_journal') && sql.includes('turnReceiptV5')) {
      if (journalCtx) {
        journalCtx.remoteDriverV4.receipt = JSON.parse(String(params?.[3]))
        journalCtx.remoteDriverV4.turnReceiptV5 = JSON.parse(String(params?.[4]))
      }
      return {
        rowCount: 1,
        rows: [{ persisted_turn_receipt_v5: journalCtx?.remoteDriverV4.turnReceiptV5 }],
      }
    }
    if (sql.includes('remote-driver-v4:readback')) {
      if (!settledUsage || !journalCtx) return { rowCount: 0, rows: [] }
      return {
        rowCount: 1,
        rows: [
          {
            state: journalState,
            ctx: journalCtx,
            usage_id: settledUsage.usageId,
            ledger_id: settledUsage.ledgerId,
            cost_credits: settledUsage.costCredits,
            account_id: null,
            model: canonicalModel,
            container_id: '7',
            session_id: 'web-ocv5-1525',
            turn_key: settledUsage.turnKey,
            dispatch_id: DISPATCH_ID,
            attempt_no: 1,
            status: settledUsage.status,
            input_tokens: String(settledUsage.inputTokens),
            output_tokens: String(settledUsage.outputTokens),
            cache_read_tokens: String(settledUsage.cacheReadTokens),
            cache_write_tokens: String(settledUsage.cacheWriteTokens),
            price_snapshot: settledUsage.snapshot,
            execution_revision: snapshot.executionRevision,
            security_epoch: '700',
            authority_kind: 'bridge_signed',
          },
        ],
      }
    }
    if (sql.includes("SET state='finalizing'") || sql.includes("SET state = 'finalizing'")) {
      journalState = 'finalizing'
      return { rowCount: 1, rows: [{ request_id: params?.[0] }] }
    }
    if (sql.includes("SET state='committed'") || sql.includes("SET state = 'committed'")) {
      journalState = 'committed'
      return { rowCount: 1, rows: [{ request_id: params?.[0] }] }
    }
    if (sql.includes('FROM usage_records')) {
      if (!settledUsage) return { rowCount: 0, rows: [] }
      return {
        rowCount: 1,
        rows: [
          {
            id: settledUsage.usageId,
            usage_id: settledUsage.usageId,
            ledger_id: settledUsage.ledgerId,
            cost_credits: settledUsage.costCredits,
            attribution_credits: settledUsage.costCredits,
          },
        ],
      }
    }
    if (sql.includes('remote-driver-v4:abandon-undispatched') || sql.includes('remote-driver-v4:prehost-abort')) {
      journalState = 'aborted'
      return { rowCount: 1, rows: [] }
    }
    throw new Error(`unexpected SQL in OCV5-1525 test: ${sql.slice(0, 140)}`)
  }

  const pool = {
    query: queryImpl,
    connect: async () => ({ query: queryImpl, release: () => {} }),
  } as unknown as Pool

  const finance = createRemoteDriverTurnFinance(
    {
      pool,
      preCheckRedis: { eval: async () => 1 } as unknown as PreCheckRedis,
      catalog: { assertFresh: async () => snapshot } as unknown as CatalogSource,
      keyring,
      loadUserModelAuthz: async (userId) => ({
        uid: userId,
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
      settle: async (_p, input) => {
        settledUsage = {
          usageId: '88001',
          ledgerId: '99001',
          costCredits: input.costCredits.toString(),
          requestId: input.requestId,
          snapshot: JSON.parse(input.snapshotJson) as Record<string, unknown>,
          inputTokens: Number(input.usage.input_tokens),
          outputTokens: Number(input.usage.output_tokens),
          cacheReadTokens: Number(input.usage.cache_read_tokens),
          cacheWriteTokens: Number(input.usage.cache_write_tokens),
          turnKey: input.turnKey ?? '',
          status: input.status,
        }
        return {
          usageId: 88001n,
          ledgerId: 99001n,
          settledCostCredits: input.costCredits,
          inserted: true,
        } as never
      },
    },
  )

  function signTurn(suffix: string, codexServiceTier?: 'fast' | 'ultrafast') {
    const authorityTurnId = remoteCanonicalSha256({ suite: 'ocv5-1525-auth', suffix }).slice(0, 32)
    const requestId = `req_1525_${suffix}`
    const turnKey = remoteCanonicalSha256({ suite: 'ocv5-1525-turn', suffix })
    const payload: ModelAuthorityPayload = {
      v: 1,
      keyId,
      uid: Number(uid),
      containerId: 7,
      authorityTurnId,
      connectionChallenge: `ch-1525-${suffix}`,
      canonicalModel,
      engine: reg.authorityEngine,
      billingRequestId: requestId,
      executionBackend: remotePoolBackendOf(binding),
      securityEpoch: 700,
      executionRevision: snapshot.executionRevision,
      issuedAt: nowMs - 1_000,
      expiresAt: nowMs + 300_000,
      executionDescriptor: {
        capabilityProfile: {
          ...desc.capabilityProfile,
          ...(codexServiceTier ? { codexServiceTier } : {}),
        } as unknown as ModelAuthorityPayload['executionDescriptor']['capabilityProfile'],
        capabilitySchemaVersion: desc.capabilitySchemaVersion,
        contextWindow: desc.contextWindow ?? 200_000,
        supportedEfforts: [...desc.capabilityProfile.reasoning.supported],
        supportsVision: desc.capabilityProfile.supportsVision,
      },
    }
    const lease: TurnLease = {
      v: 1,
      keyId,
      uid: Number(uid),
      containerId: 7,
      authorityTurnId,
      connectionChallenge: `ch-1525-${suffix}`,
      canonicalModel,
      securityEpoch: 700,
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
    return { authorityTurnId, requestId, turnKey, authorityEnvelope, leaseEnvelope }
  }

  return {
    binding,
    usagePolicy,
    pricing,
    desc,
    finance,
    signTurn,
    logs,
    getThreadRow: () => threadRow,
    getThreadUpdateCount: () => threadUpdateCount,
    getRollbackCount: () => rollbackCount,
    getJournalState: () => journalState,
    readJournal: () => parseContextV4(journalCtx?.remoteDriverV4),
    readCost: () => settledUsage?.costCredits,
  }
}

test('OCV5-1620: signed remote Codex tier freezes pricing once across dispatch, receipt and recovery', async () => {
  for (const [model, tier, expected, credits] of [
    ['gpt-6.3-astra', undefined, '1.000', '2000'],
    ['gpt-6.3-astra', 'fast', '2.000', '4000'],
    ['gpt-6.2-sol', 'ultrafast', '6.000', '12000'],
    ['gpt-6.3-astra', 'ultrafast', null, null],
  ] as const) {
    const f = makeFixture({
      driverId: 'codex',
      codexModel: model,
      initialThread: {
        uid: '42',
        operation_id: OP_ID,
        native_thread_id: NATIVE_SESSION_ID,
        profile_id: PROFILE_ID,
        auth_epoch: NEW_EPOCH,
        upstream_model: model,
        total: zeroCountersForUsagePolicy(CODEX_POLICY),
        last_native_turn_id: null,
        pending_request_id: null,
        engine_id: 'codex',
        driver_id: 'codex',
        usage_semantics: CODEX_POLICY.semanticsId,
        usage_mode: 'cumulative',
      },
    })
    const signed = f.signTurn('tier', tier)
    const admission = f.finance.admit({
      binding: f.binding, usagePolicy: f.usagePolicy, sessionKey: f.binding.sessionKey,
      turnKey: signed.turnKey, authorityEnvelope: signed.authorityEnvelope, leaseEnvelope: signed.leaseEnvelope,
    })
    if (!expected) {
      await assert.rejects(admission, /REMOTE_DRIVER_TIER_UNSUPPORTED/)
      continue
    }
    const turn = await admission
    assert.equal(f.readJournal().pricing.multiplier, expected)
    await turn.beforeHostStart()
    const baseline = await turn.bindNativeThread(NATIVE_SESSION_ID, false)
    const input = { sequence: 1, inputSha256: signed.turnKey }
    // A compromised or stale relay cannot silently add or drop the paid tier.
    await assert.rejects(turn.beforeDispatch({ ...input, serviceTier: tier ? 'standard' : 'fast' }),
      /REMOTE_DRIVER_TIER_MISMATCH/)
    assert.equal(f.readJournal().input, null)
    await turn.beforeDispatch({ ...input, serviceTier: tier })
    const receipt = buildRemoteReceiptV4({
      ...f.binding,
      authorityTurnId: signed.authorityTurnId,
      turnKey: signed.turnKey,
      requestId: signed.requestId,
      nativeSessionId: NATIVE_SESSION_ID,
      terminalId: 'codex-tier-1',
      policy: f.usagePolicy,
      countersBaseline: baseline,
      countersFinal: { ...zeroCountersForUsagePolicy(CODEX_POLICY), inputTokens: 1_000_000, outputTokens: 200_000 },
      nativeStatus: 'success',
      rawEvidenceDigest: 'e'.repeat(64),
      provenance: {
        generation: f.binding.generation,
        manifestHash: f.binding.manifestSha256,
        coreDigest: f.binding.coreDigest,
        probeFingerprint: f.binding.probeFingerprint,
      },
    })
    assert.deepEqual(await turn.terminal(receipt), { state: 'proven', requestId: signed.requestId })
    const ctx = f.readJournal()
    assert.equal(ctx.turnReceiptV5?.serviceTier, tier ?? 'standard')
    assert.equal(ctx.pricing.multiplier, expected)
    assert.equal(f.readCost(), credits)
    assert.throws(() => parseContextV4({ ...ctx, input: { ...input, serviceTier: tier ? 'standard' : 'fast' } }),
      /REMOTE_DRIVER_TIER_MISMATCH/)
    const mismatched = buildRemoteDriverTurnReceiptV5({
      scope: ctx.scope, receiptV4: receipt, serviceTier: tier ? 'standard' : 'fast',
    })
    assert.throws(() => parseContextV4({ ...ctx, turnReceiptV5: mismatched }),
      /REMOTE_TURN_RECEIPT_V5_SCOPE_MISMATCH/)
  }
})

test('OCV5-1525 green (per_turn / Antigravity): stale auth_epoch rotates atomically, settles proven, and heals future turns', async () => {
  const f = makeFixture({
    driverId: 'antigravity',
    bindingAuthEpoch: NEW_EPOCH,
    initialThread: {
      uid: '42',
      operation_id: OP_ID,
      native_thread_id: NATIVE_SESSION_ID,
      profile_id: PROFILE_ID,
      auth_epoch: OLD_EPOCH,
      upstream_model: 'gemini-4-carbon',
      total: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      last_native_turn_id: 'turn-prev-1',
      pending_request_id: null,
      engine_id: 'antigravity',
      driver_id: 'antigravity',
      usage_semantics: AGY_POLICY.semanticsId,
      usage_mode: 'per_turn',
    },
  })

  // Turn 2 after account fingerprint / auth_epoch rotation.
  const t2 = f.signTurn('turn2')
  const turn = await f.finance.admit({
    binding: f.binding,
    usagePolicy: f.usagePolicy,
    sessionKey: f.binding.sessionKey,
    turnKey: t2.turnKey,
    authorityEnvelope: t2.authorityEnvelope,
    leaseEnvelope: t2.leaseEnvelope,
  })
  await turn.beforeHostStart()
  const baseline = await turn.bindNativeThread(NATIVE_SESSION_ID, false)
  assert.equal(baseline, null)

  // Thread row atomically rotated to NEW_EPOCH and claimed by t2.requestId.
  assert.equal(f.getThreadRow()?.auth_epoch, NEW_EPOCH)
  assert.equal(f.getThreadRow()?.pending_request_id, t2.requestId)
  assert.equal(f.getThreadUpdateCount(), 1)

  // Structured rotation log emitted with 12-char redacted prefixes (never raw 64-char epochs).
  const rotLogs = f.logs.filter((l) => l.msg === 'remote_driver_v4_auth_epoch_rotated')
  assert.equal(rotLogs.length, 1)
  assert.equal(rotLogs[0]!.event, 'auth_epoch_rotated')
  assert.equal(rotLogs[0]!.oldEpochPrefix, OLD_EPOCH.slice(0, 12))
  assert.equal(rotLogs[0]!.newEpochPrefix, NEW_EPOCH.slice(0, 12))
  assert.equal(rotLogs[0]!.profileId, PROFILE_ID)
  assert.equal(rotLogs[0]!.driverId, 'antigravity')
  const serializedLogs = JSON.stringify(rotLogs)
  assert.ok(!serializedLogs.includes(OLD_EPOCH), 'full old auth_epoch must never be logged')
  assert.ok(!serializedLogs.includes(NEW_EPOCH), 'full new auth_epoch must never be logged')

  // Complete dispatch & terminal settlement (no RUNNER_CRASHED, no aborted journal).
  await turn.beforeDispatch({ sequence: 2, inputSha256: t2.turnKey })
  const countersFinal = {
    input_tokens: 1200,
    output_tokens: 400,
    cache_read_input_tokens: 200,
    cache_creation_input_tokens: 0,
  }
  const receipt = buildRemoteReceiptV4({
    engineId: f.binding.engineId,
    driverId: f.binding.driverId,
    driverVersion: f.binding.driverVersion,
    driverDigest: f.binding.driverDigest,
    uid: f.binding.uid,
    containerDbId: f.binding.containerDbId,
    dockerId: f.binding.dockerId,
    operationId: f.binding.operationId,
    runId: f.binding.runId,
    sessionKey: f.binding.sessionKey,
    canonicalModel: f.binding.canonicalModel,
    upstreamModel: f.binding.upstreamModel,
    profileId: f.binding.profileId,
    authEpoch: f.binding.authEpoch,
    authorityTurnId: t2.authorityTurnId,
    turnKey: t2.turnKey,
    requestId: t2.requestId,
    nativeSessionId: NATIVE_SESSION_ID,
    terminalId: 'agy-turn-2',
    policy: f.usagePolicy,
    countersBaseline: null,
    countersFinal,
    nativeStatus: 'success',
    rawEvidenceDigest: 'e'.repeat(64),
    provenance: {
      generation: f.binding.generation,
      manifestHash: f.binding.manifestSha256,
      coreDigest: f.binding.coreDigest,
      probeFingerprint: f.binding.probeFingerprint,
    },
  })
  const expectedCost = computeCost(
    {
      input_tokens: 1200,
      output_tokens: 400,
      cache_read_tokens: 200,
      cache_write_tokens: 0,
    },
    f.pricing,
  ).cost_credits
  assert.ok(expectedCost > 0n)

  const outcome = await turn.terminal(receipt)
  assert.deepEqual(
    outcome,
    { state: 'proven', requestId: t2.requestId },
    `expected proven settlement, logs=${JSON.stringify(f.logs)}`,
  )
  assert.equal(f.getJournalState(), 'committed')
  assert.equal(f.getThreadRow()?.pending_request_id, null)
  assert.equal(f.getThreadRow()?.auth_epoch, NEW_EPOCH)

  // Turn 3 on the healed row succeeds with zero additional rotation logs.
  const t3 = f.signTurn('turn3')
  const turn3 = await f.finance.admit({
    binding: f.binding,
    usagePolicy: f.usagePolicy,
    sessionKey: f.binding.sessionKey,
    turnKey: t3.turnKey,
    authorityEnvelope: t3.authorityEnvelope,
    leaseEnvelope: t3.leaseEnvelope,
  })
  await turn3.beforeHostStart()
  assert.equal(await turn3.bindNativeThread(NATIVE_SESSION_ID, false), null)
  assert.equal(f.logs.filter((l) => l.msg === 'remote_driver_v4_auth_epoch_rotated').length, 1)
  await turn3.abandonUndispatched()
})

test('OCV5-1525 green (cumulative / Codex): stale auth_epoch rotation preserves historical cumulative baseline', async () => {
  const priorTotal = {
    inputTokens: 1_000_000,
    cachedInputTokens: 400_000,
    cacheWriteInputTokens: 0,
    outputTokens: 250_000,
    reasoningOutputTokens: 100_000,
  }
  const f = makeFixture({
    driverId: 'codex',
    bindingAuthEpoch: NEW_EPOCH,
    initialThread: {
      uid: '42',
      operation_id: OP_ID,
      native_thread_id: NATIVE_SESSION_ID,
      profile_id: PROFILE_ID,
      auth_epoch: OLD_EPOCH,
      upstream_model: 'gpt-5-4-codex',
      total: priorTotal,
      last_native_turn_id: 'codex-turn-1',
      pending_request_id: null,
      engine_id: 'codex',
      driver_id: 'codex',
      usage_semantics: CODEX_POLICY.semanticsId,
      usage_mode: 'cumulative',
    },
  })

  const s = f.signTurn('codex2')
  const turn = await f.finance.admit({
    binding: f.binding,
    usagePolicy: f.usagePolicy,
    sessionKey: f.binding.sessionKey,
    turnKey: s.turnKey,
    authorityEnvelope: s.authorityEnvelope,
    leaseEnvelope: s.leaseEnvelope,
  })
  await turn.beforeHostStart()
  const baseline = await turn.bindNativeThread(NATIVE_SESSION_ID, false)
  assert.deepEqual(baseline, priorTotal)
  assert.equal(f.getThreadRow()?.auth_epoch, NEW_EPOCH)
  assert.deepEqual(f.getThreadRow()?.total, priorTotal)
  await turn.abandonUndispatched()
})

test('OCV5-1525 red: real concurrent pending_request_id conflict fails closed with granular diagnostics even when auth_epoch changed', async () => {
  const f = makeFixture({
    driverId: 'antigravity',
    bindingAuthEpoch: NEW_EPOCH,
    initialThread: {
      uid: '42',
      operation_id: OP_ID,
      native_thread_id: NATIVE_SESSION_ID,
      profile_id: PROFILE_ID,
      auth_epoch: OLD_EPOCH,
      upstream_model: 'gemini-4-carbon',
      total: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      last_native_turn_id: 'turn-prev-1',
      pending_request_id: 'req_inflight_other_turn',
      engine_id: 'antigravity',
      driver_id: 'antigravity',
      usage_semantics: AGY_POLICY.semanticsId,
      usage_mode: 'per_turn',
    },
  })

  const s = f.signTurn('busy')
  const turn = await f.finance.admit({
    binding: f.binding,
    usagePolicy: f.usagePolicy,
    sessionKey: f.binding.sessionKey,
    turnKey: s.turnKey,
    authorityEnvelope: s.authorityEnvelope,
    leaseEnvelope: s.leaseEnvelope,
  })
  await turn.beforeHostStart()

  let caught: unknown
  try {
    await turn.bindNativeThread(NATIVE_SESSION_ID, false)
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof RemoteSessionBoundaryError)
  assert.equal(caught.code, 'REMOTE_SESSION_BOUNDARY_PENDING_BUSY')
  assert.equal(caught.message, 'REMOTE_SESSION_BOUNDARY_PENDING_BUSY')
  assert.equal(caught.boundaryReason, 'pending_request_busy')
  assert.equal(caught.oldEpochPrefix, OLD_EPOCH.slice(0, 12))
  assert.equal(caught.newEpochPrefix, NEW_EPOCH.slice(0, 12))
  assert.equal(caught.diagnostic.hasPendingRequest, true)
  assert.equal(caught.diagnostic.authEpochMismatch, true)
  assert.equal(sanitizeBillingDiagnostic(caught), 'REMOTE_SESSION_BOUNDARY_PENDING_BUSY')

  // Must NEVER mutate thread row or rotate auth_epoch when pending_request_id is occupied.
  assert.equal(f.getThreadUpdateCount(), 0)
  assert.equal(f.getRollbackCount(), 1)
  assert.equal(f.getThreadRow()?.auth_epoch, OLD_EPOCH)
  assert.equal(f.getThreadRow()?.pending_request_id, 'req_inflight_other_turn')

  const warnLogs = f.logs.filter((l) => l.msg === 'remote_driver_v4_bind_boundary_mismatch')
  assert.equal(warnLogs.length, 1)
  assert.equal(warnLogs[0]!.code, 'REMOTE_SESSION_BOUNDARY_PENDING_BUSY')
  assert.equal(warnLogs[0]!.reason, 'pending_request_busy')
  assert.equal(warnLogs[0]!.oldEpochPrefix, OLD_EPOCH.slice(0, 12))
  assert.equal(warnLogs[0]!.newEpochPrefix, NEW_EPOCH.slice(0, 12))
  assert.ok(!JSON.stringify(warnLogs).includes(OLD_EPOCH))
  assert.ok(!JSON.stringify(warnLogs).includes(NEW_EPOCH))
  await turn.abandonUndispatched()
})

test('OCV5-1525 red: cross-profile mismatch fails closed with profile_mismatch diagnostics and never rotates auth_epoch', async () => {
  const f = makeFixture({
    driverId: 'antigravity',
    bindingAuthEpoch: NEW_EPOCH,
    profileId: PROFILE_ID,
    initialThread: {
      uid: '42',
      operation_id: OP_ID,
      native_thread_id: NATIVE_SESSION_ID,
      profile_id: OTHER_PROFILE_ID,
      auth_epoch: OLD_EPOCH,
      upstream_model: 'gemini-4-carbon',
      total: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      last_native_turn_id: 'turn-prev-1',
      pending_request_id: null,
      engine_id: 'antigravity',
      driver_id: 'antigravity',
      usage_semantics: AGY_POLICY.semanticsId,
      usage_mode: 'per_turn',
    },
  })

  const s = f.signTurn('crossprof')
  const turn = await f.finance.admit({
    binding: f.binding,
    usagePolicy: f.usagePolicy,
    sessionKey: f.binding.sessionKey,
    turnKey: s.turnKey,
    authorityEnvelope: s.authorityEnvelope,
    leaseEnvelope: s.leaseEnvelope,
  })
  await turn.beforeHostStart()

  let caught: unknown
  try {
    await turn.bindNativeThread(NATIVE_SESSION_ID, false)
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof RemoteSessionBoundaryError)
  assert.equal(caught.code, 'REMOTE_SESSION_BOUNDARY_PROFILE_MISMATCH')
  assert.equal(caught.boundaryReason, 'profile_mismatch')
  assert.equal(caught.diagnostic.profileId, PROFILE_ID)
  assert.equal(caught.diagnostic.rowProfileId, OTHER_PROFILE_ID)
  assert.equal(caught.oldEpochPrefix, OLD_EPOCH.slice(0, 12))
  assert.equal(caught.newEpochPrefix, NEW_EPOCH.slice(0, 12))
  assert.equal(f.getThreadUpdateCount(), 0)
  assert.equal(f.getThreadRow()?.auth_epoch, OLD_EPOCH)
  await turn.abandonUndispatched()
})

test('OCV5-1525 red: cross-user / missing thread row fails closed with thread_not_found diagnostics', async () => {
  // Thread row belongs to uid='999', while turn scope has uid='42' -> SELECT WHERE uid=$1 returns 0 rows.
  const f = makeFixture({
    driverId: 'antigravity',
    uid: '42',
    bindingAuthEpoch: NEW_EPOCH,
    initialThread: {
      uid: '999',
      operation_id: OP_ID,
      native_thread_id: NATIVE_SESSION_ID,
      profile_id: PROFILE_ID,
      auth_epoch: OLD_EPOCH,
      upstream_model: 'gemini-4-carbon',
      total: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      last_native_turn_id: 'turn-prev-1',
      pending_request_id: null,
      engine_id: 'antigravity',
      driver_id: 'antigravity',
      usage_semantics: AGY_POLICY.semanticsId,
      usage_mode: 'per_turn',
    },
  })

  const s = f.signTurn('crossuser')
  const turn = await f.finance.admit({
    binding: f.binding,
    usagePolicy: f.usagePolicy,
    sessionKey: f.binding.sessionKey,
    turnKey: s.turnKey,
    authorityEnvelope: s.authorityEnvelope,
    leaseEnvelope: s.leaseEnvelope,
  })
  await turn.beforeHostStart()

  let caught: unknown
  try {
    await turn.bindNativeThread(NATIVE_SESSION_ID, false)
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof RemoteSessionBoundaryError)
  assert.equal(caught.code, 'REMOTE_SESSION_BOUNDARY_NOT_FOUND')
  assert.equal(caught.boundaryReason, 'thread_not_found')
  assert.equal(caught.oldEpochPrefix, null)
  assert.equal(caught.newEpochPrefix, NEW_EPOCH.slice(0, 12))
  assert.equal(f.getThreadUpdateCount(), 0)
  assert.equal(f.getThreadRow()?.auth_epoch, OLD_EPOCH)
  await turn.abandonUndispatched()
})

test('OCV5-1525 red: corrupted empty auth_epoch and incompatible usage_mode fail closed without rotating', async () => {
  // 1. Corrupted empty stored auth_epoch.
  const fEmpty = makeFixture({
    driverId: 'antigravity',
    bindingAuthEpoch: NEW_EPOCH,
    initialThread: {
      uid: '42',
      operation_id: OP_ID,
      native_thread_id: NATIVE_SESSION_ID,
      profile_id: PROFILE_ID,
      auth_epoch: '   ',
      upstream_model: 'gemini-4-carbon',
      total: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      last_native_turn_id: 'turn-prev-1',
      pending_request_id: null,
      engine_id: 'antigravity',
      driver_id: 'antigravity',
      usage_semantics: AGY_POLICY.semanticsId,
      usage_mode: 'per_turn',
    },
  })
  const s1 = fEmpty.signTurn('emptyepoch')
  const t1 = await fEmpty.finance.admit({
    binding: fEmpty.binding,
    usagePolicy: fEmpty.usagePolicy,
    sessionKey: fEmpty.binding.sessionKey,
    turnKey: s1.turnKey,
    authorityEnvelope: s1.authorityEnvelope,
    leaseEnvelope: s1.leaseEnvelope,
  })
  await t1.beforeHostStart()
  await assert.rejects(t1.bindNativeThread(NATIVE_SESSION_ID, false), (err: unknown) => {
    assert.ok(err instanceof RemoteSessionBoundaryError)
    assert.equal(err.code, 'REMOTE_SESSION_BOUNDARY_AUTH_EPOCH_MISMATCH')
    assert.equal(err.boundaryReason, 'auth_epoch_mismatch')
    assert.equal(err.oldEpochPrefix, null)
    assert.equal(err.newEpochPrefix, NEW_EPOCH.slice(0, 12))
    return true
  })
  assert.equal(fEmpty.getThreadUpdateCount(), 0)
  await t1.abandonUndispatched()

  // 2. Incompatible usage_mode fails closed before rotating auth_epoch.
  const fMode = makeFixture({
    driverId: 'antigravity',
    bindingAuthEpoch: NEW_EPOCH,
    initialThread: {
      uid: '42',
      operation_id: OP_ID,
      native_thread_id: NATIVE_SESSION_ID,
      profile_id: PROFILE_ID,
      auth_epoch: OLD_EPOCH,
      upstream_model: 'gemini-4-carbon',
      total: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      last_native_turn_id: 'turn-prev-1',
      pending_request_id: null,
      engine_id: 'antigravity',
      driver_id: 'antigravity',
      usage_semantics: AGY_POLICY.semanticsId,
      usage_mode: 'cumulative',
    },
  })
  const s2 = fMode.signTurn('badmode')
  const t2 = await fMode.finance.admit({
    binding: fMode.binding,
    usagePolicy: fMode.usagePolicy,
    sessionKey: fMode.binding.sessionKey,
    turnKey: s2.turnKey,
    authorityEnvelope: s2.authorityEnvelope,
    leaseEnvelope: s2.leaseEnvelope,
  })
  await t2.beforeHostStart()
  await assert.rejects(t2.bindNativeThread(NATIVE_SESSION_ID, false), /REMOTE_USAGE_MODE_INCOMPATIBLE/)
  assert.equal(fMode.getThreadUpdateCount(), 0)
  assert.equal(fMode.getThreadRow()?.auth_epoch, OLD_EPOCH)
  await t2.abandonUndispatched()

  // 3. Redaction helper edge cases.
  assert.equal(redactAuthEpochPrefix(OLD_EPOCH), OLD_EPOCH.slice(0, 12))
  assert.equal(redactAuthEpochPrefix('epoch-1'), 'epoch-1')
  assert.equal(redactAuthEpochPrefix('   '), null)
  assert.equal(redactAuthEpochPrefix(null), null)
  assert.equal(redactAuthEpochPrefix(123), null)
})
