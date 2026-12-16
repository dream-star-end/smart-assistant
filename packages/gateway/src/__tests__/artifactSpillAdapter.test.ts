import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { assertBoundedTruncationReceipt } from '@openclaude/protocol/ocp'
import { createArtifactStore } from '@openclaude/storage'
import { formatBoundedOutputWithArtifact } from '../artifactSpillAdapter.js'

async function fixture(t: TestContext, maxArtifactBytes?: number) {
  const rootDir = await mkdtemp(join(tmpdir(), 'ocp-spill-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const store = createArtifactStore({ rootDir, limits: { maxArtifactBytes } })
  return { rootDir, store }
}

test('empty, below-limit and exact-fit output stay inline without storage I/O', async t => {
  const { rootDir, store } = await fixture(t, 0)
  for (const text of ['', 'a', '你好']) {
    const result = await formatBoundedOutputWithArtifact({ text, maxInlineBytes: 6, store })
    const total = Buffer.byteLength(text)
    assert.deepEqual(result, { text, receipt: { truncated: false, shown: total, total } })
    assertBoundedTruncationReceipt(result.receipt)
  }
  assert.deepEqual(await readdir(rootDir), [])
})

test('every UTF-8 cut returns a valid prefix and the same lossless artifact', async t => {
  const { store } = await fixture(t)
  const text = 'A中🙂é!'
  const prefixes = ['', 'A', 'A', 'A', 'A中', 'A中', 'A中', 'A中', 'A中🙂', 'A中🙂', 'A中🙂é']
  const refs = new Set<string>()
  for (const [maxInlineBytes, expected] of prefixes.entries()) {
    const result = await formatBoundedOutputWithArtifact({
      text, maxInlineBytes, store, meta: { source: 'test' },
    })
    const { receipt } = result
    assertBoundedTruncationReceipt(receipt)
    assert.ok(receipt.truncated)
    assert.equal(result.text, expected)
    assert.equal(receipt.shown, Buffer.byteLength(expected))
    assert.equal(receipt.total, Buffer.byteLength(text))
    assert.deepEqual(await store.get(receipt.artifactRef), Buffer.from(text))
    refs.add(receipt.artifactRef)
  }
  assert.equal(refs.size, 1)
})

test('a spill failure rejects instead of silently returning partial text', async t => {
  const { store } = await fixture(t, 3)
  await assert.rejects(
    formatBoundedOutputWithArtifact({ text: '全文', maxInlineBytes: 3, store }),
    /storage.artifact.max_bytes/,
  )
})

test('invalid byte budgets reject before a write', async t => {
  const { store, rootDir } = await fixture(t)
  for (const maxInlineBytes of [-1, 0.5, NaN, Infinity]) {
    await assert.rejects(
      formatBoundedOutputWithArtifact({ text: 'abc', maxInlineBytes, store }),
      RangeError,
    )
  }
  assert.deepEqual(await readdir(rootDir), [])
})
