/**
 * OCP-01 LimitRegistry declarations for real-time voice transcription WebSocket sessions.
 * Wires `onLimitHit` directly into `systemEvalRegistry.recordLimitHitEvent()` so every
 * exceeded voice limit surfaces live in `/api/admin/system-eval/overview` (`limitHitsTop`).
 */
import {
  type LimitDeclaration,
  type LimitHitEvent,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'

import { recordLimitHitEvent } from '../observability/systemEvalRegistry.js'

export const VOICE_TRANSCRIBE_LIMIT_IDS = {
  pilotConnectMs: 'voice_transcribe.pilot.connect_ms',
  pilotTextChars: 'voice_transcribe.pilot.text_chars',
  pilotContinuousNoAudioTimeoutMs: 'voice_transcribe.pilot.continuous_no_audio_timeout_ms',
  pilotContinuousStandbyMaxMs: 'voice_transcribe.pilot.continuous_standby_max_ms',
  sessionMaxSeconds: 'voice_transcribe.session.max_seconds',
  frameMaxBytes: 'voice_transcribe.frame.max_bytes',
  contextMaxMessages: 'voice_transcribe.context.max_messages',
  contextMaxChars: 'voice_transcribe.context.max_chars',
  contextMaxItemChars: 'voice_transcribe.context.max_item_chars',
  keytermsMaxCount: 'voice_transcribe.keyterms.max_count',
  keytermsMaxChars: 'voice_transcribe.keyterms.max_chars',
  deepgramOpenTimeoutMs: 'voice_transcribe.deepgram.open_timeout_ms',
  startTimeoutMs: 'voice_transcribe.session.start_timeout_ms',
  noAudioTimeoutMs: 'voice_transcribe.session.no_audio_timeout_ms',
  concurrencyMaxPerUser: 'voice_transcribe.concurrency.max_per_user',
  concurrencyMaxGlobal: 'voice_transcribe.concurrency.max_global',
  bufferedAudioMaxBytes: 'voice_transcribe.audio.max_buffered_bytes',
  openAiTranscribeTimeoutMs: 'voice_transcribe.openai.transcribe_timeout_ms',
} as const

export type VoiceTranscribeLimitId =
  (typeof VOICE_TRANSCRIBE_LIMIT_IDS)[keyof typeof VOICE_TRANSCRIBE_LIMIT_IDS]

export const VOICE_TRANSCRIBE_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.pilotConnectMs,
    domain: 'voice_transcribe.pilot',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale: 'Switch to buffered transcription if Pilot cannot negotiate a live session within the desktop connection window',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 6_000,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.pilotTextChars,
    domain: 'voice_transcribe.pilot',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale: 'Keep live previews and the final utterance within the desktop command envelope',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: false,
    value: 4096,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.pilotContinuousNoAudioTimeoutMs,
    domain: 'voice_transcribe.pilot',
    tier: 'L2_budget',
    unit: 'ms',
    rationale:
      'Allow Pilot continuous listening to stand by up to 120s between utterances without dropping on brief pauses while still bounding idle sockets',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 120_000,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.pilotContinuousStandbyMaxMs,
    domain: 'voice_transcribe.pilot',
    tier: 'L2_budget',
    unit: 'ms',
    rationale:
      'Cap total silent keepalive standby duration for a single Pilot continuous listening socket at 10 minutes so abandoned clients always reclaim slots',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 600_000,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.sessionMaxSeconds,
    domain: 'voice_transcribe.session',
    tier: 'L2_budget',
    unit: 'seconds',
    rationale:
      'Cap single dictation duration at 90s to bound upstream ASR billing exposure and buffered audio memory per connection',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 90,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.frameMaxBytes,
    domain: 'voice_transcribe.frame',
    tier: 'L1_protocol',
    unit: 'bytes',
    rationale:
      'Enforce 1 MiB WebSocket binary frame ceiling to prevent oversized audio frames from stalling event loop or blowing WS maxPayload',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 1024 * 1024,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.contextMaxMessages,
    domain: 'voice_transcribe.context',
    tier: 'L2_budget',
    unit: 'messages',
    rationale:
      'Keep only the latest 12 conversation messages as voice polish context to bound downstream flash LLM latency and prompt token cost',
    onHit: 'truncate_with_ref',
    owner: 'commercial-voice',
    tunable: true,
    value: 12,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.contextMaxChars,
    domain: 'voice_transcribe.context',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Bound aggregate voice polish context text to 6,000 chars so polishing stays fast and well within the low-latency prompt budget',
    onHit: 'truncate_with_ref',
    owner: 'commercial-voice',
    tunable: true,
    value: 6_000,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.contextMaxItemChars,
    domain: 'voice_transcribe.context',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Truncate each individual context message to 1,000 chars so a single long turn cannot monopolize the polish context window',
    onHit: 'truncate_with_ref',
    owner: 'commercial-voice',
    tunable: true,
    value: 1_000,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.keytermsMaxCount,
    domain: 'voice_transcribe.keyterms',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Bound keyterms passed to Deepgram query string and OpenAI transcription prompt to 50 items to stay within upstream URL and prompt limits',
    onHit: 'truncate_with_ref',
    owner: 'commercial-voice',
    tunable: true,
    value: 50,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.keytermsMaxChars,
    domain: 'voice_transcribe.keyterms',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Cap each keyterm hint at 80 chars so upstream Deepgram listen URL query parameters remain valid and bounded',
    onHit: 'truncate_with_ref',
    owner: 'commercial-voice',
    tunable: true,
    value: 80,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.deepgramOpenTimeoutMs,
    domain: 'voice_transcribe.deepgram',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Fail fast if Deepgram upstream WebSocket handshake does not open within 8 seconds so users are not stuck waiting indefinitely',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 8_000,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.startTimeoutMs,
    domain: 'voice_transcribe.session',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Close authenticated WebSocket connections that never send a start control frame within 10 seconds to reclaim concurrency slots',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 10_000,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.noAudioTimeoutMs,
    domain: 'voice_transcribe.session',
    tier: 'L2_budget',
    unit: 'ms',
    rationale:
      'Close idle voice sessions after 20 seconds without any audio frames to prevent idle upstream ASR sockets from incurring charges',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 20_000,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxPerUser,
    domain: 'voice_transcribe.concurrency',
    tier: 'L0_physical',
    unit: 'connections',
    rationale:
      'Limit each user to 1 concurrent live transcription socket by default to prevent accidental duplicate streams and upstream quota burn',
    onHit: 'backpressure',
    owner: 'commercial-voice',
    tunable: true,
    value: 1,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxGlobal,
    domain: 'voice_transcribe.concurrency',
    tier: 'L0_physical',
    unit: 'connections',
    rationale:
      'Cap total concurrent voice transcription WebSockets per process at 50 to protect server memory, sockets, and upstream rate limits',
    onHit: 'backpressure',
    owner: 'commercial-voice',
    tunable: true,
    value: 50,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.bufferedAudioMaxBytes,
    domain: 'voice_transcribe.audio',
    tier: 'L0_physical',
    unit: 'bytes',
    rationale:
      'Bound in-memory buffered audio for OpenAI batch transcription at 8 MiB per session to protect master heap headroom',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 8 * 1024 * 1024,
  }),
  Object.freeze({
    id: VOICE_TRANSCRIBE_LIMIT_IDS.openAiTranscribeTimeoutMs,
    domain: 'voice_transcribe.openai',
    tier: 'L1_protocol',
    unit: 'ms',
    rationale:
      'Abort stalled OpenAI audio transcription HTTP requests at 12 seconds so server finishes cleanly inside the browser 15s stopping window',
    onHit: 'fail_loud',
    owner: 'commercial-voice',
    tunable: true,
    value: 12_000,
  }),
])

export function createVoiceTranscribeLimitRegistry(options?: {
  overrides?: Partial<Record<VoiceTranscribeLimitId, number>>
  onLimitHit?: LimitHitHandler
}): LimitRegistry {
  const overrides = options?.overrides
  const customHook = options?.onLimitHit
  const initial: LimitDeclaration[] = VOICE_TRANSCRIBE_LIMITS.map((decl): LimitDeclaration => {
    const override = overrides?.[decl.id as VoiceTranscribeLimitId]
    if (override !== undefined && Number.isFinite(override) && override >= 0) {
      return Object.freeze({ ...decl, derive: undefined, value: override })
    }
    return decl
  })
  const handleLimitHit: LimitHitHandler = (event: LimitHitEvent) => {
    recordLimitHitEvent(event)
    if (customHook) return customHook(event)
  }
  return createLimitRegistry({ initial, onLimitHit: handleLimitHit })
}

export const voiceTranscribeLimits: LimitRegistry = createVoiceTranscribeLimitRegistry()

export class ActiveVoiceLimiter {
  private total = 0
  private perUser = new Map<string, number>()

  constructor(
    private readonly maxPerUser: number,
    private readonly maxGlobal: number,
    private readonly limits: LimitRegistry = voiceTranscribeLimits,
  ) {}

  tryAcquire(uid: bigint): boolean {
    const key = uid.toString()
    if (this.total >= this.maxGlobal) {
      this.limits.enforce(VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxGlobal, this.total + 1)
      return false
    }
    const currentUser = this.perUser.get(key) || 0
    if (currentUser >= this.maxPerUser) {
      this.limits.enforce(VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxPerUser, currentUser + 1)
      return false
    }
    this.total += 1
    this.perUser.set(key, currentUser + 1)
    return true
  }

  release(uid: bigint): void {
    const key = uid.toString()
    const next = (this.perUser.get(key) || 0) - 1
    if (next <= 0) this.perUser.delete(key)
    else this.perUser.set(key, next)
    this.total = Math.max(0, this.total - 1)
  }

  count(): number {
    return this.total
  }
}

export interface VoiceTranscribeLimitInputs {
  maxPerUser?: number
  maxGlobal?: number
  maxSeconds?: number
  maxAudioFrameBytes?: number
  maxBufferedAudioBytes?: number
  openAiTranscribeTimeoutMs?: number
  deepgramOpenTimeoutMs?: number
  noAudioTimeoutMs?: number
  pilotContinuousNoAudioTimeoutMs?: number
  pilotContinuousStandbyMaxMs?: number
  onLimitHit?: LimitHitHandler
}

function clampVoiceInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

export function resolveVoiceTranscribeRuntimeLimits(deps: VoiceTranscribeLimitInputs) {
  const maxPerUser = clampVoiceInt(
    deps.maxPerUser,
    voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxPerUser),
    1,
    10,
  )
  const maxGlobal = clampVoiceInt(
    deps.maxGlobal,
    voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxGlobal),
    1,
    500,
  )
  const maxSeconds = clampVoiceInt(
    deps.maxSeconds,
    voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.sessionMaxSeconds),
    10,
    300,
  )
  const maxAudioFrameBytes =
    deps.maxAudioFrameBytes ?? voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.frameMaxBytes)
  const maxBufferedAudioBytes = clampVoiceInt(
    deps.maxBufferedAudioBytes,
    voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.bufferedAudioMaxBytes),
    1024,
    16 * 1024 * 1024,
  )
  const openAiTranscribeTimeoutMs = clampVoiceInt(
    deps.openAiTranscribeTimeoutMs,
    voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.openAiTranscribeTimeoutMs),
    500,
    20_000,
  )
  const deepgramOpenTimeoutMs = clampVoiceInt(
    deps.deepgramOpenTimeoutMs,
    voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.deepgramOpenTimeoutMs),
    1000,
    30_000,
  )
  const noAudioTimeoutMs = clampVoiceInt(
    deps.noAudioTimeoutMs,
    voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.noAudioTimeoutMs),
    5_000,
    60_000,
  )
  const pilotContinuousNoAudioTimeoutMs = clampVoiceInt(
    deps.pilotContinuousNoAudioTimeoutMs,
    voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.pilotContinuousNoAudioTimeoutMs),
    5_000,
    300_000,
  )
  const pilotContinuousStandbyMaxMs = clampVoiceInt(
    deps.pilotContinuousStandbyMaxMs,
    voiceTranscribeLimits.resolve(VOICE_TRANSCRIBE_LIMIT_IDS.pilotContinuousStandbyMaxMs),
    10_000,
    900_000,
  )
  const limits = createVoiceTranscribeLimitRegistry({
    overrides: {
      [VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxPerUser]: maxPerUser,
      [VOICE_TRANSCRIBE_LIMIT_IDS.concurrencyMaxGlobal]: maxGlobal,
      [VOICE_TRANSCRIBE_LIMIT_IDS.sessionMaxSeconds]: maxSeconds,
      [VOICE_TRANSCRIBE_LIMIT_IDS.frameMaxBytes]: maxAudioFrameBytes,
      [VOICE_TRANSCRIBE_LIMIT_IDS.bufferedAudioMaxBytes]: maxBufferedAudioBytes,
      [VOICE_TRANSCRIBE_LIMIT_IDS.openAiTranscribeTimeoutMs]: openAiTranscribeTimeoutMs,
      [VOICE_TRANSCRIBE_LIMIT_IDS.deepgramOpenTimeoutMs]: deepgramOpenTimeoutMs,
      [VOICE_TRANSCRIBE_LIMIT_IDS.noAudioTimeoutMs]: noAudioTimeoutMs,
      [VOICE_TRANSCRIBE_LIMIT_IDS.pilotContinuousNoAudioTimeoutMs]: pilotContinuousNoAudioTimeoutMs,
      [VOICE_TRANSCRIBE_LIMIT_IDS.pilotContinuousStandbyMaxMs]: pilotContinuousStandbyMaxMs,
    },
    onLimitHit: deps.onLimitHit,
  })
  return {
    maxPerUser,
    maxGlobal,
    maxSeconds,
    maxAudioFrameBytes,
    maxBufferedAudioBytes,
    openAiTranscribeTimeoutMs,
    deepgramOpenTimeoutMs,
    noAudioTimeoutMs,
    pilotContinuousNoAudioTimeoutMs,
    pilotContinuousStandbyMaxMs,
    limits,
  }
}
