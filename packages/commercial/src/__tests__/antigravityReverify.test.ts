import assert from 'node:assert/strict'
import './helpers/selfhostRemoteModels.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import type { Pool, PoolClient } from 'pg'
import { SystemActionStore } from '../../../storage/src/systemActions.js'
import type { ExecuteLiveRemoteDriverProbeResult } from '../account-pool/remotePool/liveProbe.js'
import {
  DEFAULT_VERIFICATION_POLICY, authorizeProfileInVerificationPolicy,
} from '../account-pool/remotePool/verificationBudget.js'
import type { QueryRunner } from '../db/queries.js'
import { adminOperations } from '../system-assistant/adminOperations.js'
import type { ReverifyService } from '../system-assistant/antigravityReverify.js'
import { assembleSystemOperations, makeAuthorizeSystemActor } from '../system-assistant/assemble.js'
import { wrapLegacyWriteOperations } from '../system-assistant/legacyWriteAdapter.js'
import { type SystemActor, SystemOperationRegistry } from '../system-assistant/operations.js'
import { SystemActionsService } from '../system-assistant/service.js'

const op = 'admin.pools.antigravity-reverify'
const owner: SystemActor = { userId: '3', role: 'admin', sessionId: 'owner-chat', agentId: 'main' }
const profileId = randomUUID()
const model = 'antigravity-gemini-4-carbon-remote'

async function harness(t: TestContext, actorUid = '3') {
  const actor: SystemActor = { ...owner, userId: actorUid }
  const target = {
    node_id: randomUUID(), label: 'test-node', generation: '53', auth_epoch: 'test-epoch',
    account_fingerprint: 'account-private', policy_sha: 'a'.repeat(64),
    fingerprint: 'b'.repeat(64), offers: [model],
  }
  const binding = {
    profileId, driverId: 'antigravity', accountFingerprint: target.account_fingerprint,
    authEpoch: target.auth_epoch, policySha256: 'c'.repeat(64), authorizedByUid: 3,
    authorizedAt: new Date().toISOString(),
  }
  const policy = { ...DEFAULT_VERIFICATION_POLICY, allowedCanonicalModels: { antigravity: model },
    authorizedProfiles: { [profileId]: binding } }
  const state = { admin: true, eligible: true, busy: false, started: 0, audits: 0, locked: 0 }
  const query = async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM remote_agent_profiles')) {
      assert.equal(params[0], profileId)
      assert.match(String(params[1]), /^[1-9][0-9]*$/)
      assert.match(sql, /p.driver_id = 'antigravity'/)
      assert.match(sql, /p.disabled_by IS NULL AND p.execution_ready = FALSE/)
      assert.match(sql, /n.disabled_by IS NULL/)
      assert.match(sql, /state IN \('pending', 'running'\)/)
      if (sql.includes('FOR SHARE')) state.locked++
      return { rows: state.eligible && state.admin ? [target] : [] }
    }
    assert.match(String(params[0]), /^[1-9][0-9]*$/)
    assert.match(sql, /FROM users WHERE .*status='active' AND deleted_at IS NULL/)
    return { rows: state.admin ? [{ role: 'admin', ok: 1 }] : [] }
  }
  const runner = { query } as unknown as QueryRunner
  const probe = {
    profileId, nodeId: target.node_id, driverId: 'antigravity', probeFingerprint: target.fingerprint,
    policySha256: target.policy_sha, profileRow: { ...target, driver_id: 'antigravity' },
  } as unknown as ExecuteLiveRemoteDriverProbeResult
  const job = { jobId: randomUUID(), profileId, action: 'reverify' as const,
    status: 'running' as const, startedAt: new Date().toISOString() }
  type Guard = NonNullable<Parameters<ReverifyService['startReverify']>[2]>
  let guard: Guard | undefined
  const api: ReverifyService = {
    getPolicy: async () => policy,
    getJobStatus: () => state.busy ? job : null,
    startReverify: async (input, uid, check) => {
      assert.deepEqual(input, { profileId })
      assert.equal(uid, Number(actorUid))
      assert.ok(check)
      guard = check
      state.started++
      return job
    },
  }
  const registry = new SystemOperationRegistry(wrapLegacyWriteOperations(adminOperations({
    runner, authorize: makeAuthorizeSystemActor(runner), remoteDriverV4: () => api,
    reverifyAudit: async (ctx, action, id, _before, after) => {
      assert.equal(ctx.adminId, actorUid)
      assert.equal(action, 'remote_pool.driver_v4_commissioning')
      assert.equal(id, profileId)
      assert.equal((after as { job_id: string }).job_id, job.jobId)
      state.audits++
    },
  })))
  const dir = await mkdtemp(join(tmpdir(), 'owner-reverify-'))
  const ledger = new SystemActionStore({ dbPath: join(dir, 'ledger.sqlite'), key: randomBytes(32) })
  const actions = new SystemActionsService(ledger, registry, randomUUID())
  t.after(async () => { ledger.close(); await rm(dir, { recursive: true, force: true }) })
  const principal = { id: actorUid, role: 'admin' as const, accessJti: randomUUID(),
    accessExpiresAt: 9_999_999_999, refreshFamilyId: randomUUID(), refreshSessionId: '301' }
  const prepare = async () => {
    const card = await actions.prepare(actor, op, { profileId }, randomUUID())
    const detail = await actions.detail(actorUid, card.id, 'admin')
    assert.equal(detail.preview?.riskTier, 'low')
    assert.equal(detail.preview?.scope, `${target.label}（第 ${target.generation} 代）`)
    assert.equal(detail.preview?.scope.includes(profileId), false)
    assert.deepEqual(detail.preview?.after, [
      { label: '验证模型', value: model },
      { label: '策略状态', value: '同步当前驱动策略' },
    ])
    assert.equal(detail.preview?.price.kind, 'usage')
    assert.equal(detail.preview?.price.rates?.[0]?.value, '5.00 积分')
    assert.doesNotMatch(JSON.stringify(detail), /account-private|test-epoch/)
    const deviceId = randomUUID()
    const { nonce } = await actions.challenge(principal, card.id, deviceId, detail.previewHash)
    return async () => {
      const result = await actions.confirm(principal, card.id, { deviceId, nonce, previewHash: detail.previewHash })
      assert.ok('state' in result)
      return result
    }
  }
  const check = async (live = probe) => {
    assert.ok(guard)
    await guard(runner as unknown as PoolClient, policy, live)
  }
  return { actor, prepare, check, policy, state, actions, runner, registry, target, api, binding, probe }
}

test('personal signed V4 service + main admin (any valid uid); low risk direct apply with strict guardrails', async t => {
  const { api, runner, registry, actions, state, check, probe, target, binding, policy } = await harness(t)
  const deps = { runner, privacySupported: async () => true, remoteDriverV4: () => api }
  for (const isSelfhost of [undefined, false, true]) {
    const ops = assembleSystemOperations({ ...deps, isSelfhost })
    const found = ops.find(o => o.id === op)
    assert.equal(Boolean(found), isSelfhost === true)
    if (found) assert.equal(found.riskTier, 'low')
  }
  assert.ok(!assembleSystemOperations({ ...deps, isSelfhost: true, flavor: 'prod' }).some(o => o.id === op))
  // Any active personal-edition admin on main agent (not just hardcoded uid=3) is eligible.
  const otherAdmin = { ...owner, userId: '4' }
  const catalogItem = (await registry.catalog(otherAdmin)).items.find(o => o.id === op)
  assert.ok(catalogItem)
  assert.equal(catalogItem.riskTier, 'low')
  for (const actor of [
    { ...owner, userId: '0' },
    { ...owner, userId: 'not-a-uid' },
    { ...owner, agentId: 'worker' },
    { ...owner, role: 'user' as const },
  ]) {
    assert.ok(!(await registry.catalog(actor)).items.some(o => o.id === op))
    await assert.rejects(registry.prepare(actor, op, { profileId }), { code: 'FORBIDDEN' })
    await assert.rejects(actions.applyDirect(actor, op, { profileId }, randomUUID()), { code: 'FORBIDDEN' })
  }
  await assert.rejects(registry.prepare(owner, op, { profileId, maxCreditsPerRun: 1 }), { code: 'INVALID_INPUT' })
  await assert.rejects(actions.applyDirect(owner, op, { profileId, maxCreditsPerRun: 1 }, randomUUID()), { code: 'INVALID_INPUT' })
  state.busy = true
  await assert.rejects(registry.prepare(owner, op, { profileId }), { code: 'CONFLICT' })
  await assert.rejects(actions.applyDirect(owner, op, { profileId }, randomUUID()), { code: 'CONFLICT' })
  state.busy = false
  // Rotated account must be rejected even on applyDirect.
  const origAccount = target.account_fingerprint
  target.account_fingerprint = 'rotated-account'
  await assert.rejects(actions.applyDirect(owner, op, { profileId }, randomUUID()), { code: 'CONFLICT' })
  target.account_fingerprint = origAccount
  assert.equal(state.started, 0)
  assert.equal(state.audits, 0)

  // Low-risk direct apply succeeds without browser confirmation, starts 1 job, writes audit, and pins probe guard.
  const idempotencyKey = randomUUID()
  const applied = await actions.applyDirect(owner, op, { profileId }, idempotencyKey)
  assert.equal(applied.state, 'succeeded')
  assert.equal(applied.result?.completion, 'accepted')
  assert.equal(state.started, 1)
  assert.equal(state.audits, 1)
  // Idempotent replay with same key does not start a second job.
  const replayed = await actions.applyDirect(owner, op, { profileId }, idempotencyKey)
  assert.equal(replayed.id, applied.id)
  assert.equal(state.started, 1)
  assert.equal(state.audits, 1)
  // Post-probe locked guard still enforces exact target/policy/budget match.
  await check()
  assert.equal(state.locked, 1)
  await assert.rejects(check({ ...probe, policySha256: 'd'.repeat(64) }), /TARGET_CHANGED/)
  await assert.rejects(check({ ...probe, probeFingerprint: 'e'.repeat(64) }), /TARGET_CHANGED/)
  const prevCredits = policy.maxCreditsPerRun
  policy.maxCreditsPerRun++
  await assert.rejects(check(), /TARGET_CHANGED/)
  policy.maxCreditsPerRun = prevCredits
  const prevAuth = binding.authorizedAt
  binding.authorizedAt = 'other-write'
  await assert.rejects(check(), /TARGET_CHANGED/)
  binding.authorizedAt = prevAuth
})

test('non-uid-3 personal admin can applyDirect, prepare/confirm, and pass post-probe guard', async t => {
  const { actor, actions, prepare, check, state } = await harness(t, '42')
  const direct = await actions.applyDirect(actor, op, { profileId }, randomUUID())
  assert.equal(direct.state, 'succeeded')
  assert.equal(state.started, 1)
  assert.equal(state.audits, 1)
  await check()
  assert.equal(state.locked, 1)

  const confirm = await prepare()
  assert.equal((await confirm()).state, 'succeeded')
  assert.equal(state.started, 2)
  assert.equal(state.audits, 2)
  await check()
  assert.equal(state.locked, 2)
})

test('single approval starts only one job, records acceptance, and pins the post-probe grant', async t => {
  const { prepare, state, check, probe, binding, policy } = await harness(t)
  const confirm = await prepare()
  assert.equal(state.started, 0)
  assert.equal((await confirm()).state, 'succeeded')
  assert.equal((await confirm()).result?.completion, 'accepted')
  assert.equal(state.started, 1)
  assert.equal(state.audits, 1)
  await check()
  assert.equal(state.locked, 1)
  await assert.rejects(check({ ...probe, policySha256: 'd'.repeat(64) }), /TARGET_CHANGED/)
  await assert.rejects(check({ ...probe, probeFingerprint: 'e'.repeat(64) }), /TARGET_CHANGED/)
  await assert.rejects(check({ ...probe, profileRow: { ...probe.profileRow, driver_id: null } }), /TARGET_CHANGED/)
  const prior = binding.authorizedAt
  binding.authorizedAt = 'changed-by-another-commissioner'
  await assert.rejects(check(), /TARGET_CHANGED/)
  binding.authorizedAt = prior
  policy.maxPaidTurnsPerRun++
  await assert.rejects(check(), /TARGET_CHANGED/)
})

test('role loss, manual disable, rotated account, generation change or budget change before confirmation are rejected', async t => {
  const { prepare, state, policy, target } = await harness(t)
  const revoked = await prepare()
  state.admin = false
  assert.equal((await revoked()).state, 'failed')
  state.admin = true
  const disabled = await prepare()
  state.eligible = false
  assert.equal((await disabled()).state, 'failed')
  state.eligible = true
  const generation = await prepare()
  target.generation = '54'
  assert.equal((await generation()).state, 'failed')
  const changed = await prepare()
  policy.maxCreditsPerRun++
  assert.equal((await changed()).state, 'failed')
  // Different account_fingerprint requires fresh commissioning, not reverify.
  target.account_fingerprint = 'different-account'
  await assert.rejects(prepare(), { code: 'CONFLICT' })
  assert.equal(state.started, 0)
  assert.equal(state.audits, 0)
})

test('auth_epoch refresh on same account allows reverify with clear preview, but mid-flight epoch drift still fails', async t => {
  const { actor, actions, prepare, check, probe, state, target } = await harness(t)
  target.auth_epoch = 'refreshed-epoch-2'
  const card = await actions.prepare(actor, op, { profileId }, randomUUID())
  const detail = await actions.detail(actor.userId, card.id, 'admin')
  assert.match(detail.preview?.description ?? '', /登录态已刷新/)
  assert.doesNotMatch(JSON.stringify(detail), /refreshed-epoch-2|account-private/)

  // Mid-flight drift after prepare must fail confirmation.
  const staleConfirm = await prepare()
  target.auth_epoch = 'refreshed-epoch-3'
  assert.equal((await staleConfirm()).state, 'failed')
  assert.equal(state.started, 0)

  // Fresh prepare on current epoch succeeds and pins the new epoch in the probe guard.
  const confirm = await prepare()
  assert.equal((await confirm()).state, 'succeeded')
  assert.equal(state.started, 1)
  await check({ ...probe, profileRow: { ...probe.profileRow, auth_epoch: 'refreshed-epoch-3' } })
  await assert.rejects(
    check({ ...probe, profileRow: { ...probe.profileRow, auth_epoch: 'stale-epoch' } }),
    /TARGET_CHANGED/,
  )
})

test('stale confirmation rolls back under the original budget lock before any policy write', async t => {
  const { policy, binding } = await harness(t)
  const log: string[] = []
  const client = {
    query: async (sql: string) => {
      log.push(sql)
      return { rows: sql.includes('FOR UPDATE') ? [{ value: policy }] : [] }
    },
    release: () => {},
  }
  const pool = { connect: async () => client } as unknown as Pool
  await assert.rejects(authorizeProfileInVerificationPolicy(pool, binding, async (tx, locked) => {
    assert.equal(tx, client)
    assert.equal(locked.maxCreditsPerRun, policy.maxCreditsPerRun)
    throw new Error('STALE')
  }), /STALE/)
  assert.match(log[1]!, /pg_advisory_xact_lock/)
  assert.match(log[2]!, /FOR UPDATE/)
  assert.deepEqual(log.slice(3), ['ROLLBACK'])
})
