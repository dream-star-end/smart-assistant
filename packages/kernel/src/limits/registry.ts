/**
 * LimitRegistry (OCP-01): single-authority declaration, resolution, and enforcement
 * of runtime limits across `@openclaude/kernel` and downstream packages.
 *
 * Pure module: zero external dependencies, zero `node:*` imports, zero I/O.
 * Every registered limit carries an explicit tier (`L0_physical` .. `L3_legacy_ttl`),
 * non-empty engineering rationale (rejecting bare empirical placeholders), hit behavior
 * (`onHit`), and optional context-derived capacity (`personal_admin` vs `commercial_tenant`,
 * host memory / CPU).
 */

export const LIMIT_TIERS = ['L0_physical', 'L1_protocol', 'L2_budget', 'L3_legacy_ttl'] as const

export type LimitTier = (typeof LIMIT_TIERS)[number]

export const LIMIT_ON_HIT_ACTIONS = [
  'artifact_ref',
  'backpressure',
  'fail_loud',
  'paginate',
  'truncate_with_ref',
] as const

export type LimitOnHit = (typeof LIMIT_ON_HIT_ACTIONS)[number]

export type LimitProfile = 'personal_admin' | 'commercial_tenant'

export interface LimitResolveContext {
  readonly profile?: LimitProfile
  readonly hostMemoryMb?: number
  readonly hostCpus?: number
}

export interface LimitDeclarationBase {
  readonly id: string
  readonly domain: string
  readonly tier: LimitTier
  readonly unit: string
  readonly rationale: string
  readonly onHit: LimitOnHit
  readonly owner: string
  readonly tunable?: boolean
  readonly expiresAfter?: string
}

export type LimitDeclaration = LimitDeclarationBase &
  (
    | { readonly value: number; readonly derive?: undefined }
    | { readonly derive: (ctx: LimitResolveContext) => number; readonly value?: undefined }
  )

export interface LimitHitEvent {
  readonly event: 'limit.hit'
  readonly limitId: string
  readonly domain: string
  readonly tier: LimitTier
  readonly unit: string
  readonly actual: number
  readonly cap: number
  readonly actionTaken: LimitOnHit
  readonly profile?: LimitProfile
  readonly timestamp: string
}

export interface LimitEnforceResult {
  readonly exceeded: boolean
  readonly limitId: string
  readonly tier: LimitTier
  readonly actual: number
  readonly cap: number
  readonly actionTaken: LimitOnHit | 'none'
}

export type LimitHitHandler = (event: LimitHitEvent) => void | Promise<void>

export interface CreateLimitRegistryOptions {
  readonly initial?: readonly LimitDeclaration[]
  readonly onLimitHit?: LimitHitHandler
  readonly now?: () => string
}

export interface LimitRegistry {
  register(decl: LimitDeclaration): LimitDeclaration
  registerMany(decls: readonly LimitDeclaration[]): void
  get(id: string): LimitDeclaration | undefined
  has(id: string): boolean
  list(): readonly LimitDeclaration[]
  resolve(id: string, ctx?: LimitResolveContext): number
  enforce(id: string, actual: number, ctx?: LimitResolveContext): LimitEnforceResult
}

export interface BoundedSliceExtra {
  readonly artifactRef?: string
  readonly nextCursor?: string
}

export interface BoundedSlice<T> {
  readonly items: readonly T[]
  readonly truncated: boolean
  readonly shown: number
  readonly total: number
  readonly limitId: string
  readonly artifactRef?: string
  readonly nextCursor?: string
}

const LIMIT_TIER_SET: ReadonlySet<string> = new Set(LIMIT_TIERS)
const LIMIT_ON_HIT_SET: ReadonlySet<string> = new Set(LIMIT_ON_HIT_ACTIONS)
const LIMIT_ID_RE = /^[a-z][a-z0-9_.-]{1,120}$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const BARE_EMPIRICAL_RATIONALE_RE =
  /^(?:经验值|默认经验值|经验|拍脑袋|待定|默认|todo|tbd|n\/a|none|empirical|rule of thumb|magic number)[.。!！\s]*$/i

/** Strict calendar YYYY-MM-DD validator (rejects rollovers like 2026-02-31). */
export function isValidIsoDate(dateStr: string): boolean {
  if (!ISO_DATE_RE.test(dateStr)) return false
  const ms = Date.parse(`${dateStr}T00:00:00Z`)
  if (!Number.isFinite(ms)) return false
  return new Date(ms).toISOString().slice(0, 10) === dateStr
}

function validateNonEmptyString(value: unknown, field: string, idLabel: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`Limit "${idLabel}": ${field} must be a non-empty string`)
  }
  return value.trim()
}

function validateDeclaration(decl: LimitDeclaration): LimitDeclaration {
  if (!decl || typeof decl !== 'object') {
    throw new TypeError('Limit declaration must be an object')
  }
  const id = typeof decl.id === 'string' ? decl.id.trim() : ''
  if (!LIMIT_ID_RE.test(id)) {
    throw new TypeError(
      `Invalid limit id ${JSON.stringify(decl.id)}: must match ${LIMIT_ID_RE.source}`,
    )
  }
  validateNonEmptyString(decl.domain, 'domain', id)
  validateNonEmptyString(decl.unit, 'unit', id)
  validateNonEmptyString(decl.owner, 'owner', id)

  const rationale = validateNonEmptyString(decl.rationale, 'rationale', id)
  if (BARE_EMPIRICAL_RATIONALE_RE.test(rationale)) {
    throw new TypeError(
      `Limit "${id}": rationale must explain physical/protocol/budget constraint, not a bare empirical placeholder (${JSON.stringify(rationale)})`,
    )
  }

  if (!LIMIT_TIER_SET.has(decl.tier)) {
    throw new TypeError(`Limit "${id}": unknown tier ${JSON.stringify(decl.tier)}`)
  }
  if (!LIMIT_ON_HIT_SET.has(decl.onHit)) {
    throw new TypeError(`Limit "${id}": unknown onHit action ${JSON.stringify(decl.onHit)}`)
  }

  if (decl.tier === 'L3_legacy_ttl') {
    if (typeof decl.expiresAfter !== 'string' || !isValidIsoDate(decl.expiresAfter)) {
      throw new TypeError(
        `Limit "${id}": L3_legacy_ttl limits require a valid YYYY-MM-DD expiresAfter date`,
      )
    }
  } else if (decl.expiresAfter !== undefined && !isValidIsoDate(decl.expiresAfter)) {
    throw new TypeError(
      `Limit "${id}": expiresAfter must be a valid YYYY-MM-DD date (got ${JSON.stringify(decl.expiresAfter)})`,
    )
  }

  const hasValue = decl.value !== undefined
  const hasDerive = decl.derive !== undefined
  if (hasValue === hasDerive) {
    throw new TypeError(`Limit "${id}": must specify exactly one of "value" or "derive"`)
  }
  if (hasValue) {
    if (typeof decl.value !== 'number' || !Number.isFinite(decl.value) || decl.value < 0) {
      throw new RangeError(
        `Limit "${id}": value must be a finite non-negative number (got ${String(decl.value)})`,
      )
    }
  } else if (typeof decl.derive !== 'function') {
    throw new TypeError(`Limit "${id}": derive must be a function`)
  }

  return Object.freeze({ ...decl, id })
}

function emitLimitHitAsync(handler: LimitHitHandler | undefined, event: LimitHitEvent): void {
  if (!handler) return
  queueMicrotask(() => {
    try {
      const result = handler(event)
      if (result && typeof (result as Promise<void>).catch === 'function') {
        ;(result as Promise<void>).catch(() => {
          // Asynchronous hook failures must not surface as unhandled rejections
        })
      }
    } catch {
      // Synchronous hook failures must never break caller hot paths
    }
  })
}

export function createLimitRegistry(options: CreateLimitRegistryOptions = {}): LimitRegistry {
  const store = new Map<string, LimitDeclaration>()
  const onLimitHit = options.onLimitHit
  const now = options.now ?? (() => new Date().toISOString())

  const register = (decl: LimitDeclaration): LimitDeclaration => {
    const validated = validateDeclaration(decl)
    if (store.has(validated.id)) {
      throw new Error(`Limit "${validated.id}" is already registered`)
    }
    store.set(validated.id, validated)
    return validated
  }

  const registerMany = (decls: readonly LimitDeclaration[]): void => {
    for (const decl of decls) {
      register(decl)
    }
  }

  const resolve = (id: string, ctx: LimitResolveContext = {}): number => {
    const decl = store.get(id)
    if (!decl) {
      throw new Error(`Unknown limit "${id}"`)
    }
    const cap = decl.derive ? decl.derive(ctx) : decl.value
    if (typeof cap !== 'number' || !Number.isFinite(cap) || cap < 0) {
      throw new RangeError(
        `Limit "${id}" resolved to invalid cap ${String(cap)} (expected finite non-negative number)`,
      )
    }
    return cap
  }

  const enforce = (
    id: string,
    actual: number,
    ctx: LimitResolveContext = {},
  ): LimitEnforceResult => {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || actual < 0) {
      throw new RangeError(
        `Limit "${id}": actual must be a finite non-negative number (got ${String(actual)})`,
      )
    }
    const decl = store.get(id)
    if (!decl) {
      throw new Error(`Unknown limit "${id}"`)
    }
    const cap = resolve(id, ctx)
    const exceeded = actual > cap
    const actionTaken: LimitOnHit | 'none' = exceeded ? decl.onHit : 'none'
    if (exceeded) {
      emitLimitHitAsync(onLimitHit, {
        event: 'limit.hit',
        limitId: decl.id,
        domain: decl.domain,
        tier: decl.tier,
        unit: decl.unit,
        actual,
        cap,
        actionTaken: decl.onHit,
        ...(ctx.profile !== undefined ? { profile: ctx.profile } : {}),
        timestamp: now(),
      })
    }
    return {
      exceeded,
      limitId: decl.id,
      tier: decl.tier,
      actual,
      cap,
      actionTaken,
    }
  }

  if (options.initial) {
    registerMany(options.initial)
  }

  return {
    register,
    registerMany,
    get: (id) => store.get(id),
    has: (id) => store.has(id),
    list: () => [...store.values()],
    resolve,
    enforce,
  }
}

/**
 * Anti-silent-truncation helper (OCP-01): bounds a collection using a registered
 * limit, triggers `limit.hit` via `registry.enforce` on overflow, and always returns
 * explicit truncation metadata (`truncated`, `shown`, `total`, `limitId`, optional
 * `artifactRef` / `nextCursor`).
 */
export function buildBoundedSlice<T>(
  items: readonly T[],
  limitId: string,
  registry: LimitRegistry,
  ctx: LimitResolveContext = {},
  extra?: BoundedSliceExtra,
): BoundedSlice<T> {
  const total = items.length
  const decision = registry.enforce(limitId, total, ctx)
  const cap = Math.floor(decision.cap)
  const truncated = decision.exceeded
  const sliced = truncated ? items.slice(0, cap) : items.slice()
  return {
    items: sliced,
    truncated,
    shown: sliced.length,
    total,
    limitId,
    ...(extra?.artifactRef !== undefined ? { artifactRef: extra.artifactRef } : {}),
    ...(extra?.nextCursor !== undefined ? { nextCursor: extra.nextCursor } : {}),
  }
}

/**
 * First-wave built-in kernel limits registered under OCP-01.
 * Pure declarations with zero external I/O.
 */
export const DEFAULT_KERNEL_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: 'kernel.output.inline_max_chars',
    domain: 'kernel.output',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Keep inline WS stream frames within payload frame budget while offloading larger outputs to artifactRef',
    onHit: 'artifact_ref',
    owner: 'kernel',
    tunable: true,
    derive: (ctx: LimitResolveContext) => (ctx.profile === 'personal_admin' ? 32_768 : 16_384),
  }),
  Object.freeze({
    id: 'kernel.output.list_page_max_items',
    domain: 'kernel.output',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Bound single-page list responses to prevent client main-thread stall and require explicit cursor pagination',
    onHit: 'paginate',
    owner: 'kernel',
    tunable: true,
    value: 200,
  }),
  Object.freeze({
    id: 'kernel.graph.max_depth',
    domain: 'kernel.graph',
    tier: 'L1_protocol',
    unit: 'hops',
    rationale:
      'Prevent cyclic or runaway nested agent graph recursion while preserving deep personal workflows',
    onHit: 'fail_loud',
    owner: 'kernel',
    tunable: true,
    derive: (ctx: LimitResolveContext) => (ctx.profile === 'personal_admin' ? 16 : 8),
  }),
  Object.freeze({
    id: 'kernel.rollback.warm_slot_retention',
    domain: 'kernel.deploy',
    tier: 'L0_physical',
    unit: 'slots',
    rationale:
      'Retain immutable warm release slots within host memory and disk headroom for sub-second rollback',
    onHit: 'backpressure',
    owner: 'platform-ops',
    tunable: false,
    derive: (ctx: LimitResolveContext) => {
      const memMb = ctx.hostMemoryMb ?? 8192
      return Math.min(4, Math.max(2, Math.floor(memMb / 4096)))
    },
  }),
  Object.freeze({
    id: 'kernel.redact.max_nodes',
    domain: 'kernel.redact',
    tier: 'L2_budget',
    unit: 'nodes',
    rationale:
      'Cap structured log redaction traversal budget to bound per-line CPU time under adversarial payloads',
    onHit: 'truncate_with_ref',
    owner: 'kernel',
    tunable: true,
    value: 5000,
  }),
  Object.freeze({
    id: 'kernel.worker.max_concurrency',
    domain: 'kernel.runtime',
    tier: 'L0_physical',
    unit: 'workers',
    rationale:
      'Derive concurrent worker slot ceiling from host CPU count and isolation profile to avoid thrashing',
    onHit: 'backpressure',
    owner: 'kernel',
    tunable: true,
    derive: (ctx: LimitResolveContext) => {
      const cpus = Math.max(1, Math.floor(ctx.hostCpus ?? 4))
      const profileCap = ctx.profile === 'personal_admin' ? 32 : 8
      return Math.max(2, Math.min(profileCap, cpus * 2))
    },
  }),
])

export function createDefaultKernelLimitRegistry(
  options: Omit<CreateLimitRegistryOptions, 'initial'> = {},
): LimitRegistry {
  return createLimitRegistry({
    ...options,
    initial: DEFAULT_KERNEL_LIMITS,
  })
}
