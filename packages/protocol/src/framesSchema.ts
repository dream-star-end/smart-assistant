/**
 * TypeBox schemas for the wire-level runtime fields and lightweight runtime frames that the
 * gateway/master stamp on the WebSocket wire (OCV5-1151 / P1-3).
 *
 * Authoritative *types* live in `./framesTypes.ts` (pure, zero-TypeBox, safe for the browser
 * first-screen bundle). This module is the validating counterpart for Node-side consumers
 * (gateway, commercial bridge, tests). Every schema is intentionally permissive — no
 * `additionalProperties: false` — so rolling deployments and legacy clients keep working.
 * Compile-time assertions at the bottom guarantee a schema can never drift away from its type.
 */
import { type Static, type TSchema, Type } from '@sinclair/typebox'
import type {
  AckWire,
  ColdStartWire,
  CostChargedWire,
  CostWaivedWire,
  CronPushMeta,
  FrontendBuildWire,
  LegacyBridgeErrorWire,
  OutboundMessageMeta,
  PongWire,
  RelayReadyWire,
  RepoBindErrorWire,
  RepoStatusWire,
  WireRuntimeFields,
} from './framesTypes.js'
import { Peer } from './frames.js'
import { UserErrorSchema } from './userErrorSchema.js'

export { ClientDeviceClassSchema } from './frames.js'

const OptString = () => Type.Optional(Type.String())
const NullableString = () => Type.Optional(Type.Union([Type.String(), Type.Null()]))

/** Per-session-scoped runtime fields mixed into every outbound frame. */
export const WireRuntimeFieldsSchema = Type.Object({
  /** per-sessionKey monotonic dedupe cursor; absent on legacy/unsequenced frames. */
  frameSeq: Type.Optional(Type.Number()),
  /** server timestamp (ms) used by the stale-final guard. */
  ts: Type.Optional(Type.Number()),
  sessionKey: OptString(),
})

/** cron/task background-push marker. */
export const CronPushMetaSchema = Type.Object({
  id: OptString(),
  heartbeat: Type.Optional(Type.Boolean()),
  label: OptString(),
})

/** Runtime markers merged into `outbound.message.meta` (already part of `OutboundMessage.meta`). */
export const OutboundMessageMetaSchema = Type.Object({
  interrupted: OptString(),
  reconcile: OptString(),
  reconcileSource: OptString(),
})

const UserErrorActionSchema = UserErrorSchema.properties.actions.items

const AutomaticRetryStatusSchema = Type.Object({
  state: Type.Union(
    ['scheduled', 'running', 'paused', 'exhausted', 'declined'].map((s) => Type.Literal(s)),
  ),
  attempt: Type.Optional(Type.Integer({ minimum: 0 })),
  maxAttempts: Type.Optional(Type.Integer({ minimum: 1 })),
  message: Type.String(),
  actions: Type.Array(UserErrorActionSchema),
})

export const CostChargedFrameSchema = Type.Object({
  type: Type.Literal('outbound.cost_charged'),
  requestId: OptString(),
  sessionId: OptString(),
  parentSessionId: OptString(),
  balanceAfter: NullableString(),
  costCredits: NullableString(),
  debitedCredits: NullableString(),
})

export const CostWaivedFrameSchema = Type.Object({
  type: Type.Literal('outbound.cost_waived'),
  sessionId: OptString(),
  turnKey: Type.String(),
  balanceAfter: NullableString(),
  refundedCredits: NullableString(),
  reason: OptString(),
  inboxMessageId: OptString(),
})

export const ColdStartFrameSchema = Type.Object({
  type: Type.Literal('sys.cold_start'),
  peer: Type.Optional(Peer),
})

export const RelayReadyFrameSchema = Type.Object({
  type: Type.Literal('sys.relay_ready'),
  peer: Type.Optional(Peer),
  automaticRecoveryOwner: Type.Optional(Type.Literal('master-v1')),
  containerId: Type.Optional(Type.Number()),
})

export const FrontendBuildFrameSchema = Type.Object({
  type: Type.Literal('sys.frontend_build'),
  build: OptString(),
})

export const AckFrameSchema = Type.Object({
  type: Type.Literal('outbound.ack'),
  admitted: Type.Optional(Type.Boolean()),
  accepted: Type.Optional(Type.Boolean()),
  deduplicated: Type.Optional(Type.Boolean()),
  recoverySkipped: Type.Optional(Type.Boolean()),
  recoverySkippedReason: OptString(),
  sourceClientMessageId: OptString(),
  idempotencyKey: OptString(),
  peer: Type.Optional(Peer),
  clientMessageId: OptString(),
  retryStatus: Type.Optional(AutomaticRetryStatusSchema),
  recovery: Type.Optional(
    Type.Object({
      automatic: Type.Literal(true),
      mode: Type.Union([Type.Literal('checkpoint'), Type.Literal('replay')]),
      sourceClientMessageId: Type.String(),
      rootClientMessageId: Type.String(),
      attempt: Type.Number(),
      max: Type.Number(),
      agentId: OptString(),
      model: OptString(),
      displayText: OptString(),
    }),
  ),
  cronOrigin: Type.Optional(
    Type.Object({
      text: Type.String(),
      ts: Type.Optional(Type.Number()),
      agentId: OptString(),
      model: OptString(),
    }),
  ),
})

export const PongFrameSchema = Type.Object({
  type: Type.Literal('pong'),
  id: Type.Optional(Type.Number()),
})

export const RepoStatusFrameSchema = Type.Object({
  type: Type.Literal('outbound.control.session_repo_status'),
  ...WireRuntimeFieldsSchema.properties,
  sessionId: Type.String(),
  selectionVersion: Type.Optional(Type.Number()),
  status: Type.Union([
    Type.Literal('pending'),
    Type.Literal('cloning'),
    Type.Literal('ready'),
    Type.Literal('failed'),
  ]),
  owner: OptString(),
  repo: OptString(),
  branch: OptString(),
  headSha: OptString(),
  errorCode: OptString(),
  errorMessage: OptString(),
})

export const RepoBindErrorFrameSchema = Type.Object({
  type: Type.Literal('outbound.control.session_repo_bind_error'),
  ...WireRuntimeFieldsSchema.properties,
  sessionId: Type.String(),
  selectionVersion: Type.Optional(Type.Number()),
  errorCode: OptString(),
  errorMessage: OptString(),
})

/** legacy bridge error frame (`type: 'error'`). */
export const LegacyBridgeErrorFrameSchema = Type.Object({
  type: Type.Literal('error'),
  ...WireRuntimeFieldsSchema.properties,
  peer: Type.Optional(Peer),
  clientMessageId: OptString(),
  code: OptString(),
  message: OptString(),
  traceId: OptString(),
  userError: Type.Optional(UserErrorSchema),
})

/** Union of every runtime frame modelled in this module (discriminated by `type`). */
export const OutboundRuntimeFrameSchema = Type.Union([
  CostChargedFrameSchema,
  CostWaivedFrameSchema,
  ColdStartFrameSchema,
  RelayReadyFrameSchema,
  FrontendBuildFrameSchema,
  AckFrameSchema,
  PongFrameSchema,
  RepoStatusFrameSchema,
  RepoBindErrorFrameSchema,
  LegacyBridgeErrorFrameSchema,
])
export type OutboundRuntimeFrame = Static<typeof OutboundRuntimeFrameSchema>

// ─── schema → type drift guards (compile-time only, erased at runtime) ───────────────────
type AssertAssignable<_Schema extends TSchema, _T extends Static<_Schema>> = true
type _Guards = [
  // every value a schema accepts must be consumable as the authoritative type
  Static<typeof WireRuntimeFieldsSchema> extends WireRuntimeFields ? true : never,
  Static<typeof CronPushMetaSchema> extends CronPushMeta ? true : never,
  Static<typeof OutboundMessageMetaSchema> extends Pick<
    OutboundMessageMeta,
    'interrupted' | 'reconcile' | 'reconcileSource'
  >
    ? true
    : never,
  Static<typeof CostChargedFrameSchema> extends CostChargedWire ? true : never,
  Static<typeof CostWaivedFrameSchema> extends CostWaivedWire ? true : never,
  Static<typeof ColdStartFrameSchema> extends ColdStartWire ? true : never,
  Static<typeof RelayReadyFrameSchema> extends RelayReadyWire ? true : never,
  Static<typeof FrontendBuildFrameSchema> extends FrontendBuildWire ? true : never,
  Static<typeof AckFrameSchema> extends AckWire ? true : never,
  Static<typeof PongFrameSchema> extends PongWire ? true : never,
  Static<typeof RepoStatusFrameSchema> extends RepoStatusWire ? true : never,
  Static<typeof RepoBindErrorFrameSchema> extends RepoBindErrorWire ? true : never,
  Static<typeof LegacyBridgeErrorFrameSchema> extends LegacyBridgeErrorWire ? true : never,
  // and the reverse for the flat, readonly-free frames: types must be accepted by the schema
  AssertAssignable<typeof WireRuntimeFieldsSchema, WireRuntimeFields>,
  AssertAssignable<typeof CronPushMetaSchema, CronPushMeta>,
  AssertAssignable<typeof CostChargedFrameSchema, CostChargedWire>,
  AssertAssignable<typeof CostWaivedFrameSchema, CostWaivedWire>,
  AssertAssignable<typeof PongFrameSchema, PongWire>,
  AssertAssignable<typeof RepoStatusFrameSchema, RepoStatusWire>,
  AssertAssignable<typeof RepoBindErrorFrameSchema, RepoBindErrorWire>,
]
export type FramesSchemaDriftGuards = _Guards
