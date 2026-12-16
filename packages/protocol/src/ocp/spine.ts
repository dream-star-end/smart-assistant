import { type Static, type TSchema, type TUnsafe, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

type Brand<T, Name extends string> = T & { readonly __ocpBrand: Name }

// Keep the native TypeBox kind for Check/Compile; refine Static only after validation.
function branded<Name extends string, T extends string | number = string>(schema: TSchema) {
  return schema as TUnsafe<Brand<T, Name>>
}
function constructorFor<S extends TSchema>(schema: S, name: string) {
  return (value: unknown): Static<S> => {
    if (!Value.Check(schema, value)) throw new TypeError(`Invalid ${name}`)
    return value
  }
}

export const SchemaVersionSchema = branded<'SchemaVersion', 1>(Type.Literal(1))
export const TraceparentSchema = branded<'Traceparent'>(
  Type.String({
    pattern: '^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$',
  }),
)
const uuidPattern = '^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
export const RootTaskIdSchema = branded<'RootTaskId'>(Type.String({ pattern: uuidPattern }))
export const ProcessIdSchema = branded<'ProcessId'>(
  Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]*$' }),
)
// JSON decimal strings preserve the entire positive PG bigint range without rounding.
const maxEpoch = '9223372036854775807'
const smallerPrefixes = Array.from(maxEpoch, (digit, i) =>
  Number(digit) > Number(i === 0)
    ? `${maxEpoch.slice(0, i)}[${i === 0 ? 1 : 0}-${Number(digit) - 1}][0-9]{${18 - i}}`
    : null,
).filter(Boolean)
export const LeaseEpochSchema = branded<'LeaseEpoch'>(
  Type.String({
    pattern: `^(?:[1-9][0-9]{0,17}|${smallerPrefixes.join('|')}|${maxEpoch})$`,
  }),
)
export const StepSeqSchema = branded<'StepSeq', number>(
  Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
)
// Stable logical operation UUID, never a concatenation of retry coordinates.
export const EffectIdSchema = branded<'EffectId'>(Type.String({ pattern: uuidPattern }))
export const CapabilityRefSchema = branded<'CapabilityRef'>(
  Type.String({
    pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]*@[0-9]+(?:[.][0-9]+){0,2}$',
  }),
)
export const ArtifactDigestSchema = branded<'ArtifactDigest'>(
  Type.String({ pattern: '^sha256:[a-f0-9]{64}$' }),
)
export const BuildShaSchema = branded<'BuildSha'>(
  Type.String({ pattern: '^[a-f0-9]{40}(?:[a-f0-9]{24})?$' }),
)
export type SchemaVersion = Static<typeof SchemaVersionSchema>
export const SchemaVersion = constructorFor(SchemaVersionSchema, 'SchemaVersion')
export type Traceparent = Static<typeof TraceparentSchema>
export const Traceparent = constructorFor(TraceparentSchema, 'Traceparent')
export type RootTaskId = Static<typeof RootTaskIdSchema>
export const RootTaskId = constructorFor(RootTaskIdSchema, 'RootTaskId')
export type ProcessId = Static<typeof ProcessIdSchema>
export const ProcessId = constructorFor(ProcessIdSchema, 'ProcessId')
export type LeaseEpoch = Static<typeof LeaseEpochSchema>
export const LeaseEpoch = constructorFor(LeaseEpochSchema, 'LeaseEpoch')
export type StepSeq = Static<typeof StepSeqSchema>
export const StepSeq = constructorFor(StepSeqSchema, 'StepSeq')
export type EffectId = Static<typeof EffectIdSchema>
export const EffectId = constructorFor(EffectIdSchema, 'EffectId')
export type CapabilityRef = Static<typeof CapabilityRefSchema>
export const CapabilityRef = constructorFor(CapabilityRefSchema, 'CapabilityRef')
export type ArtifactDigest = Static<typeof ArtifactDigestSchema>
export const ArtifactDigest = constructorFor(ArtifactDigestSchema, 'ArtifactDigest')
export type BuildSha = Static<typeof BuildShaSchema>
export const BuildSha = constructorFor(BuildShaSchema, 'BuildSha')

export const OcpEnvelopeSchema = Type.Object(
  {
    schema_v: SchemaVersionSchema,
    traceparent: TraceparentSchema,
    root_task_id: RootTaskIdSchema,
    process_id: ProcessIdSchema,
    parent_process_id: Type.Optional(ProcessIdSchema),
    lease_epoch: LeaseEpochSchema,
    step_seq: StepSeqSchema,
    event_seq: Type.Optional(StepSeqSchema),
    effect_id: Type.Optional(EffectIdSchema),
    capability_ref: Type.Optional(CapabilityRefSchema),
    artifact_digest: Type.Optional(ArtifactDigestSchema),
    build_sha: BuildShaSchema,
    runtime_digest: Type.Optional(ArtifactDigestSchema),
  },
  { additionalProperties: false },
)
export type OcpEnvelope = Static<typeof OcpEnvelopeSchema>
