import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { MultimodalEmbeddingProvider } from '../embedding.js'

test('failed media writes retain status and bounded throttle hints, never provider text', async t => {
  const home = await mkdtemp(join(tmpdir(), 'oc-media-fail-'))
  process.env.OPENCLAUDE_HOME = home
  const { closeSessionsDb, indexMediaFile, paths } = await import('../index.js')
  assert.equal(paths.home, home)
  t.after(async () => {
    await closeSessionsDb()
    await rm(home, { recursive: true, force: true })
  })
  const path = join(home, 'original.png')
  await writeFile(path, 'offline media')
  const provider: MultimodalEmbeddingProvider = {
    providerId: 'gemini', modelId: 'offline', dimensions: 2,
    async embed() { return [] },
    async embedMultimodal() { return [new Float32Array([1, 0])] },
  }
  const fail = async (fault: Error, signal?: AbortSignal) => {
    const failed: MultimodalEmbeddingProvider = { ...provider, async embedMultimodal() { throw fault } }
    const result = await indexMediaFile(path, { signal, provider: failed })
    assert.equal(result.status, 'skipped')
    assert.doesNotMatch(JSON.stringify(result), /private-body/)
    return result
  }
  const fault = (status: number, retryAfterMs: number) =>
    Object.assign(new Error('private-body'), { status, retryAfterMs })
  for (const status of [401, 403, 413, 500, 503]) {
    const result = await fail(fault(status, 8_000))
    assert.equal(result.reason, 'embedding_failed')
    assert.equal(result.embeddingStatus, status)
    assert.equal(result.retryAfterMs, undefined)
  }
  assert.equal((await fail(fault(429, 8_000))).retryAfterMs, 8_000)
  assert.equal((await fail(fault(429, 9_000_000))).retryAfterMs, 300_000)
  assert.equal((await fail(fault(429, Number.NaN))).retryAfterMs, undefined)
  assert.equal((await fail(new TypeError('private-body'))).embeddingTransport, 'network')
  assert.equal((await fail(new Error('Embedding timeout error private-body'))).embeddingTransport, 'timeout')
  assert.equal((await fail(fault(401, 0), AbortSignal.abort())).reason, 'cancelled')
  assert.equal((await indexMediaFile(path, { provider })).status, 'indexed')
})
