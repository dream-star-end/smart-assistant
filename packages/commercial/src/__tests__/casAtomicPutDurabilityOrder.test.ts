/**
 * Steward-R6-B1 regression: `LocalCasArtifactBlobStore.put` + `POST /internal/v3/artifact-blobs/put`
 * must complete `tmp.sync -> rename -> parentDir.sync` BEFORE committing PG metadata (`insertBlob`)
 * and BEFORE returning HTTP 200, with negative controls proving missing or failing `parentDir.sync`
 * violates/blocks metadata commit.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, open, rename, rm, unlink } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { ArtifactBlobRef } from '@openclaude/protocol'
import type { AtomicFileAsyncFsOps } from '../agent-sandbox/artifactBlobCore.js'
import { LocalCasArtifactBlobStore } from '../agent-sandbox/artifactBlobStore.js'
import type { PgArtifactBlobMetaStore } from '../db/threeLayerStateStore.js'
import {
  ARTIFACT_BLOB_INTERNAL_PREFIX,
  makeInternalArtifactBlobsHandler,
} from '../http/internalArtifactBlobs.js'

function createTracingAtomicFsOps(opts?: {
  readonly omitDirSync?: boolean
  readonly failDirSyncCode?: string
}) {
  const events: string[] = []
  let dirSynced = false

  const fsOps: AtomicFileAsyncFsOps = {
    open: (async (targetPath: Parameters<typeof open>[0], flags?: Parameters<typeof open>[1], mode?: Parameters<typeof open>[2]) => {
      const p = String(targetPath)
      const isTmpFile = path.basename(p).startsWith('.tmp-')
      const realHandle = await open(targetPath, flags, mode)
      return new Proxy(realHandle, {
        get(target, prop, receiver) {
          if (prop === 'writeFile') {
            return async (...args: Parameters<typeof realHandle.writeFile>) => {
              events.push(isTmpFile ? 'tmp.writeFile' : 'other.writeFile')
              return target.writeFile(...args)
            }
          }
          if (prop === 'sync') {
            return async () => {
              if (isTmpFile) {
                events.push('tmp.sync')
                return target.sync()
              }
              if (opts?.omitDirSync) {
                return undefined
              }
              if (opts?.failDirSyncCode) {
                const err = Object.assign(new Error(`simulated ${opts.failDirSyncCode}`), {
                  code: opts.failDirSyncCode,
                })
                throw err
              }
              events.push('dir.sync')
              dirSynced = true
              return target.sync()
            }
          }
          if (prop === 'close') {
            return async () => {
              events.push(isTmpFile ? 'tmp.close' : 'dir.close')
              return target.close()
            }
          }
          const v = Reflect.get(target, prop, receiver)
          return typeof v === 'function' ? v.bind(target) : v
        },
      })
    }) as typeof open,
    chmod: async (targetPath, mode) => {
      events.push('tmp.chmod')
      return chmod(targetPath, mode)
    },
    rename: async (oldPath, newPath) => {
      events.push('rename')
      return rename(oldPath, newPath)
    },
    unlink: async (targetPath) => unlink(targetPath),
  }

  return {
    fsOps,
    events,
    isDirSynced: () => dirSynced,
  }
}

function assertDurableCommitPrecondition(events: readonly string[]): void {
  const fileSyncIdx = events.indexOf('tmp.sync')
  const renameIdx = events.indexOf('rename')
  const dirSyncIdx = events.indexOf('dir.sync')
  if (fileSyncIdx < 0 || renameIdx < 0 || dirSyncIdx < 0) {
    throw new Error(`CAS_DURABILITY_STEP_MISSING:${events.join('->')}`)
  }
  if (!(fileSyncIdx < renameIdx && renameIdx < dirSyncIdx)) {
    throw new Error(`CAS_DURABILITY_ORDER_INVALID:${events.join('->')}`)
  }
}

function createOrderCheckingMetaStore(events: string[]): {
  readonly metaStore: PgArtifactBlobMetaStore
  readonly rows: ArtifactBlobRef[]
} {
  const rows: ArtifactBlobRef[] = []
  const metaStore = {
    async insertBlob(input: ArtifactBlobRef): Promise<ArtifactBlobRef> {
      assertDurableCommitPrecondition(events)
      events.push('pg.insertBlob')
      rows.push(input)
      return input
    },
    async statBlob(_tenantId: string, blobId: string): Promise<ArtifactBlobRef | null> {
      return rows.find((r) => r.blobId === blobId) ?? null
    },
  } as unknown as PgArtifactBlobMetaStore
  return { metaStore, rows }
}

async function postInternalPut(
  port: number,
  body: Buffer,
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: `${ARTIFACT_BLOB_INTERNAL_PREFIX}put`,
        headers: {
          'content-type': 'text/plain',
          'content-length': String(body.byteLength),
          'x-blob-kind': 'generated',
          'x-blob-logical-name': 'durable-report.txt',
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          })
        })
      },
    )
    req.once('error', reject)
    req.end(body)
  })
}

test('Steward-R6-B1: put() executes tmp.sync -> rename -> dir.sync BEFORE PG insertBlob and HTTP 200 (with negative controls)', async () => {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-928-cas-durability-'))
  try {
    // 1. Positive control: end-to-end HTTP POST /internal/v3/artifact-blobs/put -> PG commit -> 200
    const posTrace = createTracingAtomicFsOps()
    const posMeta = createOrderCheckingMetaStore(posTrace.events)
    const posStore = new LocalCasArtifactBlobStore({
      rootDir: path.join(tmpRoot, 'pos'),
      metaStore: posMeta.metaStore,
      atomicFsOps: posTrace.fsOps,
    })
    const handler = makeInternalArtifactBlobsHandler({
      getStore: () => posStore,
      verify: async () => ({ userId: 77 }),
    })
    const server = createServer((req, res) => {
      void handler(req, res, { remoteAddress: '127.0.0.1' } as never)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const payload = Buffer.from('unseen-digest-durable-payload-v1', 'utf8')
    const expectedSha = createHash('sha256').update(payload).digest('hex')
    try {
      const { port } = server.address() as AddressInfo
      const resp = await postInternalPut(port, payload)
      posTrace.events.push(`http.${resp.status}`)
      assert.equal(resp.status, 200)
      assert.equal(posTrace.isDirSynced(), true)

      const fileSyncIdx = posTrace.events.indexOf('tmp.sync')
      const renameIdx = posTrace.events.indexOf('rename')
      const dirSyncIdx = posTrace.events.indexOf('dir.sync')
      const dirCloseIdx = posTrace.events.indexOf('dir.close')
      const metaIdx = posTrace.events.indexOf('pg.insertBlob')
      const httpIdx = posTrace.events.indexOf('http.200')
      assert.ok(fileSyncIdx >= 0 && fileSyncIdx < renameIdx, posTrace.events.join('->'))
      assert.ok(renameIdx < dirSyncIdx, posTrace.events.join('->'))
      assert.ok(dirSyncIdx < dirCloseIdx && dirCloseIdx < metaIdx, posTrace.events.join('->'))
      assert.ok(metaIdx < httpIdx, posTrace.events.join('->'))

      const blob = resp.json.blob as ArtifactBlobRef
      assert.equal(blob.sha256, expectedSha)
      const readBack = await posStore.getBytes('c:77', blob.blobId)
      assert.ok(readBack !== null)
      assert.equal(Buffer.from(readBack).equals(payload), true)
      const stream = await posStore.openReadStream('c:77', blob.blobId)
      assert.ok(stream !== null)
      const streamedChunks: Buffer[] = []
      for await (const ch of stream.stream) {
        streamedChunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch))
      }
      assert.equal(Buffer.concat(streamedChunks).equals(payload), true)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }

    // 2. Negative control A: removing parent directory sync fails the pre-PG-commit durability invariant
    const noDirSyncTrace = createTracingAtomicFsOps({ omitDirSync: true })
    const noDirSyncMeta = createOrderCheckingMetaStore(noDirSyncTrace.events)
    const noDirSyncStore = new LocalCasArtifactBlobStore({
      rootDir: path.join(tmpRoot, 'neg-omit'),
      metaStore: noDirSyncMeta.metaStore,
      atomicFsOps: noDirSyncTrace.fsOps,
    })
    await assert.rejects(
      () =>
        noDirSyncStore.put({
          tenantId: 'c:77',
          kind: 'generated',
          mimeType: 'text/plain',
          bytes: Buffer.from('neg-control-omit-dir-sync', 'utf8'),
        }),
      /CAS_DURABILITY_STEP_MISSING/,
    )
    assert.equal(noDirSyncMeta.rows.length, 0)

    // 3. Negative control B: parent directory fsync I/O failure (EIO) aborts before PG metadata commit & HTTP 200
    const eioTrace = createTracingAtomicFsOps({ failDirSyncCode: 'EIO' })
    const eioMeta = createOrderCheckingMetaStore(eioTrace.events)
    const eioStore = new LocalCasArtifactBlobStore({
      rootDir: path.join(tmpRoot, 'neg-eio'),
      metaStore: eioMeta.metaStore,
      atomicFsOps: eioTrace.fsOps,
    })
    const eioHandler = makeInternalArtifactBlobsHandler({
      getStore: () => eioStore,
      verify: async () => ({ userId: 77 }),
    })
    const eioServer = createServer((req, res) => {
      void eioHandler(req, res, { remoteAddress: '127.0.0.1' } as never)
    })
    await new Promise<void>((r) => eioServer.listen(0, '127.0.0.1', r))
    try {
      const { port } = eioServer.address() as AddressInfo
      const resp = await postInternalPut(port, Buffer.from('neg-control-eio-payload', 'utf8'))
      assert.equal(resp.status, 500)
      assert.equal(eioMeta.rows.length, 0)
    } finally {
      await new Promise<void>((r) => eioServer.close(() => r()))
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})
