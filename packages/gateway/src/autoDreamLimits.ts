/**
 * OCP-01 LimitRegistry declarations for Auto-Dream background memory consolidation.
 * Replaces module-level hardcoded numeric constants in `autoDream.ts` with audited
 * limits carrying explicit tier, unit, rationale, onHit action, and `limit.hit` telemetry.
 */
import {
  type LimitDeclaration,
  type LimitHitEvent,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'

import { createLogger } from './logger.js'

const log = createLogger({ module: 'autoDreamLimits' })

export const AUTO_DREAM_LIMIT_IDS = {
  memoryMaxFiles: 'auto_dream.memory.max_files',
  memoryMaxChars: 'auto_dream.memory.max_chars',
  memoryMaxFileChars: 'auto_dream.memory.max_file_chars',
  excerptsMaxCount: 'auto_dream.excerpts.max_count',
  excerptsMaxCharsPerSession: 'auto_dream.excerpts.max_chars_per_session',
  excerptsMaxTotalChars: 'auto_dream.excerpts.max_total_chars',
  excerptsMaxTurns: 'auto_dream.excerpts.max_turns',
  excerptsMaxUserTurnChars: 'auto_dream.excerpts.max_user_turn_chars',
  excerptsMaxAssistantHeadChars: 'auto_dream.excerpts.max_assistant_head_chars',
  excerptsMaxAssistantTailChars: 'auto_dream.excerpts.max_assistant_tail_chars',
  indexMaxEntries: 'auto_dream.index.max_entries',
  indexMaxChars: 'auto_dream.index.max_chars',
  indexMaxFieldChars: 'auto_dream.index.max_field_chars',
  proposalMaxUpserts: 'auto_dream.proposal.max_upserts',
  proposalMaxDeletes: 'auto_dream.proposal.max_deletes',
  proposalMaxBodyChars: 'auto_dream.proposal.max_body_chars',
  proposalMaxTotalBodyChars: 'auto_dream.proposal.max_total_body_chars',
  reportMaxSummaryChars: 'auto_dream.report.max_summary_chars',
  previewMs: 'auto_dream.queue.preview_ms',
  previewRows: 'auto_dream.queue.preview_rows',
  runMaxDurationMs: 'auto_dream.run.max_duration_ms',
} as const

export const AUTO_DREAM_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.memoryMaxFiles,
    domain: 'auto_dream.memory',
    tier: 'L2_budget',
    unit: 'files',
    rationale:
      'Cap full-body memory files loaded into an Auto-Dream snapshot to bound prompt token cost and disk I/O per consolidation run',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 50,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.memoryMaxChars,
    domain: 'auto_dream.memory',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Cap aggregate rendered memory snapshot characters so existing memory context leaves room for session excerpts and structured output',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 30_000,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.memoryMaxFileChars,
    domain: 'auto_dream.memory',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Skip individual oversized memory files from mutable snapshot so a single large file cannot crowd out the rest of the memory corpus',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 8_000,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.excerptsMaxCount,
    domain: 'auto_dream.excerpts',
    tier: 'L2_budget',
    unit: 'sessions',
    rationale:
      'Bound the number of recent sessions inspected per Auto-Dream pass to keep consolidation latency and token spend predictable',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 8,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.excerptsMaxCharsPerSession,
    domain: 'auto_dream.excerpts',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Prevent a single verbose conversation from consuming the entire Auto-Dream excerpt budget and starving neighboring sessions',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 5_000,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.excerptsMaxTotalChars,
    domain: 'auto_dream.excerpts',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Cap total session excerpt characters across all reviewed sessions to stay within the Auto-Dream consolidation prompt budget',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 30_000,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.excerptsMaxTurns,
    domain: 'auto_dream.excerpts',
    tier: 'L2_budget',
    unit: 'turns',
    rationale:
      'Keep only the most recent conversation turns per session excerpt so FTS reads and prompt assembly stay bounded',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 16,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.excerptsMaxUserTurnChars,
    domain: 'auto_dream.excerpts',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Bound single user turn length in excerpts so pasted logs or documents cannot blow the per-session excerpt budget',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 1_200,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.excerptsMaxAssistantHeadChars,
    domain: 'auto_dream.excerpts',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Clip assistant reply prefix in excerpts so verbose model answers do not crowd out user preferences and corrections',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 300,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.excerptsMaxAssistantTailChars,
    domain: 'auto_dream.excerpts',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Retain only a short assistant reply tail in excerpts so final conclusions stay visible without inflating prompt size',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 200,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.indexMaxEntries,
    domain: 'auto_dream.index',
    tier: 'L2_budget',
    unit: 'entries',
    rationale:
      'Bound memory index metadata rows included for duplicate detection so large corpora cannot exhaust model context',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 200,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.indexMaxChars,
    domain: 'auto_dream.index',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Cap serialized memory index JSON size so duplicate-detection metadata stays bounded inside the Auto-Dream prompt',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 16_000,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.indexMaxFieldChars,
    domain: 'auto_dream.index',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Bound memory index name and description field length to keep each metadata row compact and single-line safe',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: true,
    value: 160,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.proposalMaxUpserts,
    domain: 'auto_dream.proposal',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Limit memory upserts proposed in a single Auto-Dream pass to bound write blast radius and enforce JSON schema contract',
    onHit: 'fail_loud',
    owner: 'gateway-memory',
    tunable: false,
    value: 12,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.proposalMaxDeletes,
    domain: 'auto_dream.proposal',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Cap legacy proposal deletes tolerated during schema validation before ADD-only apply rejects them',
    onHit: 'fail_loud',
    owner: 'gateway-memory',
    tunable: false,
    value: 8,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.proposalMaxBodyChars,
    domain: 'auto_dream.proposal',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Cap each proposed memory file body so newly written memory files remain readable in future snapshots and prompt budgets',
    onHit: 'fail_loud',
    owner: 'gateway-memory',
    tunable: false,
    value: 8_000,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.proposalMaxTotalBodyChars,
    domain: 'auto_dream.proposal',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Bound aggregate proposed body size per Auto-Dream pass to prevent runaway disk growth from a single consolidation turn',
    onHit: 'fail_loud',
    owner: 'gateway-memory',
    tunable: false,
    value: 40_000,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.reportMaxSummaryChars,
    domain: 'auto_dream.report',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Bound persisted Auto-Dream report summary text so state JSON files and UI notification payloads stay compact',
    onHit: 'truncate_with_ref',
    owner: 'gateway-memory',
    tunable: false,
    value: 1_000,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.previewMs,
    domain: 'auto_dream.queue', tier: 'L2_budget', unit: 'ms', owner: 'gateway-memory',
    rationale: 'Partial status instead of waiting for slow scope discovery in memory settings',
    onHit: 'backpressure', tunable: true, value: 1_000,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.previewRows,
    domain: 'auto_dream.queue', tier: 'L2_budget', unit: 'rows', owner: 'gateway-memory',
    rationale: 'Bound metadata-only FTS address lookup in settings; never cap the worker by this window',
    onHit: 'backpressure', tunable: true, value: 2_048,
  }),
  Object.freeze({
    id: AUTO_DREAM_LIMIT_IDS.runMaxDurationMs,
    domain: 'auto_dream.run',
    tier: 'L0_physical',
    unit: 'ms',
    rationale:
      'Reconcile stale running Auto-Dream state files after 2 hours so an interrupted process cannot permanently block future runs',
    onHit: 'fail_loud',
    owner: 'gateway-memory',
    tunable: true,
    value: 2 * 60 * 60_000,
  }),
])

let externalLimitHitObserver: LimitHitHandler | null = null

export function setAutoDreamLimitHitObserver(observer: LimitHitHandler | null): void {
  externalLimitHitObserver = observer
}

function handleAutoDreamLimitHit(event: LimitHitEvent): void {
  log.info('limit.hit', {
    limitId: event.limitId,
    domain: event.domain,
    tier: event.tier,
    unit: event.unit,
    actual: event.actual,
    cap: event.cap,
    actionTaken: event.actionTaken,
  })
  if (externalLimitHitObserver) {
    return void externalLimitHitObserver(event)
  }
}

export function createAutoDreamLimitRegistry(onLimitHit?: LimitHitHandler): LimitRegistry {
  return createLimitRegistry({
    initial: AUTO_DREAM_LIMITS,
    onLimitHit: onLimitHit ?? handleAutoDreamLimitHit,
  })
}

export const autoDreamLimits: LimitRegistry = createAutoDreamLimitRegistry()

export function clipAutoDreamAssistantTurn(text: string): string {
  const head = autoDreamLimits.resolve(AUTO_DREAM_LIMIT_IDS.excerptsMaxAssistantHeadChars)
  const tail = autoDreamLimits.resolve(AUTO_DREAM_LIMIT_IDS.excerptsMaxAssistantTailChars)
  if (text.length <= head + tail) return text
  autoDreamLimits.enforce(AUTO_DREAM_LIMIT_IDS.excerptsMaxAssistantHeadChars, text.length)
  autoDreamLimits.enforce(AUTO_DREAM_LIMIT_IDS.excerptsMaxAssistantTailChars, text.length)
  return `${text.slice(0, head)} …（中略）… ${text.slice(-tail)}`
}

/**
 * One session as alternating lines. User turns are kept (each capped), the
 * assistant's are clipped to head + tail, and when the session still exceeds
 * the per-session budget the oldest whole turns are dropped first.
 */
export function renderAutoDreamExcerpt(
  turns: ReadonlyArray<{ role: string; content: string }>,
  maxChars: number,
): string {
  const maxTurns = autoDreamLimits.resolve(AUTO_DREAM_LIMIT_IDS.excerptsMaxTurns)
  const maxUserTurnChars = autoDreamLimits.resolve(AUTO_DREAM_LIMIT_IDS.excerptsMaxUserTurnChars)
  autoDreamLimits.enforce(AUTO_DREAM_LIMIT_IDS.excerptsMaxTurns, turns.length)
  const lines = turns.slice(-maxTurns).map((row) => {
    const text = row.content.trim()
    if (row.role === 'user') {
      autoDreamLimits.enforce(AUTO_DREAM_LIMIT_IDS.excerptsMaxUserTurnChars, text.length)
      return `User: ${text.slice(0, maxUserTurnChars)}`
    }
    return `Assistant: ${clipAutoDreamAssistantTurn(text)}`
  })
  const kept: string[] = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as string
    const cost = line.length + (kept.length > 0 ? 2 : 0)
    if (used + cost > maxChars) {
      autoDreamLimits.enforce(AUTO_DREAM_LIMIT_IDS.excerptsMaxCharsPerSession, used + cost)
      break
    }
    kept.unshift(line)
    used += cost
  }
  if (kept.length === 0 && lines.length > 0) return (lines.at(-1) as string).slice(0, maxChars)
  return kept.join('\n\n')
}
