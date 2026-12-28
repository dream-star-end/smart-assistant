import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { GatewayLifecycleHost } from '../gatewayLifecycle.js'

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
const { _doShutdown } = await import('../gatewayLifecycle.js')
const { RuntimeRecycleDrainCoordinator } = await import('../runtimeRecycleDrain.js')
const { CcbAdapter } = await import('../engine/ccbAdapter.js')
const { AuthorityStateRuntime } = await import('../turnAuthorityRuntime.js')
const { EngineCapsuleRuntime } = await import('../turnCapsuleRuntime.js')
const { InMemoryArtifactBlobStore, InMemorySessionAuthorityStore } = await import('../storageSeam/index.js')

for (const mode of ['local', 'legacy', 'unretired', 'non-selfhost'] as const) {
  test(`image shutdown: preserve resume heads and export actual changes (${mode})`, async () => {
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = mode === 'non-selfhost' ? '0' : '1'
    const sm = new SessionManager({
      version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
      auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' },
    } as never)
    const store = sm.getResumeStore()
    store.ids.clear()
    const authorityStore = new InMemorySessionAuthorityStore()
    const authority = new AuthorityStateRuntime({ tenantId: 'c:3', resumeStore: store, authorityStore })
    sm.capsuleRuntime = new EngineCapsuleRuntime({
      tenantId: 'c:3', stateRoot: join(root, mode), blobStore: new InMemoryArtifactBlobStore(),
      authorityRuntime: authority,
    })
    const passive = mode === 'local' ? 321 : 1
    const expected = new Map<string, string>()
    for (let i = 0; i < passive + 2; i++) {
      const id = 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(i).padStart(12, '0')
      const sessionKey = `agent:main:webchat:dm:fixture-${i}`
      const runner = new CcbAdapter({
        agentId: 'main', agentBaseDir: root, sessionKey, config: sm.config, resumeSessionId: id,
      })
      store.ids.set(sessionKey, id)
      store.provider.set(sessionKey, 'ccb')
      expected.set(sessionKey, id)
      await authority.bridge.writePointer({ sessionKey, engine: 'ccb', nativeSessionId: id, placementEpoch: 1 })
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
    await _doShutdown.call(host, false)
    assert.deepEqual(errors, [])
    assert.equal(sm.sessions.size, 0)
    const reloaded = new SessionManager(sm.config).getResumeStore()
    let index = 0
    for (const [sessionKey, id] of expected) {
      assert.equal(reloaded.ids.get(sessionKey), id)
      assert.equal(readFileSync(join(projects, id + '.jsonl'), 'utf8'), `{"id":"${id}"}\n`)
      const pointer = await authorityStore.getPointer('c:3', sessionKey)
      assert.equal(Boolean(pointer?.capsuleId), mode !== 'local' || index >= passive, sessionKey)
      index++
    }
  })
}
