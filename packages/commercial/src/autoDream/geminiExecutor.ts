/** Private master entrypoint. The calling Auto-Dream route owns consent, user
 * identity, job/category selection, request IDs and per-user budget admission.
 * No model selection, account credentials or billing controls are client inputs.
 */
import { makeGrokRunner } from '../grok/application.js'
import { createLimitRegistry } from '@openclaude/kernel'
import { antigravityCliModelId } from '@openclaude/protocol'
import { antigravityModelCoolingUntil } from '../account-pool/antigravityModelCooldown.js'
import { pickAntigravityAccount, reportAntigravityOutcome } from '../account-pool/antigravityPool.js'
import { getPool } from '../db/index.js'
import {
  type AntigravityDirectorInput,
  GrokRunError,
  type GrokVisionHandlerDeps,
} from '../grok/visionProxy.js'
import { canonicalUsageToGrokVisionUsage } from '../http/proxy/antigravityDirectorAdapter.js'
import type { CanonicalUsage } from '../http/proxy/canonicalIr/index.js'
import {
  type AntigravityDriverDeps,
  makeAntigravityDriver,
} from '../http/proxy/externalGateway/drivers/antigravityDriver.js'

const limits = createLimitRegistry()
limits.register({
  id: 'auto_dream.gemini.output_tokens', domain: 'auto_dream.gemini', tier: 'L2_budget',
  unit: 'tokens', owner: 'commercial-auto-dream', onHit: 'fail_loud', value: 8_192,
  rationale: 'Bound paid Gemini structured memory suggestions, including thought tokens',
})

export interface DreamGeminiInput {
  userId: bigint
  requestId: string
  model: string
  effort: 'medium' | 'high'
  prompt: string
  signal: AbortSignal
  beforeDispatch?: () => Promise<void>
}

export interface DreamGeminiDeps extends Pick<GrokVisionHandlerDeps,
  'pricing' | 'preCheckRedis' | 'catalog' | 'loadUserModelAuthz' | 'preCheckWithCostFn' |
  'startInflightJournalFn' | 'abortInflightJournalFn' | 'settleDurableCodexBillingFn' |
  'readJournalForTakeoverFn' | 'releasePreCheckFn' | 'broadcastToUser'
> {
  getPool?: typeof getPool
  clientSecret: () => string
  /** I/O seams for offline fixtures. Never populated from a request body. */
  driverIO?: Omit<AntigravityDriverDeps, 'clientSecret' | 'selectGeminiApiKey'>
}

const invalidOutput = () => new GrokRunError(502, 'AUTO_DREAM_INVALID_OUTPUT', 'Invalid Auto-Dream response')
const forbidden = () => new GrokRunError(403, 'AUTO_DREAM_FORBIDDEN', 'Invalid Auto-Dream binding')
const unavailable = () => new GrokRunError(503, 'AUTO_DREAM_UNAVAILABLE', 'Auto-Dream unavailable')

async function runBoundDriver(
  deps: DreamGeminiDeps, job: DreamGeminiInput, call: AntigravityDirectorInput, outputTokens: number,
) {
  const { userId, model, effort, requestId, signal } = job
  const upstreamModel = antigravityCliModelId(model, effort)
  if (!upstreamModel || call.upstreamModel !== upstreamModel || call.canonicalModel !== model ||
      call.requestId !== requestId || call.userId !== userId || call.image || call.system ||
      call.signal !== signal || call.prompt !== job.prompt) throw forbidden()
  signal.throwIfAborted()
  try {
    await job.beforeDispatch?.()
  } catch {
    throw forbidden()
  }
  signal.throwIfAborted()
  const io = deps.driverIO
  const pick = io?.pickAccount ?? pickAntigravityAccount
  const cool = io?.modelCoolingUntil ?? antigravityModelCoolingUntil
  const driver = makeAntigravityDriver({
    ...io,
    clientSecret: deps.clientSecret,
    // Never fall over to an external API key or re-dispatch after refusal.
    selectGeminiApiKey: async () => null,
    pickAccount: async options => {
      if (options?.handoff) return null
      if (options?.modelId !== model || options.userId !== userId || options.reserveToken !== requestId) {
        throw forbidden()
      }
      signal.throwIfAborted()
      const member = await pick({
        userId, modelId: model, reserveToken: requestId, strictCapacity: true, autoDreamEffort: effort,
        skip: async id => (await cool(id, model)) !== null,
      })
      // This is the only classified fallback: the pool refused the initial
      // reservation before any model invocation. Never infer this from a 429.
      if (!member && !signal.aborted) {
        throw new GrokRunError(503, 'AUTO_DREAM_CAPACITY', 'No background model capacity')
      }
      return member
    },
    // Upstream error bodies can contain excerpts: keep only the outcome class.
    reportOutcome: (id, outcome) => (io?.reportOutcome ?? reportAntigravityOutcome)(
      id, outcome.kind === 'client_error' ? { kind: 'client_error' } : outcome, null,
    ),
  })
  const response = await driver({
    requestId, userId, apiKeyId: null, canonicalModel: model, publicModel: model, upstreamModel,
    providerId: 'antigravity', engine: 'antigravity', inboundProtocol: 'gemini',
    canonicalRequest: {
      model, system: [], messages: [{ role: 'user', content: [{ type: 'text', text: job.prompt }] }],
      tools: [], stream: true, maxTokens: outputTokens, thinking: { enabled: true, effort },
      responseFormat: { type: 'json_object' },
    },
    rawBody: {}, stream: true, signal, logger: call.logger,
  })
  if (!response.ok) throw unavailable()
  let text = ''
  let usage: Partial<CanonicalUsage> | undefined
  let opened = false
  let completed = false
  try {
    if (response.mode !== 'canonical_stream' || response.accountId == null) throw invalidOutput()
    for await (const event of response.events) {
      signal.throwIfAborted()
      if (completed) throw invalidOutput()
      switch (event.type) {
        case 'message_start':
          if (opened || (event.model !== model && event.model !== upstreamModel)) throw invalidOutput()
          opened = true
          break
        case 'thinking_delta':
        case 'thinking_signature': break
        case 'text_delta': text += event.text; break
        case 'usage': usage = event.usage; break
        case 'message_end':
          if (event.stopReason !== 'stop') throw invalidOutput()
          completed = true
          usage = event.usage ?? usage
          break
        // Tool calls, errors and unknown events are not data.
        default: throw invalidOutput()
      }
    }
  } finally {
    await response.cleanup?.()
  }
  signal.throwIfAborted()
  if (!opened || !completed || !usage || !((usage.outputTokens ?? 0) > 0) ||
      !((usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) > 0)) throw invalidOutput()
  return { text: text.trim(), usage: canonicalUsageToGrokVisionUsage(usage) }
}

export async function runDreamGemini(deps: DreamGeminiDeps, input: DreamGeminiInput): Promise<string> {
  const job = { ...input }
  const { userId, requestId, model, effort, signal, prompt } = job
  signal.throwIfAborted()
  if (userId <= 0n || !prompt.trim() || !model || !requestId.trim()) throw forbidden()
  const outputTokens = limits.resolve('auto_dream.gemini.output_tokens')
  const run = makeGrokRunner({
    ...deps,
    getPool: deps.getPool ?? getPool,
    autoDream: { userId, model, effort, outputTokens },
    runAntigravityDirector: call => runBoundDriver(deps, job, call, outputTokens),
  })
  const answer = await run({
    userId, requestId, containerId: null, model, prompt, signal, billTo: 'user',
    rateKey: `auto-dream:${userId}`,
    validateResult: result => {
      signal.throwIfAborted()
      if (result.model !== model || result.requestId !== requestId) throw forbidden()
      // No extraction from prose, fenced blocks or concatenated objects. The
      // gateway additionally validates the job's trusted, local business schema.
      let parsed: unknown
      try { parsed = JSON.parse(result.text) } catch { throw invalidOutput() }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidOutput()
    },
  })
  signal.throwIfAborted()
  return answer.text
}
