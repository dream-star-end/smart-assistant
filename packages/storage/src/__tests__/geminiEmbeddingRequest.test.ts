import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import {
  GEMINI_EMBEDDING_2_DIMENSIONS,
  GEMINI_EMBEDDING_2_MODEL,
  GEMINI_EMBEDDING_BASE_URL,
  GeminiEmbeddingProvider,
  OpenAIEmbeddingProvider,
  createEmbeddingProvider,
  isMultimodalEmbeddingProvider,
} from '../embedding.js'

describe('GeminiEmbeddingProvider request & multimodal', () => {
  const original = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = original
  })

  it('posts single query to :embedContent with x-goog-api-key header, query prefix, and no taskType', async () => {
    const seen: Array<{
      url: string
      apiKeyHeader: string
      body: Record<string, unknown>
      dispatcher?: unknown
    }> = []

    globalThis.fetch = (async (
      url: RequestInfo | URL,
      init?: RequestInit & { dispatcher?: unknown },
    ) => {
      const headers = new Headers(init?.headers)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      seen.push({
        url: String(url),
        apiKeyHeader: headers.get('x-goog-api-key') ?? '',
        body,
        dispatcher: init?.dispatcher,
      })
      return new Response(
        JSON.stringify({ embedding: { values: Array(GEMINI_EMBEDDING_2_DIMENSIONS).fill(0.05) } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const fakeDispatcher = { tag: 'direct-egress' }
    const key = 'AIzaSyFakeTestKey000111222'
    const provider = new GeminiEmbeddingProvider({
      apiKey: key,
      dispatcher: fakeDispatcher,
    })

    assert.equal(provider.providerId, 'gemini')
    assert.equal(provider.modelId, GEMINI_EMBEDDING_2_MODEL)
    assert.equal(provider.dimensions, GEMINI_EMBEDDING_2_DIMENSIONS)
    assert.equal(provider.backendId, 'generativelanguage.googleapis.com')
    assert.equal(isMultimodalEmbeddingProvider(provider), true)

    const vecs = await provider.embed(['hello world'], 'query')
    assert.equal(vecs.length, 1)
    assert.equal(vecs[0]?.length, GEMINI_EMBEDDING_2_DIMENSIONS)
    assert.equal(seen.length, 1)
    assert.equal(
      seen[0]?.url,
      `${GEMINI_EMBEDDING_BASE_URL}/models/gemini-embedding-2:embedContent`,
    )
    assert.equal(seen[0]?.url.includes(key), false, 'API key must never appear in URL')
    assert.equal(seen[0]?.apiKeyHeader, key)
    assert.equal(seen[0]?.dispatcher, fakeDispatcher)
    assert.deepEqual(seen[0]?.body, {
      model: 'models/gemini-embedding-2',
      content: { parts: [{ text: 'task: search result | query: hello world' }] },
      output_dimensionality: 1536,
    })
    assert.equal('taskType' in (seen[0]?.body ?? {}), false)
  })

  it('batches >1 items to :batchEmbedContents and remainder of 1 to :embedContent with document prefix', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(url)
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push({ url: urlStr, body })
      if (urlStr.endsWith(':batchEmbedContents')) {
        const reqs = body.requests as unknown[]
        return new Response(
          JSON.stringify({
            embeddings: reqs.map((_, i) => ({ values: [i + 1, 0, 0, 0] })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ embedding: { values: [9, 0, 0, 0] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const provider = new GeminiEmbeddingProvider({
      apiKey: 'AIzaSyFakeBatchKey',
      model: 'models/gemini-embedding-2',
      dimensions: 4,
      batchSize: 2,
    })

    const vecs = await provider.embed(['doc a', 'doc b', 'doc c'], 'document')
    assert.equal(vecs.length, 3)
    assert.deepEqual(Array.from(vecs[0]!), [1, 0, 0, 0])
    assert.deepEqual(Array.from(vecs[1]!), [2, 0, 0, 0])
    assert.deepEqual(Array.from(vecs[2]!), [9, 0, 0, 0])
    assert.equal(calls.length, 2)
    assert.equal(
      calls[0]?.url,
      `${GEMINI_EMBEDDING_BASE_URL}/models/gemini-embedding-2:batchEmbedContents`,
    )
    assert.deepEqual(calls[0]?.body, {
      requests: [
        {
          model: 'models/gemini-embedding-2',
          content: { parts: [{ text: 'title: none | text: doc a' }] },
          output_dimensionality: 4,
        },
        {
          model: 'models/gemini-embedding-2',
          content: { parts: [{ text: 'title: none | text: doc b' }] },
          output_dimensionality: 4,
        },
      ],
    })
    assert.equal(
      calls[1]?.url,
      `${GEMINI_EMBEDDING_BASE_URL}/models/gemini-embedding-2:embedContent`,
    )
    assert.deepEqual(calls[1]?.body, {
      model: 'models/gemini-embedding-2',
      content: { parts: [{ text: 'title: none | text: doc c' }] },
      output_dimensionality: 4,
    })
  })

  it('omits task prefix on multimodal inlineData inputs and serializes inline_data', async () => {
    const bodies: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(body)
      return new Response(
        JSON.stringify({
          embeddings: [{ values: [1, 0] }, { values: [0, 1] }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const provider = new GeminiEmbeddingProvider({
      apiKey: 'AIzaSyFakeMultimodal',
      dimensions: 2,
    })

    const vecs = await provider.embedMultimodal(
      [
        {
          title: 'Architecture Doc',
          parts: [{ text: 'plain text body' }],
        },
        {
          title: 'Ignored On Multimodal',
          parts: [
            { text: 'diagram caption' },
            { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
          ],
        },
      ],
      'document',
    )

    assert.equal(vecs.length, 2)
    assert.deepEqual(bodies[0], {
      requests: [
        {
          model: 'models/gemini-embedding-2',
          content: { parts: [{ text: 'title: Architecture Doc | text: plain text body' }] },
          output_dimensionality: 2,
        },
        {
          model: 'models/gemini-embedding-2',
          content: {
            parts: [
              { text: 'diagram caption' },
              { inline_data: { mime_type: 'image/png', data: 'iVBORw0KGgo=' } },
            ],
          },
          output_dimensionality: 2,
        },
      ],
    })
  })

  it('does not add gemini-embedding-2 prefix for non-v2 Gemini models', async () => {
    let seenBody: Record<string, unknown> | undefined
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(JSON.stringify({ embedding: { values: [1, 2] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const provider = new GeminiEmbeddingProvider({
      apiKey: 'AIzaSyFakeLegacy',
      model: 'text-embedding-004',
      dimensions: 2,
    })
    await provider.embed(['raw text'], 'query')
    assert.deepEqual(seenBody, {
      model: 'models/text-embedding-004',
      content: { parts: [{ text: 'raw text' }] },
      output_dimensionality: 2,
    })
  })

  it('redacts AIza, sk-, and key= secrets in API error bodies', async () => {
    globalThis.fetch = (async () =>
      new Response(
        'error echoing AIzaSySecret12345 and sk-SecretOpenAI99 and https://x?key=SuperSecretValue&a=1',
        { status: 403 },
      )) as typeof fetch

    const provider = new GeminiEmbeddingProvider({
      apiKey: 'AIzaSySecret12345',
      dimensions: 4,
    })

    await assert.rejects(
      () => provider.embed(['hi']),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        assert.match(msg, /Embedding API error 403:/)
        assert.equal(msg.includes('AIzaSySecret12345'), false)
        assert.equal(msg.includes('sk-SecretOpenAI99'), false)
        assert.equal(msg.includes('SuperSecretValue'), false)
        assert.equal(msg.includes('AIza***'), true)
        assert.equal(msg.includes('sk-***'), true)
        assert.equal(msg.includes('key=***'), true)
        return true
      },
    )
  })

  it('rejects response count or dimension mismatch', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ embeddings: [{ values: [1, 2] }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch

    const provider = new GeminiEmbeddingProvider({
      apiKey: 'AIzaSyFake',
      dimensions: 2,
    })
    await assert.rejects(() => provider.embed(['a', 'b']), /count mismatch/i)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ embedding: { values: [1, 2, 3] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    await assert.rejects(() => provider.embed(['a']), /dimension mismatch/i)
  })

  it('createEmbeddingProvider dispatches gemini vs openai and type guard distinguishes them', () => {
    const gemini = createEmbeddingProvider({ provider: 'gemini', apiKey: 'AIzaSyFake' })
    assert.ok(gemini instanceof GeminiEmbeddingProvider)
    assert.equal(isMultimodalEmbeddingProvider(gemini), true)

    const openai = createEmbeddingProvider({ provider: 'openai', apiKey: 'sk-fake' })
    assert.ok(openai instanceof OpenAIEmbeddingProvider)
    assert.equal(isMultimodalEmbeddingProvider(openai), false)

    assert.throws(
      () => createEmbeddingProvider({ provider: 'unknown', apiKey: 'k' }),
      /Unknown embedding provider: unknown/,
    )
  })
})
