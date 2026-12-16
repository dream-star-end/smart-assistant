import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ArtifactDigest } from '@openclaude/protocol/ocp'
import { createArtifactStore, type ArtifactStoreOptions } from '../artifactStore.js'

async function fixture(t: TestContext, limits?: ArtifactStoreOptions['limits']) {
  const dir = await mkdtemp(join(tmpdir(), 'ocp-artifacts-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const rootDir = join(dir, 'store')
  return { rootDir, store: createArtifactStore({ rootDir, limits }) }
}

test('put publishes raw bytes in the SHA-256 bucket and survives reopening', async t => {
  const { rootDir, store } = await fixture(t)
  const data = Buffer.from([0, 1, 255, 128])
  const hex = createHash('sha256').update(data).digest('hex')
  const digest = ArtifactDigest('sha256:' + hex)
  assert.equal(await store.has(digest), false)
  assert.equal(await store.stat(digest), null)
  await assert.rejects(store.get(digest), { code: 'ENOENT' })

  const result = await store.put(data)
  assert.deepEqual(result, { digest, bytes: data.length, deduplicated: false })
  const bucket = join(rootDir, hex.slice(0, 2))
  assert.deepEqual(await readdir(bucket), [hex])
  assert.deepEqual(await readFile(join(bucket, hex)), data)

  const reopened = createArtifactStore({ rootDir })
  assert.equal(await reopened.has(digest), true)
  assert.deepEqual(await reopened.get(digest), data)
  const info = await reopened.stat(digest)
  assert.ok(info)
  assert.equal(info.digest, digest)
  assert.equal(info.bytes, data.length)
  assert.ok(info.mtimeMs > 0)
})

test('deduplication is by bytes, not input type or reference metadata', async t => {
  const { store } = await fixture(t)
  const first = await store.put('全文', { source: 'a' })
  const second = await store.put(Buffer.from('全文'), { source: 'b' })
  assert.equal(first.bytes, 6)
  assert.equal(second.digest, first.digest)
  assert.equal(second.deduplicated, true)
  assert.deepEqual(second.meta, { source: 'b' })
  assert.equal((await store.get(first.digest)).toString(), '全文')
})

test('concurrent puts snapshot mutable input and report a single new blob', async t => {
  const { store } = await fixture(t)
  const data = new Uint8Array([42])
  const writes = [store.put(data), store.put(data), store.put(data)]
  data.fill(0)
  const results = await Promise.all(writes)
  assert.equal(results.filter(r => !r.deduplicated).length, 1)
  assert.equal(new Set(results.map(r => r.digest)).size, 1)
  assert.deepEqual(await store.get(results[0].digest), Buffer.from([42]))
})

test('get, stat and has reject malformed digests before path resolution', async t => {
  const { store } = await fixture(t)
  const hex = 'a'.repeat(64)
  for (const digest of [
    hex, 'md5:' + hex, 'sha256:' + hex.toUpperCase(), 'sha256:' + hex.slice(1),
    'sha256:' + hex + '\n', 'sha256:../../secret', 'sha256:' + hex + '/../../file',
  ]) {
    for (const read of [store.get, store.stat, store.has]) {
      await assert.rejects(read(digest), /Invalid ArtifactDigest/)
    }
  }
})

test('prune only removes old blobs, not freshly referenced content or temporary files', async t => {
  const { rootDir, store } = await fixture(t)
  assert.equal(await store.pruneOlderThan(Date.now()), 0)
  const old = await store.put('old')
  const renewed = await store.put('renewed')
  const fresh = await store.put('fresh')
  const pathOf = (digest: string) => join(rootDir, digest.slice(7, 9), digest.slice(7))
  const temp = pathOf(old.digest) + '.tmp'
  await writeFile(temp, 'pending')
  for (const file of [pathOf(old.digest), pathOf(renewed.digest), temp]) {
    await utimes(file, 1, 1)
  }
  await store.put('renewed')
  assert.equal(await store.pruneOlderThan(1000), 0)
  assert.equal(await store.pruneOlderThan(1001), 1)
  assert.equal(await store.has(old.digest), false)
  assert.equal(await store.has(renewed.digest), true)
  assert.equal(await store.has(fresh.digest), true)
  assert.equal(await readFile(temp, 'utf8'), 'pending')
  assert.equal(await store.pruneOlderThan(1001), 0)
})

test('byte budget rejects overflow before writing and allows exact and empty blobs', async t => {
  const { rootDir, store } = await fixture(t, { maxArtifactBytes: 3 })
  await assert.rejects(store.put('🙂'), /storage.artifact.max_bytes/)
  await assert.rejects(readdir(rootDir), { code: 'ENOENT' })
  assert.equal((await store.put('中')).bytes, 3)
  const empty = await store.put('')
  assert.equal((await store.get(empty.digest)).length, 0)
})
