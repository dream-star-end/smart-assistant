// Studio reservations and the catalog use the same prices as the injected bridge. Only the
// bridge settles a job; Studio books its actual debit, including on replay after a lease loss.
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { deterministicFlowJobId } from '../../../flow/hub.js'
import {
  FLOW_LIMITS,
  FLOW_MODEL_CATALOG,
  FlowError,
  type FlowJobStatus,
  type FlowKind,
  type FlowModelPricingRule,
  flowDurationCredits,
  isDirectFlowCliMode,
  parseFlowSubmission,
  resolveFlowPricingConfig,
} from '../../../flow/protocol.js'
import { ledgerDebited } from '../charges.js'
import { STUDIO_FLOW_CHANNELS, flowVideoControls } from '../flowCapabilities.js'
import type { AdapterFactory } from '../registry.js'
import { MediaProviderError, type ModelPricing } from '../types.js'
import type { BuiltinAdapterDeps } from './deps.js'

function pricing(rule: FlowModelPricingRule, deps: BuiltinAdapterDeps): ModelPricing {
  const summary = deps.flowHub?.pricingSummary()
  const defaults = resolveFlowPricingConfig()
  const multiplier = summary?.credit_multiplier ?? defaults.multiplier
  if (rule.kind === 'image')
    return { mode: 'fixed', credits: summary?.image_price_credits ?? defaults.imagePriceCredits }
  if (rule.flowCreditsPerSec !== undefined)
    return {
      mode: 'per_second',
      creditsPerSec: rule.flowCreditsPerSec * multiplier,
      ...(rule.additionalFlowRate && {
        additionalRate: {
          afterSec: rule.additionalFlowRate.afterSec,
          creditsPerSec: rule.additionalFlowRate.creditsPerSec * multiplier,
        },
      }),
      minSec: rule.minDurationSec,
      maxSec: rule.maxDurationSec,
    }
  return {
    mode: 'quote',
    maxCredits: rule.estimatedClipFlowCredits! * multiplier,
    ...(rule.minDurationSec !== undefined ? { minSec: rule.minDurationSec } : {}),
    ...(rule.maxDurationSec !== undefined ? { maxSec: rule.maxDurationSec } : {}),
    note: `${rule.minDurationSec}–${rule.maxDurationSec} 秒，按实际报价结算`,
  }
}

// A storyboard shot can be fractional or shorter/longer than the model's supported raw clip.
// Round up and clamp once for both quote and submit (composition trims/places the resulting clip).
function clipSeconds(model: string, requested?: number): number {
  const rule = FLOW_MODEL_CATALOG.find((r) => r.id === model)!
  const whole = Math.ceil(requested ?? rule.defaultDurationSec!)
  // The director can ask for e.g. a five-second shot. Veo accepts 4/6/8 s only,
  // so request the next supported length and let composition trim it.
  return Math.max(
    rule.minDurationSec!,
    Math.min(rule.maxDurationSec!, model === 'veo-lite' ? Math.ceil(whole / 2) * 2 : whole),
  )
}

function pending(status: FlowJobStatus) {
  return status === 'queued' || status === 'dispatched' || status === 'running'
}

function flowFactory(kind: FlowKind): AdapterFactory<BuiltinAdapterDeps> {
  return {
    adapter: STUDIO_FLOW_CHANNELS[kind].id,
    kind,
    label: 'Google Flow',
    includeByDefault: (deps) => !!deps.flowHub,
    models: (deps) =>
      FLOW_MODEL_CATALOG.filter((r) => r.kind === kind).map((r, i) => ({
        id: r.id,
        label: r.label,
        isDefault: i === 0,
        pricing: pricing(r, deps),
        maxSources: r.maxSources ?? FLOW_LIMITS.standard_max_source_images,
        ...flowVideoControls(r.id),
        ops:
          kind === 'image'
            ? ['image.generate', 'image.edit']
            : ['video.from_image', 'video.from_text'],
      })),
    create({ deps }) {
      const hub = deps.flowHub
      return {
        status(user) {
          if (!hub) return { state: 'disabled', reason: 'FEATURE_OFF' }
          if (user && !hub.isAllowed(user.id))
            return { state: 'disabled', reason: 'NOT_ALLOWED_FOR_USER' }
          return hub.bridgeOnline() ? null : { state: 'offline', reason: 'BRIDGE_OFFLINE' }
        },
        estimateMaxCost(req, model) {
          const p = model.pricing!
          return BigInt(
            p.mode === 'fixed'
              ? p.credits
              : p.mode === 'quote'
                ? p.maxCredits
                : flowDurationCredits(clipSeconds(model.id, req.durationSec), p.creditsPerSec, p.additionalRate),
          )
        },
        affinity: () => null,
        async chargedFor(_userId, execRequestId) {
          if (!deps.pool)
            throw new MediaProviderError('LEDGER_UNAVAILABLE', true, 'Flow ledger unavailable')
          return ledgerDebited(deps.pool, 'flow_media_job', [deterministicFlowJobId(execRequestId)])
        },
        async run(ctx, req, model) {
          if (!hub)
            throw new MediaProviderError('PROVIDER_UNAVAILABLE', false, 'Flow is not enabled')
          const uid = String(ctx.userId)
          if (!hub.isAllowed(uid))
            throw new MediaProviderError(
              'FLOW_NOT_ENABLED',
              false,
              'Flow is not enabled for this account',
            )
          const jobId = deterministicFlowJobId(ctx.execRequestId)
          ctx.signal.throwIfAborted()
          let view = await hub.view(uid, jobId, 0)
          const replay = view !== null
          if (!view) {
            try {
              const inputs = req.inputs ?? []
              if (inputs.length > FLOW_LIMITS.max_source_images)
                throw new MediaProviderError(
                  'FLOW_INVALID_REQUEST',
                  false,
                  'too many source images',
                )
              if (req.op === 'video.from_image' && !inputs.length)
                throw new MediaProviderError(
                  'FLOW_INVALID_REQUEST',
                  false,
                  'video.from_image needs a source image',
                )
              const spec = parseFlowSubmission({
                kind,
                model: model.id,
                prompt: req.prompt,
                aspect: req.flow?.aspect ?? req.aspect,
                mode: req.flow?.mode ?? (req.op === 'image.edit' ? 'i2i' : undefined),
                ...(req.flow?.embedSvg !== undefined ? { embed_svg: req.flow.embedSvg } : {}),
                duration_sec: kind === 'video' ? clipSeconds(model.id, req.durationSec) : undefined,
                sources: await Promise.all(
                  inputs.map(async (input) => ({
                    role:
                      input.role === 'first_frame'
                        ? 'initial_frame'
                        : input.role === 'last_frame'
                          ? 'end_frame'
                          : input.role === 'source'
                            ? 'base'
                            : 'ref',
                    base64: (await ctx.readInput(input.blobSha)).toString('base64'),
                  })),
                ),
              })
              ctx.signal.throwIfAborted()
              // Apply slot-aware admission backpressure for pooled Flow runs: when this user
              // already occupies all active pool slots, defer extra batch nodes cleanly back
              // to studio_tasks (zero attempt penalty, zero queue/watchdog timeout burn).
              if (!isDirectFlowCliMode(spec.mode)) {
                const adm = hub.pooledAdmission?.(uid)
                if (adm?.pooled && adm.activeSlots > 0 && adm.userOpen >= adm.activeSlots) {
                  throw new MediaProviderError('FLOW_QUEUE_FULL', true, '等待 Flow 接单名额')
                }
              }
              await hub.submit(uid, null, spec, { jobId })
              if (ctx.onQueueChange) view = await hub.view(uid, jobId, 0)
            } catch (err) {
              if (err instanceof FlowError && err.status === 429 && err.code === 'FLOW_BUSY')
                throw new MediaProviderError('FLOW_QUEUE_FULL', true, '等待 Flow 接单名额')
              if (err instanceof FlowError)
                throw new MediaProviderError(
                  err.code,
                  err.retryable || err.code === 'FLOW_POOL_UNAVAILABLE',
                  err.message,
                )
              throw err
            }
          }
          let waiting = false
          while (!view || pending(view.status)) {
            ctx.signal.throwIfAborted()
            if (view && waiting !== (view.status === 'queued')) {
              waiting = !waiting
              // A failed UI push must never abandon an already accepted job.
              await ctx.onQueueChange?.(waiting).catch(() => {})
            }
            const start = Date.now()
            view = await hub.view(uid, jobId, 5000)
            if (!view) throw new MediaProviderError('FLOW_JOB_LOST', false, 'Flow job not found')
            // A different slot reads PG rather than long-polling an in-process job.
            if (pending(view.status)) {
              const wait = 500 - (Date.now() - start)
              if (wait > 0) await delay(wait, undefined, { signal: ctx.signal })
            }
          }
          if (view.status !== 'succeeded') {
            const code = view.error_code ?? 'FLOW_FAILED'
            // A terminal job is immutable under this execution id. Re-polling
            // it cannot resubmit, and changing the id risks a second charge.
            throw new MediaProviderError(code, false, `Flow job ${view.status}`)
          }
          const debit = view.debited_credits ?? view.cost_credits
          if (debit === null)
            throw new MediaProviderError(
              'FLOW_UNSETTLED',
              false,
              'successful Flow job missing its cost',
            )
          if (!view.files.length)
            throw new MediaProviderError('FLOW_NO_OUTPUT', false, 'Flow returned no files')
          const outputs = []
          for (const f of view.files) {
            const found = await hub.fileFor(uid, jobId, f.idx)
            if (!found)
              throw new MediaProviderError('FLOW_FILE_MISSING', false, 'Flow output missing')
            outputs.push({
              bytes: await readFile(found.path),
              mime: found.file.mime,
              ...(found.file.name ? { name: found.file.name } : {}),
              ...(found.file.layer_index !== undefined ? { layerIndex: found.file.layer_index } : {}),
              ...(kind === 'video' && view.duration_sec
                ? { durationMs: view.duration_sec * 1000 }
                : {}),
            })
          }
          return {
            outputs,
            model: view.model ?? model.id,
            costCredits: BigInt(debit),
            charged: !replay && debit > 0,
            providerRef: { table: 'flow_media_jobs', id: jobId },
          }
        },
      }
    },
  }
}

export const flowImageAdapter = flowFactory('image')
export const flowVideoAdapter = flowFactory('video')
