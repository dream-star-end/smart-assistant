/**
 * OCV5-928 Batch 1 — Cross-Family Architecture Steward Closure Suite (`Steward-B1`..`Steward-R3-B4`).
 *
 * Locks down all Steward P1 blockers across `b97292980` and `76cec9747`:
 * - B1/B2: Canonical `policyCheckPaths` 403 across `/api/file` & `/api/media`; 0 CAS calls on node 401/403.
 * - R3-B1: Exact logical-name soft-delete preserves same-tenant, same-`kind: "upload"`, shared-`sha256`
 *   siblings (`alpha.txt` vs `beta.txt`, `<sha256>.txt` vs `named.txt`) across PG & non-PG CAS stores.
 * - R3-B2: Shared `pg_advisory_xact_lock` + monotonic tombstone rejects late in-flight mirrors started
 *   before deletion (even when 0 active rows existed at delete time) while allowing post-delete uploads.
 * - R3-B3: Ordinary `put` and PG mirror share `storePhysicalObject` (`maxBlobBytes=4`: 4B ok, 5B rejected
 *   with zero residual physical objects on disk and zero PG metadata rows).
 * - R3-B4/B5: `setPoolBindingEnabled` and `placeRemoteDriverLane` serialize on `model-binding:<logicalModel>`
 *   transaction lock + `FOR SHARE` row lock across isolated PG connections (`0` post-disable bindings).
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import test from 'node:test'
import pg from 'pg'
import { UPLOAD_RETENTION_MS } from '@openclaude/protocol'
import { closeSessionsDb, getSessionsDb, paths } from '@openclaude/storage'
import {
  _resolveMediaDirs,
  _sendMediaResolveError,
  handleApiFile,
  handleMediaGet,
  type HttpMiscHandlersHost,
} from '../../../gateway/src/httpMiscHandlers.js'
import { handleChunkedUpload } from '../../../gateway/src/httpUploadChunks.js'
import { Gateway } from '../../../gateway/src/server.js'
import { openFileHardened, readBody, type GatewayHttpHost } from '../../../gateway/src/gatewayHttp.js'
import type { CommercialHook } from '../../../gateway/src/gatewayTypes.js'
import { RemoteReleaseDrainCoordinator } from '../account-pool/remotePool/drainGate.js'
import { computeProbeFingerprintTs } from '../account-pool/remotePool/driftCoordinator.js'
import { placeRemoteDriverLane } from '../account-pool/remotePool/placement.js'
import { loadRemoteDriverRegistry } from '../account-pool/remotePool/registry.js'
import { selectSelfhostRemoteDriverViaUnifiedRouter } from '../account-pool/remotePool/remoteDriverRouterSelection.js'
import { placeSelfhostRemoteLaneOnce } from '../account-pool/remotePool/sharedLanePlacementRuntime.js'
import {
  captureCasMediaWriteBaseline,
  createCasBridgedRemoteMediaPuller,
  createCasMediaChunkMirrorCallbacks,
  createMasterArtifactBlobStore,
  deleteMasterMediaUploadInCas,
  openMasterCasMediaFallback,
  registerMasterMediaUploadInCas,
} from '../agent-sandbox/artifactBlobRuntime.js'
import { LocalCasArtifactBlobStore } from '../agent-sandbox/artifactBlobStore.js'
import { buildUserMediaHostDir } from '../agent-sandbox/userMedia.js'
import { AgentAuthError } from '../compute-pool/nodeAgentClient.js'
import { PgLogicalModelBindingStore } from '../db/threeLayerStateStore.js'
import { getTestDatabaseUrlForTempTables } from './helpers/db.js'

const HEX64_A = 'a'.repeat(64)
const PROFILE_STICKY = '11111111-1111-4111-8111-111111111111'
const NODE_STICKY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REMOTE_UPLOADS = buildUserMediaHostDir(42, 'uploads')
const REMOTE_GENERATED = buildUserMediaHostDir(42, 'generated')
const REMOTE_LOC = {
  kind: 'fail' as const,
  reason: 'remote-host' as const,
  uid: 42,
  hostUuid: '11111111-2222-3333-4444-555555555555',
  uploads: REMOTE_UPLOADS,
  generated: REMOTE_GENERATED,
  logCtx: { uid: 42 },
}

function createDeferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function enqueueLockChain(
  lockChains: Map<string, Promise<void>>,
  key: string,
  heldReleases: Array<() => void>,
): Promise<void> {
  const prev = lockChains.get(key) ?? Promise.resolve()
  const gate = createDeferred()
  lockChains.set(key, prev.then(() => gate.promise))
  return prev.then(() => {
    heldReleases.push(gate.resolve)
  })
}

function makeGatewayHost(commercial: CommercialHook): HttpMiscHandlersHost {
  const noop = () => undefined
  const log = { info: noop, warn: noop, error: noop, debug: noop } as unknown as HttpMiscHandlersHost['log']
  const host: Partial<HttpMiscHandlersHost> = {
    _filePolicy: Gateway.prototype._filePolicy,
    uploadFiles: Gateway.prototype.uploadFiles,
    deps: {
      config: {} as HttpMiscHandlersHost['deps']['config'],
      agentsConfig: { agents: [] } as unknown as HttpMiscHandlersHost['deps']['agentsConfig'],
      commercial,
    },
    log,
    getUserId: (req: IncomingMessage) => String(req.headers['x-oc-user-id'] ?? 'c:42'),
    sendError: (res: ServerResponse, status: number, message: string) => {
      if (!res.headersSent) {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: message }))
      }
    },
    sendInternalError: (res: ServerResponse) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'internal error' }))
      }
    },
    sendJson: (res: ServerResponse, status: number, payload: unknown) => {
      if (!res.headersSent) {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
    },
  }
  host._resolveMediaDirs = _resolveMediaDirs.bind(host as HttpMiscHandlersHost)
  host._sendMediaResolveError = _sendMediaResolveError.bind(host as HttpMiscHandlersHost)
  host.openFileHardened = openFileHardened.bind(host as unknown as GatewayHttpHost)
  host.readBody = readBody.bind(host as unknown as GatewayHttpHost)
  return host as HttpMiscHandlersHost
}

async function withFullMediaHttpServer<T>(
  host: HttpMiscHandlersHost,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/api/file') return void handleApiFile.call(host, req, res, url)
    if (url.pathname.startsWith('/api/media/')) {
      return void handleMediaGet.call(host, req, res, url.pathname.slice('/api/media/'.length))
    }
    if (url.pathname.startsWith('/api/uploads/')) return void handleChunkedUpload.call(host, req, res, url)
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const addr = srv.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    srv.closeAllConnections?.()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}

function queryCasMediaNewestInTable(activeTable: ReadonlyArray<Record<string, unknown>>, params: readonly unknown[]) {
  const [tenantId, rawKind, safeName] = [String(params[0]), params[1], String(params[2])]
  const kindFilter = rawKind === null || rawKind === undefined ? null : String(rawKind)
  const relPaths = Array.isArray(params[3]) ? params[3].map(String) : []
  const digestPrefix = params[4] === null || params[4] === undefined ? null : String(params[4])
  const tombstoned = activeTable.some(
    (d) =>
      d.tenant_id === tenantId &&
      d.deleted_at !== null &&
      (kindFilter === null || d.kind === kindFilter) &&
      (d.kind === 'upload' || d.kind === 'generated') &&
      (d.logical_name === safeName ||
        (typeof d.container_relative_path === 'string' && relPaths.includes(d.container_relative_path))),
  )
  const hits = activeTable.filter((r) => {
    if (r.tenant_id !== tenantId || r.deleted_at !== null) return false
    if (r.kind !== 'upload' && r.kind !== 'generated') return false
    if (kindFilter !== null && r.kind !== kindFilter) return false
    if (r.logical_name === safeName) return true
    if (typeof r.container_relative_path === 'string' && relPaths.includes(r.container_relative_path)) return true
    return !tombstoned && digestPrefix !== null && r.sha256 === digestPrefix
  })
  hits.sort((a, b) => (a.kind === 'upload' ? 0 : 1) - (b.kind === 'upload' ? 0 : 1))
  return { rows: hits.slice(0, 1).map((r) => ({ ...r })), rowCount: hits.length > 0 ? 1 : 0 }
}

function execCasTableQuery(
  activeTable: Array<Record<string, unknown>>,
  norm: string,
  params: readonly unknown[],
  nextIso: () => string,
) {
  if (norm.startsWith('INSERT INTO artifact_blobs')) {
    const row: Record<string, unknown> = {
      blob_id: String(params[0]), tenant_id: String(params[1]), sha256: String(params[2]),
      size_bytes: Number(params[3]), mime_type: String(params[4]), kind: String(params[5]),
      logical_name: params[6] === null ? null : String(params[6]),
      container_relative_path: params[7] === null ? null : String(params[7]),
      storage_backend: String(params[8]), storage_uri: String(params[9]),
      created_at: nextIso(), deleted_at: null,
    }
    activeTable.unshift(row)
    return { rows: [{ ...row }], rowCount: 1 }
  }
  if (norm.startsWith('UPDATE artifact_blobs SET deleted_at') && norm.includes('logical_name = $3')) {
    const [tenantId, kind, safeName, relPath] = params.map(String)
    const matched: Array<{ blob_id: string }> = []
    const deletedIso = nextIso()
    for (const r of activeTable) {
      if (r.tenant_id === tenantId && r.kind === kind && r.deleted_at === null && (r.logical_name === safeName || r.container_relative_path === relPath)) {
        r.deleted_at = deletedIso
        matched.push({ blob_id: String(r.blob_id) })
      }
    }
    return { rows: matched, rowCount: matched.length }
  }
  if (norm.startsWith('UPDATE artifact_blobs SET deleted_at')) {
    const hit = activeTable.find((r) => r.tenant_id === String(params[0]) && r.blob_id === String(params[1]) && r.deleted_at === null)
    if (!hit) return { rows: [], rowCount: 0 }
    hit.deleted_at = nextIso()
    return { rows: [{ blob_id: hit.blob_id }], rowCount: 1 }
  }
  if (norm.includes("d.storage_uri LIKE 'cas://tombstone/%'")) {
    const [tenantId, kind, logicalName, relPath] = params.map(String)
    const hit = activeTable.find(
      (r) =>
        r.tenant_id === tenantId && r.kind === kind && r.deleted_at !== null &&
        typeof r.storage_uri === 'string' && r.storage_uri.startsWith('cas://tombstone/') &&
        (r.logical_name === logicalName || r.container_relative_path === relPath),
    )
    return { rows: hit ? [{ ...hit }] : [], rowCount: hit ? 1 : 0 }
  }
  if (norm.includes('FROM artifact_blobs WHERE tenant_id = $1 AND blob_id = $2')) {
    const hit = activeTable.find((r) => r.tenant_id === String(params[0]) && r.blob_id === String(params[1]) && r.deleted_at === null)
    return { rows: hit ? [{ ...hit }] : [], rowCount: hit ? 1 : 0 }
  }
  if (norm.includes('AND logical_name = $3') && norm.includes('LIMIT 1') && !norm.includes('ANY($4')) {
    const hit = activeTable.find((r) => r.tenant_id === String(params[0]) && r.kind === String(params[1]) && r.logical_name === String(params[2]) && r.deleted_at === null)
    return { rows: hit ? [{ ...hit }] : [], rowCount: hit ? 1 : 0 }
  }
  if (norm.includes('container_relative_path = ANY($4::text[])')) {
    return queryCasMediaNewestInTable(activeTable, params)
  }
  if (norm.includes('FROM artifact_blobs WHERE tenant_id = $1')) {
    const hasKind = norm.includes('AND kind = $2')
    const hits = activeTable.filter((r) => r.tenant_id === String(params[0]) && r.deleted_at === null && (!hasKind || r.kind === String(params[1])))
    return { rows: hits.map((r) => ({ ...r })), rowCount: hits.length }
  }
  return { rows: [], rowCount: 0 }
}

function createTransactionalCasPgHarness(opts?: { onBeforeConnectTx?: () => Promise<void> }) {
  const rows: Array<Record<string, unknown>> = []
  const lockChains = new Map<string, Promise<void>>()
  let seq = 0
  const nextIso = () => new Date(Date.now() + (++seq)).toISOString()

  const pool = new pg.Pool({ max: 1, idleTimeoutMillis: 1 })
  Reflect.set(pool, 'query', async (sql: string, params: readonly unknown[] = []) =>
    execCasTableQuery(rows, sql.replace(/\s+/g, ' ').trim(), params, nextIso),
  )
  Reflect.set(pool, 'connect', async () => {
    await opts?.onBeforeConnectTx?.()
    let txSnapshot: Array<Record<string, unknown>> | null = null
    const heldReleases: Array<() => void> = []
    const releaseAll = () => {
      while (heldReleases.length > 0) heldReleases.pop()!()
    }
    return {
      query: async (sql: string, params: readonly unknown[] = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim()
        if (norm === 'BEGIN') {
          txSnapshot = rows.map((r) => ({ ...r }))
          return { rows: [], rowCount: 0 }
        }
        if (norm === 'COMMIT') {
          if (txSnapshot) rows.splice(0, rows.length, ...txSnapshot)
          txSnapshot = null
          releaseAll()
          return { rows: [], rowCount: 0 }
        }
        if (norm === 'ROLLBACK') {
          txSnapshot = null
          releaseAll()
          return { rows: [], rowCount: 0 }
        }
        if (norm.startsWith('SELECT pg_advisory_xact_lock')) {
          await enqueueLockChain(lockChains, String(params[0] ?? 'global'), heldReleases)
          if (txSnapshot) txSnapshot = rows.map((r) => ({ ...r }))
          return { rows: [], rowCount: 1 }
        }
        return execCasTableQuery(txSnapshot ?? rows, norm, params, nextIso)
      },
      release: () => {
        txSnapshot = null
        releaseAll()
      },
    }
  })
  return { pool, rows }
}

async function withOptionalIsolatedRealPg(ddlSql: string, fn: (pool: pg.Pool) => Promise<void>): Promise<boolean> {
  const url = getTestDatabaseUrlForTempTables()
  const requireDb = process.env.CI === 'true' || process.env.REQUIRE_TEST_DB === '1'
  const admin = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 })
  try {
    await admin.connect()
  } catch (err) {
    await admin.end().catch(() => undefined)
    if (requireDb) throw err
    return false
  }
  const schema = `oc_steward_b1_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  try {
    const dbCheck = await admin.query<{ db: string }>('SELECT current_database() AS db')
    const dbName = dbCheck.rows[0]?.db ?? ''
    if (!dbName.endsWith('_test')) {
      if (requireDb) throw new Error(`withOptionalIsolatedRealPg refuses non-test database: ${dbName}`)
      return false
    }
    await admin.query(`CREATE SCHEMA "${schema}"`)
    await admin.query(`SET search_path TO "${schema}", public`)
    await admin.query(ddlSql)
    const pool = new pg.Pool({
      connectionString: url,
      max: 4,
      idleTimeoutMillis: 500,
      connectionTimeoutMillis: 2000,
      options: `-c search_path=${schema},public`,
    })
    try {
      await fn(pool)
    } finally {
      await pool.end()
    }
    return true
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined)
    await admin.end().catch(() => undefined)
  }
}

test('Steward-B1 & B2: Alias-consistent 403 across /api/media + /api/file, and 0 CAS calls on explicit node 401/403', async () => {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-steward-b12-'))
  try {
    const casDb = createTransactionalCasPgHarness()
    const { store: blobStore } = createMasterArtifactBlobStore({ openClaudeHome: tmpRoot, pgPool: casDb.pool })
    const secretRef = await blobStore.put({
      tenantId: 'c:42', kind: 'upload', bytes: Buffer.from('{"secret":"never-leak"}'),
      mimeType: 'application/json', logicalName: 'auth.json', containerRelativePath: 'uploads/auth.json',
    })
    await registerMasterMediaUploadInCas({
      blobStore, tenantId: 'c:42', kind: 'upload', filename: 'safe-cas.txt', bytes: Buffer.from('cas-copy'),
    })

    let nodeMode: 'missing' | 'auth401' | 'auth403' | 'deniedOutcome' = 'missing'
    let casCalls = 0
    const pullRemote = createCasBridgedRemoteMediaPuller({
      getBlobStore: () => { casCalls += 1; return blobStore },
      pullFromNodeAgent: async () => {
        if (nodeMode === 'auth401') throw new AgentAuthError('host-42', 401, 'bad psk')
        if (nodeMode === 'auth403') throw new AgentAuthError('host-42', 403, 'forbidden')
        return null
      },
    })
    const host = makeGatewayHost({
      handle: async () => false, handleWsUpgrade: () => false, shutdown: async () => undefined,
      resolveUserMediaDirs: async () => REMOTE_LOC,
      pullRemoteHostMedia: pullRemote,
      openRemoteHostMedia: async () => {
        if (nodeMode === 'auth401') throw new AgentAuthError('host-42', 401, 'bad psk')
        if (nodeMode === 'auth403') throw new AgentAuthError('host-42', 403, 'forbidden')
        return nodeMode === 'deniedOutcome' ? 'denied' : 'missing'
      },
      openCasMediaFallback: async (args: Parameters<NonNullable<CommercialHook['openCasMediaFallback']>>[0]) => {
        casCalls += 1
        return openMasterCasMediaFallback({ blobStore, ...args })
      },
    })

    await withFullMediaHttpServer(host, async (baseUrl) => {
      assert.equal((await fetch(`${baseUrl}/api/media/${secretRef.sha256}.json`, { headers: { 'x-oc-user-id': 'c:42' } })).status, 403)
      assert.equal((await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(`${REMOTE_UPLOADS}/${secretRef.sha256}.json`)}`, { headers: { 'x-oc-user-id': 'c:42' } })).status, 403)
      for (const mode of ['auth401', 'auth403', 'deniedOutcome'] as const) {
        nodeMode = mode
        casCalls = 0
        const res = await fetch(`${baseUrl}/api/media/safe-cas.txt`, { headers: { 'x-oc-user-id': 'c:42' } })
        assert.ok(res.status === 403 || res.status === 502)
        assert.equal(casCalls, 0)
      }
    })
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

async function runSameKindSiblingCleanupCase(blobStore: LocalCasArtifactBlobStore, tag: string): Promise<void> {
  const pair1Bytes = Buffer.from('identical-upload-bytes-alpha-and-beta')
  const pair2Bytes = Buffer.from('identical-upload-bytes-digest-and-named')
  const agedDigestName = `${createHash('sha256').update(pair2Bytes).digest('hex')}.txt`
  const remoteFiles = new Map<string, { bytes: Buffer; mtimeMs: number }>([
    [`${REMOTE_UPLOADS}/${agedDigestName}`, { bytes: pair2Bytes, mtimeMs: Date.now() - UPLOAD_RETENTION_MS - 60_000 }],
  ])
  const callbacks = createCasMediaChunkMirrorCallbacks(() => blobStore)
  await registerMasterMediaUploadInCas({ blobStore, tenantId: 'c:42', kind: 'upload', filename: 'alpha.txt', bytes: pair1Bytes })
  await registerMasterMediaUploadInCas({ blobStore, tenantId: 'c:42', kind: 'upload', filename: 'beta.txt', bytes: pair1Bytes })
  await callbacks.mirrorRemotePathBytes!(`${REMOTE_UPLOADS}/${agedDigestName}`, pair2Bytes)
  await registerMasterMediaUploadInCas({ blobStore, tenantId: 'c:42', kind: 'upload', filename: 'named.txt', bytes: pair2Bytes })

  const host = makeGatewayHost({
    handle: async () => false, handleWsUpgrade: () => false, shutdown: async () => undefined,
    resolveUserMediaDirs: async () => REMOTE_LOC,
    pushRemoteHostUpload: async () => undefined,
    sumRemoteUploadUsage: async () => {
      const files = [...remoteFiles.entries()].map(([p, v]) => ({ name: path.posix.basename(p), size: v.bytes.length, mtimeMs: v.mtimeMs }))
      return { usedBytes: files.reduce((a, f) => a + f.size, 0), truncated: false, files }
    },
    deleteRemoteHostUpload: async ({ remotePath }: Parameters<NonNullable<CommercialHook['deleteRemoteHostUpload']>>[0]) => {
      await callbacks.deleteRemotePathInCas!(remotePath)
      remoteFiles.delete(remotePath)
    },
    openRemoteHostMedia: async ({ remotePath, dest, onReady, isHead }: Parameters<NonNullable<CommercialHook['openRemoteHostMedia']>>[0]) => {
      const entry = remoteFiles.get(remotePath)
      if (!entry) return 'missing'
      if (!onReady({ size: entry.bytes.length, range: null, contentLength: entry.bytes.length })) return 'rejected'
      if (!isHead) dest.end(entry.bytes)
      return 'ok'
    },
    openCasMediaFallback: callbacks.openCasMediaFallback,
  })

  await withFullMediaHttpServer(host, async (baseUrl) => {
    const deletedAlpha = await deleteMasterMediaUploadInCas({ blobStore, tenantId: 'c:42', kind: 'upload', filename: 'alpha.txt' })
    assert.equal(deletedAlpha, 1)
    assert.equal((await fetch(`${baseUrl}/api/media/alpha.txt`, { headers: { 'x-oc-user-id': 'c:42' } })).status, 404)
    assert.equal((await fetch(`${baseUrl}/api/media/alpha.txt`, { method: 'HEAD', headers: { 'x-oc-user-id': 'c:42' } })).status, 404)
    const betaGet = await fetch(`${baseUrl}/api/media/beta.txt`, { headers: { 'x-oc-user-id': 'c:42' } })
    assert.equal(betaGet.status, 200)
    assert.equal(await betaGet.text(), pair1Bytes.toString('utf8'))
    assert.equal((await fetch(`${baseUrl}/api/media/beta.txt`, { method: 'HEAD', headers: { 'x-oc-user-id': 'c:42' } })).status, 200)

    const initRes = await fetch(`${baseUrl}/api/uploads/init`, {
      method: 'POST',
      headers: { 'x-oc-user-id': 'c:42', 'content-type': 'application/json' },
      body: JSON.stringify({ filename: `fresh-${tag}.txt`, size: 12, mimeType: 'text/plain' }),
    })
    assert.equal(initRes.status, 200)
    assert.equal(remoteFiles.has(`${REMOTE_UPLOADS}/${agedDigestName}`), false)
    assert.equal((await fetch(`${baseUrl}/api/media/${agedDigestName}`, { headers: { 'x-oc-user-id': 'c:42' } })).status, 404)
    assert.equal((await fetch(`${baseUrl}/api/media/${agedDigestName}`, { method: 'HEAD', headers: { 'x-oc-user-id': 'c:42' } })).status, 404)
    const namedGet = await fetch(`${baseUrl}/api/media/named.txt`, { headers: { 'x-oc-user-id': 'c:42' } })
    assert.equal(namedGet.status, 200)
    assert.equal(await namedGet.text(), pair2Bytes.toString('utf8'))
    assert.equal((await fetch(`${baseUrl}/api/media/named.txt`, { method: 'HEAD', headers: { 'x-oc-user-id': 'c:42' } })).status, 200)
  })
}

test('Steward-R3-B1: Real cleanup deletes exact logical name without harming same-kind shared-sha256 siblings (PG & non-PG)', async () => {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-steward-r3-b1-'))
  const [origHome, origSessionsDb, origUploadsDir] = [paths.home, paths.sessionsDb, paths.uploadsDir]
  try {
    await mkdir(path.join(tmpRoot, 'agents'), { recursive: true })
    paths.home = tmpRoot
    paths.sessionsDb = path.join(tmpRoot, 'sessions.db')
    paths.uploadsDir = path.join(tmpRoot, 'uploads-staging')
    getSessionsDb()

    const pgHarness = createTransactionalCasPgHarness()
    const { store: pgStore } = createMasterArtifactBlobStore({ openClaudeHome: path.join(tmpRoot, 'pg-home'), pgPool: pgHarness.pool })
    await runSameKindSiblingCleanupCase(pgStore, 'pg')

    const diskStore = new LocalCasArtifactBlobStore({ rootDir: path.join(tmpRoot, 'disk-cas') })
    await runSameKindSiblingCleanupCase(diskStore, 'disk')
  } finally {
    closeSessionsDb()
    paths.home = origHome
    paths.sessionsDb = origSessionsDb
    paths.uploadsDir = origUploadsDir
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

async function verifyLateMirrorNeverResurrects(
  blobStore: LocalCasArtifactBlobStore,
  pauseNextMirrorTx: (gate: Promise<void>, onReached: () => void) => void,
): Promise<void> {
  const staleBytes = Buffer.from('stale-mirror-read-before-delete')
  const freshBytes = Buffer.from('fresh-explicit-upload-after-delete')
  const targetName = 'race-target.txt'
  const host = makeGatewayHost({
    handle: async () => false, handleWsUpgrade: () => false, shutdown: async () => undefined,
    resolveUserMediaDirs: async () => REMOTE_LOC,
    openRemoteHostMedia: async () => 'missing',
    openCasMediaFallback: (args: Parameters<NonNullable<CommercialHook['openCasMediaFallback']>>[0]) =>
      openMasterCasMediaFallback({ blobStore, ...args }),
  })

  await withFullMediaHttpServer(host, async (baseUrl) => {
    const mirrorPaused = createDeferred()
    const releaseMirror = createDeferred()
    const preReadBaseline = await captureCasMediaWriteBaseline({ blobStore, tenantId: 'c:42', kind: 'upload', filename: targetName })
    pauseNextMirrorTx(releaseMirror.promise, mirrorPaused.resolve)
    const inflightMirror = registerMasterMediaUploadInCas({
      blobStore, tenantId: 'c:42', kind: 'upload', filename: targetName, bytes: staleBytes, writeBaseline: preReadBaseline,
    })
    try {
      await Promise.race([mirrorPaused.promise, inflightMirror])
      const deletedRows = await deleteMasterMediaUploadInCas({ blobStore, tenantId: 'c:42', kind: 'upload', filename: targetName })
      assert.equal(deletedRows, 0)
    } finally {
      releaseMirror.resolve()
    }
    assert.equal(await inflightMirror, null)

    assert.equal((await fetch(`${baseUrl}/api/media/${targetName}`, { headers: { 'x-oc-user-id': 'c:42' } })).status, 404)
    assert.equal((await fetch(`${baseUrl}/api/media/${targetName}`, { method: 'HEAD', headers: { 'x-oc-user-id': 'c:42' } })).status, 404)

    const freshRef = await registerMasterMediaUploadInCas({
      blobStore, tenantId: 'c:42', kind: 'upload', filename: targetName, bytes: freshBytes,
    })
    assert.ok(freshRef)
    const freshGet = await fetch(`${baseUrl}/api/media/${targetName}`, { headers: { 'x-oc-user-id': 'c:42' } })
    assert.equal(freshGet.status, 200)
    assert.equal(await freshGet.text(), freshBytes.toString('utf8'))
  })
}

const ARTIFACT_BLOBS_DDL = `
  CREATE TABLE artifact_blobs (
    blob_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes BIGINT NOT NULL,
    mime_type TEXT NOT NULL, kind TEXT NOT NULL, logical_name TEXT, container_relative_path TEXT,
    storage_backend TEXT NOT NULL DEFAULT 'local_cas', storage_uri TEXT NOT NULL,
    deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`

test('Steward-R3-B2: Delete vs late in-flight mirror serializes on advisory lock + tombstone without resurrection', async () => {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-steward-r3-b2-'))
  try {
    let interceptOnce: (() => Promise<void>) | undefined
    const casHarness = createTransactionalCasPgHarness({
      onBeforeConnectTx: async () => {
        const fn = interceptOnce
        interceptOnce = undefined
        if (fn) await fn()
      },
    })
    const { store: harnessStore } = createMasterArtifactBlobStore({ openClaudeHome: path.join(tmpRoot, 'harness'), pgPool: casHarness.pool })
    await verifyLateMirrorNeverResurrects(harnessStore, (gate, onReached) => {
      interceptOnce = async () => { onReached(); await gate }
    })

    const ranRealPg = await withOptionalIsolatedRealPg(ARTIFACT_BLOBS_DDL, async (realPool) => {
      let realIntercept: (() => Promise<void>) | undefined
      const interceptingPool: Parameters<typeof createMasterArtifactBlobStore>[0]['pgPool'] = {
        query: (sql, params) => realPool.query(sql, params),
        connect: async () => {
          const fn = realIntercept
          realIntercept = undefined
          if (fn) await fn()
          return realPool.connect()
        },
      }
      const { store: realStore } = createMasterArtifactBlobStore({
        openClaudeHome: path.join(tmpRoot, 'real-pg'),
        pgPool: interceptingPool,
      })
      await verifyLateMirrorNeverResurrects(realStore, (gate, onReached) => {
        realIntercept = async () => { onReached(); await gate }
      })
    })
    if (process.env.CI === 'true' || process.env.REQUIRE_TEST_DB === '1') {
      assert.equal(ranRealPg, true)
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

test('Steward-R3-B3: Ordinary put and PG mirror share storePhysicalObject maxBlobBytes=4 quota with 0 residual artifacts', async () => {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-steward-r3-b3-'))
  try {
    const casHarness = createTransactionalCasPgHarness()
    const { store, rootDir } = createMasterArtifactBlobStore({ openClaudeHome: tmpRoot, pgPool: casHarness.pool, maxBlobBytes: 4 })
    const putOk = await store.put({ tenantId: 'c:42', kind: 'upload', bytes: Buffer.from('abcd'), mimeType: 'text/plain', logicalName: 'put4.txt' })
    assert.equal(putOk.sizeBytes, 4)
    const mirrorOk = await registerMasterMediaUploadInCas({ blobStore: store, tenantId: 'c:42', kind: 'upload', filename: 'mirror4.txt', bytes: Buffer.from('efgh') })
    assert.ok(mirrorOk && mirrorOk.sizeBytes === 4)
    assert.equal(casHarness.rows.length, 2)

    const [fivePut, fiveMirror] = [Buffer.from('12345'), Buffer.from('67890')]
    const [fivePutSha, fiveMirrorSha] = [
      createHash('sha256').update(fivePut).digest('hex'),
      createHash('sha256').update(fiveMirror).digest('hex'),
    ]
    await assert.rejects(() => store.put({ tenantId: 'c:42', kind: 'upload', bytes: fivePut, mimeType: 'text/plain', logicalName: 'put5.txt' }), /BLOB_SIZE_LIMIT_EXCEEDED/)
    await assert.rejects(() => registerMasterMediaUploadInCas({ blobStore: store, tenantId: 'c:42', kind: 'upload', filename: 'mirror5.txt', bytes: fiveMirror }), /BLOB_SIZE_LIMIT_EXCEEDED/)

    assert.equal(await lstat(path.join(rootDir, 'objects', fivePutSha.slice(0, 2), fivePutSha)).catch(() => null), null)
    assert.equal(await lstat(path.join(rootDir, 'objects', fiveMirrorSha.slice(0, 2), fiveMirrorSha)).catch(() => null), null)
    assert.equal((await readdir(path.join(rootDir, 'objects'))).length, 2)
    assert.equal(casHarness.rows.length, 2)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

function buildPlacementCandidateFixture(nowMs: number) {
  const reg = loadRemoteDriverRegistry().get('cc')!
  const policySha256 = 'c'.repeat(64)
  const observedAt = new Date(nowMs - 5_000).toISOString()
  const snap = {
    schemaVersion: 4 as const, engineId: 'cc', driverId: 'cc', driverVersion: reg.driverVersion,
    source: 'cli:probe' as const, freshness: 'cli-observed' as const, authPresent: true, accountObserved: true,
    cliVersion: '2.1.112', cliSha256: HEX64_A, rawResponseSha256: 'b'.repeat(64), observedAt,
    models: [{ upstreamModelId: 'claude-sonnet-4-6', displayName: 'claude-sonnet-4-6', supportsVision: true, supportedEfforts: ['low', 'medium', 'high'] as const, defaultEffort: 'medium' as const, supportsAdaptiveThinking: true }],
  }
  const fp = computeProbeFingerprintTs(snap, { driverDigest: reg.driverDigest, coreDigest: reg.coreDigest, policySha256 })
  return { reg, policySha256, observedAt, snap, fp }
}

function createTwoClientModelLockHarness(nowMs: number) {
  const { policySha256, observedAt, snap, fp } = buildPlacementCandidateFixture(nowMs)
  let bindingEnabled = true
  const committedPlacements: string[] = []
  const lockChains = new Map<string, Promise<void>>()
  let onAfterDisableUpdateBeforeCommit: (() => Promise<void>) | undefined
  let onBeforeInsertPlacement: (() => Promise<void>) | undefined

  const makeClient = () => {
    let txEnabled: boolean | null = null
    let pendingPlacementOp: string | null = null
    const held: Array<() => void> = []
    const releaseLocks = () => {
      while (held.length > 0) held.pop()!()
    }
    return {
      query: async (sql: string, params: readonly unknown[] = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim()
        if (norm === 'BEGIN') {
          txEnabled = bindingEnabled
          pendingPlacementOp = null
          return { rows: [], rowCount: 0 }
        }
        if (norm === 'COMMIT') {
          if (txEnabled !== null) bindingEnabled = txEnabled
          if (pendingPlacementOp) committedPlacements.push(pendingPlacementOp)
          txEnabled = null
          pendingPlacementOp = null
          releaseLocks()
          return { rows: [], rowCount: 0 }
        }
        if (norm === 'ROLLBACK') {
          txEnabled = null
          pendingPlacementOp = null
          releaseLocks()
          return { rows: [], rowCount: 0 }
        }
        if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/i.test(norm)) return { rows: [], rowCount: 0 }
        if (norm.startsWith('SELECT pg_advisory_xact_lock')) {
          await enqueueLockChain(lockChains, String(params[0]), held)
          txEnabled = bindingEnabled
          return { rows: [], rowCount: 1 }
        }
        if (norm.startsWith('UPDATE model_logical_pool_bindings')) {
          txEnabled = Boolean(params[3])
          const hook = onAfterDisableUpdateBeforeCommit
          onAfterDisableUpdateBeforeCommit = undefined
          if (hook) await hook()
          return { rows: [{ binding_id: 1 }], rowCount: 1 }
        }
        if (norm.includes('FROM model_logical_pool_bindings')) {
          const curEnabled = txEnabled ?? bindingEnabled
          if ((norm.includes('enabled = TRUE') || norm.includes(') = TRUE')) && !curEnabled) {
            return { rows: [], rowCount: 0 }
          }
          return {
            rows: [{ logical_model_id: 'claude-sonnet-4-6', pool_kind: 'remote_pool', driver_id: 'cc', canonical_model_id: 'claude-sonnet-4-6-remote', priority: 10, enabled: curEnabled, capabilities_json: {} }],
            rowCount: 1,
          }
        }
        if (norm.includes('FROM remote_model_offers')) {
          return {
            rows: [{
              id: PROFILE_STICKY, profile_id: PROFILE_STICKY, node_id: NODE_STICKY, driver_id: 'cc', engine: 'ccb',
              profile_name: 'prof-sticky', status: 'active', disabled_by: null, execution_ready: true,
              execution_manifest: { policySha256 }, verified_fingerprint: fp, probe_snapshot: snap,
              probed_at: observedAt, last_probe_ok_at: observedAt, weight: 100, health_score: 100,
              max_concurrent_lanes: 5, active_slots: 0, hot_slots: 0, max_hot_slots: 5,
              upstream_model_id: 'claude-sonnet-4-6', canonical_model_id: 'claude-sonnet-4-6-remote',
              label: 'node-sticky', ssh_host: '10.10.0.1', ssh_port: 22, ssh_user: 'ubuntu',
              host_key_fp: 'SHA256:nodeSticky', key_id: 'rpoolv4', rtt_ms_p50: 10, node_status: 'active', has_healthy_legacy_offer: false,
            }],
            rowCount: 1,
          }
        }
        if (norm.startsWith('INSERT INTO remote_agent_bindings')) {
          const hook = onBeforeInsertPlacement
          onBeforeInsertPlacement = undefined
          if (hook) await hook()
          pendingPlacementOp = String(params[0])
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      },
      release: releaseLocks,
    }
  }

  const pool = new pg.Pool({ max: 1, idleTimeoutMillis: 1 })
  Reflect.set(pool, 'connect', async () => makeClient())
  Reflect.set(pool, 'query', async (sql: string, params?: readonly unknown[]) => makeClient().query(sql, params))
  return {
    pool,
    committedPlacements,
    setEnableState: (v: boolean) => { bindingEnabled = v },
    setDisableCommitHook: (fn: () => Promise<void>) => { onAfterDisableUpdateBeforeCommit = fn },
    setBeforeInsertHook: (fn: () => Promise<void>) => { onBeforeInsertPlacement = fn },
  }
}

const PLACEMENT_SERIALIZATION_DDL = `
  CREATE TABLE model_catalog (
    entry_id BIGSERIAL PRIMARY KEY, model_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active'
  );
  CREATE TABLE model_logical_pool_bindings (
    binding_id BIGSERIAL PRIMARY KEY, logical_model_id TEXT NOT NULL, pool_kind TEXT NOT NULL, driver_id TEXT NOT NULL,
    canonical_model_id TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 100, capabilities_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (logical_model_id, pool_kind, driver_id)
  );
  CREATE TABLE remote_agent_nodes (
    id UUID PRIMARY KEY, label TEXT NOT NULL, ssh_host TEXT NOT NULL, ssh_port INTEGER NOT NULL DEFAULT 22,
    ssh_user TEXT NOT NULL, host_key_fp TEXT NOT NULL, key_id TEXT NOT NULL, rtt_ms_p50 INTEGER,
    status TEXT NOT NULL DEFAULT 'active', disabled_by TEXT,
    node_os TEXT NOT NULL DEFAULT 'linux', home_dir TEXT DEFAULT NULL, python_path TEXT NOT NULL DEFAULT '/usr/bin/python3'
  );
  CREATE TABLE remote_agent_profiles (
    id UUID PRIMARY KEY, node_id UUID NOT NULL REFERENCES remote_agent_nodes(id), profile_name TEXT NOT NULL,
    engine TEXT NOT NULL, driver_id TEXT, status TEXT NOT NULL DEFAULT 'active', disabled_by TEXT,
    weight INTEGER NOT NULL DEFAULT 100, health_score INTEGER NOT NULL DEFAULT 100, max_concurrent_lanes INTEGER NOT NULL DEFAULT 5,
    active_slots INTEGER NOT NULL DEFAULT 0, hot_slots INTEGER NOT NULL DEFAULT 0, max_hot_slots INTEGER NOT NULL DEFAULT 5,
    execution_ready BOOLEAN NOT NULL DEFAULT TRUE, execution_manifest JSONB NOT NULL DEFAULT '{}'::jsonb,
    verified_fingerprint TEXT, probe_snapshot JSONB, probed_at TIMESTAMPTZ, last_probe_ok_at TIMESTAMPTZ,
    auth_epoch TEXT NOT NULL DEFAULT 'epoch-1'
  );
  CREATE TABLE remote_model_offers (
    id TEXT PRIMARY KEY, profile_id UUID NOT NULL REFERENCES remote_agent_profiles(id),
    upstream_model_id TEXT NOT NULL, canonical_model_id TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE
  );
  CREATE TABLE remote_agent_bindings (
    operation_id UUID PRIMARY KEY, run_id UUID NOT NULL, uid TEXT NOT NULL, container_db_id TEXT NOT NULL,
    docker_id TEXT NOT NULL, session_key TEXT NOT NULL, node_id UUID NOT NULL, profile_id UUID NOT NULL,
    canonical_model_id TEXT NOT NULL, native_session_id TEXT, state TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
    engine TEXT NOT NULL, backend_kind TEXT NOT NULL, generation TEXT NOT NULL, auth_epoch TEXT NOT NULL,
    manifest_sha256 TEXT NOT NULL, recovery_spec JSONB NOT NULL, remote_start_attempted BOOLEAN NOT NULL DEFAULT FALSE,
    no_host_effect_proven BOOLEAN NOT NULL DEFAULT FALSE, remote_protocol_version INTEGER NOT NULL DEFAULT 4,
    engine_id TEXT, driver_id TEXT, driver_version TEXT, driver_digest TEXT, core_digest TEXT,
    probe_fingerprint TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE request_finalize_journal (
    request_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, state TEXT NOT NULL, ctx JSONB NOT NULL DEFAULT '{}'::jsonb
  );
`

async function verifyRealPgModelDisableSerialization(realPool: pg.Pool, nowMs: number, tmpRoot: string): Promise<void> {
  const drainGate = new RemoteReleaseDrainCoordinator()
  const { policySha256, observedAt, snap, fp } = buildPlacementCandidateFixture(nowMs)
  await realPool.query(`INSERT INTO remote_agent_nodes (id, label, ssh_host, ssh_port, ssh_user, host_key_fp, key_id, rtt_ms_p50) VALUES ($1, 'node-1', '10.10.0.1', 22, 'ubuntu', 'SHA256:n1', 'rpoolv4', 10)`, [NODE_STICKY])
  await realPool.query(`INSERT INTO remote_agent_profiles (id, node_id, profile_name, engine, driver_id, execution_ready, execution_manifest, verified_fingerprint, probe_snapshot, probed_at, last_probe_ok_at) VALUES ($1, $2, 'prof-1', 'ccb', 'cc', TRUE, $3::jsonb, $4, $5::jsonb, $6, $6)`, [PROFILE_STICKY, NODE_STICKY, JSON.stringify({ policySha256 }), fp, JSON.stringify(snap), observedAt])
  await realPool.query(`INSERT INTO remote_model_offers (id, profile_id, upstream_model_id, canonical_model_id, enabled) VALUES ('offer-1', $1, 'claude-sonnet-4-6', 'claude-sonnet-4-6-remote', TRUE)`, [PROFILE_STICKY])
  const realBindingStore = new PgLogicalModelBindingStore(realPool)
  await realBindingStore.upsertPoolBinding({
    logicalModelId: 'claude-sonnet-4-6', poolKind: 'remote_pool', driverId: 'cc', canonicalModelId: 'claude-sonnet-4-6-remote', priority: 10, enabled: true,
    capabilities: { logicalModel: 'claude-sonnet-4-6', supportsVision: true, supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportedServiceTiers: ['standard'], supportsReadOnly: true, supportsConsultTurn: true, supportsHermeticNoTools: true, supportsSwarm: true },
  })
  const connA = await realPool.connect()
  let txOpen = false
  let connBPlacement: Promise<unknown> | undefined
  try {
    await connA.query('BEGIN')
    txOpen = true
    await connA.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['model-binding:claude-sonnet-4-6'])
    await connA.query(`UPDATE model_logical_pool_bindings SET enabled = FALSE, updated_at = NOW() WHERE logical_model_id = 'claude-sonnet-4-6' AND pool_kind = 'remote_pool' AND driver_id = 'cc'`)
    let connBSettledBeforeCommit = false
    connBPlacement = placeRemoteDriverLane(
      { uid: 42, containerDbId: '101', dockerId: HEX64_A, sessionKey: 'agent:main:webchat:dm:real_pg_two_conn', canonicalModel: 'claude-sonnet-4-6-remote', driverId: 'cc' },
      { pool: realPool, drainGate, now: () => nowMs, localSandboxDir: tmpRoot },
    ).finally(() => { connBSettledBeforeCommit = true })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(connBSettledBeforeCommit, false)
    await connA.query('COMMIT')
    txOpen = false
    await assert.rejects(() => connBPlacement!, /CAPABILITY_UNSATISFIED/)
  } finally {
    if (txOpen) {
      await connA.query('ROLLBACK').catch(() => undefined)
    }
    connA.release()
    await connBPlacement?.catch(() => undefined)
  }
  const countRes = await realPool.query<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM remote_agent_bindings')
  assert.equal(countRes.rows[0]?.cnt, 0)
}

test('Steward-R3-B4 & B5: Model disable and placement serialize on shared logicalModelId lock with 0 post-disable bindings', async () => {
  const tmpRoot = await mkdtemp('/tmp/oc-drvtest-steward-b45-')
  try {
    const nowMs = Date.parse('2026-11-28T12:00:00.000Z')
    const drainGate = new RemoteReleaseDrainCoordinator()
    const harness = createTwoClientModelLockHarness(nowMs)
    const bindingStore = new PgLogicalModelBindingStore(harness.pool)

    const disableHoldingLock = createDeferred()
    const allowDisableCommit = createDeferred()
    harness.setDisableCommitHook(async () => {
      disableHoldingLock.resolve()
      await allowDisableCommit.promise
    })
    const disablePromise = bindingStore.setPoolBindingEnabled('claude-sonnet-4-6', 'remote_pool', 'cc', false)
    let placementPromise: Promise<unknown> | undefined
    try {
      await Promise.race([disableHoldingLock.promise, disablePromise])
      placementPromise = placeRemoteDriverLane(
        { uid: 42, containerDbId: '101', dockerId: HEX64_A, sessionKey: 'agent:main:webchat:dm:interleaved_disable_first', canonicalModel: 'claude-sonnet-4-6-remote', driverId: 'cc' },
        { pool: harness.pool, drainGate, now: () => nowMs, localSandboxDir: tmpRoot },
      )
    } finally {
      allowDisableCommit.resolve()
    }
    assert.equal(await disablePromise, true)
    await assert.rejects(() => placementPromise!, /CAPABILITY_UNSATISFIED/)
    assert.equal(harness.committedPlacements.length, 0)

    await assert.rejects(() => selectSelfhostRemoteDriverViaUnifiedRouter(harness.pool, { selfhost: true, uid: 42, sessionKey: 'agent:main:webchat:dm:s1', canonicalModel: 'claude-sonnet-4-6-remote', engine: 'ccb' }, { now: () => nowMs }), /CAPABILITY_UNSATISFIED/)
    await assert.rejects(() => placeSelfhostRemoteLaneOnce({ uid: 42, containerDbId: '101', dockerId: HEX64_A, sessionKey: 'agent:main:webchat:dm:s1', canonicalModel: 'claude-sonnet-4-6-remote', engine: 'ccb' }, { getPool: () => harness.pool, drainGate, controllerPath: '/nonexistent/controller.py', v4PlacementOptions: { now: () => nowMs, localSandboxDir: tmpRoot } }), /CAPABILITY_UNSATISFIED/)

    harness.setEnableState(true)
    const placementAtInsert = createDeferred()
    const releaseInsert = createDeferred()
    harness.setBeforeInsertHook(async () => {
      placementAtInsert.resolve()
      await releaseInsert.promise
    })
    const inFlightPlacement = placeRemoteDriverLane(
      { uid: 42, containerDbId: '101', dockerId: HEX64_A, sessionKey: 'agent:main:webchat:dm:placement_first_serial', canonicalModel: 'claude-sonnet-4-6-remote', driverId: 'cc' },
      { pool: harness.pool, drainGate, now: () => nowMs, localSandboxDir: tmpRoot },
    )
    let blockedDisable: Promise<boolean> | undefined
    try {
      await Promise.race([placementAtInsert.promise, inFlightPlacement])
      let disableFinishedEarly = false
      blockedDisable = bindingStore.setPoolBindingEnabled('claude-sonnet-4-6', 'remote_pool', 'cc', false).then((r) => {
        disableFinishedEarly = true
        return r
      })
      await new Promise((r) => setTimeout(r, 25))
      assert.equal(disableFinishedEarly, false)
    } finally {
      releaseInsert.resolve()
    }
    await inFlightPlacement
    assert.equal(await blockedDisable, true)
    assert.equal(harness.committedPlacements.length, 1)

    const ranRealPg = await withOptionalIsolatedRealPg(PLACEMENT_SERIALIZATION_DDL, (realPool) =>
      verifyRealPgModelDisableSerialization(realPool, nowMs, tmpRoot),
    )
    if (process.env.CI === 'true' || process.env.REQUIRE_TEST_DB === '1') {
      assert.equal(ranRealPg, true)
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

test('Steward-R4-B2: createRemoteHostChunkHooks threads pre-upload delete fence so late mirror cannot resurrect deleted uploads', async () => {
  const { createRemoteHostChunkHooks } = await import('../compute-pool/remoteHostChunkHooks.js')
  const { createCasMediaChunkMirrorCallbacks } = await import('../agent-sandbox/artifactBlobRuntime.js')
  const { readFile, writeFile } = await import('node:fs/promises')
  const { PassThrough } = await import('node:stream')
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-928-steward-r4-hooks-'))
  try {
    const casHarness = createTransactionalCasPgHarness()
    const { store } = createMasterArtifactBlobStore({
      openClaudeHome: tmpRoot,
      pgPool: casHarness.pool,
      bridgeSecret: 'steward-r4-hooks-secret',
    })
    const remoteFiles = new Map<string, Buffer>()
    const remotePath = `${REMOTE_UPLOADS}/race-upload.txt`
    const localV1 = path.join(tmpRoot, 'v1.txt')
    const localV2 = path.join(tmpRoot, 'v2.txt')
    await writeFile(localV1, Buffer.from('stale-v1-bytes'))
    await writeFile(localV2, Buffer.from('fresh-v2-bytes'))

    const mirrorReadPaused = createDeferred()
    const resumeMirrorRead = createDeferred()
    let pauseFirstRead = true
    const dummyTarget = { hostId: 'host-1', url: 'http://127.0.0.1:0', psk: Buffer.alloc(0) } as never

    const hooks = createRemoteHostChunkHooks(
      createCasMediaChunkMirrorCallbacks(() => store),
      {
        resolveTarget: async () => dummyTarget,
        putFileFromPath: async (_t, rPath, lPath) => {
          remoteFiles.set(rPath, await readFile(lPath))
        },
        readLocalFile: async (lPath) => {
          const buf = await readFile(lPath)
          if (pauseFirstRead) {
            pauseFirstRead = false
            mirrorReadPaused.resolve()
            await resumeMirrorRead.promise
          }
          return buf
        },
        assembleFiles: async (_t, req) => {
          const body = Buffer.from('chunked-stale-bytes')
          const sha256 = createHash('sha256').update(body).digest('hex')
          remoteFiles.set(`${req.remoteDir}/${sha256}.${req.ext}`, body)
          return { sha256, size: body.byteLength }
        },
        getFile: async (_t, rPath) => {
          const hit = remoteFiles.get(rPath)
          if (!hit) throw new Error('ENOENT')
          return hit
        },
        deleteFile: async (_t, rPath) => {
          remoteFiles.delete(rPath)
        },
      },
    )

    const probeCas = async (filename: string, isHead: boolean): Promise<{ status: number; body: Buffer }> => {
      const dest = new PassThrough()
      const chunks: Buffer[] = []
      dest.on('data', (c: Buffer) => chunks.push(c))
      const res = await hooks.openCasMediaFallback!({
        userId: 'c:42',
        filename,
        dest,
        isHead,
        onReady: () => true,
      })
      return { status: res === 'ok' ? 200 : 404, body: Buffer.concat(chunks) }
    }

    // 1. Single-shot pushRemoteHostUploadFromPath: upload writes remote -> pause mirror read -> deleteRemoteHostUpload -> resume mirror
    const stalePush = hooks.pushRemoteHostUploadFromPath!({
      hostUuid: 'host-1',
      remotePath,
      localPath: localV1,
      length: Buffer.byteLength('stale-v1-bytes'),
    })
    await mirrorReadPaused.promise
    assert.equal(remoteFiles.has(remotePath), true)
    await hooks.deleteRemoteHostUpload!({ hostUuid: 'host-1', remotePath })
    assert.equal(remoteFiles.has(remotePath), false)
    resumeMirrorRead.resolve()
    await stalePush

    assert.equal((await probeCas('race-upload.txt', false)).status, 404)
    assert.equal((await probeCas('race-upload.txt', true)).status, 404)

    // 2. Fresh upload started AFTER delete completes succeeds immediately and serves 200 with fresh bytes
    await hooks.pushRemoteHostUploadFromPath!({
      hostUuid: 'host-1',
      remotePath,
      localPath: localV2,
      length: Buffer.byteLength('fresh-v2-bytes'),
    })
    const freshGet = await probeCas('race-upload.txt', false)
    assert.equal(freshGet.status, 200)
    assert.equal(freshGet.body.toString('utf8'), 'fresh-v2-bytes')
    assert.equal((await probeCas('race-upload.txt', true)).status, 200)

    // 3. Chunked upload: part upload captures earliest start fence by uploadId; delete before assemble mirror rejects late mirror
    const uploadId = 'a'.repeat(32)
    const remoteDir = REMOTE_UPLOADS
    const partLocal = path.join(tmpRoot, 'part0.bin')
    await writeFile(partLocal, Buffer.from('chunked-stale-bytes'))
    await hooks.pushRemoteHostUploadFromPath!({
      hostUuid: 'host-1',
      remotePath: `${remoteDir}/.part-${uploadId}-0`,
      localPath: partLocal,
      length: Buffer.byteLength('chunked-stale-bytes'),
    })
    const expectedSha = createHash('sha256').update(Buffer.from('chunked-stale-bytes')).digest('hex')
    const chunkFinalName = `${expectedSha}.txt`
    await new Promise((r) => setTimeout(r, 5))
    await hooks.deleteRemoteHostUpload!({ hostUuid: 'host-1', remotePath: `${remoteDir}/${chunkFinalName}` })
    await hooks.assembleRemoteHostUpload!({
      hostUuid: 'host-1',
      remoteDir,
      uploadId,
      count: 1,
      ext: 'txt',
      expectedSize: Buffer.byteLength('chunked-stale-bytes'),
    })
    assert.equal((await probeCas(chunkFinalName, false)).status, 404)
    assert.equal((await probeCas(chunkFinalName, true)).status, 404)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})
