import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  QMD_EMBED_LOCAL_DIMENSIONS,
  QMD_EMBED_LOCAL_MAX_BODY_BYTES,
  type WarmFeatureExtractionPipeline,
  type WarmQmdPipelineEntry,
  disposeWarmQmdEmbedders,
  embedLocalForRecall,
  handleQmdEmbedLocal,
  resetRecallCooldownForTest,
} from '../qmdEmbedLocal.js'

const tempRoot = mkdtempSync(join(tmpdir(), 'oc-qmd-gateway-test-'))

function createFakeModelDir(name: string): string {
  const dir = join(tempRoot, name)
  mkdirSync(join(dir, 'onnx'), { recursive: true })
  writeFileSync(join(dir, 'config.json'), '{}')
  writeFileSync(join(dir, 'tokenizer.json'), '{}')
  writeFileSync(join(dir, 'onnx', 'model_quantized.onnx'), 'stub')
  return dir
}

function makeFakePipeline(
  log: string[][],
  onDispose?: () => void,
): WarmFeatureExtractionPipeline {
  const fn: WarmFeatureExtractionPipeline = async (texts) => {
    log.push([...texts])
    return {
      tolist: () =>
        texts.map((_, idx) => {
          const vec = new Array<number>(QMD_EMBED_LOCAL_DIMENSIONS).fill(0)
          vec[idx % QMD_EMBED_LOCAL_DIMENSIONS] = 3
          vec[(idx + 1) % QMD_EMBED_LOCAL_DIMENSIONS] = 4
          return vec
        }),
    }
  }
  fn.dispose = () => {
    onDispose?.()
  }
  return fn
}

after(() => {
  try {
    rmSync(tempRoot, { recursive: true, force: true })
  } catch {
    /* best-effort: temp directory cleanup */
  }
})

describe('handleQmdEmbedLocal', () => {
  it('enforces loopback-only, gateway bearer auth, and POST method', async () => {
    const nonLoopback = await handleQmdEmbedLocal({
      method: 'POST',
      remoteAddress: '10.0.0.5',
      authorized: true,
      rawBody: '{}',
    })
    assert.equal(nonLoopback.status, 403)

    const unauthorized = await handleQmdEmbedLocal({
      method: 'POST',
      remoteAddress: '127.0.0.1',
      authorized: false,
      rawBody: '{}',
    })
    assert.equal(unauthorized.status, 401)

    const wrongMethod = await handleQmdEmbedLocal({
      method: 'GET',
      remoteAddress: '127.0.0.1',
      authorized: true,
      rawBody: '{}',
    })
    assert.equal(wrongMethod.status, 405)
  })

  it('validates JSON payload, bounds, and allowed modelDir paths', async () => {
    const validDir = createFakeModelDir('valid-model')
    const emptyDir = join(tempRoot, 'missing-model')

    const badJson = await handleQmdEmbedLocal({
      method: 'POST',
      remoteAddress: '127.0.0.1',
      authorized: true,
      rawBody: '{not-json',
    })
    assert.equal(badJson.status, 400)

    const badKind = await handleQmdEmbedLocal({
      method: 'POST',
      remoteAddress: '127.0.0.1',
      authorized: true,
      rawBody: JSON.stringify({ kind: 'invalid', texts: ['hello'] }),
    })
    assert.equal(badKind.status, 400)

    const emptyTexts = await handleQmdEmbedLocal({
      method: 'POST',
      remoteAddress: '127.0.0.1',
      authorized: true,
      rawBody: JSON.stringify({ kind: 'query', texts: [] }),
    })
    assert.equal(emptyTexts.status, 400)

    const oversizedBody = await handleQmdEmbedLocal({
      method: 'POST',
      remoteAddress: '127.0.0.1',
      authorized: true,
      rawBody: 'x'.repeat(QMD_EMBED_LOCAL_MAX_BODY_BYTES + 1),
    })
    assert.equal(oversizedBody.status, 413)

    const disallowedDir = await handleQmdEmbedLocal(
      {
        method: 'POST',
        remoteAddress: '127.0.0.1',
        authorized: true,
        rawBody: JSON.stringify({
          modelDir: '/tmp/untrusted-model-dir',
          kind: 'query',
          texts: ['hello'],
        }),
      },
      { allowedModelDirs: [validDir] },
    )
    assert.equal(disallowedDir.status, 400)

    const missingWeights = await handleQmdEmbedLocal(
      {
        method: 'POST',
        remoteAddress: '127.0.0.1',
        authorized: true,
        rawBody: JSON.stringify({ kind: 'query', texts: ['hello'] }),
      },
      { allowedModelDirs: [emptyDir] },
    )
    assert.equal(missingWeights.status, 503)
  })

  it('reuses one warm ONNX pipeline across requests and auto-disposes after idle TTL', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const modelDir = createFakeModelDir('warm-reuse')
    const cache = new Map<string, WarmQmdPipelineEntry>()
    const batches: string[][] = []
    let factoryCalls = 0
    let disposeCalls = 0

    const deps = {
      allowedModelDirs: [modelDir],
      cache,
      idleDisposeMs: 35,
      pipelineFactory: async () => {
        factoryCalls++
        return makeFakePipeline(batches, () => {
          disposeCalls++
        })
      },
    }

    const r1 = await handleQmdEmbedLocal(
      {
        method: 'POST',
        remoteAddress: '::ffff:127.0.0.1',
        authorized: true,
        rawBody: JSON.stringify({ modelDir, kind: 'query', texts: ['first query'] }),
      },
      deps,
    )
    assert.equal(r1.status, 200)
    const body1 = r1.body as { modelId: string; dimensions: number; vectors: number[][] }
    assert.equal(body1.dimensions, QMD_EMBED_LOCAL_DIMENSIONS)
    assert.equal(body1.modelId, `local-onnx:multilingual-e5-small-q8:${modelDir}`)
    assert.equal(body1.vectors.length, 1)
    assert.equal(body1.vectors[0]!.length, QMD_EMBED_LOCAL_DIMENSIONS)
    // (3, 4) normalized -> (0.6, 0.8)
    assert.ok(Math.abs(body1.vectors[0]![0]! - 0.6) < 1e-5)
    assert.ok(Math.abs(body1.vectors[0]![1]! - 0.8) < 1e-5)

    // Second call immediately hits the same warm pipeline (factoryCalls stays 1).
    const r2 = await handleQmdEmbedLocal(
      {
        method: 'POST',
        remoteAddress: '127.0.0.1',
        authorized: true,
        rawBody: JSON.stringify({ kind: 'document', texts: ['doc a', 'doc b'] }),
      },
      deps,
    )
    assert.equal(r2.status, 200)
    assert.equal(factoryCalls, 1)
    assert.deepEqual(batches, [['query: first query'], ['passage: doc a', 'passage: doc b']])

    t.mock.timers.tick(deps.idleDisposeMs - 1)
    assert.equal(disposeCalls, 0)
    assert.equal(cache.size, 1)
    t.mock.timers.tick(1)
    await new Promise<void>((done) => setImmediate(done))
    assert.equal(disposeCalls, 1)
    assert.equal(cache.size, 0)

    // Next call cleanly loads a fresh pipeline.
    const r3 = await handleQmdEmbedLocal(
      {
        method: 'POST',
        remoteAddress: '127.0.0.1',
        authorized: true,
        rawBody: JSON.stringify({ kind: 'query', texts: ['after idle'] }),
      },
      deps,
    )
    assert.equal(r3.status, 200)
    assert.equal(factoryCalls, 2)

    await disposeWarmQmdEmbedders(cache)
    assert.equal(disposeCalls, 2)
  })

  it('evicts failed pipeline initialization so subsequent calls can recover', async () => {
    const modelDir = createFakeModelDir('recover-after-fail')
    const cache = new Map<string, WarmQmdPipelineEntry>()
    const batches: string[][] = []
    let attempts = 0

    const deps = {
      allowedModelDirs: [modelDir],
      cache,
      idleDisposeMs: 5_000,
      pipelineFactory: async () => {
        attempts++
        if (attempts === 1) throw new Error('simulated transient load error')
        return makeFakePipeline(batches)
      },
    }

    const failed = await handleQmdEmbedLocal(
      {
        method: 'POST',
        remoteAddress: '127.0.0.1',
        authorized: true,
        rawBody: JSON.stringify({ kind: 'query', texts: ['try 1'] }),
      },
      deps,
    )
    assert.equal(failed.status, 503)
    assert.equal(cache.size, 0)

    const recovered = await handleQmdEmbedLocal(
      {
        method: 'POST',
        remoteAddress: '127.0.0.1',
        authorized: true,
        rawBody: JSON.stringify({ kind: 'query', texts: ['try 2'] }),
      },
      deps,
    )
    assert.equal(recovered.status, 200)
    assert.equal(attempts, 2)
    await disposeWarmQmdEmbedders(cache)
  })

  it('joins a cold document retry without sharing queries, failures or unverified input', async () => {
    const modelDir = createFakeModelDir('resume-documents')
    const cache = new Map<string, WarmQmdPipelineEntry>()
    const batches: string[][] = []
    const pipe = makeFakePipeline(batches)
    let failOnce = true
    const pipeline: WarmFeatureExtractionPipeline = async (texts, options) => {
      if (texts[0] === 'passage: failed' && failOnce) {
        failOnce = false
        throw new Error('transient inference failure')
      }
      return pipe(texts, options)
    }
    const send = (texts: string[], kind = 'document', authorized = true) =>
      handleQmdEmbedLocal({
        method: 'POST', remoteAddress: '127.0.0.1', authorized,
        rawBody: JSON.stringify({ kind, texts, modelDir }),
      }, { cache, allowedModelDirs: [modelDir], pipelineFactory: async () => pipeline })
    try {
      const batch = ['new', 'note']
      const [first, retry] = await Promise.all([send(batch), send(batch)])
      assert.equal(first.status, 200)
      assert.deepEqual(first, retry)
      assert.equal(batches.length, 1)
      assert.notEqual((await send(batch, 'document', false)).status, 200)
      const original = (first.body as { vectors: number[][] }).vectors
      original[0]![0] = 99
      assert.deepEqual(await send(batch), retry)
      assert.equal(batches.length, 1)
      await send(batch, 'query')
      await send(batch, 'query')
      await send([...batch].reverse())
      await send(['new', 'edited'])
      await send(batch)
      assert.equal(batches.length, 6)
      assert.equal((await send(['failed'])).status, 503)
      assert.equal((await send(['failed'])).status, 200)
      await disposeWarmQmdEmbedders(cache)
      assert.equal((await send(['failed'])).status, 200)
      assert.equal(batches.length, 8)
    } finally {
      await disposeWarmQmdEmbedders(cache)
    }
  })

  it('embedLocalForRecall truncates >4096 chars, waits briefly on concurrency, and cools down for 60s on failure', async () => {
    const modelDir = createFakeModelDir('recall-p2')
    const cache = new Map<string, WarmQmdPipelineEntry>()
    const batches: string[][] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    let holdFirst = true
    const basePipe = makeFakePipeline(batches)
    const pipe: WarmFeatureExtractionPipeline = async (texts, opts) => {
      if (holdFirst) {
        holdFirst = false
        await firstGate
      }
      return basePipe(texts, opts)
    }
    let clock = 1_000_000
    resetRecallCooldownForTest()
    const commonDeps = {
      env: { OPENCLAUDE_QMD_MODEL_DIR: modelDir },
      cache,
      allowedModelDirs: [modelDir],
      now: () => clock,
      exempt: true,
      waitTimeoutMs: 500,
    }
    try {
      // 1. Oversized text (>4096) is truncated instead of dropping whole batch
      const longText = 'a'.repeat(5000)
      const p1 = embedLocalForRecall('document', [longText, 'short'], { ...commonDeps, pipelineFactory: async () => pipe })
      await new Promise(resolve => setTimeout(resolve, 20))
      // 2. Concurrent call waits briefly instead of dropping immediately
      const p2 = embedLocalForRecall('query', ['concurrent query'], { ...commonDeps, pipelineFactory: async () => pipe })
      releaseFirst()
      const [r1, r2] = await Promise.all([p1, p2])
      assert.ok(r1 && r1.vectors.length === 2)
      assert.ok(r2 && r2.vectors.length === 1)
      assert.equal(batches[0]![0]!.length, 'passage: '.length + 4096)

      // 3. Failure cooldown is 60s (not 10 minutes)
      await disposeWarmQmdEmbedders(cache)
      let failOnce = true
      const failingFactory = async () => {
        if (failOnce) {
          failOnce = false
          throw new Error('transient worker crash')
        }
        return basePipe
      }
      assert.equal(await embedLocalForRecall('query', ['x'], { ...commonDeps, pipelineFactory: failingFactory }), undefined)
      clock += 30_000
      assert.equal(await embedLocalForRecall('query', ['x'], { ...commonDeps, pipelineFactory: failingFactory }), undefined)
      clock += 31_000
      const recovered = await embedLocalForRecall('query', ['x'], { ...commonDeps, pipelineFactory: failingFactory })
      assert.ok(recovered && recovered.vectors.length === 1)
    } finally {
      await disposeWarmQmdEmbedders(cache)
      resetRecallCooldownForTest()
    }
  })
})
