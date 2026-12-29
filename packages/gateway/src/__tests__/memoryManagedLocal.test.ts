import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { PRE_AUTH_ROUTES, type PreAuthRoutesIo } from '../routes/preAuth.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  GEMINI_EMBEDDING_2_DIMENSIONS,
  GEMINI_EMBEDDING_2_MODEL,
  memoryDecisionForEnv,
  memoryGeminiProvider,
  type MemoryDecisionQuestion,
  type MemoryGeminiProvider,
} from '@openclaude/storage'
import {
  handleMemoryDecideLocal,
  handleMemoryEmbedLocal,
  MEMORY_DECIDE_LOCAL_PATH,
  MEMORY_EMBED_LOCAL_PATH,
} from '../memoryManagedLocal.js'

const sampleVec = (first: number): Float32Array => {
  const arr = new Float32Array(GEMINI_EMBEDDING_2_DIMENSIONS)
  arr[0] = first
  arr[1] = Math.sqrt(Math.max(0, 1 - first * first))
  return arr
}

function makeFakeProvider(): {
  provider: MemoryGeminiProvider
  textCalls: Array<{ texts: string[]; kind?: string }>
  multimodalCalls: Array<{ count: number; kind?: string }>
} {
  const textCalls: Array<{ texts: string[]; kind?: string }> = []
  const multimodalCalls: Array<{ count: number; kind?: string }> = []
  const provider: MemoryGeminiProvider = {
    providerId: 'gemini',
    modelId: GEMINI_EMBEDDING_2_MODEL,
    dimensions: GEMINI_EMBEDDING_2_DIMENSIONS,
    backendId: 'generativelanguage.googleapis.com',
    maxBatchSize: 100,
    async embed(texts, kind) {
      textCalls.push({ texts, kind })
      return texts.map((_, idx) => sampleVec(idx === 0 ? 0.8 : 0.6))
    },
    async embedMultimodal(inputs, kind) {
      multimodalCalls.push({ count: inputs.length, kind })
      return inputs.map(() => sampleVec(0.9))
    },
  }
  return { provider, textCalls, multimodalCalls }
}

describe('memoryManagedLocal loopback handlers (OCV5-1729)', () => {
  it('enforces POST, loopback remote address, gateway bearer token, and sensitive-text policy', async () => {
    const { provider } = makeFakeProvider()
    const deps = { getProvider: () => provider }

    assert.equal(
      (await handleMemoryEmbedLocal({ method: 'GET', remoteAddress: '127.0.0.1', authorized: true, readBody: async () => '{}' }, deps)).status,
      405,
    )
    assert.equal(
      (await handleMemoryEmbedLocal({ method: 'POST', remoteAddress: '10.0.0.5', authorized: true, readBody: async () => '{}' }, deps)).status,
      403,
    )
    assert.equal(
      (await handleMemoryEmbedLocal({ method: 'POST', remoteAddress: '127.0.0.1', authorized: false, readBody: async () => '{}' }, deps)).status,
      401,
    )
    assert.equal(
      (await handleMemoryEmbedLocal({
        method: 'POST',
        remoteAddress: '127.0.0.1',
        authorized: true,
        readBody: async () => JSON.stringify({ kind: 'query', texts: ['密码：secret-123'] }),
      }, deps)).status,
      400,
    )
    assert.equal(
      (await handleMemoryEmbedLocal({
        method: 'POST',
        remoteAddress: '127.0.0.1',
        authorized: true,
        readBody: async () => JSON.stringify({ kind: 'query', texts: ['hello'] }),
      }, { getProvider: () => null })).status,
      503,
    )
  })

  it('carries only upstream throttling numbers across the loopback text and media boundary', async (t) => {
    const { provider } = makeFakeProvider()
    let status = 429
    let retryAfterMs: unknown = 1250
    const fail = async (): Promise<never> => {
      throw Object.assign(new Error('must-not-escape'), { status, retryAfterMs, headers: { secret: 'private' } })
    }
    provider.embed = fail
    provider.embedMultimodal = fail
    const managed = memoryGeminiProvider({
      OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
      EMBEDDING_PROVIDER: 'gemini',
      EMBEDDING_MODEL: GEMINI_EMBEDDING_2_MODEL,
      EMBEDDING_DIMENSIONS: String(GEMINI_EMBEDDING_2_DIMENSIONS),
      OPENCLAUDE_GATEWAY_TOKEN: 'loopback-test-only',
    })
    assert.ok(managed)
    const route = PRE_AUTH_ROUTES.find(r => r.id === 'MEMORY_EMBED_LOCAL_PATH')!
    t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      const headers = new Headers()
      const req = { method: 'POST', socket: { remoteAddress: '127.0.0.1' } } as IncomingMessage
      const res = Object.assign(new EventEmitter(), {
        setHeader(name: string, value: number) { headers.set(name, String(value)) },
      }) as unknown as ServerResponse
      const io: Partial<PreAuthRoutesIo> = {
        deps: { config: { gateway: { accessToken: 'loopback-test-only' } } } as PreAuthRoutesIo['deps'],
        extractToken: () => new Headers(init.headers).get('authorization')!.slice(7),
        readBody: async () => String(init.body),
        memoryEmbedLocal: (input, read) => handleMemoryEmbedLocal({
          ...input, readBody: () => read(4096),
        }, { getProvider: () => provider }),
        sendJson: (_, code, body) => {
          assert.doesNotMatch(JSON.stringify(body), /must-not-escape|private|headers|invalid-delay/)
          if (code === 429) assert.deepEqual(body, {})
          resolve(Response.json(body, { status: code, headers }))
        },
        sendInternalError: (_, error) => reject(error),
      }
      const url = new URL(_url)
      assert.equal(route.match(req, url), true)
      assert.ok(route.handle(io as PreAuthRoutesIo, req, res, url, true))
    }))
    const expectLimited = (expected: object) => (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.doesNotMatch(err.message, /must-not-escape|private|headers|invalid-delay/)
      assert.deepEqual({ ...err }, expected)
      return true
    }
    await assert.rejects(managed.embed(['test']), expectLimited({ status: 429, retryAfterMs: 1250 }))
    retryAfterMs = 'invalid-delay'
    await assert.rejects(managed.embedMultimodal([{ parts: [{ text: 'doc' }] }]), expectLimited({ status: 429 }))
    status = 503
    await assert.rejects(managed.embed(['test']), /managed memory embed failed with HTTP 502/)
  })

  for (const kind of ['text', 'media', 'decision'] as const) {
    it(`aborts ${kind} on loopback disconnect without writing a late response`, async () => {
      const path = kind === 'decision' ? MEMORY_DECIDE_LOCAL_PATH : MEMORY_EMBED_LOCAL_PATH
      const controller = new AbortController()
      const signals: Array<AbortSignal | undefined> = []
      let writes = 0
      let close!: () => void
      const closed = new Promise<void>(resolve => { close = resolve })
      const disconnect = async (_data: unknown, _kind: unknown, signal?: AbortSignal): Promise<never> => {
        signals.push(signal)
        controller.abort()
        await closed
        throw Error('late upstream failure')
      }
      const { provider } = makeFakeProvider()
      provider.embed = provider.embedMultimodal = disconnect
      const reply = (res: ServerResponse) => { writes++; res.end() }
      const io: Partial<PreAuthRoutesIo> = {
        deps: { config: { gateway: { accessToken: 'fixture' } } } as PreAuthRoutesIo['deps'],
        extractToken: () => 'fixture',
        readBody: async req => {
          let raw = ''
          for await (const chunk of req) raw += chunk
          return raw
        },
        memoryEmbedLocal: (input, read) => handleMemoryEmbedLocal({
          ...input, readBody: () => read(4096),
        }, { getProvider: () => provider }),
        memoryDecideLocal: (input, read) => handleMemoryDecideLocal({
          ...input, readBody: () => read(4096),
        }, { getDecision: () => disconnect }),
        sendJson: reply, sendInternalError: reply,
      }
      const server = createServer((req, res) => {
        res.once('close', close)
        const url = new URL(req.url!, 'http://127.0.0.1')
        const route = PRE_AUTH_ROUTES.find(r => r.match(req, url))!
        route.handle(io as PreAuthRoutesIo, req, res, url, true)
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const { port } = server.address() as AddressInfo
        const body = kind === 'text' ? { texts: ['doc'] } : kind === 'media'
          ? { inputs: [{ parts: [{ text: 'doc' }] }] } : { input: 'doc', questions: {} }
        await assert.rejects(fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST', body: JSON.stringify(body), signal: controller.signal,
        }), { name: 'AbortError' })
        await closed
        await setImmediate()
        assert.equal(signals.length, 1)
        assert.ok(signals[0]?.aborted)
        assert.equal(writes, 0)
      } finally {
        server.close()
      }
    })
  }

  it('proxies text, multimodal embed, and Decision 2 end-to-end without plaintext EMBEDDING_API_KEY', async () => {
    const { provider, textCalls, multimodalCalls } = makeFakeProvider()
    const decideCalls: string[] = []
    const token = 'gw-loopback-fixture-token'
    const dir = await mkdtemp(join(tmpdir(), 'oc-managed-mem-'))
    const tokenFile = join(dir, 'gateway-token')
    await writeFile(tokenFile, `${token}\n`, 'utf8')

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      const raw = Buffer.concat(chunks).toString('utf8')
      const authorized = req.headers.authorization === `Bearer ${token}`
      const base = {
        method: req.method ?? 'GET',
        remoteAddress: req.socket.remoteAddress,
        authorized,
        readBody: async () => raw,
      }
      const result =
        req.url === MEMORY_EMBED_LOCAL_PATH
          ? await handleMemoryEmbedLocal(base, { getProvider: () => provider })
          : req.url === MEMORY_DECIDE_LOCAL_PATH
            ? await handleMemoryDecideLocal(base, {
                getDecision: () => async (input) => {
                  decideCalls.push(input)
                  return {
                    keep: { type: 'noul', noul: 0.92 },
                  }
                },
              })
            : { status: 404, body: { error: { code: 'NOT_FOUND' } } }
      res.statusCode = result.status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(result.body))
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      assert.ok(addr && typeof addr === 'object')
      const toolEnv: NodeJS.ProcessEnv = {
        OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
        EMBEDDING_PROVIDER: 'gemini',
        EMBEDDING_MODEL: GEMINI_EMBEDDING_2_MODEL,
        EMBEDDING_DIMENSIONS: String(GEMINI_EMBEDDING_2_DIMENSIONS),
        OPENCLAUDE_GATEWAY_PORT: String(addr.port),
        OPENCLAUDE_GATEWAY_TOKEN_FILE: tokenFile,
      }
      assert.equal(toolEnv.EMBEDDING_API_KEY, undefined)

      const managedProvider = memoryGeminiProvider(toolEnv)
      assert.ok(managedProvider)
      assert.equal(managedProvider.modelId, GEMINI_EMBEDDING_2_MODEL)
      assert.equal(managedProvider.dimensions, GEMINI_EMBEDDING_2_DIMENSIONS)
      assert.equal(managedProvider.backendId, 'generativelanguage.googleapis.com')

      const textVecs = await managedProvider.embed(['设计中性灰白蓝色板'], 'query')
      assert.equal(textVecs.length, 1)
      assert.equal(textVecs[0]!.length, GEMINI_EMBEDDING_2_DIMENSIONS)
      assert.equal(textCalls.length, 1)
      assert.equal(textCalls[0]!.kind, 'query')

      const mediaVecs = await managedProvider.embedMultimodal(
        [{ parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }] }],
        'document',
      )
      assert.equal(mediaVecs.length, 1)
      assert.equal(mediaVecs[0]!.length, GEMINI_EMBEDDING_2_DIMENSIONS)
      assert.equal(multimodalCalls.length, 1)

      const managedDecide = memoryDecisionForEnv(toolEnv)
      assert.ok(managedDecide)
      const questions: Record<string, MemoryDecisionQuestion> = {
        keep: { type: 'noul', instructions: '应当保留吗？' },
      }
      const answers = await managedDecide('长期使用中性灰白加蓝色板。', questions)
      assert.deepEqual(answers, { keep: { type: 'noul', noul: 0.92 } })
      assert.deepEqual(decideCalls, ['长期使用中性灰白加蓝色板。'])

      // Verify byte-budget batch splitting for large multimodal payloads (>28 MiB combined splits into 2 POSTs).
      const { MEMORY_EMBED_LOCAL_MAX_BODY_BYTES } = await import('../memoryManagedLocal.js')
      assert.ok(MEMORY_EMBED_LOCAL_MAX_BODY_BYTES >= 32 * 1024 * 1024)
      const bigBase64 = 'A'.repeat(16 * 1024 * 1024)
      const beforeMulti = multimodalCalls.length
      const splitVecs = await managedProvider.embedMultimodal(
        [
          { parts: [{ inlineData: { mimeType: 'application/pdf', data: bigBase64 } }] },
          { parts: [{ inlineData: { mimeType: 'application/pdf', data: bigBase64 } }] },
        ],
        'document',
      )
      assert.equal(splitVecs.length, 2)
      assert.equal(multimodalCalls.length - beforeMulti, 2, 'combined >28 MiB multimodal batch must split into 2 loopback POSTs')
    } finally {
      server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
