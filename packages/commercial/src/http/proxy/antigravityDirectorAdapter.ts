/**
 * Adapter that bridges Media Studio's director / visual-QA runner (`GrokRunner` in `visionProxy.ts`)
 * onto the existing master-side Antigravity driver (`makeAntigravityDriver`), enabling flagship
 * Gemini 4 Neon (`antigravity-gemini-4-neon`) execution with:
 *   - official Gemini API-key pool or Antigravity OAuth account pool + per-account egress proxy
 *   - real SSE text streaming (`onDelta`) and base64 image understanding (`inlineData`)
 *   - disjoint `GrokVisionUsage` conversion (never double-counting `thoughtsTokens` on settle)
 */

import { antigravityCliModelId } from '@openclaude/protocol'
import { PILOT_HELIUM_MODEL } from '../../platformDefaults.js'
import { antigravityModelCoolingUntil } from '../../account-pool/antigravityModelCooldown.js'
import { pickAntigravityAccount } from '../../account-pool/antigravityPool.js'
import { apiKeyPoolShouldQuery } from '../../account-pool/apiKeyPool.js'
import { ResponsesDeltaError } from '../../grok/responsesStream.js'
import {
  type AntigravityDirectorInput,
  type AntigravityDirectorResult,
  GrokRunError,
  type GrokVisionUsage,
} from '../../grok/visionProxy.js'
import type { CanonicalContentPart, CanonicalRequest, CanonicalUsage } from './canonicalIr/index.js'
import {
  type AntigravityDriverDeps,
  makeAntigravityDriver,
} from './externalGateway/drivers/antigravityDriver.js'

/**
 * Gemini 4 Neon is a thinking model whose thoughts count against `maxOutputTokens`.
 * Reserve enough room for both internal reasoning and multi-shot JSON storyboards / QA verdicts.
 */
const ANTIGRAVITY_DIRECTOR_MAX_OUTPUT_TOKENS = 8_192

export interface AntigravityDirectorAdapterDeps {
  clientSecret: () => string
  /** Only selected by the selfhost Pilot route. Studio keeps its own defaults. */
  desktopPilot?: { userId: bigint; maxTokens: number }
  driver?: ReturnType<typeof makeAntigravityDriver>
  driverDeps?: Omit<AntigravityDriverDeps, 'clientSecret'>
  pickAccount?: typeof pickAntigravityAccount
  modelCoolingUntil?: typeof antigravityModelCoolingUntil
  apiKeyPoolShouldQueryFn?: typeof apiKeyPoolShouldQuery
}

export interface AntigravityDirectorAdapter {
  hasAntigravityDirectorAccount: (canonicalModel: string) => Promise<boolean>
  runAntigravityDirector: (input: AntigravityDirectorInput) => Promise<AntigravityDirectorResult>
}

/**
 * Converts `CanonicalUsage` (where `outputTokens = candidates + thoughts`) into the disjoint
 * `GrokVisionUsage` counters expected by `settleDurableCodexBilling` (which adds
 * `reasoning_output_tokens` back onto `output_tokens`).
 */
export function canonicalUsageToGrokVisionUsage(usage: Partial<CanonicalUsage>): GrokVisionUsage {
  const inputTokens = Math.max(0, Math.trunc(usage.inputTokens ?? 0))
  const totalOutput = Math.max(0, Math.trunc(usage.outputTokens ?? 0))
  const thoughts = Math.min(Math.max(0, Math.trunc(usage.thoughtsTokens ?? 0)), totalOutput)
  const cacheRead = Math.max(0, Math.trunc(usage.cacheReadTokens ?? 0))
  const cacheWrite = Math.max(0, Math.trunc(usage.cacheWriteTokens ?? 0))
  return {
    input_tokens: inputTokens,
    output_tokens: totalOutput - thoughts,
    reasoning_output_tokens: thoughts,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  }
}

function buildAntigravityContent(input: AntigravityDirectorInput): CanonicalContentPart[] {
  const content: CanonicalContentPart[] = []
  if (input.media?.video) {
    content.push({
      type: 'media',
      mediaType: input.media.video.mediaType,
      data: input.media.video.data,
    })
  }
  if (input.media?.audio) {
    content.push({
      type: 'media',
      mediaType: input.media.audio.mediaType,
      data: input.media.audio.data,
    })
  }
  if (input.image) {
    content.push({
      type: 'image',
      mediaType: input.image.mediaType,
      data: input.image.data,
    })
  }
  content.push({ type: 'text', text: input.prompt })
  return content
}

export function createAntigravityDirectorAdapter(
  deps: AntigravityDirectorAdapterDeps,
): AntigravityDirectorAdapter {
  const pilot = deps.desktopPilot
  const driver =
    deps.driver ??
    makeAntigravityDriver({
      clientSecret: deps.clientSecret,
      ...(deps.driverDeps ?? {}),
      // Helium is a local Antigravity CLI model, not a Google AI Studio model ID.
      ...(pilot ? { selectGeminiApiKey: async () => null } : {}),
    })
  const pickAccount = deps.pickAccount ?? pickAntigravityAccount
  const modelCoolingUntil = deps.modelCoolingUntil ?? antigravityModelCoolingUntil
  const shouldQueryGeminiKeys = deps.apiKeyPoolShouldQueryFn ?? apiKeyPoolShouldQuery

  async function hasAntigravityDirectorAccount(canonicalModel: string): Promise<boolean> {
    if (pilot && canonicalModel !== PILOT_HELIUM_MODEL) return false
    if (!pilot && shouldQueryGeminiKeys('gemini')) return true
    if (!deps.clientSecret().trim()) return false
    const picked = await pickAccount({
      modelId: canonicalModel,
      ...(pilot ? { userId: pilot.userId } : {}),
      skip: async (aid) =>
        (await modelCoolingUntil(aid, canonicalModel).catch(() => null)) !== null,
    }).catch(() => null)
    return picked !== null
  }

  async function runAntigravityDirector(
    input: AntigravityDirectorInput,
  ): Promise<AntigravityDirectorResult> {
    input.signal?.throwIfAborted()
    if (pilot && (input.userId !== pilot.userId || input.canonicalModel !== PILOT_HELIUM_MODEL ||
        input.upstreamModel !== antigravityCliModelId(PILOT_HELIUM_MODEL, 'low') || input.media)) {
      throw new GrokRunError(403, 'PILOT_FORBIDDEN', 'Pilot target mismatch')
    }
    const content = buildAntigravityContent(input)

    const canonicalRequest: CanonicalRequest = {
      model: input.canonicalModel,
      system: input.system?.trim() ? [input.system.trim()] : [],
      messages: [{ role: 'user', content }],
      tools: [],
      stream: true,
      // Gemini thinking tokens count against maxTokens; Pilot passes pilotBounds.output (>= 3072).
      maxTokens: pilot ? Math.max(1, Math.trunc(pilot.maxTokens)) : ANTIGRAVITY_DIRECTOR_MAX_OUTPUT_TOKENS,
      thinking: { enabled: true, effort: pilot ? 'low' : 'medium' },
      ...(pilot ? { responseFormat: { type: 'json_object' as const } } : {}),
    }

    const res = await driver({
      requestId: input.requestId,
      userId: input.userId,
      apiKeyId: null,
      canonicalModel: input.canonicalModel,
      publicModel: input.canonicalModel,
      upstreamModel: input.upstreamModel,
      providerId: 'antigravity',
      engine: 'antigravity',
      inboundProtocol: 'gemini',
      canonicalRequest,
      rawBody: {},
      stream: true,
      signal: input.signal,
      logger: input.logger,
    })

    if (!res.ok) {
      if (res.code === 'ANTIGRAVITY_NOT_CONFIGURED' || res.code === 'UPSTREAM_POOL_UNAVAILABLE') {
        throw new GrokRunError(503, 'GROK_VISION_MODEL_UNAVAILABLE', res.message)
      }
      if (res.status === 429) {
        throw new GrokRunError(429, 'RATE_LIMITED', res.message)
      }
      throw new GrokRunError(502, 'GROK_UPSTREAM_ERROR', res.message)
    }

    let text = ''
    let lastUsage: Partial<CanonicalUsage> | null = null

    if (res.mode === 'canonical_response') {
      try {
        for (const part of res.response.content) {
          if (part.type === 'text' && part.text) {
            text += part.text
            if (input.onDelta) {
              try {
                await input.onDelta(part.text)
              } catch (err) {
                throw new ResponsesDeltaError(err)
              }
            }
          }
        }
        lastUsage = res.response.usage
      } finally {
        await res.cleanup?.()
      }
    } else {
      try {
        for await (const ev of res.events) {
          input.signal?.throwIfAborted()
          if (ev.type === 'error') {
            throw new GrokRunError(502, 'GROK_UPSTREAM_ERROR', ev.message)
          }
          if (ev.type === 'thinking_delta' && ev.text && input.onThinking) {
            try {
              await input.onThinking(ev.text)
            } catch (err) {
              throw new ResponsesDeltaError(err)
            }
          }
          if (ev.type === 'text_delta' && ev.text) {
            text += ev.text
            if (input.onDelta) {
              try {
                await input.onDelta(ev.text)
              } catch (err) {
                throw new ResponsesDeltaError(err)
              }
            }
          } else if (ev.type === 'usage') {
            lastUsage = { ...(lastUsage ?? {}), ...ev.usage }
          } else if (ev.type === 'message_end' && ev.usage) {
            lastUsage = { ...(lastUsage ?? {}), ...ev.usage }
          }
        }
      } finally {
        await res.cleanup?.()
      }
    }

    input.signal?.throwIfAborted()
    const answer = text.trim()
    if (!answer) {
      throw new GrokRunError(502, 'GROK_BAD_RESPONSE', 'antigravity director returned no text')
    }
    if (!lastUsage) {
      throw new GrokRunError(502, 'GROK_BAD_RESPONSE', 'antigravity director returned no usage')
    }
    return {
      text: answer,
      usage: canonicalUsageToGrokVisionUsage(lastUsage),
    }
  }

  return {
    hasAntigravityDirectorAccount,
    runAntigravityDirector,
  }
}
