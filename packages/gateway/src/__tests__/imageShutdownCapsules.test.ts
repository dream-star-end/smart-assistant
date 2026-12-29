import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { GatewayLifecycleHost } from '../gatewayLifecycle.js'
import type { AgentSession } from '../sessionTypes.js'

// Isolate storage before loading the real session manager and shutdown path.
const root = mkdtempSync(join(tmpdir(), 'image-capsules-'))
const old = new Map(['HOME', 'OPENCLAUDE_HOME', 'CLAUDE_CONFIG_DIR', 'OC_SELFHOST_ENGINE_LOCAL_TURNS']
  .map(key => [key, process.env[key]] as const))
process.env.HOME = root
process.env.OPENCLAUDE_HOME = join(root, 'data')
process.env.CLAUDE_CONFIG_DIR = join(root, 'ccb')
const projects = join(root, 'ccb', 'projects', 'shared')
mkdirSync(projects, { recursive: true })
mkdirSync(join(root, 'data'))
after(() => {
  for (const [key, value] of old) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

const { SessionManager } = await import('../sessionManager.js')
const { bindTurnLifecycle } = await import('../turnHost.js')
const { _doShutdown } = await import('../gatewayLifecycle.js')
const { RuntimeRecycleDrainCoordinator } = await import('../runtimeRecycleDrain.js')
const { CcbAdapter } = await import('../engine/ccbAdapter.js')
const { AuthorityStateRuntime } = await import('../turnAuthorityRuntime.js')
const { EngineCapsuleRuntime } = await import('../turnCapsuleRuntime.js')
const { InMemoryArtifactBlobStore, InMemorySessionAuthorityStore } = await import('../storageSeam/index.js')

for (const mode of ['local', 'legacy', 'unretired', 'non-selfhost'] as const) {
  test(`image shutdown: preserve resume heads and export actual changes (${mode})`, async () => {
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = mode === 'non-selfhost' ? '0' : '1'
    const passive = mode === 'local' ? 1024 : 1
    const idFor = (i: number) => 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(i).padStart(12, '0')
    const keyFor = (i: number) => `agent:main:webchat:dm:fixture-${i}`
    const loaded = Object.fromEntries(Array.from({ length: passive + 2 }, (_, i) => [
      keyFor(i), { id: idFor(i), provider: 'ccb', historyContextVersion: 1, ts: 1 },
    ]))
    // Also include historical entries without an adapter, and a metadata-only change.
    loaded.cold = { ...loaded[keyFor(0)]!, id: idFor(5000) }
    loaded.changed = { ...loaded.cold, id: idFor(5001) }
    writeFileSync(join(root, 'data', 'resume-map.json'), JSON.stringify(loaded))
    const sm = new SessionManager({
      version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' },
    } as never)
    const store = sm.getResumeStore()
    assert.equal(store.ids.size, passive + 4)
    store.lastCost.set('changed', 0.75)
    store.ids.set('new', idFor(5002))
    const authorityStore = new InMemorySessionAuthorityStore()
    const authority = new AuthorityStateRuntime({ tenantId: 'c:3', resumeStore: store, authorityStore })
    sm.authorityStateRuntime = authority
    sm.capsuleRuntime = new EngineCapsuleRuntime({
      tenantId: 'c:3', stateRoot: join(root, mode), blobStore: new InMemoryArtifactBlobStore(),
      authorityRuntime: authority,
    })
    const expected = new Map<string, string>()
    const original = new Map<string, Awaited<ReturnType<typeof authorityStore.getPointer>>>()
    for (let i = 0; i < passive + 2; i++) {
      const id = idFor(i)
      const sessionKey = keyFor(i)
      const runner = new CcbAdapter({
        agentId: 'main', agentBaseDir: root, sessionKey, config: sm.config, resumeSessionId: id,
      })
      expected.set(sessionKey, id)
      await authority.bridge.writePointer({ sessionKey, engine: 'ccb', nativeSessionId: id, placementEpoch: 1 })
      authority.recordOwnedEpoch(sessionKey, 1)
      original.set(sessionKey, await authorityStore.getPointer('c:3', sessionKey))
      writeFileSync(join(projects, id + '.jsonl'), `{"id":"${id}"}\n`)
      sm.sessions.set(sessionKey, {
        sessionKey, channel: 'webchat', executionTarget: { kind: 'local' }, providerTag: 'ccb',
        agentId: 'main', peerId: `fixture-${i}`, workspaceMode: 'legacy', workspaceCwd: root,
        title: 'Synthetic pre-warm', startedAt: 1, lastUsedAt: 1, lock: Promise.resolve(),
        totalCostUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0,
        totalCacheCreationTokens: 0, _lastCcbCumulativeCost: 0, toolUseIdToName: new Map(),
        runner, turns: i === passive ? 1 : 0, ccbSessionId: i === passive + 1 ? id : null,
      })
    }
    let until = 0
    const coordinator = new RuntimeRecycleDrainCoordinator({
      now: Date.now, ttlMs: 10_000,
      armGatewayDrain: t => { until = t }, isGatewayDrainActive: t => t < until,
      releaseGatewayDrain: () => { until = 0 },
      armSessionDrain: ttl => sm.armRuntimeRecycleDrain(ttl),
      isSessionDrainActive: now => sm.isRuntimeRecycleDraining(now),
      releaseSessionDrain: () => sm.releaseRuntimeRecycleDrain(),
      retireSessionDrain: () => sm.retireRuntimeRecycleDrain(),
      activeIngress: () => 0, countDurableRunning: async () => 0,
    })
    const ownerToken = mode === 'legacy' ? 'image:23:legacy' : 'image:local-volumes:23:5ea2f236-6e02-4cee-9e2a-cffee348af23'
    if (mode !== 'unretired') {
      assert.ok((await coordinator.attempt({ ownerToken })).ok)
      assert.ok((await coordinator.attempt({ ownerToken, mode: 'retire' })).ok)
    }
    const errors: unknown[] = []
    const stop = { stop() {} }
    const close = { async shutdown() {} }
    const host = {
      sessions: sm, _runtimeRecycleDrainCoordinator: coordinator,
      log: { info() {}, warn: (m: string) => errors.push(m), error: (m: string) => errors.push(m) },
      async _persistAndCloseDelegateJobs() {}, _runtimeConfigClient: stop, uploadMaintenance: stop,
      boardAutomation: stop, channels: new Map(), deps: {}, _containerPreview: close, liveBrowser: close,
    } as unknown as GatewayLifecycleHost
    Object.assign(host, { turnLifecycle: bindTurnLifecycle(host) })
    await _doShutdown.call(host, false)
    assert.deepEqual(errors, [])
    assert.equal(sm.sessions.size, 0)
    const successor = new SessionManager(sm.config)
    const reloaded = successor.getResumeStore()
    assert.equal(reloaded.ids.get('cold'), idFor(5000))
    assert.equal(reloaded.lastCost.get('changed'), 0.75)
    assert.equal((await authorityStore.getPointer('c:3', 'changed'))?.usageBaseline?.totalCostUsd, 0.75)
    assert.equal((await authorityStore.getPointer('c:3', 'new'))?.nativeSessionId, idFor(5002))
    assert.equal(Boolean(await authorityStore.getPointer('c:3', 'cold')), mode !== 'local')
    let index = 0
    for (const [sessionKey, id] of expected) {
      assert.equal(reloaded.ids.get(sessionKey), id)
      assert.equal(readFileSync(join(projects, id + '.jsonl'), 'utf8'), `{"id":"${id}"}\n`)
      const pointer = await authorityStore.getPointer('c:3', sessionKey)
      // The real in-memory authority replaces a pointer on every successful PATCH.
      assert.equal(pointer === original.get(sessionKey), mode === 'local' && index < passive, sessionKey)
      assert.equal(Boolean(pointer?.capsuleId), mode !== 'local' || index >= passive, sessionKey)
      index++
    }
    if (mode === 'local') {
      // Skipping a boot-only reconcile is not an ACK: the next normal save
      // must still reconcile cold heads even when the master has no record.
      successor.authorityStateRuntime = new AuthorityStateRuntime({
        tenantId: 'c:3', resumeStore: reloaded, authorityStore,
      })
      successor.forgetResume('new')
      await successor.awaitResumeMapFlush()
      assert.equal((await authorityStore.getPointer('c:3', 'cold'))?.nativeSessionId, idFor(5000))
    }
  })
}

test('an earlier failed normal write is retried and drained even at local retirement', async () => {
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000099'
  writeFileSync(join(root, 'data', 'resume-map.json'), JSON.stringify({
    retry: { id, provider: 'ccb', historyContextVersion: 1, ts: 1 },
  }))
  const sm = new SessionManager({} as never)
  const authorityStore = new InMemorySessionAuthorityStore()
  const write = authorityStore.upsertPointer.bind(authorityStore)
  let first = true
  authorityStore.upsertPointer = async (tenant, pointer, epoch) => {
    if (pointer.sessionKey === 'retry' && first) {
      first = false
      throw new Error('synthetic failure before commit')
    }
    return write(tenant, pointer, epoch)
  }
  sm.authorityStateRuntime = new AuthorityStateRuntime({
    tenantId: 'c:3', resumeStore: sm.getResumeStore(), authorityStore,
  })
  sm.forgetResume('other')
  await sm.awaitResumeMapFlush()
  assert.equal(first, false)
  assert.equal(await authorityStore.getPointer('c:3', 'retry'), null)
  assert.ok(sm.retireRuntimeRecycleDrain().accepted)
  await sm.shutdownAll('verified-local-image')
  await sm.awaitResumeMapFlush()
  assert.equal((await authorityStore.getPointer('c:3', 'retry'))?.nativeSessionId, id)
})

for (const failure of ['relay-rejection', 'sync-throw'] as const) {
  test(`shutdown isolates ${failure} without certifying an unconfirmed writer`, async () => {
    const sm = new SessionManager({} as never)
    const exported: string[] = []
    const released: string[] = []
    const destroyed: string[] = []
    sm.onSessionDestroyed = key => { destroyed.push(key) }
    sm.setRemoteTargetController({
      async acquireMux() { throw new Error('unexpected acquire') },
      async releaseMux(key) { released.push(key) },
    })
    sm.capsuleRuntime = {
      isEnabled: true,
      hasPendingRestore: () => false,
      async tryWarmCapsuleRestoreForSession() { return { status: 'not_applicable' } },
      async exportSessionCapsuleForBoundary({ sessionKey }) { exported.push(sessionKey); return true },
    }
    let ready = false
    let release!: () => void
    const slowStop = new Promise<void>(resolve => { release = resolve })
    const error = new Error('connect ENOENT fixture/relay.sock')
    const add = (key: string, index: number, shutdown: () => Promise<void>): AgentSession => {
      const id = `aaaaaaaa-aaaa-4aaa-8aaa-00000000009${index}`
      writeFileSync(join(projects, `${id}.jsonl`), '{"fixture":true}\n')
      const session = {
        sessionKey: key, peerId: key, userId: 'c:3', channel: 'webchat', providerTag: 'ccb',
        ccbSessionId: id, turns: 1, executionTarget: { kind: 'remote', hostId: 'fixture' },
        runner: { shutdown }, _tailFoldStreams: new Map(),
      } as unknown as AgentSession
      sm.sessions.set(key, session)
      return session
    }
    const broken = add('broken', 1, () => {
      if (ready) return Promise.resolve()
      if (failure === 'sync-throw') throw error
      return Promise.reject(error)
    })
    let stopped = false
    const healthy = add('healthy', 2, async () => { await slowStop; stopped = true })
    let drained = false
    const wait = sm.awaitPendingPersistence.bind(sm)
    sm.awaitPendingPersistence = async () => { await wait(); drained = true }
    let settled = false
    const closing = assert.rejects(sm.shutdownAll().finally(() => { settled = true }), error)
    await (sm as unknown as { _resumeMapWrite: Promise<void> })._resumeMapWrite
    await new Promise<void>(resolve => setImmediate(resolve))
    const premature = settled
    release()
    await closing
    assert.equal(premature, false, 'must wait for sibling stop')
    assert.ok(stopped && drained)
    assert.deepEqual(exported, ['healthy'])
    assert.deepEqual(released, ['healthy'])
    assert.deepEqual(destroyed, ['healthy'])
    assert.equal(healthy._tailFoldStreams, undefined)
    assert.ok(broken._tailFoldStreams, 'unknown writer keeps its live tail state')
    assert.equal(sm.sessions.get('broken'), broken)
    ready = true
    await sm.shutdownAll()
    assert.equal(sm.sessions.size, 0)
    assert.deepEqual(exported, ['healthy', 'broken'])
    assert.deepEqual(released, ['healthy', 'broken'])
  })
}

test('OCV5-1729: verified-local-image shutdownAll preserves bootResumeHeads across a failed attempt so retry avoids full-disk remote sync fan-out', async () => {
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
  const coldId = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000051'
  const hotId = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000052'
  writeFileSync(join(projects, coldId + '.jsonl'), '{"fixture":true}\n')
  writeFileSync(join(projects, hotId + '.jsonl'), '{"fixture":true}\n')
  writeFileSync(join(root, 'data', 'resume-map.json'), JSON.stringify({
    version: 2,
    entries: {
      'cold-disk-session': { id: coldId, provider: 'ccb', updatedAt: Date.now() },
      'hot-failing-session': { id: hotId, provider: 'ccb', updatedAt: Date.now() },
    },
  }))

  const sm = new SessionManager({} as never)
  const syncedBatches: string[][] = []
  sm.authorityStateRuntime = {
    isRemoteEnabled: true,
    syncResumeSnapshots(snaps: Array<{ sessionKey: string }>) {
      syncedBatches.push(snaps.map((s) => s.sessionKey).sort())
    },
    async flush() {},
  } as unknown as typeof sm.authorityStateRuntime

  let failOnce = true
  sm.sessions.set('hot-failing-session', {
    sessionKey: 'hot-failing-session',
    peerId: 'hot-failing-session',
    userId: 'c:3',
    channel: 'webchat',
    providerTag: 'ccb',
    ccbSessionId: hotId,
    turns: 1,
    executionTarget: { kind: 'local' },
    runner: {
      async shutdown() {
        if (failOnce) {
          failOnce = false
          throw new Error('transient stop failure')
        }
      },
    },
  } as unknown as AgentSession)

  assert.ok(sm.retireRuntimeRecycleDrain().accepted)
  await assert.rejects(sm.shutdownAll('verified-local-image'), /transient stop failure/)
  // First attempt only synced the touched hot session, NOT the untouched cold-disk-session
  assert.deepEqual(syncedBatches[0], ['hot-failing-session'])

  // Retry must still retain bootResumeHeads and NOT degrade into full-disk fan-out
  await sm.shutdownAll('verified-local-image')
  assert.deepEqual(syncedBatches[1], ['hot-failing-session'])
  assert.equal((sm as unknown as { bootResumeHeads?: unknown }).bootResumeHeads, undefined)
})
