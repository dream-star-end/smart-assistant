import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type TestContext, test } from 'node:test'

import { scanGeneratedCandidates } from '../../scripts/lib/generatedColdCandidates.js'
import {
  type ColdJob,
  type ColdReceipt,
  tierOneGenerated,
} from '../../scripts/lib/generatedTierFile.js'
import {
  putSealedGenerated,
  readSealedGenerated,
} from '../agent-sandbox/coldGeneratedStore.js'
import {
  GCS_ENDPOINT,
  GCS_PREFIX,
  commercialGeneratedGcs,
} from '../agent-sandbox/commercialGeneratedGcs.js'
import {
  PERSONAL_GENERATED_ROOT,
  personalGeneratedDrive,
} from '../agent-sandbox/selfhostGeneratedDrive.js'
import {
  coldObjectKey,
  openColdObject,
  sealColdObject,
} from '../crypto/coldVolumeEnvelope.js'

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

test('coldObjectKey is deterministic, context/key bound, opaque, while sealColdObject keeps fresh random GCM nonces', () => {
  const keyA = randomBytes(32)
  const keyB = randomBytes(32)
  const plain = randomBytes(65536)
  const ctx = { uid: '42', relPath: 'generated/report/demo.pdf', sha256: sha(plain) }

  const k1 = coldObjectKey(ctx, keyA)
  const k2 = coldObjectKey(ctx, keyA)
  assert.equal(k1, k2)
  assert.match(k1, /^[0-9a-f]{64}$/)
  assert.notEqual(k1, ctx.sha256)
  assert.ok(!k1.includes('demo'))

  // Sensitive to uid, relPath, sha256, and key
  assert.notEqual(k1, coldObjectKey({ ...ctx, uid: '43' }, keyA))
  assert.notEqual(k1, coldObjectKey({ ...ctx, relPath: 'generated/report/other.pdf' }, keyA))
  assert.notEqual(k1, coldObjectKey({ ...ctx, sha256: sha(randomBytes(64)) }, keyA))
  assert.notEqual(k1, coldObjectKey(ctx, keyB))

  // Encryption nonces stay fresh and random per seal while decrypting cleanly
  const s1 = sealColdObject(plain, ctx, keyA)
  const s2 = sealColdObject(plain, ctx, keyA)
  assert.ok(!s1.subarray(4, 16).equals(s2.subarray(4, 16)))
  assert.notEqual(sha(s1), sha(s2))
  assert.ok(openColdObject(s1, ctx, keyA).equals(plain))
  assert.ok(openColdObject(s2, ctx, keyA).equals(plain))
})

test('GCS cold archive uses deterministic HMAC object key and tierOneGenerated recovers from 500ms lock miss with zero orphan uploads', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'cold-dedup-gcs-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const uid = 19
  const relPath = 'generated/chart.png'
  const volumeDataDir = join(root, 'vol-19')
  const stagingRoot = join(root, 'staging')
  const src = join(volumeDataDir, relPath)
  await mkdir(dirname(src), { recursive: true })
  await mkdir(stagingRoot, { mode: 0o700 })

  const plain = randomBytes(70000)
  await writeFile(src, plain, { mode: 0o600 })
  const old = new Date(Date.now() - 45 * 86400000)
  await utimes(src, old, old)

  const page = await scanGeneratedCandidates({
    volumeDataDir,
    nowMs: Date.now(),
    maxEntries: 10,
    maxFiles: 2,
  })
  assert.equal(page.candidates.length, 1)

  const key = randomBytes(32)
  const bucket = 'oc-commercial-dedup-test'
  const hostname = 'commercial-dedup-host'
  const ctx = { uid: String(uid), relPath, sha256: sha(plain) }
  const expectedObjKey = coldObjectKey(ctx, key)
  const expectedName = `${GCS_PREFIX}/${expectedObjKey.slice(0, 2)}/${expectedObjKey}`

  const objects = new Map<string, { generation: string; bytes: Buffer }>()
  let uploads = 0
  let reads = 0
  let nextGen = 1000n

  const io: NonNullable<Parameters<typeof commercialGeneratedGcs>[2]> = {
    hostname,
    ticket: async (role) => ({
      role,
      bucket,
      hostname,
      expiresMs: Date.now() + 600_000,
      accessToken: `dedup-token-${role}-${uploads}-${reads}`,
    }),
    async request(input, init) {
      const url = new URL(String(input))
      assert.equal(url.origin, GCS_ENDPOINT)
      if (init?.method === 'POST') {
        uploads++
        const name = url.searchParams.get('name')!
        assert.equal(name, expectedName)
        assert.equal(url.searchParams.get('ifGenerationMatch'), '0')
        if (objects.has(name)) {
          return new Response('Precondition Failed', { status: 412 })
        }
        const bytes = Buffer.from(init.body as Uint8Array)
        const generation = String(++nextGen)
        objects.set(name, { generation, bytes })
        return Response.json({ bucket, name, generation, size: String(bytes.length) })
      }
      reads++
      const prefix = `/storage/v1/b/${bucket}/o/`
      assert.ok(url.pathname.startsWith(prefix))
      const name = decodeURIComponent(url.pathname.slice(prefix.length))
      const entry = objects.get(name)
      const wantGen = url.searchParams.get('generation')
      if (!entry || entry.generation !== wantGen) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response(new Uint8Array(entry.bytes), {
        headers: { 'x-goog-generation': entry.generation },
      })
    },
  }

  const store = commercialGeneratedGcs(bucket, 'copy', io)!
  let ledgerRow: ColdReceipt | null = null
  let allowSave = false

  const job: ColdJob = {
    uid,
    file: page.candidates[0]!,
    volumeDataDir,
    store,
    key,
    stagingRoot,
    mode: 'copy',
    allowed: async () => true,
    find: async () => ledgerRow,
    save: async (row) => {
      if (!allowSave) return false // Simulate 500ms user lifecycle lock timeout
      ledgerRow = row
      return true
    },
    promote: async () => false,
  }

  // Attempt 1: uploads once, verifies readback, then DB save misses 500ms lock -> 'skipped'
  assert.equal(await tierOneGenerated(job), 'skipped')
  assert.equal(uploads, 1)
  assert.equal(reads, 1)
  assert.equal(objects.size, 1)
  assert.equal(ledgerRow, null)
  // Private staging receipt was recorded
  const stagedFiles = await readdir(stagingRoot)
  assert.equal(stagedFiles.length, 1)
  assert.equal((await lstat(join(stagingRoot, stagedFiles[0]!))).mode & 0o077, 0)

  // Attempt 2: lock is now available -> reuses verified staged receipt WITHOUT re-uploading!
  allowSave = true
  assert.equal(await tierOneGenerated(job), 'verified')
  assert.equal(uploads, 1, 'must NOT upload a second object on retry after 500ms lock miss')
  assert.equal(reads, 2, 'must re-verify remote object before committing staged receipt')
  assert.equal(objects.size, 1, 'zero orphan objects in GCS')
  assert.ok(ledgerRow)
  assert.deepEqual(await readdir(stagingRoot), [], 'staging receipt cleaned up after commit')

  // Direct second putSealedGenerated for same unchanged content hits same deterministic key and 412s (never creates a second object)
  await assert.rejects(() => putSealedGenerated(store, plain, ctx, key))
  assert.equal(objects.size, 1, 'ifGenerationMatch=0 prevents duplicate GCS objects under same HMAC key')
})

test('Drive cold archive overwrites deterministically on retry and keeps legacy ciphertext-hash fallback reads', async () => {
  const key = randomBytes(32)
  const plain = randomBytes(65536)
  const ctx = { uid: '3', relPath: 'generated/notes.pdf', sha256: sha(plain) }
  const objKey = coldObjectKey(ctx, key)
  const expectedTarget = `gdrive:${PERSONAL_GENERATED_ROOT}/${objKey.slice(0, 2)}/${objKey}`

  const remote = new Map<string, Buffer>()
  const store = personalGeneratedDrive(async (verb, target, bytes) => {
    if (verb === 'rcat') {
      remote.set(target, Buffer.from(bytes!))
      return Buffer.alloc(0)
    }
    const hit = remote.get(target)
    if (!hit) throw Object.assign(new Error('not found'), { code: 3 })
    return Buffer.from(hit)
  })!

  const ref1 = await putSealedGenerated(store, plain, ctx, key)
  const ref2 = await putSealedGenerated(store, plain, ctx, key)
  assert.notEqual(ref1, ref2, 'fresh random GCM nonce produces distinct ciphertext hashes')
  assert.deepEqual([...remote.keys()], [expectedTarget], 'both writes target the exact same deterministic Drive key')
  assert.ok((await readSealedGenerated(store, ref2, ctx, plain.length, key)).equals(plain))

  // Legacy object stored solely under ciphertext SHA-256 still decrypts cleanly via fallback read
  const legacySealed = sealColdObject(plain, ctx, key)
  const legacySha = sha(legacySealed)
  remote.clear()
  remote.set(
    `gdrive:${PERSONAL_GENERATED_ROOT}/${legacySha.slice(0, 2)}/${legacySha}`,
    legacySealed,
  )
  assert.ok((await readSealedGenerated(store, `ocv1:${legacySha}`, ctx, plain.length, key)).equals(plain))
})

test('GCS readGcsGeneration falls back to legacy ciphertext SHA name on 404 with same generation and verification', async () => {
  const key = randomBytes(32)
  const plain = randomBytes(65536)
  const ctx = { uid: '77', relPath: 'generated/legacy.pdf', sha256: sha(plain) }
  const legacySealed = sealColdObject(plain, ctx, key)
  const legacySha = sha(legacySealed)
  const bucket = 'oc-commercial-legacy-test'
  const hostname = 'commercial-legacy-host'
  const generation = '9876543210123456'
  const legacyName = `${GCS_PREFIX}/${legacySha.slice(0, 2)}/${legacySha}`
  const hmacKey = coldObjectKey(ctx, key)
  const hmacName = `${GCS_PREFIX}/${hmacKey.slice(0, 2)}/${hmacKey}`

  const requestedNames: string[] = []
  const store = commercialGeneratedGcs(bucket, 'read', {
    hostname,
    ticket: async (role) => ({
      role,
      bucket,
      hostname,
      expiresMs: Date.now() + 600_000,
      accessToken: `legacy-token-${role}-${requestedNames.length}`,
    }),
    async request(input) {
      const url = new URL(String(input))
      const name = decodeURIComponent(url.pathname.slice(`/storage/v1/b/${bucket}/o/`.length))
      requestedNames.push(name)
      assert.equal(url.searchParams.get('generation'), generation)
      if (name === legacyName) {
        return new Response(new Uint8Array(legacySealed), {
          headers: { 'x-goog-generation': generation },
        })
      }
      return new Response('Not Found', { status: 404 })
    },
  })!

  const ref = `ocv1:gcs:${bucket}:${generation}:${legacySha}`
  const restored = await readSealedGenerated(store, ref, ctx, plain.length, key)
  assert.ok(restored.equals(plain))
  assert.deepEqual(requestedNames, [hmacName, legacyName])
})

test('GCS post-upload transient readback failure preserves staging receipt so retries avoid permanent 412', async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), 'cold-dedup-transient-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const uid = 29
  const relPath = 'generated/transient.pdf'
  const volumeDataDir = join(root, 'vol-29')
  const stagingRoot = join(root, 'staging')
  const src = join(volumeDataDir, relPath)
  await mkdir(dirname(src), { recursive: true })
  await mkdir(stagingRoot, { mode: 0o700 })

  const plain = randomBytes(65536)
  await writeFile(src, plain, { mode: 0o600 })
  const old = new Date(Date.now() - 45 * 86400000)
  await utimes(src, old, old)
  const page = await scanGeneratedCandidates({
    volumeDataDir,
    nowMs: Date.now(),
    maxEntries: 10,
    maxFiles: 2,
  })
  assert.equal(page.candidates.length, 1)

  const key = randomBytes(32)
  const bucket = 'oc-commercial-transient-test'
  const hostname = 'commercial-transient-host'
  const objects = new Map<string, { generation: string; bytes: Buffer }>()
  let uploads = 0
  let getAttempts = 0
  let failGetWith503 = true

  const store = commercialGeneratedGcs(bucket, 'copy', {
    hostname,
    ticket: async (role) => ({
      role,
      bucket,
      hostname,
      expiresMs: Date.now() + 600_000,
      accessToken: `transient-token-${role}-${uploads}-${getAttempts}`,
    }),
    async request(input, init) {
      const url = new URL(String(input))
      if (init?.method === 'POST') {
        uploads++
        const name = url.searchParams.get('name')!
        if (objects.has(name)) return new Response('Precondition Failed', { status: 412 })
        const bytes = Buffer.from(init.body as Uint8Array)
        const generation = '555555555'
        objects.set(name, { generation, bytes })
        return Response.json({ bucket, name, generation, size: String(bytes.length) })
      }
      getAttempts++
      if (failGetWith503) return new Response('Service Unavailable', { status: 503 })
      const name = decodeURIComponent(url.pathname.slice(`/storage/v1/b/${bucket}/o/`.length))
      const entry = objects.get(name)
      if (!entry || entry.generation !== url.searchParams.get('generation')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response(new Uint8Array(entry.bytes), {
        headers: { 'x-goog-generation': entry.generation },
      })
    },
  })!

  let ledgerRow: ColdReceipt | null = null
  const job: ColdJob = {
    uid,
    file: page.candidates[0]!,
    volumeDataDir,
    store,
    key,
    stagingRoot,
    mode: 'copy',
    allowed: async () => true,
    find: async () => ledgerRow,
    save: async (row) => {
      ledgerRow = row
      return true
    },
    promote: async () => false,
  }

  // Run 1: GCS POST succeeds (generation recorded), immediate readback hits transient 503.
  await assert.rejects(() => tierOneGenerated(job))
  assert.equal(uploads, 1)
  assert.equal((await readdir(stagingRoot)).length, 1, 'staging receipt persisted right after POST')

  // Run 2: Readback still hits transient 503 -> staging receipt MUST be preserved (no re-upload / no 412).
  await assert.rejects(() => tierOneGenerated(job))
  assert.equal(uploads, 1, 'must NOT re-upload while readback error is transient')
  assert.equal((await readdir(stagingRoot)).length, 1, 'staging receipt preserved across transient 503')

  // Run 3: Network recovers -> verifies staged generation, commits DB row, clears staging receipt.
  failGetWith503 = false
  assert.equal(await tierOneGenerated(job), 'verified')
  assert.equal(uploads, 1)
  assert.ok(ledgerRow)
  assert.deepEqual(await readdir(stagingRoot), [])
})
