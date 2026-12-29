import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { rootLogger } from '../logging/logger.js'
import {
  listLocalCasDiskMediaBlobs,
  listSuppressedLocalDiskMediaNames,
  masterCasBindings,
  readLocalDiskMediaTombstone,
  writeLocalDiskMediaTombstone,
} from '../agent-sandbox/artifactBlobCore.js'
import {
  createCasBridgedRemoteHostUploadPusher,
  createCasBridgedRemoteMediaPuller,
  type IndexedMediaMetaStore,
} from '../agent-sandbox/artifactBlobMediaMirror.js'
import { resolveMasterMediaDirsWithCasBridge } from '../agent-sandbox/artifactBlobRuntime.js'
import { LocalCasArtifactBlobStore } from '../agent-sandbox/artifactBlobStore.js'
import { buildUserMediaHostDir } from '../agent-sandbox/userMedia.js'

async function tempRoot(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cas-fallback-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('CAS misses are quiet; malformed records are sampled without disclosing paths or interrupting scans', async t => {
  const rootDir = await tempRoot(t)
  const warnings = t.mock.method(rootLogger, 'warn', () => {})
  const meta = join(rootDir, 'meta')
  const tenantId = 'c:61'
  assert.deepEqual(await listLocalCasDiskMediaBlobs(meta, tenantId), [])
  assert.equal(await readLocalDiskMediaTombstone(rootDir, tenantId, 'upload', 'absent.txt'), null)
  assert.equal(warnings.mock.callCount(), 0)

  await mkdir(meta)
  await writeFile(join(meta, 'private.json'), 'bad record')
  await writeFile(join(meta, 'private2.json'), '{')
  await writeFile(join(meta, 'skip.tmp'), 'pending')
  await writeLocalDiskMediaTombstone({ rootDir, tenantId, kind: 'upload', safeName: 'a.txt', suppressed: true })
  await writeFile(join(rootDir, 'tombstones', 'private.json'), '{')
  assert.deepEqual(await listLocalCasDiskMediaBlobs(meta, tenantId), [])
  assert.deepEqual(await listSuppressedLocalDiskMediaNames(rootDir, tenantId), new Set(['a.txt']))
  assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [
    ['artifact_cas.fallback', { operation: 'metadata', occurrences: 1 }],
    ['artifact_cas.fallback', { operation: 'tombstone', occurrences: 1 }],
  ])
})

test('CAS diagnostics preserve node upload success, original pull errors and both directory fallbacks', async t => {
  const rootDir = await tempRoot(t)
  const blobStore = new LocalCasArtifactBlobStore({ rootDir })
  const warnings = t.mock.method(rootLogger, 'warn', () => {})
  let error: Error = Object.assign(new Error('private path'), { code: 'ECONNRESET' })
  const fail = async () => { throw error }
  const metaStore: IndexedMediaMetaStore & { listTenantBlobs(): Promise<never> } = {
    listTenantBlobs: fail,
    peekLogicalMediaTombstone: fail,
    findNewestMediaBlob: fail,
    registerLogicalMediaBlobAtomically: fail,
    softDeleteLogicalMediaBlobs: fail,
  }
  masterCasBindings.set(blobStore, { rootDir, metaStore })
  const args = { hostUuid: 'fixture', remotePath: join(buildUserMediaHostDir(61, 'uploads'), 'private.txt') }
  let uploads = 0
  const push = createCasBridgedRemoteHostUploadPusher({
    getBlobStore: () => blobStore,
    putToNodeAgent: async () => { uploads++ },
  })
  const pull = createCasBridgedRemoteMediaPuller({ getBlobStore: () => blobStore, pullFromNodeAgent: async () => null })
  assert.equal(await pull(args), null)
  assert.equal(warnings.mock.callCount(), 0)

  error = new Error('private path')
  await push({ ...args, content: Buffer.from('payload') })
  assert.equal(uploads, 1)
  assert.equal(await pull(args), null)
  const nodeFailure = new Error('original failure')
  const failedPull = createCasBridgedRemoteMediaPuller({
    getBlobStore: () => blobStore,
    pullFromNodeAgent: async () => { throw nodeFailure },
  })
  await assert.rejects(failedPull(args), e => e === nodeFailure)
  const missing = { kind: 'fail', reason: 'volume-missing', logCtx: { uid: 61 } } as const
  const local = { kind: 'ok', uid: 61, uploads: join(rootDir, 'up'), generated: join(rootDir, 'gen') } as const
  for (const location of [local, missing]) {
    assert.equal(await resolveMasterMediaDirsWithCasBridge(location, { blobStore }), location)
  }
  assert.deepEqual(warnings.mock.calls.map(c => c.arguments), [
    ['artifact_cas.fallback', { operation: 'write_baseline', occurrences: 1 }],
    ['artifact_cas.fallback', { operation: 'upload_mirror', occurrences: 1 }],
    ['artifact_cas.fallback', { operation: 'remote_fallback', occurrences: 1 }],
    ['artifact_cas.fallback', { operation: 'directory_recovery', occurrences: 1 }],
  ])
})
