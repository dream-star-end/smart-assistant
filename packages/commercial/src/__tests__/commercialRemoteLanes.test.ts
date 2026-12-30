import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  __createNonRootRemoteLaneRuntimeForTests,
  type RemoteLaneRuntimePort,
} from '@openclaude/gateway/cc5-container-runtime'
import { createMasterCc5Runtime, selectMasterCc5Backend } from '../agent-sandbox/cc5Runtime.js'
import { resolveRemoteDriverV4ExecKeyPath } from '../account-pool/remotePool/placement.js'
import { configRegistry } from '../configRegistry/index.js'
import { initializeModelAvailability } from '../configRegistry/modelAvailability.js'

initializeModelAvailability({
  status: 'ok', flavor: 'commercial', manifestPath: '/fixture/flavor.manifest.json',
  manifest: {
    schema: 1, flavor: 'commercial', builder: 'deploy-v5.sh', sourceCommit: 'a'.repeat(40),
    expectedHosts: [], expectedRoots: [], expectedDbNames: [], guardGeneration: 1,
  },
}, () => { throw new Error('commercial policy must not use personal policy file') })

let epoch = 100n
function rollout(enabled: boolean, allowedUids: string[] = []) {
  configRegistry.applyDbSnapshot(new Map([['remote_pool_v4_enabled', {
    value: { enabled, allowedUids }, updatedAt: '2026-12-30T00:00:00.000Z', updatedBy: '1',
  }]]), ++epoch)
}

const model = 'gpt-6.2-sol-remote'
const req = {
  uid: 12, containerId: 51, engine: 'codex', canonicalModel: model,
  sessionKey: 'agent:main:webchat:dm:same_session', placement: 'remote_pool' as const,
}
const env = { OC_SLOT: 'A', OC_SELFHOST_REMOTE_POOL_V4_UID: '3', OC_SELFHOST_REMOTE_POOL_V4_ENABLED: '1' }
const input = {
  selfhost: false, env, authorityReady: true,
  financeFactory: () => { throw new Error('must not create finance before a lane') },
  commercialAccess: async (uid: number, canonical?: string) =>
    (uid === 1 || uid === 12) && (canonical === undefined || canonical === model),
}

test('commercial runtime needs rollout + authority + access checker; cannot use personal relay', () => {
  rollout(false)
  assert.equal(createMasterCc5Runtime(input), undefined)
  rollout(true)
  assert.equal(createMasterCc5Runtime({ ...input, authorityReady: false }), undefined)
  assert.equal(createMasterCc5Runtime({ ...input, commercialAccess: undefined }), undefined)
  assert.equal(createMasterCc5Runtime({ ...input, env: { ...env, OC_REMOTE_RELAY_MODE: 'external' } }), undefined)
})

test('two authorized UIDs create separate private mounts; no mount for an ungranted user', async () => {
  rollout(true)
  const root = await mkdtemp('/tmp/rp-')
  const key = generateKeyPairSync('ed25519')
  const publicKeyring = `fixture-key:${key.publicKey.export({ format: 'jwk' }).x}`
  const docker = 'a'.repeat(64)
  const runtime = createMasterCc5Runtime(input, {
    baseRoot: root,
    create: options => __createNonRootRemoteLaneRuntimeForTests({
      ...options,
      configuration: () => ({
        ...options.configuration(),
        v4HostFactory: () => { throw new Error('no real upstream') },
      }),
    }),
  })!
  try {
    const prepare = (uid: number, id: string) => runtime.prepare({ uid, containerDbId: id, local: true, publicKeyring })
    assert.equal(await prepare(3, '59'), null)
    const [admin, member] = await Promise.all([prepare(1, '50'), prepare(12, '51')])
    assert.ok(admin && member)
    assert.notEqual(admin.mountSource, member.mountSource)
    for (const [handle, uid] of [[admin, '1'], [member, '12']] as const) {
      const record = JSON.parse(await readFile(join(handle.mountSource, '..', 'prepared.json'), 'utf8'))
      assert.equal(record.uid, uid)
      await runtime.bindCreated(handle, docker)
      await runtime.activate(handle, docker)
    }
    await assert.rejects(prepare(1, '51'), /REMOTE_LANE_UNAVAILABLE/)
    await assert.rejects(selectMasterCc5Backend(runtime, { ...req, uid: 1 }, false, env), /REMOTE_LANE_UNAVAILABLE/)
    rollout(false)
    await Promise.all([runtime.release('50', docker), runtime.release('51', docker)])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('commercial lane rechecks model grant before reuse, preheat and delegate; cleanup survives revoke', async () => {
  rollout(true)
  let revoked = false
  const released: number[] = []
  const runtime = createMasterCc5Runtime({
    ...input,
    commercialAccess: async (uid, canonical) => !revoked && input.commercialAccess(uid, canonical),
  }, {
    create: options => {
      const uid = Number(options.env.OC_SELFHOST_REMOTE_POOL_V4_UID)
      return {
        async prepare() { return assert.fail('must not prepare during a warm turn') },
        async activate() { assert.fail('must not activate during a warm turn') },
        async bindCreated() { assert.fail('must not bind during a warm turn') },
        async release() { assert.fail('must not release an entire container') },
        async ensureLane(request) {
          assert.equal(request.uid, uid)
          return {
            kind: 'remote-driver-v4', version: 4, driverId: 'codex', driverVersion: '4.0.0',
            engineId: 'codex', authorityEngine: 'codex', sessionKey: request.sessionKey,
            operationId: '00000000-0000-4000-8000-000000000011', generation: '1',
            profileId: 'default', authEpoch: 'epoch-1',
          }
        },
        async releaseChat(id) { released.push(id) },
      } satisfies RemoteLaneRuntimePort
    },
  })!
  const select = (patch: Partial<typeof req>) => selectMasterCc5Backend(runtime, { ...req, ...patch }, false, env)
  assert.equal((await select({}))?.kind, 'remote-driver-v4')
  assert.equal((await select({ uid: 1, containerId: 52 }))?.kind, 'remote-driver-v4')
  await assert.rejects(select({ uid: 3, containerId: 53 }), /REMOTE_LANE_UNAVAILABLE/)
  await assert.rejects(select({ canonicalModel: 'gpt-6-luna-remote' }), /REMOTE_LANE_UNAVAILABLE/)
  rollout(true, ['1'])
  await assert.rejects(select({}), /REMOTE_LANE_UNAVAILABLE/)
  rollout(true)
  revoked = true
  await assert.rejects(select({}), /REMOTE_LANE_UNAVAILABLE/)
  await assert.rejects(runtime.ensureLane({
    uid: 12, containerDbId: '51', canonicalModel: model, sessionKey: req.sessionKey, preheatOnly: true,
  }), /REMOTE_LANE_UNAVAILABLE/)
  await assert.rejects(select({ sessionKey: 'agent:x:delegate:main:1763719200000-a1b2c3d4' }), /REMOTE_LANE_UNAVAILABLE/)
  await runtime.releaseChat(12, 'same')
  assert.deepEqual(released, [12])
})

test('missing commercial key never selects the shared key directory', async () => {
  const root = await mkdtemp('/tmp/rpk-')
  try {
    const fallback = join(root, 'rpoolv4-exec')
    await mkdir(fallback)
    await writeFile(join(fallback, 'v4_codex_id_ed25519'), 'fixture')
    assert.equal(resolveRemoteDriverV4ExecKeyPath('oc-rpool-prod-new', 'codex', root),
      join(root, 'oc-rpool-prod-new-exec', 'v4_codex_id_ed25519'))
    assert.throws(() => resolveRemoteDriverV4ExecKeyPath('rpoolv4', 'codex', root), /REMOTE_KEY_ID_INVALID/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
