import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inflateSync } from 'node:zlib'
import { diagnose, fixture } from './geminiRetrieval.mjs'

const approved = ['--approved-gemini']

// A deterministic routing double, never a cloud result.
function setup() {
  const calls = []
  const basis = i => {
    const v = new Float32Array(1536)
    v[i] = i + 3
    return v
  }
  const provider = {
    providerId: 'gemini', modelId: 'gemini-embedding-2', dimensions: 1536,
    backendId: 'generativelanguage.googleapis.com',
    async embed(items, kind) {
      calls.push([kind, items.length])
      return (kind === 'query' ? [4, 0, 8, 5, 7, 1, 3, 2, 6] : [0, 1, 2]).map(basis)
    },
    async embedMultimodal(items, kind) {
      calls.push([kind, items.length])
      return [3, 4, 5, 6, 7, 8].map(basis)
    },
  }
  const storage = {
    memoryGeminiProvider: () => provider, isMultimodalEmbeddingProvider: p => !!p.embedMultimodal,
  }
  return { calls, provider, storage, run: () => diagnose(approved, () => storage) }
}

test('default mode touches no provider, outputs no vectors and accepts no user files', async () => {
  const forbidden = () => assert.fail('provider was reached')
  const preview = await diagnose([], forbidden)
  assert.deepEqual(preview, { mode: 'offline', digest: fixture().digest, cloudTested: false, texts: 3, files: 6, queries: 9 })
  await assert.rejects(diagnose([...approved, 'private.pdf'], forbidden), assert.AssertionError)
})

test('the cross-modal arm contains only image or PDF bytes, without a title or text hint', () => {
  const { files, questions } = fixture()
  assert.deepEqual(questions.map(([id]) => id).sort(), [0, 1, 2, 3, 4, 5, 6, 7, 8])
  for (const [i, input] of files.entries()) {
    assert.deepEqual(Object.keys(input), ['parts'])
    assert.equal(input.parts.length, 1)
    assert.deepEqual(Object.keys(input.parts[0]), ['inlineData'])
    const { mimeType, data } = input.parts[0].inlineData
    const bytes = Buffer.from(data, 'base64')
    if (i < 3) {
      assert.equal(mimeType, 'image/png')
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      const at = bytes.indexOf('IDAT')
      const pixels = inflateSync(bytes.subarray(at + 4, at + 4 + bytes.readUInt32BE(at - 4)))
      assert.equal(pixels.length, 128 * 129)
      assert.equal(pixels[1], 0)
      assert.equal(pixels[64 * 129 + 65], 1)
    } else {
      assert.equal(mimeType, 'application/pdf')
      const file = bytes.toString()
      const offset = Number(file.match(/startxref\n(\d+)/)[1])
      assert.match(file.slice(offset), /^xref\n0 6/)
      for (const [j, entry] of file.slice(offset).split('\n').slice(3, 8).entries()) {
        assert.ok(file.slice(Number(entry.slice(0, 10))).startsWith(`${j + 1} 0 obj`))
      }
    }
  }
})

test('no fallback for an unavailable managed provider, wrong model or endpoint', async () => {
  const unavailable = setup()
  unavailable.storage.memoryGeminiProvider = () => null
  await assert.rejects(unavailable.run())
  assert.deepEqual(unavailable.calls, [])
  for (const change of [
    { providerId: 'other' }, { modelId: 'local-e5' }, { dimensions: 384 },
    { backendId: 'other.invalid' }, { embedMultimodal: null },
  ]) {
    const a = setup()
    Object.assign(a.provider, change)
    await assert.rejects(a.run())
    assert.deepEqual(a.calls, [])
  }
})

test('all targets compete with all nine documents; ties earn no artificial rank-one credit', async () => {
  const a = setup()
  const result = await a.run()
  assert.deepEqual(a.calls, [['document', 3], ['document', 6], ['query', 9]])
  assert.deepEqual(result.groups, ['text', 'png', 'pdf'].map(target => ({ target, n: 3, top1: 3, top3: 3, ties: 0 })))
  const tied = setup()
  tied.provider.embed = tied.provider.embedMultimodal = async items => items.map(() => new Float32Array(1536).fill(1))
  for (const group of (await tied.run()).groups) {
    assert.deepEqual([group.top1, group.top3, group.ties], [0, 0, 3])
  }
})

test('invalid, partial or failed results stop immediately, with no query, retry or fallback', async () => {
  for (const bad of [[], Array(6), new Float32Array(384), new Float32Array(1536), new Float32Array(1536).fill(Number.NaN), null]) {
    const a = setup()
    let attempts = 0
    a.provider.embedMultimodal = async items => {
      attempts++
      if (!bad) throw Error('offline')
      return Array.isArray(bad) ? bad : items.map(() => bad)
    }
    await assert.rejects(a.run())
    assert.equal(attempts, 1)
    assert.deepEqual(a.calls, [['document', 3]])
  }
})
