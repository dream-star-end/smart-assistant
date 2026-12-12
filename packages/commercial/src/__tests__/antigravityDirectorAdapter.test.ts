import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ResponsesDeltaError } from '../grok/responsesStream.js'
import { GrokRunError } from '../grok/visionProxy.js'
import {
  canonicalUsageToGrokVisionUsage,
  createAntigravityDirectorAdapter,
} from '../http/proxy/antigravityDirectorAdapter.js'
import type { CanonicalStreamEvent } from '../http/proxy/canonicalIr/index.js'
import type {
  DriverExecutionContext,
  DriverResult,
} from '../http/proxy/externalGateway/drivers/types.js'

describe('antigravityDirectorAdapter', () => {
  it('splits thoughtsTokens out of outputTokens so billing settle never double-counts', () => {
    const usage = canonicalUsageToGrokVisionUsage({
      inputTokens: 1200,
      outputTokens: 500, // candidates(180) + thoughts(320)
      thoughtsTokens: 320,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
    })
    assert.deepEqual(usage, {
      input_tokens: 1200,
      output_tokens: 180,
      reasoning_output_tokens: 320,
      cache_read_input_tokens: 400,
      cache_creation_input_tokens: 0,
    })
  })

  it('streams text deltas, passes base64 image + thinking config, and invokes cleanup', async () => {
    const captured: DriverExecutionContext[] = []
    let cleanedUp = false
    const adapter = createAntigravityDirectorAdapter({
      clientSecret: () => 'secret',
      driver: async (ctx): Promise<DriverResult> => {
        captured.push(ctx)
        async function* events(): AsyncGenerator<CanonicalStreamEvent> {
          yield { type: 'message_start', id: 'gem_1', model: 'gemini-4-neon-medium' }
          yield { type: 'thinking_delta', text: 'internal plan...' }
          yield { type: 'text_delta', text: '{"title":' }
          yield { type: 'text_delta', text: '"短片"}' }
          yield {
            type: 'message_end',
            stopReason: 'stop',
            usage: {
              inputTokens: 800,
              outputTokens: 350,
              thoughtsTokens: 250,
              cacheReadTokens: 100,
              cacheWriteTokens: 0,
            },
          }
        }
        return {
          ok: true,
          mode: 'canonical_stream',
          events: events(),
          accountId: 2n,
          upstreamProtocol: 'gemini',
          cleanup: () => {
            cleanedUp = true
          },
        }
      },
    })

    const deltas: string[] = []
    const res = await adapter.runAntigravityDirector({
      userId: 3n,
      requestId: 'studio-plan-req-1',
      canonicalModel: 'antigravity-gemini-4-neon',
      upstreamModel: 'gemini-4-neon-high',
      prompt: '根据画面给出质检结论',
      image: { mediaType: 'image/png', data: 'iVBORw0KGgo=' },
      onDelta: async (d) => {
        deltas.push(d)
      },
    })

    assert.equal(cleanedUp, true)
    assert.equal(res.text, '{"title":"短片"}')
    assert.deepEqual(deltas, ['{"title":', '"短片"}'])
    assert.deepEqual(res.usage, {
      input_tokens: 800,
      output_tokens: 100,
      reasoning_output_tokens: 250,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 0,
    })
    const capturedCtx = captured[0]
    assert.ok(capturedCtx)
    assert.equal(capturedCtx.canonicalModel, 'antigravity-gemini-4-neon')
    assert.deepEqual(capturedCtx.canonicalRequest.thinking, { enabled: true, effort: 'medium' })
    assert.equal(capturedCtx.canonicalRequest.messages[0]?.content.length, 2)
    assert.deepEqual(capturedCtx.canonicalRequest.messages[0]?.content[0], {
      type: 'image',
      mediaType: 'image/png',
      data: 'iVBORw0KGgo=',
    })
  })

  it('wraps onDelta callback errors in ResponsesDeltaError and still calls cleanup', async () => {
    let cleanedUp = false
    const leaseErr = new Error('lease lost')
    const adapter = createAntigravityDirectorAdapter({
      clientSecret: () => 'secret',
      driver: async (): Promise<DriverResult> => {
        async function* events(): AsyncGenerator<CanonicalStreamEvent> {
          yield { type: 'text_delta', text: 'chunk1' }
        }
        return {
          ok: true,
          mode: 'canonical_stream',
          events: events(),
          accountId: 2n,
          upstreamProtocol: 'gemini',
          cleanup: () => {
            cleanedUp = true
          },
        }
      },
    })

    await assert.rejects(
      () =>
        adapter.runAntigravityDirector({
          userId: 3n,
          requestId: 'studio-delta-err',
          canonicalModel: 'antigravity-gemini-4-neon',
          upstreamModel: 'gemini-4-neon-high',
          prompt: 'plan',
          onDelta: async () => {
            throw leaseErr
          },
        }),
      (err: unknown) => err instanceof ResponsesDeltaError && err.original === leaseErr,
    )
    assert.equal(cleanedUp, true)
  })

  it('maps driver error results and checks account availability accurately', async () => {
    const adapter = createAntigravityDirectorAdapter({
      clientSecret: () => '',
      apiKeyPoolShouldQueryFn: () => false,
      pickAccount: async () => ({ accountId: 2n, email: 'a@example.com' }),
      driver: async (): Promise<DriverResult> => ({
        ok: false,
        status: 503,
        code: 'UPSTREAM_POOL_UNAVAILABLE',
        message: 'no active account',
      }),
    })

    assert.equal(await adapter.hasAntigravityDirectorAccount('antigravity-gemini-4-neon'), false)
    await assert.rejects(
      () =>
        adapter.runAntigravityDirector({
          userId: 3n,
          requestId: 'studio-no-acct',
          canonicalModel: 'antigravity-gemini-4-neon',
          upstreamModel: 'gemini-4-neon-high',
          prompt: 'plan',
        }),
      (err: unknown) =>
        err instanceof GrokRunError &&
        err.status === 503 &&
        err.code === 'GROK_VISION_MODEL_UNAVAILABLE',
    )

    const readyAdapter = createAntigravityDirectorAdapter({
      clientSecret: () => 'secret',
      apiKeyPoolShouldQueryFn: () => false,
      pickAccount: async () => ({ accountId: 2n, email: 'a@example.com' }),
      modelCoolingUntil: async () => null,
      driver: async (): Promise<DriverResult> => ({
        ok: false,
        status: 429,
        code: 'UPSTREAM_RATE_LIMITED',
        message: 'slow down',
      }),
    })
    assert.equal(
      await readyAdapter.hasAntigravityDirectorAccount('antigravity-gemini-4-neon'),
      true,
    )
    await assert.rejects(
      () =>
        readyAdapter.runAntigravityDirector({
          userId: 3n,
          requestId: 'studio-429',
          canonicalModel: 'antigravity-gemini-4-neon',
          upstreamModel: 'gemini-4-neon-high',
          prompt: 'plan',
        }),
      (err: unknown) =>
        err instanceof GrokRunError && err.status === 429 && err.code === 'RATE_LIMITED',
    )
  })
})
