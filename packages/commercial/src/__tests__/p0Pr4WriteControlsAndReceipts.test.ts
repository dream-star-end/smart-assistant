import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import type { SystemActionPreview, SystemActionResult } from '@openclaude/protocol'
import { SystemActionStore } from '@openclaude/storage'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import { issueRefresh, signAccess } from '../auth/jwt.js'
import { KNOWN_ENV_KEYS, configRegistry } from '../configRegistry/index.js'
import type { QueryRunner } from '../db/queries.js'
import { makeSystemActionsBrowserHandler } from '../system-assistant/browserHttp.js'
import {
  allowedKindsForSource,
  SystemHelpGrantSigner,
  type SystemHelpAdmissionSnapshot,
  type SystemHelpIdentityScope,
} from '../system-assistant/helpGrant.js'
import {
  INTERNAL_SYSTEM_ACTIONS_PATH,
  makeInternalSystemActionsHandler,
} from '../system-assistant/internalHttp.js'
import {
  SystemOperationRegistry,
  SystemOperationRejected,
  type SystemActor,
  type SystemOperation,
} from '../system-assistant/operations.js'
import {
  computeFrozenInputHash,
  computePreviewHash,
  computeRequestBindingHash,
} from '../system-assistant/pgProposalStore.js'
import {
  MAX_PG_RECEIPT_RESULT_BYTES,
  buildDeterministicActionResult,
  encodeBoundedPgReceiptResult,
} from '../system-assistant/pgReceipts.js'
import {
  PROPOSAL_KEYRING_JSON_ENV,
  ProposalKeyringError,
} from '../system-assistant/proposalKeyring.js'
import { openSystemActionsRuntime } from '../system-assistant/runtime.js'
import { SystemActionsService, extractReceiptChanges } from '../system-assistant/service.js'
import {
  DEFAULT_SYSTEM_ACTION_WRITE_CONTROLS,
  assertWriteAllowedByControls,
  isWriteBlockedByControls,
  resolveSystemActionWriteControls,
  shouldUsePgProposalAuthority,
} from '../system-assistant/writeControls.js'

const TEST_ACTOR: SystemActor = {
  userId: '765',
  role: 'user',
  sessionId: 'synthetic-pr4-session',
  agentId: 'main',
}

const TEST_PRINCIPAL: BrowserConfirmationPrincipal = {
  id: '765',
  role: 'user',
  accessJti: 'synthetic-pr4-jti',
  accessExpiresAt: 9_999_999_999,
  refreshFamilyId: randomUUID(),
  refreshSessionId: '41',
}

function makePreview(overrides: Partial<SystemActionPreview> = {}): SystemActionPreview {
  return {
    title: '更改偏好设置',
    description: '隔离测试预览',
    scope: '本人账号偏好',
    before: [
      { label: '邮件通知', value: '开启' },
      { label: '旧独有项', value: 'old-only' },
    ],
    after: [
      { label: '邮件通知', value: '关闭' },
      { label: '新增项', value: 'new-only' },
    ],
    consequences: ['仅在测试夹具生效'],
    destructive: false,
    price: { kind: 'none', label: '无费用' },
    ...overrides,
  }
}

function makeAdmissionSnapshot(
  overrides: Partial<SystemHelpAdmissionSnapshot> = {},
): SystemHelpAdmissionSnapshot {
  return {
    source: 'interactive_main',
    execMode: 'interactive',
    allowedKinds: allowedKindsForSource('interactive_main', 'interactive'),
    actorRoleCap: 'user',
    orgScopeCap: null,
    userAuthzEpoch: '1',
    orgMembershipEpoch: null,
    orgGlobalEpoch: null,
    sessionAgentEpoch: '1',
    containerGeneration: 'cg-pr4-unit-1',
    ...overrides,
  }
}

function makeServiceFixture(
  t: import('node:test').TestContext,
  opts: {
    writeControls?: ReturnType<typeof resolveSystemActionWriteControls>
    execute?: () => Promise<SystemActionResult>
    lookupReceipt?: () => Promise<SystemActionResult | null>
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-pr4-unit-svc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledger = new SystemActionStore({ dbPath: join(dir, 'ledger.sqlite'), key: randomBytes(32) })
  t.after(() => ledger.close())

  let effects = 0
  let prepareCalls = 0
  const schema = z.object({ notify_email: z.boolean().optional(), note: z.string().optional() }).strict()

  const prefOp: SystemOperation = {
    id: 'preferences.update',
    version: 1,
    title: '更改偏好设置',
    topic: 'preferences',
    effect: 'write',
    executor: 'master',
    riskTier: 'low',
    roles: ['user', 'admin'],
    input: { notify_email: 'boolean' },
    schema,
    frozenSchema: schema.extend({ derivedUuid: z.string().uuid() }).strict(),
    authorize: async () => {},
    authorizeExecution: async () => {},
    prepare: async (_actor, raw) => {
      prepareCalls += 1
      return {
        args: { ...(raw as Record<string, unknown>), derivedUuid: randomUUID() },
        resourceKey: `preferences:${TEST_ACTOR.userId}`,
        expectedVersion: '1',
        preview: makePreview(),
      }
    },
    execute: async () => {
      effects += 1
      if (opts.execute) return opts.execute()
      return { summary: '已关闭「邮件通知」。', completion: 'done' }
    },
  }

  const mcpOp: SystemOperation = {
    id: 'mcp.remote.create',
    version: 1,
    title: '新增远程 MCP 服务',
    topic: 'plugins',
    effect: 'write',
    executor: 'master',
    riskTier: 'medium',
    roles: ['user', 'admin'],
    input: { note: 'string' },
    schema,
    frozenSchema: schema,
    authorize: async () => {},
    authorizeExecution: async () => {},
    prepare: async (_actor, raw) => ({
      args: raw,
      resourceKey: `remote-mcp-list:${TEST_ACTOR.userId}`,
      expectedVersion: '1',
      preview: makePreview({ title: '新增远程 MCP 服务' }),
    }),
    execute: async () => {
      effects += 1
      return { summary: '已添加远程 MCP', completion: 'done' }
    },
  }

  const readOp: SystemOperation = {
    id: 'preferences.read',
    version: 1,
    title: '查看偏好设置',
    topic: 'preferences',
    effect: 'read',
    executor: 'master',
    roles: ['user', 'admin'],
    input: {},
    schema: z.object({}).strict(),
    authorize: async () => {},
    read: async () => ({ prefs: { notify_email: true } }),
  }

  const registry = new SystemOperationRegistry([prefOp, mcpOp, readOp])
  const service = new SystemActionsService(
    ledger,
    registry,
    randomUUID(),
    opts.lookupReceipt ? async () => opts.lookupReceipt!() : undefined,
    { writeControls: opts.writeControls },
  )
  return {
    ledger,
    registry,
    service,
    effects: () => effects,
    prepareCalls: () => prepareCalls,
  }
}

test('writeControls resolves all 5 env knobs, registers them in ConfigRegistry, and isolates write kill switches from read/rescue paths', async t => {
  for (const [knobId, envKey] of [
    ['system_actions_pg_proposals', 'OC_SYSTEM_ACTIONS_PG_PROPOSALS'],
    ['system_actions_pg_dark_ops', 'OC_SYSTEM_ACTIONS_PG_DARK_OPS'],
    ['system_actions_write_kill_switch', 'OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH'],
    ['system_actions_disabled_domains', 'OC_SYSTEM_ACTIONS_DISABLED_DOMAINS'],
    ['system_actions_disabled_ops', 'OC_SYSTEM_ACTIONS_DISABLED_OPS'],
  ] as const) {
    assert.equal(KNOWN_ENV_KEYS.has(envKey), true, `missing env key in KNOWN_ENV_KEYS: ${envKey}`)
    const spec = configRegistry.getSpec(knobId)
    assert.ok(spec, `missing ConfigRegistry spec: ${knobId}`)
    assert.equal(spec.envKey, envKey)
  }

  assert.equal(DEFAULT_SYSTEM_ACTION_WRITE_CONTROLS.pgProposalsEnabled, false)
  assert.equal(DEFAULT_SYSTEM_ACTION_WRITE_CONTROLS.globalWriteKillSwitch, false)
  assert.equal(DEFAULT_SYSTEM_ACTION_WRITE_CONTROLS.pgDarkPathOps.size, 0)

  const darkControls = resolveSystemActionWriteControls({
    OC_SYSTEM_ACTIONS_PG_DARK_OPS: ' preferences.update , notifications.read-all ',
    OC_SYSTEM_ACTIONS_DISABLED_DOMAINS: 'preferences,mcp',
    OC_SYSTEM_ACTIONS_DISABLED_OPS: 'plugins.toggle',
  })
  assert.equal(shouldUsePgProposalAuthority(darkControls, 'preferences.update'), true)
  assert.equal(shouldUsePgProposalAuthority(darkControls, 'mcp.remote.create'), false)

  assert.equal(isWriteBlockedByControls(darkControls, 'preferences.update', 'preferences').blocked, true)
  assert.equal(isWriteBlockedByControls(darkControls, 'mcp.remote.create', 'plugins').blocked, true)
  assert.equal(isWriteBlockedByControls(darkControls, 'plugins.toggle', 'plugins').blocked, true)
  assert.equal(isWriteBlockedByControls(darkControls, 'sessions.delete', 'sessions').blocked, false)

  assert.throws(
    () => assertWriteAllowedByControls(darkControls, 'preferences.update', 'preferences'),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'UNAVAILABLE',
  )

  // Global kill switch blocks all writes
  const globalKill = resolveSystemActionWriteControls({
    OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH: '1',
  })
  assert.equal(isWriteBlockedByControls(globalKill, 'sessions.delete', 'sessions').blocked, true)

  // Service-level enforcement: create proposals first without kill switch, then re-open with kill switch.
  const dir = mkdtempSync(join(tmpdir(), 'oc-pr4-kill-switch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledger = new SystemActionStore({ dbPath: join(dir, 'ledger.sqlite'), key: randomBytes(32) })
  t.after(() => ledger.close())

  let effects = 0
  let receiptPublished = false
  const schema = z.object({ notify_email: z.boolean() }).strict()
  const registry = new SystemOperationRegistry([
    {
      id: 'preferences.update',
      version: 1,
      title: '更改偏好设置',
      topic: 'preferences',
      effect: 'write',
      executor: 'master',
      riskTier: 'low',
      roles: ['user'],
      input: { notify_email: 'boolean' },
      schema,
      frozenSchema: schema,
      authorize: async () => {},
      authorizeExecution: async () => {},
      prepare: async (_actor, raw) => ({
        args: raw,
        resourceKey: `preferences:${TEST_ACTOR.userId}`,
        expectedVersion: '1',
        preview: makePreview(),
      }),
      execute: async () => {
        effects += 1
        throw new Error('synthetic reply lost')
      },
    },
    {
      id: 'preferences.read',
      version: 1,
      title: '查看偏好设置',
      topic: 'preferences',
      effect: 'read',
      executor: 'master',
      roles: ['user'],
      input: {},
      schema: z.object({}).strict(),
      authorize: async () => {},
      read: async () => ({ notify_email: true }),
    },
  ])

  const openSvc = new SystemActionsService(ledger, registry, randomUUID())
  const preparedKey = `prep-${randomUUID()}`
  const preparedAction = await openSvc.prepare(
    TEST_ACTOR,
    'preferences.update',
    { notify_email: false },
    preparedKey,
  )
  const preparedDetail = await openSvc.detail(TEST_ACTOR.userId, preparedAction.id)
  const deviceId = randomUUID()
  const { nonce } = await openSvc.challenge(
    TEST_PRINCIPAL,
    preparedAction.id,
    deviceId,
    preparedDetail.previewHash,
  )

  const unknownKey = `unk-${randomUUID()}`
  const unknownAction = await openSvc.applyDirect(
    TEST_ACTOR,
    'preferences.update',
    { notify_email: false },
    unknownKey,
  )
  assert.equal(unknownAction.state, 'unknown')
  assert.equal(effects, 1)

  for (const controls of [
    resolveSystemActionWriteControls({ OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH: '1' }),
    resolveSystemActionWriteControls({ OC_SYSTEM_ACTIONS_DISABLED_DOMAINS: 'preferences' }),
    resolveSystemActionWriteControls({ OC_SYSTEM_ACTIONS_DISABLED_OPS: 'preferences.update' }),
  ]) {
    const blockedSvc = new SystemActionsService(
      ledger,
      registry,
      randomUUID(),
      async () => (receiptPublished ? { summary: '已核销回执', completion: 'done' } : null),
      { writeControls: controls },
    )

    // Write endpoints must fail-closed with UNAVAILABLE
    await assert.rejects(
      blockedSvc.prepare(TEST_ACTOR, 'preferences.update', { notify_email: true }, randomUUID()),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'UNAVAILABLE',
    )
    await assert.rejects(
      blockedSvc.applyDirect(TEST_ACTOR, 'preferences.update', { notify_email: true }, randomUUID()),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'UNAVAILABLE',
    )
    await assert.rejects(
      blockedSvc.challenge(TEST_PRINCIPAL, preparedAction.id, deviceId, preparedDetail.previewHash),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'UNAVAILABLE',
    )
    await assert.rejects(
      blockedSvc.confirm(TEST_PRINCIPAL, preparedAction.id, {
        deviceId,
        previewHash: preparedDetail.previewHash,
        nonce,
      }),
      (e: unknown) => e instanceof SystemOperationRejected && e.code === 'UNAVAILABLE',
    )

    // Read / lookup-by-key / result / reconcile / catalog must NEVER be blocked
    const cat = await blockedSvc.registry.catalog(TEST_ACTOR)
    assert.ok(cat.items.length >= 1)
    assert.deepEqual(await blockedSvc.registry.read(TEST_ACTOR, 'preferences.read', {}), {
      notify_email: true,
    })
    const resView = await blockedSvc.result(TEST_ACTOR.userId, preparedAction.id)
    assert.equal(resView.id, preparedAction.id)
    const keyLookup = await blockedSvc.lookupByKey(TEST_ACTOR, preparedKey)
    assert.equal(keyLookup.found, true)
    assert.equal(keyLookup.proposalId, preparedAction.id)

    receiptPublished = true
    const reconciled = await blockedSvc.reconcile(TEST_ACTOR.userId, unknownAction.id)
    assert.equal(reconciled.state, 'succeeded')
    receiptPublished = false
  }

  // Seed a fresh unknown proposal now that the earlier fence cleared, then verify browser HTTP deny/reconcile under write kill switch
  const unknownActionBrowser = await openSvc.applyDirect(
    TEST_ACTOR,
    'preferences.update',
    { notify_email: false },
    `unk-browser-${randomUUID()}`,
  )
  assert.equal(unknownActionBrowser.state, 'unknown')
  assert.equal(effects, 2)

  // Also confirm deny works while write-blocked (via browser HTTP + service)
  const blockedSvc = new SystemActionsService(ledger, registry, randomUUID(), undefined, {
    writeControls: resolveSystemActionWriteControls({ OC_SYSTEM_ACTIONS_DISABLED_DOMAINS: 'preferences' }),
  })
  const jwtSecret = 'synthetic-pr4-browser-jwt-secret'
  const origin = 'https://synthetic-pr4-browser.example'
  const refresh = issueRefresh()
  const access = await signAccess({ sub: TEST_ACTOR.userId, role: 'user' }, jwtSecret)
  const family = randomUUID()
  const runner: QueryRunner = {
    async query(sql: string) {
      if (sql.includes('refresh_tokens')) {
        return {
          rows: [{ id: TEST_ACTOR.userId, role: 'user', refresh_session_id: '19', refresh_family_id: family }],
        } as never
      }
      return { rows: [{ role: 'user' }] } as never
    },
  }
  const handler = makeSystemActionsBrowserHandler({
    service: blockedSvc,
    runner,
    jwtSecret,
    firstPartyOrigin: origin,
  })
  const srv: Server = createServer((req, res) => {
    void handler(req, res).catch(err => {
      res.statusCode = err && typeof err === 'object' && 'status' in err ? Number(err.status) : 500
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: { code: err && typeof err === 'object' && 'code' in err ? err.code : 'INTERNAL' } }))
    })
  })
  await new Promise<void>(resolveReady => srv.listen(0, '127.0.0.1', resolveReady))
  t.after(() => new Promise<void>((resolveClose, reject) => srv.close(e => (e ? reject(e) : resolveClose()))))
  const addr = srv.address()
  assert.ok(addr && typeof addr !== 'string')
  const port = addr.port

  async function callBrowser(method: 'GET' | 'POST', path: string, body?: unknown) {
    return new Promise<{ status: number; body: Record<string, unknown> }>((resolveRes, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method,
          headers: {
            authorization: `Bearer ${access.token}`,
            cookie: `oc_rt=${refresh.token}`,
            origin,
            'sec-fetch-site': 'same-origin',
            'content-type': 'application/json',
          },
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', chunk => chunks.push(Buffer.from(chunk)))
          res.on('end', () => {
            resolveRes({
              status: res.statusCode ?? 500,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
            })
          })
        },
      )
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }

  const challengeBlocked = await callBrowser('POST', `/api/auth/system-actions/${preparedAction.id}/challenge`, {
    deviceId,
    previewHash: preparedDetail.previewHash,
  })
  assert.equal(challengeBlocked.status, 503)

  const confirmBlocked = await callBrowser('POST', `/api/auth/system-actions/${preparedAction.id}/confirm`, {
    deviceId,
    previewHash: preparedDetail.previewHash,
    nonce,
  })
  assert.equal(confirmBlocked.status, 503)

  const resultAllowed = await callBrowser('GET', `/api/me/system-actions/${preparedAction.id}/result`)
  assert.equal(resultAllowed.status, 200)

  const reconcileAllowed = await callBrowser('POST', `/api/auth/system-actions/${unknownActionBrowser.id}/reconcile`, {})
  assert.equal(reconcileAllowed.status, 200)
  assert.equal(reconcileAllowed.body.state, 'unknown')

  const denyAllowed = await callBrowser('POST', `/api/auth/system-actions/${preparedAction.id}/deny`, {})
  assert.equal(denyAllowed.status, 200)
  assert.equal(denyAllowed.body.state, 'denied')

  // Also verify internalHttp blocks prepare/apply while keeping catalog/read/result/lookup-by-key open
  const grantKey = randomBytes(32)
  const grants = new SystemHelpGrantSigner(grantKey)
  grantKey.fill(0)
  t.after(() => grants.close())

  const scope: SystemHelpIdentityScope = {
    uid: TEST_ACTOR.userId,
    containerId: '123',
    sessionId: TEST_ACTOR.sessionId,
    agentId: TEST_ACTOR.agentId,
    dispatchId: randomUUID(),
    attemptNo: 1,
    ownerId: randomUUID(),
    dispatchLeaseEpoch: '1',
    admission: makeAdmissionSnapshot(),
  }
  const internalRunner: QueryRunner = {
    async query(sql: string) {
      if (sql.includes('FROM authz_revocation_epochs')) {
        return { rows: [{ epoch: '1', tombstoned_at: null }] } as never
      }
      if (sql.includes('FROM revoked_action_scopes')) {
        return { rows: [] } as never
      }
      return {
        rows: [
          {
            user_id: TEST_ACTOR.userId,
            role: 'user',
            session_id: scope.sessionId,
            agent_id: scope.agentId,
            dispatch_id: scope.dispatchId,
            attempt_no: 1,
            owner_id: scope.ownerId,
            dispatch_lease_epoch: '1',
            security_epoch: '1',
          },
        ],
      } as never
    },
  }
  const internalHandler = makeInternalSystemActionsHandler({
    identityRepo: { findActiveByHostAndBoundIp: async () => null },
    runner: internalRunner,
    service: blockedSvc,
    grants,
    track: op => op(new AbortController().signal),
    verify: async () => ({
      userId: Number(TEST_ACTOR.userId),
      containerId: 123,
      boundIp: '127.0.0.1',
      hostUuid: 'synthetic-host',
    }),
  })
  const internalSrv: Server = createServer((req, res) => {
    void internalHandler(req, res, { hostUuid: 'synthetic-host', boundIp: '127.0.0.1' })
  })
  await new Promise<void>(resolveReady => internalSrv.listen(0, '127.0.0.1', resolveReady))
  t.after(
    () =>
      new Promise<void>((resolveClose, reject) =>
        internalSrv.close(e => (e ? reject(e) : resolveClose())),
      ),
  )
  const internalAddr = internalSrv.address()
  assert.ok(internalAddr && typeof internalAddr !== 'string')

  const callInternal = (body: unknown) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolveRes, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: internalAddr.port,
          path: INTERNAL_SYSTEM_ACTIONS_PATH,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', c => chunks.push(Buffer.from(c)))
          res.on('end', () => {
            resolveRes({
              status: res.statusCode ?? 500,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
            })
          })
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })

  const bootstrap = grants.issueBootstrap(scope).token
  const refreshed = await callInternal({ kind: 'refresh', bootstrap })
  assert.equal(refreshed.status, 200)
  const grant = String(refreshed.body.token)

  assert.equal(
    (await callInternal({ kind: 'prepare', grant, operationId: 'preferences.update', args: { notify_email: true }, idempotencyKey: randomUUID() })).status,
    503,
  )
  assert.equal(
    (await callInternal({ kind: 'apply', grant, operationId: 'preferences.update', args: { notify_email: true }, idempotencyKey: randomUUID() })).status,
    503,
  )
  assert.equal((await callInternal({ kind: 'catalog', grant })).status, 200)
  assert.equal((await callInternal({ kind: 'read', grant, operationId: 'preferences.read', args: {} })).status, 200)
  assert.equal((await callInternal({ kind: 'result', grant, proposalId: preparedAction.id })).status, 200)
  assert.equal((await callInternal({ kind: 'lookup-by-key', grant, idempotencyKey: preparedKey })).status, 200)
  assert.equal(effects, 2)
})

test('§3.2 request_binding_hash and frozen_input_hash strictly separate commandKind/tenant/args and replay never recomputes derived IDs', async t => {
  const baseReq = {
    sourceScope: 'interactive_main',
    sessionId: 'sess-1',
    agentId: 'main',
    commandKind: 'prepare' as const,
    operationId: 'preferences.update',
    operationVersion: 1,
    tenantOrgId: null as string | null,
    canonicalRawArgs: { a: 1, nested: { z: true, a: 'ok' } },
  }

  const hPrepare = computeRequestBindingHash(baseReq)
  assert.match(hPrepare, /^[a-f0-9]{64}$/)

  // Reordered keys produce identical request binding hash
  assert.equal(
    computeRequestBindingHash({
      ...baseReq,
      canonicalRawArgs: { nested: { a: 'ok', z: true }, a: 1 },
    }),
    hPrepare,
  )

  // Different commandKind ('prepare' vs 'apply'), tenantOrgId, sourceScope, or args produce different hashes
  const hApply = computeRequestBindingHash({ ...baseReq, commandKind: 'apply' })
  const hTenant10 = computeRequestBindingHash({ ...baseReq, tenantOrgId: '10' })
  const hTenant20 = computeRequestBindingHash({ ...baseReq, tenantOrgId: '20' })
  const hSubagent = computeRequestBindingHash({ ...baseReq, sourceScope: 'subagent' })
  const hDiffArgs = computeRequestBindingHash({ ...baseReq, canonicalRawArgs: { a: 2, nested: { a: 'ok', z: true } } })

  const allHashes = new Set([hPrepare, hApply, hTenant10, hTenant20, hSubagent, hDiffArgs])
  assert.equal(allHashes.size, 6)

  const preview = makePreview()
  const admission = makeAdmissionSnapshot()
  const frozenBase = {
    operationId: 'mcp.remote.create',
    operationVersion: 1,
    resourceKey: 'remote-mcp-list:765',
    operationTitle: '新增远程 MCP 服务',
    executor: 'master' as const,
    args: { serverId: '11111111-1111-4111-8111-111111111111', name: 'Demo', enabled: true },
    preview,
    expectedVersion: '1',
    quoteHash: null,
    sessionId: 'sess-1',
    agentId: 'main',
    admissionSnapshot: admission,
  }

  const f1 = computeFrozenInputHash(frozenBase)
  assert.match(f1, /^[a-f0-9]{64}$/)
  // Key order stability in nested objects
  const f1Reordered = computeFrozenInputHash({
    ...frozenBase,
    args: { enabled: true, name: 'Demo', serverId: '11111111-1111-4111-8111-111111111111' },
    admissionSnapshot: {
      containerGeneration: admission.containerGeneration,
      sessionAgentEpoch: admission.sessionAgentEpoch,
      orgGlobalEpoch: admission.orgGlobalEpoch,
      orgMembershipEpoch: admission.orgMembershipEpoch,
      userAuthzEpoch: admission.userAuthzEpoch,
      orgScopeCap: admission.orgScopeCap,
      actorRoleCap: admission.actorRoleCap,
      allowedKinds: admission.allowedKinds,
      execMode: admission.execMode,
      source: admission.source,
    },
  })
  assert.equal(f1Reordered, f1)

  // Derived ID changes frozenInputHash
  const f2 = computeFrozenInputHash({
    ...frozenBase,
    args: { ...frozenBase.args, serverId: '22222222-2222-4222-8222-222222222222' },
  })
  assert.notEqual(f2, f1)

  const pHash1 = computePreviewHash(preview, f1)
  const pHash2 = computePreviewHash(preview, f2)
  assert.match(pHash1, /^[a-f0-9]{64}$/)
  assert.notEqual(pHash1, pHash2)

  // Replay with same idempotencyKey does NOT recompute derived ID or invoke prepare() again
  const svc = makeServiceFixture(t)
  const idemKey = `replay-${randomUUID()}`
  const first = await svc.service.prepare(TEST_ACTOR, 'preferences.update', { notify_email: true }, idemKey)
  assert.equal(svc.prepareCalls(), 1)
  const second = await svc.service.prepare(TEST_ACTOR, 'preferences.update', { notify_email: true }, idemKey)
  assert.equal(second.id, first.id)
  assert.equal(svc.prepareCalls(), 1)
})

test('W4 §6.4 <= 8 KiB UTF-8 deterministic receipt matches reconcile byte-for-byte, drops optional changes on overflow, and rejects oversized required fields', () => {
  const preview = makePreview()
  const rawResult: SystemActionResult = {
    summary: '已完成偏好设置更改',
    completion: 'done',
    effectReference: 'pref:765:v2',
    code: 'PREF_SAVED',
  }

  // Deterministic result from pgReceipts must match service extractReceiptChanges byte-for-byte
  const built = buildDeterministicActionResult(rawResult, preview)
  const serviceChanges = extractReceiptChanges(preview)
  const serviceEquivalent = serviceChanges?.length ? { ...rawResult, changes: serviceChanges } : rawResult
  assert.equal(
    encodeBoundedPgReceiptResult(built).json,
    encodeBoundedPgReceiptResult(serviceEquivalent).json,
  )
  assert.ok(built.changes?.some(c => c.label === '旧独有项' && c.before === 'old-only' && c.after === ''))

  // Overflow due to optional changes drops entire changes block without truncating IDs or UTF-8
  const fullId = 'mcp_remote_01J9Z8Y7X6W5V4U3T2S1R0Q9P8N7M6'
  const utf8Summary = `已完成远程服务配置 🚀 ${'多字节中文摘要'.repeat(100)}`
  const bigChanges = Array.from({ length: 16 }, (_, idx) => ({
    label: `配置项-${idx}`,
    before: '旧配置内容'.repeat(90),
    after: '新配置内容'.repeat(90),
  }))
  const oversizedResult = buildDeterministicActionResult({
    summary: utf8Summary,
    completion: 'done',
    effectReference: fullId,
    code: 'MCP_CREATED',
    changes: bigChanges,
  })
  const bounded = encodeBoundedPgReceiptResult(oversizedResult)
  assert.equal(bounded.droppedChanges, true)
  assert.equal(bounded.bytes <= MAX_PG_RECEIPT_RESULT_BYTES, true)
  assert.equal(bounded.result.changes, undefined)
  assert.equal(bounded.result.effectReference, fullId)
  assert.equal(bounded.result.summary, utf8Summary)

  // Still > 8192B after dropping changes -> fails closed pre-commit with INVALID_INPUT
  const requiredTooBig: SystemActionResult = {
    summary: '测'.repeat(3000), // 3000 chars (< 4000 char cap) * 3 bytes = 9000 UTF-8 bytes > 8192
    completion: 'done',
  }
  assert.throws(
    () => encodeBoundedPgReceiptResult(requiredTooBig),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'INVALID_INPUT',
  )

  // Exact 8192-byte boundary passes while 8193 bytes fails closed with INVALID_INPUT
  const baseEmptyJsonBytes = Buffer.byteLength(JSON.stringify({ summary: '', completion: 'done' }), 'utf8')
  const remainingBytes = MAX_PG_RECEIPT_RESULT_BYTES - baseEmptyJsonBytes
  const threeByteCount = Math.floor(remainingBytes / 3) - 10
  const oneByteCount = remainingBytes - threeByteCount * 3
  const exactBudgetSummary = `${'测'.repeat(threeByteCount)}${'a'.repeat(oneByteCount)}`
  const atLimit = encodeBoundedPgReceiptResult({ summary: exactBudgetSummary, completion: 'done' })
  assert.equal(atLimit.bytes, MAX_PG_RECEIPT_RESULT_BYTES)
  assert.throws(
    () => encodeBoundedPgReceiptResult({ summary: `${exactBudgetSummary}b`, completion: 'done' }),
    (err: unknown) => err instanceof SystemOperationRejected && err.code === 'INVALID_INPUT',
  )
})

test('§3.1.1 external ProposalKeyring fails closed on runtime startup when PG authority is enabled without keyring env', () => {
  const runner: QueryRunner = {
    async query() {
      throw new Error('unit test must not touch PG')
    },
  }
  const makeDir = () => mkdtempSync(join(tmpdir(), 'oc-pr4-keyring-failclosed-'))

  for (const env of [
    { OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1' },
    { OC_SYSTEM_ACTIONS_PG_DARK_OPS: 'preferences.update' },
  ] as const) {
    const dir = makeDir()
    try {
      assert.throws(
        () =>
          openSystemActionsRuntime({
            makeBrowserHandler: makeSystemActionsBrowserHandler,
            stateParent: dir,
            registry: new SystemOperationRegistry([]),
            jwtSecret: 'synthetic-pr4-jwt-secret',
            firstPartyOrigin: 'https://synthetic-pr4.example',
            runner,
            env,
          }),
        (err: unknown) => err instanceof ProposalKeyringError && err.code === 'KEYRING_MISSING',
      )
      assert.equal(existsSync(join(dir, 'system-actions')), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const badDir = makeDir()
  try {
    assert.throws(
      () =>
        openSystemActionsRuntime({
          makeBrowserHandler: makeSystemActionsBrowserHandler,
          stateParent: badDir,
          registry: new SystemOperationRegistry([]),
          jwtSecret: 'synthetic-pr4-jwt-secret',
          firstPartyOrigin: 'https://synthetic-pr4.example',
          runner,
          env: {
            OC_SYSTEM_ACTIONS_PG_DARK_OPS: 'preferences.update',
            [PROPOSAL_KEYRING_JSON_ENV]: '{"version":1,"activeKeyId":"k1","keys":{"k1":"not-hex"}}',
          },
        }),
      (err: unknown) => err instanceof ProposalKeyringError && err.code === 'KEYRING_INVALID',
    )
  } finally {
    rmSync(badDir, { recursive: true, force: true })
  }
})

test('§3.1.2 legacy SQLite draining guard blocks challenge/confirm with LEGACY_TICKET_UNBOUND while keeping result/deny/reconcile available', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-pr4-legacy-drain-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledger = new SystemActionStore({ dbPath: join(dir, 'ledger.sqlite'), key: randomBytes(32) })
  t.after(() => ledger.close())

  let effects = 0
  let receiptPublished = false
  const schema = z.object({ notify_email: z.boolean() }).strict()
  const registry = new SystemOperationRegistry([
    {
      id: 'preferences.update',
      version: 1,
      title: '更改偏好设置',
      topic: 'preferences',
      effect: 'write',
      executor: 'master',
      riskTier: 'medium',
      roles: ['user'],
      input: { notify_email: 'boolean' },
      schema,
      frozenSchema: schema,
      authorize: async () => {},
      authorizeExecution: async () => {},
      prepare: async (_actor, raw) => ({
        args: raw,
        resourceKey: `preferences:${TEST_ACTOR.userId}`,
        expectedVersion: '1',
        preview: makePreview(),
      }),
      execute: async () => {
        effects += 1
        throw new Error('synthetic uncertain outcome')
      },
    },
  ])

  // 1. Pre-cutover SQLite proposals (prepared & unknown) without PG admission snapshot
  const preCutoverSvc = new SystemActionsService(ledger, registry, randomUUID())
  const oldPrepared = await preCutoverSvc.prepare(
    TEST_ACTOR,
    'preferences.update',
    { notify_email: false },
    `old-prep-${randomUUID()}`,
  )
  const oldDetail = await preCutoverSvc.detail(TEST_ACTOR.userId, oldPrepared.id)
  const deviceId = randomUUID()
  const oldChallenge = await preCutoverSvc.challenge(
    TEST_PRINCIPAL,
    oldPrepared.id,
    deviceId,
    oldDetail.previewHash,
  )

  const oldUnknown = await preCutoverSvc.prepare(
    TEST_ACTOR,
    'preferences.update',
    { notify_email: true },
    `old-unk-${randomUUID()}`,
  )
  const oldUnknownDetail = await preCutoverSvc.detail(TEST_ACTOR.userId, oldUnknown.id)
  const oldUnknownChallenge = await preCutoverSvc.challenge(
    TEST_PRINCIPAL,
    oldUnknown.id,
    deviceId,
    oldUnknownDetail.previewHash,
  )
  const unknownOutcome = await preCutoverSvc.confirm(TEST_PRINCIPAL, oldUnknown.id, {
    deviceId,
    previewHash: oldUnknownDetail.previewHash,
    nonce: oldUnknownChallenge.nonce,
  })
  assert.equal('state' in unknownOutcome && unknownOutcome.state, 'unknown')
  assert.equal(effects, 1)

  // 2. Post-cutover service with PG authority enabled (all ops)
  const pgEnabledSvc = new SystemActionsService(
    ledger,
    registry,
    randomUUID(),
    async () => (receiptPublished ? { summary: '旧单核销成功', completion: 'done' } : null),
    {
      writeControls: resolveSystemActionWriteControls({ OC_SYSTEM_ACTIONS_PG_PROPOSALS: '1' }),
    },
  )

  await assert.rejects(
    pgEnabledSvc.challenge(TEST_PRINCIPAL, oldPrepared.id, deviceId, oldDetail.previewHash),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'LEGACY_TICKET_UNBOUND',
  )
  await assert.rejects(
    pgEnabledSvc.confirm(TEST_PRINCIPAL, oldPrepared.id, {
      deviceId,
      previewHash: oldDetail.previewHash,
      nonce: oldChallenge.nonce,
    }),
    (e: unknown) => e instanceof SystemOperationRejected && e.code === 'LEGACY_TICKET_UNBOUND',
  )
  assert.equal(effects, 1)

  // result, deny, and reconcile remain available for draining legacy SQLite rows
  const resOld = await pgEnabledSvc.result(TEST_ACTOR.userId, oldPrepared.id)
  assert.equal(resOld.state, 'prepared')
  const deniedOld = await pgEnabledSvc.deny(TEST_PRINCIPAL, oldPrepared.id)
  assert.equal(deniedOld.state, 'denied')

  receiptPublished = true
  const reconciledOld = await pgEnabledSvc.reconcile(TEST_ACTOR.userId, oldUnknown.id)
  assert.equal(reconciledOld.state, 'succeeded')
})

test('browserHttp & internalHttp map new PR-4 SystemOperationRejected error codes to canonical HTTP status codes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-pr4-http-codes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ledger = new SystemActionStore({ dbPath: join(dir, 'ledger.sqlite'), key: randomBytes(32) })
  t.after(() => ledger.close())

  let nextCode: import('../system-assistant/operations.js').SystemOperationRejectedCode = 'LEGACY_TICKET_UNBOUND'
  const schema = z.object({}).strict()
  const registry = new SystemOperationRegistry([
    {
      id: 'preferences.update',
      version: 1,
      title: '测试错误码映射',
      topic: 'preferences',
      effect: 'write',
      executor: 'master',
      riskTier: 'medium',
      roles: ['user'],
      input: {},
      schema,
      frozenSchema: schema,
      authorize: async () => {
        throw new SystemOperationRejected(nextCode)
      },
      authorizeExecution: async () => {},
      prepare: async () => ({
        args: {},
        resourceKey: `preferences:${TEST_ACTOR.userId}`,
        expectedVersion: '1',
        preview: makePreview(),
      }),
      execute: async () => ({ summary: 'ok', completion: 'done' }),
    },
  ])

  const svc = new SystemActionsService(ledger, registry, randomUUID())
  const proposalId = randomUUID()
  const fakeService = new Proxy(svc, {
    get(target, prop, receiver) {
      if (prop === 'detail') {
        return async () => ({
          id: proposalId,
          operationId: 'preferences.update',
          title: '测试错误码映射',
          state: 'prepared' as const,
          executor: 'master' as const,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          updatedAt: Date.now(),
          result: null,
          previewHash: 'a'.repeat(64),
          preview: makePreview(),
        })
      }
      if (prop === 'challenge' || prop === 'confirm') {
        return async () => {
          throw new SystemOperationRejected(nextCode)
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })

  const jwtSecret = 'synthetic-pr4-errormap-jwt-secret-key-32b'
  const origin = 'https://synthetic-pr4-errormap.example'
  const refresh = issueRefresh()
  const access = await signAccess({ sub: TEST_ACTOR.userId, role: 'user' }, jwtSecret)
  const family = randomUUID()
  const runner: QueryRunner = {
    async query(sql: string) {
      if (sql.includes('refresh_tokens')) {
        return {
          rows: [{ id: TEST_ACTOR.userId, role: 'user', refresh_session_id: '21', refresh_family_id: family }],
        } as never
      }
      if (sql.includes('FROM authz_revocation_epochs')) {
        return { rows: [{ epoch: '1', tombstoned_at: null }] } as never
      }
      if (sql.includes('FROM revoked_action_scopes')) {
        return { rows: [] } as never
      }
      return {
        rows: [
          {
            role: 'user',
            user_id: TEST_ACTOR.userId,
            session_id: TEST_ACTOR.sessionId,
            agent_id: TEST_ACTOR.agentId,
            dispatch_id: '11111111-1111-4111-8111-111111111111',
            attempt_no: 1,
            owner_id: '22222222-2222-4222-8222-222222222222',
            dispatch_lease_epoch: '1',
            security_epoch: '1',
          },
        ],
      } as never
    },
  }

  const browserHandler = makeSystemActionsBrowserHandler({
    service: fakeService,
    runner,
    jwtSecret,
    firstPartyOrigin: origin,
  })
  const bSrv = createServer((req, res) => {
    void browserHandler(req, res).catch(err => {
      res.statusCode = err && typeof err === 'object' && 'status' in err ? Number(err.status) : 500
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          error: {
            code: err && typeof err === 'object' && 'code' in err ? err.code : 'INTERNAL',
          },
        }),
      )
    })
  })
  await new Promise<void>(resolveReady => bSrv.listen(0, '127.0.0.1', resolveReady))
  t.after(() => new Promise<void>((resolveClose, reject) => bSrv.close(e => (e ? reject(e) : resolveClose()))))
  const bAddr = bSrv.address()
  assert.ok(bAddr && typeof bAddr !== 'string')

  const postBrowser = (body: unknown) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolveRes, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: bAddr.port,
          path: `/api/auth/system-actions/${proposalId}/challenge`,
          method: 'POST',
          headers: {
            authorization: `Bearer ${access.token}`,
            cookie: `oc_rt=${refresh.token}`,
            origin,
            'sec-fetch-site': 'same-origin',
            'content-type': 'application/json',
          },
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', c => chunks.push(Buffer.from(c)))
          res.on('end', () => {
            resolveRes({
              status: res.statusCode ?? 500,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
            })
          })
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })

  const expectedStatuses = [
    ['AUTHORIZATION_REVOKED', 403],
    ['EPOCH_MISMATCH', 403],
    ['SCOPE_INVALIDATED', 403],
    ['LEGACY_TICKET_UNBOUND', 409],
    ['RECONCILIATION_REQUIRED', 409],
    ['UNAVAILABLE', 503],
  ] as const

  for (const [code, expectedStatus] of expectedStatuses) {
    nextCode = code
    const res = await postBrowser({ deviceId: randomUUID(), previewHash: 'a'.repeat(64) })
    assert.equal(res.status, expectedStatus, `browserHttp should map ${code} -> ${expectedStatus}`)
  }

  // Verify internalHttp SAFE_ERROR_TEMPLATES includes LEGACY_TICKET_UNBOUND (409)
  const grantKey = randomBytes(32)
  const grants = new SystemHelpGrantSigner(grantKey)
  grantKey.fill(0)
  t.after(() => grants.close())
  const internalHandler = makeInternalSystemActionsHandler({
    identityRepo: { findActiveByHostAndBoundIp: async () => null },
    runner,
    service: svc,
    grants,
    track: op => op(new AbortController().signal),
    verify: async () => ({
      userId: Number(TEST_ACTOR.userId),
      containerId: 123,
      boundIp: '127.0.0.1',
      hostUuid: 'synthetic-host',
    }),
  })
  const iSrv = createServer((req, res) => {
    void internalHandler(req, res, { hostUuid: 'synthetic-host', boundIp: '127.0.0.1' })
  })
  await new Promise<void>(resolveReady => iSrv.listen(0, '127.0.0.1', resolveReady))
  t.after(() => new Promise<void>((resolveClose, reject) => iSrv.close(e => (e ? reject(e) : resolveClose()))))
  const iAddr = iSrv.address()
  assert.ok(iAddr && typeof iAddr !== 'string')

  const callInternal = (body: unknown) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolveRes, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: iAddr.port,
          path: INTERNAL_SYSTEM_ACTIONS_PATH,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        res => {
          const chunks: Buffer[] = []
          res.on('data', c => chunks.push(Buffer.from(c)))
          res.on('end', () => {
            resolveRes({
              status: res.statusCode ?? 500,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
            })
          })
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })

  const bootstrap = grants.issueBootstrap({
    uid: TEST_ACTOR.userId,
    containerId: '123',
    sessionId: TEST_ACTOR.sessionId,
    agentId: TEST_ACTOR.agentId,
    dispatchId: '11111111-1111-4111-8111-111111111111',
    attemptNo: 1,
    ownerId: '22222222-2222-4222-8222-222222222222',
    dispatchLeaseEpoch: '1',
    admission: makeAdmissionSnapshot(),
  }).token
  const refreshed = await callInternal({ kind: 'refresh', bootstrap })
  assert.equal(refreshed.status, 200)
  nextCode = 'LEGACY_TICKET_UNBOUND'
  const internalLegacy = await callInternal({
    kind: 'prepare',
    grant: String(refreshed.body.token),
    operationId: 'preferences.update',
    args: {},
    idempotencyKey: randomUUID(),
  })
  assert.equal(internalLegacy.status, 409)
  assert.equal((internalLegacy.body.error as { code?: string })?.code, 'LEGACY_TICKET_UNBOUND')
})
