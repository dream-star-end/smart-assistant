/**
 * Unit & local HTTP tests for cold user Docker volume file archival and on-demand 404 rehydration.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import {
  type IncomingMessage,
  type RequestOptions,
  type ServerResponse,
  createServer,
  request as httpRequest,
} from 'node:http'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import {
  COLD_ARCHIVE_MANIFEST_FILENAME,
  type ColdVolumeFileBlobStore,
  type ColdVolumeFilePool,
  type ColdVolumeFileRehydrator,
  type ColdVolumeFileState,
  archiveSingleVolumeFile,
  createColdVolumeFileRehydrator,
  extractColdVolumeMediaCandidates,
  extractColdVolumeRelPathFromContainerPath,
  normalizeColdVolumeRelPath,
  registerDefaultColdVolumeFileRehydrator,
  resolveColdVolumeCandidatesForProxyUrl,
  resolveColdVolumeFileR2ConfigFromEnv,
} from '../agent-sandbox/coldVolumeFiles.js'
import type { V3ContainerStatus, V3SupervisorDeps } from '../agent-sandbox/v3supervisor.js'
import { KNOWN_ENV_KEYS, L0_SECRET_ENV_KEYS } from '../configRegistry/index.js'
import {
  __resetInflightForTest,
  containerFileProxy,
} from '../http/containerFileProxy.js'
import { buildContainerOfficePreviewDeps } from '../http/containerOfficePreviewProxy.js'
import type { RequestContext } from '../http/routes/routeContext.js'
import type { CommercialHttpDeps } from '../http/routes/shared.js'
import { getRuntimeChannel } from '../runtimeChannel.js'

const BRIDGE_SECRET = 'test-cold-rehydrate-bridge-secret'
const TEST_BRIDGE_PREFIX = getRuntimeChannel() === 'v5' ? '172.31.0' : '172.30.0'

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
}

interface StoredRow {
  user_id: string
  rel_path: string
  sha256: string
  size_bytes: string
  orig_mtime_ms: string
  cold_blob_ref: string
  state: ColdVolumeFileState
  rehydrated_at: string | null
}

function createInMemoryColdFilePool() {
  const rows = new Map<string, StoredRow>()
  const keyOf = (uid: string, relPath: string) => `${uid}:${relPath}`

  const pool: ColdVolumeFilePool = {
    async query<T extends Record<string, unknown>>(sql: string, values: readonly unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim()
      if (normalized.startsWith('SELECT rel_path, sha256')) {
        const uid = String(values[0])
        const candidates = (values[1] as string[]) ?? []
        for (const cand of candidates) {
          const row = rows.get(keyOf(uid, cand))
          if (row && row.state === 'archived') {
            return { rows: [row as unknown as T], rowCount: 1 }
          }
        }
        return { rows: [], rowCount: 0 }
      }
      if (normalized.startsWith('INSERT INTO cold_volume_files')) {
        const uid = String(values[0])
        const relPath = String(values[1])
        const state = String(values[6]) as ColdVolumeFileState
        const prev = rows.get(keyOf(uid, relPath))
        rows.set(keyOf(uid, relPath), {
          user_id: uid,
          rel_path: relPath,
          sha256: String(values[2]),
          size_bytes: String(values[3]),
          orig_mtime_ms: String(values[4]),
          cold_blob_ref: String(values[5]),
          state,
          rehydrated_at: state === 'archived' ? null : (prev?.rehydrated_at ?? null),
        })
        return { rows: [], rowCount: 1 }
      }
      if (normalized.includes("SET state = 'rehydrated'")) {
        const uid = String(values[0])
        const relPath = String(values[1])
        const row = rows.get(keyOf(uid, relPath))
        if (row && row.state === 'archived') {
          row.state = 'rehydrated'
          row.rehydrated_at = new Date().toISOString()
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (normalized.includes("SET state = 'backed_up'")) {
        const uid = String(values[0])
        const relPath = String(values[1])
        const row = rows.get(keyOf(uid, relPath))
        if (row) {
          row.state = 'backed_up'
          return { rows: [], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      throw new Error(`Unexpected SQL in mock pool: ${normalized}`)
    },
  }

  return { pool, rows }
}

function createInMemoryCasStore(opts?: {
  readDelayMs?: number
  corruptReadSha?: string
  failVerify?: boolean
}) {
  const objects = new Map<string, Buffer>()
  let readCalls = 0
  let storeCalls = 0

  const store: ColdVolumeFileBlobStore = {
    async storePhysicalObject(bytes: Uint8Array) {
      storeCalls += 1
      const buf = Buffer.from(bytes)
      const sha256 = sha256Hex(buf)
      objects.set(sha256, buf)
      return { sha256, sizeBytes: buf.byteLength, storageUri: `cas://sha256/${sha256}` }
    },
    async readPhysicalObject(sha256: string) {
      readCalls += 1
      if (opts?.readDelayMs) {
        await new Promise((r) => setTimeout(r, opts.readDelayMs))
      }
      const buf = objects.get(sha256)
      if (!buf) return null
      if (opts?.corruptReadSha === sha256) {
        return Buffer.from('corrupted-bytes-mismatch')
      }
      return Buffer.from(buf)
    },
    async verifyTargetPhysicalObject(sha256: string) {
      if (opts?.failVerify) return null
      const buf = objects.get(sha256)
      return buf ? Buffer.from(buf) : null
    },
  }

  return {
    store,
    objects,
    getReadCalls: () => readCalls,
    getStoreCalls: () => storeCalls,
  }
}

function makeTestCtx(): RequestContext {
  const noop = () => {}
  return {
    requestId: 'req-cold-test',
    clientIp: '127.0.0.1',
    authBoundIp: '127.0.0.1',
    userAgent: 'unit-test',
    log: {
      info: noop,
      warn: noop,
      error: noop,
      debug: noop,
      child: () => makeTestCtx().log,
    } as unknown as RequestContext['log'],
  }
}

afterEach(() => {
  registerDefaultColdVolumeFileRehydrator(null)
  __resetInflightForTest()
})

describe('coldVolumeFiles path validation & env config', () => {
  test('strictly validates allowed prefixes and rejects traversal/null/outside paths', () => {
    assert.equal(normalizeColdVolumeRelPath('uploads/photo.png'), 'uploads/photo.png')
    assert.equal(normalizeColdVolumeRelPath('generated/sub/chart.pdf'), 'generated/sub/chart.pdf')
    assert.equal(
      normalizeColdVolumeRelPath('workspace/sessions/s1/report.docx'),
      'workspace/sessions/s1/report.docx',
    )

    assert.equal(normalizeColdVolumeRelPath(''), null)
    assert.equal(normalizeColdVolumeRelPath('uploads/'), null)
    assert.equal(normalizeColdVolumeRelPath('/uploads/a.png'), null)
    assert.equal(normalizeColdVolumeRelPath('uploads/../agents/main/openclaude.json'), null)
    assert.equal(normalizeColdVolumeRelPath('uploads/./a.png'), null)
    assert.equal(normalizeColdVolumeRelPath('uploads\\a.png'), null)
    assert.equal(normalizeColdVolumeRelPath('uploads/a.png\0'), null)
    assert.equal(normalizeColdVolumeRelPath('agents/main/memory.md'), null)
    assert.equal(normalizeColdVolumeRelPath('.env'), null)

    assert.equal(
      extractColdVolumeRelPathFromContainerPath('/home/agent/.openclaude/generated/a.png'),
      'generated/a.png',
    )
    assert.equal(
      extractColdVolumeRelPathFromContainerPath('/home/agent/.openclaude/uploads/../.env'),
      null,
    )
    assert.equal(extractColdVolumeRelPathFromContainerPath('/etc/passwd'), null)

    assert.deepEqual(extractColdVolumeMediaCandidates('/api/media/hello%20world.png'), [
      'uploads/hello world.png',
      'generated/hello world.png',
    ])
    assert.equal(extractColdVolumeMediaCandidates('/api/media/..%2Fsecret'), null)
    assert.equal(extractColdVolumeMediaCandidates('/api/media/%E0%A4%A'), null)

    assert.deepEqual(
      resolveColdVolumeCandidatesForProxyUrl(
        new URL('http://x/api/file?path=%2Fhome%2Fagent%2F.openclaude%2Fuploads%2Fa.pdf'),
      ),
      ['uploads/a.pdf'],
    )
    assert.deepEqual(
      resolveColdVolumeCandidatesForProxyUrl(new URL('http://x/api/media/pic.jpg')),
      ['uploads/pic.jpg', 'generated/pic.jpg'],
    )
  })

  test('env config resolution fails closed on partial config and all keys are registered in ConfigRegistry', () => {
    assert.equal(resolveColdVolumeFileR2ConfigFromEnv({}), null)
    assert.throws(
      () =>
        resolveColdVolumeFileR2ConfigFromEnv({
          COMMERCIAL_FILE_COLD_R2_ENDPOINT: 'http://127.0.0.1:18986',
          COMMERCIAL_FILE_COLD_R2_BUCKET: 'cold-files',
        }),
      /incomplete COMMERCIAL_FILE_COLD_R2_\* configuration/,
    )
    const cfg = resolveColdVolumeFileR2ConfigFromEnv({
      COMMERCIAL_FILE_COLD_R2_ENDPOINT: 'http://127.0.0.1:18986',
      COMMERCIAL_FILE_COLD_R2_BUCKET: 'cold-files',
      COMMERCIAL_FILE_COLD_R2_ACCESS_KEY_ID: 'ak-test',
      COMMERCIAL_FILE_COLD_R2_SECRET_ACCESS_KEY: 'sk-test',
      COMMERCIAL_FILE_COLD_R2_PREFIX: 'v5-prod',
    })
    assert.deepEqual(cfg, {
      endpoint: 'http://127.0.0.1:18986',
      bucket: 'cold-files',
      accessKeyId: 'ak-test',
      secretAccessKey: 'sk-test',
      region: 'auto',
      prefix: 'v5-prod',
    })

    assert.equal(L0_SECRET_ENV_KEYS.size, 66)
    for (const key of [
      'COMMERCIAL_FILE_COLD_CAS_DIR',
      'COMMERCIAL_FILE_COLD_R2_ENDPOINT',
      'COMMERCIAL_FILE_COLD_R2_BUCKET',
      'COMMERCIAL_FILE_COLD_R2_REGION',
      'COMMERCIAL_FILE_COLD_R2_PREFIX',
      'COMMERCIAL_FILE_COLD_R2_ACCESS_KEY_ID',
      'COMMERCIAL_FILE_COLD_R2_SECRET_ACCESS_KEY',
    ]) {
      assert.ok(KNOWN_ENV_KEYS.has(key), `expected ${key} in KNOWN_ENV_KEYS`)
    }
  })
})

describe('coldVolumeFiles rehydrator security, singleflight & archive safety', () => {
  test('rehydrates missing nested file, flips state to rehydrated, and prevents zombie resurrection', async () => {
    const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-cold-rehydrate-'))
    try {
      const volData = path.join(tmpRoot, 'vol-u42')
      await mkdir(volData, { recursive: true })
      const { pool, rows } = createInMemoryColdFilePool()
      const cas = createInMemoryCasStore()

      const payload = Buffer.from('archived-docx-binary-content-12345')
      const stored = await cas.store.storePhysicalObject(payload)
      rows.set('42:workspace/sessions/sess-old/report.docx', {
        user_id: '42',
        rel_path: 'workspace/sessions/sess-old/report.docx',
        sha256: stored.sha256,
        size_bytes: String(payload.byteLength),
        orig_mtime_ms: String(Date.now() - 90 * 86400_000),
        cold_blob_ref: stored.storageUri,
        state: 'archived',
        rehydrated_at: null,
      })

      const rehydrator = createColdVolumeFileRehydrator({
        pool,
        store: cas.store,
        volumeDataDirForUid: () => volData,
      })

      const out = await rehydrator.rehydrateForContainerPath({
        uid: 42n,
        containerPath: '/home/agent/.openclaude/workspace/sessions/sess-old/report.docx',
      })
      assert.deepEqual(out, {
        status: 'rehydrated',
        relPath: 'workspace/sessions/sess-old/report.docx',
        sizeBytes: payload.byteLength,
      })

      const restoredPath = path.join(volData, 'workspace/sessions/sess-old/report.docx')
      assert.deepEqual(await readFile(restoredPath), payload)
      const row = rows.get('42:workspace/sessions/sess-old/report.docx')!
      assert.equal(row.state, 'rehydrated')
      assert.ok(row.rehydrated_at !== null)

      // User later deletes the restored file -> must NOT zombie-resurrect.
      await rm(restoredPath)
      const second = await rehydrator.rehydrateForContainerPath({
        uid: 42n,
        containerPath: '/home/agent/.openclaude/workspace/sessions/sess-old/report.docx',
      })
      assert.deepEqual(second, { status: 'miss' })
      await assert.rejects(() => access(restoredPath))
    } finally {
      await rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('rejects symlink escape in parent directory and target file with zero outside writes', async () => {
    const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-cold-symlink-'))
    try {
      const volData = path.join(tmpRoot, 'vol-u7')
      const victimDir = path.join(tmpRoot, 'victim')
      await mkdir(path.join(volData, 'uploads'), { recursive: true })
      await mkdir(victimDir, { recursive: true })
      await symlink(victimDir, path.join(volData, 'uploads', 'escape'))

      const { pool, rows } = createInMemoryColdFilePool()
      const cas = createInMemoryCasStore()
      const payload = Buffer.from('should-never-escape')
      const stored = await cas.store.storePhysicalObject(payload)
      rows.set('7:uploads/escape/pwned.txt', {
        user_id: '7',
        rel_path: 'uploads/escape/pwned.txt',
        sha256: stored.sha256,
        size_bytes: String(payload.byteLength),
        orig_mtime_ms: '1700000000000',
        cold_blob_ref: stored.storageUri,
        state: 'archived',
        rehydrated_at: null,
      })

      const rehydrator = createColdVolumeFileRehydrator({
        pool,
        store: cas.store,
        volumeDataDirForUid: () => volData,
      })

      const out = await rehydrator.rehydrateForContainerPath({
        uid: 7n,
        containerPath: '/home/agent/.openclaude/uploads/escape/pwned.txt',
      })
      assert.equal(out.status, 'security_rejected')
      assert.equal(cas.getReadCalls(), 0)
      await assert.rejects(() => access(path.join(victimDir, 'pwned.txt')))
    } finally {
      await rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('rejects SHA-256 mismatch from remote CAS without creating target file', async () => {
    const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-cold-corrupt-'))
    try {
      const volData = path.join(tmpRoot, 'vol-u8')
      await mkdir(volData, { recursive: true })
      const { pool, rows } = createInMemoryColdFilePool()
      const payload = Buffer.from('good-payload')
      const sha = sha256Hex(payload)
      const cas = createInMemoryCasStore({ corruptReadSha: sha })
      await cas.store.storePhysicalObject(payload)
      rows.set('8:generated/pic.png', {
        user_id: '8',
        rel_path: 'generated/pic.png',
        sha256: sha,
        size_bytes: String(payload.byteLength),
        orig_mtime_ms: '1700000000000',
        cold_blob_ref: `cas://sha256/${sha}`,
        state: 'archived',
        rehydrated_at: null,
      })

      const rehydrator = createColdVolumeFileRehydrator({
        pool,
        store: cas.store,
        volumeDataDirForUid: () => volData,
      })
      const out = await rehydrator.rehydrateForContainerPath({
        uid: 8n,
        containerPath: '/home/agent/.openclaude/generated/pic.png',
      })
      assert.deepEqual(out, { status: 'integrity_error', relPath: 'generated/pic.png' })
      await assert.rejects(() => access(path.join(volData, 'generated/pic.png')))
      assert.equal(rows.get('8:generated/pic.png')!.state, 'archived')
    } finally {
      await rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('deduplicates concurrent downloads via singleflight and prioritizes uploads/ over generated/ for /api/media', async () => {
    const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-cold-sf-'))
    try {
      const volData = path.join(tmpRoot, 'vol-u9')
      await mkdir(volData, { recursive: true })
      const { pool, rows } = createInMemoryColdFilePool()
      const cas = createInMemoryCasStore({ readDelayMs: 40 })

      const uploadsBuf = Buffer.from('from-uploads-priority')
      const generatedBuf = Buffer.from('from-generated-secondary')
      const upStored = await cas.store.storePhysicalObject(uploadsBuf)
      const genStored = await cas.store.storePhysicalObject(generatedBuf)

      rows.set('9:uploads/same.png', {
        user_id: '9',
        rel_path: 'uploads/same.png',
        sha256: upStored.sha256,
        size_bytes: String(uploadsBuf.byteLength),
        orig_mtime_ms: '1700000000000',
        cold_blob_ref: upStored.storageUri,
        state: 'archived',
        rehydrated_at: null,
      })
      rows.set('9:generated/same.png', {
        user_id: '9',
        rel_path: 'generated/same.png',
        sha256: genStored.sha256,
        size_bytes: String(generatedBuf.byteLength),
        orig_mtime_ms: '1700000000000',
        cold_blob_ref: genStored.storageUri,
        state: 'archived',
        rehydrated_at: null,
      })

      const rehydrator = createColdVolumeFileRehydrator({
        pool,
        store: cas.store,
        volumeDataDirForUid: () => volData,
      })

      const url = new URL('http://x/api/media/same.png')
      const results = await Promise.all(
        Array.from({ length: 5 }, () => rehydrator.rehydrateForProxyUrl({ uid: 9n, reqUrl: url })),
      )
      assert.equal(cas.getReadCalls(), 1, 'all 5 concurrent requests must share 1 CAS download')
      for (const r of results) {
        assert.deepEqual(r, {
          status: 'rehydrated',
          relPath: 'uploads/same.png',
          sizeBytes: uploadsBuf.byteLength,
        })
      }
      assert.deepEqual(await readFile(path.join(volData, 'uploads/same.png')), uploadsBuf)
    } finally {
      await rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('archiveSingleVolumeFile verifies remote read-back, writes manifest, unlinks safely, and round-trips via rehydrator', async () => {
    const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-cold-archive-'))
    try {
      const volData = path.join(tmpRoot, 'vol-u15')
      await mkdir(path.join(volData, 'uploads'), { recursive: true })
      const filePath = path.join(volData, 'uploads', 'old.bin')
      const content = Buffer.from('cold-archive-roundtrip-bytes-99999')
      await writeFile(filePath, content)

      const { pool, rows } = createInMemoryColdFilePool()
      const failingCas = createInMemoryCasStore({ failVerify: true })
      await assert.rejects(
        () =>
          archiveSingleVolumeFile({
            pool,
            store: failingCas.store,
            uid: 15,
            volumeDataDir: volData,
            relPath: 'uploads/old.bin',
            unlinkHot: true,
          }),
        /post-write read-back verification failed/,
      )
      // Hot file MUST remain intact if read-back failed.
      assert.deepEqual(await readFile(filePath), content)
      assert.equal(rows.size, 0)

      // Now run copy-only -> hot file stays, state is backed_up.
      const goodCas = createInMemoryCasStore()
      const copyRes = await archiveSingleVolumeFile({
        pool,
        store: goodCas.store,
        uid: 15,
        volumeDataDir: volData,
        relPath: 'uploads/old.bin',
        unlinkHot: false,
      })
      assert.equal(copyRes.status, 'backed_up')
      assert.equal(rows.get('15:uploads/old.bin')!.state, 'backed_up')
      assert.deepEqual(await readFile(filePath), content)

      // Now run unlink -> hot file removed, manifest appended, state is archived.
      const archRes = await archiveSingleVolumeFile({
        pool,
        store: goodCas.store,
        uid: 15,
        volumeDataDir: volData,
        relPath: 'uploads/old.bin',
        unlinkHot: true,
      })
      assert.equal(archRes.status, 'archived')
      assert.equal(rows.get('15:uploads/old.bin')!.state, 'archived')
      await assert.rejects(() => access(filePath))

      const manifestLines = (
        await readFile(path.join(volData, COLD_ARCHIVE_MANIFEST_FILENAME), 'utf8')
      )
        .trim()
        .split('\n')
      assert.equal(manifestLines.length, 2)
      assert.equal(JSON.parse(manifestLines[1]!).state, 'archived')

      // Rehydrate restores byte-identical regular file.
      const rehydrator = createColdVolumeFileRehydrator({
        pool,
        store: goodCas.store,
        volumeDataDirForUid: () => volData,
      })
      const reh = await rehydrator.rehydrateForContainerPath({
        uid: 15,
        containerPath: '/home/agent/.openclaude/uploads/old.bin',
      })
      assert.equal(reh.status, 'rehydrated')
      assert.deepEqual(await readFile(filePath), content)
      assert.equal((await lstat(filePath)).isSymbolicLink(), false)
    } finally {
      await rm(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('containerFileProxy & containerOfficePreviewProxy 404 auto-rehydrate E2E', () => {
  test('containerFileProxy intercepts 404 on /api/file and /api/media, rehydrates, and retries once with Range support', async () => {
    const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ocv5-cold-proxy-'))
    const volData = path.join(tmpRoot, 'vol-u21')
    await mkdir(path.join(volData, 'generated'), { recursive: true })
    await mkdir(path.join(volData, 'uploads'), { recursive: true })

    const { pool, rows } = createInMemoryColdFilePool()
    const cas = createInMemoryCasStore()
    const pdfBytes = Buffer.from('%PDF-1.7-cold-document-body')
    const pngBytes = Buffer.from('PNG-cold-image-0123456789')
    const pdfStored = await cas.store.storePhysicalObject(pdfBytes)
    const pngStored = await cas.store.storePhysicalObject(pngBytes)

    rows.set('21:generated/old.pdf', {
      user_id: '21',
      rel_path: 'generated/old.pdf',
      sha256: pdfStored.sha256,
      size_bytes: String(pdfBytes.byteLength),
      orig_mtime_ms: '1700000000000',
      cold_blob_ref: pdfStored.storageUri,
      state: 'archived',
      rehydrated_at: null,
    })
    rows.set('21:uploads/old.png', {
      user_id: '21',
      rel_path: 'uploads/old.png',
      sha256: pngStored.sha256,
      size_bytes: String(pngBytes.byteLength),
      orig_mtime_ms: '1700000000000',
      cold_blob_ref: pngStored.storageUri,
      state: 'archived',
      rehydrated_at: null,
    })

    const upstreamCalls: string[] = []
    // Fake local user container HTTP server reading straight from volData
    const containerServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      upstreamCalls.push(url.pathname + url.search)
      let diskPath: string | null = null
      let contentType = 'application/octet-stream'
      if (url.pathname === '/api/file') {
        const p = url.searchParams.get('path') ?? ''
        const rel = extractColdVolumeRelPathFromContainerPath(p)
        if (rel) diskPath = path.join(volData, rel)
        contentType = 'application/pdf'
      } else if (url.pathname.startsWith('/api/media/')) {
        const name = decodeURIComponent(url.pathname.slice('/api/media/'.length))
        diskPath = path.join(volData, 'uploads', name)
        contentType = 'image/png'
      }
      if (!diskPath) {
        res.writeHead(400)
        res.end('bad path')
        return
      }
      let buf: Buffer
      try {
        buf = await readFile(diskPath)
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('not found')
        return
      }
      const range = req.headers.range
      if (typeof range === 'string' && range === 'bytes=0-4') {
        const slice = buf.subarray(0, 5)
        res.writeHead(206, {
          'content-type': contentType,
          'content-length': String(slice.byteLength),
          'content-range': `bytes 0-4/${buf.byteLength}`,
          'accept-ranges': 'bytes',
        })
        res.end(slice)
        return
      }
      res.writeHead(200, {
        'content-type': contentType,
        'content-length': String(buf.byteLength),
        'accept-ranges': 'bytes',
      })
      res.end(buf)
    })

    await new Promise<void>((resolve) => containerServer.listen(0, '127.0.0.1', resolve))
    const containerPort = (containerServer.address() as { port: number }).port

    const rehydrator = createColdVolumeFileRehydrator({
      pool,
      store: cas.store,
      volumeDataDirForUid: () => volData,
    })

    const fakeStatus: V3ContainerStatus = {
      containerId: 210,
      dockerContainerId: 'a'.repeat(64),
      state: 'running',
      boundIp: `${TEST_BRIDGE_PREFIX}.21`,
      port: 18789,
      hostId: 'host-local',
    } as unknown as V3ContainerStatus

    const makeLoopbackHttpRequest = (port: number): typeof httpRequest =>
      ((opts: RequestOptions, cb?: (res: IncomingMessage) => void) =>
        httpRequest({ ...opts, host: '127.0.0.1', port }, cb)) as unknown as typeof httpRequest

    // Proxy server wrapping containerFileProxy, rewriting boundIp:18789 to local test server
    const proxyServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      void containerFileProxy(
        req,
        res,
        makeTestCtx(),
        {
          v3: {} as V3SupervisorDeps,
          bridgeSecret: BRIDGE_SECRET,
          selfHostId: 'host-local',
          getStatus: async () => fakeStatus,
          capabilityProbe: {
            fetchHealthz: async () => ({
              ok: true,
              capabilities: ['file-proxy-v1'],
              containerId: '210',
            }),
          },
          httpRequestImpl: makeLoopbackHttpRequest(containerPort),
          coldFileRehydrator: rehydrator,
        },
        21n,
      )
    })
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))
    const proxyPort = (proxyServer.address() as { port: number }).port

    try {
      // 1. /api/file cold hit -> 404 -> rehydrate -> retry -> 200
      const r1 = await fetch(
        `http://127.0.0.1:${proxyPort}/api/file?path=${encodeURIComponent('/home/agent/.openclaude/generated/old.pdf')}`,
      )
      assert.equal(r1.status, 200)
      assert.deepEqual(Buffer.from(await r1.arrayBuffer()), pdfBytes)
      assert.equal(upstreamCalls.length, 2)

      // 2. /api/media cold hit with Range -> 404 -> rehydrate -> retry -> 206 Partial Content
      const r2 = await fetch(`http://127.0.0.1:${proxyPort}/api/media/old.png`, {
        headers: { Range: 'bytes=0-4' },
      })
      assert.equal(r2.status, 206)
      assert.equal(r2.headers.get('content-range'), `bytes 0-4/${pngBytes.byteLength}`)
      assert.deepEqual(Buffer.from(await r2.arrayBuffer()), pngBytes.subarray(0, 5))
      assert.equal(upstreamCalls.length, 4)

      // 3. Truly nonexistent file -> single upstream 404 passed through verbatim
      const r3 = await fetch(
        `http://127.0.0.1:${proxyPort}/api/file?path=${encodeURIComponent('/home/agent/.openclaude/uploads/missing.txt')}`,
      )
      assert.equal(r3.status, 404)
      assert.equal(await r3.text(), 'not found')
      assert.equal(upstreamCalls.length, 5)

      // 4. Rehydrator claims rehydrated but container still 404s -> must NEVER loop (>2 calls)
      let failure: 'transient_error' | 'integrity_error' | 'reject' | undefined
      let loopRehydrateCalls = 0
      const loopCtx = makeTestCtx()
      const warnings: unknown[] = []
      loopCtx.log.warn = (_, fields) => { warnings.push(fields) }
      const loopServer = createServer((req, res) => {
        void containerFileProxy(
          req,
          res,
          loopCtx,
          {
            v3: {} as V3SupervisorDeps,
            bridgeSecret: BRIDGE_SECRET,
            selfHostId: 'host-local',
            getStatus: async () => fakeStatus,
            capabilityProbe: {
              fetchHealthz: async () => ({
                ok: true,
                capabilities: ['file-proxy-v1'],
                containerId: '210',
              }),
            },
            httpRequestImpl: makeLoopbackHttpRequest(containerPort),
            coldFileRehydrator: {
              rehydrateForProxyUrl: async () => {
                if (failure === 'reject') throw Object.assign(new Error('token=private'), { code: 'EIO' })
                if (failure) return { status: failure, relPath: 'uploads/ghost.txt' }
                loopRehydrateCalls += 1
                return { status: 'rehydrated', relPath: 'uploads/ghost.txt', sizeBytes: 1 }
              },
              rehydrateForContainerPath: async () => ({ status: 'miss' }),
            },
          },
          21n,
        )
      })
      await new Promise<void>((resolve) => loopServer.listen(0, '127.0.0.1', resolve))
      const loopPort = (loopServer.address() as { port: number }).port
      try {
        const before = upstreamCalls.length
        const r4 = await fetch(
          `http://127.0.0.1:${loopPort}/api/file?path=${encodeURIComponent('/home/agent/.openclaude/uploads/ghost.txt')}`,
        )
        assert.equal(r4.status, 404)
        assert.equal(loopRehydrateCalls, 1)
        assert.equal(upstreamCalls.length - before, 2)
        for (const [status, http] of [['transient_error', 503], ['integrity_error', 500]] as const) {
          failure = status
          const response = await fetch(r4.url)
          assert.equal(response.status, http)
          await response.text()
        }
        // More than the six per-user slots: no reject may leave the next download stuck or rate-limited.
        failure = 'reject'
        for (let i = 0; i < 7; i++) {
          const response = await fetch(r4.url, { signal: AbortSignal.timeout(5_000) })
          assert.equal(response.status, 503)
          const body = await response.text()
          assert.equal(JSON.parse(body).error.code, 'COLD_STORAGE_UNAVAILABLE')
          assert.doesNotMatch(body, /token=private/)
        }
        assert.equal(warnings.length, 7)
        assert.deepEqual(warnings.at(-1), { uid: '21', relPath: 'uploads/ghost.txt', code: 'EIO' })
      } finally {
        loopServer.closeAllConnections?.()
        await new Promise<void>((resolve) => loopServer.close(() => resolve()))
      }
    } finally {
      proxyServer.closeAllConnections?.()
      containerServer.closeAllConnections?.()
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()))
      await new Promise<void>((resolve) => containerServer.close(() => resolve()))
      await rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('containerOfficePreviewProxy rehydrates on 404 and retries preview once', async () => {
    let calls = 0
    let failure: 'transient_error' | 'integrity_error' | 'reject' | undefined
    let rehydrated = false
    const containerServer = createServer((_req, res) => {
      calls += 1
      if (!rehydrated) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'FILE_NOT_FOUND', message: 'missing' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          preview: {
            kind: 'xlsx',
            sheets: [{ name: 'Sheet1', headers: ['A'], rows: [['1']], truncated: false }],
          },
        }),
      )
    })
    await new Promise<void>((resolve) => containerServer.listen(0, '127.0.0.1', resolve))
    const containerPort = (containerServer.address() as { port: number }).port

    try {
      const fakeStatus: V3ContainerStatus = {
        containerId: 330,
        dockerContainerId: 'b'.repeat(64),
        state: 'running',
        boundIp: `${TEST_BRIDGE_PREFIX}.33`,
        port: 18789,
        hostId: 'host-local',
      } as unknown as V3ContainerStatus

      const officeRehydrator: ColdVolumeFileRehydrator = {
        rehydrateForProxyUrl: async () => ({ status: 'miss' }),
        rehydrateForContainerPath: async ({ containerPath }) => {
          assert.equal(containerPath, '/home/agent/.openclaude/uploads/budget.xlsx')
          if (failure === 'reject') throw Object.assign(new Error('token=private'), { code: 'ENOSPC' })
          if (failure) return { status: failure, relPath: 'uploads/budget.xlsx' }
          rehydrated = true
          return { status: 'rehydrated', relPath: 'uploads/budget.xlsx', sizeBytes: 42 }
        },
      }
      const routeDeps = buildContainerOfficePreviewDeps({
        jwtSecret: 'test-jwt',
        bridgeSecret: BRIDGE_SECRET,
        v3Supervisor: { selfHostId: 'host-local' } as unknown as V3SupervisorDeps,
        officePreviewRouteDeps: {
          skipDbActiveCheck: true,
          coldFileRehydrator: officeRehydrator,
          containerClientOverrides: {
            selfHostId: 'host-local',
            getStatus: async () => fakeStatus,
            httpRequestImpl: ((opts: RequestOptions, cb?: (res: IncomingMessage) => void) =>
              httpRequest({ ...opts, host: '127.0.0.1', port: containerPort }, cb)) as unknown as typeof httpRequest,
          },
        },
      } as unknown as CommercialHttpDeps)

      const preview = await routeDeps.previewImpl!(
        '33',
        '/home/agent/.openclaude/uploads/budget.xlsx',
        {},
      )
      assert.equal(calls, 2)
      assert.equal(preview.kind, 'xlsx')
      rehydrated = false
      for (const [status, http] of [['transient_error', 503], ['integrity_error', 500]] as const) {
        failure = status
        await assert.rejects(routeDeps.previewImpl!('33', '/home/agent/.openclaude/uploads/budget.xlsx', {}), { status: http })
      }
      failure = 'reject'
      await assert.rejects(routeDeps.previewImpl!('33', '/home/agent/.openclaude/uploads/budget.xlsx', {}), {
        status: 503, code: 'COLD_STORAGE_UNAVAILABLE', message: '文件恢复服务暂不可用，请稍后重试。',
      })
    } finally {
      containerServer.closeAllConnections?.()
      await new Promise<void>((resolve) => containerServer.close(() => resolve()))
    }
  })
})
