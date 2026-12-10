/**
 * Zero-DDL First-Class ExecutionSpan Graph & Parent-Child SlotYield Protocol (OCV5-1185 P1-1A / P1-1B).
 *
 * Pure L0 browser/node-safe module (zero `node:*` imports, zero `process.env`) re-exported via
 * `@openclaude/protocol/collaboration` and `@openclaude/protocol`.
 *
 * Centralizes:
 *   1. `ExecutionSpanDescriptor` & `resolveExecutionSpan(input)` — reads explicit structured span
 *      metadata first (`explicit`, `shutdownCtx.executionSpan`, `headers`, `manifest`) and normalizes
 *      all legacy `drl-` / `rdv-` / `delegate-remote:` / `commission-` / `agent:v4verify:` prefixes
 *      and internal `sessionKey` shapes in ONE single source of truth.
 *   2. `SlotYieldCoordinator` — explicit parent-child concurrency slot yield & co-location state
 *      (`slotGroupId` + `parentSpanYielded`) and deterministic `rootTurnId` cancellation propagation
 *      so parent Roundtable/Swarm turns entering blocking waits never starve child seats.
 */
import { REMOTE_DRIVER_CHILD_SESSION_KEY_RE } from './remotePool/backend.js'
import { parseSessionKey } from './sessionKey.js'

export const EXECUTION_SPAN_SHUTDOWN_CTX_KEY = 'executionSpan' as const
export const EXECUTION_SPAN_HEADER = 'x-openclaude-execution-span' as const
export const EXECUTION_SPAN_SLOT_GROUP_HEADER = 'x-openclaude-slot-group-id' as const
export const EXECUTION_SPAN_ROOT_TURN_HEADER = 'x-openclaude-root-turn-id' as const

export const EXECUTION_SPAN_DISPATCH_MODES = [
  'interactive_chat',
  'delegate',
  'roundtable_seat',
  'swarm_worker',
  'verification',
  'commissioning',
  'cron',
] as const
export type ExecutionSpanDispatchMode = (typeof EXECUTION_SPAN_DISPATCH_MODES)[number]

export const EXECUTION_SPAN_TIMELINE_BINDINGS = [
  'anchored_visible',
  'headless_ephemeral',
  'sideband_board',
] as const
export type ExecutionSpanTimelineBinding = (typeof EXECUTION_SPAN_TIMELINE_BINDINGS)[number]

export const EXECUTION_SPAN_BILLING_SCOPES = [
  'user_turn',
  'verification_budget',
  'system_exempt',
] as const
export type ExecutionSpanBillingScope = (typeof EXECUTION_SPAN_BILLING_SCOPES)[number]

export const EXECUTION_SPAN_LEASE_POLICIES = ['standard', 'extendable_headless'] as const
export type ExecutionSpanLeasePolicy = (typeof EXECUTION_SPAN_LEASE_POLICIES)[number]

export interface ExecutionSpanDescriptor {
  readonly spanId: string
  readonly parentSpanId: string | null
  readonly rootTurnId: string
  readonly dispatchMode: ExecutionSpanDispatchMode
  readonly timelineBinding: ExecutionSpanTimelineBinding
  readonly billingScope: ExecutionSpanBillingScope
  readonly leasePolicy: ExecutionSpanLeasePolicy
  readonly slotGroupId?: string
}

export interface ResolvedExecutionSpan extends ExecutionSpanDescriptor {
  readonly source: 'explicit' | 'legacy_inferred'
  readonly verificationRunId?: string
}

export interface ResolveExecutionSpanInput {
  readonly explicit?: unknown
  readonly shutdownCtx?: unknown
  readonly manifest?: unknown
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>> | null
  readonly trustExplicit?: boolean
  readonly spanId?: string | null
  readonly dispatchId?: string | null
  readonly parentSpanId?: string | null
  readonly parentTurnKey?: string | null
  readonly rootTurnId?: string | null
  readonly turnKey?: string | null
  readonly sessionId?: string | null
  readonly sessionKey?: string | null
  readonly clientMessageId?: string | null
  readonly billingRequestId?: string | null
  readonly requestId?: string | null
  readonly ownerId?: string | null
  readonly connectionChallenge?: string | null
  readonly billingAttributionMode?: string | null
  readonly slotGroupId?: string | null
}

const DISPATCH_MODE_SET: ReadonlySet<string> = new Set<string>(EXECUTION_SPAN_DISPATCH_MODES)
const TIMELINE_BINDING_SET: ReadonlySet<string> = new Set<string>(EXECUTION_SPAN_TIMELINE_BINDINGS)
const BILLING_SCOPE_SET: ReadonlySet<string> = new Set<string>(EXECUTION_SPAN_BILLING_SCOPES)
const LEASE_POLICY_SET: ReadonlySet<string> = new Set<string>(EXECUTION_SPAN_LEASE_POLICIES)
const SLOT_GROUP_ID_RE = /^sg-[A-Za-z0-9_.:-]{2,120}$/
const CRON_LIKE_CHANNELS: ReadonlySet<string> = new Set<string>(['cron', 'task', 'taskboard'])

export const LEGACY_VERIFICATION_REQUEST_PREFIX = 'rdv-' as const
export const LEGACY_DELEGATE_LANE_MESSAGE_PREFIX = 'drl-' as const
export const LEGACY_DELEGATE_OWNER_PREFIX = 'delegate-remote:' as const
export const LEGACY_COMMISSION_PREFIX = 'commission-' as const
export const LEGACY_VERIFICATION_SESSION_PREFIX = 'agent:v4verify:' as const
export const VERIFICATION_REQUEST_LIKE_ALL = 'rdv-%' as const

interface SpanModeDefaults {
  readonly timelineBinding: ExecutionSpanTimelineBinding
  readonly billingScope: ExecutionSpanBillingScope
  readonly leasePolicy: ExecutionSpanLeasePolicy
}

const DEFAULTS_BY_DISPATCH_MODE: Readonly<Record<ExecutionSpanDispatchMode, SpanModeDefaults>> =
  Object.freeze({
    interactive_chat: { timelineBinding: 'anchored_visible', billingScope: 'user_turn', leasePolicy: 'standard' },
    delegate: { timelineBinding: 'headless_ephemeral', billingScope: 'user_turn', leasePolicy: 'extendable_headless' },
    roundtable_seat: { timelineBinding: 'sideband_board', billingScope: 'user_turn', leasePolicy: 'extendable_headless' },
    swarm_worker: { timelineBinding: 'sideband_board', billingScope: 'user_turn', leasePolicy: 'extendable_headless' },
    verification: { timelineBinding: 'headless_ephemeral', billingScope: 'verification_budget', leasePolicy: 'extendable_headless' },
    commissioning: { timelineBinding: 'headless_ephemeral', billingScope: 'system_exempt', leasePolicy: 'extendable_headless' },
    cron: { timelineBinding: 'headless_ephemeral', billingScope: 'user_turn', leasePolicy: 'standard' },
  })

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanStr(value: unknown, maxLen = 512): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) return null
  return trimmed
}

export function isExecutionSpanDispatchMode(value: unknown): value is ExecutionSpanDispatchMode {
  return typeof value === 'string' && DISPATCH_MODE_SET.has(value)
}

export function isExecutionSpanTimelineBinding(
  value: unknown,
): value is ExecutionSpanTimelineBinding {
  return typeof value === 'string' && TIMELINE_BINDING_SET.has(value)
}

export function isExecutionSpanBillingScope(value: unknown): value is ExecutionSpanBillingScope {
  return typeof value === 'string' && BILLING_SCOPE_SET.has(value)
}

export function isExecutionSpanLeasePolicy(value: unknown): value is ExecutionSpanLeasePolicy {
  return typeof value === 'string' && LEASE_POLICY_SET.has(value)
}

export function normalizeSlotGroupId(raw: unknown): string | undefined {
  const s = cleanStr(raw, 128)
  if (!s || !SLOT_GROUP_ID_RE.test(s)) return undefined
  return s
}

export function formatRoundtableSlotGroupId(roundtableId: string): string {
  const safe = roundtableId.trim().replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 96) || 'default'
  return `sg-rt-${safe}`
}

export function defaultsForDispatchMode(mode: ExecutionSpanDispatchMode): SpanModeDefaults {
  return DEFAULTS_BY_DISPATCH_MODE[mode]
}

export function buildVerificationRequestLikePattern(runId?: string | null): string {
  const cleaned = cleanStr(runId, 128)
  if (!cleaned) return VERIFICATION_REQUEST_LIKE_ALL
  return `${LEGACY_VERIFICATION_REQUEST_PREFIX}${cleaned}-%`
}

/**
 * Extracts `<runId>` from legacy `rdv-<runId>-<turnSuffix>` billing/request IDs.
 * Supports UUID runIds (`rdv-11111111-1111-4111-8111-111111111111-g1-1`) and compact runIds.
 */
export function extractVerificationRunId(raw: string | null | undefined): string | null {
  const s = cleanStr(raw, 256)
  if (!s || !s.startsWith(LEGACY_VERIFICATION_REQUEST_PREFIX)) return null
  const rest = s.slice(LEGACY_VERIFICATION_REQUEST_PREFIX.length)
  if (rest.length === 0) return null
  const uuidPrefix = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-|$)/i.exec(
    rest,
  )
  if (uuidPrefix?.[1]) return uuidPrefix[1]
  const sep = rest.indexOf('-')
  return sep > 0 ? rest.slice(0, sep) : rest
}

function readHeaderString(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | null | undefined,
  headerLower: string,
): string | null {
  if (!headers) return null
  const direct = headers[headerLower]
  const raw =
    direct !== undefined
      ? direct
      : Object.entries(headers).find(([k]) => k.toLowerCase() === headerLower)?.[1]
  if (typeof raw === 'string') return cleanStr(raw, 4096)
  if (Array.isArray(raw) && typeof raw[0] === 'string') return cleanStr(raw[0], 4096)
  return null
}

export function encodeExecutionSpanHeader(span: ExecutionSpanDescriptor): string {
  return JSON.stringify({
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    rootTurnId: span.rootTurnId,
    dispatchMode: span.dispatchMode,
    timelineBinding: span.timelineBinding,
    billingScope: span.billingScope,
    leasePolicy: span.leasePolicy,
    ...(span.slotGroupId ? { slotGroupId: span.slotGroupId } : {}),
  })
}

export function decodeExecutionSpanHeader(
  raw: string | readonly string[] | undefined,
): Partial<ExecutionSpanDescriptor> | null {
  const str = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : undefined
  const cleaned = cleanStr(str, 4096)
  if (!cleaned) return null
  try {
    const parsed: unknown = JSON.parse(cleaned)
    return parsePartialExplicitSpan(parsed)
  } catch {
    return null
  }
}

function parsePartialExplicitSpan(raw: unknown): Partial<ExecutionSpanDescriptor> | null {
  if (!isPlainRecord(raw)) return null
  if (!isExecutionSpanDispatchMode(raw.dispatchMode)) return null
  const spanId = cleanStr(raw.spanId, 256)
  const parentSpanId =
    raw.parentSpanId === null ? null : cleanStr(raw.parentSpanId, 256) ?? undefined
  const rootTurnId = cleanStr(raw.rootTurnId, 256)
  const slotGroupId = normalizeSlotGroupId(raw.slotGroupId)
  return {
    dispatchMode: raw.dispatchMode,
    ...(spanId ? { spanId } : {}),
    ...(parentSpanId !== undefined ? { parentSpanId } : {}),
    ...(rootTurnId ? { rootTurnId } : {}),
    ...(isExecutionSpanTimelineBinding(raw.timelineBinding)
      ? { timelineBinding: raw.timelineBinding }
      : {}),
    ...(isExecutionSpanBillingScope(raw.billingScope) ? { billingScope: raw.billingScope } : {}),
    ...(isExecutionSpanLeasePolicy(raw.leasePolicy) ? { leasePolicy: raw.leasePolicy } : {}),
    ...(slotGroupId ? { slotGroupId } : {}),
  }
}

export function extractExecutionSpanFromShutdownCtx(
  shutdownCtx: unknown,
): Partial<ExecutionSpanDescriptor> | null {
  if (!isPlainRecord(shutdownCtx)) return null
  return parsePartialExplicitSpan(shutdownCtx[EXECUTION_SPAN_SHUTDOWN_CTX_KEY])
}

export function embedExecutionSpanInShutdownCtx(
  existingShutdownCtx: unknown,
  span: ExecutionSpanDescriptor,
): Record<string, unknown> {
  const base = isPlainRecord(existingShutdownCtx) ? { ...existingShutdownCtx } : {}
  base[EXECUTION_SPAN_SHUTDOWN_CTX_KEY] = {
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    rootTurnId: span.rootTurnId,
    dispatchMode: span.dispatchMode,
    timelineBinding: span.timelineBinding,
    billingScope: span.billingScope,
    leasePolicy: span.leasePolicy,
    ...(span.slotGroupId ? { slotGroupId: span.slotGroupId } : {}),
  }
  return base
}

function extractExplicitSpanCandidate(
  input: ResolveExecutionSpanInput,
): Partial<ExecutionSpanDescriptor> | null {
  if (input.trustExplicit === false) return null
  const fromExplicit = parsePartialExplicitSpan(input.explicit)
  if (fromExplicit) return fromExplicit
  const fromShutdown = extractExecutionSpanFromShutdownCtx(input.shutdownCtx)
  if (fromShutdown) return fromShutdown
  if (isPlainRecord(input.manifest)) {
    const fromManifest = parsePartialExplicitSpan(input.manifest[EXECUTION_SPAN_SHUTDOWN_CTX_KEY])
    if (fromManifest) return fromManifest
  }
  const headerJson = readHeaderString(input.headers, EXECUTION_SPAN_HEADER)
  if (headerJson) {
    const fromHeader = decodeExecutionSpanHeader(headerJson)
    if (fromHeader) return fromHeader
  }
  return null
}

function resolveCoherentBillingScope(
  dispatchMode: ExecutionSpanDispatchMode,
  explicitScope: ExecutionSpanBillingScope | undefined,
): ExecutionSpanBillingScope {
  const expected = defaultsForDispatchMode(dispatchMode).billingScope
  if (!explicitScope) return expected
  if (explicitScope === 'verification_budget' && dispatchMode !== 'verification') return expected
  if (explicitScope === 'system_exempt' && dispatchMode !== 'commissioning') return expected
  if (
    (dispatchMode === 'verification' || dispatchMode === 'commissioning') &&
    explicitScope !== expected
  ) {
    return expected
  }
  return explicitScope
}

function classifySessionKeyMode(sessionKey: string): ExecutionSpanDispatchMode | null {
  if (
    sessionKey.startsWith(LEGACY_VERIFICATION_SESSION_PREFIX) ||
    sessionKey.startsWith('agent:main:v4v:') ||
    sessionKey.startsWith('remote-driver-verify:')
  ) {
    return 'verification'
  }
  if (
    sessionKey.startsWith('agent:main:webchat:dm:commission_') ||
    sessionKey.includes(':webchat:dm:commission_')
  ) {
    return 'commissioning'
  }
  if (REMOTE_DRIVER_CHILD_SESSION_KEY_RE.test(sessionKey)) {
    const parts = sessionKey.split(':')
    if (parts[2] === 'swarm') return 'swarm_worker'
    if (parts[2] === 'delegate' && parts[3] === 'roundtable') return 'roundtable_seat'
    return 'delegate'
  }
  if (!sessionKey.startsWith('agent:')) return null
  try {
    const parsed = parseSessionKey(sessionKey)
    if (parsed.channel === 'swarm') return 'swarm_worker'
    if (parsed.channel === 'roundtable') return 'roundtable_seat'
    if (parsed.channel === 'delegate') return 'delegate'
    if (parsed.channel && CRON_LIKE_CHANNELS.has(parsed.channel)) return 'cron'
    return null
  } catch {
    const parts = sessionKey.split(':')
    const kind = parts[2] ?? ''
    if (kind === 'swarm') return 'swarm_worker'
    if (kind === 'roundtable') return 'roundtable_seat'
    if (kind === 'delegate') {
      return parts[3] === 'roundtable' ? 'roundtable_seat' : 'delegate'
    }
    if (CRON_LIKE_CHANNELS.has(kind)) return 'cron'
    return null
  }
}

function inferLegacyDispatchMode(input: ResolveExecutionSpanInput): ExecutionSpanDispatchMode {
  const reqId = cleanStr(input.billingRequestId) ?? cleanStr(input.requestId)
  const msgId = cleanStr(input.clientMessageId)
  const owner = cleanStr(input.ownerId)
  const challenge = cleanStr(input.connectionChallenge)
  const session = cleanStr(input.sessionKey) ?? cleanStr(input.sessionId)

  if (
    reqId?.startsWith(LEGACY_VERIFICATION_REQUEST_PREFIX) ||
    msgId?.startsWith(LEGACY_VERIFICATION_REQUEST_PREFIX)
  ) {
    return 'verification'
  }
  if (session) {
    const sessionMode = classifySessionKeyMode(session)
    if (sessionMode === 'verification' || sessionMode === 'commissioning') {
      return sessionMode
    }
  }
  if (
    owner?.startsWith(LEGACY_COMMISSION_PREFIX) ||
    reqId?.startsWith(LEGACY_COMMISSION_PREFIX) ||
    msgId?.startsWith(LEGACY_COMMISSION_PREFIX) ||
    challenge?.startsWith(LEGACY_COMMISSION_PREFIX)
  ) {
    return 'commissioning'
  }
  if (session) {
    const sessionMode = classifySessionKeyMode(session)
    if (sessionMode) return sessionMode
  }
  if (
    input.billingAttributionMode === 'delegate' ||
    owner?.startsWith(LEGACY_DELEGATE_OWNER_PREFIX) ||
    msgId?.startsWith(LEGACY_DELEGATE_LANE_MESSAGE_PREFIX) ||
    challenge?.startsWith(LEGACY_DELEGATE_LANE_MESSAGE_PREFIX)
  ) {
    return 'delegate'
  }
  return 'interactive_chat'
}

function resolveManifestSlotGroupId(manifest: unknown): string | undefined {
  if (!isPlainRecord(manifest)) return undefined
  return normalizeSlotGroupId(manifest.slotGroupId)
}

export function resolveExecutionSpan(input: ResolveExecutionSpanInput): ResolvedExecutionSpan {
  const allowUntrustedHints = input.trustExplicit !== false
  const explicit = extractExplicitSpanCandidate(input)
  const dispatchMode = explicit?.dispatchMode ?? inferLegacyDispatchMode(input)
  const defaults = defaultsForDispatchMode(dispatchMode)

  const fallbackSpanId =
    cleanStr(input.spanId, 256) ??
    cleanStr(input.dispatchId, 256) ??
    cleanStr(input.clientMessageId, 256) ??
    cleanStr(input.billingRequestId, 256) ??
    cleanStr(input.requestId, 256) ??
    cleanStr(input.sessionKey, 256) ??
    cleanStr(input.sessionId, 256) ??
    'span-anonymous'

  const spanId = explicit?.spanId ?? fallbackSpanId
  const parentSpanId =
    explicit?.parentSpanId !== undefined
      ? explicit.parentSpanId
      : (cleanStr(input.parentSpanId, 256) ?? cleanStr(input.parentTurnKey, 256) ?? null)

  const headerRootTurn = allowUntrustedHints
    ? readHeaderString(input.headers, EXECUTION_SPAN_ROOT_TURN_HEADER)
    : null
  const rootTurnId =
    explicit?.rootTurnId ??
    cleanStr(input.rootTurnId, 256) ??
    headerRootTurn ??
    cleanStr(input.parentTurnKey, 256) ??
    cleanStr(input.turnKey, 256) ??
    spanId

  const headerSlotGroup = allowUntrustedHints
    ? normalizeSlotGroupId(readHeaderString(input.headers, EXECUTION_SPAN_SLOT_GROUP_HEADER))
    : undefined
  const slotGroupId =
    explicit?.slotGroupId ??
    normalizeSlotGroupId(input.slotGroupId) ??
    headerSlotGroup ??
    (allowUntrustedHints ? resolveManifestSlotGroupId(input.manifest) : undefined)

  const reqCandidate =
    cleanStr(input.billingRequestId) ?? cleanStr(input.requestId) ?? cleanStr(input.clientMessageId)
  const verificationRunId =
    dispatchMode === 'verification'
      ? (extractVerificationRunId(reqCandidate) ?? undefined)
      : undefined

  return Object.freeze({
    spanId,
    parentSpanId,
    rootTurnId,
    dispatchMode,
    timelineBinding: explicit?.timelineBinding ?? defaults.timelineBinding,
    billingScope: resolveCoherentBillingScope(dispatchMode, explicit?.billingScope),
    leasePolicy: explicit?.leasePolicy ?? defaults.leasePolicy,
    ...(slotGroupId ? { slotGroupId } : {}),
    source: explicit ? 'explicit' : 'legacy_inferred',
    ...(verificationRunId ? { verificationRunId } : {}),
  })
}

function isExecutionSpanDescriptor(
  value: ExecutionSpanDescriptor | ResolveExecutionSpanInput,
): value is ExecutionSpanDescriptor {
  return (
    'dispatchMode' in value &&
    isExecutionSpanDispatchMode(value.dispatchMode) &&
    'timelineBinding' in value &&
    isExecutionSpanTimelineBinding(value.timelineBinding) &&
    'billingScope' in value &&
    isExecutionSpanBillingScope(value.billingScope) &&
    'leasePolicy' in value &&
    isExecutionSpanLeasePolicy(value.leasePolicy)
  )
}

export function isHeadlessExecutionSpan(
  spanOrInput: ExecutionSpanDescriptor | ResolveExecutionSpanInput,
): boolean {
  const span = isExecutionSpanDescriptor(spanOrInput)
    ? spanOrInput
    : resolveExecutionSpan(spanOrInput)
  return span.timelineBinding !== 'anchored_visible'
}

export function shouldAutoPromoteHeadlessDispatch(
  spanOrInput: ExecutionSpanDescriptor | ResolveExecutionSpanInput,
): boolean {
  const span = isExecutionSpanDescriptor(spanOrInput)
    ? spanOrInput
    : resolveExecutionSpan(spanOrInput)
  return span.dispatchMode !== 'interactive_chat' && span.dispatchMode !== 'cron'
}

export function hasExtendableHeadlessLease(
  spanOrInput: ExecutionSpanDescriptor | ResolveExecutionSpanInput,
): boolean {
  const span = isExecutionSpanDescriptor(spanOrInput)
    ? spanOrInput
    : resolveExecutionSpan(spanOrInput)
  return span.leasePolicy === 'extendable_headless'
}

// ── Parent-Child Slot Yield & RootTurn Cancellation Coordinator (P1-1B) ──

export interface SlotYieldParentInit {
  readonly parentSpanId: string
  readonly rootTurnId: string
  readonly sessionKey: string
  readonly slotGroupId: string
}

export interface SlotYieldSnapshot {
  readonly parentSpanId: string
  readonly rootTurnId: string
  readonly sessionKey: string
  readonly slotGroupId: string
  readonly generation?: number
  readonly parentSpanYielded: boolean
  readonly activeYieldDepth: number
  readonly activeChildSpanIds: readonly string[]
  readonly cancelled: boolean
  readonly cancelReason?: string
}

export interface ChildSlotResolution {
  readonly slotGroupId: string
  readonly parentSpanId: string
  readonly rootTurnId: string
  readonly parentSpanYielded: boolean
  readonly cancelled: boolean
  readonly cancelReason?: string
}

export interface SlotYieldLease {
  readonly slotGroupId: string
  readonly rootTurnId: string
  readonly parentSpanId: string
  release(): void
}

const MAX_CANCELLED_ROOT_TURNS = 512

interface MutableParentSlotEntry {
  parentSpanId: string
  rootTurnId: string
  sessionKey: string
  slotGroupId: string
  generation: number
  activeYieldDepth: number
  cancelled: boolean
  cancelReason?: string
  readonly childCancelCallbacks: Map<string, (reason: string) => void>
}

export class SlotYieldCoordinator {
  private readonly bySessionKey = new Map<string, MutableParentSlotEntry>()
  private readonly bySlotGroupId = new Map<string, MutableParentSlotEntry>()
  private readonly byRootTurnId = new Map<string, Set<MutableParentSlotEntry>>()
  private readonly cancelledRootTurns = new Map<string, string>()

  registerParentSpan(init: SlotYieldParentInit): SlotYieldSnapshot {
    const entry = this.upsertEntry(init)
    return this.snapshotEntry(entry)
  }

  beginParentYield(init: SlotYieldParentInit): SlotYieldLease {
    const entry = this.upsertEntry(init)
    const leaseGen = entry.generation
    entry.activeYieldDepth += 1
    let released = false
    return {
      slotGroupId: entry.slotGroupId,
      rootTurnId: entry.rootTurnId,
      parentSpanId: entry.parentSpanId,
      release: () => {
        if (released) return
        released = true
        if (entry.generation === leaseGen && entry.activeYieldDepth > 0) {
          entry.activeYieldDepth -= 1
        }
      },
    }
  }

  isRootTurnCancelled(rootTurnId: string | null | undefined): boolean {
    return this.getRootTurnCancelReason(rootTurnId) !== undefined
  }

  getRootTurnCancelReason(rootTurnId: string | null | undefined): string | undefined {
    const cleaned = cleanStr(rootTurnId, 256)
    if (!cleaned) return undefined
    const recorded = this.cancelledRootTurns.get(cleaned)
    if (recorded !== undefined) return recorded
    const set = this.byRootTurnId.get(cleaned)
    if (!set) return undefined
    for (const entry of set) {
      if (entry.cancelled) return entry.cancelReason ?? 'root_turn_cancelled'
    }
    return undefined
  }

  getSnapshotBySessionKey(sessionKey: string): SlotYieldSnapshot | null {
    const entry = this.bySessionKey.get(sessionKey)
    return entry ? this.snapshotEntry(entry) : null
  }

  getSnapshotBySlotGroupId(slotGroupId: string): SlotYieldSnapshot | null {
    const entry = this.bySlotGroupId.get(slotGroupId)
    return entry ? this.snapshotEntry(entry) : null
  }

  resolveChildSlotContext(query: {
    readonly parentSessionKey?: string | null
    readonly slotGroupId?: string | null
  }): ChildSlotResolution | null {
    const entry =
      (query.slotGroupId ? this.bySlotGroupId.get(query.slotGroupId) : undefined) ??
      (query.parentSessionKey ? this.bySessionKey.get(query.parentSessionKey) : undefined)
    if (!entry) return null
    return Object.freeze({
      slotGroupId: entry.slotGroupId,
      parentSpanId: entry.parentSpanId,
      rootTurnId: entry.rootTurnId,
      parentSpanYielded: entry.activeYieldDepth > 0,
      cancelled: entry.cancelled,
      ...(entry.cancelReason ? { cancelReason: entry.cancelReason } : {}),
    })
  }

  attachChildSpan(args: {
    readonly childSpanId: string
    readonly parentSessionKey?: string | null
    readonly slotGroupId?: string | null
    readonly rootTurnId?: string | null
    readonly onCancel: (reason: string) => void
  }): () => void {
    const explicitCancelReason = this.getRootTurnCancelReason(args.rootTurnId)
    if (explicitCancelReason !== undefined) {
      args.onCancel(explicitCancelReason)
      return () => {}
    }
    const entry = this.locateEntry(args)
    if (!entry) return () => {}
    if (args.rootTurnId && entry.rootTurnId !== args.rootTurnId) {
      args.onCancel('root_turn_superseded')
      return () => {}
    }
    if (entry.cancelled) {
      args.onCancel(entry.cancelReason ?? 'root_turn_cancelled')
      return () => {}
    }
    entry.childCancelCallbacks.set(args.childSpanId, args.onCancel)
    return () => {
      if (entry.childCancelCallbacks.get(args.childSpanId) === args.onCancel) {
        entry.childCancelCallbacks.delete(args.childSpanId)
      }
    }
  }

  cancelRootTurn(rootTurnId: string, reason = 'root_turn_cancelled'): number {
    const cleaned = cleanStr(rootTurnId, 256)
    if (cleaned) {
      this.cancelledRootTurns.delete(cleaned)
      this.cancelledRootTurns.set(cleaned, reason)
      while (this.cancelledRootTurns.size > MAX_CANCELLED_ROOT_TURNS) {
        const oldest = this.cancelledRootTurns.keys().next().value
        if (oldest === undefined) break
        this.cancelledRootTurns.delete(oldest)
      }
    }
    const set = this.byRootTurnId.get(rootTurnId)
    if (!set || set.size === 0) return 0
    let notified = 0
    for (const entry of set) {
      entry.cancelled = true
      entry.cancelReason = reason
      const callbacks = [...entry.childCancelCallbacks.values()]
      entry.childCancelCallbacks.clear()
      for (const cb of callbacks) {
        notified += 1
        cb(reason)
      }
    }
    return notified
  }

  clearParentSpan(sessionKey: string): void {
    const entry = this.bySessionKey.get(sessionKey)
    if (!entry) return
    this.bySessionKey.delete(entry.sessionKey)
    if (this.bySlotGroupId.get(entry.slotGroupId) === entry) {
      this.bySlotGroupId.delete(entry.slotGroupId)
    }
    const rootSet = this.byRootTurnId.get(entry.rootTurnId)
    if (rootSet) {
      rootSet.delete(entry)
      if (rootSet.size === 0) this.byRootTurnId.delete(entry.rootTurnId)
    }
  }

  private locateEntry(args: {
    readonly parentSessionKey?: string | null
    readonly slotGroupId?: string | null
    readonly rootTurnId?: string | null
  }): MutableParentSlotEntry | undefined {
    if (args.slotGroupId) {
      const byGroup = this.bySlotGroupId.get(args.slotGroupId)
      if (byGroup) return byGroup
    }
    if (args.parentSessionKey) {
      const bySession = this.bySessionKey.get(args.parentSessionKey)
      if (bySession) return bySession
    }
    if (args.rootTurnId) {
      const set = this.byRootTurnId.get(args.rootTurnId)
      if (set) {
        const first = set.values().next()
        if (!first.done) return first.value
      }
    }
    return undefined
  }

  private upsertEntry(init: SlotYieldParentInit): MutableParentSlotEntry {
    const existing = this.bySessionKey.get(init.sessionKey)
    if (existing) {
      if (existing.slotGroupId !== init.slotGroupId) {
        this.bySlotGroupId.delete(existing.slotGroupId)
        existing.slotGroupId = init.slotGroupId
        this.bySlotGroupId.set(init.slotGroupId, existing)
      }
      if (existing.rootTurnId !== init.rootTurnId) {
        const prevRoot = this.byRootTurnId.get(existing.rootTurnId)
        prevRoot?.delete(existing)
        if (prevRoot && prevRoot.size === 0) this.byRootTurnId.delete(existing.rootTurnId)
        existing.generation += 1
        existing.rootTurnId = init.rootTurnId
        existing.activeYieldDepth = 0
        existing.cancelled = false
        existing.cancelReason = undefined
        existing.childCancelCallbacks.clear()
        this.indexByRootTurn(existing)
      }
      existing.parentSpanId = init.parentSpanId
      return existing
    }
    const created: MutableParentSlotEntry = {
      parentSpanId: init.parentSpanId,
      rootTurnId: init.rootTurnId,
      sessionKey: init.sessionKey,
      slotGroupId: init.slotGroupId,
      generation: 1,
      activeYieldDepth: 0,
      cancelled: false,
      childCancelCallbacks: new Map(),
    }
    this.bySessionKey.set(created.sessionKey, created)
    this.bySlotGroupId.set(created.slotGroupId, created)
    this.indexByRootTurn(created)
    return created
  }

  private indexByRootTurn(entry: MutableParentSlotEntry): void {
    let set = this.byRootTurnId.get(entry.rootTurnId)
    if (!set) {
      set = new Set()
      this.byRootTurnId.set(entry.rootTurnId, set)
    }
    set.add(entry)
  }

  private snapshotEntry(entry: MutableParentSlotEntry): SlotYieldSnapshot {
    return Object.freeze({
      parentSpanId: entry.parentSpanId,
      rootTurnId: entry.rootTurnId,
      sessionKey: entry.sessionKey,
      slotGroupId: entry.slotGroupId,
      generation: entry.generation,
      parentSpanYielded: entry.activeYieldDepth > 0,
      activeYieldDepth: entry.activeYieldDepth,
      activeChildSpanIds: Object.freeze([...entry.childCancelCallbacks.keys()]),
      cancelled: entry.cancelled,
      ...(entry.cancelReason ? { cancelReason: entry.cancelReason } : {}),
    })
  }
}

const defaultSlotYieldCoordinator = new SlotYieldCoordinator()

export function getDefaultSlotYieldCoordinator(): SlotYieldCoordinator {
  return defaultSlotYieldCoordinator
}

// ── Orthogonal EngineStateCapsule Resume Token Codec (OCV5-1185 P1-2A) ──

export const LEGACY_REMOTE_V4_RESUME_PREFIX = 'remotev4:' as const
export const ORTHOGONAL_CAPSULE_RESUME_PREFIX = 'orthocapsule:' as const

const RESUME_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const RESUME_HEX64_RE = /^[a-f0-9]{64}$/i
const PURE_NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export interface ParsedOrthogonalResumeToken {
  readonly kind: 'orthogonal' | 'legacy_bound'
  readonly nativeSessionId: string
  readonly capsuleDigest: string | null
  readonly legacyOperationId: string | null
}

/**
 * Formats a credential-decoupled orthogonal resume token pairing a 64-hex `capsuleDigest`
 * with a pure `nativeSessionId` (zero `operationId` or `profileId` coupling).
 */
export function formatOrthogonalCapsuleToken(
  capsuleDigest: string,
  nativeSessionId: string,
): string {
  if (!RESUME_HEX64_RE.test(capsuleDigest) || !PURE_NATIVE_SESSION_ID_RE.test(nativeSessionId)) {
    throw new Error('ORTHOGONAL_CAPSULE_TOKEN_INVALID')
  }
  return `${ORTHOGONAL_CAPSULE_RESUME_PREFIX}${capsuleDigest.toLowerCase()}:${nativeSessionId}`
}

/**
 * Parses either:
 *   1. Pure `nativeSessionId` (`kind: 'orthogonal'`, `legacyOperationId: null`)
 *   2. `orthocapsule:<64hexDigest>:<nativeSessionId>` (`kind: 'orthogonal'`, `capsuleDigest`)
 *   3. Legacy `remotev4:<uuidOperationId>:<nativeSessionId>` (`kind: 'legacy_bound'`, `legacyOperationId`)
 * Returns `null` on empty or malformed strings (including path traversal or truncated prefixes).
 */
export function parseOrthogonalResumeToken(
  raw: string | null | undefined,
): ParsedOrthogonalResumeToken | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  if (raw.startsWith(LEGACY_REMOTE_V4_RESUME_PREFIX)) {
    const rest = raw.slice(LEGACY_REMOTE_V4_RESUME_PREFIX.length)
    const sep = rest.indexOf(':')
    if (sep !== 36) return null
    const opId = rest.slice(0, 36)
    const nativeId = rest.slice(37)
    if (!RESUME_UUID_RE.test(opId) || !PURE_NATIVE_SESSION_ID_RE.test(nativeId)) return null
    return Object.freeze({
      kind: 'legacy_bound',
      nativeSessionId: nativeId,
      capsuleDigest: null,
      legacyOperationId: opId.toLowerCase(),
    })
  }
  if (raw.startsWith(ORTHOGONAL_CAPSULE_RESUME_PREFIX)) {
    const rest = raw.slice(ORTHOGONAL_CAPSULE_RESUME_PREFIX.length)
    const sep = rest.indexOf(':')
    if (sep !== 64) return null
    const digest = rest.slice(0, 64)
    const nativeId = rest.slice(65)
    if (!RESUME_HEX64_RE.test(digest) || !PURE_NATIVE_SESSION_ID_RE.test(nativeId)) return null
    return Object.freeze({
      kind: 'orthogonal',
      nativeSessionId: nativeId,
      capsuleDigest: digest.toLowerCase(),
      legacyOperationId: null,
    })
  }
  if (!PURE_NATIVE_SESSION_ID_RE.test(raw)) return null
  return Object.freeze({
    kind: 'orthogonal',
    nativeSessionId: raw,
    capsuleDigest: null,
    legacyOperationId: null,
  })
}
