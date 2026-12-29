import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GEMINI_EMBEDDING_2_DIMENSIONS } from '@openclaude/storage'
import { PersonalRecall } from '../personalRecall.js'
import { recallTrace } from '../session/recallTrace.js'
import type { RecallProof } from '../engine/semanticIndex.js'

const rows = [
  { file: 'train.md', title: '出行购票', hook: '列车靠窗', rank: 1 },
  { file: 'poster.md', title: '海报排版', hook: '横排文字', rank: 0 },
]
const query = '按我以前的习惯，坐高铁买哪种座位？'
const active = () => true
const grant: RecallProof = { sessionId: 'a', verify: async () => true }
const train = { file: 'train.md' }
function latch() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

type Kind = 'query' | 'document'
function setup(before: (kind: Kind, call: number, signal: AbortSignal) => Promise<void>) {
  const calls = { document: 0, query: 0 }
  const primary = new PersonalRecall(() => ({
    maxBatchSize: 24,
    async embed(texts, kind, signal) {
      assert.ok(kind && signal)
      await before(kind, ++calls[kind], signal)
      return texts.map(text => {
        const v = new Float32Array(GEMINI_EMBEDDING_2_DIMENSIONS)
        v[text.startsWith('海报') ? 1 : 0] = 1
        return v
      })
    },
  }))
  const read = (proof = grant, scope = 'main:1', source = rows, q = query) =>
    primary.rank(scope, q, source, active, proof)
  return { read, calls }
}

for (const failed of ['document', 'query'] as const) {
  test(`a failed ${failed} does not replay the successful half of a cold lookup`, async () => {
    const f = setup(async (kind, n) => {
      if (kind === failed && n === 1) throw Error('offline')
    })
    const events: string[] = []
    const proof = { ...grant, observe: (event: string) => events.push(event) }
    assert.equal(await f.read(proof), null)
    assert.deepEqual(f.calls, { query: 1, document: 1 })
    assert.deepEqual(await f.read(proof), train)
    assert.equal(f.calls[failed], 2)
    assert.equal(f.calls[failed === 'document' ? 'query' : 'document'], 1)
    assert.equal(events.filter(e => e === `${failed}_failed`).length, 1)
  })
}

test('cold overlap shares only identical document projections, not query, order, grant or generation', async () => {
  const start = latch()
  const hold = latch()
  const f = setup(async (kind, call) => {
    if (kind === 'document' && call === 1) {
      start.open()
      await hold.wait
    }
  })
  const first = f.read()
  await start.wait
  const reordered = rows.map(r => ({ ...r, rank: 1 - r.rank }))
  const events: string[] = []
  const second = f.read({ ...grant, sessionId: 'b', observe: event => events.push(event) }, 'main:1', reordered)
  const revoked = f.read({ ...grant, sessionId: 'c', verify: async () => false })
  try {
    assert.deepEqual(await f.read(grant, 'main:2'), train)
    assert.equal(f.calls.query, 3)
    assert.equal(f.calls.document, 2)
  } finally { hold.open() }
  assert.deepEqual(await Promise.all([first, second, revoked]), [train, train, {}])
  assert.ok(events.includes('document_join'))
  assert.ok(!events.includes('document_request'))
})

test('cancelled leader does not abort or duplicate shared RPC for a live follower; aborts only when all cancel', async () => {
  const start = latch()
  const hold = latch()
  const joined = latch()
  let docSignal: AbortSignal | undefined
  const f = setup(async (kind, call, signal) => {
    if (kind === 'query' && call === 2) joined.open()
    if (kind === 'document' && call === 1) {
      docSignal = signal
      start.open()
      await hold.wait
    }
  })
  const c = new AbortController()
  const lead = f.read({ ...grant, signal: c.signal })
  await start.wait
  const follow = f.read({ ...grant, sessionId: 'other' })
  await joined.wait
  c.abort()
  assert.equal(await lead, null)
  assert.equal(docSignal?.aborted, false, 'shared RPC must remain alive while follower is waiting')
  hold.open()
  assert.deepEqual(await follow, train)
  assert.deepEqual(f.calls, { query: 2, document: 1 })

  // When ALL waiters cancel, the shared RPC AbortSignal is aborted.
  const start2 = latch()
  const hold2 = latch()
  const joined2 = latch()
  let docSignal2: AbortSignal | undefined
  const f2 = setup(async (kind, call, signal) => {
    if (kind === 'query' && call === 2) joined2.open()
    if (kind === 'document' && call === 1) {
      docSignal2 = signal
      start2.open()
      await hold2.wait
    }
  })
  const c1 = new AbortController()
  const c2 = new AbortController()
  const r1 = f2.read({ ...grant, signal: c1.signal })
  await start2.wait
  const r2 = f2.read({ ...grant, sessionId: 'other', signal: c2.signal })
  await joined2.wait
  c1.abort()
  assert.equal(await r1, null)
  assert.equal(docSignal2?.aborted, false)
  c2.abort()
  assert.equal(await r2, null)
  assert.equal(docSignal2?.aborted, true)
  hold2.open()
})

test('respect real server backpressure only for the failed batch; changed evidence or generation stays usable', async () => {
  const f = setup(async (kind, call) => {
    if (kind === 'document' && call === 1) throw Object.assign(Error('throttle'), { status: 429, retryAfterMs: 12_000 })
  })
  const events: string[] = []
  const proof = { ...grant, observe: (event: string) => events.push(event) }
  assert.equal(await f.read(proof), null)
  assert.equal(await f.read(proof, 'main:1', rows, '另一条问题'), null)
  assert.deepEqual(f.calls, { query: 1, document: 1 })
  assert.ok(events.includes('rate_limited') && events.includes('rate_deferred'))
  assert.deepEqual(await f.read(proof, 'main:2'), train)
  assert.deepEqual(await f.read(proof, 'main:1', rows.slice(0, 1)), train)
})

test('short Retry-After yields, then rechecks sources before sending anything else', async () => {
  const f = setup(async (kind, call) => {
    if (kind === 'query' && call === 1) throw Object.assign(Error('throttle'), { status: 429, retryAfterMs: 60 })
  })
  let allowed = true
  const proof = { ...grant, verify: async () => allowed, observe(event: string) {
    if (event === 'rate_wait') allowed = false
  } }
  assert.equal(await f.read(proof), null)
  assert.ok(!(await f.read(proof))?.file)
  assert.equal(f.calls.query, 1)
  assert.deepEqual(await f.read({ ...grant, sessionId: 'other' }), train)
})

test('a completed document batch survives a blocked unrelated query and a cancelled reader', async () => {
  const ready = latch()
  const hold = latch()
  const f = setup(async (kind, n) => {
    if (kind === 'query' && n === 1) {
      ready.open()
      await hold.wait
    }
  })
  const controller = new AbortController()
  const first = f.read({ ...grant, signal: controller.signal })
  await ready.wait
  await new Promise<void>(resolve => setImmediate(resolve))
  try {
    assert.deepEqual(await f.read({ ...grant, sessionId: 'other' }), train)
    assert.deepEqual(f.calls, { query: 2, document: 1 })
  } finally {
    controller.abort()
    hold.open()
  }
  assert.equal(await first, null)
  assert.deepEqual(await f.read(), train)
  assert.deepEqual(f.calls, { query: 3, document: 1 })
})

test('failed shared work never triggers hidden retries; an unrelated request is not put on hold', async () => {
  const started = latch()
  const joined = latch()
  const hold = latch()
  const f = setup(async (kind, n) => {
    if (kind === 'document' && n === 1) {
      started.open()
      await hold.wait
      throw Object.assign(Error('upstream'), { status: 503 })
    }
    if (kind === 'query' && n === 2) joined.open()
  })
  const first = f.read()
  await started.wait
  const second = f.read({ ...grant, sessionId: 'other' })
  await joined.wait
  hold.open()
  assert.deepEqual(await Promise.all([first, second]), [null, null])
  assert.deepEqual(f.calls, { query: 2, document: 1 })
  assert.deepEqual(await f.read(grant, 'main:1', rows, '新任务'), train)
})

for (const failed of ['query', 'document'] as const) {
  test(`fast ${failed} failure does not discard the slower success on prompt disposal`, async () => {
    const c = new AbortController()
    const f = setup(async (kind, n) => {
      if (n !== 1) return
      if (kind === failed) throw Error('offline')
      await new Promise<void>(resolve => setImmediate(resolve))
    })
    assert.equal(await f.read({ ...grant, signal: c.signal }), null)
    c.abort()
    assert.deepEqual(await f.read(), train)
    assert.equal(f.calls[failed === 'query' ? 'document' : 'query'], 1)
  })
}

test('trace reports counts only; a rate limit, provision and completion are separate facts', async () => {
  const trace = recallTrace()
  const observe = trace.bind(false)
  assert.equal(trace.snapshot(0, true), undefined)
  const f = setup(async (kind) => {
    if (kind === 'document') throw Object.assign(Error('private'), { status: 429 })
  })
  await f.read({ ...grant, observe })
  assert.deepEqual(trace.snapshot(1, false), {
    mode: 'explicit', document_request: 1, query_request: 1, document_failed: 1,
    rate_limited: 1, hintProvided: true, turnCompleted: false,
  })
  const next = recallTrace()
  const count = next.bind(true)
  count('document_join')
  count('document_join')
  assert.deepEqual(next.snapshot(0, true), {
    mode: 'implicit', document_join: 2, hintProvided: false, turnCompleted: true,
  })
})

test('an interrupted lookup is not recorded as a failed provider request', async () => {
  const c = new AbortController()
  const trace = recallTrace()
  const f = setup(async () => { c.abort() })
  assert.equal(await f.read({ ...grant, observe: trace.bind(true), signal: c.signal }), null)
  const snapshot = trace.snapshot(0, false)
  assert.equal(snapshot?.cancelled, 1)
  assert.equal(snapshot?.document_failed, undefined)
  assert.equal(f.calls.query, 0)
})
