/**
 * OCV5-902 P0-2 — Logical Model <-> Execution Pool Binding Synchronization & Resolution.
 *
 * Bridges authoritative `model_catalog` entries into `model_logical_pool_bindings` and
 * provides pure read-side resolution for selfhost V5 logical model selection:
 * - `validateExecutableBindingTuple`: single authoritative physical tuple validator
 *   for `(pool_kind, driver_id, canonical_model_id)`
 * - `deriveLogicalModelBindingsFromCatalog`: pure derivation from active/disabled catalog entries
 * - `loadCatalogBindingSourceEntriesFromDb`: reads active/disabled catalog rows from PG
 * - `syncLogicalModelPoolBindingsFromCatalog`: idempotent sync preserving admin overrides
 *   (including custom `canonical_model_id` & `priority`) while re-validating actual targets
 *   and unconditionally forcing `enabled = FALSE` for disabled/invalid catalog rows
 * - `resolveSelfhostLogicalModelPoolTarget`: fail-closed N01 logical-model -> pool/canonical resolver
 *   with catalog alias normalization, physical tuple validation, and active-session pool stickiness
 * - `selectPeekBindingCandidate`: synchronous side-effect-free peek helper sharing the same logic
 *
 * Module: accounts (L3, allow: identity, catalog).
 * Invariants: zero `process.env`, zero network I/O, zero `node:crypto`,
 * zero engine/provider literal comparisons (table-driven via `Record<AuthorityEngineKind, ...>`),
 * zero billing SQL.
 */
import {
  resolveLogicalModelId,
  type InferencePoolKind,
  type LogicalModelPoolBinding,
} from '@openclaude/protocol'
import {
  parseCapabilityProfile,
  type ModelCapabilityProfile,
  type ModelExecutionDescriptor,
  type ModelPlacement,
} from '../../billing/modelCatalog.js'
import type { BindingDiagnosticEntry } from '../../db/threeLayer/logicalModelBindingStore.js'
import type { PgLogicalModelBindingStore, PgQueryable } from '../../db/threeLayerStateStore.js'
import {
  type PoolTransitionRequirement,
  type ExecutableInferencePoolKind,
  type CatalogBindingSourceEntry,
  type CatalogBindingSourceInput,
  validateExecutableBindingTuple,
  deriveLogicalModelCapabilityFromCatalogEntry,
  type SyncLogicalModelBindingsOptions,
  type SyncLogicalModelBindingsResult,
  deriveLogicalModelBindingsFromCatalog,
} from './logicalModelBindingDerivation.js'
export {
  DEFAULT_LOCAL_POOL_PRIORITY,
  DEFAULT_REMOTE_POOL_PRIORITY,
  type ExecutableInferencePoolKind,
  type BindingTupleValidationFailureCode,
  type ValidateExecutableBindingTupleInput,
  type ValidateExecutableBindingTupleResult,
  type PoolTransitionRequirement,
  ENGINE_FAMILY_BY_AUTHORITY,
  type CatalogBindingSourceEntry,
  type DeriveLogicalModelBindingsOptions,
  type SyncLogicalModelBindingsOptions,
  type SyncLogicalModelBindingsResult,
  type CatalogBindingSourceInput,
  deriveLogicalModelCapabilityFromCatalogEntry,
  resolveBindingDriverIdForEngine,
  validateExecutableBindingTuple,
  deriveLogicalModelBindingsFromCatalog,
} from './logicalModelBindingDerivation.js'
import { applyBindingWrites, bindingTupleKey, type BindingWrite } from './logicalModelBindingWrites.js'

export type SelfhostLogicalModelResolutionFailureCode =
  | 'MODEL_POOL_BINDING_DISABLED'
  | 'MODEL_POOL_BINDING_UNAVAILABLE'
  | 'MODEL_POOL_BINDING_READ_FAILED'

export interface LogicalModelResolutionDiagnostics {
  readonly modelId: string
  readonly logicalModelId: string | null
  readonly poolKind: InferencePoolKind | null
  readonly catalogState: string | null
  readonly bindingEnabled: boolean | null
  readonly adminDisabled: boolean | null
  readonly reason: string
  readonly bindings?: readonly BindingDiagnosticEntry[]
}

const resolutionDiagnosticsByResult = new WeakMap<object, LogicalModelResolutionDiagnostics>()

function attachResolutionDiagnostics<T extends object>(
  result: T,
  diagnostics: LogicalModelResolutionDiagnostics,
): T {
  resolutionDiagnosticsByResult.set(result, Object.freeze(diagnostics))
  return result
}

export function getLogicalModelResolutionDiagnostics(
  result: unknown,
): LogicalModelResolutionDiagnostics | null {
  if (!result || typeof result !== 'object') return null
  return resolutionDiagnosticsByResult.get(result) ?? null
}

export type ResolveSelfhostLogicalModelPoolTargetResult =
  | {
      readonly ok: true
      readonly canonicalModelId: string
      readonly poolKind: InferencePoolKind
      readonly driverId?: string
      readonly logicalModelId: string
      readonly source:
        | 'legacy_remote_alias'
        | 'unconfigured_passthrough'
        | 'logical_pool_binding'
        | 'sticky_session_pool_binding'
      readonly poolTransitionRequired?: PoolTransitionRequirement
    }
  | {
      readonly ok: false
      readonly code: SelfhostLogicalModelResolutionFailureCode
    }

export interface ResolveSelfhostLogicalModelPoolTargetInput {
  readonly rawModelId: string
  readonly bindingStore: Pick<PgLogicalModelBindingStore, 'inspectLogicalModelBindings'>
  readonly catalogSnapshot: {
    resolve(id: string): ModelExecutionDescriptor | null
  }
  readonly isModelAllowed?: (canonicalModel: string) => boolean
  readonly activeSessionPoolKind?: ExecutableInferencePoolKind | null
}

export interface SelectPeekBindingCandidateInput {
  readonly rawModelId: string
  readonly cachedBindingsByLogical: ReadonlyMap<string, readonly LogicalModelPoolBinding[]>
  readonly catalogSnapshot?: {
    resolve(id: string): ModelExecutionDescriptor | null
  } | null
  readonly isModelAllowed?: (canonicalModel: string) => boolean
  readonly activeSessionPoolKind?: ExecutableInferencePoolKind | null
}

interface CatalogDbRow extends Record<string, unknown> {
  model_id: string
  engine: string
  upstream_model_id: string | null
  context_window: number | null
  capability_profile: unknown
  state: string
  placement: string | null
  default_effort: string | null
}

/**
 * Loads `active` and `disabled` catalog entries directly from PostgreSQL for binding sync.
 */
export async function loadCatalogBindingSourceEntriesFromDb(
  pool: PgQueryable,
): Promise<readonly CatalogBindingSourceEntry[]> {
  const res = await pool.query<CatalogDbRow>(
    `SELECT mc.model_id,
            mc.engine,
            mc.upstream_model_id,
            mc.context_window,
            mc.capability_profile,
            mc.state,
            mc.placement,
            mp.default_effort
       FROM model_catalog mc
       LEFT JOIN model_pricing mp ON mp.model_id = mc.model_id
      WHERE mc.state IN ('active', 'disabled')
      ORDER BY mc.model_id ASC, mc.entry_id DESC`,
  )
  const out: CatalogBindingSourceEntry[] = []
  for (const row of res.rows) {
    let capabilityProfile: ModelCapabilityProfile
    try {
      capabilityProfile = parseCapabilityProfile(row.model_id, row.capability_profile)
    } catch {
      continue
    }
    out.push({
      modelId: row.model_id,
      engine: row.engine,
      upstreamModelId: row.upstream_model_id,
      contextWindow: row.context_window,
      capabilityProfile,
      state: row.state,
      placement: row.placement === 'remote_pool' ? 'remote_pool' : 'local',
      defaultEffort: row.default_effort,
    })
  }
  return Object.freeze(out)
}

async function resolveCatalogEntriesInput(
  input: CatalogBindingSourceInput,
): Promise<readonly CatalogBindingSourceEntry[]> {
  const loaded = typeof input === 'function' ? await input() : input
  if (Array.isArray(loaded)) {
    return loaded
  }
  return (loaded as { readonly entries: readonly CatalogBindingSourceEntry[] }).entries
}

interface ExistingBindingDbRow extends Record<string, unknown> {
  logical_model_id: string
  pool_kind: string
  driver_id: string
  canonical_model_id: string
  priority: string | number
  capabilities_json: unknown
  enabled: boolean
  admin_disabled?: boolean
}

const SELECT_EXISTING_BINDINGS_SQL = `
SELECT logical_model_id,
       pool_kind,
       driver_id,
       canonical_model_id,
       priority,
       capabilities_json,
       enabled,
       admin_disabled
  FROM model_logical_pool_bindings`

const SYNC_ENABLED_FOR_CANONICAL_MODEL_SQL = `
UPDATE model_logical_pool_bindings
   SET enabled = CASE WHEN $2 = FALSE THEN FALSE ELSE NOT admin_disabled END,
       updated_at = NOW()
 WHERE canonical_model_id = $1
   AND enabled IS DISTINCT FROM (CASE WHEN $2 = FALSE THEN FALSE ELSE NOT admin_disabled END)`

function serializeCapabilitiesJson(raw: unknown): string {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return JSON.stringify(parsed)
      }
    } catch {
      return '{}'
    }
    return '{}'
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return JSON.stringify(raw)
  }
  return '{}'
}

function indexCatalogEntriesByModelId(
  rawEntries: readonly CatalogBindingSourceEntry[],
): Map<string, CatalogBindingSourceEntry> {
  const index = new Map<string, CatalogBindingSourceEntry>()
  for (const entry of rawEntries) {
    if (entry.state !== 'active' && entry.state !== 'disabled') {
      continue
    }
    const modelId = entry.modelId.trim()
    if (!modelId) continue
    const prev = index.get(modelId)
    if (!prev || (prev.state !== 'active' && entry.state === 'active')) {
      index.set(modelId, entry)
    }
  }
  return index
}

function evaluateExistingBindingAgainstCatalog(
  existing: ExistingBindingDbRow,
  catalogByModelId: ReadonlyMap<string, CatalogBindingSourceEntry>,
): {
  readonly nextCapabilitiesJson: string
  readonly nextEnabled: boolean
  readonly isActiveAndValid: boolean
} {
  const actualEntry = catalogByModelId.get(String(existing.canonical_model_id).trim())
  const tupleCheck = actualEntry
    ? validateExecutableBindingTuple({
        poolKind: existing.pool_kind as InferencePoolKind,
        driverId: String(existing.driver_id),
        catalogEntry: {
          engine: actualEntry.engine,
          placement: actualEntry.placement,
        },
      })
    : null
  const isActiveAndValid = Boolean(actualEntry && actualEntry.state === 'active' && tupleCheck?.ok)
  const nextCapabilitiesJson =
    actualEntry && tupleCheck?.ok
      ? JSON.stringify(
          deriveLogicalModelCapabilityFromCatalogEntry(
            String(existing.logical_model_id),
            actualEntry,
            tupleCheck.authEngine,
          ),
        )
      : serializeCapabilitiesJson(existing.capabilities_json)
  const isAdminDisabled = Boolean(existing.admin_disabled)
  const nextEnabled = isActiveAndValid ? !isAdminDisabled : false
  return { nextCapabilitiesJson, nextEnabled, isActiveAndValid }
}

/**
 * Idempotently syncs `model_catalog` entries into `model_logical_pool_bindings`.
 *
 * Security invariants:
 * 1. Never resurrects disabled/invalid catalog models: `state !== 'active'` or tuple mismatch
 *    ALWAYS forces `enabled = FALSE` (for derived rows, overridden rows, and custom logical rows).
 * 2. Preserves admin overrides when `overwriteAdminOverrides !== true`:
 *    - Existing rows keep `canonical_model_id` and `priority`;
 *    - Capabilities and `enabled` are re-validated against the row's ACTUAL `canonical_model_id`
 *      in `model_catalog` and `validateExecutableBindingTuple`.
 * 3. Only `overwriteAdminOverrides === true` resets `canonical_model_id`, `priority`, `enabled`,
 *    and `capabilities_json` back to derived defaults.
 */
export async function syncLogicalModelPoolBindingsFromCatalog(
  pool: PgQueryable,
  catalogEntriesOrLoader: CatalogBindingSourceInput,
  opts?: SyncLogicalModelBindingsOptions,
): Promise<SyncLogicalModelBindingsResult> {
  const rawEntries = await resolveCatalogEntriesInput(catalogEntriesOrLoader)
  const derived = deriveLogicalModelBindingsFromCatalog(rawEntries, opts)
  const skipped = Math.max(0, rawEntries.length - derived.length)
  const overwrite = opts?.overwriteAdminOverrides === true
  const catalogByModelId = indexCatalogEntriesByModelId(rawEntries)

  const existingRes = await pool.query<ExistingBindingDbRow>(SELECT_EXISTING_BINDINGS_SQL)
  const existingByKey = new Map<string, ExistingBindingDbRow>()
  for (const row of existingRes.rows) {
    existingByKey.set(
      bindingTupleKey(String(row.logical_model_id), String(row.pool_kind), String(row.driver_id)),
      row,
    )
  }

  const writes: BindingWrite[] = []
  const defaults = new Map<string, boolean>()
  for (const binding of derived) {
    const key = bindingTupleKey(binding.logicalModelId, binding.poolKind, binding.driverId)
    const existing = overwrite ? undefined : existingByKey.get(key)
    const target = existing ? String(existing.canonical_model_id) : binding.canonicalModelId
    const override = existing && target !== binding.canonicalModelId
      ? evaluateExistingBindingAgainstCatalog(existing, catalogByModelId)
      : null
    defaults.set(key, override?.nextEnabled ?? (binding.enabled && !existing?.admin_disabled))
    writes.push({
      logical_model_id: binding.logicalModelId,
      pool_kind: binding.poolKind,
      driver_id: binding.driverId,
      canonical_model_id: target,
      capabilities: override?.nextCapabilitiesJson ?? JSON.stringify(binding.capabilities),
      active: override?.isActiveAndValid ?? binding.enabled,
      priority: existing ? undefined : binding.priority,
    })
  }
  // Refresh custom targets with canonical CAS but exclude them from the derived statistics.
  for (const [key, existing] of existingByKey) {
    if (defaults.has(key)) continue
    const evaluated = evaluateExistingBindingAgainstCatalog(existing, catalogByModelId)
    if (!evaluated.isActiveAndValid && !existing.enabled) continue
    writes.push({
      logical_model_id: String(existing.logical_model_id),
      pool_kind: String(existing.pool_kind),
      driver_id: String(existing.driver_id),
      canonical_model_id: String(existing.canonical_model_id),
      capabilities: evaluated.nextCapabilitiesJson,
      active: evaluated.isActiveAndValid,
    })
  }

  const results = await applyBindingWrites(pool, writes, overwrite)
  let enabled = 0
  for (const [key, fallback] of defaults) {
    if (results.get(key) ?? fallback) enabled++
  }
  return Object.freeze({ synced: derived.length, enabled, disabled: derived.length - enabled, skipped })
}

/**
 * Synchronizes `model_logical_pool_bindings.enabled` for all bindings pointing at a single
 * `canonical_model_id` inside the same DB transaction/session that updates `model_catalog.state`.
 *
 * - `catalogActive === false`: forces `enabled = FALSE` (preserving `admin_disabled`).
 * - `catalogActive === true`: restores `enabled = NOT admin_disabled` so transient auto-disables
 *   (e.g. remote verification failures) recover automatically while explicit admin PUT disables
 *   remain respected.
 */
export async function syncPoolBindingEnabledForCanonicalModel(
  pool: PgQueryable,
  canonicalModelId: string,
  catalogActive: boolean,
): Promise<number> {
  const trimmed = canonicalModelId.trim()
  if (!trimmed) return 0
  const res = await pool.query(SYNC_ENABLED_FOR_CANONICAL_MODEL_SQL, [trimmed, catalogActive])
  return res.rowCount ?? res.rows.length
}

export interface CatalogRebuildBindingsSyncHandle {
  readonly flush: () => Promise<void>
  readonly detach: () => void
}

/**
 * Chains a coalesced, single-flight pool-binding sync onto `ModelCatalogCache.onRebuild` so any
 * runtime `model_catalog` mutation (remote verification, pool failover, admin ops, or SQL ops)
 * automatically reconciles `model_logical_pool_bindings` without losing the previous listener.
 */
export function attachCatalogRebuildBindingsSync<
  TSnap extends { readonly entries: readonly CatalogBindingSourceEntry[] },
>(input: {
  readonly catalogCache: { onRebuild: (snapshot: TSnap) => void }
  readonly sync: (entries: readonly CatalogBindingSourceEntry[]) => Promise<unknown>
  readonly onError?: (err: unknown) => void
}): CatalogRebuildBindingsSyncHandle {
  const prevOnRebuild = input.catalogCache.onRebuild
  let inFlight: Promise<void> | null = null
  let pendingEntries: readonly CatalogBindingSourceEntry[] | null = null

  const pump = (): Promise<void> => {
    if (inFlight) return inFlight
    inFlight = (async () => {
      while (pendingEntries !== null) {
        const batch = pendingEntries
        pendingEntries = null
        try {
          await input.sync(batch)
        } catch (err) {
          input.onError?.(err)
        }
      }
    })().finally(() => {
      inFlight = null
      if (pendingEntries !== null) {
        void pump()
      }
    })
    return inFlight
  }

  const wrappedOnRebuild = (snapshot: TSnap): void => {
    prevOnRebuild(snapshot)
    pendingEntries = snapshot.entries
    void pump()
  }
  input.catalogCache.onRebuild = wrappedOnRebuild

  return {
    flush: async () => {
      while (inFlight || pendingEntries !== null) {
        await (inFlight ?? pump())
      }
    },
    detach: () => {
      if (input.catalogCache.onRebuild === wrappedOnRebuild) {
        input.catalogCache.onRebuild = prevOnRebuild
      }
    },
  }
}

function safeResolveCatalogDescriptor(
  catalogSnapshot: { resolve(id: string): ModelExecutionDescriptor | null } | null | undefined,
  modelId: string,
): ModelExecutionDescriptor | null {
  if (!catalogSnapshot) return null
  try {
    return catalogSnapshot.resolve(modelId)
  } catch {
    return null
  }
}

interface NormalizedLogicalLookup {
  readonly trimmedRaw: string
  readonly isLegacyRemoteAlias: boolean
  readonly logicalModelId: string
  readonly resolvedCatalogCanonical: string | null
  readonly resolvedCatalogPlacement: ModelPlacement | null
}

function resolveNormalizedLogicalLookup(
  rawModelId: string,
  catalogSnapshot?: { resolve(id: string): ModelExecutionDescriptor | null } | null,
): NormalizedLogicalLookup | null {
  const trimmedRaw = typeof rawModelId === 'string' ? rawModelId.trim() : ''
  let parsed: ReturnType<typeof resolveLogicalModelId>
  try {
    parsed = resolveLogicalModelId(trimmedRaw)
  } catch {
    return null
  }
  if (parsed.isLegacyRemoteAlias) {
    return {
      trimmedRaw,
      isLegacyRemoteAlias: true,
      logicalModelId: parsed.logicalModel,
      resolvedCatalogCanonical: null,
      resolvedCatalogPlacement: null,
    }
  }
  const desc = safeResolveCatalogDescriptor(catalogSnapshot, trimmedRaw)
  if (desc?.canonicalModel && desc.canonicalModel !== trimmedRaw) {
    try {
      const normalized = resolveLogicalModelId(desc.canonicalModel)
      return {
        trimmedRaw,
        isLegacyRemoteAlias: false,
        logicalModelId: normalized.logicalModel,
        resolvedCatalogCanonical: desc.canonicalModel,
        resolvedCatalogPlacement: desc.placement ?? null,
      }
    } catch {
      // Fall back to parsed.logicalModel if canonicalModel is unparseable.
    }
  }
  return {
    trimmedRaw,
    isLegacyRemoteAlias: false,
    logicalModelId: parsed.logicalModel,
    resolvedCatalogCanonical: desc ? desc.canonicalModel : null,
    resolvedCatalogPlacement: desc ? (desc.placement ?? null) : null,
  }
}

interface SelectedQualifiedBinding {
  readonly binding: LogicalModelPoolBinding
  readonly sticky: boolean
  readonly poolTransitionRequired?: PoolTransitionRequirement
}

function selectQualifiedBinding(input: {
  readonly enabledBindings: readonly LogicalModelPoolBinding[]
  readonly catalogSnapshot?: { resolve(id: string): ModelExecutionDescriptor | null } | null
  readonly isModelAllowed?: (canonicalModel: string) => boolean
  readonly activeSessionPoolKind?: ExecutableInferencePoolKind | null
  readonly applyStickiness: boolean
}): SelectedQualifiedBinding | null {
  const ordered = input.enabledBindings
    .filter((b) => b.enabled !== false)
    .sort((a, b) => a.priority - b.priority || a.driverId.localeCompare(b.driverId))

  const qualified: LogicalModelPoolBinding[] = []
  for (const binding of ordered) {
    if (binding.poolKind !== 'local_pool' && binding.poolKind !== 'remote_pool') {
      continue
    }
    if (input.catalogSnapshot) {
      const descriptor = safeResolveCatalogDescriptor(input.catalogSnapshot, binding.canonicalModelId)
      if (!descriptor) {
        continue
      }
      const tupleCheck = validateExecutableBindingTuple({
        poolKind: binding.poolKind,
        driverId: binding.driverId,
        catalogEntry: {
          engine: descriptor.engine,
          placement: descriptor.placement,
        },
      })
      if (!tupleCheck.ok) {
        continue
      }
    }
    if (input.isModelAllowed && !input.isModelAllowed(binding.canonicalModelId)) {
      continue
    }
    qualified.push(binding)
  }

  if (qualified.length === 0) {
    return null
  }

  const activePool =
    input.activeSessionPoolKind === 'local_pool' || input.activeSessionPoolKind === 'remote_pool'
      ? input.activeSessionPoolKind
      : null

  if (input.applyStickiness && activePool) {
    const stickyMatch = qualified.find((b) => b.poolKind === activePool)
    if (stickyMatch) {
      return { binding: stickyMatch, sticky: true }
    }
    const best = qualified[0]!
    return {
      binding: best,
      sticky: false,
      poolTransitionRequired: Object.freeze({
        fromPoolKind: activePool,
        toPoolKind: best.poolKind as ExecutableInferencePoolKind,
      }),
    }
  }

  return { binding: qualified[0]!, sticky: false }
}

/**
 * Pure synchronous peek helper for global binding caches (zero cache mutation / W1 safe).
 *
 * Reuses the exact same catalog alias normalization, physical tuple validation, user
 * authorization filtering, and active-session pool stickiness logic as
 * `resolveSelfhostLogicalModelPoolTarget`.
 */
export function selectPeekBindingCandidate(input: SelectPeekBindingCandidateInput): string | null {
  const lookup = resolveNormalizedLogicalLookup(input.rawModelId, input.catalogSnapshot)
  if (!lookup) {
    return null
  }
  const cached = input.cachedBindingsByLogical.get(lookup.logicalModelId)
  if (!cached || cached.length === 0) {
    return null
  }
  const scoped = lookup.isLegacyRemoteAlias
    ? cached.filter((b) => b.poolKind === 'remote_pool')
    : cached
  const selected = selectQualifiedBinding({
    enabledBindings: scoped,
    catalogSnapshot: input.catalogSnapshot,
    ...(input.isModelAllowed ? { isModelAllowed: input.isModelAllowed } : {}),
    ...(input.activeSessionPoolKind !== undefined
      ? { activeSessionPoolKind: input.activeSessionPoolKind }
      : {}),
    applyStickiness: !lookup.isLegacyRemoteAlias,
  })
  return selected ? selected.binding.canonicalModelId : null
}

/**
 * Pure async resolver for selfhost V5 logical model -> execution pool / canonical model routing.
 *
 * - Legacy `-remote` alias: checks remote_pool bindings; fail-closed (`MODEL_POOL_BINDING_DISABLED`)
 *   when configured with 0 enabled bindings; validates executable tuple when configured;
 *   otherwise preserves legacy `-remote` target.
 * - Logical model (non-`-remote`):
 *   - Normalizes ordinary catalog compatibility aliases to their canonical model's logical key
 *     so aliases inherit canonical bindings and N01 disabled rules; pure logical names not in
 *     catalog continue resolving by their own logical key.
 *   - `unconfigured`: passthrough (100% backward compatible).
 *   - `configured` with 0 enabled bindings: fail-closed (`MODEL_POOL_BINDING_DISABLED`, N01).
 *   - `configured` with enabled bindings: filters candidates through active `catalogSnapshot`,
 *     `validateExecutableBindingTuple`, and `isModelAllowed`. When `activeSessionPoolKind` is
 *     set, prefers staying on the active session's pool (`sticky_session_pool_binding`) and
 *     marks `poolTransitionRequired` only when the active pool has no legal binding remaining.
 *     If none qualify, fail-closed (`MODEL_POOL_BINDING_UNAVAILABLE`).
 * - Any `bindingStore` read failure: fail-closed (`MODEL_POOL_BINDING_READ_FAILED`).
 */
function extractBindingDiagnostics(
  inspected: {
    readonly allConfiguredBindings: readonly LogicalModelPoolBinding[]
    readonly bindingDiagnostics?: readonly BindingDiagnosticEntry[]
  },
  remoteOnly: boolean,
): readonly BindingDiagnosticEntry[] {
  const raw = inspected.bindingDiagnostics
  if (Array.isArray(raw)) {
    return remoteOnly ? raw.filter((d) => d.poolKind === 'remote_pool') : raw
  }
  const source = remoteOnly
    ? inspected.allConfiguredBindings.filter((b) => b.poolKind === 'remote_pool')
    : inspected.allConfiguredBindings
  return source.map((b) =>
    Object.freeze({
      logicalModelId: b.logicalModelId,
      poolKind: b.poolKind,
      driverId: b.driverId,
      canonicalModelId: b.canonicalModelId,
      bindingEnabled: b.enabled,
      adminDisabled: false,
      catalogState: null,
      effectiveEnabled: b.enabled,
    }),
  )
}

function summarizeBindingDiagnostics(input: {
  readonly modelId: string
  readonly logicalModelId: string
  readonly remoteOnly: boolean
  readonly diagnostics: readonly BindingDiagnosticEntry[]
  readonly catalogSnapshot: { resolve(id: string): ModelExecutionDescriptor | null }
  readonly defaultReason: string
}): LogicalModelResolutionDiagnostics {
  const primary = input.diagnostics[0]
  const catalogState =
    primary?.catalogState ??
    (safeResolveCatalogDescriptor(input.catalogSnapshot, primary?.canonicalModelId ?? input.modelId)
      ? 'active'
      : null)
  let reason = input.defaultReason
  if (input.defaultReason === 'MODEL_POOL_BINDING_DISABLED' && input.diagnostics.length > 0) {
    if (input.diagnostics.every((d) => d.adminDisabled)) {
      reason = 'admin_disabled'
    } else if (input.diagnostics.some((d) => d.catalogState !== null && d.catalogState !== 'active')) {
      reason = 'catalog_not_active'
    }
  }
  return {
    modelId: input.modelId,
    logicalModelId: input.logicalModelId,
    poolKind: primary?.poolKind ?? (input.remoteOnly ? 'remote_pool' : null),
    catalogState,
    bindingEnabled: primary ? primary.bindingEnabled : null,
    adminDisabled: primary ? primary.adminDisabled : null,
    reason,
    bindings: Object.freeze([...input.diagnostics]),
  }
}

function makeReadFailedResult(
  modelId: string,
  logicalModelId: string,
  poolKind: InferencePoolKind | null,
  catalogState: string | null,
  err: unknown,
): ResolveSelfhostLogicalModelPoolTargetResult {
  return attachResolutionDiagnostics(
    Object.freeze({ ok: false as const, code: 'MODEL_POOL_BINDING_READ_FAILED' as const }),
    {
      modelId,
      logicalModelId,
      poolKind,
      catalogState,
      bindingEnabled: null,
      adminDisabled: null,
      reason: err instanceof Error ? `binding_read_failed:${err.message}` : 'binding_read_failed',
    },
  )
}

async function resolveLegacyRemoteAliasTarget(
  input: ResolveSelfhostLogicalModelPoolTargetInput,
  lookup: NormalizedLogicalLookup,
): Promise<ResolveSelfhostLogicalModelPoolTargetResult> {
  let inspected: Awaited<ReturnType<PgLogicalModelBindingStore['inspectLogicalModelBindings']>>
  try {
    inspected = await input.bindingStore.inspectLogicalModelBindings(lookup.trimmedRaw)
  } catch (err) {
    return makeReadFailedResult(
      lookup.trimmedRaw,
      lookup.logicalModelId,
      'remote_pool',
      safeResolveCatalogDescriptor(input.catalogSnapshot, lookup.trimmedRaw) ? 'active' : null,
      err,
    )
  }
  if (inspected.status === 'unconfigured') {
    return Object.freeze({
      ok: true as const,
      canonicalModelId: lookup.trimmedRaw,
      poolKind: 'remote_pool' as const,
      logicalModelId: lookup.logicalModelId,
      source: 'legacy_remote_alias' as const,
    })
  }
  const diagList = extractBindingDiagnostics(inspected, true)
  if (inspected.enabledBindings.length === 0) {
    return attachResolutionDiagnostics(
      Object.freeze({ ok: false as const, code: 'MODEL_POOL_BINDING_DISABLED' as const }),
      summarizeBindingDiagnostics({
        modelId: lookup.trimmedRaw,
        logicalModelId: lookup.logicalModelId,
        remoteOnly: true,
        diagnostics: diagList,
        catalogSnapshot: input.catalogSnapshot,
        defaultReason: 'MODEL_POOL_BINDING_DISABLED',
      }),
    )
  }
  const remoteEnabled = inspected.enabledBindings.filter((b) => b.poolKind === 'remote_pool')
  const selected = selectQualifiedBinding({
    enabledBindings: remoteEnabled,
    catalogSnapshot: input.catalogSnapshot,
    ...(input.isModelAllowed ? { isModelAllowed: input.isModelAllowed } : {}),
    applyStickiness: false,
  })
  if (!selected) {
    return attachResolutionDiagnostics(
      Object.freeze({ ok: false as const, code: 'MODEL_POOL_BINDING_UNAVAILABLE' as const }),
      summarizeBindingDiagnostics({
        modelId: lookup.trimmedRaw,
        logicalModelId: lookup.logicalModelId,
        remoteOnly: true,
        diagnostics: diagList,
        catalogSnapshot: input.catalogSnapshot,
        defaultReason: 'no_qualified_binding',
      }),
    )
  }
  return Object.freeze({
    ok: true as const,
    canonicalModelId: selected.binding.canonicalModelId,
    poolKind: 'remote_pool' as const,
    driverId: selected.binding.driverId,
    logicalModelId: lookup.logicalModelId,
    source: 'legacy_remote_alias' as const,
  })
}

export async function resolveSelfhostLogicalModelPoolTarget(
  input: ResolveSelfhostLogicalModelPoolTargetInput,
): Promise<ResolveSelfhostLogicalModelPoolTargetResult> {
  const lookup = resolveNormalizedLogicalLookup(input.rawModelId, input.catalogSnapshot)
  if (!lookup) {
    return attachResolutionDiagnostics(
      Object.freeze({ ok: false as const, code: 'MODEL_POOL_BINDING_UNAVAILABLE' as const }),
      {
        modelId: typeof input.rawModelId === 'string' ? input.rawModelId.trim() : '',
        logicalModelId: null,
        poolKind: null,
        catalogState: null,
        bindingEnabled: null,
        adminDisabled: null,
        reason: 'invalid_model_id',
      },
    )
  }

  if (lookup.isLegacyRemoteAlias) {
    return resolveLegacyRemoteAliasTarget(input, lookup)
  }

  let inspected: Awaited<ReturnType<PgLogicalModelBindingStore['inspectLogicalModelBindings']>>
  try {
    inspected = await input.bindingStore.inspectLogicalModelBindings(lookup.logicalModelId)
  } catch (err) {
    return makeReadFailedResult(
      lookup.trimmedRaw,
      lookup.logicalModelId,
      lookup.resolvedCatalogPlacement === 'remote_pool' ? 'remote_pool' : null,
      lookup.resolvedCatalogCanonical ? 'active' : null,
      err,
    )
  }

  if (inspected.status === 'unconfigured') {
    const passthroughCanonical = lookup.resolvedCatalogCanonical ?? lookup.trimmedRaw
    const passthroughPoolKind: ExecutableInferencePoolKind =
      lookup.resolvedCatalogPlacement === 'remote_pool' ? 'remote_pool' : 'local_pool'
    const activePool =
      input.activeSessionPoolKind === 'local_pool' || input.activeSessionPoolKind === 'remote_pool'
        ? input.activeSessionPoolKind
        : null
    return Object.freeze({
      ok: true as const,
      canonicalModelId: passthroughCanonical,
      poolKind: passthroughPoolKind,
      logicalModelId: lookup.logicalModelId,
      source: 'unconfigured_passthrough' as const,
      ...(activePool && activePool !== passthroughPoolKind
        ? {
            poolTransitionRequired: Object.freeze({
              fromPoolKind: activePool,
              toPoolKind: passthroughPoolKind,
            }),
          }
        : {}),
    })
  }

  const diagList = extractBindingDiagnostics(inspected, false)
  if (inspected.enabledBindings.length === 0) {
    return attachResolutionDiagnostics(
      Object.freeze({ ok: false as const, code: 'MODEL_POOL_BINDING_DISABLED' as const }),
      summarizeBindingDiagnostics({
        modelId: lookup.trimmedRaw,
        logicalModelId: lookup.logicalModelId,
        remoteOnly: false,
        diagnostics: diagList,
        catalogSnapshot: input.catalogSnapshot,
        defaultReason: 'MODEL_POOL_BINDING_DISABLED',
      }),
    )
  }

  const selected = selectQualifiedBinding({
    enabledBindings: inspected.enabledBindings,
    catalogSnapshot: input.catalogSnapshot,
    ...(input.isModelAllowed ? { isModelAllowed: input.isModelAllowed } : {}),
    ...(input.activeSessionPoolKind !== undefined
      ? { activeSessionPoolKind: input.activeSessionPoolKind }
      : {}),
    applyStickiness: true,
  })
  if (!selected) {
    return attachResolutionDiagnostics(
      Object.freeze({ ok: false as const, code: 'MODEL_POOL_BINDING_UNAVAILABLE' as const }),
      summarizeBindingDiagnostics({
        modelId: lookup.trimmedRaw,
        logicalModelId: lookup.logicalModelId,
        remoteOnly: false,
        diagnostics: diagList,
        catalogSnapshot: input.catalogSnapshot,
        defaultReason: 'no_qualified_binding',
      }),
    )
  }

  return Object.freeze({
    ok: true as const,
    canonicalModelId: selected.binding.canonicalModelId,
    poolKind: selected.binding.poolKind,
    driverId: selected.binding.driverId,
    logicalModelId: lookup.logicalModelId,
    source: selected.sticky
      ? ('sticky_session_pool_binding' as const)
      : ('logical_pool_binding' as const),
    ...(selected.poolTransitionRequired
      ? { poolTransitionRequired: selected.poolTransitionRequired }
      : {}),
  })
}
