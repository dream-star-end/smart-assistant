import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GEMINI_EMBEDDING_2_DIMENSIONS } from '@openclaude/storage'
import type { Candidate, RecallProof } from '../engine/semanticIndex.js'
import { PersonalRecall } from '../personalRecall.js'

const query = '按我以往的习惯，航班值机怎么选？'
const live = () => true
const allowed: RecallProof = { sessionId: 'session', verify: async () => true }
const rows = (size: number): Candidate[] => Array.from({ length: size }, (_, i) => ({
  title: `note-${i}`, file: `entry-${i}.md`, hook: 'synthetic', rank: 0,
}))

function latch() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { ready, release }
}

function fixture(scores: Record<number, number>, delay?: (kind: string) => Promise<void>) {
  const sent: number[] = []
  const signals = new Set<AbortSignal>()
  let queries = 0
  const recall = new PersonalRecall(() => ({
    maxBatchSize: 24,
    async embed(texts, kind, signal) {
      assert.ok(signal && !signal.aborted)
      signals.add(signal)
      assert.ok(texts.length <= 24)
      if (kind === 'query') queries++
      const result = texts.map(text => {
        const vector = new Float32Array(GEMINI_EMBEDDING_2_DIMENSIONS)
        const id = Number(/^note-(\d+)\nsynthetic$/.exec(text)?.[1])
        if (kind === 'document') sent.push(id)
        const score = kind === 'query' ? 1 : (scores[id] ?? 0)
        vector.set([score, Math.sqrt(1 - score * score)])
        return vector
      })
      if (delay) await delay(kind!)
      return result
    },
  }))
  return { recall, sent, signals, queries: () => queries }
}

test('invalid sources do not consume coverage and a later page can win on the first question', async () => {
  const f = fixture({ 54: 1 })
  const notes = rows(55)
  const invalid = new Set(notes.slice(0, 24))
  const proof = { ...allowed, verify: async (row: Candidate) => !invalid.has(row) }
  assert.deepEqual(await f.recall.rank('a', query, notes, live, proof), { file: 'entry-54.md' })
  assert.deepEqual(f.sent, Array.from({ length: 31 }, (_, i) => i + 24))
  assert.equal(f.queries(), 1)
  assert.ok(f.signals.size >= 1)
})

test('cold start >72 ranks already-covered pages instead of discarding paid work; second turn covers tail', async () => {
  const tied = fixture({ 0: 1, 27: 0.99 })
  assert.deepEqual(await tied.recall.rank('a', query, rows(28), live, allowed), {})
  const f = fixture({ 0: 0.8, 72: 1 })
  assert.deepEqual(await f.recall.rank('a', query, rows(73), live, allowed), { file: 'entry-0.md' })
  assert.equal(f.sent.length, 72)
  assert.deepEqual(await f.recall.rank('a', query, rows(73), live, allowed), { file: 'entry-72.md' })
  assert.equal(f.sent.length, 73)
})

test('P1-1: >200 candidates slices top 200 by rank and Decision timeout falls back to shortlist instead of {}', async () => {
  const many = rows(215).map((r, i) => ({ ...r, rank: i === 210 ? 10 : 0 }))
  const f = fixture({ 210: 0.95 })
  assert.deepEqual(await f.recall.rank('over200', query, many, live, allowed), { file: 'entry-210.md' })

  // Decision timeout on a strong verified shortlist returns the top candidate rather than {}
  const slowDecision = new PersonalRecall(
    () => ({
      maxBatchSize: 24,
      async embed(texts, kind) {
        return texts.map(t => {
          const v = new Float32Array(GEMINI_EMBEDDING_2_DIMENSIONS)
          const score = kind === 'query' ? 1 : t.startsWith('note-0') ? 0.85 : 0.83
          v.set([score, Math.sqrt(1 - score * score)])
          return v
        })
      },
    }),
    async (_input, _q, sig) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(null), 500)
      sig?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('timeout')) }, { once: true })
    }),
    80,
  )
  assert.deepEqual(await slowDecision.rank('timeout-scope', query, rows(2), live, allowed), { file: 'entry-0.md' })
})

test('concurrent readers reuse work but never inherit the previous reader’s grant', async () => {
  const f = fixture({ 0: 1 })
  const read = (proof = allowed) => f.recall.rank('scope', query, rows(3), live, proof)
  const denied = { ...allowed, verify: async () => false }
  const result = await Promise.all([read(), read(), read(denied), read()])
  assert.deepEqual(result.map(r => r?.file), ['entry-0.md', 'entry-0.md', undefined, 'entry-0.md'])
  assert.equal(f.queries(), 1)
  assert.deepEqual(f.sent, [0, 1, 2])
})

test('a blocked turn does not stall another session or mix authorization generations', async () => {
  const started = latch()
  const gate = latch()
  const f = fixture({ 0: 1 })
  let current = true
  const slow = f.recall.rank('v1', query, rows(1), () => current, {
    ...allowed,
    async verify() {
      started.release()
      await gate.ready
      return true
    },
  })
  await started.ready
  try {
    const other = { ...allowed, sessionId: 'another' }
    assert.deepEqual(await f.recall.rank('v1', query, rows(1), live, other), { file: 'entry-0.md' })
    assert.deepEqual(await f.recall.rank('v2', query, rows(1), live, allowed), { file: 'entry-0.md' })
    assert.equal(f.queries(), 2)
    assert.deepEqual(f.sent, [0, 0])
  } finally {
    current = false
    gate.release()
  }
  assert.equal(await slow, null)
  assert.equal(f.queries(), 2)
})

test('cancelled followers exit before the leader; aborted RPCs cannot send more pages or populate cache', async () => {
  const started = latch()
  const gate = latch()
  const f = fixture({ 29: 1 }, async kind => {
    if (kind === 'document') {
      started.release()
      await gate.ready
    }
  })
  const leader = new AbortController()
  const follower = new AbortController()
  const read = (signal?: AbortSignal) => f.recall.rank('a', query, rows(30), live, { ...allowed, signal })
  const slow = read(leader.signal)
  await started.ready
  try {
    const queued = read(follower.signal)
    follower.abort()
    assert.equal(await queued, null)
    leader.abort()
    assert.equal(await slow, null)
    assert.equal(f.sent.length, 24)
  } finally { gate.release() }
  assert.deepEqual(await read(), { file: 'entry-29.md' })
  assert.equal(f.queries(), 2)
  assert.equal(f.sent.length, 54)
})

test('the last named source may corroborate but never overturn a new ranking or an exact tie', async () => {
  const select = (a: number, b: number, prior?: number) =>
    fixture({ 0: a, 1: b }).recall.rank('scope', query, rows(2), live, {
      ...allowed, namedLastTurn: row => row.file === `entry-${prior}.md`,
    })
  assert.deepEqual(await select(0.85, 0.84, 0), { file: 'entry-0.md' })
  assert.deepEqual(await select(0.85, 0.84, 1), {})
  assert.deepEqual(await select(0.85, 0.84), {})
  assert.deepEqual(await select(0.85, 0.85, 0), {})
  assert.deepEqual(await select(0.55, 0.54, 0), {})
  assert.deepEqual(await select(0.6, 0.9, 0), { file: 'entry-1.md' })
})
