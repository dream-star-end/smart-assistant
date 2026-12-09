/**
 * Core 7-Domain REST API Protocol Contracts (TypeBox Single Source of Truth).
 *
 * Covers the seven high-frequency HTTP contract domains grounded directly in
 * Master (`packages/commercial/src/http/`), Gateway (`packages/gateway/src/routes/`) and
 * Web (`packages/web-react/src/lib/`):
 *   1. sessions         — GET /api/sessions/list, GET|PUT|PATCH|DELETE /api/sessions/:id
 *   2. billing          — GET /api/subscription/me, GET /api/subscription/plans, GET /api/me/usage
 *   3. pendingDecisions — GET /api/me/pending-decisions, POST /api/me/pending-decisions/:id/resolve
 *   4. sites            — GET /api/sites, GET|PATCH /api/sites/:slug
 *   5. models           — GET /api/public/models
 *   6. auth             — POST /api/auth/login|refresh|logout, GET /api/me
 *   7. projects         — GET|POST /api/chat-projects, PATCH|DELETE /api/chat-projects/:id,
 *                         POST /api/chat-projects/:id/restore
 *
 * Wire-compat policy (OCV5-1151): every object schema is deliberately open (no
 * `additionalProperties: false`) so legacy clients/servers can pass extra fields through; new
 * fields must be `Type.Optional`. Browser consumers import the pure-type mirror
 * `@openclaude/protocol/httpContractsTypes` (zero TypeBox runtime).
 *
 * L0 Contract Invariant (R2-contract-node): ZERO `node:*` imports allowed here.
 */
import { type Static, type TSchema, Type } from '@sinclair/typebox'

export const HTTP_REST_CONTRACT_DOMAINS = [
  'sessions',
  'billing',
  'pendingDecisions',
  'sites',
  'models',
  'auth',
  'projects',
  'bootstrap',
] as const
export type HttpRestContractDomain = (typeof HTTP_REST_CONTRACT_DOMAINS)[number]

// ─── 1. Sessions ─────────────────────────────────────────────────────────────
export const SessionRunStateSchema = Type.Union([Type.Literal('running'), Type.Literal('idle')])
export type SessionRunStateContract = Static<typeof SessionRunStateSchema>
export const SessionLastOutcomeSchema = Type.Union([Type.Literal('completed'), Type.Literal('interrupted'), Type.Literal('crashed'), Type.Literal('not_accepted'), Type.Literal('executed_error')])
export type SessionLastOutcomeContract = Static<typeof SessionLastOutcomeSchema>
export const SessionMetaContractSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  agentId: Type.String({ minLength: 1 }),
  title: Type.String(),
  pinned: Type.Boolean(),
  createdAt: Type.Number(),
  lastAt: Type.Number(),
  messageCount: Type.Integer({ minimum: 0 }),
  updatedAt: Type.Number(),
  modelId: Type.Optional(Type.String()),
  projectId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  runState: Type.Optional(SessionRunStateSchema),
  lastOutcome: Type.Optional(Type.Union([SessionLastOutcomeSchema, Type.Null()])),
  lastErrorCode: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  archived: Type.Optional(Type.Boolean()),
  unread: Type.Optional(Type.Boolean()),
  lastMessagePreview: Type.Optional(Type.String()),
})
export type SessionMetaContract = Static<typeof SessionMetaContractSchema>
export const SessionListQuerySchema = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  before: Type.Optional(Type.Number()),
  includeArchived: Type.Optional(Type.Boolean()),
})
export type SessionListQueryContract = Static<typeof SessionListQuerySchema>
export const SessionListResponseSchema = Type.Object({ sessions: Type.Array(SessionMetaContractSchema), nextCursor: Type.Optional(Type.Number()) })
export type SessionListResponseContract = Static<typeof SessionListResponseSchema>
export const PutSessionRequestSchema = Type.Object({
  agentId: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  pinned: Type.Optional(Type.Boolean()),
  createdAt: Type.Optional(Type.Number()),
  lastAt: Type.Optional(Type.Number()),
  messages: Type.Optional(Type.Array(Type.Unknown())),
  modelId: Type.Optional(Type.String()),
  _baseSyncedAt: Type.Optional(Type.Number()),
})
export type PutSessionRequestContract = Static<typeof PutSessionRequestSchema>

/**
 * PUT /api/sessions/:id 200 response variants (grounded in `packages/gateway/src/routes/clientSessions.ts:1085-1117`):
 *   - Upsert applied: `{ ok: true, applied: true, updatedAt }`
 *   - Ensure probe hit existing active row (no-op): `{ ok: true, applied: false, existed: true }`
 */
export const PutSessionAppliedResponseSchema = Type.Object({ ok: Type.Literal(true), applied: Type.Literal(true), updatedAt: Type.Number() })
export type PutSessionAppliedResponseContract = Static<typeof PutSessionAppliedResponseSchema>
export const PutSessionExistedResponseSchema = Type.Object({ ok: Type.Literal(true), applied: Type.Literal(false), existed: Type.Literal(true) })
export type PutSessionExistedResponseContract = Static<typeof PutSessionExistedResponseSchema>
export const PutSessionResponseSchema = Type.Union([PutSessionAppliedResponseSchema, PutSessionExistedResponseSchema])
export type PutSessionResponseContract = Static<typeof PutSessionResponseSchema>

// ─── 2. Billing ──────────────────────────────────────────────────────────────

/** Dual-wallet balance breakdown; all credit fields are exact BigInt strings (never JS number). */
export const BillingBalanceBreakdownSchema = Type.Object({
  wallet: Type.String({ minLength: 1 }),
  period: Type.String({ minLength: 1 }),
  total: Type.String({ minLength: 1 }),
})
export type BillingBalanceBreakdownContract = Static<typeof BillingBalanceBreakdownSchema>
export const BillingSubscriptionSummarySchema = Type.Object({
  plan_code: Type.String({ minLength: 1 }),
  plan_name: Type.String(),
  status: Type.String({ minLength: 1 }),
  period_start: Type.String(),
  period_end: Type.String(),
  period_credits: Type.String({ minLength: 1 }),
  monthly_credits: Type.String({ minLength: 1 }),
  price_cents: Type.String({ minLength: 1 }),
  tier: Type.Integer({ minimum: 0 }),
  paid: Type.Boolean(),
})
export type BillingSubscriptionSummaryContract = Static<typeof BillingSubscriptionSummarySchema>
export const BillingSubscriptionMeResponseSchema = Type.Object({
  ok: Type.Boolean(),
  data: Type.Object({
    subscription: BillingSubscriptionSummarySchema,
    balance: BillingBalanceBreakdownSchema,
  }),
})
export type BillingSubscriptionMeResponseContract = Static<
  typeof BillingSubscriptionMeResponseSchema
>

// ─── 3. Pending Decisions ────────────────────────────────────────────────────
export const PendingDecisionSourceSchema = Type.Union([Type.Literal('turn_permission'), Type.Literal('connector_write'), Type.Literal('taskboard'), Type.Literal('browser_handoff')])
export const PendingDecisionStatusSchema = Type.Union([Type.Literal('pending'), Type.Literal('approved'), Type.Literal('denied'), Type.Literal('expired'), Type.Literal('cancelled')])
export const PendingDecisionActionSchema = Type.Union([Type.Literal('approve'), Type.Literal('deny')])
export const PendingDecisionRiskLevelSchema = Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high'), Type.Literal('critical')])
export const PendingDecisionItemSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  source: PendingDecisionSourceSchema,
  sourceId: Type.String({ minLength: 1 }),
  userId: Type.String({ minLength: 1 }),
  sessionId: Type.Union([Type.String(), Type.Null()]),
  title: Type.String(),
  summary: Type.String(),
  riskLevel: PendingDecisionRiskLevelSchema,
  status: PendingDecisionStatusSchema,
  metadata: Type.Record(Type.String(), Type.Unknown()),
  createdAt: Type.String({ minLength: 1 }),
  expiresAt: Type.Union([Type.String(), Type.Null()]),
  allowedActions: Type.Array(PendingDecisionActionSchema),
})
export type PendingDecisionItemContract = Static<typeof PendingDecisionItemSchema>
export const PendingDecisionWarningSchema = Type.Object({
  source: PendingDecisionSourceSchema,
  code: Type.String({ minLength: 1 }),
  message: Type.String(),
})
export type PendingDecisionWarningContract = Static<typeof PendingDecisionWarningSchema>
export const ListPendingDecisionsQuerySchema = Type.Object({
  source: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
})
export type ListPendingDecisionsQueryContract = Static<typeof ListPendingDecisionsQuerySchema>
export const ListPendingDecisionsResponseSchema = Type.Object({
  items: Type.Array(PendingDecisionItemSchema),
  counts: Type.Object({
    total: Type.Integer({ minimum: 0 }),
    bySource: Type.Object({
      turn_permission: Type.Integer({ minimum: 0 }),
      connector_write: Type.Integer({ minimum: 0 }),
      taskboard: Type.Integer({ minimum: 0 }),
      browser_handoff: Type.Integer({ minimum: 0 }),
    }),
  }),
  warnings: Type.Optional(Type.Array(PendingDecisionWarningSchema)),
  generatedAt: Type.String({ minLength: 1 }),
})
export type ListPendingDecisionsResponseContract = Static<
  typeof ListPendingDecisionsResponseSchema
>
export const ResolvePendingDecisionRequestSchema = Type.Object({
  decision: PendingDecisionActionSchema,
  reason: Type.Optional(Type.String()),
  idempotencyKey: Type.Optional(Type.String()),
  originChannel: Type.Optional(Type.String()),
})
export type ResolvePendingDecisionRequestContract = Static<
  typeof ResolvePendingDecisionRequestSchema
>
export const ResolvePendingDecisionResponseSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  source: PendingDecisionSourceSchema,
  sourceId: Type.String({ minLength: 1 }),
  decision: PendingDecisionActionSchema,
  status: Type.Union([Type.Literal('approved'), Type.Literal('denied')]),
  idempotentReplay: Type.Boolean(),
  resolvedAt: Type.String({ minLength: 1 }),
  message: Type.Optional(Type.String()),
})
export type ResolvePendingDecisionResponseContract = Static<
  typeof ResolvePendingDecisionResponseSchema
>

// ─── 4. Sites ────────────────────────────────────────────────────────────────
export const UserSiteVisibilitySchema = Type.Union([Type.Literal('public'), Type.Literal('password'), Type.Literal('disabled')])
export const UserSiteCustomDomainStatusSchema = Type.Union([Type.Literal('none'), Type.Literal('pending'), Type.Literal('verified')])
export const UserSiteAccessRoleSchema = Type.Union([Type.Literal('owner'), Type.Literal('editor'), Type.Literal('viewer')])
export type UserSiteVisibilityContract = Static<typeof UserSiteVisibilitySchema>
export type UserSiteCustomDomainStatusContract = Static<typeof UserSiteCustomDomainStatusSchema>
export type UserSiteAccessRoleContract = Static<typeof UserSiteAccessRoleSchema>
export const UserSiteItemSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  slug: Type.String({ minLength: 1 }),
  url: Type.String({ minLength: 1 }),
  accessRole: Type.Optional(UserSiteAccessRoleSchema),
  ownerEmail: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  ownerDisplayName: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  collaboratorCount: Type.Optional(Type.Integer({ minimum: 0 })),
  customDomain: Type.Union([Type.String(), Type.Null()]),
  customDomainStatus: Type.Optional(UserSiteCustomDomainStatusSchema),
  customDomainTxtName: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  customDomainTxtValue: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  originSessionId: Type.Union([Type.String(), Type.Null()]),
  hasServerApi: Type.Boolean(),
  title: Type.String(),
  visibility: UserSiteVisibilitySchema,
  spaMode: Type.Boolean(),
  fileCount: Type.Integer({ minimum: 0 }),
  sizeBytes: Type.Integer({ minimum: 0 }),
  contentSha256: Type.String(),
  edgeRevision: Type.Integer({ minimum: 0 }),
  createdAt: Type.String({ minLength: 1 }),
  updatedAt: Type.String({ minLength: 1 }),
  lastPublishedAt: Type.String({ minLength: 1 }),
})
export type UserSiteItemContract = Static<typeof UserSiteItemSchema>
export const SiteEnvVarItemSchema = Type.Object({
  key: Type.String({ minLength: 1 }),
  value: Type.Union([Type.String(), Type.Null()]),
  isSecret: Type.Boolean(),
  hasValue: Type.Boolean(),
  updatedAt: Type.String({ minLength: 1 }),
})
export type SiteEnvVarItemContract = Static<typeof SiteEnvVarItemSchema>
export const SitesSummaryResponseSchema = Type.Object({
  enabled: Type.Boolean(),
  baseDomain: Type.String(),
  maxPerUser: Type.Integer({ minimum: 0 }),
  maxSiteBytes: Type.Integer({ minimum: 0 }),
  sites: Type.Array(UserSiteItemSchema),
})
export type SitesSummaryResponseContract = Static<typeof SitesSummaryResponseSchema>
export const SiteDetailResponseSchema = Type.Object({ site: UserSiteItemSchema, envVars: Type.Array(SiteEnvVarItemSchema) })
export type SiteDetailResponseContract = Static<typeof SiteDetailResponseSchema>

// ─── 5. Models ───────────────────────────────────────────────────────────────
export const PublicModelEffortSchema = Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high'), Type.Literal('xhigh'), Type.Literal('max')])
export const PublicModelEngineSchema = Type.Union([Type.Literal('ccb'), Type.Literal('codex'), Type.Literal('grok'), Type.Literal('cursor'), Type.Literal('zcode'), Type.Literal('antigravity')])
export const PublicModelPlacementSchema = Type.Union([Type.Literal('local'), Type.Literal('remote_pool')])
export const PublicModelItemSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  display_name: Type.Optional(Type.String()),
  input_per_ktok_credits: Type.Optional(Type.String()),
  output_per_ktok_credits: Type.Optional(Type.String()),
  cache_read_per_ktok_credits: Type.Optional(Type.String()),
  cache_write_per_ktok_credits: Type.Optional(Type.String()),
  multiplier: Type.Optional(Type.String()),
  supported_efforts: Type.Optional(Type.Array(PublicModelEffortSchema)),
  engine: Type.Optional(PublicModelEngineSchema),
  placement: Type.Optional(PublicModelPlacementSchema),
  context_window: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
  supports_vision: Type.Optional(Type.Boolean()),
  provider_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  cost_x: Type.Optional(Type.Number()),
  degraded: Type.Optional(Type.Boolean()),
  promo_label: Type.Optional(Type.String()),
})
export type PublicModelItemContract = Static<typeof PublicModelItemSchema>
export const LockedPublicModelItemSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  display_name: Type.Optional(Type.String()),
  engine: Type.Optional(Type.String()),
  min_plan_code: Type.String({ minLength: 1 }),
  min_plan_name: Type.Optional(Type.String()),
  cost_x: Type.Optional(Type.Number()),
  promo_label: Type.Optional(Type.String()),
  placement: Type.Optional(PublicModelPlacementSchema),
})
export type LockedPublicModelItemContract = Static<typeof LockedPublicModelItemSchema>
export const PublicModelsResponseSchema = Type.Object({
  models: Type.Array(PublicModelItemSchema),
  locked_models: Type.Optional(Type.Array(LockedPublicModelItemSchema)),
  team_leader_model: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type PublicModelsResponseContract = Static<typeof PublicModelsResponseSchema>

// ─── 1b. Sessions: detail / metadata patch / delete ───────────────────────────
export const SessionGetQuerySchema = Type.Object({
  /** Incremental timeline cursor (`_seq`); omitted/0 → full snapshot. */
  since: Type.Optional(Type.Number()),
  since_history_revision: Type.Optional(Type.String()),
  permission_lookup: Type.Optional(Type.String()),
})
export type SessionGetQueryContract = Static<typeof SessionGetQuerySchema>

/**
 * GET /api/sessions/:id 200 (grounded in `gateway/src/routes/clientSessionsCrud.ts`
 * `sendFullClientSessionResponse` / `sendPartialClientSessionResponse`). Deliberately loose:
 * the stored session row is spread onto the response, so only stable keys are typed.
 */
export const SessionDetailResponseSchema = Type.Object({
  id: Type.Optional(Type.String()),
  agentId: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  pinned: Type.Optional(Type.Boolean()),
  createdAt: Type.Optional(Type.Number()),
  lastAt: Type.Optional(Type.Number()),
  updatedAt: Type.Optional(Type.Number()),
  modelId: Type.Optional(Type.String()),
  projectId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  messages: Type.Optional(Type.Array(Type.Unknown())),
  isPartial: Type.Optional(Type.Boolean()),
  totalMessageCount: Type.Optional(Type.Integer({ minimum: 0 })),
  maxSeq: Type.Optional(Type.Number()),
  archivedCount: Type.Optional(Type.Integer({ minimum: 0 })),
  archivedThroughSeq: Type.Optional(Type.Number()),
  timelineCursor: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type SessionDetailResponseContract = Static<typeof SessionDetailResponseSchema>
export const PatchSessionRequestSchema = Type.Object({
  title: Type.Optional(Type.String()),
  modelId: Type.Optional(Type.String()),
  projectId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  pinned: Type.Optional(Type.Boolean()),
  archived: Type.Optional(Type.Boolean()),
})
export type PatchSessionRequestContract = Static<typeof PatchSessionRequestSchema>
export const PatchSessionResponseSchema = Type.Object({ ok: Type.Literal(true), updatedAt: Type.Number() })
export type PatchSessionResponseContract = Static<typeof PatchSessionResponseSchema>
export const DeleteSessionResponseSchema = Type.Object({ ok: Type.Literal(true) })
export type DeleteSessionResponseContract = Static<typeof DeleteSessionResponseSchema>

// ─── 2b. Billing: plans catalogue / usage ─────────────────────────────────────
export const BillingSubscriptionPlansQuerySchema = Type.Object({ scope: Type.Optional(Type.Union([Type.Literal('user'), Type.Literal('org')])) })
export type BillingSubscriptionPlansQueryContract = Static<
  typeof BillingSubscriptionPlansQuerySchema
>
export const BillingSubscriptionPlanSchema = Type.Object({
  code: Type.String({ minLength: 1 }),
  name: Type.String(),
  price_cents: Type.String({ minLength: 1 }),
  monthly_credits: Type.String({ minLength: 1 }),
  period_days: Type.Integer({ minimum: 0 }),
  tier: Type.Integer({ minimum: 0 }),
  /** Only present for `scope=org` seat plans. */
  min_seats: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
})
export type BillingSubscriptionPlanContract = Static<typeof BillingSubscriptionPlanSchema>
export const BillingSubscriptionPlansResponseSchema = Type.Object({
  ok: Type.Boolean(),
  data: Type.Object({
    plans: Type.Array(BillingSubscriptionPlanSchema),
  }),
})
export type BillingSubscriptionPlansResponseContract = Static<
  typeof BillingSubscriptionPlansResponseSchema
>
export const BillingUsageQuerySchema = Type.Object({
  sessions_limit: Type.Optional(Type.Integer({ minimum: 1 })),
  sessions_offset: Type.Optional(Type.Integer({ minimum: 0 })),
  ledger_limit: Type.Optional(Type.Integer({ minimum: 1 })),
  ledger_before: Type.Optional(Type.String()),
  boardProjectId: Type.Optional(Type.String()),
})
export type BillingUsageQueryContract = Static<typeof BillingUsageQuerySchema>

/** GET /api/me/usage 200 (credit counters are BigInt strings; sections stay open). */
export const BillingUsageResponseSchema = Type.Object({
  summary: Type.Record(Type.String(), Type.Unknown()),
  legacy_unattributed: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  savings: Type.Optional(Type.Unknown()),
  cache: Type.Optional(Type.Object({ hit_rate: Type.Union([Type.Number(), Type.Null()]) })),
  sessions: Type.Object({
    rows: Type.Array(Type.Record(Type.String(), Type.Unknown())),
    limit: Type.Integer({ minimum: 0 }),
    offset: Type.Integer({ minimum: 0 }),
    has_more: Type.Boolean(),
  }),
  ledger: Type.Optional(Type.Unknown()),
  cutoff_started_at: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type BillingUsageResponseContract = Static<typeof BillingUsageResponseSchema>

// ─── 4b. Sites: metadata patch ────────────────────────────────────────────────

/** PATCH /api/sites/:slug (grounded in `parseSitesBrowserPatchBody`). */
export const PatchSiteRequestSchema = Type.Object({
  title: Type.Optional(Type.String()),
  visibility: Type.Optional(UserSiteVisibilitySchema),
  password: Type.Optional(Type.String()),
  spaMode: Type.Optional(Type.Boolean()),
  allowIndexing: Type.Optional(Type.Boolean()),
  sourceDir: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  customDomain: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type PatchSiteRequestContract = Static<typeof PatchSiteRequestSchema>
export const PatchSiteResponseSchema = Type.Object({ site: UserSiteItemSchema })
export type PatchSiteResponseContract = Static<typeof PatchSiteResponseSchema>

// ─── 6. Auth ──────────────────────────────────────────────────────────────────
export const AuthLaneSchema = Type.Union([Type.Literal('active'), Type.Literal('candidate')])
export type AuthLaneContract = Static<typeof AuthLaneSchema>
export const AuthOrgMembershipSchema = Type.Object({
  id: Type.Union([Type.String(), Type.Number()]),
  name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  role: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  status: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  billing_enabled: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  billing_delegate: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
})
export type AuthOrgMembershipContract = Static<typeof AuthOrgMembershipSchema>

/** Public user shape returned by login (`LoginUser`) and `GET /api/me` (superset). */
export const AuthUserContractSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  email: Type.String(),
  email_verified: Type.Boolean(),
  role: Type.Union([Type.Literal('user'), Type.Literal('admin')]),
  display_name: Type.Union([Type.String(), Type.Null()]),
  avatar_url: Type.Union([Type.String(), Type.Null()]),
  /** Spendable credits as exact BigInt string. */
  credits: Type.String(),
  wallet_credits: Type.Optional(Type.String()),
  period_credits: Type.Optional(Type.String()),
  created_at: Type.Optional(Type.String()),
  studio_available: Type.Optional(Type.Boolean()),
  org: Type.Optional(Type.Union([AuthOrgMembershipSchema, Type.Null()])),
})
export type AuthUserContract = Static<typeof AuthUserContractSchema>
export const AuthLoginRequestSchema = Type.Object({
  email: Type.String({ minLength: 1 }),
  password: Type.String({ minLength: 1 }),
  turnstile_token: Type.String({ minLength: 1 }),
  /** "Remember me"; omitted ≡ true for legacy frontends. */
  remember: Type.Optional(Type.Boolean()),
})
export type AuthLoginRequestContract = Static<typeof AuthLoginRequestSchema>
export const AuthLoginResponseSchema = Type.Object({
  user: AuthUserContractSchema,
  access_token: Type.String({ minLength: 1 }),
  access_exp: Type.Number(),
  refresh_exp: Type.Number(),
  remember: Type.Boolean(),
  lane: Type.Optional(AuthLaneSchema),
})
export type AuthLoginResponseContract = Static<typeof AuthLoginResponseSchema>
export const AuthMeResponseSchema = Type.Object({ user: AuthUserContractSchema, lane: Type.Optional(AuthLaneSchema) })
export type AuthMeResponseContract = Static<typeof AuthMeResponseSchema>
export const AuthClientModeSchema = Type.Union([Type.Literal('web'), Type.Literal('native')])
export type AuthClientModeContract = Static<typeof AuthClientModeSchema>

/** Body is optional: the refresh token normally travels in the HttpOnly cookie. */
export const AuthRefreshRequestSchema = Type.Object({
  refresh_token: Type.Optional(Type.String({ minLength: 1 })),
  client_mode: Type.Optional(AuthClientModeSchema),
})
export type AuthRefreshRequestContract = Static<typeof AuthRefreshRequestSchema>
export const AuthRefreshResponseSchema = Type.Object({
  access_token: Type.String({ minLength: 1 }),
  access_exp: Type.Number(),
  remember: Type.Boolean(),
  lane: Type.Optional(AuthLaneSchema),
  /** Returned only for native client mode (`X-OpenClaude-Client-Mode: native` / `client_mode: "native"`). */
  refresh_token: Type.Optional(Type.String({ minLength: 1 })),
  refresh_exp: Type.Optional(Type.Number()),
})
export type AuthRefreshResponseContract = Static<typeof AuthRefreshResponseSchema>

/** POST /api/auth/oauth/exchange (OCV5-1168 native PKCE + Deep Link). */
export const AuthOAuthExchangeRequestSchema = Type.Object({
  code: Type.String({ minLength: 1 }),
  code_verifier: Type.String({ minLength: 43, maxLength: 128 }),
  redirect_uri: Type.Optional(Type.String({ minLength: 1 })),
  device_id: Type.Optional(Type.String({ minLength: 1 })),
  device_public_key: Type.Optional(Type.String({ minLength: 1 })),
  device_cert_pem: Type.Optional(Type.String({ minLength: 1 })),
  device_cert_proof: Type.Optional(Type.String({ minLength: 1 })),
  device_cert_proof_at: Type.Optional(Type.Integer({ minimum: 1 })),
})
export type AuthOAuthExchangeRequestContract = Static<typeof AuthOAuthExchangeRequestSchema>
export const AuthOAuthExchangeSessionResponseSchema = Type.Object({
  user: AuthUserContractSchema,
  access_token: Type.String({ minLength: 1 }),
  access_exp: Type.Number(),
  refresh_token: Type.String({ minLength: 1 }),
  refresh_exp: Type.Number(),
  remember: Type.Boolean(),
  lane: Type.Optional(AuthLaneSchema),
})
export type AuthOAuthExchangeSessionResponseContract = Static<
  typeof AuthOAuthExchangeSessionResponseSchema
>
export const AuthOAuthExchangeLinkResponseSchema = Type.Object({
  linked: Type.String({ minLength: 1 }),
  user: Type.Object({
    id: Type.String({ minLength: 1 }),
  }),
})
export type AuthOAuthExchangeLinkResponseContract = Static<
  typeof AuthOAuthExchangeLinkResponseSchema
>
export const AuthOAuthExchangeResponseSchema = Type.Union([AuthOAuthExchangeSessionResponseSchema, AuthOAuthExchangeLinkResponseSchema])
export type AuthOAuthExchangeResponseContract = Static<typeof AuthOAuthExchangeResponseSchema>
export const AuthLogoutRequestSchema = Type.Object({ refresh_token: Type.Optional(Type.String()) })
export type AuthLogoutRequestContract = Static<typeof AuthLogoutRequestSchema>
export const AuthLogoutResponseSchema = Type.Object({ revoked: Type.Boolean() })
export type AuthLogoutResponseContract = Static<typeof AuthLogoutResponseSchema>

// ─── 7. Projects (sidebar chat projects: `/api/chat-projects`) ───────────────
export const ChatProjectTemplateSchema = Type.Union([Type.Literal('blank'), Type.Literal('repo'), Type.Literal('research'), Type.Literal('writing')])
export type ChatProjectTemplateContract = Static<typeof ChatProjectTemplateSchema>
export const ChatProjectContractSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  name: Type.String(),
  instructions: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  color: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  sortOrder: Type.Number(),
  createdAt: Type.Number(),
  updatedAt: Type.Number(),
  sessionCount: Type.Integer({ minimum: 0 }),
  boardProjectId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  archivedAt: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  pinnedAt: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  template: Type.Optional(Type.Union([ChatProjectTemplateSchema, Type.Null()])),
})
export type ChatProjectContract = Static<typeof ChatProjectContractSchema>
export const DeletedChatProjectContractSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  name: Type.String(),
  deletedAt: Type.Number(),
  sessionCount: Type.Integer({ minimum: 0 }),
})
export type DeletedChatProjectContract = Static<typeof DeletedChatProjectContractSchema>
export const ListChatProjectsQuerySchema = Type.Object({ /** `deleted=1` lists restorable (≤30d) soft-deleted projects instead. */ deleted: Type.Optional(Type.String()) })
export type ListChatProjectsQueryContract = Static<typeof ListChatProjectsQuerySchema>
export const ListChatProjectsResponseSchema = Type.Object({ projects: Type.Array(Type.Union([ChatProjectContractSchema, DeletedChatProjectContractSchema])) })
export type ListChatProjectsResponseContract = Static<typeof ListChatProjectsResponseSchema>
export const CreateChatProjectRequestSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  instructions: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  color: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type CreateChatProjectRequestContract = Static<typeof CreateChatProjectRequestSchema>
export const ChatProjectResponseSchema = Type.Object({ project: ChatProjectContractSchema })
export type ChatProjectResponseContract = Static<typeof ChatProjectResponseSchema>
export const PatchChatProjectRequestSchema = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1 })),
  instructions: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  color: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  sortOrder: Type.Optional(Type.Integer()),
  boardProjectId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  archived: Type.Optional(Type.Boolean()),
  pinned: Type.Optional(Type.Boolean()),
})
export type PatchChatProjectRequestContract = Static<typeof PatchChatProjectRequestSchema>
export const DeleteChatProjectRequestSchema = Type.Object({ pausedCronJobIds: Type.Optional(Type.Array(Type.String())) })
export type DeleteChatProjectRequestContract = Static<typeof DeleteChatProjectRequestSchema>
export const DeleteChatProjectResponseSchema = Type.Object({ ok: Type.Literal(true) })
export type DeleteChatProjectResponseContract = Static<typeof DeleteChatProjectResponseSchema>
export const RestoreChatProjectResponseSchema = Type.Object({
  project: ChatProjectContractSchema,
  pausedCronJobIds: Type.Optional(Type.Array(Type.String())),
  relinkedSessions: Type.Optional(Type.Integer({ minimum: 0 })),
  relinkedSessionIds: Type.Optional(Type.Array(Type.String())),
  relinkedAssets: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type RestoreChatProjectResponseContract = Static<typeof RestoreChatProjectResponseSchema>

// ─── 8. Bootstrap (`GET /api/client/bootstrap`, OCV5-1169) ───────────────────
export const ClientDeployEnvSchema = Type.Union([Type.Literal('prod'), Type.Literal('dogfood'), Type.Literal('staging')])
export type ClientDeployEnvContract = Static<typeof ClientDeployEnvSchema>
export const ClientUpgradePolicySchema = Type.Union([Type.Literal('none'), Type.Literal('recommended'), Type.Literal('required')])
export type ClientUpgradePolicyContract = Static<typeof ClientUpgradePolicySchema>
export const ClientOAuthProviderSchema = Type.Union([Type.Literal('linuxdo'), Type.Literal('github')])
export type ClientOAuthProviderContract = Static<typeof ClientOAuthProviderSchema>
export const ClientServerFeaturesSchema = Type.Object({
  chips: Type.Boolean(),
  recipeSchedule: Type.Boolean(),
  unfiledSuggest: Type.Boolean(),
  timelineShadow: Type.Boolean(),
  taskboard: Type.Optional(Type.Boolean()),
  filecardSniff: Type.Optional(Type.Boolean()),
})
export type ClientServerFeaturesContract = Static<typeof ClientServerFeaturesSchema>
export const ClientMinVersionSchema = Type.Object({
  desktop: Type.Optional(Type.String({ minLength: 1 })),
  mobile: Type.Optional(Type.String({ minLength: 1 })),
  webBuildId: Type.Optional(Type.String({ minLength: 1 })),
})
export type ClientMinVersionContract = Static<typeof ClientMinVersionSchema>
export const ClientCapabilitiesSchema = Type.Object({
  billingEnabled: Type.Boolean(),
  oauthProviders: Type.Array(ClientOAuthProviderSchema),
  nativePkceEnabled: Type.Boolean(),
  desktopLocalModeEnabled: Type.Boolean(),
  mobilePushEnabled: Type.Boolean(),
})
export type ClientCapabilitiesContract = Static<typeof ClientCapabilitiesSchema>
export const ClientDesktopBootstrapBlockSchema = Type.Object({
  registerOrigin: Type.String({ minLength: 1 }),
  egressOrigin: Type.String({ minLength: 1 }),
  spkiPin: Type.String({ minLength: 1 }),
  deviceCaPem: Type.String({ minLength: 1 }),
  keyringFp: Type.String({ minLength: 1 }),
})
export type ClientDesktopBootstrapBlockContract = Static<typeof ClientDesktopBootstrapBlockSchema>
export const ClientBootstrapResponseSchema = Type.Object({
  protocolVersion: Type.Integer({ minimum: 1 }),
  minSupportedProtocol: Type.Integer({ minimum: 1 }),
  minClientVersion: ClientMinVersionSchema,
  upgradePolicy: ClientUpgradePolicySchema,
  deployEnv: ClientDeployEnvSchema,
  instanceName: Type.String({ minLength: 1 }),
  features: ClientServerFeaturesSchema,
  capabilities: ClientCapabilitiesSchema,
  desktop: Type.Optional(ClientDesktopBootstrapBlockSchema),
})
export type ClientBootstrapResponseContract = Static<typeof ClientBootstrapResponseSchema>

// ─── Canonical Route Contract Registry & Snapshot Serializer ─────────────────

export interface HttpRouteContractDef {
  readonly domain: HttpRestContractDomain
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly path: string
  readonly params?: TSchema
  readonly query?: TSchema
  readonly request?: TSchema
  readonly response: TSchema
}

export const HTTP_REST_CONTRACTS: Readonly<Record<string, HttpRouteContractDef>> = {
  'GET /api/sessions/list': { domain: 'sessions', method: 'GET', path: '/api/sessions/list', query: SessionListQuerySchema, response: SessionListResponseSchema },
  'PUT /api/sessions/:id': { domain: 'sessions', method: 'PUT', path: '/api/sessions/:id', request: PutSessionRequestSchema, response: PutSessionResponseSchema },
  'GET /api/subscription/me': { domain: 'billing', method: 'GET', path: '/api/subscription/me', response: BillingSubscriptionMeResponseSchema },
  'GET /api/me/pending-decisions': { domain: 'pendingDecisions', method: 'GET', path: '/api/me/pending-decisions', query: ListPendingDecisionsQuerySchema, response: ListPendingDecisionsResponseSchema },
  'POST /api/me/pending-decisions/:id/resolve': { domain: 'pendingDecisions', method: 'POST', path: '/api/me/pending-decisions/:id/resolve', request: ResolvePendingDecisionRequestSchema, response: ResolvePendingDecisionResponseSchema },
  'GET /api/sites': { domain: 'sites', method: 'GET', path: '/api/sites', response: SitesSummaryResponseSchema },
  'GET /api/sites/:slug': { domain: 'sites', method: 'GET', path: '/api/sites/:slug', response: SiteDetailResponseSchema },
  'GET /api/public/models': { domain: 'models', method: 'GET', path: '/api/public/models', response: PublicModelsResponseSchema },
  // ── sessions (detail / metadata / delete) ──
  'GET /api/sessions/:id': { domain: 'sessions', method: 'GET', path: '/api/sessions/:id', query: SessionGetQuerySchema, response: SessionDetailResponseSchema },
  'PATCH /api/sessions/:id': { domain: 'sessions', method: 'PATCH', path: '/api/sessions/:id', request: PatchSessionRequestSchema, response: PatchSessionResponseSchema },
  'DELETE /api/sessions/:id': { domain: 'sessions', method: 'DELETE', path: '/api/sessions/:id', response: DeleteSessionResponseSchema },
  // ── billing ──
  'GET /api/subscription/plans': { domain: 'billing', method: 'GET', path: '/api/subscription/plans', query: BillingSubscriptionPlansQuerySchema, response: BillingSubscriptionPlansResponseSchema },
  'GET /api/me/usage': { domain: 'billing', method: 'GET', path: '/api/me/usage', query: BillingUsageQuerySchema, response: BillingUsageResponseSchema },
  // ── sites ──
  'PATCH /api/sites/:slug': { domain: 'sites', method: 'PATCH', path: '/api/sites/:slug', request: PatchSiteRequestSchema, response: PatchSiteResponseSchema },
  // ── auth ──
  'POST /api/auth/login': { domain: 'auth', method: 'POST', path: '/api/auth/login', request: AuthLoginRequestSchema, response: AuthLoginResponseSchema },
  'GET /api/me': { domain: 'auth', method: 'GET', path: '/api/me', response: AuthMeResponseSchema },
  'POST /api/auth/refresh': { domain: 'auth', method: 'POST', path: '/api/auth/refresh', request: AuthRefreshRequestSchema, response: AuthRefreshResponseSchema },
  'POST /api/auth/logout': { domain: 'auth', method: 'POST', path: '/api/auth/logout', request: AuthLogoutRequestSchema, response: AuthLogoutResponseSchema },
  'POST /api/auth/oauth/exchange': { domain: 'auth', method: 'POST', path: '/api/auth/oauth/exchange', request: AuthOAuthExchangeRequestSchema, response: AuthOAuthExchangeResponseSchema },
  // ── bootstrap ──
  'GET /api/client/bootstrap': { domain: 'bootstrap', method: 'GET', path: '/api/client/bootstrap', response: ClientBootstrapResponseSchema },
  // ── projects ──
  'GET /api/chat-projects': { domain: 'projects', method: 'GET', path: '/api/chat-projects', query: ListChatProjectsQuerySchema, response: ListChatProjectsResponseSchema },
  'POST /api/chat-projects': { domain: 'projects', method: 'POST', path: '/api/chat-projects', request: CreateChatProjectRequestSchema, response: ChatProjectResponseSchema },
  'PATCH /api/chat-projects/:id': { domain: 'projects', method: 'PATCH', path: '/api/chat-projects/:id', request: PatchChatProjectRequestSchema, response: ChatProjectResponseSchema },
  'DELETE /api/chat-projects/:id': { domain: 'projects', method: 'DELETE', path: '/api/chat-projects/:id', request: DeleteChatProjectRequestSchema, response: DeleteChatProjectResponseSchema },
  'POST /api/chat-projects/:id/restore': { domain: 'projects', method: 'POST', path: '/api/chat-projects/:id/restore', response: RestoreChatProjectResponseSchema },
}

export interface SerializedRouteContract {
  domain: HttpRestContractDomain
  method: string
  path: string
  params?: Record<string, unknown>
  query?: Record<string, unknown>
  request?: Record<string, unknown>
  response: Record<string, unknown>
}

export interface RestContractSnapshot {
  schema: 1
  domains: readonly HttpRestContractDomain[]
  routes: Record<string, SerializedRouteContract>
}

/** Recursively normalize a JSON value with lexicographically sorted object keys (strips Symbol keys). */
function canonicalizeJsonValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(canonicalizeJsonValue)
  }
  if (val !== null && typeof val === 'object') {
    const src = val as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(src).sort()) {
      const v = src[key]
      if (v !== undefined) {
        out[key] = canonicalizeJsonValue(v)
      }
    }
    return out
  }
  return val
}

/** Produce a deterministic, pure JSON Schema snapshot of all registered REST contracts. */
export function serializeRestContractSnapshot(
  contracts: Readonly<Record<string, HttpRouteContractDef>> = HTTP_REST_CONTRACTS,
): RestContractSnapshot {
  const routes: Record<string, SerializedRouteContract> = {}
  for (const key of Object.keys(contracts).sort()) {
    const def = contracts[key]!
    const entry: SerializedRouteContract = {
      domain: def.domain,
      method: def.method,
      path: def.path,
      response: canonicalizeJsonValue(def.response) as Record<string, unknown>,
    }
    if (def.params) {
      entry.params = canonicalizeJsonValue(def.params) as Record<string, unknown>
    }
    if (def.query) {
      entry.query = canonicalizeJsonValue(def.query) as Record<string, unknown>
    }
    if (def.request) {
      entry.request = canonicalizeJsonValue(def.request) as Record<string, unknown>
    }
    routes[key] = entry
  }
  return {
    schema: 1,
    domains: [...HTTP_REST_CONTRACT_DOMAINS],
    routes,
  }
}
