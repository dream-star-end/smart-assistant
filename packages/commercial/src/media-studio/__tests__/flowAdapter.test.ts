import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { it } from 'node:test'
import type { Pool, PoolClient } from 'pg'

import { SystemActionStore } from '../../../../storage/src/systemActions.js'
import type { QueryRunner } from '../../db/queries.js'
import { adminOperations } from '../../system-assistant/adminOperations.js'
import { assembleSystemOperations, makeAuthorizeSystemActor } from '../../system-assistant/assemble.js'
import { wrapLegacyWriteOperations } from '../../system-assistant/legacyWriteAdapter.js'
import { SystemOperationRegistry, type SystemActor } from '../../system-assistant/operations.js'
import { SystemActionsService } from '../../system-assistant/service.js'
import { signAccess } from '../../auth/jwt.js'
import { FlowServicePool, POOL_VERSION } from '../../flow/servicePool.js'
import { FlowBridgeHub, deterministicFlowJobId } from '../../flow/hub.js'
import { estimateFlowJobQuote, parseFlowSubmission, resolveFlowPricingConfig, sha256Hex } from '../../flow/protocol.js'
import { dispatchStudioRoute } from '../http.js'
import { dispatchRequest } from '../orchestrator/advance.js'
import { estimatePlan } from '../orchestrator/execute.js'
import { parseStudioFlow } from '../orchestrator/flowStudio.js'
import { flowCandidateFailure, pausesProvider, providerPauseMessage } from '../orchestrator/providerFailure.js'
import { makeOrchestratorApi } from '../orchestrator/service.js'
import type { BuiltinAdapterDeps } from '../providers/adapters/deps.js'
import { flowImageAdapter, flowVideoAdapter } from '../providers/adapters/flow.js'
import { studioFlowChannel } from '../providers/flowCapabilities.js'
import { type AdapterFactory, createProviderRegistry } from '../providers/registry.js'
import { clipDuration, pickVisual, validateVisual, videoLimits } from '../workflow/visualRequest.js'
import type { WorkflowNode } from '../workflow/types.js'
import type { MediaRunContext } from '../providers/types.js'
import { StudioStore } from '../store.js'

const user = { id: '247' }
const context: MediaRunContext = {
  userId: 247n,
  execRequestId: 'studio:test',
  maxCostCredits: 100n,
  signal: new AbortController().signal,
  readInput: async () => Buffer.from('89504e470d0a1a0a', 'hex'),
}

// Exercise the real hub, wire messages, owner-scoped fileFor and long polling; only its DB and
// external bridge peer are stand-ins. No credentials, network access or real charges.
function bridge(
  root = '',
  personalStudio = false,
  servicePool?: FlowServicePool,
  extra?: {
    verifyMusic?: (slot: 1 | 2 | 3 | 4) => Promise<boolean>
    busyBackoffBaseMs?: number
    concurrency?: number
    userInflightMax?: number
    queueMax?: number
  },
) {
  const pricing = resolveFlowPricingConfig()
  const settlements: string[] = []
  const hub = new FlowBridgeHub({
    stateRoot: root,
    personalStudio,
    servicePool,
    verifyMusic: extra?.verifyMusic,
    busyBackoffBaseMs: extra?.busyBackoffBaseMs,
    allowedUids: servicePool ? 'all' : new Set([user.id, '3']),
    concurrency: extra?.concurrency ?? 1,
    queueMax: extra?.queueMax ?? 2,
    queueWaitMs: 10_000,
    userInflightMax: extra?.userInflightMax ?? 1,
    orphanGraceMs: 5000,
    quotas: { imagePerHour: 10, imagePerDay: 10, videoPerHour: 10, videoPerDay: 10 },
    store: {
      findJob: async () => null,
      countRecent: async () => ({ hour: 0, day: 0 }),
      openCredits: async () => 0n,
      insertJob: async () => {},
      finishJob: async () => {},
      touchCredential: async () => {},
      markDispatched: async () => {},
      markRunning: async () => {},
      failOrphans: async () => 0,
      findCredential: async () => null,
    },
    billing: {
      pricing,
      quote: (input) => estimateFlowJobQuote(input, pricing),
      ensureBalance: async () => {},
      async settle(input) {
        settlements.push(input.jobId)
        return {
          flowCredits: 5,
          costCredits: 50n,
          debitedCredits: 40n,
          clamped: true,
          ledgerId: 1n,
        }
      },
      outcome: async () => {
        throw new Error('unexpected outcome lookup')
      },
    },
  })
  return {
    hub,
    settlements,
    online: () => hub.hello({ credentialId: 'test', bridgeVersion: '1', hostnameHash: null }),
  }
}

it('pins the private browser to its owner, preserving the standard bridge for other callers', async () => {
  for (const personal of [true, false]) {
    const { hub, online, settlements } = bridge('', personal)
    const old = await online()
    const spec = parseFlowSubmission({ kind: 'image', model: 'nano3', prompt: 'Sky', aspect: '16:9' })
    if (personal) {
      await assert.rejects(hub.submit('3', null, spec), { code: 'FLOW_STUDIO_BROWSER_OFFLINE' })
    }
    const peer = await hub.hello({ credentialId: 'local', bridgeVersion: '1.1-studio', hostnameHash: null })
    await hub.submit('3', null, spec)
    if (personal) assert.equal(await hub.poll(old.session_id, 5), null)
    const job = await hub.poll(peer.session_id, 50)
    assert.ok(job)
    assert.equal(job.studio_browser, personal ? true : undefined)
    await hub.result(job.job_id, peer.session_id, {
      ok: false, job_nonce: job.job_nonce, error_code: 'FLOW_STUDIO_BROWSER_LOGIN',
    })
    assert.equal((await hub.view('3', job.job_id, 0))?.error_code, 'FLOW_STUDIO_BROWSER_LOGIN')
    assert.deepEqual(settlements, [])
    await hub.submit(user.id, null, spec)
    const otherJob = await hub.poll(peer.session_id, 50)
    assert.ok(otherJob)
    assert.equal(otherJob.studio_browser, undefined)
    await hub.result(otherJob.job_id, peer.session_id, { ok: false, job_nonce: otherJob.job_nonce })
    await hub.stop()
  }
  for (const issue of ['LOGIN', 'BUSY', 'OFFLINE', 'SETUP', 'UNCERTAIN']) {
    assert.equal(pausesProvider('FLOW_STUDIO_BROWSER_' + issue), true)
  }
})

const owner: SystemActor = { userId: '3', role: 'admin', sessionId: 'sess-owner', agentId: 'main' }
const flowRead = 'admin.pools.flow-status'
const flowEnable = 'admin.pools.flow-enable'
const intent = { slot: 1, music: true, recoverOnce: true }

async function ownerHarness(t: import('node:test').TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'flow-owner-'))
  const probes = { admin: true, login: true, composer: true, count: 0, duringMusic: async () => {} }
  const service = new FlowServicePool(dir, async () => probes.login)
  const { hub, settlements } = bridge(dir, true, service, {
    busyBackoffBaseMs: 0,
    verifyMusic: async (slot) => {
      assert.equal(slot, 1)
      probes.count++
      await probes.duringMusic()
      return probes.composer
    },
  })
  const { session_id: session } = await hub.hello({ credentialId: 'worker', bridgeVersion: POOL_VERSION, hostnameHash: null })
  await hub.configurePool(1, true)
  service.quarantine(1, 'FLOW_STUDIO_BROWSER_BUSY')
  const runner = { query: async (sql: string, params: unknown[]) => {
    assert.deepEqual(params, ['3'])
    assert.match(sql, /FROM users WHERE .*status='active' AND deleted_at IS NULL/)
    return { rows: probes.admin ? [{ role: 'admin', ok: 1 }] : [] }
  } } as unknown as QueryRunner
  const audit: unknown[] = []
  const ops = adminOperations({
    runner, authorize: makeAuthorizeSystemActor(runner), flow: () => hub,
    flowProbe: async slot => { assert.equal(slot, 1); probes.count++; await probes.duringMusic(); return probes.composer },
    flowAudit: async (_ctx, type, target, _before, after) => {
      assert.equal(type, 'flow_pool.patch')
      assert.equal(target, 'flow_pool:1')
      audit.push(after)
    },
  })
  const registry = new SystemOperationRegistry(wrapLegacyWriteOperations(ops, { flavor: 'dogfood' }))
  const ledger = new SystemActionStore({ dbPath: join(dir, 'ledger.sqlite'), key: randomBytes(32) })
  const actions = new SystemActionsService(ledger, registry, randomUUID())
  t.after(async () => { await hub.stop(); ledger.close(); await rm(dir, { recursive: true, force: true }) })
  const principal = { id: '3', role: 'admin' as const, accessJti: randomUUID(), accessExpiresAt: 9_999_999_999,
    refreshFamilyId: randomUUID(), refreshSessionId: '301' }
  const prepare = async (input = intent) => {
    const card = await actions.prepare(owner, flowEnable, input, randomUUID())
    const detail = await actions.detail(owner.userId, card.id, owner.role)
    assert.equal(detail.preview?.riskTier, 'low')
    assert.equal(detail.preview?.scope, '当前实例所有用户')
    const deviceId = randomUUID()
    const { nonce } = await actions.challenge(principal, card.id, deviceId, detail.previewHash)
    return async () => {
      const res = await actions.confirm(principal, card.id, { deviceId, previewHash: detail.previewHash, nonce })
      assert.ok('state' in res)
      return res.state
    }
  }
  const failJob = async (code: string) => {
    const job = await hub.submit('2506', null, parseFlowSubmission({ kind: 'image', model: 'nano3', prompt: 'Sky', aspect: '16:9' }))
    const wire = await hub.poll(session, 0)
    assert.ok(wire)
    assert.equal(wire.pool_slot, 1)
    await assert.rejects(actions.prepare(owner, flowEnable, intent, randomUUID()), { code: 'CONFLICT' })
    const error_code = code === 'CONSENT' ? 'FLOW_CLI_EXIT_46' : 'FLOW_STUDIO_BROWSER_' + code
    await hub.result(job, session, { ok: false, job_nonce: wire.job_nonce, error_code })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal((await hub.view('2506', job, 0))?.status, 'failed')
    assert.equal(await hub.poll(session, 0), null)
    assert.deepEqual(settlements, [])
  }
  return { probes, hub, registry, runner, audit, prepare, actions, failJob, dir, service }
}

it('Flow controls require the personal master, active owner and main; low-risk applyDirect enables both channels and transient BUSY backs off before quarantine', async t => {
  const { registry, hub, runner, actions, audit, probes, dir, failJob } = await ownerHarness(t)
  const options = { flowHub: hub, runner, isSelfhost: true, privacySupported: async () => true }
  const personal = new SystemOperationRegistry(assembleSystemOperations(options))
  assert.equal(personal.getOperationDescriptor(flowEnable)?.riskTier, 'low')
  for (const filtered of [{ ...options, isSelfhost: false }, { ...options, flavor: 'prod' as const }, { ...options, flowHub: undefined }]) {
    assert.ok(!assembleSystemOperations(filtered).some(op => op.id === flowEnable || op.id === flowRead))
  }
  for (const actor of [{ ...owner, agentId: 'other' }, { ...owner, userId: '2506' }, { ...owner, role: 'user' as const }]) {
    assert.ok(!(await personal.catalog(actor)).items.some(item => item.id === flowEnable || item.id === flowRead))
    await assert.rejects(personal.read(actor, flowRead, {}), { code: 'FORBIDDEN' })
    await assert.rejects(personal.prepare(actor, flowEnable, intent), { code: 'FORBIDDEN' })
  }
  assert.deepEqual(await registry.read(owner, flowRead, {}), { worker: true, allUsers: true,
    members: [{ slot: 1, status: 'review', music: false, busy: false, musicBusy: false }] })
  await assert.rejects(personal.prepare(owner, flowEnable, { ...intent, profile: 'private' }), { code: 'INVALID_INPUT' })
  await assert.rejects(personal.prepare(owner, flowEnable, { ...intent, slot: 2 }), { code: 'CONFLICT' })
  // Low-risk read-only verification supports direct apply without a high-risk confirmation card.
  const applyId = randomUUID()
  const applied = await actions.applyDirect(owner, flowEnable, intent, applyId)
  assert.equal(applied.state, 'succeeded')
  assert.equal((await actions.applyDirect(owner, flowEnable, intent, applyId)).state, 'succeeded')
  assert.equal(audit.length, 1)
  assert.equal(probes.count, 1)
  assert.equal(new FlowServicePool(dir).musicOnline, true)
  assert.equal(await hub.withMusic('2506', async slot => slot), 1)
  // Strikes 1 and 2 of pre-submit BUSY do NOT quarantine the slot or shut off music.
  await failJob('BUSY')
  assert.equal(probes.count, 1)
  assert.ok(hub.musicReady() && hub.bridgeOnline())
  await failJob('BUSY')
  assert.equal(probes.count, 1)
  assert.ok(hub.musicReady() && hub.bridgeOnline())
  // Strike 3 triggers quarantine + one-time recoverOnce verification.
  await failJob('BUSY')
  assert.equal(probes.count, 2)
  assert.equal(audit.length, 2)
  assert.ok(hub.musicReady() && hub.bridgeOnline())
  // Subsequent persistent BUSY (3 more strikes) has no remaining recoverOnce and enters review.
  await failJob('BUSY')
  await failJob('BUSY')
  await failJob('BUSY')
  assert.equal(probes.count, 2)
  assert.ok(!hub.musicReady() && !hub.bridgeOnline())
  assert.equal(new FlowServicePool(dir).online, false)
})

it('Flow recoverOnce persists across service pool and hub restarts', async t => {
  const { actions, dir, probes } = await ownerHarness(t)
  const applied = await actions.applyDirect(owner, flowEnable, intent, randomUUID())
  assert.equal(applied.state, 'succeeded')
  // Simulate a process restart with a fresh FlowServicePool and FlowBridgeHub reading the same stateRoot.
  const restartedPool = new FlowServicePool(dir, async () => probes.login)
  assert.ok((restartedPool.ownerState(1)?.recoverOnceUntil ?? 0) > Date.now())
  let restartedMusicProbes = 0
  const { hub: restartedHub } = bridge(dir, true, restartedPool, {
    busyBackoffBaseMs: 0,
    verifyMusic: async () => { restartedMusicProbes++; return true },
  })
  t.after(() => restartedHub.stop())
  const { session_id: restartedSession } = await restartedHub.hello({
    credentialId: 'worker-restarted', bridgeVersion: POOL_VERSION, hostnameHash: null,
  })
  for (let i = 0; i < 3; i++) {
    const job = await restartedHub.submit('2506', null, parseFlowSubmission({ kind: 'image', model: 'nano3', prompt: 'Sky', aspect: '16:9' }))
    const wire = await restartedHub.poll(restartedSession, 0)
    assert.ok(wire)
    await restartedHub.result(job, restartedSession, { ok: false, job_nonce: wire.job_nonce, error_code: 'FLOW_STUDIO_BROWSER_BUSY' })
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(restartedMusicProbes, 1)
  assert.ok(restartedHub.bridgeOnline() && restartedHub.musicReady())
  assert.equal(restartedPool.ownerState(1)?.recoverOnceUntil, undefined)
})

it('Flow admission never partially enables, borrows another window, or overrides ACL revocation or manual stops', async t => {
  const { probes, prepare, hub, dir, audit, service } = await ownerHarness(t)
  probes.login = false
  assert.equal(await (await prepare())(), 'failed')
  assert.equal(probes.count, 0)
  probes.login = true
  probes.composer = false
  assert.equal(await (await prepare())(), 'failed')
  assert.equal(new FlowServicePool(dir).online, false)
  probes.composer = true
  probes.duringMusic = async () => { probes.admin = false }
  assert.equal(await (await prepare())(), 'failed')
  probes.admin = true
  assert.ok(!hub.bridgeOnline())
  const old = await prepare()
  await hub.configurePool(1, true)
  service.quarantine(1, 'FLOW_STUDIO_BROWSER_BUSY')
  assert.equal(await old(), 'failed')
  probes.duringMusic = async () => { await hub.configurePool(1, false) }
  assert.equal(await (await prepare())(), 'failed')
  await assert.rejects(prepare(), { code: 'CONFLICT' })
  const member = new FlowServicePool(dir).list(new Set())[0]!
  assert.equal(member.status, 'paused')
  assert.equal(member.music, false)
  assert.deepEqual(audit, [])
})

it('Flow releases once only for confirmed clean pre-submit BUSY, not uncertainty, consent or lost login', async t => {
  const { probes, prepare, hub, failJob, audit } = await ownerHarness(t)
  for (const code of ['UNCERTAIN', 'CONSENT', 'LOGIN']) {
    assert.equal(await (await prepare())(), 'succeeded')
    const count = probes.count
    await failJob(code)
    assert.equal(probes.count, count)
    assert.ok(!hub.bridgeOnline() && !hub.musicReady())
  }
  await assert.rejects(prepare(), { code: 'CONFLICT' })
  assert.equal(audit.length, 3)
})

it('Flow never revives a busy or changed workspace, even during a previously authorized recheck', async t => {
  const { probes, prepare, hub, failJob, audit } = await ownerHarness(t)
  assert.equal(await (await prepare({ ...intent, recoverOnce: false }))(), 'succeeded')
  for (let i = 0; i < 3; i++) await failJob('BUSY')
  assert.equal(hub.bridgeOnline(), false)
  assert.equal(await (await prepare())(), 'succeeded')
  probes.login = false
  for (let i = 0; i < 3; i++) await failJob('BUSY')
  assert.equal(hub.bridgeOnline(), false)
  probes.login = true
  assert.equal(await (await prepare())(), 'succeeded')
  probes.duringMusic = async () => { await hub.configurePool(1, false) }
  for (let i = 0; i < 3; i++) await failJob('BUSY')
  assert.equal(hub.poolView()?.members[0]?.status, 'paused')
  assert.equal(audit.length, 3)
})

it('Flow approval is invalidated by a manual stop from another master or by restarting the pool', async t => {
  const { probes, prepare, dir, hub, service, audit } = await ownerHarness(t)
  const other = new FlowServicePool(dir)
  assert.notEqual(service.ownerState(1)?.version, other.ownerState(1)?.version)
  probes.duringMusic = async () => { await other.configure(1, false) }
  assert.equal(await (await prepare())(), 'failed')
  assert.equal(new FlowServicePool(dir).ownerState(1)?.status, 'paused')
  assert.equal(hub.bridgeOnline(), false)
  assert.deepEqual(audit, [])
})

it('service pool requires verified login; isolates user files and bills once across account rotation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-pool-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const service = new FlowServicePool(dir, async slot => slot !== 4)
  const { hub, online, settlements } = bridge(dir, true, service)
  const old = await online()
  await assert.rejects(hub.configurePool(1, true), { code: 'FLOW_POOL_OFFLINE' })
  const { session_id: session } = await hub.hello({ credentialId: 'worker', bridgeVersion: POOL_VERSION, hostnameHash: null })
  await assert.rejects(hub.configurePool(4, true), { code: 'FLOW_LOGIN_REQUIRED' })
  assert.equal(hub.poolView()?.managed, false)
  await hub.configurePool(1, true)
  await hub.configurePool(2, true)
  assert.equal(hub.poolView()?.allUsers, true)
  const spec = parseFlowSubmission({ kind: 'image', model: 'nano3', prompt: 'Sky', aspect: '16:9', pool_slot: 4 })
  const id = await hub.submit('2506', null, spec)
  assert.equal(await hub.poll(old.session_id, 0), null)
  const first = await hub.poll(session, 0)
  assert.ok(first)
  assert.equal(first.pool_slot, 1)
  assert.equal(first.studio_browser, true)
  assert.equal(hub.poolView()?.members[0]?.busy, true)
  await hub.heartbeat(id, first.job_nonce, session)
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex')
  const sha256 = sha256Hex(bytes)
  await hub.putChunk(id, first.job_nonce, session, 0, 0, bytes, sha256)
  await hub.result(id, session, { ok: true, job_nonce: first.job_nonce, flow_project_id: 'hidden_pool_project', project_seal: sha256,
    flow_media_ids: ['hidden'], files: [{ idx: 0, bytes: bytes.length, sha256, mime: 'image/png', chunks: 1 }] })
  const firstView = await hub.view('2506', id, 0)
  assert.equal(firstView?.status, 'succeeded')
  assert.deepEqual(firstView?.flow_media_ids, [])
  assert.equal(firstView?.flow_project_id, null)
  const receiptFiles=()=>readdir(join(dir,'pool-retention-v1'))
  assert.equal((await receiptFiles()).length,1)
  assert.ok(!JSON.stringify(firstView).includes('hidden_pool_project'))
  assert.ok(await hub.fileFor('2506', id, 0))
  assert.equal(await hub.view('3', id, 0), null)
  assert.equal(await hub.fileFor('247', id, 0), null)
  const nextId = await hub.submit('3', null, spec)
  const next = await hub.poll(session, 0)
  assert.ok(next)
  assert.equal(next.pool_slot, 2)
  await hub.result(nextId, session, { ok: false, job_nonce: next.job_nonce, error_code: 'FLOW_STUDIO_BROWSER_LOGIN' })
  assert.equal((await hub.view('3', nextId, 0))?.error_code, 'FLOW_POOL_LOGIN')
  assert.equal(hub.poolView()?.members[1]?.status, 'login')
  assert.equal(await hub.poll(session, 0), null)
  const checkId = await hub.submit('247', null, spec)
  const check = await hub.poll(session, 0)
  assert.ok(check)
  await hub.result(checkId, session, { ok: false, job_nonce: check.job_nonce,
    error_code: 'FLOW_STUDIO_BROWSER_SETUP', upstream_error_code: 'private' })
  const failed = await hub.view('247', checkId, 0)
  assert.equal(failed?.error_code, 'FLOW_POOL_PREFLIGHT')
  assert.equal((await receiptFiles()).length,1)
  assert.ok(!failed?.upstream_error_code)
  assert.equal(hub.poolView()?.members[0]?.status, 'active')
  assert.equal(hub.bridgeOnline(), true)
  assert.equal(await hub.poll(session, 0), null)
  await hub.configurePool(1, false)
  assert.equal(hub.bridgeOnline(), false)
  await assert.rejects(hub.submit('247', null, spec), { code: 'FLOW_POOL_UNAVAILABLE' })
  assert.deepEqual(settlements, [id])
  await hub.stop()
  const restored = new FlowServicePool(dir)
  assert.equal(restored.managed, true)
  assert.equal(restored.online, false)
  assert.equal(restored.list(new Set())[1]?.status, 'login')
  assert.equal(bridge(dir, false).hub.poolView(), null)
  assert.equal(bridge(dir, false, restored).hub.poolView()?.managed, true)
})

const other: AdapterFactory<BuiltinAdapterDeps> = {
  adapter: 'other',
  kind: 'video',
  label: 'Other',
  models: () => [{ id: 'other-default', label: 'Other', ops: ['video.from_image'] }],
  create: () => ({
    status: () => null,
    estimateMaxCost: () => 7n,
    chargedFor: async () => 0n,
    run: async () => {
      throw new Error('not used')
    },
  }),
}

function registry(hub: FlowBridgeHub, pool?: Pool) {
  return createProviderRegistry({
    entries: [other, flowVideoAdapter, flowImageAdapter].map((f, i) => ({
      id: f.adapter,
      adapter: f.adapter,
      enabled: true,
      priority: i,
    })),
    factories: [other, flowVideoAdapter, flowImageAdapter],
    deps: { flowHub: hub, pool },
    warn: (msg) => assert.fail(msg),
  })
}

it('shares Flow controls with the workflow without treating a configured alias as a built-in take', async () => {
  const { hub, online } = bridge()
  await online()
  const providers = createProviderRegistry({
    entries: [{ id: 'office-video', adapter: 'flow-video', enabled: true, priority: 1 }],
    factories: [flowVideoAdapter],
    deps: { flowHub: hub },
    warn: (msg) => assert.fail(msg),
  })
  const models = providers.get('office-video')!.models()
  assert.deepEqual(models.map(m => [m.id, m.durationStep, m.maxEndFrameSec]), [
    ['omni-1.2-flash', undefined, 10], ['veo-lite', 2, undefined],
  ])
  assert.deepEqual(models.map(m => clipDuration(undefined, m)), [5, 6])
  assert.equal(videoLimits(models[0], true).max, 10)
  assert.equal(videoLimits({ ...models[1]!, durationStep: undefined }).step, 2)
  assert.equal(videoLimits({ ...models[1]!, durationStep: 1 }).step, 1)
  assert.equal(studioFlowChannel('office-video'), undefined)
  assert.equal(studioFlowChannel('flow-image')?.resumeOp, 'image.generate')
  assert.equal(studioFlowChannel('flow-video')?.resumeOp, 'video.from_image')
  const node: WorkflowNode = {
    id: 'v', projectId: 'p', kind: 'gen_video', label: 'clip', position: { x: 0, y: 0 },
    config: { provider: 'office-video' }, status: 'idle', stale: false, activeTakeId: null,
    outputData: null, lastError: null, progress: 0, progressLabel: '', groupId: null,
    createdAt: '', updatedAt: '',
  }
  const edges = ['image', 'image_ref'].map(port => ({
    id: port, projectId: 'p', sourceNodeId: port, sourcePort: 'image', targetNodeId: 'v', targetPort: port,
  }))
  assert.throws(() => validateVisual(node, edges, providers, user, {}, true), /不能混接/)
  assert.throws(() => validateVisual(node, edges, providers, user, {}), /不能混接/)
  for (const edge of edges) assert.doesNotThrow(() => validateVisual(node, [edge], providers, user, {}))
  for (const config of [{ provider: 'flow-video' }, { model: 'veo-lite' }, { model: 'omni-1.2-flash' }]) {
    assert.throws(() => validateVisual({ ...node, config }, edges, undefined, user, {}, true), /不能混接/)
  }
  assert.doesNotThrow(() => validateVisual(node, edges, undefined, user, {}, true))
})

it('quotes catalog image models, per-second clips and the Veo ceiling; plans use individual shot durations', async () => {
  const { hub, online } = bridge()
  await online()
  const r = registry(hub)
  const img = r.get('flow-image')!
  for (const model of ['nano3', 'nano-pro', 'nano2', 'imagen4']) {
    assert.equal(img.estimateMaxCost({ op: 'image.generate', model }), 10n)
  }
  const video = r.get('flow-video')!
  assert.equal(video.affinity(), null)
  const catalog = r.describe(user).kinds.flatMap((k) => k.providers)
  assert.deepEqual(catalog.find((p) => p.id === 'flow-video')!.models[0]!.pricing, {
    mode: 'per_second',
    creditsPerSec: 30,
    additionalRate: { afterSec: 10, creditsPerSec: 60 },
    minSec: 3,
    maxSec: 15,
  })
  for (const [sec, credits] of [
    [2, 90],
    [6.1, 210],
    [10, 300],
    [10.1, 360],
    [11, 360],
    [12, 420],
    [15, 600],
    [16, 600],
  ] as const)
    assert.equal(
      video.estimateMaxCost({ op: 'video.from_image', durationSec: sec }),
      BigInt(credits),
    )
  const plan = {
    title: 'Test',
    narration: null,
    music: null,
    bible: [],
    shots: [3, 8].map((durationSec) => ({
      title: 'Shot',
      framing: 'Wide',
      action: 'Run',
      durationSec,
    })),
  }
  const settings = {
    imageProvider: 'flow-image',
    imageModel: 'nano-pro',
    videoProvider: 'flow-video',
  }
  assert.equal(estimatePlan(plan, r, user, '16:9', settings), 20n + 330n)
  assert.equal(
    estimatePlan(plan, r, user, '16:9', { ...settings, videoModel: 'veo-lite' }),
    20n + 200n,
  )
})

it('returns the actual clamped debit and bytes, and reuses the deterministic job on replay', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-flow-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { hub, settlements, online } = bridge(dir)
  const { session_id } = await online()
  const id = deterministicFlowJobId(context.execRequestId)
  const pool = {
    async query(sql: string, params: unknown[]) {
      assert.match(sql, /FROM credit_ledger/)
      assert.deepEqual(params, ['flow_media_job', [id]])
      return { rows: [{ debited: '40' }] }
    },
  } as unknown as Pool
  const p = registry(hub, pool).get('flow-video')!
  const req = {
    op: 'video.from_image',
    model: 'veo-lite',
    prompt: 'Pan',
    durationSec: 10,
    inputs: [{ role: 'first_frame', blobSha: 'frame' }],
  } as const
  const run = () => p.run(context, { ...req, inputs: [...req.inputs] })
  const [result] = await Promise.all([
    run(),
    (async () => {
      const job = await hub.poll(session_id, 1000)
      assert.ok(job)
      assert.equal(job.job_id, id)
      assert.equal(job.mode, 'i2v')
      assert.equal(job.source_refs[0]?.role, 'initial_frame')
      assert.equal(job.duration_sec, 8)
      await hub.heartbeat(id, job.job_nonce, session_id)
      const bytes = Buffer.from('0000001866747970', 'hex')
      const sha256 = sha256Hex(bytes)
      await hub.putChunk(id, job.job_nonce, session_id, 0, 0, bytes, sha256)
      await hub.result(id, session_id, {
        ok: true,
        job_nonce: job.job_nonce,
        flow_credits: 5,
        files: [{ idx: 0, chunks: 1, mime: 'video/mp4', bytes: bytes.length, sha256 }],
      })
    })(),
  ])
  assert.deepEqual(result.outputs, [
    { bytes: Buffer.from('0000001866747970', 'hex'), mime: 'video/mp4', durationMs: 8000 },
  ])
  assert.equal(result.costCredits, 40n)
  assert.equal(result.charged, true)
  assert.deepEqual(result.providerRef, { table: 'flow_media_jobs', id })
  const replay = await run()
  assert.equal(replay.charged, false)
  assert.equal(replay.costCredits, await p.chargedFor(context.userId, context.execRequestId))
  assert.deepEqual(settlements, [id])
})

it('an online bridge with an inaccessible Flow editor is not a billable image or a model failure', async () => {
  const { hub, settlements, online } = bridge()
  const { session_id } = await online()
  const image = registry(hub).get('flow-image')!
  const code = 'FLOW_CLI_EXIT_31'
  const failure = assert.rejects(
    image.run(context, { op: 'image.generate', model: 'nano3', prompt: 'Blue sky' }),
    { code, retryable: false },
  )
  const job = await hub.poll(session_id, 1000)
  assert.ok(job)
  await hub.result(job.job_id, session_id, { ok: false, job_nonce: job.job_nonce, error_code: code })
  await failure
  assert.deepEqual(settlements, [])
  assert.equal(pausesProvider(code), true)
  assert.match(providerPauseMessage(code), /编辑器.*登录.*暂停/)
  assert.match(flowCandidateFailure(code), /编辑器.*原镜头未改动/)
  assert.doesNotMatch(flowCandidateFailure(code), /暂停/)
  assert.match(flowCandidateFailure('FLOW_CLI_EXIT_3'), /重新登录/)
  assert.match(flowCandidateFailure('FLOW_CLI_EXIT_46'), /本人/)
  assert.match(providerPauseMessage('FLOW_CLI_EXIT_23'), /避免重复提交/)
  assert.equal(pausesProvider('FLOW_CLI_EXIT_17'), false)
})

it('exposes an offline bridge as retryable and a disallowed account as disabled', async () => {
  const p = registry(bridge().hub).get('flow-image')!
  assert.deepEqual(p.status(user), { state: 'offline', reason: 'BRIDGE_OFFLINE' })
  assert.deepEqual(p.status({ id: '99' }), { state: 'disabled', reason: 'NOT_ALLOWED_FOR_USER' })
  await assert.rejects(p.run(context, { op: 'image.generate', prompt: 'Draw' }), {
    code: 'FLOW_BRIDGE_OFFLINE',
    retryable: true,
  })
})

it('a pinned Flow subscription cannot fail over to a paid provider or reserve its price', async () => {
  const { hub, online } = bridge()
  await online()
  const providers = registry(hub)
  const result = await dispatchRequest(
    { query: () => assert.fail('no reservation or queue insert') } as unknown as PoolClient,
    { providers, pool: {} as Pool },
    { id:'project',userId:user.id,settings:{videoProvider:'flow-video',videoModel:'veo-lite'} },
    { ownerKind:'shot_video',ownerId:'shot',op:'video.from_image',exclude:['flow-video'] },
    { op:'video.from_image',durationSec:6 },
  )
  assert.equal(result, 'no_provider')
  await hub.stop()
})

it('freezes and reserves the selected model, or the compatible fallback default in auto mode', async () => {
  const { hub, online } = bridge()
  await online()
  const providers = registry(hub)
  const d = { ownerKind: 'shot_video', ownerId: 'shot', op: 'video.from_image' } as const
  for (const fallback of [false, true]) {
    const expected = fallback ? ['other', 'other-default', '7'] : ['flow-video', 'veo-lite', '100']
    let queued = false
    const client = {
      async query(sql: string, args: unknown[]) {
        if (sql.includes('SET reserved_credits')) assert.equal(args[1], expected[2])
        if (sql.includes('INSERT INTO studio_takes'))
          assert.deepEqual(args.slice(5, 7), expected.slice(0, 2))
        if (sql.includes('INSERT INTO studio_tasks')) {
          const task = JSON.parse(String(args[3]))
          assert.deepEqual([task.providerId, task.request.model, args[8]], expected)
          queued = true
        }
        return { rows: [{ next: 1 }], rowCount: 1 }
      },
    } as unknown as PoolClient
    const settings = fallback ? {} : { videoProvider: 'flow-video', videoModel: 'veo-lite' }
    assert.equal(
      await dispatchRequest(
        client,
        { providers, pool: {} as Pool },
        { id: 'project', userId: user.id, settings },
        { ...d, exclude: fallback ? ['flow-video'] : [] },
        { op: d.op, durationSec: 5, ...(fallback ? { model: 'veo-lite' } : {}) },
      ),
      'queued',
    )
    assert.ok(queued)
  }
})

it('binds whitelisted POST/PATCH selections, distinguishing omission from an explicit clear', async () => {
  const jwtSecret = randomBytes(32)
  const { token } = await signAccess({ sub: user.id, role: 'user' }, jwtSecret)
  const id = randomUUID()
  const writes: unknown[] = []
  const store = new StudioStore({
    connect: async () => ({
      release() {},
      async query(sql: string, args: unknown[]) {
        if (sql.includes('INSERT INTO studio_projects')) writes.push(JSON.parse(String(args[8])))
        if (sql.includes('UPDATE studio_projects SET'))
          writes.push([args[8], JSON.parse(String(args[9]))])
        return { rows: [{ id, n: '0', status: 'draft', rev: 1, spent: '0', reserved: '0' }] }
      },
    }),
  } as unknown as Pool)
  const send = async (method: 'PATCH' | 'POST', body: unknown) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method,
      url: `/api/studio/projects${method === 'PATCH' ? `/${id}` : ''}`,
      headers: { authorization: `Bearer ${token}` },
    })
    await dispatchStudioRoute(
      req as unknown as IncomingMessage,
      { setHeader() {}, end() {} } as unknown as ServerResponse,
      {} as never,
      {
        jwtSecret,
        studio: { store, blobs: {} as never, access: { enabled: true, allows: () => true } },
      },
    )
  }
  const selections = {
    imageProvider: 'flow-image',
    imageModel: 'nano-pro',
    videoProvider: 'flow-video',
    videoModel: 'veo-lite',
  }
  await send('POST', { settings: { ...selections, resumeTo: 'running' } })
  await send('PATCH', { expectedRev: 1, imageModel: 'nano3', settings: { videoModel: null } })
  await assert.rejects(send('PATCH', { expectedRev: 1, settings: { videoProvider: [] } }), {
    code: 'BAD_REQUEST',
  })
  assert.deepEqual(writes, [selections, [['videoModel'], { imageModel: 'nano3' }]])
})

const direct = {
  requestId: randomUUID(),
  mode: 'i2v',
  model: 'omni-1.2-flash',
  durationSec: 5,
  aspect: '9:16',
  prompt: 'pull back',
  maxCredits: 150,
  targetShotId: randomUUID(),
  sources: [{ assetId: randomUUID() }, { takeId: randomUUID() }],
}

it('validates all five Flow modes, exact CLI durations and source bounds before a job exists', () => {
  const refs = Array.from({ length: 7 }, () => ({ assetId: randomUUID() }))
  const image = {
    ...direct,
    mode: 't2i',
    model: 'nano2',
    aspect: '4:3',
    durationSec: undefined,
    sources: [],
  }
  const veo = { ...direct, mode: 'r2v', model: 'veo-lite', durationSec: 6 }
  for (const body of [
    direct,
    image,
    { ...image, model: 'imagen4' },
    { ...image, model: 'imagen4', mode: 'i2i', sources: refs.slice(0, 3) },
    { ...image, model: 'nano-pro', mode: 'i2i', sources: refs },
    { ...direct, mode: 't2v', durationSec: 15, sources: [] },
    { ...direct, mode: 'r2v', sources: refs },
    { ...veo, sources: refs.slice(0, 3) },
  ]) {
    const parsed = parseStudioFlow(body)
    assert.equal(parsed.input.mode, body.mode)
    assert.equal(parsed.providerId, body.mode.endsWith('v') ? 'flow-video' : 'flow-image')
  }
  for (const body of [
    { ...direct, durationSec: 11 },
    { ...direct, aspect: '1:1' },
    { ...direct, sources: [] },
    { ...direct, mode: 't2v' },
    { ...direct, model: 'nano3' },
    { ...direct, prompt: '   ' },
    { ...direct, sources: [{ blobSha: 'untrusted' }] },
    { ...direct, sources: [{ assetId: randomUUID(), takeId: randomUUID() }] },
    { ...direct, mode: 'r2v', sources: [...refs, ...refs] },
    { ...veo, durationSec: 5 },
    { ...veo, sources: refs.slice(0, 4) },
    { ...image, mode: 'i2i' },
    { ...image, model: 'imagen4', mode: 'i2i', sources: refs.slice(0, 4) },
    { ...direct, requestId: 'not-an-id' },
    { ...direct, maxCredits: -1 },
  ]) {
    assert.throws(() => parseStudioFlow(body), { code: 'STUDIO_FLOW_INPUT' })
  }
})

it('pins model, ordered frames, tenant, reservation accounting and request identity without budget_credits blocking', async () => {
  const { hub, online } = bridge()
  await online()
  const project = randomUUID()
  const clientQueries: string[] = []
  const queued: unknown[][] = []
  const [a, b] = direct.sources
  let saved: { id: string; flow: unknown } | undefined
  let pendingSaved: { id: string; flow: unknown } | undefined
  let missing = true
  // Project budget_credits (10) is well below the 150-credit estimate; dispatch must still proceed.
  const projectLedger = { budgetCredits: 10n, spentCredits: 50n, reservedCredits: 0n }
  const pool = {
    connect: async () => ({
      release() {},
      async query(sql: string, args: unknown[] = []) {
        clientQueries.push(sql)
        if (sql === 'ROLLBACK') {
          pendingSaved = undefined
          return { rowCount: 0, rows: [] }
        }
        if (sql === 'COMMIT') {
          if (pendingSaved) saved = pendingSaved
          pendingSaved = undefined
          return { rowCount: 0, rows: [] }
        }
        if (sql.includes('FROM studio_projects')) {
          assert.deepEqual(args, [project, user.id])
          return { rows: [{ status: 'running', budget_credits: '10', spent_credits: '50' }] }
        }
        if (sql.includes('AS same')) {
          assert.deepEqual(args.slice(0, 3), [project, user.id, direct.requestId])
          return {
            rows: saved ? [{ id: saved.id, same: JSON.stringify(saved.flow) === args[3] }] : [],
          }
        }
        if (sql.includes('FROM studio_shots')) {
          assert.deepEqual(args, [direct.targetShotId, project])
          return { rowCount: 1 }
        }
        if (sql.includes('FROM studio_tasks')) {
          assert.equal(args[1], 'gen_video')
          return { rowCount: 0 }
        }
        if (sql.includes('JOIN studio_blobs')) {
          assert.deepEqual(args, [project, user.id, [a.assetId], [b.takeId]])
          const frame = { mime: 'image/png', bytes: '12' }
          return {
            rows: missing
              ? []
              : [
                  { ...frame, ref: `t:${b.takeId}`, sha: 'last' },
                  { ...frame, ref: `a:${a.assetId}`, sha: 'first' },
                ],
          }
        }
        if (sql.includes('INSERT INTO studio_assets'))
          pendingSaved = { id: String(args[0]), flow: JSON.parse(String(args[4])).flow }
        if (sql.includes('SET reserved_credits')) {
          assert.deepEqual(args, [project, '150'])
          assert.ok(!sql.includes('budget_credits'))
          const est = BigInt(String(args[1]))
          if (
            sql.includes('budget_credits') &&
            projectLedger.spentCredits + projectLedger.reservedCredits + est > projectLedger.budgetCredits
          ) {
            return { rowCount: 0 }
          }
          projectLedger.reservedCredits += est
          return { rowCount: 1, rows: [{ id: project }] }
        }
        if (sql.includes('INSERT INTO studio_tasks')) queued.push(args)
        return { rows: [{ next: 1 }], rowCount: 1 }
      },
    }),
  } as unknown as Pool
  const api = makeOrchestratorApi(pool, () => {}, { pool, providers: registry(hub) })
  const send = (over = {}) => api.generateFlow(user.id, project, { ...direct, ...over })
  await assert.rejects(send(), { code: 'STUDIO_FLOW_GONE' })
  missing = false
  await assert.rejects(send({ maxCredits: 149 }), { code: 'STUDIO_FLOW_PRICE_CHANGED' })
  assert.equal(clientQueries.filter((q) => q === 'ROLLBACK').length, 2)
  assert.equal(queued.length, 0)
  const result = await send()
  assert.equal(result.assetId, saved?.id)
  assert.equal(projectLedger.reservedCredits, 150n)
  assert.deepEqual(await send(), result)
  await assert.rejects(send({ prompt: 'different' }), { code: 'STUDIO_FLOW_CONFLICT' })
  assert.equal(queued.length, 1)
  const task = JSON.parse(String(queued[0][3]))
  assert.deepEqual(
    [task.ownerKind, task.ownerId, task.providerId, task.request.model, queued[0][8]],
    ['bible', result.assetId, 'flow-video', 'omni-1.2-flash', '150'],
  )
  assert.deepEqual(task.request.inputs, [
    { role: 'first_frame', blobSha: 'first' },
    { role: 'last_frame', blobSha: 'last' },
  ])
  assert.deepEqual(task.request.flow, { mode: 'i2v', aspect: '9:16' })
  assert.ok(!clientQueries.some((q) => q.includes('UPDATE studio_shots')))
})

it('applies a Flow result to the explicitly chosen shot, links its blob, never rebills on retry', async () => {
  const project = randomUUID()
  const shotId = randomUUID()
  const assetId = randomUUID()
  for (const video of [true, false]) {
    let linked = false
    let copied = ''
    let current = true
    let picks = 0
    const pool = {
      connect: async () => ({
        release() {},
        async query(sql: string, args: unknown[] = []) {
          if (sql.includes('FROM studio_projects')) return { rows: [{ status: 'running' }] }
          if (sql.includes('FROM studio_shots WHERE id=$1')) {
            assert.deepEqual(args, [shotId, project])
            return { rowCount: 1 }
          }
          if (sql.includes("meta->>'flowAssetId'"))
            return { rows: copied ? [{ id: copied, current }] : [] }
          if (sql.includes('FROM studio_assets a JOIN studio_takes')) {
            assert.deepEqual(args, [assetId, user.id, project])
            return { rows: [{ id: 'original', blob_sha: 'a'.repeat(64), video }] }
          }
          if (sql.includes('INSERT INTO studio_blob_refs')) {
            linked = true
            return { rowCount: 1 }
          }
          if (sql.includes('INSERT INTO studio_takes')) {
            assert.ok(linked)
            assert.deepEqual(args.slice(1), [
              video ? 'shot_video' : 'shot_frame',
              shotId,
              assetId,
              'original',
              project,
            ])
            copied = String(args[0])
          }
          if (sql.includes('JOIN studio_projects p'))
            return {
              rows: [
                {
                  status: 'succeeded',
                  pstatus: 'running',
                  blob_sha: 'a'.repeat(64),
                  project_id: project,
                  owner_id: shotId,
                  owner_kind: video ? 'shot_video' : 'shot_frame',
                },
              ],
            }
          if (sql.includes('UPDATE studio_shots')) {
            assert.deepEqual(args, [shotId, copied])
            assert.ok(sql.includes(video ? "status = 'ready'" : "status = 'generating'"))
            picks++
          }
          assert.ok(
            !sql.includes('SET reserved_credits') && !sql.includes('INSERT INTO studio_tasks'),
          )
          return { rowCount: 1, rows: [] }
        },
      }),
    } as unknown as Pool
    const api = makeOrchestratorApi(pool, () => {})
    for (let i = 0; i < 2; i++) {
      const r = await api.applyFlow(user.id, project, { assetId, shotId })
      assert.equal(r.takeId, copied)
    }
    current = false
    await assert.rejects(api.applyFlow(user.id, project, { assetId, shotId }), {
      code: 'STUDIO_FLOW_IN_HISTORY',
    })
    assert.equal(picks, 1)
  }
})

it('music requires independent opt-in, isolates the browser lock and cannot disable video on failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-music-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pool = new FlowServicePool(dir, async () => true)
  const { hub } = bridge(dir, true, pool)
  assert.equal(hub.musicReady(), undefined)
  const { session_id: session } = await hub.hello({ credentialId: 'worker', bridgeVersion: POOL_VERSION, hostnameHash: null })
  await hub.configurePool(1, true)
  assert.equal(hub.musicReady(), false)
  await assert.rejects(hub.configureMusic(1, true, async () => false))
  assert.equal(hub.bridgeOnline(), true)
  await hub.configureMusic(1, true, async () => true)
  assert.equal(new FlowServicePool(dir).musicOnline, true)
  await assert.rejects(
    hub.withMusic('52', async (slot) => {
      assert.equal(slot, 1)
      assert.equal(pool.pick(new Set()), 1)
      assert.equal(hub.poolView()?.members[0]?.busy, false)
      assert.equal(hub.poolView()?.members[0]?.musicBusy, true)
      const spec = parseFlowSubmission({kind:'image',model:'nano3',prompt:'Sky',aspect:'16:9'})
      const id=await hub.submit('2506',null,spec)
      const next=await hub.poll(session,50)
      assert.ok(next)
      assert.equal(next.pool_slot,1)
      assert.equal(next.job_id,id)
      await hub.result(id,session,{ok:false, job_nonce:next.job_nonce})
      await assert.rejects(hub.withMusic('53', async () => assert.fail('slot shared')))
      throw Error('uncertain')
    }),
    /uncertain/,
  )
  assert.equal(hub.musicReady(), false)
  assert.equal(new FlowServicePool(dir).musicOnline, false)
  assert.equal(pool.pick(new Set()), 1)
  assert.equal(hub.bridgeOnline(), true)
  await hub.configureMusic(1, true, async () => true)
  await hub.configurePool(1, false)
  await hub.configurePool(1, true)
  assert.equal(hub.musicReady(), false)
  await hub.stop()
})

it('removes shared account tags and rejects empty or non-audio browser downloads', async () => {
  const { stripMusicTags } = await import('../../flow/music.js')
  const frame = Buffer.from([255, 251, 144, 0, 10, 11, 12])
  const tagged = Buffer.concat([
    Buffer.from('ID3'), Buffer.from([4,0,0,0,0,0,6]), Buffer.from('artist'),
    frame, Buffer.from('TAG'), Buffer.alloc(125),
  ])
  assert.deepEqual(stripMusicTags(tagged), frame)
  assert.throws(() => stripMusicTags(Buffer.from('<html>')))
  assert.throws(() => stripMusicTags(tagged.subarray(0,15)))
})

// OCV5-1590: refine OCV5-1520. Transport/admission errors can be transient;
// a durable terminal result is not, even if the error category sounds transient.
it('OCV5-1590: durable Flow failure never loops or creates a second paid identity', async () => {
  for (const code of [
    'FLOW_POOL_BUSY',
    'FLOW_POOL_PREFLIGHT',
    'FLOW_POOL_RESUME_TIMEOUT',
    'FLOW_POOL_UNAVAILABLE',
    'FLOW_TIMEOUT',
    'FLOW_STUDIO_BROWSER_BUSY',
  ]) {
    const { hub, online } = bridge()
    const { session_id } = await online()
    const image = registry(hub).get('flow-image')!
    const runP = assert.rejects(
      image.run(context, { op: 'image.generate', model: 'nano3', prompt: 'Blue sky' }),
      { code, retryable: false },
    )
    const job = await hub.poll(session_id, 1000)
    assert.ok(job)
    await hub.result(job.job_id, session_id, { ok: false, job_nonce: job.job_nonce, error_code: code })
    await runP
    await assert.rejects(
      image.run(context, { op: 'image.generate', model: 'nano3', prompt: 'Blue sky' }),
      { code, retryable: false },
    )
    assert.equal(await hub.poll(session_id, 0), null)
    await hub.stop()
  }
})

it('OCV5-1681: pooled preflight exposes only known quote reasons, without retries or billing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-quotes-'))
  const { hub, settlements } = bridge(dir, false, new FlowServicePool(dir, async () => true))
  t.after(async () => { await hub.stop(); await rm(dir, { recursive: true, force: true }) })
  const { session_id } = await hub.hello({ credentialId: 'worker', bridgeVersion: POOL_VERSION, hostnameHash: null })
  await hub.configurePool(1, true)
  const video = registry(hub).get('flow-video')!
  const request = { op: 'video.from_text', model: 'omni-1.2-flash', prompt: 'Pollen', durationSec: 15, aspect: '16:9' } as const
  // A queued request with the old reservation must not silently submit at a higher price.
  await assert.rejects(video.run({ ...context, maxCostCredits: 450n }, request), { code: 'RESERVATION_TOO_SMALL' })
  assert.equal(await hub.poll(session_id, 0), null)
  for (const [upstream, code, text] of [
    ['QUOTE_UNREADABLE', 'FLOW_POOL_QUOTE_UNREADABLE', '未能读取'],
    ['QUOTE_OVER_CAP', 'FLOW_POOL_QUOTE_OVER_CAP', '超过'],
    ['QUOTE_CHANGED', 'FLOW_POOL_QUOTE_CHANGED', '发生变化'],
    ['RESUME_TIMEOUT', 'FLOW_POOL_RESUME_TIMEOUT', '启动或恢复超时'],
    ['CHECK_ASPECT', 'FLOW_POOL_CHECK_ASPECT', '核对画幅'],
    ['CHECK_FRAME_BINDING', 'FLOW_POOL_CHECK_FRAME_BINDING', '首尾帧绑定'],
    ['CHECK_ASPECT: private', 'FLOW_POOL_PREFLIGHT', '提交前检查'],
    ['QUOTE_CHANGED: private', 'FLOW_POOL_PREFLIGHT', '提交前检查'],
  ] as const) {
    const ctx = { ...context, execRequestId: randomUUID(), maxCostCredits: 600n }
    const run = () => assert.rejects(video.run(ctx, request), { code, retryable: false })
    const pending = run()
    const job = await hub.poll(session_id, 1000)
    assert.ok(job)
    assert.equal(job.max_flow_credits, 60)
    await hub.result(job.job_id, session_id, {
      ok: false, job_nonce: job.job_nonce, error_code: 'FLOW_STUDIO_BROWSER_SETUP',
      upstream_error_code: upstream, flow_project_id: 'private_project', flow_media_ids: ['private_media'],
      ...(upstream === 'QUOTE_UNREADABLE' ? { empty_seal: 'a'.repeat(64) } : {}),
    })
    await pending
    await run()
    const view = await hub.view(user.id, job.job_id, 0)
    assert.equal(view?.error_code, code)
    assert.equal(view?.upstream_error_code, null)
    assert.doesNotMatch(JSON.stringify(view), /private/)
    assert.equal(pausesProvider(code), true)
    assert.ok(providerPauseMessage(code).includes(text))
    assert.match(flowCandidateFailure(code), /未提交生成/)
    assert.equal(await hub.poll(session_id, 0), null)
    assert.equal(hub.poolView()?.members[0]?.status, 'active')
  }
  assert.deepEqual(settlements, [])
  assert.equal((await readdir(join(dir, 'pool-retention-v1'))).length, 1)
})

it('OCV5-1590: waiting for an unassigned slot is not a terminal job or a running generation', async (t) => {
  const { hub, online } = bridge()
  t.after(() => hub.stop())
  const { session_id } = await online()
  const image = registry(hub).get('flow-image')!
  const request = { op: 'image.generate', model: 'nano3', prompt: 'Sky' } as const
  const signals: boolean[] = []
  let markQueued!: () => void
  let markRunning!: () => void
  const queued = new Promise<void>(resolve => { markQueued = resolve })
  const running = new Promise<void>(resolve => { markRunning = resolve })
  const run = assert.rejects(image.run({
    ...context,
    onQueueChange: async waiting => {
      signals.push(waiting)
      if (waiting) markQueued()
      else markRunning()
    },
  }, request), { code: 'FLOW_POOL_PREFLIGHT', retryable: false })
  await queued
  await assert.rejects(image.run({ ...context, execRequestId: 'studio:another' }, request),
    { code: 'FLOW_QUEUE_FULL', retryable: true })
  const job = await hub.poll(session_id, 1000)
  assert.ok(job)
  await running
  await hub.result(job.job_id, session_id, { ok: false, job_nonce: job.job_nonce, error_code: 'FLOW_POOL_PREFLIGHT' })
  await run
  assert.deepEqual(signals, [true, false])
})

it('OCV5-1590: BUSY rotates once before submission, fences the prior nonce and settles exactly once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-busy-'))
  const service = new FlowServicePool(dir, async () => true)
  const { hub, settlements } = bridge(dir, false, service)
  t.after(async () => { await hub.stop(); await rm(dir, { recursive: true, force: true }) })
  const { session_id: session } = await hub.hello({ credentialId: 'worker', bridgeVersion: POOL_VERSION, hostnameHash: null })
  await hub.configurePool(1, true)
  await hub.configurePool(2, true)
  const spec = parseFlowSubmission({ kind: 'image', model: 'nano3', prompt: 'Sky', aspect: '16:9' })
  const id = await hub.submit('247', null, spec)
  const first = await hub.poll(session, 0)
  assert.ok(first)
  await hub.heartbeat(id, first.job_nonce, session)
  await hub.result(id, session, { ok: false, job_nonce: first.job_nonce, error_code: 'FLOW_STUDIO_BROWSER_BUSY' })
  // A single transient pre-submit BUSY backs off slot 1 without quarantining it into review,
  // while immediately rotating the job to healthy slot 2.
  assert.equal(hub.poolView()?.members[0]?.status, 'active')
  const next = await hub.poll(session, 0)
  assert.ok(next)
  assert.equal(next.job_id, id)
  assert.equal(next.pool_slot, 2)
  assert.notEqual(next.job_nonce, first.job_nonce)
  assert.throws(() => hub.requireAssignment(id, first.job_nonce, session), { code: 'JOB_GONE' })
  await hub.heartbeat(id, next.job_nonce, session)
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex')
  const sha256 = sha256Hex(bytes)
  await hub.putChunk(id, next.job_nonce, session, 0, 0, bytes, sha256)
  await hub.result(id, session, { ok: true, job_nonce: next.job_nonce,
    files: [{ idx: 0, bytes: bytes.length, sha256, mime: 'image/png', chunks: 1 }] })
  assert.equal((await hub.view('247', id, 0))?.status, 'succeeded')
  assert.deepEqual(settlements, [id])
  assert.equal(await hub.poll(session, 0), null)
})

it('OCV5-1590: sole slot transient BUSY backs off without quarantining; persistent BUSY holds queued work for verification', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-grace-'))
  const service = new FlowServicePool(dir, async () => true)
  const { hub, settlements } = bridge(dir, false, service, { busyBackoffBaseMs: 60_000 })
  t.after(async () => { await hub.stop(); await rm(dir, { recursive: true, force: true }) })
  const { session_id: session } = await hub.hello({ credentialId: 'worker', bridgeVersion: POOL_VERSION, hostnameHash: null })
  await hub.configurePool(1, true)
  const spec = parseFlowSubmission({ kind: 'image', model: 'nano3', prompt: 'Sky', aspect: '16:9' })
  const id = await hub.submit('247', null, spec)
  const second = await hub.submit('3', null, spec)
  const first = await hub.poll(session, 0)
  assert.ok(first)
  await hub.result(id, session, { ok: false, job_nonce: first.job_nonce, error_code: 'FLOW_STUDIO_BROWSER_BUSY' })
  await hub.tick()
  assert.equal((await hub.view('247', id, 0))?.error_code, 'FLOW_POOL_BUSY')
  assert.equal((await hub.view('3', second, 0))?.status, 'queued')
  // Single transient BUSY keeps the slot active (with music intact) while holding queued work during backoff.
  assert.equal(hub.bridgeOnline(), true)
  assert.equal(await hub.poll(session, 0), null)
  // Re-enabling/configuring clears backoff and dispatches queued work.
  await hub.configurePool(1, true)
  const next = await hub.poll(session, 0)
  assert.equal(next?.job_id, second)
  await hub.configurePool(2, true)
  await hub.result(second, session, { ok: false, job_nonce: next!.job_nonce, error_code: 'FLOW_STUDIO_BROWSER_UNCERTAIN' })
  assert.equal((await hub.view('3', second, 0))?.error_code, 'FLOW_POOL_UNCERTAIN')
  assert.equal(await hub.poll(session, 0), null)
  assert.deepEqual(settlements, [])
})

it('OCV5-1659 (P1-1): gen_image accepts 4:3/3:4, clipDuration smartly aligns reasonable durations, and unpinned nodes fall back when project default lacks sub-op', async () => {
  const { hub, online } = bridge()
  await online()
  const t2iOnly: AdapterFactory<BuiltinAdapterDeps> = {
    adapter: 't2i-only',
    kind: 'image',
    label: 'T2I Only',
    models: () => [{ id: 't2i-v1', label: 'T2I v1', ops: ['image.generate'], isDefault: true }],
    create: () => ({
      status: () => null,
      estimateMaxCost: () => 5n,
      chargedFor: async () => 0n,
      run: async () => { throw new Error('unused') },
    }),
  }
  const providers = createProviderRegistry({
    entries: [
      { id: 't2i-only', adapter: 't2i-only', enabled: true, priority: 0 },
      { id: 'flow-image', adapter: 'flow-image', enabled: true, priority: 1 },
      { id: 'flow-video', adapter: 'flow-video', enabled: true, priority: 1 },
      { id: 'other', adapter: 'other', enabled: true, priority: 2 },
    ],
    factories: [t2iOnly, flowImageAdapter, flowVideoAdapter, other],
    deps: { flowHub: hub },
    warn: (msg) => assert.fail(msg),
  })
  const videoModels = providers.get('flow-video')!.models()
  const omni = videoModels.find((m) => m.id === 'omni-1.2-flash')!
  const veo = videoModels.find((m) => m.id === 'veo-lite')!

  // 1. clipDuration smart alignment within reasonable bounds, hard 400 on invalid / clearly out-of-range
  assert.equal(clipDuration(4.5, omni), 5)
  assert.equal(clipDuration(5, veo), 6)
  assert.equal(clipDuration(4.5, veo), 6)
  assert.equal(clipDuration(7, veo), 8)
  assert.equal(clipDuration(12, omni, true), 10)
  for (const bad of [0, -1, 'abc', 999, 17]) {
    assert.throws(() => clipDuration(bad, omni), { code: 'INVALID_INPUT', status: 400 })
  }
  for (const bad of [0, -1, 11, 999]) {
    assert.throws(() => clipDuration(bad, veo), { code: 'INVALID_INPUT', status: 400 })
  }

  // 2. gen_image accepts 4:3 / 3:4; Flow video stays 16:9 / 9:16; non-Flow video stays 16:9 / 9:16 / 1:1
  const baseNode = (kind: 'gen_image' | 'gen_video', config: Record<string, unknown>): WorkflowNode => ({
    id: 'n1', projectId: 'p', kind, label: 'node', position: { x: 0, y: 0 }, config,
    status: 'idle', stale: false, activeTakeId: null, outputData: null, lastError: null,
    progress: 0, progressLabel: '', groupId: null, createdAt: '', updatedAt: '',
  })
  for (const aspect of ['16:9', '9:16', '1:1', '4:3', '3:4']) {
    assert.doesNotThrow(() => validateVisual(baseNode('gen_image', { aspect }), [], providers, user, {}))
  }
  assert.throws(() => validateVisual(baseNode('gen_image', { aspect: '21:9' }), [], providers, user, {}), /图片画幅仅支持/)
  assert.throws(
    () => validateVisual(baseNode('gen_video', { provider: 'flow-video', aspect: '1:1' }), [], providers, user, {}),
    /Flow 视频仅支持 16:9 或 9:16/,
  )
  const editEdges = [{
    id: 'e1', projectId: 'p', sourceNodeId: 'src', sourcePort: 'image', targetNodeId: 'n1', targetPort: 'image',
  }]
  assert.doesNotThrow(
    () => validateVisual(baseNode('gen_video', { provider: 'other', aspect: '1:1' }), editEdges, providers, user, {}),
  )
  assert.throws(
    () => validateVisual(baseNode('gen_video', { provider: 'other', aspect: '4:3' }), editEdges, providers, user, {}),
    /画幅仅支持 16:9、9:16 或 1:1/,
  )

  // 3. Unpinned node falls back when project default doesn't support sub-op (image.edit); explicit node pin still rejects 400
  const projectDefaults = { imageProvider: 't2i-only', imageModel: 't2i-v1' }
  const pickedFallback = pickVisual(providers, user, 'image.edit', projectDefaults, {})
  assert.equal(pickedFallback?.provider.id, 'flow-image')
  assert.doesNotThrow(() =>
    validateVisual(baseNode('gen_image', { mode: 'i2i', aspect: '4:3' }), editEdges, providers, user, projectDefaults),
  )
  assert.throws(
    () =>
      validateVisual(
        baseNode('gen_image', { mode: 'i2i', provider: 't2i-only', model: 't2i-v1' }),
        editEdges,
        providers,
        user,
        projectDefaults,
      ),
    /指定模型不可用或不支持 image\.edit/,
  )
  await hub.stop()
})

it('pooled Studio Flow adapter applies slot-aware backpressure per active pool slot without blocking multi-slot scale-out', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-slot-bp-'))
  const service = new FlowServicePool(dir, async () => true)
  const { hub } = bridge(dir, false, service, { concurrency: 4, userInflightMax: 24, queueMax: 60 })
  t.after(async () => {
    await hub.stop()
    await rm(dir, { recursive: true, force: true })
  })
  const { session_id: session } = await hub.hello({
    credentialId: 'worker',
    bridgeVersion: POOL_VERSION,
    hostnameHash: null,
    maxConcurrency: 4,
  })
  await hub.configurePool(1, true)
  const image = registry(hub).get('flow-image')!
  const req = { op: 'image.generate', model: 'nano3', prompt: 'Sakura avenue' } as const

  // Even with high hub userInflightMax (24), with 1 active pool slot the 1st Studio submission
  // dispatches to slot 1 while a 2nd concurrent submission for the same user immediately receives
  // retryable FLOW_QUEUE_FULL instead of piling up in hub.queue and burning task/queue timeouts.
  const firstRun = image.run({ ...context, execRequestId: 'studio:slot-bp-1' }, req)
  let job1 = await hub.poll(session, 500)
  for (let i = 0; i < 10 && !job1; i++) job1 = await hub.poll(session, 100)
  assert.ok(job1)
  assert.equal(job1.pool_slot, 1)
  assert.deepEqual(hub.pooledAdmission(user.id), { pooled: true, activeSlots: 1, userOpen: 1 })

  await assert.rejects(
    image.run({ ...context, execRequestId: 'studio:slot-bp-2' }, req),
    { code: 'FLOW_QUEUE_FULL', retryable: true },
  )
  assert.equal(hub.poolView()?.queued, 0)

  // Activating a 2nd pool slot immediately raises the user's concurrent Studio admission cap to 2.
  await hub.configurePool(2, true)
  assert.deepEqual(hub.pooledAdmission(user.id), { pooled: true, activeSlots: 2, userOpen: 1 })
  const secondRun = image.run({ ...context, execRequestId: 'studio:slot-bp-2' }, req)
  let job2 = await hub.poll(session, 500)
  for (let i = 0; i < 10 && !job2; i++) job2 = await hub.poll(session, 100)
  assert.ok(job2)
  assert.equal(job2.pool_slot, 2)

  // Settle both cleanly.
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const sha = sha256Hex(png)
  for (const job of [job1, job2]) {
    await hub.heartbeat(job.job_id, job.job_nonce, session)
    await hub.putChunk(job.job_id, job.job_nonce, session, 0, 0, png, sha)
    await hub.result(job.job_id, session, {
      ok: true,
      job_nonce: job.job_nonce,
      files: [{ idx: 0, bytes: png.length, sha256: sha, mime: 'image/png', chunks: 1 }],
    })
  }
  const [out1, out2] = await Promise.all([firstRun, secondRun])
  assert.equal(out1.outputs.length, 1)
  assert.equal(out2.outputs.length, 1)
})
