import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { scanGeneratedCandidates } from '../../scripts/lib/generatedColdCandidates.js'
import {
  type ColdJob,
  type ColdProof,
  type ColdReceipt,
  tierOneGenerated,
} from '../../scripts/lib/generatedTierFile.js'
import {
  type ColdVolumeFileBlobStore,
  type ColdVolumeFilePool,
  type ColdVolumeFileState,
  createColdVolumeFileRehydrator,
} from '../agent-sandbox/coldVolumeFiles.js'
import { makeInternalArtifactBlobsHandler } from '../http/internalArtifactBlobs.js'

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

// Only the CAS and database boundaries are simulated. Scan, seal, remote verification,
// detach/rollback and the container reader operate on actual bytes and isolated files.
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tier-generated-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const uid = 42
  const relPath = 'generated/合成/样张.pdf'
  const volume = (id: number) => join(root, 'vol-' + id)
  const volumeDataDir = volume(uid)
  const src = join(volumeDataDir, relPath)
  const stagingRoot = join(root, 'recovery')
  await mkdir(dirname(src), { recursive: true })
  await mkdir(stagingRoot, { mode: 0o700 })
  const bytes = Buffer.alloc(65536, 'ONLY-SYNTHETIC-GENERATED-CONTENT-')
  const key = randomBytes(32)
  const old = new Date(Date.now() - 45 * 86400000)
  await writeFile(src, bytes, { mode: 0o600 })
  await utimes(src, old, old)
  const owner = await lstat(src)
  const page = await scanGeneratedCandidates({
    volumeDataDir,
    nowMs: Date.now(),
    maxEntries: 10,
    maxFiles: 2,
  })
  assert.equal(page.candidates.length, 1)
  const ledger: { row: ColdReceipt | null; state?: ColdVolumeFileState } = { row: null }
  const counts = { writes: 0, verifies: 0, fallback: 0, promotes: 0, updates: 0 }
  const objects = new Map<string, Buffer>()
  const store: ColdVolumeFileBlobStore = {
    async storePhysicalObject(data) {
      counts.writes++
      const payload = Buffer.from(data)
      const sha256 = digest(payload)
      objects.set(sha256, payload)
      return { sha256, sizeBytes: payload.length, storageUri: 'cas://sha256/' + sha256 }
    },
    async verifyTargetPhysicalObject(sha) {
      counts.verifies++
      const payload = objects.get(sha)
      return payload ? Buffer.from(payload) : null
    },
    async readPhysicalObject() {
      counts.fallback++
      return Buffer.from(bytes)
    },
  }
  const job: ColdJob = {
    uid,
    file: page.candidates[0],
    volumeDataDir,
    store,
    key,
    stagingRoot,
    mode: 'copy',
    allowed: async () => true,
    find: async () => ledger.row,
    save: async (row) => {
      ledger.row = row
      ledger.state = 'backed_up'
      return true
    },
    promote: async (row, detach) => {
      counts.promotes++
      assert.deepEqual(row, ledger.row)
      assert.equal(ledger.state, 'backed_up')
      await detach()
      await assert.rejects(lstat(src), { code: 'ENOENT' })
      ledger.state = 'archived'
      return true
    },
  }
  const pool: ColdVolumeFilePool = {
    async query<T extends Record<string, unknown>>(sql: string, values: unknown[] = []) {
      const row = ledger.row
      const match = ledger.state === 'archived' && values[0] === String(row?.uid)
      if (sql.includes('SELECT rel_path, sha256')) {
        assert.match(sql, /state = 'archived'/)
        if (row && match && (values[1] as string[]).includes(row.relPath)) {
          const result = {
            rel_path: row.relPath,
            sha256: row.sha256,
            size_bytes: String(row.size),
            orig_mtime_ms: String(row.mtimeMs),
            cold_blob_ref: row.ref,
          }
          return { rows: [result as unknown as T], rowCount: 1 }
        }
      } else if (sql.includes("SET state = 'rehydrated'")) {
        assert.match(sql, /cold_blob_ref = \$3/)
        if (row && match && values[1] === row.relPath && values[2] === row.ref) {
          counts.updates++
          ledger.state = 'rehydrated'
          return { rows: [], rowCount: 1 }
        }
      } else {
        throw new Error('Unexpected fixture query')
      }
      return { rows: [], rowCount: 0 }
    },
  }
  const issuedKeys: Buffer[] = []
  const reader = createColdVolumeFileRehydrator({
    pool,
    store,
    volumeDataDirForUid: volume,
    targetUid: owner.uid,
    targetGid: owner.gid,
    readSealKey: async () => {
      const copy = Buffer.from(key)
      issuedKeys.push(copy)
      return copy
    },
  })
  const warnings: unknown[] = []
  const restore = (id = uid, path = relPath) =>
    reader.rehydrateForContainerPath({
      uid: id,
      log: { warn: (_, meta) => warnings.push(meta) },
      containerPath: '/home/agent/.openclaude/' + path,
    })
  async function copy() {
    assert.equal(await tierOneGenerated(job), 'verified')
    const row = ledger.row
    assert.ok(row)
    const proof: ColdProof = {
      uid,
      relPath,
      sha256: row.sha256,
      access: 'proxy-only',
      expiresMs: Date.now() + 60_000,
      restoredRef: row.ref,
    }
    const release: ColdJob = { ...job, mode: 'release', proof }
    return { row, proof, release }
  }
  return {
    job,
    warnings,
    copy,
    ledger,
    counts,
    src,
    bytes,
    objects,
    store,
    restore,
    issuedKeys,
    volume,
    reader,
  }
}

async function startRecall(
  t: TestContext,
  f: Awaited<ReturnType<typeof fixture>>,
  limits?: { maxGlobal?: number; maxPerTenant?: number; maxQueue?: number; queueTimeoutMs?: number },
) {
  let enabled = false
  const handle = makeInternalArtifactBlobsHandler({
    getStore: () => undefined,
    verify: async (req) => {
      if (req.headers.authorization === 'Bearer fixture')
        return { userId: BigInt(f.job.uid), hostUuid: 'local' }
      if (req.headers.authorization === 'Bearer remote')
        return { userId: f.job.uid, hostUuid: 'elsewhere' }
      if (req.headers.authorization === 'Bearer other')
        return { userId: f.job.uid + 1, hostUuid: 'local' }
      throw new Error('unverified')
    },
    generatedRecall: {
      hostUuid: 'local',
      getReader: () => (enabled ? f.reader : null),
      ...limits,
    },
  })
  const server = createServer((req, res) => {
    void handle(req, res, { hostUuid: 'local', boundIp: '127.0.0.1' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const post = async (body: unknown, caller = 'fixture') => {
    const res = await fetch(
      `http://127.0.0.1:${addr.port}/internal/v3/artifact-blobs/recall-generated`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${caller}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    )
    return { status: res.status, body: await res.json() }
  }
  return {
    post,
    enable: () => {
      enabled = true
    },
  }
}

test('agent recalls only its own archived generated ciphertext at the original path', async (t) => {
  const f = await fixture(t)
  const { release, row } = await f.copy()
  const { post, enable } = await startRecall(t, f)
  const input = { containerPath: `/home/agent/.openclaude/${row.relPath}` }
  assert.equal((await post(input)).status, 503)
  enable()
  assert.equal((await post(input)).status, 404) // backed up, not archived
  assert.equal(await tierOneGenerated(release), 'released')
  assert.equal((await post(input, 'anonymous')).status, 401)
  assert.equal((await post(input, 'remote')).status, 403)
  assert.equal((await post(input, 'other')).status, 404)
  assert.equal((await post({ ...input, uid: 42 })).status, 400)
  for (const bad of [
    'uploads/a.pdf',
    'workspace/a.pdf',
    'generated/.a',
    'generated//a',
    'generated/../a',
  ]) {
    assert.equal((await post({ containerPath: `/home/agent/.openclaude/${bad}` })).status, 404)
  }
  f.ledger.row = { ...row, ref: row.sha256 }
  assert.equal((await post(input)).status, 404)
  f.ledger.row = row
  await assert.rejects(lstat(f.src), { code: 'ENOENT' })
  assert.deepEqual(await post(input), { status: 200, body: { ok: true, status: 'rehydrated' } })
  assert.deepEqual(await readFile(f.src), f.bytes)
  assert.equal(f.ledger.state, 'rehydrated')
  assert.equal(f.counts.fallback, 0)
  await rm(f.src)
  assert.equal((await post(input)).status, 404)
})

test('agent recall queues modest bursts, returns 429 on saturation, hides object errors, protects newer work and releases slots', async (t) => {
  const f = await fixture(t)
  const { release, row } = await f.copy()
  const { post, enable } = await startRecall(t, f, {
    maxGlobal: 2,
    maxPerTenant: 2,
    maxQueue: 1,
    queueTimeoutMs: 2_000,
  })
  enable()
  const input = { containerPath: `/home/agent/.openclaude/${row.relPath}` }
  assert.equal(await tierOneGenerated(release), 'released')
  // Test concurrent multi-path recall slots + bounded queue + 429 saturation
  let active = 0
  let peakActive = 0
  let releaseBurst!: () => void
  let bothEntered!: () => void
  const enteredBoth = new Promise<void>((r) => {
    bothEntered = r
  })
  const waitBurst = new Promise<void>((r) => {
    releaseBurst = r
  })
  const origRecall = f.reader.recallArchivedGenerated!
  ;(f.reader as { recallArchivedGenerated: typeof origRecall }).recallArchivedGenerated = async ({
    containerPath,
  }) => {
    if (containerPath.includes('burst-')) {
      active++
      peakActive = Math.max(peakActive, active)
      if (active === 2) bothEntered()
      try {
        await waitBurst
        return { status: 'rehydrated', relPath: 'generated/burst.pdf', sizeBytes: 1 }
      } finally {
        active--
      }
    }
    return origRecall({ uid: f.job.uid, containerPath })
  }
  const b1 = post({ containerPath: '/home/agent/.openclaude/generated/burst-1.pdf' })
  const b2 = post({ containerPath: '/home/agent/.openclaude/generated/burst-2.pdf' })
  await enteredBoth
  assert.equal(peakActive, 2)
  // 3rd request queues (maxQueue=1); 4th saturates and gets 429 immediately.
  const b3 = post({ containerPath: '/home/agent/.openclaude/generated/burst-3.pdf' })
  await new Promise((r) => setTimeout(r, 40))
  try {
    assert.equal(
      (await post({ containerPath: '/home/agent/.openclaude/generated/burst-4.pdf' })).status,
      429,
    )
  } finally {
    releaseBurst()
  }
  const [rb1, rb2, rb3] = await Promise.all([b1, b2, b3])
  for (const ok of [rb1, rb2, rb3]) {
    assert.deepEqual(ok, { status: 200, body: { ok: true, status: 'rehydrated' } })
  }
  // Restore real path test: hides sensitive object errors, releases slot, never overwrites newer work.
  ;(f.reader as { recallArchivedGenerated: typeof origRecall }).recallArchivedGenerated = origRecall
  f.store.verifyTargetPhysicalObject = async () => {
    throw Error('sensitive object error')
  }
  const failure = await post(input)
  assert.equal(failure.status, 503)
  assert.doesNotMatch(JSON.stringify(failure.body), /sensitive|\.pdf|ocv1:/)
  await assert.rejects(lstat(f.src), { code: 'ENOENT' })
  assert.equal(f.ledger.state, 'archived')
  await writeFile(f.src, 'new content')
  assert.deepEqual(await post(input), {
    status: 200,
    body: { ok: true, status: 'already_present' },
  })
  assert.equal(await readFile(f.src, 'utf8'), 'new content')
})

test('copy verifies ciphertext on the target, retains the source and deduplicates retries', async (t) => {
  const f = await fixture(t)
  const { row } = await f.copy()
  assert.equal(row.sha256, digest(f.bytes))
  assert.match(row.ref, /^ocv1:[a-f0-9]{64}$/)
  const remote = f.objects.get(row.ref.slice(5))
  assert.ok(remote)
  assert.equal(remote.includes(f.bytes.subarray(0, 80)), false)
  assert.notEqual(digest(remote), row.sha256)
  assert.equal(f.counts.verifies, 1)
  assert.equal(f.ledger.state, 'backed_up')
  assert.equal((await f.restore()).status, 'miss')
  assert.equal(await tierOneGenerated(f.job), 'skipped')
  assert.equal(f.counts.writes, 1)
  assert.equal((await lstat(f.src)).atimeMs, f.job.file.atimeMs)
  assert.deepEqual(await readFile(f.src), f.bytes)
})

test('bad remote verification cannot mint a receipt or use a good local fallback', async (t) => {
  const f = await fixture(t)
  const verify = f.store.verifyTargetPhysicalObject!
  f.store.verifyTargetPhysicalObject = async (sha) => {
    const bad = await verify(sha)
    assert.ok(bad)
    bad[bad.length - 1] ^= 1
    return bad
  }
  await assert.rejects(tierOneGenerated(f.job), /readback mismatch/)
  assert.equal(f.ledger.row, null)
  assert.equal(f.counts.fallback, 0)
  assert.deepEqual(await readFile(f.src), f.bytes)
})

test('release does not require per-file ColdProof and still re-verifies remote ciphertext before promotion', async (t) => {
  const f = await fixture(t)
  const { release } = await f.copy()
  // Remote corruption still blocks promotion even without a ColdProof gate.
  f.objects.clear()
  await assert.rejects(tierOneGenerated({ ...release, proof: undefined }), /readback mismatch/)
  assert.equal(f.counts.promotes, 0)
  assert.equal(f.counts.fallback, 0)
  assert.equal(f.ledger.state, 'backed_up')
  assert.deepEqual(await readFile(f.src), f.bytes)
  // Freshly uploaded & verified remote ciphertext releases cleanly without manual ColdProof.
  f.ledger.row = null
  f.ledger.state = undefined
  const fresh = await f.copy()
  assert.equal(await tierOneGenerated({ ...fresh.release, proof: undefined }), 'released')
  assert.equal(f.ledger.state, 'archived')
})

test('transaction failure after detaching restores the same inode and clears the journal', async (t) => {
  const f = await fixture(t)
  const { release } = await f.copy()
  release.promote = async (_row, detach) => {
    await detach()
    await assert.rejects(lstat(f.src), { code: 'ENOENT' })
    throw new Error('synthetic commit failure')
  }
  await assert.rejects(tierOneGenerated(release), /synthetic commit failure/)
  assert.equal(f.ledger.state, 'backed_up')
  assert.equal((await lstat(f.src)).ino, release.file.ino)
  assert.deepEqual(await readFile(f.src), f.bytes)
  assert.deepEqual(await readdir(release.stagingRoot), [])
})

test('a new file wins rollback races; the original and recovery note survive privately', async (t) => {
  const f = await fixture(t)
  const { release, row } = await f.copy()
  release.promote = async (_row, detach) => {
    await detach()
    await writeFile(f.src, 'concurrent replacement', { flag: 'wx' })
    return false
  }
  await assert.rejects(tierOneGenerated(release), { code: 'EEXIST' })
  assert.equal(await readFile(f.src, 'utf8'), 'concurrent replacement')
  const pending = await readdir(release.stagingRoot)
  assert.equal(pending.length, 1)
  const dir = join(release.stagingRoot, pending[0])
  assert.equal((await lstat(dir)).mode & 0o077, 0)
  assert.deepEqual(await readFile(join(dir, 'original')), f.bytes)
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'receipt.json'), 'utf8')), row)
})

test('released ciphertext is tenant/path bound; valid restore is private, exact and one-shot', async (t) => {
  const f = await fixture(t)
  const { row, release } = await f.copy()
  assert.equal(await tierOneGenerated(release), 'released')
  assert.equal(f.ledger.state, 'archived')
  await assert.rejects(lstat(f.src), { code: 'ENOENT' })
  assert.deepEqual(await readdir(release.stagingRoot), [])
  // Simulate a valid index entry pointing to somebody else's ciphertext, not a DB miss.
  const otherUid = row.uid + 1
  await mkdir(f.volume(otherUid))
  for (const misbound of [
    { ...row, uid: otherUid },
    { ...row, relPath: 'generated/other.pdf' },
    { ...row, sha256: '0'.repeat(64) },
  ]) {
    f.ledger.row = misbound
    assert.equal((await f.restore(misbound.uid, misbound.relPath)).status, 'integrity_error')
    await assert.rejects(lstat(join(f.volume(misbound.uid), misbound.relPath)), { code: 'ENOENT' })
  }
  f.ledger.row = row
  assert.equal(f.counts.updates, 0)
  assert.deepEqual(await f.restore(), {
    status: 'rehydrated',
    relPath: row.relPath,
    sizeBytes: f.bytes.length,
  })
  assert.equal(f.issuedKeys.length, 4)
  assert.ok(f.issuedKeys.every((key) => key.equals(Buffer.alloc(32))))
  assert.equal(f.counts.fallback, 0)
  assert.equal(f.counts.updates, 1)
  assert.equal(f.ledger.state, 'rehydrated')
  assert.equal((await lstat(f.src)).mode & 0o777, 0o600)
  assert.deepEqual(await readFile(f.src), f.bytes)
  await rm(f.src)
  assert.equal((await f.restore()).status, 'miss')
})

test('hydration does not replace a new local file published during the object read', async (t) => {
  const f = await fixture(t)
  const { release } = await f.copy()
  assert.equal(await tierOneGenerated(release), 'released')
  const verify = f.store.verifyTargetPhysicalObject!
  f.store.verifyTargetPhysicalObject = async (sha) => {
    await writeFile(f.src, 'new local data', { flag: 'wx' })
    return verify(sha)
  }
  assert.equal((await f.restore()).status, 'already_present')
  assert.equal(await readFile(f.src, 'utf8'), 'new local data')
  assert.deepEqual(await readdir(dirname(f.src)), ['样张.pdf'])
  assert.equal(f.ledger.state, 'rehydrated')
})

test('relatime drift alone does not invalidate a scan', async t => {
  const { job } = await fixture(t)
  assert.equal(await tierOneGenerated({ ...job, file: { ...job.file, atimeMs: job.file.atimeMs - 1 } }), 'verified')
})

test('transient transport failures retain the archive, scrub logs and permit retry', async t => {
  const f = await fixture(t)
  const { release, row } = await f.copy()
  assert.equal(await tierOneGenerated(release), 'released')
  const read = f.store.verifyTargetPhysicalObject
  for (const err of [new Error('HTTP 429 token=private'), Object.assign(new Error('secret'), { code: 'ECONNRESET' }),
    Object.assign(new Error('stderr'), { code: 'RCLONE_EXIT_5' })]) {
    f.store.verifyTargetPhysicalObject = async () => { throw err }
    assert.equal((await f.restore()).status, 'transient_error')
    assert.equal(f.ledger.state, 'archived')
    await assert.rejects(lstat(f.src), { code: 'ENOENT' })
  }
  assert.deepEqual(f.warnings.at(-1), { uid: String(row.uid), relPath: row.relPath,
    code: 'RCLONE_EXIT_5', status: 'transient_error' })
  assert.doesNotMatch(JSON.stringify(f.warnings), /private|secret|stderr/)
  f.store.verifyTargetPhysicalObject = read
  assert.equal((await f.restore()).status, 'rehydrated')
})

test('unused policy keeps a file read between scan and either copy or release', async t => {
  for (const mode of ['copy', 'release'] as const) {
    const f = await fixture(t)
    const job = mode === 'copy' ? f.job : (await f.copy()).release
    await readFile(f.src)
    const afterRead = await lstat(f.src)
    assert.ok(afterRead.atimeMs > job.file.atimeMs)
    assert.equal(afterRead.mtimeMs, job.file.mtimeMs)
    assert.equal(afterRead.ctimeMs, job.file.ctimeMs)
    assert.equal(await tierOneGenerated({ ...job, requireUnused: true, minAgeMs: 30 * 86400000 }), 'skipped')
    assert.equal(f.counts.promotes, 0)
    assert.equal(f.counts.writes, mode === 'copy' ? 0 : 1)
    assert.deepEqual(await readFile(f.src), f.bytes)
  }
})

test('unused policy rechecks access at detach and skips recent reads without a copied receipt loss', async t => {
  const f = await fixture(t)
  const { release } = await f.copy()
  const promote = release.promote
  release.promote = async (row, detach) => {
    await readFile(f.src)
    return promote(row, detach)
  }
  await assert.rejects(tierOneGenerated({ ...release, requireUnused: true, minAgeMs: 30 * 86400000 }),
    /File or permissions changed/)
  assert.equal(f.ledger.state, 'backed_up')
  assert.deepEqual(await readFile(f.src), f.bytes)
})

test('unused policy allows a genuine idle owner to recall exact bytes', async t => {
  const f = await fixture(t)
  const policy = { requireUnused: true, minAgeMs: 30 * 86400000 }
  assert.equal(await tierOneGenerated({ ...f.job, ...policy }), 'verified')
  assert.equal(await tierOneGenerated({ ...f.job, ...policy, mode: 'release' }), 'released')
  assert.equal((await f.restore()).status, 'rehydrated')
  assert.deepEqual(await readFile(f.src), f.bytes)
})

test('unused policy rechecks a read during copy, before writing the ledger', async t => {
  const f = await fixture(t)
  const verify = f.store.verifyTargetPhysicalObject!
  f.store.verifyTargetPhysicalObject = async sha => {
    const sealed = await verify(sha)
    await readFile(f.src)
    return sealed
  }
  const job = { ...f.job, requireUnused: true, minAgeMs: 30 * 86400000 }
  assert.equal(await tierOneGenerated(job), 'skipped')
  assert.equal(f.counts.writes, 1)
  assert.equal(f.counts.verifies, 1)
  assert.equal(f.ledger.row, null)
  assert.equal(f.counts.promotes, 0)
  assert.deepEqual(await readFile(f.src), f.bytes)
})

test('unused policy protects concurrent workers sharing a staged receipt after a new read', async t => {
  const f = await fixture(t)
  const verify = f.store.verifyTargetPhysicalObject!
  let entered = 0
  let second: string | undefined
  const job = { ...f.job, requireUnused: true, minAgeMs: 30 * 86400000 }
  f.store.verifyTargetPhysicalObject = async sha => {
    const sealed = await verify(sha)
    // Interleave the second worker deterministically after the first upload.
    // The second worker verifies the staged ciphertext, then a user reads.
    if (++entered === 1) second = await tierOneGenerated({ ...job })
    else await readFile(f.src)
    return sealed
  }
  const first = await tierOneGenerated(job)
  assert.equal(entered, 2)
  assert.equal(f.counts.writes, 1)
  assert.equal(f.counts.verifies, 2)
  assert.deepEqual([first, second], ['skipped', 'skipped'])
  assert.equal(f.ledger.row, null)
  assert.equal(f.counts.promotes, 0)
  assert.deepEqual(await readFile(f.src), f.bytes)
})
