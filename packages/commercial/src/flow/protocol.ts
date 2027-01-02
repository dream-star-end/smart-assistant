// Google Flow media bridge — shared protocol, model pricing & submission validation (OCV5-1206).
//
// Pricing policy (user decision 2026-12-11):
//   - 1 Google Flow credit = 10 platform credits (OC_FLOW_CREDIT_MULTIPLIER, default 10).
//   - Flow images (Nano Banana 3 / Imagen; 0 Flow credits upstream) = fixed 10 platform credits/image
//     (OC_FLOW_PRICE_IMAGE_CREDITS, default 10).
//   - Flow videos = actual billed/quoted Flow credits × multiplier. The catalog estimates
//     admission ceilings; only a successful job can settle a charge.

import { createHash } from 'node:crypto'
import { z } from 'zod'

import { sniffMime } from '../muse/protocol.js'
import { isSvgBuffer } from './svgSanitize.js'

export { sniffMime }

/** Sniff Flow output media MIME including sanitized layered SVG (`image/svg+xml`). */
export function sniffFlowMime(head: Buffer): string | null {
  const binary = sniffMime(head)
  if (binary) return binary
  if (isSvgBuffer(head)) return 'image/svg+xml'
  return null
}

export function flowMimeExt(mime: string): string {
  switch (mime) {
    case 'image/jpeg':
      return 'jpg'
    case 'image/png':
      return 'png'
    case 'image/webp':
      return 'webp'
    case 'image/svg+xml':
      return 'svg'
    case 'video/mp4':
      return 'mp4'
    case 'video/webm':
      return 'webm'
    default:
      return mime.split('/')[1] || 'bin'
  }
}

export const FLOW_BRIDGE_PREFIX = '/api/flow-bridge/'
export const FLOW_BRIDGE_API = '/api/flow-bridge/v1'
export const FLOW_INTERNAL_PREFIX = '/internal/v3/flow-media'

export const FLOW_JOB_ID_RE = /^fj_[0-9a-f-]{36}$/
export const FLOW_TOKEN_RE = /^fbr_[A-Za-z0-9_-]{20,200}$/

export const FLOW_DEFAULT_CREDIT_MULTIPLIER = 10
export const FLOW_DEFAULT_IMAGE_PRICE_CREDITS = 10
export const FLOW_DEFAULT_MAX_VIDEO_FLOW_CREDITS = 0

export const FLOW_LIMITS = {
  prompt_max_chars: 4_000,
  max_source_images: 14,
  standard_max_source_images: 7,
  source_max_bytes: 10 * 1024 * 1024,
  chunk_max_bytes: 4 * 1024 * 1024,
  result_max_bytes: 120 * 1024 * 1024,
  max_result_files: 24,
  poll_hold_sec: 15,
  heartbeat_sec: 15,
  default_timeout_sec: 420,
  max_timeout_sec: 600,
} as const

export type FlowKind = 'image' | 'video'
export type FlowMode = 't2i' | 'i2i' | 'layers' | 'svg' | 't2v' | 'i2v' | 'r2v'
export type FlowSourceRole = 'initial_frame' | 'end_frame' | 'ref' | 'base'
export type FlowJobStatus = 'queued' | 'dispatched' | 'running' | 'succeeded' | 'failed' | 'cancelled'
export type FlowImageModel = 'nano3' | 'nano-pro' | 'nano2' | 'imagen4'
export type FlowVideoModel = 'omni-1.2-flash' | 'veo-lite'
export type FlowAspect = '16:9' | '9:16' | '1:1' | '4:3' | '3:4'

export function isDirectFlowCliMode(mode: FlowMode): boolean {
  return mode === 'layers' || mode === 'svg'
}

export const FLOW_IMAGE_MODELS: ReadonlySet<string> = new Set<FlowImageModel>([
  'nano3',
  'nano-pro',
  'nano2',
  'imagen4',
])

export const FLOW_VIDEO_MODELS: ReadonlySet<string> = new Set<FlowVideoModel>([
  'omni-1.2-flash',
  'veo-lite',
])

export const FLOW_DEFAULT_IMAGE_MODEL: FlowImageModel = 'nano3'
export const FLOW_DEFAULT_VIDEO_MODEL: FlowVideoModel = 'omni-1.2-flash'

export interface FlowModelPricingRule {
  id: string
  kind: FlowKind
  label: string
  /** Base Flow credits per second; the second rate applies only to the excess seconds. */
  flowCreditsPerSec?: number
  additionalFlowRate?: { afterSec: number; creditsPerSec: number }
  /** Estimated Flow credits per clip when billed per-clip (Veo 3.1 Lite = 10 Flow credits). */
  estimatedClipFlowCredits?: number
  minDurationSec?: number
  maxDurationSec?: number
  defaultDurationSec?: number
  maxSources?: number
}

// Flow's x1 editor quotes 30, 36 and 60 credits for 10s, 11s and 15s respectively.
export const FLOW_OMNI_RULE = {
  id: FLOW_DEFAULT_VIDEO_MODEL,
  kind: 'video',
  label: 'Gemini Omni 1.2 Flash (Flow)',
  flowCreditsPerSec: 3,
  additionalFlowRate: { afterSec: 10, creditsPerSec: 6 },
  minDurationSec: 3,
  maxDurationSec: 15,
  defaultDurationSec: 5,
  maxSources: 6,
} as const satisfies FlowModelPricingRule

/** Both rates must use the same units: Flow points for admission, platform credits for Studio. */
export function flowDurationCredits(
  seconds: number,
  baseRate: number,
  additionalRate?: FlowModelPricingRule['additionalFlowRate'],
): number {
  if (!additionalRate || seconds <= additionalRate.afterSec) return seconds * baseRate
  return additionalRate.afterSec * baseRate + (seconds - additionalRate.afterSec) * additionalRate.creditsPerSec
}

export const FLOW_MODEL_CATALOG: readonly FlowModelPricingRule[] = [
  {
    id: 'nano3',
    kind: 'image',
    label: 'Nano Banana 3 (Flow)',
  },
  {
    id: 'nano-pro',
    kind: 'image',
    label: 'Nano Banana Pro (Flow)',
  },
  { id: 'nano2', kind: 'image', label: 'Nano Banana 2.1 (Flow)' },
  { id: 'imagen4', kind: 'image', label: 'Imagen 4 (Flow)' },
  FLOW_OMNI_RULE,
  {
    id: 'veo-lite',
    kind: 'video',
    label: 'Veo 3.1 Lite (Flow)',
    estimatedClipFlowCredits: 10,
    minDurationSec: 4,
    maxDurationSec: 8,
    defaultDurationSec: 6,
    maxSources: 3,
  },
] as const

export interface FlowPricingConfig {
  /** Platform credits per 1 Flow credit (default 10). */
  multiplier: number
  /** Fixed platform credits per image (default 10). */
  imagePriceCredits: number
  /** Safety cap on Flow credits per single video request (0 = unlimited, default 0). */
  maxVideoFlowCredits: number
}

export function resolveFlowPricingConfig(cfg?: Partial<FlowPricingConfig>): FlowPricingConfig {
  return {
    multiplier: Math.max(1, Math.floor(cfg?.multiplier ?? FLOW_DEFAULT_CREDIT_MULTIPLIER)),
    imagePriceCredits: Math.max(0, Math.floor(cfg?.imagePriceCredits ?? FLOW_DEFAULT_IMAGE_PRICE_CREDITS)),
    maxVideoFlowCredits: Math.max(0, Math.floor(cfg?.maxVideoFlowCredits ?? FLOW_DEFAULT_MAX_VIDEO_FLOW_CREDITS)),
  }
}

/**
 * Estimate upper-bound Flow credits & platform credits at admission time.
 * Admission only verifies spendable balance covers this quote + open jobs; nothing is held.
 */
export function estimateFlowJobQuote(
  input: { kind: FlowKind; model?: string | null; durationSec?: number | null },
  pricing: FlowPricingConfig,
): { estimatedFlowCredits: number; estimatedPlatformCredits: bigint } {
  if (input.kind === 'image') {
    return {
      estimatedFlowCredits: 0,
      estimatedPlatformCredits: BigInt(pricing.imagePriceCredits),
    }
  }
  const model = (input.model ?? FLOW_DEFAULT_VIDEO_MODEL).trim() || FLOW_DEFAULT_VIDEO_MODEL
  let flowCredits: number
  if (model === 'veo-lite') {
    // Standard accounts charge 10 Flow credits, Ultra charges 5; quote the upper bound (10).
    flowCredits = 10
  } else {
    const rule = FLOW_OMNI_RULE
    const sec = Math.max(rule.minDurationSec, Math.min(rule.maxDurationSec, Math.ceil(input.durationSec ?? rule.defaultDurationSec)))
    flowCredits = flowDurationCredits(sec, rule.flowCreditsPerSec, rule.additionalFlowRate)
  }
  return {
    estimatedFlowCredits: flowCredits,
    estimatedPlatformCredits: BigInt(flowCredits) * BigInt(pricing.multiplier),
  }
}

/**
 * Compute final platform credits to debit on job success.
 *   - image: fixed `pricing.imagePriceCredits` (default 10).
 *   - video: `actualFlowCredits * pricing.multiplier` (fallback to admission estimate when upstream
 *     did not report an explicit quote).
 */
export function computeSettledPlatformCredits(
  input: {
    kind: FlowKind
    reportedFlowCredits: number | null
    estimatedFlowCredits: number
  },
  pricing: FlowPricingConfig,
): { flowCredits: number; platformCredits: bigint } {
  if (input.kind === 'image') {
    return {
      flowCredits: 0,
      platformCredits: BigInt(pricing.imagePriceCredits),
    }
  }
  const flowCredits =
    typeof input.reportedFlowCredits === 'number' &&
    Number.isInteger(input.reportedFlowCredits) &&
    input.reportedFlowCredits >= 0
      ? input.reportedFlowCredits
      : Math.max(0, Math.floor(input.estimatedFlowCredits))
  return {
    flowCredits,
    platformCredits: BigInt(flowCredits) * BigInt(pricing.multiplier),
  }
}

export class FlowError extends Error {
  readonly status: number
  readonly code: string
  readonly retryable: boolean
  constructor(status: number, code: string, message: string, retryable = false) {
    super(message)
    this.name = 'FlowError'
    this.status = status
    this.code = code
    this.retryable = retryable
  }
}

export type FlowAllowedUids = 'all' | ReadonlySet<string>

/**
 * Parse OC_FLOW_ALLOWED_UIDS.
 *   - undefined → 'all' (when OC_FLOW_BRIDGE_ENABLED=1, open to all authenticated users by default)
 *   - ['all']   → 'all'
 *   - []        → empty set (nobody)
 *   - ['3',..]  → explicit set (uid '4' is ignored in explicit lists for selfhost parity)
 */
export function parseFlowAllowedUids(raw: readonly string[] | undefined): FlowAllowedUids {
  if (raw === undefined) return 'all'
  if (raw.length === 1 && raw[0] === 'all') return 'all'
  const set = new Set<string>()
  for (const uid of raw) {
    const trimmed = uid.trim()
    if (!trimmed || trimmed === '4') continue
    if (/^\d+$/.test(trimmed)) set.add(trimmed)
  }
  return set
}

export interface FlowSourceInput {
  bytes: Buffer
  mime: string
  sha256: string
  role?: FlowSourceRole
}

export interface FlowSubmission {
  kind: FlowKind
  mode: FlowMode
  model: string
  prompt: string
  aspect: FlowAspect
  durationSec: number | null
  embedSvg?: boolean
  sources: FlowSourceInput[]
  timeoutSec: number
  sessionKey?: string
}

const sourceItemSchema = z.object({
  base64: z.string().min(1),
  role: z.enum(['initial_frame', 'end_frame', 'ref', 'base']).optional(),
})

const submitSchema = z.object({
  kind: z.enum(['image', 'video']),
  prompt: z.string().trim().max(FLOW_LIMITS.prompt_max_chars).optional(),
  model: z.string().trim().max(64).optional(),
  mode: z.enum(['t2i', 'i2i', 'layers', 'svg', 't2v', 'i2v', 'r2v']).optional(),
  aspect: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4']).optional(),
  duration_sec: z.number().int().min(3).max(15).optional(),
  embed_svg: z.boolean().optional(),
  timeout_sec: z.number().int().min(30).max(FLOW_LIMITS.max_timeout_sec).optional(),
  sources: z.array(sourceItemSchema).max(FLOW_LIMITS.max_source_images).optional(),
  session_key: z.string().trim().max(256).optional(),
})

export function parseFlowSubmission(raw: unknown): FlowSubmission {
  const parsed = submitSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new FlowError(
      400,
      'FLOW_INVALID_REQUEST',
      `invalid Flow submission: ${issue?.path.join('.') || 'body'} ${issue?.message ?? 'malformed'}`,
    )
  }
  const d = parsed.data
  const kind = d.kind
  const model =
    d.model && d.model.length > 0
      ? d.model
      : kind === 'image'
        ? FLOW_DEFAULT_IMAGE_MODEL
        : FLOW_DEFAULT_VIDEO_MODEL

  if (kind === 'image' && !FLOW_IMAGE_MODELS.has(model)) {
    throw new FlowError(
      400,
      'FLOW_INVALID_REQUEST',
      `unsupported Flow image model '${model}'; supported: ${[...FLOW_IMAGE_MODELS].join(', ')}`,
    )
  }
  if (kind === 'video' && !FLOW_VIDEO_MODELS.has(model)) {
    throw new FlowError(
      400,
      'FLOW_INVALID_REQUEST',
      `unsupported Flow video model '${model}'; supported: ${[...FLOW_VIDEO_MODELS].join(', ')}`,
    )
  }

  const aspect: FlowAspect = d.aspect ?? (kind === 'image' ? '16:9' : '16:9')
  if (kind === 'video' && aspect !== '16:9' && aspect !== '9:16') {
    throw new FlowError(
      400,
      'FLOW_INVALID_REQUEST',
      `Flow video only supports 16:9 or 9:16 aspect ratio (got '${aspect}')`,
    )
  }

  const sources: FlowSourceInput[] = []
  for (const item of d.sources ?? []) {
    const bytes = Buffer.from(item.base64, 'base64')
    if (bytes.length === 0 || bytes.length > FLOW_LIMITS.source_max_bytes) {
      throw new FlowError(
        400,
        'FLOW_INVALID_REQUEST',
        `source image must be 1..${FLOW_LIMITS.source_max_bytes} bytes`,
      )
    }
    const mime = sniffMime(bytes)
    if (!mime || !mime.startsWith('image/')) {
      throw new FlowError(400, 'FLOW_INVALID_REQUEST', 'source file must be a valid PNG/JPEG/WebP image')
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    sources.push({ bytes, mime, sha256, role: item.role })
  }

  let mode: FlowMode
  if (d.mode) {
    if (kind === 'image' && d.mode !== 't2i' && d.mode !== 'i2i' && d.mode !== 'layers' && d.mode !== 'svg') {
      throw new FlowError(400, 'FLOW_INVALID_REQUEST', `mode '${d.mode}' invalid for image`)
    }
    if (kind === 'video' && d.mode !== 't2v' && d.mode !== 'i2v' && d.mode !== 'r2v') {
      throw new FlowError(400, 'FLOW_INVALID_REQUEST', `mode '${d.mode}' invalid for video`)
    }
    mode = d.mode
  } else if (kind === 'image') {
    mode = sources.length > 0 ? 'i2i' : 't2i'
  } else if (sources.length === 0) {
    mode = 't2v'
  } else if (sources.some((s) => s.role === 'ref') || sources.length > 2) {
    mode = 'r2v'
  } else {
    mode = 'i2v'
  }

  const prompt = d.prompt ?? ''
  if (mode !== 'layers' && prompt.length === 0) {
    throw new FlowError(400, 'FLOW_INVALID_REQUEST', `mode '${mode}' requires a non-empty prompt`)
  }

  if ((mode === 'layers' || mode === 'svg') && model !== 'nano3') {
    throw new FlowError(
      400,
      'FLOW_INVALID_REQUEST',
      `mode '${mode}' requires model 'nano3' (got '${model}')`,
    )
  }

  if (mode === 'layers' && sources.length !== 1) {
    throw new FlowError(400, 'FLOW_INVALID_REQUEST', "mode 'layers' requires exactly 1 source image")
  }
  if (mode === 'svg') {
    const baseCount = sources.filter((s) => s.role === 'base').length
    if (baseCount > 1) {
      throw new FlowError(400, 'FLOW_INVALID_REQUEST', "mode 'svg' accepts at most 1 base source image")
    }
    if (sources.length > FLOW_LIMITS.max_source_images) {
      throw new FlowError(
        400,
        'FLOW_INVALID_REQUEST',
        `mode 'svg' accepts at most ${FLOW_LIMITS.max_source_images} combined source images`,
      )
    }
  } else if (sources.length > FLOW_LIMITS.standard_max_source_images) {
    throw new FlowError(
      400,
      'FLOW_INVALID_REQUEST',
      `mode '${mode}' accepts at most ${FLOW_LIMITS.standard_max_source_images} source images`,
    )
  }

  if ((mode === 'i2i' || mode === 'i2v' || mode === 'r2v') && sources.length === 0) {
    throw new FlowError(400, 'FLOW_INVALID_REQUEST', `mode '${mode}' requires at least one source image`)
  }
  if (kind === 'video' && model === 'veo-lite' && sources.length > 3) {
    throw new FlowError(400, 'FLOW_INVALID_REQUEST', 'veo-lite accepts at most 3 reference images')
  }

  let durationSec: number | null = null
  if (kind === 'video') {
    if (model === 'veo-lite') {
      durationSec = d.duration_sec ?? 6
      if (![4, 6, 8].includes(durationSec)) {
        throw new FlowError(400, 'FLOW_INVALID_REQUEST', 'veo-lite duration_sec must be 4, 6 or 8')
      }
    } else {
      durationSec = d.duration_sec ?? 5
      if (durationSec < 3 || durationSec > 15) {
        throw new FlowError(400, 'FLOW_INVALID_REQUEST', 'omni-1.2-flash duration_sec must be 3..15')
      }
    }
  }

  return {
    kind,
    mode,
    model,
    prompt,
    aspect,
    durationSec,
    ...(mode === 'svg' ? { embedSvg: d.embed_svg ?? true } : {}),
    sources,
    timeoutSec: d.timeout_sec ?? FLOW_LIMITS.default_timeout_sec,
    sessionKey: d.session_key,
  }
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function sha256Bytes(data: string): Buffer {
  return createHash('sha256').update(data, 'utf8').digest()
}
