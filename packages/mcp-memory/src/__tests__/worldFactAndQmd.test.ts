import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'oc-world-fact-qmd-'))
process.env.OPENCLAUDE_HOME = home

const { MarkdownHybridIndex, QMD_MODEL_DIR_ENV, resolveLocalQmdModelProbe } = await import(
  '../markdownHybridIndex.js'
)
const { handleCoreSearch } = await import('../memoryTools.js')
const {
  handleFactAssert,
  handleFactHistory,
  handleFactQuery,
  handleWorldGet,
  handleWorldList,
  handleWorldSet,
} = await import('../worldFactTools.js')

after(() => {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
})

describe('oc-memory world-* and fact-* CLI handlers', () => {
  test('world-set / world-get / world-list support optimistic CAS and prefix filtering', () => {
    const dbPath = join(home, 'world-cli-test.db')
    const projectId = 'proj-research-1'

    const c1 = handleWorldSet(
      {
        key: 'hypothesis:h1',
        value: '{"claim":"E5 q8 improves CJK recall","status":"open"}',
        projectId,
      },
      { dbPath },
    )
    assert.equal(c1.isError, undefined)
    const p1 = JSON.parse(c1.content[0]!.text)
    assert.equal(p1.ok, true)
    assert.equal(p1.entry.version, 1)
    assert.equal(p1.entry.value.claim, 'E5 q8 improves CJK recall')

    // Stale CAS version must fail loudly with version_conflict
    const conflict = handleWorldSet(
      { key: 'hypothesis:h1', value: 'stale-write', projectId, expectedVersion: 0 },
      { dbPath },
    )
    assert.equal(conflict.isError, true)
    assert.match(conflict.content[0]!.text, /version_conflict/)

    // Exact CAS version increments to v2
    const c2 = handleWorldSet(
      {
        key: 'hypothesis:h1',
        value: '{"claim":"E5 q8 verified","status":"confirmed"}',
        projectId,
        expectedVersion: 1,
      },
      { dbPath },
    )
    assert.equal(c2.isError, undefined)
    assert.equal(JSON.parse(c2.content[0]!.text).entry.version, 2)

    handleWorldSet(
      { key: 'falsified:h0', value: 'BM25-only sufficient for synonyms', projectId },
      { dbPath },
    )

    const got = handleWorldGet({ key: 'hypothesis:h1', projectId }, { dbPath })
    assert.equal(JSON.parse(got.content[0]!.text).found, true)
    assert.equal(JSON.parse(got.content[0]!.text).entry.version, 2)

    const listed = handleWorldList({ prefix: 'falsified:', projectId }, { dbPath })
    const listJson = JSON.parse(listed.content[0]!.text)
    assert.equal(listJson.count, 1)
    assert.equal(listJson.entries[0].key, 'falsified:h0')
  })

  test('future business time uses current knowledge unless an explicit recording cutoff is supplied', () => {
    const opts = { dbPath: join(home, 'future-projection.db'), env: {} }
    const later = Date.now() + 86_400_000
    for (const scope of [{ agentId: 'main' }, { projectId: 'example-project' }]) {
      const key = { ...scope, entity: 'reports', predicate: 'format' }
      const known = handleFactAssert({ ...key, value: 'list', validFrom: 10, recordedAt: 20 }, opts)
      const correction = handleFactAssert({ ...key, value: 'table', validFrom: 15, recordedAt: later }, opts)
      assert.ok(!known.isError && !correction.isError)
      const at = { ...key, validAt: later + 1 }
      const current = JSON.parse(handleFactQuery(at, opts).content[0]!.text)
      assert.ok(current.recordedAt < later)
      assert.equal(current.count, 1)
      assert.equal(current.facts[0].value, 'list')
      assert.equal(current.facts[0].supersededBy, null)
      assert.equal(current.facts[0].validTo, null)
      const revised = JSON.parse(handleFactQuery({ ...at, recordedAt: later }, opts).content[0]!.text)
      assert.equal(revised.count, 1)
      assert.equal(revised.facts[0].value, 'table')
    }
  })

  test('fact-assert atomically supersedes prior active fact and preserves history', () => {
    const dbPath = join(home, 'facts-cli-test.db')
    const projectId = 'proj-research-2'

    const f1 = handleFactAssert(
      {
        entity: 'benchmark:rag',
        predicate: 'top1_accuracy',
        value: '0.72',
        sourceRef: 'run:101',
        validFrom: 1_000,
        recordedAt: 1_000,
        projectId,
      },
      { dbPath },
    )
    assert.equal(f1.isError, undefined)
    const id1 = JSON.parse(f1.content[0]!.text).fact.factId

    const f2 = handleFactAssert(
      {
        entity: 'benchmark:rag',
        predicate: 'top1_accuracy',
        value: '0.89',
        sourceRef: 'run:202',
        validFrom: 2_000,
        recordedAt: 2_000,
        supersede: true,
        projectId,
      },
      { dbPath },
    )
    assert.equal(f2.isError, undefined)
    const id2 = JSON.parse(f2.content[0]!.text).fact.factId

    // Historical query at t=1500 sees old fact; current query at t=2500 sees new fact
    const asOfOld = JSON.parse(
      handleFactQuery(
        { entity: 'benchmark:rag', validAt: 1_500, recordedAt: 3_000, projectId },
        { dbPath },
      ).content[0]!.text,
    )
    assert.equal(asOfOld.count, 1)
    assert.equal(asOfOld.facts[0].factId, id1)
    assert.equal(asOfOld.facts[0].value, 0.72)

    const asOfNow = JSON.parse(
      handleFactQuery({ entity: 'benchmark:rag', validAt: 2_500, projectId }, { dbPath })
        .content[0]!.text,
    )
    assert.equal(asOfNow.count, 1)
    assert.equal(asOfNow.facts[0].factId, id2)
    assert.equal(asOfNow.facts[0].value, 0.89)

    const hist = JSON.parse(
      handleFactHistory(
        { entity: 'benchmark:rag', predicate: 'top1_accuracy', projectId },
        { dbPath },
      ).content[0]!.text,
    )
    assert.equal(hist.count, 2)
    assert.equal(hist.history[0].validTo, 2_000)
    assert.equal(hist.history[0].supersededBy, id2)
    assert.equal(hist.history[1].validTo, null)
  })
})

describe('qmd-lite local ONNX auto-discovery probe & ACE retrieval weighting', () => {
  test('auto-discovers ~/.openclaude/models/qmd-e5, rejects incomplete tokenizer dir, and reports semanticBackend', async () => {
    const probeHome = mkdtempSync(join(tmpdir(), 'oc-qmd-probe-'))
    try {
      const modelDir = join(probeHome, 'models', 'qmd-e5')
      mkdirSync(join(modelDir, 'onnx'), { recursive: true })
      writeFileSync(join(modelDir, 'config.json'), '{}')
      writeFileSync(join(modelDir, 'onnx', 'model_quantized.onnx'), 'stub')

      // Missing tokenizer -> fts-only with explicit fallbackReason (isolated from host /opt models)
      const incomplete = resolveLocalQmdModelProbe({ modelDir })
      assert.equal(incomplete.semanticBackend, 'fts-only')
      assert.equal(incomplete.modelDir, null)
      assert.equal(incomplete.fallbackReason, 'missing_tokenizer_file')

      // Add tokenizer.json -> auto-discovered at ~/.openclaude/models/qmd-e5
      writeFileSync(join(modelDir, 'tokenizer.json'), '{}')
      const ready = resolveLocalQmdModelProbe(undefined, { OPENCLAUDE_HOME: probeHome })
      assert.equal(ready.semanticBackend, 'local-onnx')
      assert.equal(ready.modelDir, modelDir)
      assert.equal(ready.fallbackReason, null)

      // OPENCLAUDE_QMD_MODEL_DIR takes priority over auto-discovery
      const overrideDir = join(probeHome, 'override-e5')
      mkdirSync(join(overrideDir, 'onnx'), { recursive: true })
      writeFileSync(join(overrideDir, 'config.json'), '{}')
      writeFileSync(join(overrideDir, 'tokenizer_config.json'), '{}')
      writeFileSync(join(overrideDir, 'onnx', 'model_quantized.onnx'), 'stub')
      const overridden = resolveLocalQmdModelProbe(undefined, {
        OPENCLAUDE_HOME: probeHome,
        [QMD_MODEL_DIR_ENV]: overrideDir,
      })
      assert.equal(overridden.semanticBackend, 'local-onnx')
      assert.equal(overridden.modelDir, overrideDir)

      // Smooth fallback to fts-only when ONNX model is missing
      const idx = new MarkdownHybridIndex({
        dbPath: join(probeHome, 'idx.db'),
        modelDir: join(probeHome, 'missing'),
      })
      try {
        const diag = idx.getDiagnostics()
        assert.equal(diag.semanticBackend, 'fts-only')
        assert.equal(diag.fallbackReason, 'model_dir_not_found')
        const { sync, search } = await idx.syncAndSearch(
          'core:probe',
          [{ path: '/a.md', label: 'A', content: '# Test\nQuantum memory architecture note.' }],
          'Quantum memory',
        )
        assert.equal(sync.semanticBackend, 'fts-only')
        assert.equal(search.semanticBackend, 'fts-only')
        assert.equal(search.fallbackReason, 'model_dir_not_found')
        assert.equal(search.hits.length, 1)
      } finally {
        idx.close()
      }
    } finally {
      rmSync(probeHome, { recursive: true, force: true })
    }
  })

  test('handleCoreSearch ranks high helpful_count active notes above harmful and superseded notes', async () => {
    const agentId = 'ace-rank-agent'
    const dir = join(home, 'agents', agentId, 'memory')
    mkdirSync(dir, { recursive: true })
    const sharedText = 'PostgreSQL connection pool tuning strategy for high throughput.'

    writeFileSync(
      join(dir, 'superseded-pool.md'),
      `---\nname: Superseded Pool\ndescription: Old guide legacy-pool-token\ntype: project\nstatus: superseded\nsuperseded_by: proven-pool\n---\n${sharedText}\n`,
    )
    writeFileSync(
      join(dir, 'harmful-pool.md'),
      `---\nname: Harmful Pool\ndescription: Caused OOM\ntype: project\nharmful_count: 5\nhelpful_count: 0\n---\n${sharedText}\n`,
    )
    writeFileSync(
      join(dir, 'proven-pool.md'),
      `---\nname: Proven Pool\ndescription: Battle-tested\ntype: project\nhelpful_count: 8\n---\n${sharedText}\n`,
    )

    const res = await handleCoreSearch({
      agentId,
      query: 'PostgreSQL connection pool tuning',
      hybridIndexOptions: { dbPath: join(home, 'ace-rank.db'), disableLocalModel: true },
    })
    const text = res.content[0]!.text
    const posProven = text.indexOf('proven-pool.md')
    const posHarmful = text.indexOf('harmful-pool.md')
    const posSuperseded = text.indexOf('superseded-pool.md')
    assert.ok(posProven > 0 && posHarmful > 0)
    assert.ok(posProven < posHarmful, 'high helpful_count must rank ahead of harmful')
    assert.ok(
      posSuperseded < 0 || posHarmful < posSuperseded,
      'superseded must rank below harmful or be pruned by relative cutoff',
    )
    assert.equal(res.telemetry?.semanticBackend, 'fts-only')

    // Superseded note remains auditable when queried directly
    const directRes = await handleCoreSearch({
      agentId,
      query: 'legacy-pool-token',
      hybridIndexOptions: { dbPath: join(home, 'ace-rank.db'), disableLocalModel: true },
    })
    assert.match(directRes.content[0]!.text, /superseded-pool\.md/)
  })
})
