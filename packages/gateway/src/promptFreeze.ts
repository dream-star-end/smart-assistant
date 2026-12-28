import { contextFeature } from './settings/contextGovernance.js'
import { promptAmounts, promptPrefix } from './contracts/contextAccounting.js'
/**
 * OCV5-755: keep a session's platform prompt byte-identical across CCB respawns.
 *
 * Provider prompt caches match on the exact request prefix. The platform prompt
 * sits ahead of the whole conversation, and a respawned CCB (container rebuild,
 * config restart, expired preheat) used to rebuild it from live sources (memory
 * index, skills, roster, project memory...). Any drift there turned the next
 * request into a full history cache write, and on Box it also made master cold
 * start a new remote session.
 *
 * Within the provider cache window a respawn reuses the prompt the session's
 * previous process ran with. A fresh build is still made on every spawn: it
 * yields the explicit inputs (privacy fingerprint, intelligent UI) and the
 * shadow comparison. Explicit inputs changing, or a gap longer than the cache
 * window, always take the fresh prompt.
 */
import { freezeSettings } from './settings/sessionPolicy.js'
import { createHash, randomBytes } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { memoryPromptCacheSalt } from './engine/memoryPromptPolicy.js'
import type { PromptSlotApplied } from './promptSlots.js'
import type { FrozenProjectContextDigests } from './runContextPersist.js'
import { enqueueContextEvalEvent, type ContextEvalEventInput } from './v3ToolFailureReporter.js'

/** Layer-compliant bridge (gateway-runtime L3 → gateway-master-client L2) for engine telemetry callers. */
export function recordContextEvalEvent(event: ContextEvalEventInput): void {
  enqueueContextEvalEvent(event)
}

export type PromptFreezeEvalDecision =
  | 'prompt_freeze_reuse'
  | 'prompt_freeze_fresh_first'
  | 'prompt_freeze_fresh_inputs'
  | 'prompt_freeze_expired'

/** Canonical scorecard decision enum aligned across promptFreeze & context-release-scorecard (Blocker #6). */
export function promptFreezeEvalDecision(
  outcome: Pick<PromptFreezeOutcome, 'decision' | 'reused'>,
): PromptFreezeEvalDecision {
  if (outcome.reused) return 'prompt_freeze_reuse'
  if (outcome.decision === 'fresh_first') return 'prompt_freeze_fresh_first'
  if (outcome.decision === 'fresh_ttl') return 'prompt_freeze_expired'
  return 'prompt_freeze_fresh_inputs'
}

/** Build and enqueue a privacy-safe `prompt_context_decision` telemetry event for a promptFreeze outcome. */
export function recordPromptFreezeEvalEvent(args: {
  sessionKey: string
  agentId: string
  inputs: Pick<PromptFreezeInputs, 'provider' | 'model'>
  outcome: PromptFreezeOutcome
}): void {
  const chosenBytes = Buffer.byteLength(args.outcome.chosen.content, 'utf8')
  enqueueContextEvalEvent({
    eventKind: 'prompt_context_decision',
    sessionKey: args.sessionKey,
    agentId: args.agentId,
    engine: args.inputs.provider,
    model: args.inputs.model,
    decision: promptFreezeEvalDecision(args.outcome),
    reason: args.outcome.decision,
    changedSlots: args.outcome.changedSlots,
    ...(contextFeature('accounting')
      ? { ...promptAmounts(args.outcome.chosen.content), staticPrefixSha256: promptPrefix(args.outcome.chosen.content).staticPrefixSha256 }
      : { staticPrefixSha256: args.outcome.chosen.contentSha256, totalBytes: chosenBytes, tokensEstimate: Math.ceil(chosenBytes / 4) }),
  })
}

export type PromptFreezeMode = 'off' | 'shadow' | 'enforce'

/** Under the 1h provider prompt-cache TTL; past it the cache is cold anyway. */
export const PROMPT_FREEZE_TTL_MS = 55 * 60_000
/** Records untouched this long are pruned. */
export const PROMPT_FREEZE_KEEP_MS = 7 * 24 * 60 * 60_000
/** Activity touches are throttled to one write per this interval. */
export const PROMPT_FREEZE_TOUCH_MS = 60_000

const FLAG_FILE = ['runtime-flags', 'prompt-freeze'] as const
const DIR = 'prompt-freeze'
/** In-memory TTL for runtime flag file reads so hot spawns avoid repeated sync disk I/O. */
export const PROMPT_FREEZE_FLAG_CACHE_TTL_MS = 5_000
const PROMPT_FREEZE_FLAG_CACHE_MAX_ENTRIES = 128
const promptFreezeFlagCache = new Map<string, { raw: string | undefined; expiresAt: number }>()

/** Test helper: clears the in-memory runtime-flag TTL cache. */
export function resetPromptFreezeFlagCache(): void {
  promptFreezeFlagCache.clear()
}

/** `OC_PROMPT_FREEZE` wins; else `<home>/runtime-flags/prompt-freeze` (5s TTL cache); default enforce (OCV5-840). */
export function resolvePromptFreezeMode(
  home: string,
  env: NodeJS.ProcessEnv = freezeSettings(),
  nowMs: number = Date.now(),
): PromptFreezeMode {
  let raw = env.OC_PROMPT_FREEZE
  if (raw === undefined || raw.trim() === '') {
    const flagPath = join(home, ...FLAG_FILE)
    const cached = promptFreezeFlagCache.get(flagPath)
    if (cached && nowMs < cached.expiresAt) {
      raw = cached.raw
    } else {
      try {
        raw = readFileSync(flagPath, 'utf8')
      } catch {
        raw = undefined
      }
      if (promptFreezeFlagCache.size >= PROMPT_FREEZE_FLAG_CACHE_MAX_ENTRIES) {
        const oldestKey = promptFreezeFlagCache.keys().next().value
        if (oldestKey !== undefined) promptFreezeFlagCache.delete(oldestKey)
      }
      promptFreezeFlagCache.set(flagPath, {
        raw,
        expiresAt: nowMs + PROMPT_FREEZE_FLAG_CACHE_TTL_MS,
      })
    }
  }
  const value = raw?.trim().toLowerCase()
  return value === 'off' || value === 'enforce' || value === 'shadow' ? value : 'enforce'
}

export interface PromptFreezeInputs {
  agentId: string
  model?: string
  effortLevel?: string
  provider: string
  cacheLayout: string
  modelSupportsVision?: boolean
  availableMcpTools: readonly string[]
  projectId?: string | null
  sessionId?: string
  cwd?: string
  /** Opaque values hashed as JSON (persona text, identity profile, repo state, skill eval). */
  persona?: unknown
  identityProfile?: unknown
  repoSnapshot?: unknown
  skillEval?: unknown
  intelligentUi: unknown
  promptPolicyFingerprint?: string
  assistantOrchestrator?: boolean
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function canonicalizeForKey(value: unknown): unknown {
  if (value === undefined || value === null) return null
  if (Array.isArray(value)) return value.map(canonicalizeForKey)
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const prop = (value as Record<string, unknown>)[key]
      if (prop !== undefined) out[key] = canonicalizeForKey(prop)
    }
    return out
  }
  return value
}

/** Everything a user or the platform changes on purpose. Equal key = same prompt intent. */
export function promptFreezeInputsKey(inputs: PromptFreezeInputs): string {
  const normalizedEffort =
    typeof inputs.effortLevel === 'string' && inputs.effortLevel.trim() !== ''
      ? inputs.effortLevel.trim()
      : null
  const normalizedMcpTools = [...new Set(inputs.availableMcpTools)].sort()
  // Note: `modelSupportsVision` is intentionally normalized to null (OCV5-547 removed
  // the text-only `oc-vision` prompt fallback, so vision capability does not alter any
  // prompt bytes; hashing undefined vs true/false across preheat -> live turn caused
  // spurious `fresh_inputs` invalidations for vision models like muse-spark-1.3-go).
  return sha256(
    JSON.stringify([
      'ocv5-755-v1',
      inputs.agentId,
      inputs.model ?? null,
      normalizedEffort,
      inputs.provider,
      inputs.cacheLayout,
      null,
      normalizedMcpTools,
      inputs.projectId ?? null,
      inputs.sessionId ?? null,
      inputs.cwd ?? null,
      canonicalizeForKey(inputs.persona),
      canonicalizeForKey(inputs.identityProfile),
      canonicalizeForKey(inputs.repoSnapshot),
      canonicalizeForKey(inputs.skillEval),
      canonicalizeForKey(inputs.intelligentUi),
      inputs.promptPolicyFingerprint ?? null,
      ...(inputs.assistantOrchestrator ? ['assistant_orchestrator'] : []),
    ]),
  )
}

export interface FrozenPromptBuild {
  content: string
  contentSha256: string
  applied: PromptSlotApplied[]
  frozenProjectContext?: FrozenProjectContextDigests
}

export interface FrozenPromptRecord extends FrozenPromptBuild {
  v: 1
  sessionKey: string
  inputsKey: string
  builtAt: number
  /** Per-slot SHA256 map persisted for backward-compatible changedSlots diffing. */
  slotHashes?: Record<string, string>
  /** Mode that wrote the record. A shadow record never ran its content when
   *  it was kept on reuse, so enforce does not adopt it as a baseline. */
  mode?: PromptFreezeMode
}

export function buildPromptFreezeSlotHashes(applied: readonly PromptSlotApplied[]): Record<string, string> {
  const hashes: Record<string, string> = {}
  for (const slot of applied) {
    hashes[slot.name] = slot.sha256
  }
  return hashes
}

function normalizePromptFreezeSlotHashes(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

function diffPromptFreezeSlotHashes(
  prior: Record<string, string>,
  current: Record<string, string>,
): string[] {
  const names = new Set([...Object.keys(prior), ...Object.keys(current)])
  return [...names].filter((name) => prior[name] !== current[name]).sort()
}

function recordName(sessionKey: string): string {
  return sha256(sessionKey).slice(0, 32)
}

export function promptFreezePath(home: string, sessionKey: string): string {
  return join(home, DIR, `${recordName(sessionKey)}.json`)
}

/** Snapshot file CCB reads/writes for gitStatus / CLAUDE.md / date (see CCB context.ts). */
export function ccbContextFreezePath(home: string, sessionKey: string): string {
  return join(home, DIR, `${recordName(sessionKey)}.ccb.json`)
}

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

export function readFrozenPrompt(
  home: string,
  sessionKey: string,
): { record: FrozenPromptRecord; lastUsedAt: number } | undefined {
  const path = promptFreezePath(home, sessionKey)
  let parsed: FrozenPromptRecord
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as FrozenPromptRecord
  } catch {
    return undefined
  }
  if (
    !parsed ||
    parsed.v !== 1 ||
    parsed.sessionKey !== sessionKey ||
    typeof parsed.inputsKey !== 'string' ||
    typeof parsed.content !== 'string' ||
    !Array.isArray(parsed.applied) ||
    sha256(parsed.content) !== parsed.contentSha256
  ) {
    return undefined
  }
  const slotHashes = normalizePromptFreezeSlotHashes(parsed.slotHashes)
  return {
    record: slotHashes ? { ...parsed, slotHashes } : parsed,
    lastUsedAt: mtimeMs(path),
  }
}

let lastPruneAt = 0

function pruneStale(home: string, now: number): void {
  if (now - lastPruneAt < 60 * 60_000) return
  lastPruneAt = now
  const dir = join(home, DIR)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const path = join(dir, name)
    if (now - mtimeMs(path) > PROMPT_FREEZE_KEEP_MS) {
      try {
        rmSync(path, { force: true })
      } catch {
        /* best effort */
      }
    }
  }
}

export function writeFrozenPrompt(home: string, record: FrozenPromptRecord, now = Date.now()): void {
  const path = promptFreezePath(home, record.sessionKey)
  mkdirSync(join(home, DIR), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 })
  renameSync(tmp, path)
  pruneStale(home, now)
}

/** Marks session activity; the record's mtime is the cache-window clock. */
export function touchFrozenPrompt(home: string, sessionKey: string, now = Date.now()): void {
  const sec = now / 1000
  for (const path of [promptFreezePath(home, sessionKey), ccbContextFreezePath(home, sessionKey)]) {
    try {
      utimesSync(path, sec, sec)
    } catch {
      /* no record yet */
    }
  }
}

/** A reset or replaced conversation starts from live values. */
export function clearFrozenPrompt(home: string, sessionKey: string): void {
  for (const path of [promptFreezePath(home, sessionKey), ccbContextFreezePath(home, sessionKey)]) {
    try {
      rmSync(path, { force: true })
    } catch {
      /* best effort */
    }
  }
}

export type PromptFreezeDecision = 'reuse' | 'fresh_first' | 'fresh_inputs' | 'fresh_ttl' | 'fresh_mode'

export function decidePromptFreeze(input: {
  record: FrozenPromptRecord | undefined
  lastUsedAt: number
  inputsKey: string
  now: number
  ttlMs?: number
  mode?: PromptFreezeMode
}): PromptFreezeDecision {
  if (!input.record) return 'fresh_first'
  if (input.record.inputsKey !== input.inputsKey) return 'fresh_inputs'
  if (input.mode === 'enforce' && input.record.mode !== 'enforce') return 'fresh_mode'
  if (input.now - input.lastUsedAt > (input.ttlMs ?? PROMPT_FREEZE_TTL_MS)) return 'fresh_ttl'
  return 'reuse'
}

/** A changed authority must not resurrect a previously chosen snapshot.
 * Ignore volatile ENV, personal index churn and collaborator sort order.
 * Explicit inputs (including caller permissions) still key the root. */
function withProjectionRevision(intent: string, fresh: FrozenPromptBuild): string {
  const refresh = contextFeature('freezeRefresh')
  const guide = contextFeature('compactGuide')
  const claims = contextFeature('toolClaims')
  const state = contextFeature('projectState')
  if (!refresh && !guide && !claims && !state) return intent
  const protectedSlots: [string, string][] = []
  for (const slot of fresh.applied) {
    if (refresh && slot.name === 'SKILLS' && slot.meta?.authority_sha256) {
      protectedSlots.push([slot.name, slot.meta.authority_sha256])
    } else if (refresh && slot.name === 'PROJECT_MEMORY' && slot.meta?.state_sha256) {
      protectedSlots.push([slot.name, slot.meta.state_sha256])
    } else if (refresh && (slot.name === 'USER' || slot.name === 'TOOLS')) {
      protectedSlots.push([slot.name, slot.sha256])
    } else if ((refresh || guide) && slot.name === 'AGENTS' && slot.meta?.static_sha256) {
      protectedSlots.push([slot.name, slot.meta.static_sha256])
    }
  }
  return sha256(JSON.stringify([
    intent, 'projection-v1', refresh, guide, claims, state, protectedSlots,
    refresh ? fresh.frozenProjectContext ?? null : null,
  ]))
}

/** Slot names whose content differs between two builds (added/removed included). */
export function changedPromptSlots(
  before: readonly PromptSlotApplied[],
  after: readonly PromptSlotApplied[],
): string[] {
  const left = new Map(before.map((slot) => [slot.name, slot.sha256]))
  const right = new Map(after.map((slot) => [slot.name, slot.sha256]))
  const names = new Set([...left.keys(), ...right.keys()])
  return [...names].filter((name) => left.get(name) !== right.get(name)).sort()
}

export interface PromptFreezeOutcome {
  /** The prompt this spawn runs with. */
  chosen: FrozenPromptBuild
  decision: PromptFreezeDecision
  /** True when `chosen` is the stored prompt rather than the fresh build. */
  reused: boolean
  /** Fresh build equals the stored prompt (nothing would have changed). */
  sameContent: boolean
  changedSlots: string[]
  ageMs: number | null
  /** CCB snapshot path to hand to the child; empty unless enforcing. */
  ccbContextFile: string
}

/**
 * One spawn's decision. `off` never reads or writes. `shadow` keeps the record
 * exactly as enforce would, but always runs the fresh prompt. `enforce` runs
 * the stored prompt on `reuse`.
 */
export function applyPromptFreeze(input: {
  home: string
  sessionKey: string
  mode: PromptFreezeMode
  inputsKey: string
  fresh: FrozenPromptBuild
  now?: number
}): PromptFreezeOutcome {
  const now = input.now ?? Date.now()
  if (input.mode === 'off') {
    return {
      chosen: input.fresh,
      decision: 'fresh_first',
      reused: false,
      sameContent: false,
      changedSlots: [],
      ageMs: null,
      ccbContextFile: '',
    }
  }
  // Management edits and explicit denials are changes of intent, unlike
  // ordinary index drift. Never revive a pre-pause prompt on respawn.
  const salt = memoryPromptCacheSalt(input.sessionKey.split(':')[1] ?? '', input.sessionKey)
  const intentKey = salt ? sha256(input.inputsKey + salt) : input.inputsKey
  const inputsKey = withProjectionRevision(intentKey, input.fresh)
  const stored = readFrozenPrompt(input.home, input.sessionKey)
  const decision = decidePromptFreeze({
    record: stored?.record,
    lastUsedAt: stored?.lastUsedAt ?? 0,
    inputsKey,
    now,
    mode: input.mode,
  })
  const sameContent = stored?.record.contentSha256 === input.fresh.contentSha256
  const freshSlotHashes = buildPromptFreezeSlotHashes(input.fresh.applied)
  let changedSlots: string[] = []
  if (stored) {
    if (stored.record.slotHashes) {
      changedSlots = diffPromptFreezeSlotHashes(stored.record.slotHashes, freshSlotHashes)
    } else {
      const fromApplied = changedPromptSlots(stored.record.applied, input.fresh.applied)
      changedSlots =
        fromApplied.length > 0
          ? fromApplied
          : decision === 'fresh_inputs'
            ? ['legacy_untracked']
            : []
    }
  }
  const ccbPath = ccbContextFreezePath(input.home, input.sessionKey)
  if (decision !== 'reuse') {
    writeFrozenPrompt(
      input.home,
      {
        v: 1,
        sessionKey: input.sessionKey,
        inputsKey,
        builtAt: now,
        slotHashes: freshSlotHashes,
        mode: input.mode,
        ...input.fresh,
      },
      now,
    )
    // A fresh platform prompt starts a fresh CCB snapshot too.
    try {
      rmSync(ccbPath, { force: true })
    } catch {
      /* best effort */
    }
  } else {
    touchFrozenPrompt(input.home, input.sessionKey, now)
  }
  const enforce = input.mode === 'enforce'
  const reused = enforce && decision === 'reuse'
  const kept = stored?.record
  return {
    chosen:
      reused && kept
        ? {
            content: kept.content,
            contentSha256: kept.contentSha256,
            applied: kept.applied,
            ...(kept.frozenProjectContext ? { frozenProjectContext: kept.frozenProjectContext } : {}),
          }
        : input.fresh,
    decision,
    reused,
    sameContent,
    changedSlots,
    ageMs: stored ? Math.max(0, now - stored.lastUsedAt) : null,
    ccbContextFile: enforce ? ccbPath : '',
  }
}
