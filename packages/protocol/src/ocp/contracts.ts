import { type Static, type TProperties, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import {
  ArtifactDigestSchema,
  BuildShaSchema,
  CapabilityRefSchema,
  EffectIdSchema,
  LeaseEpochSchema,
  ProcessIdSchema,
  RootTaskIdSchema,
  StepSeqSchema,
  TraceparentSchema,
} from './spine.js'

function record<P extends TProperties>(properties: P) {
  return Type.Object(properties, { additionalProperties: false })
}
function choices<const T extends string[]>(...values: T) {
  return Type.Union(values.map((value) => Type.Literal<T[number]>(value)))
}
const id = Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$' })
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })

// OCP-01. Derive from the strongest declared effect; never trust a caller-supplied risk.
const effect = choices(
  'read',
  'write-reversible',
  'write-irreversible',
  'external-publish',
  'money',
)
const level = choices('L0', 'L1', 'L2', 'L3')
export const CapabilityManifestSchema = record({
  capability_ref: CapabilityRefSchema,
  effects: Type.Array(effect, { minItems: 1, uniqueItems: true }),
})
export type CapabilityManifest = Static<typeof CapabilityManifestSchema>
export function deriveRiskLevel(
  effects: readonly CapabilityManifest['effects'][number][],
): Static<typeof level> {
  if (!Value.Check(CapabilityManifestSchema.properties.effects, effects))
    throw new TypeError('Invalid effects')
  if (effects.includes('money') || effects.includes('external-publish')) return 'L3'
  if (effects.includes('write-irreversible')) return 'L2'
  return effects.includes('write-reversible') ? 'L1' : 'L0'
}
export const LimitSpecSchema = record({
  id,
  level,
  value: Type.Number({ minimum: 0 }),
  rationale: Type.String({ pattern: '\\S' }),
  onHit: choices('reject', 'defer', 'truncate', 'warn'),
  expiresAfter: Type.Integer({
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    description: 'TTL in seconds',
  }),
})
export type LimitSpec = Static<typeof LimitSpecSchema>
export const MetricsRegistryItemSchema = record({
  name: id,
  unit: id,
  kind: choices('counter', 'gauge', 'histogram'),
  owner: id,
})
export type MetricsRegistryItem = Static<typeof MetricsRegistryItemSchema>

// OCP-02
export const AgentProcessStateSchema = choices(
  'CREATED',
  'RUNNING',
  'SUSPENDED',
  'WAITING_HUMAN',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
)
export type AgentProcessState = Static<typeof AgentProcessStateSchema>
const owner = { process_id: ProcessIdSchema, lease_epoch: LeaseEpochSchema }
const step = { ...owner, root_task_id: RootTaskIdSchema, step_seq: StepSeqSchema }
export const StepJournalEntrySchema = record({
  ...step,
  state: AgentProcessStateSchema,
  event_seq: StepSeqSchema,
})
export type StepJournalEntry = Static<typeof StepJournalEntrySchema>
export const EffectIntentSchema = record({
  ...step,
  effect_id: EffectIdSchema,
  capability_ref: CapabilityRefSchema,
  status: choices('INTENT', 'COMMITTED', 'FAILED', 'UNKNOWN'),
})
export type EffectIntent = Static<typeof EffectIntentSchema>

// OCP-03
export const EngineTerminalErrorClassSchema = choices('PERMANENT', 'RETRYABLE', 'REAUTH', 'RESYNC')
export type EngineTerminalErrorClass = Static<typeof EngineTerminalErrorClassSchema>
export const RemoteLaunchFenceSchema = record({
  session_id: id,
  launch_id: id,
  lease_epoch: LeaseEpochSchema,
})
export type RemoteLaunchFence = Static<typeof RemoteLaunchFenceSchema>
const authority = { user_explicit_model: Type.Union([id, Type.Null()]), actual_model: id }
export const ModelAuthorityAssertionSchema = record(authority)
export type ModelAuthorityAssertion = Static<typeof ModelAuthorityAssertionSchema>
export function assertNoBlackboxDowngrade({
  user_explicit_model,
  actual_model,
}: ModelAuthorityAssertion): void {
  if (
    !Value.Check(ModelAuthorityAssertionSchema, { user_explicit_model, actual_model }) ||
    (user_explicit_model !== null && user_explicit_model !== actual_model)
  ) {
    throw new Error('Model authority mismatch')
  }
}

// OCP-04/05
export const CapabilityTokenClaimSchema = record({
  ...owner,
  capability_ref: CapabilityRefSchema,
  sub: id,
  aud: id,
  exp: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
})
export type CapabilityTokenClaim = Static<typeof CapabilityTokenClaimSchema>
const truncated = {
  truncated: Type.Literal(true),
  shown: count,
  total: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
}
export const BoundedTruncationReceiptSchema = Type.Union([
  record({ truncated: Type.Literal(false), shown: count, total: count }),
  record({ ...truncated, artifactRef: ArtifactDigestSchema, nextCursor: Type.Optional(id) }),
  record({ ...truncated, nextCursor: id }),
])
export type BoundedTruncationReceipt = Static<typeof BoundedTruncationReceiptSchema>
// JSON Schema cannot compare sibling counts.
export function assertBoundedTruncationReceipt(
  value: unknown,
): asserts value is BoundedTruncationReceipt {
  if (
    !Value.Check(BoundedTruncationReceiptSchema, value) ||
    (value.truncated ? value.shown >= value.total : value.shown !== value.total)
  ) {
    throw new TypeError('Inconsistent truncation receipt')
  }
}
export const VfsSnapshotUriSchema = Type.String({
  pattern:
    '^vfs://[a-zA-Z0-9_-][a-zA-Z0-9._-]*@[a-zA-Z0-9_-][a-zA-Z0-9._-]*(?:/(?![.]{1,2}(?:/|$))[^/?#%\\\\\\s]+)+$',
})
export type VfsSnapshotUri = Static<typeof VfsSnapshotUriSchema>

// OCP-06/07. Epoch milliseconds; half-open valid time and inclusive knowledge cutoff.
export const DualTemporalMetadataSchema = record({
  validFrom: count,
  validTo: Type.Union([count, Type.Null()]),
  recordedAt: count,
  supersededBy: Type.Union([id, Type.Null()]),
})
export type DualTemporalMetadata = Static<typeof DualTemporalMetadataSchema>
export function isValidAsOf(row: DualTemporalMetadata, asOf: number, knownAt = asOf): boolean {
  return (
    Value.Check(DualTemporalMetadataSchema, row) &&
    Value.Check(count, asOf) &&
    Value.Check(count, knownAt) &&
    row.recordedAt <= knownAt &&
    row.validFrom <= asOf &&
    (row.validTo === null ? row.supersededBy === null : asOf < row.validTo)
  )
}

// OCP-08. Closed payloads: no arbitrary prompt, output or credential fields.
const telemetry = {
  traceparent: TraceparentSchema,
  pii_class: choices('none', 'pseudonymous', 'redacted'),
  build_sha: BuildShaSchema,
  at: count,
}
export const OcpTelemetryEventSchema = Type.Union([
  record({ ...telemetry, event: Type.Literal('llm.call'), ...authority }),
  record({ ...telemetry, event: Type.Literal('limit.hit'), limit_id: id }),
  record({
    ...telemetry,
    event: choices(
      'turn.lifecycle',
      'tool.call',
      'persist.batch',
      'gate.run',
      'release.event',
      'ui.signal',
    ),
  }),
])
export type OcpTelemetryEvent = Static<typeof OcpTelemetryEventSchema>
