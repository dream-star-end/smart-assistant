import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parseTierPolicy } from '../../scripts/generated-cold-tier.js'
import { scanGeneratedCandidates } from '../../scripts/lib/generatedColdCandidates.js'
import { type ColdReceipt, tierOneGenerated } from '../../scripts/lib/generatedTierFile.js'
import {
  isGeneratedRef,
  parseGcsVersion,
  putSealedGenerated,
  readSealedGenerated,
} from '../agent-sandbox/coldGeneratedStore.js'
import {
  type ColdVolumeFilePool,
  createColdVolumeFileRehydrator,
} from '../agent-sandbox/coldVolumeFiles.js'
import {
  GCS_ENDPOINT,
  GCS_PREFIX,
  commercialGeneratedGcs,
} from '../agent-sandbox/commercialGeneratedGcs.js'
import { coldObjectKey } from '../crypto/coldVolumeEnvelope.js'
import { makeInternalArtifactBlobsHandler } from '../http/internalArtifactBlobs.js'

const bucket = 'oc-commercial-test-only'
const hostname = 'commercial-fixture'
const generation = '1234567890123456789'
const policy = {
  profile: 'commercial' as const,
  database: 'test-ledger',
  hostname,
  hostUuid: '00000000-0000-4000-8000-000000000001',
  bucket,
  endpoint: GCS_ENDPOINT,
  prefix: GCS_PREFIX,
  mode: 'copy' as const,
  users: [] as number[],
  gcsStage: 'canary' as const,
  expiresMs: 9999,
  restoreDrill: false,
}
const key = randomBytes(32)
const plain = randomBytes(65536)
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const ctx = { uid: '19', relPath: 'generated/文 档.pdf', sha256: sha(plain) }
type Io = NonNullable<Parameters<typeof commercialGeneratedGcs>[2]>

function fixture() {
  const calls: { url: URL; method: string; role: string }[] = []
  let stored = Buffer.alloc(0)
  const io: Io = {
    hostname,
    ticket: async (role) => ({
      role,
      bucket,
      hostname,
      expiresMs: Date.now() + 600000,
      accessToken: `synthetic-fixture-${role}-${calls.length}`,
    }),
    async request(input, init) {
      const url = new URL(String(input))
      const role = init?.method === 'POST' ? 'writer' : 'reader'
      assert.equal(url.origin, GCS_ENDPOINT)
      assert.equal(init?.redirect, 'error')
      assert.ok(init?.signal)
      assert.equal(
        new Headers(init?.headers).get('authorization'),
        `Bearer synthetic-fixture-${role}-${calls.length}`,
      )
      calls.push({ url, role, method: String(init?.method) })
      if (role === 'writer') {
        stored = Buffer.from(init?.body as Uint8Array)
        const objKey = coldObjectKey(ctx, key)
        const name = `${GCS_PREFIX}/${objKey.slice(0, 2)}/${objKey}`
        assert.equal(url.pathname, `/upload/storage/v1/b/${bucket}/o`)
        assert.equal(url.searchParams.get('name'), name)
        assert.equal(url.searchParams.get('ifGenerationMatch'), '0')
        assert.equal(url.searchParams.get('uploadType'), 'media')
        assert.equal(stored.subarray(0, 4).toString(), 'OCV1')
        assert.ok(!stored.includes(plain))
        return Response.json({ bucket, name, generation, size: String(stored.length) })
      }
      const objKey = coldObjectKey(ctx, key)
      assert.equal(
        url.pathname,
        `/storage/v1/b/${bucket}/o/${encodeURIComponent(
          `${GCS_PREFIX}/${objKey.slice(0, 2)}/${objKey}`,
        )}`,
      )
      assert.equal(url.searchParams.get('alt'), 'media')
      assert.equal(url.searchParams.get('generation'), generation)
      return new Response(new Uint8Array(stored), { headers: { 'x-goog-generation': generation } })
    },
  }
  const writer = commercialGeneratedGcs(bucket, 'copy', io)!
  const reader = commercialGeneratedGcs(bucket, 'read', io)!
  return {
    calls,
    io,
    writer,
    reader,
    stored: () => stored,
    put: () => putSealedGenerated(writer, plain, ctx, key),
  }
}

test('GCS enrollment is commercial only, time-limited, and gates release on exact-bucket recall proofs', () => {
  const parse = (value: Parameters<typeof parseTierPolicy>[0]) =>
    parseTierPolicy(value, value.hostname, value.database, 100)
  const gcsRef = `ocv1:gcs:${bucket}:${generation}:${'a'.repeat(64)}`
  const proofSha = 'b'.repeat(64)
  const validProof = {
    access: 'proxy-only' as const,
    uid: 19,
    relPath: 'generated/result.pdf',
    restoredRef: gcsRef,
    sha256: proofSha,
    expiresMs: 1000,
    agentRecall: {
      via: 'oc-archive-v1' as const,
      ref: gcsRef,
      sha256: proofSha,
      checkedMs: 99,
    },
  }
  assert.equal(parse(policy).gcsStage, 'canary')
  assert.equal(parse({ ...policy, gcsStage: 'copy', users: [19] }).gcsStage, 'copy')
  assert.equal(parse({ ...policy, gcsStage: 'copy', users: [19, 20] }).gcsStage, 'copy')
  assert.equal(
    parse({
      ...policy,
      gcsStage: 'release',
      mode: 'release',
      users: [19],
      restoreDrill: true,
      proofs: [validProof],
    }).gcsStage,
    'release',
  )
  for (const bad of [
    { gcsStage: undefined, users: [19] },
    { users: [19] },
    { gcsStage: 'copy' as const },
    { expiresMs: 3600101 },
    { mode: 'release' as const, restoreDrill: true, proofs: [validProof] },
    { gcsStage: 'copy' as const, users: [19], mode: 'release' as const, restoreDrill: true, proofs: [validProof] },
    { gcsStage: 'release' as const, mode: 'copy' as const, users: [19], restoreDrill: true, proofs: [validProof] },
    { gcsStage: 'release' as const, mode: 'release' as const, users: [], restoreDrill: true, proofs: [validProof] },
    { gcsStage: 'release' as const, mode: 'release' as const, users: [19], restoreDrill: false, proofs: [validProof] },
    { gcsStage: 'release' as const, mode: 'release' as const, users: [19], restoreDrill: true, proofs: [] },
    { gcsStage: 'release' as const, mode: 'release' as const, users: [19], restoreDrill: true, proofs: [{ ...validProof, agentRecall: undefined }] },
    {
      gcsStage: 'release' as const,
      mode: 'release' as const,
      users: [19],
      restoreDrill: true,
      proofs: [{ ...validProof, restoredRef: `ocv1:${'a'.repeat(64)}`, agentRecall: { ...validProof.agentRecall, ref: `ocv1:${'a'.repeat(64)}` } }],
    },
    {
      gcsStage: 'release' as const,
      mode: 'release' as const,
      users: [19],
      restoreDrill: true,
      proofs: [
        {
          ...validProof,
          restoredRef: `ocv1:gcs:oc-commercial-other:${generation}:${'a'.repeat(64)}`,
          agentRecall: {
            ...validProof.agentRecall,
            ref: `ocv1:gcs:oc-commercial-other:${generation}:${'a'.repeat(64)}`,
          },
        },
      ],
    },
    {
      gcsStage: 'release' as const,
      mode: 'release' as const,
      users: [19],
      restoreDrill: true,
      proofs: [{ ...validProof, agentRecall: { ...validProof.agentRecall, checkedMs: 101 } }],
    },
    {
      gcsStage: 'release' as const,
      mode: 'release' as const,
      users: [19],
      restoreDrill: true,
      proofs: [{ ...validProof, expiresMs: 86_400_100 }],
    },
    { hostname: 'v3-dev-sg' },
    { database: 'openclaude_v5_selfhost' },
    { profile: 'selfhost' as const },
    { prefix: 'personal' },
    { bucket: 'oc-personal-sg-test' },
    { endpoint: 'https://storage.googleapis.com.invalid' },
    { endpoint: 'http://127.0.0.1' },
  ])
    assert.throws(() => parse({ ...policy, ...bad } as Parameters<typeof parseTierPolicy>[0]))
})

test('immutable media POST, independent reader verification, precise generation and tenant binding', async () => {
  const f = fixture()
  const ref = await f.put()
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ['POST', 'GET'],
  )
  assert.equal(ref, `ocv1:gcs:${bucket}:${generation}:${sha(f.stored())}`)
  assert.equal(isGeneratedRef(ref), true)
  assert.equal(isGeneratedRef(`ocv1:${ctx.sha256}`), true)
  for (const bad of [
    `${ref}:x`,
    ref.replace(generation, '1.2'),
    ref.replace(generation, '0'),
    ref.replace(bucket, 'oc-personal-test'),
    ref.replace(bucket, '../escape'),
  ])
    assert.equal(isGeneratedRef(bad), false)
  assert.deepEqual(await readSealedGenerated(f.reader, ref, ctx, plain.length, key), plain)
  for (const wrong of [{ uid: '20' }, { relPath: 'generated/other.pdf' }])
    await assert.rejects(
      readSealedGenerated(f.reader, ref, { ...ctx, ...wrong }, plain.length, key),
    )
  assert.equal(await f.reader.readPhysicalObject(ctx.sha256), null)
  assert.ok(f.calls.every((c) => !c.url.href.includes(ctx.sha256) && !c.url.href.includes('pdf')))
})

test('reader cannot upload, wrong bucket/host/role/expiry and unsealed payloads fail before any network call', async () => {
  const f = fixture()
  assert.equal(commercialGeneratedGcs(bucket, 'read', { ...f.io, hostname: 'v3-dev-sg' }), null)
  assert.equal(commercialGeneratedGcs('oc-personal-test', 'copy', f.io), null)
  await assert.rejects(f.writer.storePhysicalObject(plain))
  await assert.rejects(putSealedGenerated(f.reader, plain, ctx, key))
  await assert.rejects(
    readSealedGenerated(
      f.reader,
      `ocv1:gcs:oc-commercial-other:123:${ctx.sha256}`,
      ctx,
      plain.length,
      key,
    ),
  )
  const valid = await f.io.ticket('reader')
  for (const bad of [
    { role: 'writer' as const },
    { bucket: 'oc-commercial-other' },
    { hostname: 'other' },
    { expiresMs: Date.now() },
    { expiresMs: Date.now() + 3800000 },
    { accessToken: 'invalid\nvalue' },
  ]) {
    f.io.ticket = async () => ({ ...valid, ...bad })
    await assert.rejects(
      f.reader.readGcsGeneration!({ bucket, generation, sha: ctx.sha256 }, 100),
      /identity/,
    )
  }
  f.io.ticket = async () => {
    throw new Error('private-diagnostic')
  }
  await assert.rejects(f.put(), { message: 'Commercial GCS identity unavailable' })
  assert.equal(f.calls.length, 0)
})

test('a copy with no usable independent readback ticket makes zero requests', async () => {
  for (const problem of ['missing', 'short', 'wrong_host', 'wrong_bucket', 'wrong_role', 'same']) {
    const f = fixture()
    const issue = f.io.ticket
    f.io.ticket = async (role) => {
      if (role === 'writer') return issue(role)
      if (problem === 'missing') throw new Error('private reader diagnostic')
      const valid = await issue(role)
      if (problem === 'short') return { ...valid, expiresMs: Date.now() + 90_000 }
      if (problem === 'wrong_host') return { ...valid, hostname: 'other' }
      if (problem === 'wrong_bucket') return { ...valid, bucket: 'oc-commercial-other' }
      if (problem === 'wrong_role') return { ...valid, role: 'writer' }
      return { ...valid, accessToken: (await issue('writer')).accessToken }
    }
    await assert.rejects(f.put(), { message: 'Commercial GCS identity unavailable' }, problem)
    assert.equal(f.calls.length, 0, problem)
  }
})

test('a copy reopens the reader after upload; later reads need no writer', async () => {
  const f = fixture()
  const issue = f.io.ticket
  const readers: number[] = []
  f.io.ticket = async (role) => {
    if (role === 'reader') readers.push(f.calls.length)
    return issue(role)
  }
  const ref = await f.put()
  assert.deepEqual(readers, [0, 1])
  f.io.ticket = async (role) => {
    if (role !== 'reader') throw new Error('writer offline')
    return { ...(await issue(role)), expiresMs: Date.now() + 90_000 }
  }
  assert.deepEqual(await readSealedGenerated(f.reader, ref, ctx, plain.length, key), plain)
  assert.deepEqual(f.calls.map((c) => c.method), ['POST', 'GET', 'GET'])
})

test('lost reader after POST stops verification without reuse or a second upload', async () => {
  const f = fixture()
  const issue = f.io.ticket
  f.io.ticket = async (role) => {
    if (role === 'reader' && f.calls.length) throw new Error('private rotation diagnostic')
    return issue(role)
  }
  await assert.rejects(f.put(), { message: 'Commercial GCS identity unavailable' })
  assert.deepEqual(f.calls.map((c) => c.method), ['POST'])
})

test('a failed write or an untrusted upload receipt never triggers blind retry or a latest-object read', async () => {
  for (const status of [302, 401, 403, 412, 429, 503, 200]) {
    const f = fixture()
    let calls = 0
    f.io.request = async () => {
      calls++
      return new Response('not metadata', { status })
    }
    await assert.rejects(f.put())
    assert.equal(calls, 1)
  }
  for (const bad of [
    { bucket: 'other' },
    { generation: 123 },
    { generation: '0' },
    { size: '1' },
    { name: 'other' },
  ]) {
    const f = fixture()
    const send = f.io.request
    f.io.request = async (u, i) => Response.json({ ...(await (await send(u, i)).json()), ...bad })
    await assert.rejects(f.put(), /upload response/)
    assert.equal(f.calls.length, 1)
  }
})

test('wrong generation, status, truncation, extra bytes and corrupted readback yield no receipt', async () => {
  for (const problem of [
    'generation',
    'partial',
    'length',
    'truncated',
    'oversize',
    'corrupt',
    'missing',
    'compressed',
  ]) {
    const f = fixture()
    const send = f.io.request
    f.io.request = async (u, i) => {
      if (i?.method === 'POST') return send(u, i)
      const b = new Uint8Array(f.stored())
      if (problem === 'corrupt') b[50] ^= 1
      const headers = new Headers()
      if (problem === 'generation') headers.set('x-goog-generation', '111')
      if (problem === 'length') headers.set('content-length', '111')
      if (problem === 'compressed') headers.set('content-encoding', 'gzip')
      return new Response(
        problem === 'truncated'
          ? b.slice(1)
          : problem === 'oversize'
            ? new Uint8Array(b.length + 1)
            : b,
        { status: problem === 'partial' ? 206 : problem === 'missing' ? 404 : 200, headers },
      )
    }
    await assert.rejects(f.put())
  }
})

test('archived GCS files restore by original path; never consult legacy CAS for a pinned object', async (t) => {
  const f = fixture()
  const ref = await f.put()
  assert.equal(parseGcsVersion(ref)?.bucket, bucket)
  const dir = await mkdtemp(join(tmpdir(), 'oc-gcs-restored-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'generated'))
  let marked = false
  let legacy = 0
  const pool: ColdVolumeFilePool = {
    async query<T extends Record<string, unknown>>(sql: string, args: unknown[] = []) {
      if (sql.includes('SELECT rel_path, sha256')) {
        assert.match(sql, /state = 'archived'/)
        assert.equal(args[0], ctx.uid)
        const row = {
          rel_path: ctx.relPath,
          sha256: ctx.sha256,
          size_bytes: String(plain.length),
          orig_mtime_ms: '1000',
          cold_blob_ref: ref,
        }
        return { rows: [row as unknown as T], rowCount: 1 }
      }
      assert.match(sql, /SET state = 'rehydrated'/)
      assert.equal(args[2], ref)
      marked = true
      return { rows: [], rowCount: 1 }
    },
  }
  const opts = {
    pool,
    volumeDataDirForUid: () => dir,
    targetUid: process.getuid!(),
    targetGid: process.getgid!(),
    readSealKey: async () => Buffer.from(key),
    store: {
      ...f.reader,
      readPhysicalObject: async () => {
        legacy++
        return plain
      },
      verifyTargetPhysicalObject: async () => {
        legacy++
        return f.stored()
      },
    },
  }
  const input = { uid: 19, containerPath: `/home/agent/.openclaude/${ctx.relPath}` }
  const missing = createColdVolumeFileRehydrator(opts)
  assert.equal((await missing.rehydrateForContainerPath(input)).status, 'integrity_error')
  assert.equal(marked, false)
  const configured = createColdVolumeFileRehydrator({ ...opts, gcsStore: f.reader })
  // Simulate the provider, DB and bridge identity only. Use the real CLI,
  // internal endpoint, rehydrator, encrypted envelope and file publication.
  const handle = makeInternalArtifactBlobsHandler({
    getStore: () => undefined,
    verify: async (req) => {
      assert.equal(req.headers.authorization, 'Bearer local-test')
      return { userId: input.uid, hostUuid: 'fixture' }
    },
    generatedRecall: { hostUuid: 'fixture', getReader: () => configured },
  })
  let posts = 0
  const server = createServer((req, res) => {
    posts++
    void handle(req, res, { hostUuid: 'fixture', boundIp: '127.0.0.1' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const script = fileURLToPath(
    new URL('../../agent-sandbox/platform-runtime/bin/oc-archive.py', import.meta.url),
  )
  const harness = `
import pathlib, runpy, sys
main = runpy.run_path(sys.argv[1])['main']
main.__globals__.update(HOME=pathlib.Path(sys.argv[2]), PORT=int(sys.argv[3]),
                        _bridge=lambda: ('127.0.0.1', 'local-test'))
sys.exit(main(['recall', sys.argv[4]]))
`
  for (let i = 0; i < 2; i++) {
    const result: { stdout: string } = await promisify(execFile)(
      'python3',
      ['-I', '-B', '-c', harness, script, dir, String(addr.port), input.containerPath],
      { timeout: 15000, encoding: 'utf8' },
    )
    assert.equal(result.stdout.trim(), input.containerPath)
    assert.deepEqual(await readFile(join(dir, ctx.relPath)), plain)
  }
  assert.equal(posts, 1)
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ['POST', 'GET', 'GET'],
  )
  assert.equal(marked, true)
  assert.equal(legacy, 0)
  // A separate clean destination exercises the non-Agent download path.
  const proxyRoot = await mkdtemp(join(tmpdir(), 'oc-gcs-proxy-'))
  t.after(() => rm(proxyRoot, { recursive: true, force: true }))
  const proxy = createColdVolumeFileRehydrator({
    ...opts,
    gcsStore: f.reader,
    volumeDataDirForUid: () => proxyRoot,
  })
  const send = f.io.request
  f.io.request = async () => new Response('private-diagnostic', { status: 503 })
  assert.equal((await proxy.rehydrateForContainerPath(input)).status, 'transient_error')
  f.io.request = async () => {
    throw new TypeError('private-diagnostic')
  }
  assert.equal((await proxy.rehydrateForContainerPath(input)).status, 'transient_error')
  await assert.rejects(readFile(join(proxyRoot, ctx.relPath)), { code: 'ENOENT' })
  f.io.request = send
  assert.equal((await proxy.rehydrateForContainerPath(input)).status, 'rehydrated')
  assert.deepEqual(await readFile(join(proxyRoot, ctx.relPath)), plain)
  assert.equal(legacy, 0)
})

test('Stage 3 GCS release detaches backed-up file with reader-only ticket and restores via rehydrator', async (t) => {
  const f = fixture()
  const root = await mkdtemp(join(tmpdir(), 'oc-gcs-stage3-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const uid = Number(ctx.uid)
  const vol = join(root, `u${uid}`)
  const stagingRoot = join(root, 'state')
  await mkdir(join(vol, 'generated'), { recursive: true })
  await mkdir(stagingRoot, { mode: 0o700 })
  const src = join(vol, ctx.relPath)
  await writeFile(src, plain, { mode: 0o600 })
  const old = new Date(Date.now() - 45 * 86_400_000)
  await utimes(src, old, old)
  const page = await scanGeneratedCandidates({
    volumeDataDir: vol,
    nowMs: Date.now(),
    maxEntries: 10,
    maxFiles: 2,
  })
  assert.equal(page.candidates.length, 1)
  let row: ColdReceipt | null = null
  let state: 'backed_up' | 'archived' | 'rehydrated' | undefined
  // Copy step uses copy store (writer + reader)
  const copied = await tierOneGenerated({
    uid,
    file: page.candidates[0],
    volumeDataDir: vol,
    key,
    store: f.writer,
    mode: 'copy',
    stagingRoot,
    allowed: async () => true,
    find: async () => null,
    save: async (r) => {
      row = r
      state = 'backed_up'
      return true
    },
    promote: async () => false,
  })
  assert.equal(copied, 'verified')
  assert.ok(row)
  // Writer goes offline; Stage 3 release uses reader-only store + explicit proof
  const issue = f.io.ticket
  f.io.ticket = async (role) => {
    if (role !== 'reader') throw new Error('writer-revoked')
    return issue(role)
  }
  const released = await tierOneGenerated({
    uid,
    file: page.candidates[0],
    volumeDataDir: vol,
    key,
    store: f.reader,
    mode: 'release',
    proof: {
      uid,
      relPath: ctx.relPath,
      sha256: ctx.sha256,
      access: 'proxy-only',
      expiresMs: Date.now() + 60_000,
      restoredRef: (row as ColdReceipt).ref,
    },
    stagingRoot,
    allowed: async () => true,
    find: async () => row,
    save: async () => false,
    promote: async (_r, detach) => {
      await detach()
      state = 'archived'
      return true
    },
  })
  assert.equal(released, 'released')
  assert.equal(state, 'archived')
  await assert.rejects(lstat(src), { code: 'ENOENT' })
  // Rehydrate back to original path using reader-only store
  const pool: ColdVolumeFilePool = {
    async query<T extends Record<string, unknown>>(sql: string) {
      if (sql.includes('SELECT rel_path, sha256')) {
        const r = row!
        return {
          rows: [
            {
              rel_path: r.relPath,
              sha256: r.sha256,
              size_bytes: String(r.size),
              orig_mtime_ms: String(r.mtimeMs),
              cold_blob_ref: r.ref,
            } as unknown as T,
          ],
          rowCount: 1,
        }
      }
      state = 'rehydrated'
      return { rows: [], rowCount: 1 }
    },
  }
  const rehydrator = createColdVolumeFileRehydrator({
    pool,
    store: f.reader,
    gcsStore: f.reader,
    volumeDataDirForUid: () => vol,
    targetUid: process.getuid!(),
    targetGid: process.getgid!(),
    readSealKey: async () => Buffer.from(key),
  })
  const outcome = await rehydrator.recallArchivedGenerated!({
    uid,
    containerPath: `/home/agent/.openclaude/${ctx.relPath}`,
  })
  assert.equal(outcome.status, 'rehydrated')
  assert.equal(state, 'rehydrated')
  assert.deepEqual(await readFile(src), plain)
})

