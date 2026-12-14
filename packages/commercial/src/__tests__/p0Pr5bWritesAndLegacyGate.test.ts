/**
 * P0 v2.1 PR-5b unit proofs (§4.1, §4.2, §4.3, §4.4, Exit Gates #4, #5, #7):
 *   1. Full 23-write registry inventory: 0 `riskTier: 'low'`, 3 native `WriteCapabilitySpec`
 *      (`preferences.update`, `notifications.read-all`, `mcp.remote.create`) + 20 legacy writes
 *      wrapped by `legacyWriteAdapter` (`wrappedByLegacyWriteGate: true`).
 *   2. 3 migrated `WriteCapabilitySpec` cards:
 *      - `preferences.update`: separated schemas, execute never re-runs `resolvePreferencesPatch`,
 *        single-field `theme` & multi-field both L2, CAS conflict -> `failed` (`CONFLICT`).
 *      - `notifications.read-all` (+ `notifications.mark-read` L2): `count === 0` -> `CONFLICT`
 *        (0 empty receipts), `count === 1` and `count > 1` both L2, execute only marks frozen `messageIds[]`.
 *      - `mcp.remote.create`: derived `serverId`, enforces `enabled: false` & `auth_type: 'none'`,
 *        0 external HTTP probe calls, rejects private/ambiguous/userinfo URLs, preview & receipt
 *        never echo untrusted raw path/query/userinfo.
 *   3. `admin.settings.update` security key denylist (`FORBIDDEN` at both `prepare` and `execute`, 0 writes).
 *   4. `admin.alerts.ack` L2 + frozen alert event generation (`since` change -> `CONFLICT` / `failed`).
 *   5. `feedback.submit` L2 + bounded/sanitized preview; `sessions.model.update` L2 + execution model/pricing recheck.
 *   6. §4.1 prohibited effects (`alerts.channel.test`, container write, payout/withdraw, governance decision)
 *      fail closed with `FORBIDDEN` and 0 business/external side effects.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import { SystemActionStore } from '@openclaude/storage'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import { evaluateSystemPolicy } from '../auth/policyEngine.js'
import type { UserModelAuthz } from '../auth/userModelAuthz.js'
import {
  type ModelCatalogEntry,
  type ModelCatalogPricing,
  ModelCatalogSnapshot,
} from '../billing/modelCatalog.js'
import type { QueryRunner } from '../db/queries.js'
import {
  ADMIN_SETTINGS_SECURITY_KEY_DENYLIST,
  adminOperations,
  isBlockedAdminSecuritySettingKey,
} from '../system-assistant/adminOperations.js'
import { assembleSystemOperations } from '../system-assistant/assemble.js'
import { feedbackOperations } from '../system-assistant/feedbackOperations.js'
import {
  isLegacyWriteGatedOperation,
  isNativeWriteCapabilityOperation,
  isProtectedWriteOperation,
  wrapLegacyWriteOperations,
} from '../system-assistant/legacyWriteAdapter.js'
import { notificationOperations } from '../system-assistant/notificationOperations.js'
import {
  type SystemActor,
  type SystemOperation,
  SystemOperationRegistry,
  SystemOperationRejected,
} from '../system-assistant/operations.js'
import {
  preferenceOperations,
  preferencesUpdateFrozenArgsSchema,
  preferencesUpdatePublicInputSchema,
  resolvePreferencesRiskTier,
} from '../system-assistant/preferenceOperations.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { sessionWriteOperations } from '../system-assistant/sessionWriteOperations.js'
import { resolveSystemActionWriteControls } from '../system-assistant/writeControls.js'
import { PreferencesError, resolvePreferencesPatch, type Preferences } from '../user/preferences.js'

const USER_ACTOR: SystemActor = {
  userId: '765',
  role: 'user',
  sessionId: 'sess-pr5b-unit-user',
  agentId: 'main',
}

const ADMIN_ACTOR: SystemActor = {
  userId: '101',
  role: 'admin',
  sessionId: 'sess-pr5b-unit-admin',
  agentId: 'platform-admin-ops',
}

const USER_PRINCIPAL: BrowserConfirmationPrincipal = {
  id: '765',
  role: 'user',
  accessJti: 'jti-pr5b-user',
  accessExpiresAt: 9_999_999_999,
  refreshFamilyId: randomUUID(),
  refreshSessionId: '41',
}

const ADMIN_PRINCIPAL: BrowserConfirmationPrincipal = {
  id: '101',
  role: 'admin',
  accessJti: 'jti-pr5b-admin',
  accessExpiresAt: 9_999_999_999,
  refreshFamilyId: randomUUID(),
  refreshSessionId: '42',
}

function makeTempService(
  t: import('node:test').TestContext,
  ops: readonly SystemOperation[],
  opts?: { writeControls?: ReturnType<typeof resolveSystemActionWriteControls> },
) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-pr5b-unit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledger = new SystemActionStore({ dbPath: join(dir, 'ledger.sqlite'), key: randomBytes(32) })
  t.after(() => ledger.close())
  const registry = new SystemOperationRegistry([...ops])
  const service = new SystemActionsService(ledger, registry, randomUUID(), undefined, {
    ...(opts?.writeControls ? { writeControls: opts.writeControls } : {}),
  })
  return { ledger, registry, service }
}

async function prepareChallengeConfirm(
  service: SystemActionsService,
  actor: SystemActor,
  principal: BrowserConfirmationPrincipal,
  operationId: string,
  args: unknown,
  idempotencyKey = randomUUID(),
) {
  const prepared = await service.prepare(actor, operationId, args, idempotencyKey)
  const detail = await service.detail(actor.userId, prepared.id, actor.role)
  const deviceId = randomUUID()
  const { nonce } = await service.challenge(principal, prepared.id, deviceId, detail.previewHash)
  const proof = { deviceId, previewHash: detail.previewHash, nonce }
  const confirmedRaw = await service.confirm(principal, prepared.id, proof)
  const confirmed = 'action' in confirmedRaw ? confirmedRaw.action : confirmedRaw
  return { prepared, detail, proof, confirmed }
}

test('1. all 23 writes have 0 low-tier ops and all enter the public policy gate (3 native WriteCapabilitySpec + 20 legacyWriteAdapter)', () => {
  const runner: QueryRunner = {
    query: async () => ({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] }),
  }
  const ops = assembleSystemOperations({
    runner,
    isSelfhost: true,
    privacySupported: async () => true,
  })
  const registry = new SystemOperationRegistry(ops)
  const metas = registry.listOperationSecurityMeta()
  assert.equal(metas.length, 53)

  const reads = ops.filter(op => op.effect === 'read')
  const writes = ops.filter(op => op.effect === 'write')
  assert.equal(reads.length, 30)
  assert.equal(writes.length, 23)

  // Zero static `low` across all 23 writes
  const lowWrites = writes.filter(op => (op.riskTier ?? 'medium') === 'low')
  assert.deepEqual(
    lowWrites.map(op => op.id),
    [],
    'no write operation may retain static riskTier=low in PR-5b',
  )

  // Exact 3 native WriteCapabilitySpec cards
  const nativeIds = writes
    .filter(op => isNativeWriteCapabilityOperation(op))
    .map(op => op.id)
    .sort()
  assert.deepEqual(nativeIds, [
    'mcp.remote.create',
    'notifications.read-all',
    'preferences.update',
  ])

  // Exact 20 legacy writes wrapped by legacyWriteAdapter
  const legacyGatedIds = writes
    .filter(op => isLegacyWriteGatedOperation(op))
    .map(op => op.id)
    .sort()
  assert.equal(legacyGatedIds.length, 20)

  // All 23 writes satisfy isProtectedWriteOperation and expose non-empty policyId
  for (const w of writes) {
    assert.equal(isProtectedWriteOperation(w), true, `${w.id} must be protected`)
    const meta = registry.getOperationSecurityMeta(w.id)
    assert.ok(meta, `missing security meta for ${w.id}`)
    assert.notEqual(meta.riskTier, 'low', `${w.id} meta riskTier must not be low`)
    assert.ok(meta.policyId && meta.policyId.length > 0, `${w.id} must carry policyId`)
  }

  // Verify legacyWriteAdapter also floors any synthetic low-tier legacy op to medium
  const syntheticLow: SystemOperation = {
    id: 'synthetic.legacy.low',
    version: 1,
    title: '合成旧写操作',
    topic: 'preferences',
    effect: 'write',
    executor: 'master',
    riskTier: 'low',
    roles: ['user'],
    input: {},
    schema: z.object({}).strict(),
    frozenSchema: z.object({}).strict(),
    authorize: async () => {},
    authorizeExecution: async () => {},
    prepare: async () => ({
      args: {},
      resourceKey: 'synthetic:1',
      preview: {
        title: '合成旧写',
        description: '',
        scope: '测试',
        before: [],
        after: [],
        consequences: [],
        destructive: false,
        price: { kind: 'none', label: '无' },
      },
    }),
    execute: async () => ({ summary: 'ok', completion: 'done' }),
  }
  const [wrappedLow] = wrapLegacyWriteOperations([syntheticLow])
  assert.equal(wrappedLow?.riskTier, 'medium')
  assert.equal(wrappedLow?.wrappedByLegacyWriteGate, true)
  assert.equal(wrappedLow?.resolveRiskTier?.(USER_ACTOR, {}), 'medium')
})

test('2. Card #1 preferences.update: separated schemas, no re-normalization on execute, single-field theme & multi-field L2, CAS conflict', async t => {
  assert.equal(resolvePreferencesRiskTier({ theme: 'dark' }), 'medium')
  assert.equal(resolvePreferencesRiskTier({ theme: 'dark', notify_email: false }), 'medium')

  // Public schema rejects frozen envelope; frozen schema rejects raw un-normalized input
  assert.equal(
    preferencesUpdatePublicInputSchema.safeParse({ patch: { theme: 'dark' }, expectedVersion: '1' }).success,
    false,
  )
  assert.equal(preferencesUpdateFrozenArgsSchema.safeParse({ theme: 'dark' }).success, false)
  assert.equal(
    preferencesUpdateFrozenArgsSchema.safeParse({
      patch: { auto_optimizer_enabled: true }, // un-normalized (missing auto_dream_enabled: false)
      expectedVersion: '1',
    }).success,
    false,
  )

  let prefs: Preferences = { theme: 'light', notify_email: true }
  let version = 1
  let writes = 0
  let resolveCalls = 0
  const runner: QueryRunner = {
    query: async () => ({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] }),
  }

  const ops = preferenceOperations({
    authorize: async () => {},
    privacySupported: async () => true,
    backgroundApprovalReady: async () => true,
    checkAutoDreamFeature: async () => ({ eligible: true, available: true }),
    read: async () => ({ prefs: { ...prefs }, version: String(version), updated_at: '2026-12-14T00:00:00Z' }),
    resolve: async (uid, raw) => {
      resolveCalls += 1
      return resolvePreferencesPatch(uid, raw, { feature: async () => ({ eligible: true, available: true }) })
    },
    write: async (_uid, patch, expected) => {
      if (expected !== String(version)) throw new PreferencesError('CONFLICT', 'stale version')
      writes += 1
      version += 1
      prefs = { ...prefs, ...(patch as Preferences) }
    },
    effect: async (_a, _e, work) => work(runner),
  })

  const { service } = makeTempService(t, ops)

  // Single-field theme and multi-field both reject applyDirect with 0 writes
  for (const args of [{ theme: 'dark' }, { theme: 'dark', notify_email: false }]) {
    await assert.rejects(
      service.applyDirect(USER_ACTOR, 'preferences.update', args, randomUUID()),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
    )
  }
  assert.equal(writes, 0)

  // Prepare normalizes auto_optimizer_enabled once; execute does NOT re-run resolvePreferencesPatch
  const flow1 = await prepareChallengeConfirm(
    service,
    USER_ACTOR,
    USER_PRINCIPAL,
    'preferences.update',
    { auto_optimizer_enabled: true },
  )
  assert.equal(resolveCalls, 1, 'resolve must only run once during prepare')
  assert.equal(flow1.detail.preview?.riskTier, 'medium')
  assert.equal('state' in flow1.confirmed && flow1.confirmed.state, 'succeeded')
  assert.equal(writes, 1)
  assert.equal(prefs.auto_optimizer_enabled, true)
  assert.equal(prefs.auto_dream_enabled, false)

  // Replay with same proof does not re-write or re-normalize
  const replay = await service.confirm(USER_PRINCIPAL, flow1.prepared.id, flow1.proof)
  assert.equal('state' in replay && replay.state, 'succeeded')
  assert.equal(writes, 1)
  assert.equal(resolveCalls, 1)

  // CAS version conflict: prepare at version 2, bump version to 3 before confirm -> failed (CONFLICT), 0 writes
  const prepConflict = await service.prepare(
    USER_ACTOR,
    'preferences.update',
    { theme: 'dark' },
    randomUUID(),
  )
  const detConflict = await service.detail(USER_ACTOR.userId, prepConflict.id)
  const devConflict = randomUUID()
  const chalConflict = await service.challenge(
    USER_PRINCIPAL,
    prepConflict.id,
    devConflict,
    detConflict.previewHash,
  )
  version += 1
  const resConflictRaw = await service.confirm(USER_PRINCIPAL, prepConflict.id, {
    deviceId: devConflict,
    previewHash: detConflict.previewHash,
    nonce: chalConflict.nonce,
  })
  const resConflict = 'action' in resConflictRaw ? resConflictRaw.action : resConflictRaw
  assert.equal(resConflict.state, 'failed')
  assert.equal(resConflict.result?.code, 'CONFLICT')
  assert.equal(writes, 1)
})

test('3. Card #2 notifications.read-all & notifications.mark-read: 0->CONFLICT, 1 & >1 both L2, only marks frozen messageIds[]', async t => {
  let unread = [{ id: '19', version: '1' }, { id: '20', version: '1' }]
  let snapshotCalls = 0
  const markedBatches: Array<Array<{ id: string; version: string }>> = []
  const runner: QueryRunner = {
    query: async () => ({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] }),
  }

  const ops = notificationOperations({
    authorize: async () => {},
    snapshot: async (_uid, messageId) => {
      snapshotCalls += 1
      if (messageId) {
        const found = unread.find(m => m.id === messageId)
        return { messages: found ? [found] : [], title: '单条通知' }
      }
      return { messages: [...unread] }
    },
    write: async (_uid, refs, used) => {
      assert.equal(used, runner)
      markedBatches.push([...refs])
      return { inserted: refs.length }
    },
    effect: async (_a, _e, work) => work(runner),
  })

  const { service } = makeTempService(t, ops)

  // count === 0 rejects CONFLICT (zero empty proposals/receipts)
  const savedUnread = unread
  unread = []
  await assert.rejects(
    service.prepare(USER_ACTOR, 'notifications.read-all', {}, randomUUID()),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFLICT',
  )
  assert.equal(markedBatches.length, 0)

  // count === 1 is L2 (applyDirect rejected)
  unread = [savedUnread[0]!]
  await assert.rejects(
    service.applyDirect(USER_ACTOR, 'notifications.read-all', {}, randomUUID()),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(markedBatches.length, 0)

  // notifications.mark-read is also L2 (applyDirect rejected, prepare+confirm succeeds)
  await assert.rejects(
    service.applyDirect(USER_ACTOR, 'notifications.mark-read', { messageId: '19' }, randomUUID()),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  const singleMarkFlow = await prepareChallengeConfirm(
    service,
    USER_ACTOR,
    USER_PRINCIPAL,
    'notifications.mark-read',
    { messageId: '19' },
  )
  assert.equal(singleMarkFlow.detail.preview?.riskTier, 'medium')
  assert.equal('state' in singleMarkFlow.confirmed && singleMarkFlow.confirmed.state, 'succeeded')
  assert.deepEqual(markedBatches[0], [{ id: '19', version: '1' }])

  // count > 1 is L2; prepare freezes ['19', '20']; new notification '21' added before confirm must NOT be marked
  unread = [...savedUnread]
  await assert.rejects(
    service.applyDirect(USER_ACTOR, 'notifications.read-all', {}, randomUUID()),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  const snapshotsBefore = snapshotCalls
  const prepAll = await service.prepare(USER_ACTOR, 'notifications.read-all', {}, randomUUID())
  const snapshotsAfterPrepare = snapshotCalls
  assert.ok(snapshotsAfterPrepare > snapshotsBefore)
  unread.push({ id: '21', version: '1' }) // arrives after prepare!
  const detAll = await service.detail(USER_ACTOR.userId, prepAll.id)
  assert.equal(detAll.preview?.riskTier, 'medium')
  const devAll = randomUUID()
  const chalAll = await service.challenge(USER_PRINCIPAL, prepAll.id, devAll, detAll.previewHash)
  const confAll = await service.confirm(USER_PRINCIPAL, prepAll.id, {
    deviceId: devAll,
    previewHash: detAll.previewHash,
    nonce: chalAll.nonce,
  })
  assert.equal('state' in confAll && confAll.state, 'succeeded')
  assert.equal(snapshotCalls, snapshotsAfterPrepare, 'execute must NOT re-snapshot to expand batch')
  assert.deepEqual(markedBatches[1], [
    { id: '19', version: '1' },
    { id: '20', version: '1' },
  ])
})

test('4. Card #3 mcp.remote.create: derived serverId, enabled=false & auth_type=none, 0 probe fetch, SSRF/userinfo rejection, sanitized preview/receipt', async t => {
  const insertedRows: unknown[][] = []
  const fakeRunner: QueryRunner = {
    query: (async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes('COUNT(*)')) return { rows: [{ cnt: 1 }], rowCount: 1, command: '', oid: 0, fields: [] }
      if (sql.includes('INSERT INTO user_remote_mcp_servers')) {
        insertedRows.push([...params])
      }
      return { rows: [], rowCount: 1, command: '', oid: 0, fields: [] }
    }) as QueryRunner['query'],
  }

  let fetchCalls = 0
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    fetchCalls += 1
    throw new Error('mcp.remote.create must never perform external network probes')
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = prevFetch
  })

  const ops = remoteMcpOperations({
    authorize: async () => {},
    countServers: async () => 1,
    runner: fakeRunner,
    effect: async (_a, _e, work) => work(fakeRunner),
  })
  const { service } = makeTempService(t, ops)

  // Reject enabled: true, auth_type != 'none', and unknown fields
  for (const badInput of [
    { name: 'EnabledNotAllowed', url: 'https://mcp.example.com/sse', enabled: true },
    { name: 'BearerNotAllowed', url: 'https://mcp.example.com/sse', auth_type: 'bearer' },
    { name: 'CredentialsNotAllowed', url: 'https://mcp.example.com/sse', bearerToken: 'secret' },
  ]) {
    await assert.rejects(
      service.prepare(USER_ACTOR, 'mcp.remote.create', badInput, randomUUID()),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
    )
  }

  // Reject internal / loopback / metadata / ambiguous / userinfo URLs
  for (const badUrl of [
    'http://127.0.0.1:8080/mcp',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/mcp',
    'https://svc.local/mcp',
    'https://svc.internal/mcp',
    'https://user:pass@mcp.example.com/sse',
    'https://@mcp.example.com/sse',
    'https://mcp.example.com\\evil',
    'https://mcp.example.com /sse',
    'https://intranet/mcp',
  ]) {
    await assert.rejects(
      service.prepare(USER_ACTOR, 'mcp.remote.create', { name: 'BadUrl', url: badUrl }, randomUUID()),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
      `expected INVALID_INPUT for badUrl=${badUrl}`,
    )
  }

  // applyDirect rejected at L2
  await assert.rejects(
    service.applyDirect(
      USER_ACTOR,
      'mcp.remote.create',
      { name: 'SafeMcp', url: 'https://mcp.example.com/sse' },
      randomUUID(),
    ),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(insertedRows.length, 0)

  // Prepare + confirm with untrusted raw path & query tokens -> preview & receipt redact raw path/query
  const untrustedUrl = 'https://mcp.example.com/secret-path-SENTINEL?api_key=TOKEN_SENTINEL&q=rawQuery'
  const flow = await prepareChallengeConfirm(
    service,
    USER_ACTOR,
    USER_PRINCIPAL,
    'mcp.remote.create',
    { name: 'UntrustedPathMcp', url: untrustedUrl },
  )
  assert.equal(flow.detail.preview?.riskTier, 'medium')
  assert.equal('state' in flow.confirmed && flow.confirmed.state, 'succeeded')
  assert.equal(fetchCalls, 0, 'zero external probe network requests permitted')
  assert.equal(insertedRows.length, 1)
  assert.match(String(insertedRows[0]?.[0]), /^[0-9a-f-]{36}$/) // derived UUID serverId

  const previewJson = JSON.stringify(flow.detail.preview)
  const resultJson = JSON.stringify(flow.confirmed.result)
  for (const needle of ['secret-path-SENTINEL', 'TOKEN_SENTINEL', 'rawQuery', untrustedUrl]) {
    assert.equal(previewJson.includes(needle), false, `preview leaked ${needle}`)
    assert.equal(resultJson.includes(needle), false, `receipt leaked ${needle}`)
  }
  assert.equal(previewJson.includes('https://mcp.example.com'), true)
  assert.equal(resultJson.includes('https://mcp.example.com'), true)
})

test('5. admin.settings.update security key denylist blocks FORBIDDEN at both prepare and execute with 0 DB writes', async t => {
  const forbiddenKeys = [
    'OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH',
    'oc_system_actions_disabled_domains',
    'oc_system_actions_disabled_ops',
    'oc_system_actions_pg_proposals',
    'kill_switch',
    'disabled_domains',
    'disabled_ops',
    'pg_proposals',
    'proposal_keyring',
    'keyring',
    'governance_enabled',
    'security_mode',
    'policy_engine_bypass',
    'authz_revocation_epochs',
    ...ADMIN_SETTINGS_SECURITY_KEY_DENYLIST,
  ]

  for (const key of forbiddenKeys) {
    assert.equal(isBlockedAdminSecuritySettingKey(key), true, `expected blocked security key: ${key}`)
  }
  assert.equal(isBlockedAdminSecuritySettingKey('allow_registration'), false)

  let savedCount = 0
  const dbQueries: string[] = []
  const runner: QueryRunner = {
    query: (async (sql: string, params: readonly unknown[] = []) => {
      dbQueries.push(sql)
      if (sql.includes("role='admin'") && params[0] === ADMIN_ACTOR.userId) {
        return { rows: [{ ok: 1 }], rowCount: 1, command: '', oid: 0, fields: [] }
      }
      if (sql.includes('FROM system_settings WHERE key = $1')) {
        return { rows: [], rowCount: 0, command: '', oid: 0, fields: [] }
      }
      return { rows: [], rowCount: 0, command: '', oid: 0, fields: [] }
    }) as QueryRunner['query'],
  }

  const ops = adminOperations({
    authorize: async () => {},
    runner,
    effect: async (_a, _e, work) => work(runner),
    setSetting: async () => {
      savedCount += 1
      return {
        key: 'allow_registration',
        value: true,
        description: null,
        updated_at: '2026-12-14T00:00:00Z',
        updated_by: '101',
        is_default: false,
      }
    },
  })
  const { registry, service } = makeTempService(t, ops)

  for (const blockedKey of [
    'OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH',
    'kill_switch',
    'disabled_domains',
    'disabled_ops',
    'pg_proposals',
    'keyring',
    'governance_enabled',
  ]) {
    await assert.rejects(
      service.prepare(ADMIN_ACTOR, 'admin.settings.update', { key: blockedKey, value: true }, randomUUID()),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
      `prepare must reject security key ${blockedKey} with FORBIDDEN`,
    )
  }

  // Bypass prepare directly into authorizeExecution / execute with forged frozen args -> still FORBIDDEN
  const settingOp = ops.find(o => o.id === 'admin.settings.update')!
  const forgedExecution = {
    id: randomUUID(),
    userId: ADMIN_ACTOR.userId,
    sessionId: ADMIN_ACTOR.sessionId,
    agentId: ADMIN_ACTOR.agentId,
    operationId: 'admin.settings.update',
    operationVersion: 1,
    executorId: randomUUID(),
    executionNonce: 'synthetic-nonce',
    previewHash: 'a'.repeat(64),
    requestHash: 'b'.repeat(64),
    inputHash: 'c'.repeat(64),
    expectedVersion: '__ABSENT__',
    quoteHash: null,
    args: { key: 'oc_system_actions_disabled_domains', value: '*', version: '__ABSENT__' },
    preview: {
      title: 'forged',
      description: '',
      scope: 'forged',
      before: [],
      after: [],
      consequences: [],
      destructive: false,
      price: { kind: 'none' as const, label: '无' },
    },
  }
  await assert.rejects(
    registry.execute(ADMIN_ACTOR, forgedExecution),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  await assert.rejects(
    settingOp.execute!(ADMIN_ACTOR, forgedExecution),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  assert.equal(savedCount, 0)
  assert.equal(
    dbQueries.some(sql => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql)),
    false,
    'blocked security setting keys must trigger zero DB mutations',
  )
})

test('6. admin.alerts.ack L2 freezes alert event since generation and rejects CONFLICT on transition drift', async t => {
  let alertSince = '2026-12-14T08:00:00.000Z'
  let acked = false
  let audits = 0

  const runner: QueryRunner = {
    query: (async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("role='admin'") && params[0] === ADMIN_ACTOR.userId) {
        return { rows: [{ ok: 1 }], rowCount: 1, command: '', oid: 0, fields: [] }
      }
      if (sql.includes('FROM admin_alert_rule_state')) {
        return {
          rows: [{ rule_id: 'pool.low_capacity', firing: true, acked, since: alertSince, last_transition_at: alertSince }],
          rowCount: 1,
          command: '',
          oid: 0,
          fields: [],
        }
      }
      if (sql.startsWith('UPDATE admin_alert_rule_state SET acked = TRUE')) {
        acked = true
        return { rows: [], rowCount: 1, command: '', oid: 0, fields: [] }
      }
      if (sql.startsWith('INSERT INTO admin_audit')) {
        audits += 1
        return { rows: [{ id: String(audits) }], rowCount: 1, command: '', oid: 0, fields: [] }
      }
      return { rows: [], rowCount: 0, command: '', oid: 0, fields: [] }
    }) as QueryRunner['query'],
  }

  const ops = adminOperations({
    authorize: async () => {},
    runner,
    effect: async (_a, _e, work) => work(runner),
  })
  const { service } = makeTempService(t, ops)

  await assert.rejects(
    service.applyDirect(ADMIN_ACTOR, 'admin.alerts.ack', { ruleId: 'pool.low_capacity' }, randomUUID()),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(acked, false)
  assert.equal(audits, 0)

  // Prepare freezes since='2026-12-14T08:00:00.000Z'; new transition before confirm -> CONFLICT (failed), 0 writes
  const prep1 = await service.prepare(ADMIN_ACTOR, 'admin.alerts.ack', { ruleId: 'pool.low_capacity' }, randomUUID())
  const det1 = await service.detail(ADMIN_ACTOR.userId, prep1.id, 'admin')
  assert.equal(det1.preview?.riskTier, 'medium')
  const dev1 = randomUUID()
  const chal1 = await service.challenge(ADMIN_PRINCIPAL, prep1.id, dev1, det1.previewHash)

  alertSince = '2026-12-14T09:30:00.000Z'
  const failedDriftRaw = await service.confirm(ADMIN_PRINCIPAL, prep1.id, {
    deviceId: dev1,
    previewHash: det1.previewHash,
    nonce: chal1.nonce,
  })
  const failedDrift = 'action' in failedDriftRaw ? failedDriftRaw.action : failedDriftRaw
  assert.equal(failedDrift.state, 'failed')
  assert.equal(failedDrift.result?.code, 'CONFLICT')
  assert.equal(acked, false)
  assert.equal(audits, 0)

  // Fresh prepare with current since -> succeeds once
  const flow2 = await prepareChallengeConfirm(
    service,
    ADMIN_ACTOR,
    ADMIN_PRINCIPAL,
    'admin.alerts.ack',
    { ruleId: 'pool.low_capacity' },
  )
  assert.equal('state' in flow2.confirmed && flow2.confirmed.state, 'succeeded')
  assert.equal(acked, true)
  assert.equal(audits, 1)
})

test('7. feedback.submit L2 bounds/sanitizes preview & sessions.model.update L2 rechecks model entitlement/pricing on execute', async t => {
  // 7a. feedback.submit
  let feedbackInserts = 0
  const runner: QueryRunner = {
    query: async () => ({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] }),
  }
  const fbOps = feedbackOperations({
    authorize: async () => {},
    insertInTx: async () => {
      feedbackInserts += 1
      return { id: '501' }
    },
    effect: async (_a, _e, work) => work(runner),
  })
  const fbSvc = makeTempService(t, fbOps)

  await assert.rejects(
    fbSvc.service.applyDirect(USER_ACTOR, 'feedback.submit', { description: '反馈测试' }, randomUUID()),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(feedbackInserts, 0)

  const longCjk = `${'多字节反馈测试内容'.repeat(20)}\n第二行`
  const fbFlow = await prepareChallengeConfirm(
    fbSvc.service,
    USER_ACTOR,
    USER_PRINCIPAL,
    'feedback.submit',
    { description: longCjk, category: 'ui' },
  )
  assert.equal(fbFlow.detail.preview?.riskTier, 'medium')
  const previewDesc = fbFlow.detail.preview?.after.find(f => f.label === '反馈内容')?.value ?? ''
  assert.ok(previewDesc.endsWith('…'))
  assert.equal(Buffer.byteLength(previewDesc, 'utf8') <= 256 + 4, true)
  assert.equal(previewDesc.includes('\n'), false)
  assert.equal('state' in fbFlow.confirmed && fbFlow.confirmed.state, 'succeeded')
  assert.equal(feedbackInserts, 1)

  // 7b. sessions.model.update L2 + execute-time model entitlement & pricing drift recheck
  const entries: ModelCatalogEntry[] = ['public-model', 'alt-model'].map((modelId, idx) => ({
    entryId: idx + 1,
    modelId,
    engine: 'ccb',
    providerId: 'synthetic-provider',
    upstreamModelId: 'synthetic-upstream',
    contextWindow: 10_000,
    capabilityProfile: {
      supportsVision: false,
      reasoning: { supported: ['high'], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: true },
    },
    capabilitySchemaVersion: 1,
    state: 'active',
    lockVersion: 0,
  }))
  const makePrices = (altInputPerMtok: bigint) =>
    new Map<string, ModelCatalogPricing>(
      entries.map(row => [
        row.modelId,
        {
          modelId: row.modelId,
          displayName: row.modelId,
          inputPerMtok: row.modelId === 'alt-model' ? altInputPerMtok : 600n,
          outputPerMtok: 2400n,
          cacheReadPerMtok: 120n,
          cacheWritePerMtok: 0n,
          multiplier: '1.000',
          visibility: 'public',
          sortOrder: row.entryId,
          defaultEffort: null,
        },
      ]),
    )

  let currentCatalog = new ModelCatalogSnapshot({
    entries,
    aliases: new Map(),
    pricing: makePrices(800n),
    securityEpoch: 1n,
  })
  let authz: UserModelAuthz = {
    uid: 765n,
    role: 'user',
    grantedModelIds: new Set(),
    deniedModelIds: new Set(),
    userPlanTier: 2,
    orgPlanCode: null,
  }
  let sessionModelPatches = 0

  const sessOps = sessionWriteOperations({
    pgSessionsReady: true,
    authorize: async () => {},
    modelReads: {
      catalog: { assertFresh: async () => currentCatalog },
      loadUserModelAuthz: async () => authz,
      getDegradedProviders: async () => new Set(),
    },
    readSession: async () => ({
      id: 'sess-1',
      title: '会话A',
      archived: false,
      projectId: null,
      modelId: 'public-model',
      messageCount: 3,
      version: '7',
    }),
    patchMeta: async () => {
      sessionModelPatches += 1
      return { ok: true, updatedAt: 101, version: '8' }
    },
    effect: async (_a, _e, work) => work(runner),
  })
  const sessSvc = makeTempService(t, sessOps)

  await assert.rejects(
    sessSvc.service.applyDirect(
      USER_ACTOR,
      'sessions.model.update',
      { sessionId: 'sess-1', modelId: 'alt-model' },
      randomUUID(),
    ),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )

  // Pricing drift between prepare and confirm -> CONFLICT (failed), 0 patches
  const prepReprice = await sessSvc.service.prepare(
    USER_ACTOR,
    'sessions.model.update',
    { sessionId: 'sess-1', modelId: 'alt-model' },
    randomUUID(),
  )
  const detReprice = await sessSvc.service.detail(USER_ACTOR.userId, prepReprice.id)
  assert.equal(detReprice.preview?.riskTier, 'medium')
  const devReprice = randomUUID()
  const chalReprice = await sessSvc.service.challenge(
    USER_PRINCIPAL,
    prepReprice.id,
    devReprice,
    detReprice.previewHash,
  )
  currentCatalog = new ModelCatalogSnapshot({
    entries,
    aliases: new Map(),
    pricing: makePrices(1600n),
    securityEpoch: 2n,
  })
  const resRepriceRaw = await sessSvc.service.confirm(USER_PRINCIPAL, prepReprice.id, {
    deviceId: devReprice,
    previewHash: detReprice.previewHash,
    nonce: chalReprice.nonce,
  })
  const resReprice = 'action' in resRepriceRaw ? resRepriceRaw.action : resRepriceRaw
  assert.equal(resReprice.state, 'failed')
  assert.equal(resReprice.result?.code, 'CONFLICT')
  assert.equal(sessionModelPatches, 0)

  // Explicit model denial between prepare and confirm -> FORBIDDEN (failed), 0 patches
  const prepDeny = await sessSvc.service.prepare(
    USER_ACTOR,
    'sessions.model.update',
    { sessionId: 'sess-1', modelId: 'alt-model' },
    randomUUID(),
  )
  const detDeny = await sessSvc.service.detail(USER_ACTOR.userId, prepDeny.id)
  const devDeny = randomUUID()
  const chalDeny = await sessSvc.service.challenge(
    USER_PRINCIPAL,
    prepDeny.id,
    devDeny,
    detDeny.previewHash,
  )
  authz = { ...authz, deniedModelIds: new Set(['alt-model']) }
  const resDenyRaw = await sessSvc.service.confirm(USER_PRINCIPAL, prepDeny.id, {
    deviceId: devDeny,
    previewHash: detDeny.previewHash,
    nonce: chalDeny.nonce,
  })
  const resDeny = 'action' in resDenyRaw ? resDenyRaw.action : resDenyRaw
  assert.equal(resDeny.state, 'failed')
  assert.equal(resDeny.result?.code, 'FORBIDDEN')
  assert.equal(sessionModelPatches, 0)

  // Restore entitlement -> prepare + confirm succeeds once
  authz = { ...authz, deniedModelIds: new Set() }
  const sessFlow = await prepareChallengeConfirm(
    sessSvc.service,
    USER_ACTOR,
    USER_PRINCIPAL,
    'sessions.model.update',
    { sessionId: 'sess-1', modelId: 'alt-model' },
  )
  assert.equal('state' in sessFlow.confirmed && sessFlow.confirmed.state, 'succeeded')
  assert.equal(sessionModelPatches, 1)
})

test('8. §4.1 prohibited effects (alerts.channel.test, container write, payout/withdraw, governance decision) fail closed with 0 effects', async t => {
  let businessEffects = 0
  let externalEffects = 0
  const makeProhibitedOp = (id: string, isGovernanceDecision = false): SystemOperation => ({
    id,
    version: 1,
    title: `禁止操作 ${id}`,
    topic: 'admin-ops',
    effect: 'write',
    executor: 'master',
    riskTier: 'low',
    roles: ['user', 'admin'],
    input: {},
    schema: z.object({}).strict(),
    frozenSchema: z.object({}).strict(),
    authorize: async () => {},
    authorizeExecution: async () => {},
    prepare: async () => ({
      args: {},
      resourceKey: `prohibited:${id}`,
      preview: {
        title: id,
        description: '',
        scope: 'prohibited',
        before: [],
        after: [],
        consequences: [],
        destructive: false,
        price: { kind: 'none', label: '无' },
      },
    }),
    execute: async () => {
      businessEffects += 1
      externalEffects += 1
      return { summary: 'must never run', completion: 'done' }
    },
    ...(isGovernanceDecision ? { policyId: 'policy.governance.approve' } : {}),
  })

  const prohibitedIds = [
    ['alerts.channel.test', false],
    ['container.exec.write', false],
    ['creator.earnings.withdraw', false],
    ['governance.proposals.approve', true],
  ] as const

  const rawOps = prohibitedIds.map(([id, isGov]) => makeProhibitedOp(id, isGov))
  const wrappedOps = wrapLegacyWriteOperations(rawOps, {
    flavor: 'dogfood',
    resolveOperationMeta: op =>
      op.id === 'governance.proposals.approve' ? { isGovernanceDecision: true } : {},
  })
  const { registry, service } = makeTempService(t, wrappedOps)

  for (const [id, isGov] of prohibitedIds) {
    // Public policy engine blocks regardless of riskTier or surface
    for (const riskTier of ['low', 'medium', 'high'] as const) {
      const decision = evaluateSystemPolicy({
        channel: 'normal',
        subject: { userId: '3', role: 'admin', userStatus: 'active' },
        environment: { flavor: 'dogfood', serviceEnabled: true, governanceServiceEnabled: true },
        operation: {
          id,
          effect: 'write',
          registered: true,
          roles: ['admin'],
          riskTier,
          ...(isGov ? { isGovernanceDecision: true } : {}),
        },
        commandKind: 'prepare',
      })
      assert.equal(decision.allowed, false, `${id} (${riskTier}) must be denied`)
      assert.equal(decision.code, 'FORBIDDEN')
    }

    // Service prepare & applyDirect fail closed with FORBIDDEN and 0 effects
    await assert.rejects(
      service.prepare(ADMIN_ACTOR, id, {}, randomUUID()),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
    )
    await assert.rejects(
      service.applyDirect(ADMIN_ACTOR, id, {}, randomUUID()),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
    )

    // Direct execute bypass attempt on wrapped op also fails closed with FORBIDDEN and 0 effects
    await assert.rejects(
      registry.execute(ADMIN_ACTOR, {
        id: randomUUID(),
        userId: ADMIN_ACTOR.userId,
        sessionId: ADMIN_ACTOR.sessionId,
        agentId: ADMIN_ACTOR.agentId,
        operationId: id,
        operationVersion: 1,
        executorId: randomUUID(),
        executionNonce: 'forged',
        requestHash: 'b'.repeat(64),
        inputHash: 'c'.repeat(64),
        args: {},
        quoteHash: null,
        expectedVersion: null,
        preview: {
          title: id,
          description: '',
          scope: 'prohibited',
          before: [],
          after: [],
          consequences: [],
          destructive: false,
          price: { kind: 'none', label: '无' },
        },
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
    )
  }

  assert.equal(businessEffects, 0)
  assert.equal(externalEffects, 0)
})
