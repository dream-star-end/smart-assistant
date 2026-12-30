import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { GEMINI_MEDIA_EVIDENCE_MODEL } from '@openclaude/protocol/engineModels'
import { requestMediaEvidence } from '../memoryMediaEvidence.js'

const assigned = {
  OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
  EMBEDDING_PROVIDER: 'gemini',
  EMBEDDING_API_KEY: 'mock-assigned',
}
const chunk = { data: Buffer.from('fixture-content'), mimeType: 'application/pdf' }
const signal = new AbortController().signal
const answer = JSON.stringify({ observations: [{ offset: 1, fact: '同比增长 13%' }] })

describe('native media evidence provider', () => {
  const old = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = old
  })

  it('only sends an inline chunk and a fixed extraction schema to the assigned platform host', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init })
      return Response.json({
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ thought: true, text: 'omit' }, { text: answer }] },
          },
        ],
      })
    }
    assert.equal(await requestMediaEvidence(chunk, 'data', signal, assigned), answer)
    assert.equal(calls.length, 1)
    const { url, init } = calls[0]!
    assert.equal(
      url,
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MEDIA_EVIDENCE_MODEL}:generateContent`,
    )
    assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'mock-assigned')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.signal, signal)
    const body = JSON.parse(String(init?.body))
    assert.equal(body.tools, undefined)
    assert.equal(body.generationConfig.responseMimeType, 'application/json')
    assert.equal(body.contents.length, 1)
    assert.deepEqual(body.contents[0].parts[0], {
      inlineData: { mimeType: chunk.mimeType, data: chunk.data.toString('base64') },
    })
    assert.match(body.contents[0].parts[1].text, /图表.*页序/)
  })

  it('does not infer authority from a developer key, unsupported binding, URL override or loopback', async () => {
    let n = 0
    globalThis.fetch = async () => {
      n++
      return new Response()
    }
    for (const env of [
      { OC_SELFHOST_ENGINE_LOCAL_TURNS: '0' },
      { OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC: '0' },
      { EMBEDDING_BASE_URL: 'https://example.invalid' },
      { EMBEDDING_PROVIDER: 'other' },
      {
        EMBEDDING_API_KEY: '',
        GEMINI_API_KEY: 'mock',
        OPENCLAUDE_GATEWAY_PORT: '1',
        OPENCLAUDE_GATEWAY_TOKEN: 'mock',
      },
    ])
      assert.equal(
        await requestMediaEvidence(chunk, 'visual', signal, { ...assigned, ...env }),
        undefined,
      )
    await requestMediaEvidence(chunk, 'visual', AbortSignal.abort(), assigned)
    await requestMediaEvidence(chunk, 'not a prompt' as 'visual', signal, assigned)
    await requestMediaEvidence({ ...chunk, mimeType: 'text/html' }, 'visual', signal, assigned)
    assert.equal(n, 0)
  })

  it('drops truncated or failed responses and does not retry', async () => {
    let count = 0
    const failed = new Response('private detail', { status: 429 })
    for (const response of [
      failed,
      Response.json({
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: answer }] } }],
      }),
      new Response('malformed'),
    ]) {
      globalThis.fetch = async () => {
        count++
        return response
      }
      assert.equal(await requestMediaEvidence(chunk, 'data', signal, assigned), undefined)
    }
    assert.equal(count, 3)
    assert.equal(failed.bodyUsed, true)
  })
})
