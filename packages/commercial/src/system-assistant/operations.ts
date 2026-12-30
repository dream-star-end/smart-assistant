/** Trusted operation implementations. An operation ID never becomes an arbitrary URL or command. */
import { createLimitRegistry } from '@openclaude/kernel'
import { SystemOperationRejected } from '../types/systemOperationRejected.js'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z, type ZodTypeAny } from 'zod'
import {
  isSystemActionRefreshCategory,
  sanitizeSystemHelpInvalidFields,
  type SystemActionExecutor,
  type SystemActionPreview,
  type SystemActionRefreshCategory,
  type SystemActionResult,
  type SystemActionRiskTier,
  type SystemHelpInvalidField,
} from '@openclaude/protocol'
import type { SystemActionExecution } from '@openclaude/storage'
import type { SystemHelpAdmissionSnapshot } from './helpGrant.js'

const RISK_TIER_RANK: Readonly<Record<SystemActionRiskTier, number>> = Object.freeze({
  low: 0,
  medium: 1,
  high: 2,
})

const VALID_CONCURRENCY_POLICIES: ReadonlySet<string> = new Set([
  'serial_per_resource',
  'serial_per_user',
  'optimistic_cas',
  'quota_serial',
])

const FORBIDDEN_READ_SPEC_KEYS = ['prepare', 'execute', 'frozenSchema', 'frozenArgsSchema', 'authorizeExecution'] as const

function normalizeRiskTier(tier: unknown): SystemActionRiskTier {
  if (tier === 'low' || tier === 'medium' || tier === 'high') return tier
  return 'high'
}

function higherRiskTier(a: SystemActionRiskTier, b: SystemActionRiskTier): SystemActionRiskTier {
  return RISK_TIER_RANK[a] >= RISK_TIER_RANK[b] ? a : b
}

function assertRiskWithinMax(actual: SystemActionRiskTier, max: SystemActionRiskTier): void {
  if (RISK_TIER_RANK[actual] > RISK_TIER_RANK[max]) {
    throw new SystemOperationRejected('CONFLICT')
  }
}

export interface SystemActionExecutionContext extends SystemActionExecution {
  idempotencyKey?: string
  requestBindingHash?: string
  frozenInputHash?: string
  admissionSnapshot?: SystemHelpAdmissionSnapshot | null
  tenantOrgId?: string | null
  leaseEpoch?: bigint | number
  proposalSource?: 'pg' | 'sqlite'
}

export interface SystemActor {
  userId: string
  role: 'user' | 'admin'
  sessionId: string
  agentId: string
}
const compactSchemaLimits = createLimitRegistry()
compactSchemaLimits.register({
  id: 'system_assistant.compact_schema_depth',
  value: 12,
  domain: 'system_assistant',
  owner: 'system-assistant',
  unit: 'count',
  tier: 'L2_budget',
  onHit: 'truncate_with_ref',
  rationale: 'Bound recursive Zod-to-compact-JSON-Schema projection depth for catalog responses',
})
const MAX_COMPACT_SCHEMA_DEPTH = compactSchemaLimits.resolve('system_assistant.compact_schema_depth')
const SAFE_ISSUE_TYPE_RE = /^[A-Za-z0-9_| -]{1,40}$/
const SAFE_ISSUE_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/
const SAFE_ISSUE_FORMAT_RE = /^[A-Za-z0-9_-]{1,32}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNullSchemaNode(node: unknown): boolean {
  return isPlainRecord(node) && node.type === 'null' && Object.keys(node).length === 1
}

function compactJsonSchemaNode(node: unknown, depth = 0): Record<string, unknown> {
  if (!isPlainRecord(node)) return {}
  if (depth >= MAX_COMPACT_SCHEMA_DEPTH) {
    return typeof node.type === 'string' ? { type: node.type } : {}
  }

  const out: Record<string, unknown> = {}

  // Compact nullable unions such as `anyOf: [T, { type: 'null' }]` into `{ ...T, nullable: true }`.
  const unionKey = Array.isArray(node.anyOf) ? 'anyOf' : Array.isArray(node.oneOf) ? 'oneOf' : null
  if (unionKey) {
    const branches = node[unionKey] as unknown[]
    const hasNull = branches.some(isNullSchemaNode)
    const nonNull = branches.filter(b => !isNullSchemaNode(b))
    if (hasNull && nonNull.length === 1) {
      const inner = compactJsonSchemaNode(nonNull[0], depth + 1)
      Object.assign(out, inner)
      out.nullable = true
      if (node.default !== undefined && out.default === undefined) out.default = node.default
      if (typeof node.description === 'string' && out.description === undefined) out.description = node.description
      return out
    }
    // Compact literal unions (e.g. z.union([z.literal('a'), z.literal('b')])) into enum when uniform.
    if (nonNull.length > 0 && nonNull.every(b => isPlainRecord(b) && 'const' in b && typeof b.type === 'string')) {
      const firstType = (nonNull[0] as Record<string, unknown>).type as string
      if (nonNull.every(b => (b as Record<string, unknown>).type === firstType)) {
        out.type = firstType
        out.enum = nonNull.map(b => (b as Record<string, unknown>).const)
        if (hasNull) out.nullable = true
        if (node.default !== undefined) out.default = node.default
        if (typeof node.description === 'string') out.description = node.description
        return out
      }
    }
    const compactedBranches = nonNull.map(b => compactJsonSchemaNode(b, depth + 1))
    if (compactedBranches.length > 0) {
      out[unionKey] = compactedBranches
    }
    if (hasNull) out.nullable = true
  }

  if (typeof node.type === 'string') {
    out.type = node.type
  } else if (Array.isArray(node.type)) {
    const nonNullTypes = node.type.filter((t): t is string => typeof t === 'string' && t !== 'null')
    if (nonNullTypes.length === 1) out.type = nonNullTypes[0]
    else if (nonNullTypes.length > 1) out.type = nonNullTypes
    if (node.type.includes('null')) out.nullable = true
  }

  if (Array.isArray(node.enum)) out.enum = node.enum
  if ('const' in node && node.const !== undefined) out.const = node.const
  if (typeof node.minimum === 'number') out.minimum = node.minimum
  if (typeof node.maximum === 'number') out.maximum = node.maximum
  if (typeof node.exclusiveMinimum === 'number') out.exclusiveMinimum = node.exclusiveMinimum
  if (typeof node.exclusiveMaximum === 'number') out.exclusiveMaximum = node.exclusiveMaximum
  if (typeof node.minLength === 'number') out.minLength = node.minLength
  if (typeof node.maxLength === 'number') out.maxLength = node.maxLength
  if (typeof node.minItems === 'number') out.minItems = node.minItems
  if (typeof node.maxItems === 'number') out.maxItems = node.maxItems
  if (typeof node.pattern === 'string') out.pattern = node.pattern
  if (typeof node.format === 'string') out.format = node.format
  if (typeof node.nullable === 'boolean') out.nullable = node.nullable
  if (node.default !== undefined) out.default = node.default
  if (typeof node.description === 'string') out.description = node.description

  if (isPlainRecord(node.properties)) {
    const props: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(node.properties)) {
      props[key] = compactJsonSchemaNode(val, depth + 1)
    }
    out.properties = props
  }
  if (Array.isArray(node.required) && node.required.length > 0) {
    const req = node.required.filter((k): k is string => typeof k === 'string')
    if (req.length > 0) out.required = req
  }
  if (node.items !== undefined) {
    out.items = compactJsonSchemaNode(node.items, depth + 1)
  }
  if (typeof node.additionalProperties === 'boolean') {
    out.additionalProperties = node.additionalProperties
  } else if (isPlainRecord(node.additionalProperties)) {
    out.additionalProperties = compactJsonSchemaNode(node.additionalProperties, depth + 1)
  }

  return out
}

/**
 * Derive a compact, deterministic machine-readable JSON Schema from a Zod input schema.
 * Uses `io: 'input'` so `.transform()` schemas accurately expose their accepted input shape.
 */
export function zodToCompactInputSchema(zodSchema: ZodTypeAny): Readonly<Record<string, unknown>> {
  try {
    const raw = z.toJSONSchema(zodSchema, { unrepresentable: 'any', io: 'input' })
    const compact = compactJsonSchemaNode(raw, 0)
    if (Object.keys(compact).length === 0) return { type: 'object' }
    return compact
  } catch {
    return { type: 'object' }
  }
}

function formatSafeIssuePath(segments: readonly unknown[]): string {
  const parts: string[] = []
  for (const seg of segments) {
    if (typeof seg === 'number' && Number.isSafeInteger(seg) && seg >= 0) {
      parts.push(`[${seg}]`)
    } else if (typeof seg === 'string' && SAFE_ISSUE_KEY_RE.test(seg)) {
      parts.push(parts.length > 0 ? `.${seg}` : seg)
    } else {
      return '(root)'
    }
  }
  return parts.length > 0 ? parts.join('') : '(root)'
}

function formatSafeEnumValues(values: readonly unknown[]): string {
  const rendered: string[] = []
  for (const v of values) {
    if (typeof v === 'string' && v.length <= 40 && !/[\x00-\x1f\x7f]/.test(v)) {
      rendered.push(v)
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      rendered.push(String(v))
    }
    if (rendered.length >= 12) break
  }
  return rendered.length > 0 ? `expected one of: ${rendered.join(', ')}` : 'invalid option'
}

/**
 * Convert Zod validation issues into strictly sanitized, non-echoing field hints.
 * Never echoes raw user values, secrets, SQL, file paths, or stack traces.
 */
export function extractSafeZodInvalidFields(issues: readonly unknown[]): SystemHelpInvalidField[] {
  const candidates: Array<{ path: string; hint: string }> = []
  for (const rawIssue of issues) {
    if (!isPlainRecord(rawIssue)) continue
    const code = typeof rawIssue.code === 'string' ? rawIssue.code : ''
    const basePath = Array.isArray(rawIssue.path) ? formatSafeIssuePath(rawIssue.path) : '(root)'

    if (code === 'unrecognized_keys' && Array.isArray(rawIssue.keys)) {
      for (const k of rawIssue.keys) {
        if (typeof k === 'string' && SAFE_ISSUE_KEY_RE.test(k)) {
          const fullPath = basePath === '(root)' ? k : `${basePath}.${k}`
          candidates.push({ path: fullPath, hint: 'unexpected field' })
        } else {
          candidates.push({ path: basePath, hint: 'unexpected field' })
        }
      }
      continue
    }

    if (code === 'invalid_type') {
      const expected =
        typeof rawIssue.expected === 'string' && SAFE_ISSUE_TYPE_RE.test(rawIssue.expected)
          ? rawIssue.expected
          : 'valid type'
      candidates.push({ path: basePath, hint: `expected ${expected}` })
      continue
    }

    if (code === 'invalid_value' && Array.isArray(rawIssue.values)) {
      candidates.push({ path: basePath, hint: formatSafeEnumValues(rawIssue.values) })
      continue
    }

    if (code === 'too_small' && (typeof rawIssue.minimum === 'number' || typeof rawIssue.minimum === 'bigint')) {
      const origin = typeof rawIssue.origin === 'string' ? rawIssue.origin : ''
      const label =
        origin === 'string' ? 'min length' : origin === 'array' ? 'min items' : 'min value'
      candidates.push({ path: basePath, hint: `${label} ${String(rawIssue.minimum)}` })
      continue
    }

    if (code === 'too_big' && (typeof rawIssue.maximum === 'number' || typeof rawIssue.maximum === 'bigint')) {
      const origin = typeof rawIssue.origin === 'string' ? rawIssue.origin : ''
      const label =
        origin === 'string' ? 'max length' : origin === 'array' ? 'max items' : 'max value'
      candidates.push({ path: basePath, hint: `${label} ${String(rawIssue.maximum)}` })
      continue
    }

    if (code === 'invalid_format') {
      const fmt =
        typeof rawIssue.format === 'string' && SAFE_ISSUE_FORMAT_RE.test(rawIssue.format)
          ? ` (${rawIssue.format})`
          : ''
      candidates.push({ path: basePath, hint: `invalid format${fmt}` })
      continue
    }

    if (code === 'invalid_union') {
      candidates.push({ path: basePath, hint: 'does not match any allowed variant' })
      continue
    }

    if (code === 'not_multiple_of') {
      candidates.push({ path: basePath, hint: 'invalid numeric step' })
      continue
    }

    if (code === 'custom') {
      const hint =
        rawIssue.message === 'empty patch'
          ? 'at least one field is required'
          : 'failed validation constraint'
      candidates.push({ path: basePath, hint })
      continue
    }

    candidates.push({ path: basePath, hint: 'invalid value' })
  }
  return sanitizeSystemHelpInvalidFields(candidates)
}

export class SystemOperationInvalidInputError extends SystemOperationRejected {
  readonly fields: readonly SystemHelpInvalidField[]
  constructor(fields: readonly SystemHelpInvalidField[]) {
    super('INVALID_INPUT')
    this.fields = Object.freeze([...fields])
  }
}

export function getSystemOperationRejectedFields(
  error: unknown,
): readonly SystemHelpInvalidField[] | undefined {
  if (!(error instanceof SystemOperationRejected)) return undefined
  const raw = (error as { fields?: unknown }).fields
  const sanitized = sanitizeSystemHelpInvalidFields(raw)
  return sanitized.length > 0 ? sanitized : undefined
}

export interface SystemOperationCatalogFilter {
  readonly topic?: string
  readonly effect?: 'read' | 'write'
  readonly query?: string
}

function normalizeUiRefreshCategories(
  categories: readonly SystemActionRefreshCategory[] | undefined,
): readonly SystemActionRefreshCategory[] | undefined {
  if (categories === undefined) return undefined
  if (!Array.isArray(categories)) throw new Error('Invalid uiRefresh categories')
  const seen = new Set<SystemActionRefreshCategory>()
  const normalized: SystemActionRefreshCategory[] = []
  for (const category of categories) {
    if (!isSystemActionRefreshCategory(category)) {
      throw new Error(`Invalid uiRefresh category: ${String(category)}`)
    }
    if (!seen.has(category)) {
      seen.add(category)
      normalized.push(category)
    }
  }
  return normalized.length > 0 ? Object.freeze(normalized) : undefined
}

export interface SystemOperationDescriptor {
  id: string
  version: number
  title: string
  topic: string
  effect: 'read' | 'write'
  executor: SystemActionExecutor
  /** Base risk tier for write operations; dynamic rules may elevate it at prepare/apply time. */
  riskTier?: SystemActionRiskTier
  /** Minimum system-help protocol version required to initiate this operation (defaults to 1). */
  minProtocolVersion?: 1 | 2
  /** Optional frontend refresh domains emitted on successful write completion. */
  uiRefresh?: readonly SystemActionRefreshCategory[]
  /** Static data-format description; full help remains in the on-demand skill. */
  input: Readonly<Record<string, unknown>>
  /** Compact machine-readable JSON Schema automatically derived from the operation's Zod schema. */
  inputSchema?: Readonly<Record<string, unknown>>
}
export interface PreparedOperation {
  args: unknown
  resourceKey: string
  preview: SystemActionPreview
  expectedVersion?: string
  quoteHash?: string
}
export type CapabilityConcurrencyPolicy =
  | 'serial_per_resource'
  | 'serial_per_user'
  | 'optimistic_cas'
  | 'quota_serial'

export interface CapabilityAuditSpec {
  readonly action: string
  readonly targetType: string
  readonly requireSameTxAudit?: boolean
}

/** W2 §6.2.1 read-only capability specification. Compile-time and runtime forbid fake write hooks. */
export interface ReadCapabilitySpec<TInput = unknown, TOutput = unknown> {
  readonly effect: 'read'
  readonly id: string
  readonly version: number
  readonly title: string
  readonly topic: string
  readonly executor: SystemActionExecutor
  readonly roles: readonly SystemActor['role'][]
  readonly policyId: string
  readonly input: Readonly<Record<string, unknown>>
  readonly minProtocolVersion?: 1 | 2
  readonly uiRefresh?: readonly SystemActionRefreshCategory[]
  readonly publicInputSchema: ZodTypeAny
  readonly readOutputSchema: ZodTypeAny
  readonly visible?: (actor: SystemActor) => Promise<boolean>
  readonly authorizeSubject: (actor: SystemActor, input: TInput) => Promise<void>
  readonly read: (actor: SystemActor, input: TInput) => Promise<TOutput>
  readonly prepare?: never
  readonly execute?: never
  readonly frozenSchema?: never
  readonly frozenArgsSchema?: never
  readonly authorizeExecution?: never
}

/** W2 §6.2.1 write capability specification enforcing parse -> authorizeSubject -> loadSnapshot -> evaluateRiskTier -> freeze. */
export interface WriteCapabilitySpec<TInput = unknown, TSnapshot = unknown, TFrozen = unknown> {
  readonly effect: 'write'
  readonly id: string
  readonly operationVersion: number
  readonly title: string
  readonly topic: string
  readonly executor: SystemActionExecutor
  readonly roles: readonly SystemActor['role'][]
  readonly policyId: string
  readonly input: Readonly<Record<string, unknown>>
  readonly minProtocolVersion?: 1 | 2
  readonly uiRefresh?: readonly SystemActionRefreshCategory[]
  readonly publicInputSchema: ZodTypeAny
  readonly frozenArgsSchema: ZodTypeAny
  readonly receiptSchema: ZodTypeAny
  readonly maxRiskTier: SystemActionRiskTier
  readonly baseRiskTier?: SystemActionRiskTier
  readonly concurrencyPolicy: CapabilityConcurrencyPolicy
  readonly auditSpec: CapabilityAuditSpec
  readonly visible?: (actor: SystemActor) => Promise<boolean>
  readonly authorizeSubject: (actor: SystemActor, input: TInput) => Promise<void>
  readonly loadSnapshot: (actor: SystemActor, input: TInput) => Promise<TSnapshot>
  readonly evaluateRiskTier: (actor: SystemActor, input: TInput, snapshot: TSnapshot) => SystemActionRiskTier
  readonly freeze: (
    actor: SystemActor,
    input: TInput,
    snapshot: TSnapshot,
    riskTier: SystemActionRiskTier,
  ) => Promise<PreparedOperation> | PreparedOperation
  /** Optional custom execution-time risk tier re-evaluation when frozenArgs differ from public input. */
  readonly evaluateExecutionRiskTier?: (
    actor: SystemActor,
    execution: SystemActionExecutionContext & { readonly args: TFrozen },
  ) => Promise<SystemActionRiskTier> | SystemActionRiskTier
  /** Set false only when frozenArgs cannot be re-evaluated via loadSnapshot and evaluateExecutionRiskTier is omitted. */
  readonly recheckRiskOnExecute?: boolean
  readonly authorizeExecution: (
    actor: SystemActor,
    execution: SystemActionExecutionContext & { readonly args: TFrozen },
  ) => Promise<void>
  readonly execute: (
    actor: SystemActor,
    execution: SystemActionExecutionContext & { readonly args: TFrozen },
  ) => Promise<SystemActionResult>
  readonly read?: never
}

export type CapabilitySpec<
  TInput = unknown,
  TSnapshot = unknown,
  TFrozen = unknown,
  TOutput = unknown,
> = ReadCapabilitySpec<TInput, TOutput> | WriteCapabilitySpec<TInput, TSnapshot, TFrozen>

export interface SystemOperation extends SystemOperationDescriptor {
  roles: readonly SystemActor['role'][]
  schema: ZodTypeAny
  /** Frozen shape is separate from public input; validation may not transform stored values. */
  frozenSchema?: ZodTypeAny
  /** Authoritative policy ID when adapted from CapabilitySpec. */
  policyId?: string
  /** Capability specification provenance when adapted via `adaptCapabilitySpecToOperation`. */
  capabilitySpecKind?: 'read' | 'write'
  /** Concurrency policy declared by a native `WriteCapabilitySpec`. */
  concurrencyPolicy?: CapabilityConcurrencyPolicy
  /** Audit contract declared by a native `WriteCapabilitySpec`. */
  auditSpec?: CapabilityAuditSpec
  /** Marker set by `legacyWriteAdapter` for non-native write operations routed through the common policy gate. */
  wrappedByLegacyWriteGate?: boolean
  /** Maximum risk tier ceiling; elevation above this throws CONFLICT. */
  maxRiskTier?: SystemActionRiskTier
  /** Server-authoritative dynamic risk tier evaluation for write operations. Defaults to riskTier ?? 'medium'. */
  resolveRiskTier?(actor: SystemActor, args: unknown): SystemActionRiskTier
  /** Async snapshot-backed risk tier evaluation for WriteCapabilitySpec. */
  resolveRiskTierAsync?(actor: SystemActor, args: unknown): Promise<SystemActionRiskTier>
  /** Combined single-snapshot prepare pipeline for WriteCapabilitySpec (loadSnapshot -> evaluateRiskTier -> freeze). */
  prepareWithRisk?(actor: SystemActor, args: unknown): Promise<{ prepared: PreparedOperation; riskTier: SystemActionRiskTier }>
  visible?(actor: SystemActor): Promise<boolean>
  authorize(actor: SystemActor, args: unknown): Promise<void>
  authorizeExecution?(actor: SystemActor, execution: SystemActionExecutionContext): Promise<void>
  read?(actor: SystemActor, args: unknown): Promise<unknown>
  prepare?(actor: SystemActor, args: unknown): Promise<PreparedOperation>
  /** Must retain original business ACL and atomically check the frozen snapshot/quote at the write. */
  execute?(actor: SystemActor, execution: SystemActionExecutionContext): Promise<SystemActionResult>
}
export { SystemOperationRejected, type SystemOperationRejectedCode } from '../types/systemOperationRejected.js'

function assertValidCommonSpec<TInput, TSnapshot, TFrozen, TOutput>(
  spec: CapabilitySpec<TInput, TSnapshot, TFrozen, TOutput>,
): void {
  if (!spec || typeof spec !== 'object') throw new Error('Invalid capability spec')
  if (typeof spec.policyId !== 'string' || spec.policyId.trim().length === 0) {
    throw new Error('CapabilitySpec requires a non-empty policyId')
  }
  if (spec.minProtocolVersion !== undefined && spec.minProtocolVersion !== 1 && spec.minProtocolVersion !== 2) {
    throw new Error('CapabilitySpec minProtocolVersion must be 1 or 2')
  }
  if (!Array.isArray(spec.roles) || spec.roles.length === 0) {
    throw new Error('CapabilitySpec requires at least one role')
  }
  if (!spec.publicInputSchema || typeof spec.publicInputSchema.safeParse !== 'function') {
    throw new Error('CapabilitySpec requires publicInputSchema')
  }
  if (typeof spec.authorizeSubject !== 'function') {
    throw new Error('CapabilitySpec requires authorizeSubject')
  }
}

function adaptReadCapabilitySpec<TInput, TOutput>(spec: ReadCapabilitySpec<TInput, TOutput>): SystemOperation {
  const raw = spec as unknown as Record<string, unknown>
  for (const key of FORBIDDEN_READ_SPEC_KEYS) {
    if (raw[key] !== undefined) {
      throw new Error(`ReadCapabilitySpec must not define write hook: ${key}`)
    }
  }
  if (!Number.isSafeInteger(spec.version) || spec.version < 1) {
    throw new Error('ReadCapabilitySpec requires a positive integer version')
  }
  if (!spec.readOutputSchema || typeof spec.readOutputSchema.safeParse !== 'function') {
    throw new Error('ReadCapabilitySpec requires readOutputSchema')
  }
  if (typeof spec.read !== 'function') {
    throw new Error('ReadCapabilitySpec requires read handler')
  }
  const normalizedUiRefresh = normalizeUiRefreshCategories(spec.uiRefresh)
  return {
    id: spec.id,
    version: spec.version,
    title: spec.title,
    topic: spec.topic,
    effect: 'read',
    executor: spec.executor,
    ...(spec.minProtocolVersion !== undefined ? { minProtocolVersion: spec.minProtocolVersion } : {}),
    ...(normalizedUiRefresh !== undefined ? { uiRefresh: normalizedUiRefresh } : {}),
    input: spec.input,
    roles: spec.roles,
    policyId: spec.policyId,
    capabilitySpecKind: 'read',
    schema: spec.publicInputSchema,
    ...(spec.visible ? { visible: spec.visible } : {}),
    authorize: (actor, args) => spec.authorizeSubject(actor, args as TInput),
    read: async (actor, args) => {
      const output = await spec.read(actor, args as TInput)
      const checked = spec.readOutputSchema.safeParse(output)
      if (!checked.success) throw new SystemOperationRejected('UNAVAILABLE')
      return checked.data
    },
  }
}

function assertValidWriteSpec<TInput, TSnapshot, TFrozen>(
  spec: WriteCapabilitySpec<TInput, TSnapshot, TFrozen>,
): void {
  const raw = spec as unknown as Record<string, unknown>
  if (raw.read !== undefined) {
    throw new Error('WriteCapabilitySpec must not define read hook')
  }
  if (!Number.isSafeInteger(spec.operationVersion) || spec.operationVersion < 1) {
    throw new Error('WriteCapabilitySpec requires a positive integer operationVersion')
  }
  if (!spec.frozenArgsSchema || typeof spec.frozenArgsSchema.safeParse !== 'function') {
    throw new Error('WriteCapabilitySpec requires frozenArgsSchema')
  }
  if (!spec.receiptSchema || typeof spec.receiptSchema.safeParse !== 'function') {
    throw new Error('WriteCapabilitySpec requires receiptSchema')
  }
  if (!['low', 'medium', 'high'].includes(spec.maxRiskTier)) {
    throw new Error('WriteCapabilitySpec requires valid maxRiskTier')
  }
  if (spec.baseRiskTier !== undefined && !['low', 'medium', 'high'].includes(spec.baseRiskTier)) {
    throw new Error('WriteCapabilitySpec requires valid baseRiskTier')
  }
  if (spec.baseRiskTier !== undefined && RISK_TIER_RANK[spec.baseRiskTier] > RISK_TIER_RANK[spec.maxRiskTier]) {
    throw new Error('WriteCapabilitySpec baseRiskTier cannot exceed maxRiskTier')
  }
  if (!VALID_CONCURRENCY_POLICIES.has(spec.concurrencyPolicy)) {
    throw new Error('WriteCapabilitySpec requires valid concurrencyPolicy')
  }
  if (
    !spec.auditSpec ||
    typeof spec.auditSpec.action !== 'string' ||
    spec.auditSpec.action.trim().length === 0 ||
    typeof spec.auditSpec.targetType !== 'string' ||
    spec.auditSpec.targetType.trim().length === 0
  ) {
    throw new Error('WriteCapabilitySpec requires auditSpec with non-empty action and targetType')
  }
  if (
    typeof spec.loadSnapshot !== 'function' ||
    typeof spec.evaluateRiskTier !== 'function' ||
    typeof spec.freeze !== 'function' ||
    typeof spec.authorizeExecution !== 'function' ||
    typeof spec.execute !== 'function'
  ) {
    throw new Error('WriteCapabilitySpec requires loadSnapshot, evaluateRiskTier, freeze, authorizeExecution, and execute')
  }
}

function adaptWriteCapabilitySpec<TInput, TSnapshot, TFrozen>(
  spec: WriteCapabilitySpec<TInput, TSnapshot, TFrozen>,
): SystemOperation {
  assertValidWriteSpec(spec)

  const prepareWithRisk = async (
    actor: SystemActor,
    args: unknown,
  ): Promise<{ prepared: PreparedOperation; riskTier: SystemActionRiskTier }> => {
    const typedInput = args as TInput
    const snapshot = await spec.loadSnapshot(actor, typedInput)
    const evaluatedTier = normalizeRiskTier(spec.evaluateRiskTier(actor, typedInput, snapshot))
    assertRiskWithinMax(evaluatedTier, spec.maxRiskTier)
    const prepared = await spec.freeze(actor, typedInput, snapshot, evaluatedTier)
    let effectiveTier: SystemActionRiskTier = prepared.preview.destructive ? 'high' : evaluatedTier
    if (prepared.preview.riskTier !== undefined) {
      effectiveTier = higherRiskTier(effectiveTier, normalizeRiskTier(prepared.preview.riskTier))
    }
    assertRiskWithinMax(effectiveTier, spec.maxRiskTier)
    return { prepared, riskTier: effectiveTier }
  }

  const normalizedUiRefresh = normalizeUiRefreshCategories(spec.uiRefresh)
  return {
    id: spec.id,
    version: spec.operationVersion,
    title: spec.title,
    topic: spec.topic,
    effect: 'write',
    executor: spec.executor,
    riskTier: spec.baseRiskTier ?? spec.maxRiskTier,
    maxRiskTier: spec.maxRiskTier,
    ...(spec.minProtocolVersion !== undefined ? { minProtocolVersion: spec.minProtocolVersion } : {}),
    ...(normalizedUiRefresh !== undefined ? { uiRefresh: normalizedUiRefresh } : {}),
    input: spec.input,
    roles: spec.roles,
    policyId: spec.policyId,
    capabilitySpecKind: 'write',
    concurrencyPolicy: spec.concurrencyPolicy,
    auditSpec: Object.freeze({ ...spec.auditSpec }),
    schema: spec.publicInputSchema,
    frozenSchema: spec.frozenArgsSchema,
    ...(spec.visible ? { visible: spec.visible } : {}),
    authorize: (actor, args) => spec.authorizeSubject(actor, args as TInput),
    resolveRiskTierAsync: async (actor, args) => {
      const typedInput = args as TInput
      const snapshot = await spec.loadSnapshot(actor, typedInput)
      const tier = normalizeRiskTier(spec.evaluateRiskTier(actor, typedInput, snapshot))
      assertRiskWithinMax(tier, spec.maxRiskTier)
      return tier
    },
    prepareWithRisk,
    prepare: async (actor, args) => (await prepareWithRisk(actor, args)).prepared,
    authorizeExecution: async (actor, execution) => {
      if (execution.operationVersion !== spec.operationVersion) {
        throw new SystemOperationRejected('CONFLICT')
      }
      const typedExecution = execution as SystemActionExecutionContext & { readonly args: TFrozen }
      const approvedTier = execution.preview.riskTier !== undefined
        ? normalizeRiskTier(execution.preview.riskTier)
        : null
      if (spec.evaluateExecutionRiskTier) {
        const currentTier = normalizeRiskTier(await spec.evaluateExecutionRiskTier(actor, typedExecution))
        assertRiskWithinMax(currentTier, spec.maxRiskTier)
        if (approvedTier !== null && RISK_TIER_RANK[currentTier] > RISK_TIER_RANK[approvedTier]) {
          throw new SystemOperationRejected('CONFLICT')
        }
      } else if (spec.recheckRiskOnExecute !== false) {
        const reparsed = spec.publicInputSchema.safeParse(execution.args)
        if (reparsed.success) {
          const snapshot = await spec.loadSnapshot(actor, reparsed.data as TInput)
          const currentTier = normalizeRiskTier(spec.evaluateRiskTier(actor, reparsed.data as TInput, snapshot))
          assertRiskWithinMax(currentTier, spec.maxRiskTier)
          if (approvedTier !== null && RISK_TIER_RANK[currentTier] > RISK_TIER_RANK[approvedTier]) {
            throw new SystemOperationRejected('CONFLICT')
          }
        }
      }
      await spec.authorizeExecution(actor, typedExecution)
    },
    execute: async (actor, execution) => {
      if (execution.operationVersion !== spec.operationVersion) {
        throw new SystemOperationRejected('CONFLICT')
      }
      const typedExecution = execution as SystemActionExecutionContext & { readonly args: TFrozen }
      const receipt = await spec.execute(actor, typedExecution)
      const checked = spec.receiptSchema.safeParse(receipt)
      if (!checked.success) throw new SystemOperationRejected('UNAVAILABLE')
      return checked.data as SystemActionResult
    },
  }
}

/** Adapt a W2 §6.2.1 discriminated ReadCapabilitySpec / WriteCapabilitySpec into a registry-compatible SystemOperation. */
export function adaptCapabilitySpecToOperation<
  TInput = unknown,
  TSnapshot = unknown,
  TFrozen = unknown,
  TOutput = unknown,
>(spec: CapabilitySpec<TInput, TSnapshot, TFrozen, TOutput>): SystemOperation {
  assertValidCommonSpec(spec)
  if (spec.effect === 'read') return adaptReadCapabilitySpec(spec)
  if (spec.effect === 'write') return adaptWriteCapabilitySpec(spec)
  throw new Error('CapabilitySpec effect must be read or write')
}

export interface SystemOperationSecurityMeta {
  readonly id: string
  readonly version: number
  readonly effect: 'read' | 'write'
  readonly riskTier?: SystemActionRiskTier
  readonly maxRiskTier?: SystemActionRiskTier
  readonly policyId?: string
  readonly capabilitySpecKind?: 'read' | 'write'
  readonly concurrencyPolicy?: CapabilityConcurrencyPolicy
  readonly auditSpec?: CapabilityAuditSpec
  readonly wrappedByLegacyWriteGate?: boolean
}

export class SystemOperationRegistry {
  private readonly entries = new Map<string, SystemOperation>()
  private readonly derivedInputSchemas = new Map<string, Readonly<Record<string, unknown>>>()
  /** Deterministic catalog fingerprint bound into V2 HMAC pagination cursors. */
  readonly catalogVersion: string

  constructor(operations: readonly SystemOperation[]) {
    for (const operation of operations) {
      const invalidRead =
        operation.effect === 'read' &&
        (!operation.read ||
          operation.prepare !== undefined ||
          operation.execute !== undefined ||
          operation.frozenSchema !== undefined ||
          operation.authorizeExecution !== undefined)
      const invalidWrite =
        operation.effect === 'write' &&
        (!operation.prepare ||
          !operation.execute ||
          !operation.frozenSchema ||
          !operation.authorizeExecution)
      const invalidEffect = operation.effect !== 'read' && operation.effect !== 'write'
      const invalidProtocol =
        operation.minProtocolVersion !== undefined &&
        operation.minProtocolVersion !== 1 &&
        operation.minProtocolVersion !== 2
      if (
        !/^[a-z][a-z0-9.-]{1,99}$/.test(operation.id) ||
        this.entries.has(operation.id) ||
        !Number.isSafeInteger(operation.version) ||
        operation.version < 1 ||
        invalidEffect ||
        invalidRead ||
        invalidWrite ||
        invalidProtocol
      ) {
        throw new Error('Invalid system operation registration')
      }
      const normalizedUiRefresh = normalizeUiRefreshCategories(operation.uiRefresh)
      this.entries.set(
        operation.id,
        Object.freeze({
          ...operation,
          ...(normalizedUiRefresh !== undefined ? { uiRefresh: normalizedUiRefresh } : {}),
        }),
      )
      this.derivedInputSchemas.set(operation.id, zodToCompactInputSchema(operation.schema))
    }

    const fingerprint = [...this.entries.values()]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(op => [
        op.id,
        op.version,
        op.effect,
        op.executor,
        [...op.roles].sort(),
        op.effect === 'write' ? (op.riskTier ?? 'medium') : null,
        op.minProtocolVersion ?? 1,
      ])
    this.catalogVersion = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex').slice(0, 32)
  }

  private toDescriptor(operation: SystemOperation, riskTierOverride?: SystemActionRiskTier): SystemOperationDescriptor {
    const { id, version, title, topic, effect, executor, input, minProtocolVersion, uiRefresh } = operation
    const inputSchema = this.derivedInputSchemas.get(id)
    return {
      id,
      version,
      title,
      topic,
      effect,
      executor,
      ...(effect === 'write' ? { riskTier: riskTierOverride ?? operation.riskTier ?? 'medium' } : {}),
      ...(minProtocolVersion !== undefined ? { minProtocolVersion } : {}),
      ...(uiRefresh !== undefined && uiRefresh.length > 0 ? { uiRefresh } : {}),
      input,
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    }
  }

  getOperationUiRefresh(id: string): readonly SystemActionRefreshCategory[] | undefined {
    if (typeof id !== 'string') return undefined
    const uiRefresh = this.entries.get(id)?.uiRefresh
    return uiRefresh && uiRefresh.length > 0 ? uiRefresh : undefined
  }

  isOperationRegistered(id: string): boolean {
    return typeof id === 'string' && this.entries.has(id)
  }

  getOperationDescriptor(id: string): SystemOperationDescriptor | null {
    if (typeof id !== 'string') return null
    const operation = this.entries.get(id)
    return operation ? this.toDescriptor(operation) : null
  }

  getOperationSecurityMeta(id: string): SystemOperationSecurityMeta | null {
    if (typeof id !== 'string') return null
    const op = this.entries.get(id)
    if (!op) return null
    return {
      id: op.id,
      version: op.version,
      effect: op.effect,
      ...(op.effect === 'write' ? { riskTier: op.riskTier ?? 'medium' } : {}),
      ...(op.maxRiskTier !== undefined ? { maxRiskTier: op.maxRiskTier } : {}),
      ...(op.policyId !== undefined ? { policyId: op.policyId } : {}),
      ...(op.capabilitySpecKind !== undefined ? { capabilitySpecKind: op.capabilitySpecKind } : {}),
      ...(op.concurrencyPolicy !== undefined ? { concurrencyPolicy: op.concurrencyPolicy } : {}),
      ...(op.auditSpec !== undefined ? { auditSpec: op.auditSpec } : {}),
      ...(op.wrappedByLegacyWriteGate !== undefined
        ? { wrappedByLegacyWriteGate: op.wrappedByLegacyWriteGate }
        : {}),
    }
  }

  listOperationSecurityMeta(): SystemOperationSecurityMeta[] {
    return [...this.entries.values()]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(op => this.getOperationSecurityMeta(op.id)!)
  }

  /** Channel 1 (normal) authorization check: strictly fail-closed on unregistered or retired operation IDs. */
  isRoleAllowedForOperation(role: SystemActor['role'], id: string): boolean {
    if (role !== 'user' && role !== 'admin') return false
    if (typeof id !== 'string' || !id) return false
    const operation = this.entries.get(id)
    if (!operation) return false
    if (id.startsWith('admin.') && role !== 'admin') return false
    return operation.roles.includes(role)
  }

  /**
   * Channel 2/3 (owner_rescue / reconcile) authorization check:
   * - `admin.*` ALWAYS requires `role === 'admin'` (preserves demoted-admin isolation).
   * - Registered operations enforce `roles.includes(role)`.
   * - Retired non-`admin.*` (or retired `admin.*` for an active admin) are allowed ONLY on rescue/reconcile channels.
   */
  isRoleAllowedForRescue(role: SystemActor['role'], id: string): boolean {
    if (role !== 'user' && role !== 'admin') return false
    if (typeof id !== 'string' || !id) return false
    if (id.startsWith('admin.') && role !== 'admin') return false
    const operation = this.entries.get(id)
    if (!operation) return true
    return operation.roles.includes(role)
  }

  private async find(actor: SystemActor, id: string): Promise<SystemOperation> {
    const operation = this.entries.get(id)
    if (!operation || !operation.roles.includes(actor.role) || (operation.visible && !await operation.visible(actor))) throw new SystemOperationRejected('FORBIDDEN')
    return operation
  }
  async catalog(
    actor: SystemActor,
    after = '',
    limit = 30,
    filter?: SystemOperationCatalogFilter,
  ): Promise<{ items: SystemOperationDescriptor[]; next: string | null }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || after.length > 100) {
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    if (filter !== undefined) {
      if (filter.topic !== undefined && (typeof filter.topic !== 'string' || filter.topic.length === 0 || filter.topic.length > 100)) {
        throw new SystemOperationRejected('INVALID_INPUT')
      }
      if (filter.effect !== undefined && filter.effect !== 'read' && filter.effect !== 'write') {
        throw new SystemOperationRejected('INVALID_INPUT')
      }
      if (filter.query !== undefined && (typeof filter.query !== 'string' || filter.query.length === 0 || filter.query.length > 200)) {
        throw new SystemOperationRejected('INVALID_INPUT')
      }
    }
    const normalizedTopic = filter?.topic?.trim().toLowerCase()
    const queryTokens = filter?.query
      ? filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
      : []

    const visible: SystemOperationDescriptor[] = []
    for (const operation of [...this.entries.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
      if (operation.id <= after || !operation.roles.includes(actor.role)) continue
      if (normalizedTopic && operation.topic.toLowerCase() !== normalizedTopic) continue
      if (filter?.effect && operation.effect !== filter.effect) continue
      if (queryTokens.length > 0) {
        const haystack = `${operation.id} ${operation.title} ${operation.topic}`.toLowerCase()
        if (!queryTokens.every(token => haystack.includes(token))) continue
      }
      if (operation.visible && !await operation.visible(actor)) continue
      visible.push(this.toDescriptor(operation))
      if (visible.length > limit) break
    }
    const items = visible.slice(0, limit)
    return { items, next: visible.length > limit ? items.at(-1)?.id ?? null : null }
  }
  private evaluateRiskTier(operation: SystemOperation, actor: SystemActor, args: unknown): SystemActionRiskTier {
    const tier = operation.resolveRiskTier ? operation.resolveRiskTier(actor, args) : (operation.riskTier ?? 'medium')
    if (tier === 'low' || tier === 'medium' || tier === 'high') return tier
    return 'high'
  }
  private parse(operation: SystemOperation, raw: unknown): unknown {
    const result = operation.schema.safeParse(raw)
    if (!result.success) {
      const fields = extractSafeZodInvalidFields(result.error.issues)
      if (fields.length > 0) throw new SystemOperationInvalidInputError(fields)
      throw new SystemOperationRejected('INVALID_INPUT')
    }
    return result.data
  }
  private frozen(operation: SystemOperation, args: unknown): unknown {
    const result = operation.frozenSchema?.safeParse(args)
    if (!result?.success || !isDeepStrictEqual(result.data, args)) throw new SystemOperationRejected('INVALID_INPUT')
    return args
  }
  async read(actor: SystemActor, id: string, raw: unknown): Promise<unknown> {
    const operation = await this.find(actor, id)
    if (operation.effect !== 'read' || !operation.read) throw new SystemOperationRejected('INVALID_INPUT')
    const args = this.parse(operation, raw)
    await operation.authorize(actor, args)
    return operation.read(actor, args)
  }
  /** Fresh permission and input validation also precede an owner-only idempotent receipt replay. */
  async authorizePreparation(actor: SystemActor, id: string, raw: unknown): Promise<{ riskTier: SystemActionRiskTier }> {
    const operation = await this.find(actor, id)
    if (operation.effect !== 'write') throw new SystemOperationRejected('INVALID_INPUT')
    const args = this.parse(operation, raw)
    await operation.authorize(actor, args)
    const riskTier = operation.resolveRiskTierAsync
      ? normalizeRiskTier(await operation.resolveRiskTierAsync(actor, args))
      : this.evaluateRiskTier(operation, actor, args)
    if (operation.maxRiskTier !== undefined) assertRiskWithinMax(riskTier, operation.maxRiskTier)
    return { riskTier }
  }
  async prepare(actor: SystemActor, id: string, raw: unknown): Promise<{ operation: SystemOperationDescriptor; prepared: PreparedOperation; riskTier: SystemActionRiskTier }> {
    const operation = await this.find(actor, id)
    if (operation.effect !== 'write' || !operation.prepare) throw new SystemOperationRejected('INVALID_INPUT')
    const args = this.parse(operation, raw)
    await operation.authorize(actor, args)
    let resolvedTier: SystemActionRiskTier
    let prepared: PreparedOperation
    if (operation.prepareWithRisk) {
      const outcome = await operation.prepareWithRisk(actor, args)
      resolvedTier = outcome.riskTier
      prepared = outcome.prepared
    } else {
      resolvedTier = this.evaluateRiskTier(operation, actor, args)
      prepared = await operation.prepare(actor, args)
    }
    this.frozen(operation, prepared.args)
    const effectiveTier: SystemActionRiskTier = prepared.preview.destructive ? 'high' : resolvedTier
    if (operation.maxRiskTier !== undefined) assertRiskWithinMax(effectiveTier, operation.maxRiskTier)
    const preview: SystemActionPreview = { ...prepared.preview, riskTier: effectiveTier }
    return {
      operation: this.toDescriptor(operation, effectiveTier),
      prepared: { ...prepared, preview },
      riskTier: effectiveTier,
    }
  }
  async execute(actor: SystemActor, execution: SystemActionExecutionContext): Promise<SystemActionResult> {
    if (actor.userId !== execution.userId) throw new SystemOperationRejected('FORBIDDEN')
    const operation = await this.find(actor, execution.operationId)
    if (operation.effect !== 'write' || !operation.execute || !operation.authorizeExecution || operation.version !== execution.operationVersion) throw new SystemOperationRejected('CONFLICT')
    const args = this.frozen(operation, execution.args)
    const frozenExecution: SystemActionExecutionContext = { ...execution, args }
    await operation.authorizeExecution(actor, frozenExecution)
    return operation.execute(actor, frozenExecution)
  }
}
