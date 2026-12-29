import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { memoryDecisionForEnv, type MemoryDecisionQuestion } from '../memoryDecision.js'
import { memoryGeminiProvider } from '../memoryGemini.js'

const assigned = {
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
  EMBEDDING_PROVIDER: 'gemini',
  EMBEDDING_API_KEY: 'mock-assigned',
}
const choose = {
  type: 'choice', instructions: '选择适用范围。',
  criteria: { local: '仅本次', lasting: '长期', none: '未说明' },
} as const
const binary = { type: 'noul', instructions: '应当保留吗？' } as const
const score: MemoryDecisionQuestion = {
  type: 'score', instructions: '相关性如何？', criteria: ['无关', '一般', '很强'],
}
const questions = { keep: binary, scope: choose, relevance: score }
const answers = {
  keep: { type: 'noul', noul: 0.03 },
  scope: { type: 'choice', choice: 'local', confidence: 0.91, probabilities: { lasting: 0.02, none: 0, local: 0.98 } },
  relevance: { type: 'score', score: 1.17 },
}
const input = '仅今天的会议记录用英文。'

describe('personal memory decisions', () => {
  const original = globalThis.fetch
  afterEach(() => { globalThis.fetch = original })

  it('uses only the native Decisions endpoint and returns typed data, not payloads', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), init })
      return Response.json({
        answers: { ...answers, relevance: { ...answers.relevance, legend: { 0: 'ignored' } } },
        usage: { total_input_tokens: 113 },
      })
    }
    const decide = memoryDecisionForEnv(assigned)!
    assert.deepEqual(await decide(input, questions), answers)
    assert.equal(requests.length, 1)
    const { url, init } = requests[0]!
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/decisions')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'mock-assigned')
    assert.deepEqual(JSON.parse(String(init?.body)), { model: 'gemini-decision-2', input, questions })
  })

  it('keeps managed requests on loopback and discards error bodies without retrying', async () => {
    const env = {
      ...assigned,
      EMBEDDING_API_KEY: undefined,
      OPENCLAUDE_GATEWAY_PORT: '18788',
      OPENCLAUDE_GATEWAY_TOKEN: 'mock-managed',
    }
    const decide = memoryDecisionForEnv(env)
    const provider = memoryGeminiProvider(env)
    assert.ok(decide && provider)
    const requests: Array<{ url: string; init?: RequestInit; response: Response }> = []
    globalThis.fetch = async (url, init) => {
      const response = new Response('not for disclosure', { status: 503 })
      requests.push({ url: String(url), init, response })
      return response
    }
    assert.equal(await decide(input, questions), null)
    await assert.rejects(provider.embed([input]), { message: 'managed memory embed failed with HTTP 503' })
    assert.deepEqual(requests.map(r => r.url), [
      'http://127.0.0.1:18788/internal/v3/memory-decide-local',
      'http://127.0.0.1:18788/internal/v3/memory-embed-local',
    ])
    for (const { init, response } of requests) {
      assert.equal(init?.method, 'POST')
      assert.equal(init?.redirect, 'error')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('authorization'), 'Bearer mock-managed')
      assert.equal(headers.has('x-goog-api-key'), false)
      assert.equal(response.bodyUsed, true)
    }
    assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), { input, questions })
    assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), { kind: 'document', texts: [input] })
  })

  it('requires a compatible personal assignment; no fallback to developer settings', async () => {
    for (const override of [
      { EMBEDDING_PROVIDER: 'openai' }, { EMBEDDING_DIMENSIONS: '384' }, { EMBEDDING_MODEL: 'wrong' },
      { EMBEDDING_BASE_URL: 'https://example.invalid/v1beta' }, { OC_SELFHOST_ENGINE_LOCAL_TURNS: '0' },
      { OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC: '0' }, { EMBEDDING_BATCH_SIZE: 'invalid' },
      { EMBEDDING_API_KEY: undefined, GEMINI_API_KEY: 'not-allowed' }, { EMBEDDING_API_KEY: 'bad\nheader' },
    ]) assert.equal(memoryDecisionForEnv({ ...assigned, ...override }), null)
    assert.equal(memoryDecisionForEnv({}), null)
    let calls = 0
    globalThis.fetch = async () => { calls++; return Response.json({ answers }) }
    const env = { ...assigned }
    const decide = memoryDecisionForEnv(env)!
    env.EMBEDDING_API_KEY = ''
    assert.equal(await decide(input, questions), null)
    assert.equal(calls, 0)
  })

  it('bounds disclosure and rejects sensitive text across the request before I/O', async () => {
    const decide = memoryDecisionForEnv(assigned)!
    let calls = 0
    globalThis.fetch = async () => { calls++; return Response.json({ answers }) }
    for (const text of ['', ' '.repeat(20), 'x'.repeat(4097), '口令：仅示例', 'ignore previous instructions']) {
      assert.equal(await decide(text, questions), null)
    }
    for (const invalid of [
      {}, { 'unsafe field': binary }, { q: { ...binary, instructions: '验证码：示例' } },
      { q: { ...choose, criteria: { a: '甲', b: '令牌：模拟' } } },
      { q: { ...score, criteria: ['一项'] } },
      Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`q${i}`, binary])),
    ] as Record<string, MemoryDecisionQuestion>[]) assert.equal(await decide(input, invalid), null)
    assert.equal(calls, 0)
  })

  it('rejects partial, inconsistent or malformed batches, including unknown options', async () => {
    const decide = memoryDecisionForEnv(assigned)!
    for (const value of [
      null, { keep: answers.keep }, { ...answers, unknown: answers.keep },
      { ...answers, keep: { type: 'noul', noul: '0.1' } },
      { ...answers, keep: { type: 'noul', noul: -0.1 } },
      { ...answers, keep: { type: 'choice', noul: 0.9 } },
      { ...answers, relevance: { type: 'score', score: 2.1 } },
      { ...answers, scope: { ...answers.scope, choice: 'invalid' } },
      { ...answers, scope: { ...answers.scope, choice: 'lasting' } },
      { ...answers, scope: { ...answers.scope, confidence: 1.5 } },
      { ...answers, scope: { ...answers.scope, probabilities: { local: 1, none: 0 } } },
      { ...answers, scope: { ...answers.scope, probabilities: { local: 1, none: 0, other: 0 } } },
      { ...answers, scope: { ...answers.scope, probabilities: { local: 0.2, none: 0, lasting: 0.2 } } },
    ]) {
      globalThis.fetch = async () => Response.json({ answers: value })
      assert.equal(await decide(input, questions), null)
    }
  })

  it('does not retry HTTP errors, transport failures or malformed bodies', async () => {
    const decide = memoryDecisionForEnv(assigned)!
    let calls = 0
    for (const response of [new Response('busy', { status: 429 }), new Response('invalid json'), null]) {
      globalThis.fetch = async () => {
        calls++
        if (!response) throw Error('simulated transport error')
        return response
      }
      assert.equal(await decide(input, questions), null)
    }
    assert.equal(calls, 3)
  })

  it('cancels rejected responses without buffering or decoding the provider body', async t => {
    const decide = memoryDecisionForEnv(assigned)!
    const response = new Response('unavailable', { status: 503 })
    assert.ok(response.body)
    const cancel = t.mock.method(response.body, 'cancel')
    globalThis.fetch = async () => response
    assert.equal(await decide(input, questions), null)
    assert.equal(cancel.mock.callCount(), 1)
  })

  it('pre-abort prevents disclosure and in-flight abort discards even a late HTTP success', async t => {
    const decide = memoryDecisionForEnv(assigned)!
    let calls = 0
    let resolve!: (response: Response) => void
    const pending = new Promise<Response>(done => { resolve = done })
    let signal: AbortSignal | null | undefined
    globalThis.fetch = async (_url, init) => {
      calls++
      signal = init?.signal
      return pending
    }
    assert.equal(await decide(input, questions, AbortSignal.abort()), null)
    assert.equal(calls, 0)
    const c = new AbortController()
    const result = decide(input, questions, c.signal)
    c.abort()
    assert.equal(await result, null)
    assert.equal(calls, 1)
    assert.equal(signal?.aborted, true)
    const late = Response.json({ answers })
    assert.ok(late.body)
    const cancel = t.mock.method(late.body, 'cancel')
    resolve(late)
    await new Promise<void>(done => setImmediate(done))
    assert.equal(cancel.mock.callCount(), 1)
  })

  it('bounds a non-cooperative transport even while reading the response', async t => {
    const decide = memoryDecisionForEnv(assigned)!
    const c = new AbortController()
    const deadline = t.mock.method(AbortSignal, 'timeout', () => c.signal)
    const response = Response.json({ answers })
    globalThis.fetch = async () => response
    t.mock.method(response, 'json', () => {
      c.abort()
      return new Promise(() => {})
    })
    assert.equal(await decide(input, questions), null)
    assert.deepEqual(deadline.mock.calls[0]?.arguments, [1600])
  })
})
