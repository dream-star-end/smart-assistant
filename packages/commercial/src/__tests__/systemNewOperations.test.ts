import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SystemActionStore } from '../../../storage/src/systemActions.js'
import type { BrowserConfirmationPrincipal } from '../auth/browserConfirmation.js'
import type { QueryRunner } from '../db/queries.js'
import { SystemOperationRegistry, SystemOperationRejected, type SystemActor, type SystemOperation } from '../system-assistant/operations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import { preferenceOperations, resolvePreferencesRiskTier } from '../system-assistant/preferenceOperations.js'
import { sessionWriteOperations } from '../system-assistant/sessionWriteOperations.js'
import { projectWriteOperations } from '../system-assistant/projectWriteOperations.js'
import { feedbackOperations } from '../system-assistant/feedbackOperations.js'
import { pluginOperations } from '../system-assistant/pluginOperations.js'
import { remoteMcpOperations } from '../system-assistant/remoteMcpOperations.js'
import { accountAndDevApiOperations } from '../system-assistant/accountAndDevApiOperations.js'
import { marketplaceReadOperations } from '../system-assistant/marketplaceReadOperations.js'

const actor: SystemActor = { userId: '765', role: 'user', sessionId: 'sess-alpha-1234', agentId: 'main' }
const adminActor: SystemActor = { userId: '765', role: 'admin', sessionId: 'sess-alpha-1234', agentId: 'main' }
const principal: BrowserConfirmationPrincipal = {
  id: '765', role: 'user', accessJti: 'jti-1', accessExpiresAt: 9_999_999_999,
  refreshFamilyId: randomUUID(), refreshSessionId: '91',
}

function makeService(t: import('node:test').TestContext, ops: SystemOperation[]) {
  const ledger = new SystemActionStore({ dbPath: join(mkdtempSync(join(tmpdir(), 'oc-sys-new-')), 'ledger.sqlite'), key: randomBytes(32) })
  t.after(() => ledger.close())
  const registry = new SystemOperationRegistry(ops)
  const service = new SystemActionsService(ledger, registry, randomUUID())
  return { ledger, registry, service }
}

async function prepareAndConfirm(
  service: SystemActionsService,
  a: SystemActor,
  p: BrowserConfirmationPrincipal,
  operationId: string,
  args: unknown,
) {
  const prepared = await service.prepare(a, operationId, args, randomUUID())
  const detail = await service.detail(a.userId, prepared.id)
  const deviceId = randomUUID()
  const { nonce } = await service.challenge(p, prepared.id, deviceId, detail.previewHash)
  const proof = { deviceId, previewHash: detail.previewHash, nonce }
  const confirmed = await service.confirm(p, prepared.id, proof)
  assert.ok('state' in confirmed)
  return { prepared, detail, confirmed, proof }
}

const dummyRunner: QueryRunner = { async query() { return { rows: [], rowCount: 0 } as never } }
const directEffect = async (
  _actor: SystemActor,
  _execution: unknown,
  work: (runner: QueryRunner) => Promise<import('@openclaude/protocol').SystemActionResult>,
) => work(dummyRunner)

test('preferences.update enforces L2 confirmation for all fields including single-field theme and replays idempotently', async t => {
  assert.equal(resolvePreferencesRiskTier({ theme: 'dark' }), 'medium')
  assert.equal(resolvePreferencesRiskTier({ theme: 'dark', notify_email: false }), 'medium')
  assert.equal(resolvePreferencesRiskTier({ theme: 'dark', default_model: 'gpt-5' }), 'medium')
  assert.equal(resolvePreferencesRiskTier({ auto_dream_enabled: true }), 'medium')
  assert.equal(resolvePreferencesRiskTier({ disabled_plugins: ['ths'] }), 'medium')
  assert.equal(resolvePreferencesRiskTier({ enabled_plugins: ['ths'] }), 'medium')
  assert.equal(resolvePreferencesRiskTier({ default_swarm_mode: true }), 'medium')
  assert.equal(resolvePreferencesRiskTier({ system_assistant_profile: { enabled: true, nickname: '小王', sessionId: 's1' } }), 'medium')

  const writes: unknown[] = []
  const { service } = makeService(t, preferenceOperations({
    authorize: async () => {},
    privacySupported: async () => true,
    read: async () => ({ prefs: { theme: 'light' }, updated_at: '2026-01-01T00:00:00Z', version: '1' }),
    resolve: async (_uid, raw) => raw as never,
    write: async (_uid, patch) => { writes.push(patch) },
    effect: directEffect,
  }))

  await assert.rejects(
    service.applyDirect(actor, 'preferences.update', { theme: 'dark' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(writes.length, 0)

  const themeFlow = await prepareAndConfirm(service, actor, principal, 'preferences.update', { theme: 'dark' })
  assert.equal(themeFlow.detail.preview?.riskTier, 'medium')
  assert.equal(themeFlow.confirmed.state, 'succeeded')
  assert.equal(themeFlow.confirmed.result?.summary, '已将「界面主题」设为 dark。')
  assert.deepEqual(themeFlow.confirmed.result?.changes, [{ label: '界面主题', before: 'light', after: 'dark' }])
  assert.equal(writes.length, 1)
  const themeReplay = await service.confirm(principal, themeFlow.prepared.id, themeFlow.proof)
  assert.equal('state' in themeReplay && themeReplay.state, 'succeeded')
  assert.equal(writes.length, 1)

  await assert.rejects(
    service.applyDirect(actor, 'preferences.update', { default_model: 'claude-sonnet' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(writes.length, 1)

  const { detail, confirmed, prepared, proof } = await prepareAndConfirm(service, actor, principal, 'preferences.update', { default_model: 'claude-sonnet' })
  assert.equal(detail.preview?.riskTier, 'medium')
  assert.equal(confirmed.state, 'succeeded')
  assert.equal(writes.length, 2)
  await service.confirm(principal, prepared.id, proof)
  assert.equal(writes.length, 2)
})

test('session write operations enforce medium/high tiers, reject applyDirect, and emit session effectReference', async t => {
  const patched: unknown[] = []
  const deletedNotify: string[][] = []
  const { service } = makeService(t, sessionWriteOperations({
    pgSessionsReady: true,
    authorize: async () => {},
    readSession: async (_owner, id) => id === 'sess-owned-01'
      ? { id, title: '研究讨论', archived: false, projectId: null, modelId: 'gpt-4o', messageCount: 12, version: '42' }
      : null,
    readProjectName: async (_owner, id) => id === 'proj-12345678' ? 'AI 调研' : null,
    patchMeta: async (_runner, id, _owner, patch) => { patched.push({ id, patch }); return { ok: true, updatedAt: 100, version: '43' } },
    deleteSessionInTx: async () => true,
    onSessionsDeleted: (_owner, ids) => deletedNotify.push([...ids]),
    effect: directEffect,
  }))

  // Upgraded L2 archive rejects applyDirect, completes prepare -> confirm once
  await assert.rejects(
    service.applyDirect(actor, 'sessions.archive.update', { sessionId: 'sess-owned-01', archived: true }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(patched.length, 0)
  const archivedFlow = await prepareAndConfirm(service, actor, principal, 'sessions.archive.update', { sessionId: 'sess-owned-01', archived: true })
  assert.equal(archivedFlow.detail.preview?.riskTier, 'medium')
  assert.equal(archivedFlow.confirmed.state, 'succeeded')
  assert.equal(archivedFlow.confirmed.result?.summary, '已归档会话「研究讨论」。')
  assert.deepEqual(archivedFlow.confirmed.result?.changes, [
    { label: '会话', after: '研究讨论' },
    { label: '归档状态', before: '未归档', after: '已归档' },
  ])
  assert.equal(archivedFlow.confirmed.result?.effectReference, 'session:sess-owned-01')
  assert.equal(patched.length, 1)
  await service.confirm(principal, archivedFlow.prepared.id, archivedFlow.proof)
  assert.equal(patched.length, 1)

  // Upgraded L2 project move rejects applyDirect + missing project NOT_FOUND + prepare -> confirm once
  await assert.rejects(
    service.prepare(actor, 'sessions.project.move', { sessionId: 'sess-owned-01', projectId: 'proj-missing1' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'NOT_FOUND',
  )
  await assert.rejects(
    service.applyDirect(actor, 'sessions.project.move', { sessionId: 'sess-owned-01', projectId: 'proj-12345678' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(patched.length, 1)
  const movedFlow = await prepareAndConfirm(service, actor, principal, 'sessions.project.move', { sessionId: 'sess-owned-01', projectId: 'proj-12345678' })
  assert.equal(movedFlow.detail.preview?.riskTier, 'medium')
  assert.equal(movedFlow.confirmed.state, 'succeeded')
  assert.equal(movedFlow.confirmed.result?.summary, '已将会话「研究讨论」移入项目「AI 调研」。')
  assert.deepEqual(movedFlow.confirmed.result?.changes, [
    { label: '会话', after: '研究讨论' },
    { label: '所属项目', before: '未分组', after: 'AI 调研' },
  ])
  assert.equal(movedFlow.confirmed.result?.effectReference, 'session:sess-owned-01')
  assert.equal(patched.length, 2)
  await service.confirm(principal, movedFlow.prepared.id, movedFlow.proof)
  assert.equal(patched.length, 2)

  // Upgraded L2 model update rejects applyDirect, completes prepare -> confirm once
  await assert.rejects(
    service.applyDirect(actor, 'sessions.model.update', { sessionId: 'sess-owned-01', modelId: 'claude-opus' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(patched.length, 2)
  const modelFlow = await prepareAndConfirm(service, actor, principal, 'sessions.model.update', { sessionId: 'sess-owned-01', modelId: 'claude-opus' })
  assert.equal(modelFlow.detail.preview?.riskTier, 'medium')
  assert.equal(modelFlow.confirmed.state, 'succeeded')
  assert.equal(modelFlow.confirmed.result?.effectReference, 'session:sess-owned-01')
  assert.equal(patched.length, 3)
  await service.confirm(principal, modelFlow.prepared.id, modelFlow.proof)
  assert.equal(patched.length, 3)

  // High-risk delete rejected for applyDirect, destructive preview on prepare, fires callback on confirm
  await assert.rejects(
    service.applyDirect(actor, 'sessions.delete', { sessionId: 'sess-owned-01' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  const delRes = await prepareAndConfirm(service, actor, principal, 'sessions.delete', { sessionId: 'sess-owned-01' })
  assert.equal(delRes.detail.preview?.riskTier, 'high')
  assert.equal(delRes.detail.preview?.destructive, true)
  assert.equal(delRes.confirmed.state, 'succeeded')
  assert.equal(delRes.confirmed.result?.effectReference, 'session:sess-owned-01')
  assert.deepEqual(deletedNotify, [['sess-owned-01']])
  assert.equal(patched.length, 3)
})

test('project write operations handle create/update/restore (medium L2) and soft-delete (high)', async t => {
  const sqlLog: string[] = []
  const fakeRunner: QueryRunner = {
    async query(sql) {
      sqlLog.push(sql)
      if (sql.includes('COUNT(*)')) return { rows: [{ n: '2' }], rowCount: 1 } as never
      if (sql.includes('SELECT deleted_at, deleted_manifest')) {
        return { rows: [{ deleted_at: String(Date.now() - 1000), deleted_manifest: JSON.stringify({ sessionIds: ['s1'], assetIds: [], pausedCronJobIds: [], at: 1 }), board_project_id: null, version: '9' }], rowCount: 1 } as never
      }
      if (sql.includes('SELECT xmin::text AS version, is_research_default')) {
        return { rows: [{ version: '7', is_research_default: false }], rowCount: 1 } as never
      }
      if (sql.includes('RETURNING id')) return { rows: [{ id: 's1' }], rowCount: 1 } as never
      return { rows: [], rowCount: 1 } as never
    },
  }
  const { service } = makeService(t, projectWriteOperations({
    pgSessionsReady: true,
    authorize: async () => {},
    countLiveProjects: async () => 2,
    readLiveProject: async (_owner, id) => id === 'proj-research-01'
      ? { id, name: '科研默认', color: null, instructions: null, pinned: false, archived: false, boardProjectId: null, isResearchDefault: true, sessionCount: 0, version: '1' }
      : { id, name: '我的项目', color: 'blue', instructions: '遵循规范', pinned: false, archived: false, boardProjectId: null, isResearchDefault: false, sessionCount: 3, version: '7' },
    readDeletedProject: async (_owner, id) => ({ id, name: '旧项目', deletedAt: Date.now() - 1000, boardProjectId: null, sessionCount: 1, version: '9' }),
    effect: async (_a, _e, work) => work(fakeRunner),
  }))

  await assert.rejects(
    service.applyDirect(actor, 'projects.create', { name: '新项目', color: 'green' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(sqlLog.length, 0)
  const created = await prepareAndConfirm(service, actor, principal, 'projects.create', { name: '新项目', color: 'green' })
  assert.equal(created.detail.preview?.riskTier, 'medium')
  assert.equal(created.confirmed.state, 'succeeded')
  assert.match(created.confirmed.result?.effectReference ?? '', /^project:[0-9a-f-]{36}$/)
  const sqlAfterCreate = sqlLog.length
  await service.confirm(principal, created.prepared.id, created.proof)
  assert.equal(sqlLog.length, sqlAfterCreate)

  await assert.rejects(
    service.applyDirect(actor, 'projects.update', { projectId: 'proj-12345678', patch: { pinned: true, name: '改名项目' } }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(sqlLog.length, sqlAfterCreate)
  const updated = await prepareAndConfirm(service, actor, principal, 'projects.update', { projectId: 'proj-12345678', patch: { pinned: true, name: '改名项目' } })
  assert.equal(updated.detail.preview?.riskTier, 'medium')
  assert.equal(updated.confirmed.state, 'succeeded')
  assert.equal(updated.confirmed.result?.summary, '已更新项目「我的项目」：更名为「改名项目」、已置顶。')
  assert.deepEqual(updated.confirmed.result?.changes, [
    { label: '项目名称', before: '我的项目', after: '改名项目' },
    { label: '置顶', before: '否', after: '是' },
  ])
  assert.equal(updated.confirmed.result?.effectReference, 'project:proj-12345678')
  const sqlAfterUpdate = sqlLog.length
  await service.confirm(principal, updated.prepared.id, updated.proof)
  assert.equal(sqlLog.length, sqlAfterUpdate)

  const archivedProj = await prepareAndConfirm(service, actor, principal, 'projects.update', { projectId: 'proj-12345678', patch: { archived: true } })
  assert.equal(archivedProj.confirmed.state, 'succeeded')
  assert.equal(archivedProj.confirmed.result?.summary, '已归档项目「我的项目」。')
  assert.deepEqual(archivedProj.confirmed.result?.changes, [
    { label: '项目名称', after: '我的项目' },
    { label: '归档', before: '否', after: '是' },
  ])

  await assert.rejects(
    service.applyDirect(actor, 'projects.restore', { projectId: 'proj-deleted1' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  const restored = await prepareAndConfirm(service, actor, principal, 'projects.restore', { projectId: 'proj-deleted1' })
  assert.equal(restored.detail.preview?.riskTier, 'medium')
  assert.equal(restored.confirmed.state, 'succeeded')
  assert.equal(restored.confirmed.result?.effectReference, 'project:proj-deleted1')
  const sqlAfterRestore = sqlLog.length
  await service.confirm(principal, restored.prepared.id, restored.proof)
  assert.equal(sqlLog.length, sqlAfterRestore)

  // Default research project cannot be deleted
  await assert.rejects(
    service.prepare(actor, 'projects.delete', { projectId: 'proj-research-01' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN',
  )
  // Normal project delete is high-risk
  await assert.rejects(
    service.applyDirect(actor, 'projects.delete', { projectId: 'proj-12345678' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  const deleted = await prepareAndConfirm(service, actor, principal, 'projects.delete', { projectId: 'proj-12345678' })
  assert.equal(deleted.detail.preview?.riskTier, 'high')
  assert.equal(deleted.detail.preview?.destructive, true)
  assert.equal(deleted.confirmed.state, 'succeeded')
  assert.equal(deleted.confirmed.result?.effectReference, 'project:proj-12345678')
  assert.ok(sqlLog.some(s => s.includes('deleted_manifest')))
})

test('feedback.submit requires L2 confirmation and writes feedback receipt once', async t => {
  let inserts = 0
  const { service } = makeService(t, feedbackOperations({
    authorize: async () => {},
    insertInTx: async () => { inserts += 1; return { id: '9001' } },
    effect: directEffect,
  }))
  await assert.rejects(
    service.applyDirect(actor, 'feedback.submit', { description: '暗色主题很舒服', category: 'ui' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(inserts, 0)
  const flow = await prepareAndConfirm(service, actor, principal, 'feedback.submit', { description: '暗色主题很舒服', category: 'ui' })
  assert.equal(flow.detail.preview?.riskTier, 'medium')
  assert.equal(flow.confirmed.state, 'succeeded')
  assert.equal(flow.confirmed.result?.effectReference, 'feedback:9001')
  assert.equal(inserts, 1)
  await service.confirm(principal, flow.prepared.id, flow.proof)
  assert.equal(inserts, 1)
})

test('plugins.list and plugins.toggle sanitize output and enforce L2 confirmation on preference lists', async t => {
  const saved: unknown[] = []
  const { registry, service } = makeService(t, pluginOperations({
    authorize: async () => {},
    isAvailable: slug => slug === 'ths' || slug === 'weibo',
    defaultOff: () => new Set(['ths']),
    disabledSet: async () => new Set(['ths']),
    localPlugins: async () => [{
      schema: 'openclaude-plugin/1', name: 'ths', version: '1.0.0', displayName: '同花顺行情', description: '行情查询',
      author: { name: 'platform' }, enabled: false, defaultEnabled: false,
    } as never],
    pluginRuntime: {
      management: async () => ({
        catalog: [{ slug: 'weibo', label: '微博', description: '微博连接器', pluginType: 'managed-browser', installed: true, available: true } as never],
        accounts: [{ provider: 'weibo', status: 'active' } as never],
      }),
    },
    readPrefs: async () => ({ prefs: { disabled_plugins: [], enabled_plugins: [] }, updated_at: '2026-01-01T00:00:00Z', version: 'v2' }),
    writePrefs: async (_uid, patch) => { saved.push(patch); return {} as never },
    effect: directEffect,
  }))

  const list = await registry.read(actor, 'plugins.list', {}) as { local_plugins: { slug: string; enabled: boolean }[]; runtime_plugins: { slug: string; connected_accounts: number }[] }
  assert.equal(list.local_plugins[0]?.slug, 'ths')
  assert.equal(list.local_plugins[0]?.enabled, false)
  assert.equal(list.runtime_plugins[0]?.connected_accounts, 1)

  await assert.rejects(
    service.applyDirect(actor, 'plugins.toggle', { slug: 'ths', enabled: true }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  assert.equal(saved.length, 0)

  const toggled = await prepareAndConfirm(service, actor, principal, 'plugins.toggle', { slug: 'ths', enabled: true })
  assert.equal(toggled.detail.preview?.riskTier, 'medium')
  assert.equal(toggled.confirmed.state, 'succeeded')
  assert.equal(toggled.confirmed.result?.effectReference, 'plugin:ths')
  assert.deepEqual(saved[0], { disabled_plugins: [], enabled_plugins: ['ths'] })
  await service.confirm(principal, toggled.prepared.id, toggled.proof)
  assert.equal(saved.length, 1)
})

test('remote MCP operations sanitize list, reject private SSRF URLs, and enforce medium/high tiers', async t => {
  const serverId = randomUUID()
  const fakeRunner: QueryRunner = {
    async query(sql) {
      if (sql.includes('COUNT(*)')) return { rows: [{ cnt: 1 }], rowCount: 1 } as never
      return { rows: [], rowCount: 1 } as never
    },
  }
  const { registry, service } = makeService(t, remoteMcpOperations({
    authorize: async () => {},
    countServers: async () => 1,
    listServers: async () => [{
      id: serverId, name: 'Docs MCP', slug: 'docs-mcp', url: 'https://mcp.example.com/sse', transport: 'streamable-http',
      authType: 'bearer', hasCredentials: true, headerKeys: ['Authorization'], queryParamKeys: [], enabled: true,
      tools: [{ name: 'search', description: 'Search docs' }], toolCount: 1, lastProbedAt: null, lastProbeError: null,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }],
    readServer: async () => ({ id: serverId, name: 'Docs MCP', slug: 'docs-mcp', url: 'https://mcp.example.com/sse', transport: 'streamable-http', enabled: true, version: '5' }),
    effect: async (_a, _e, work) => work(fakeRunner),
  }))

  const listed = await registry.read(actor, 'mcp.remote.list', {}) as { servers: Record<string, unknown>[] }
  assert.equal(listed.servers.length, 1)
  assert.equal(listed.servers[0]?.has_credentials, true)
  assert.equal('bearerToken' in listed.servers[0]!, false)

  // Private loopback SSRF URL rejected
  await assert.rejects(
    service.prepare(actor, 'mcp.remote.create', { name: 'Bad', url: 'http://127.0.0.1:8080/mcp' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'INVALID_INPUT',
  )
  // Valid https create is medium
  await assert.rejects(
    service.applyDirect(actor, 'mcp.remote.create', { name: 'Good', url: 'https://mcp.example.com/rpc' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  const created = await prepareAndConfirm(service, actor, principal, 'mcp.remote.create', { name: 'Good', url: 'https://mcp.example.com/rpc' })
  assert.equal(created.detail.preview?.riskTier, 'medium')
  assert.equal(created.confirmed.state, 'succeeded')

  const toggled = await prepareAndConfirm(service, actor, principal, 'mcp.remote.toggle', { serverId, enabled: false })
  assert.equal(toggled.confirmed.state, 'succeeded')
  assert.equal(toggled.confirmed.result?.effectReference, `remote-mcp:${serverId}`)

  const deleted = await prepareAndConfirm(service, actor, principal, 'mcp.remote.delete', { serverId })
  assert.equal(deleted.detail.preview?.riskTier, 'high')
  assert.equal(deleted.detail.preview?.destructive, true)
  assert.equal(deleted.confirmed.state, 'succeeded')
})

test('account.profile.get, devapi.keys.list/revoke, and marketplace reads enforce ACL and zero secret leakage', async t => {
  const fakeRunner: QueryRunner = { async query() { return { rows: [], rowCount: 1 } as never } }
  const opsCommercial = accountAndDevApiOperations({
    authorize: async () => {},
    isSelfhost: false,
    env: {},
    readAccountProfile: async () => ({
      id: '765', email: 'alice@example.com', email_verified: true, role: 'user', display_name: 'Alice',
      created_at: '2026-01-01T00:00:00Z', org: null,
      bindings: { oauth: [], github: { linked: true, login: 'alice' }, wechat: { bound: true, status: 'active' }, qq: { bound: false } },
    }),
    listApiKeys: async () => [{
      id: 101n, label: 'CLI Key', keyPrefix: 'abc12345', createdAt: new Date('2026-01-01T00:00:00Z'),
      lastUsedAt: null, disabledAt: null, creditLimit: 1000n, spentCredits: 50n, expiresAt: null, allowedModels: null, rpmLimit: 60,
    }],
    readApiKeyForRevoke: async () => ({
      id: '101', label: 'CLI Key', keyPrefix: 'abc12345', createdAt: '2026-01-01T00:00:00Z', lastUsedAt: null, version: '3',
    }),
    effect: async (_a, _e, work) => work(fakeRunner),
  })
  const commercialReg = new SystemOperationRegistry(opsCommercial)
  // On commercial (isSelfhost=false), user cannot see or call devapi ops; admin can
  await assert.rejects(commercialReg.read(actor, 'devapi.keys.list', {}), e => e instanceof SystemOperationRejected && e.code === 'FORBIDDEN')
  const adminKeys = await commercialReg.read(adminActor, 'devapi.keys.list', {}) as { keys: Record<string, unknown>[] }
  assert.equal(adminKeys.keys[0]?.key_prefix, 'abc12345')
  assert.equal('keyHash' in adminKeys.keys[0]!, false)

  // On selfhost (isSelfhost=true), normal user can list and revoke (high risk)
  const { registry: selfhostReg, service: selfhostSvc } = makeService(t, accountAndDevApiOperations({
    authorize: async () => {},
    isSelfhost: true,
    env: {},
    readAccountProfile: async () => ({
      id: '765', email: 'alice@example.com', email_verified: true, role: 'user', display_name: 'Alice',
      created_at: '2026-01-01T00:00:00Z', org: null,
      bindings: { oauth: [], github: { linked: false }, wechat: { bound: false }, qq: { bound: false } },
    }),
    listApiKeys: async () => [{
      id: 101n, label: 'CLI Key', keyPrefix: 'abc12345', createdAt: new Date('2026-01-01T00:00:00Z'),
      lastUsedAt: null, disabledAt: null, creditLimit: null, spentCredits: 0n, expiresAt: null, allowedModels: null, rpmLimit: null,
    }],
    readApiKeyForRevoke: async () => ({
      id: '101', label: 'CLI Key', keyPrefix: 'abc12345', createdAt: '2026-01-01T00:00:00Z', lastUsedAt: null, version: '3',
    }),
    effect: async (_a, _e, work) => work(fakeRunner),
  }))
  const profile = await selfhostReg.read(actor, 'account.profile.get', {}) as Record<string, unknown>
  assert.equal(profile.email, 'alice@example.com')
  assert.equal('password_hash' in profile, false)
  await assert.rejects(
    selfhostSvc.applyDirect(actor, 'devapi.keys.revoke', { keyId: '101' }, randomUUID()),
    e => e instanceof SystemOperationRejected && e.code === 'CONFIRMATION_REQUIRED',
  )
  const revoked = await prepareAndConfirm(selfhostSvc, actor, principal, 'devapi.keys.revoke', { keyId: '101' })
  assert.equal(revoked.detail.preview?.riskTier, 'high')
  assert.equal(revoked.detail.preview?.destructive, true)
  assert.equal(revoked.confirmed.state, 'succeeded')
  assert.equal(revoked.confirmed.result?.effectReference, 'devapi-key:101')

  // Marketplace reads: agents.list & skills.installed.list
  const marketReg = new SystemOperationRegistry(marketplaceReadOperations({
    authorize: async () => {},
    sources: {
      platformPresetAgentSlugs: async () => ['researcher'],
      listPlatformPresetAgents: async () => [{ slug: 'researcher', version: '1.0.0', versionId: '10', rawManifest: JSON.stringify({ displayName: '科研助手', description: '文献调研' }) } as never],
      listActiveInstalledAgents: async () => [],
      getAgentCapabilityReadinessMany: async () => [{ installed: true, ready: true, requirements: [], needsAuthorization: [] }],
      listInstalled: async () => [
        { slug: 'my-skill', kind: 'skill', pluginType: null, version: '1.0.0', versionId: '1', name: 'My Skill', artifactHash: 'h', manualAgentIds: ['main'], agentIds: ['main'], installedAt: '2026-01-01T00:00:00Z', listingState: 'active', latestVersion: '1.1.0', latestVersionId: '2' },
      ],
      isPlatformPresetPaused: () => false,
    },
  }))
  const agents = await marketReg.read(actor, 'agents.list', {}) as { agents: { id: string }[] }
  assert.deepEqual(agents.agents.map(a => a.id), ['main', 'researcher'])
  const skills = await marketReg.read(actor, 'skills.installed.list', { kind: 'skill' }) as { installed: { slug: string; has_update: boolean }[] }
  assert.equal(skills.installed[0]?.slug, 'my-skill')
  assert.equal(skills.installed[0]?.has_update, true)
})
