/**
 * High-Frequency Multi-Domain REST API Protocol Contracts (TypeBox Single Source of Truth).
 *
 * Covers >=109 high-frequency `/api/*` endpoints (>70% of frontend `/api/*` surface) across
 * 14 domains (`sessions`, `billing`, `pendingDecisions`, `sites`, `models`, `auth`, `projects`,
 * `bootstrap`, `taskboard`, `marketplace`, `agents`, `apiKeys`, `usage`, `org`), modularly
 * mirrored in `./contracts/*` and pure-type `./httpContractsTypes.ts` (0 B TypeBox in browser).
 *
 * L0 Contract Invariant: ONLY `@sinclair/typebox` runtime import permitted (enforced by
 * `scripts/lib/restContractLoader.ts` isolated VM referee). Open object schemas preserve wire
 * backward compatibility with legacy clients and mocks.
 */
import { type Static, type TSchema, Type } from '@sinclair/typebox'

export type * from './contracts/sessionsAndModelsContracts.js'
export type * from './contracts/taskboardContracts.js'
export type * from './contracts/marketplaceAndAgentsContracts.js'
export type * from './contracts/accountUsageAndOrgContracts.js'

export const HTTP_REST_CONTRACT_DOMAINS = [
  'sessions',
  'billing',
  'pendingDecisions',
  'sites',
  'models',
  'auth',
  'projects',
  'bootstrap',
  'taskboard',
  'marketplace',
  'agents',
  'apiKeys',
  'usage',
  'org',
] as const
export type HttpRestContractDomain = (typeof HTTP_REST_CONTRACT_DOMAINS)[number]

const Str = Type.String()
const NonEmptyStr = Type.String({ minLength: 1 })
const OptStr = Type.Optional(Str)
const NullStr = Type.Union([Str, Type.Null()])
const OptNullStr = Type.Optional(NullStr)
const Num = Type.Number()
const OptNum = Type.Optional(Num)
const Bool = Type.Boolean()
const OptBool = Type.Optional(Bool)
const NonNegInt = Type.Integer({ minimum: 0 })
const PosInt = Type.Integer({ minimum: 1 })
const OpenRec = Type.Record(Str, Type.Unknown())
const OptOpenRec = Type.Optional(OpenRec)
const OptOpenArr = Type.Optional(Type.Array(OpenRec))

// ─── 1. Sessions ─────────────────────────────────────────────────────────────
export const SessionRunStateSchema = Type.Union([Type.Literal('running'), Type.Literal('idle')])
export type SessionRunStateContract = Static<typeof SessionRunStateSchema>
export const SessionLastOutcomeSchema = Type.Union([Type.Literal('completed'), Type.Literal('interrupted'), Type.Literal('crashed'), Type.Literal('not_accepted'), Type.Literal('executed_error')])
export type SessionLastOutcomeContract = Static<typeof SessionLastOutcomeSchema>
export const SessionMetaContractSchema = Type.Object({
  id: NonEmptyStr, agentId: NonEmptyStr, title: Str, pinned: Bool, createdAt: Num, lastAt: Num,
  messageCount: NonNegInt, updatedAt: Num, modelId: OptStr, projectId: OptNullStr,
  runState: Type.Optional(SessionRunStateSchema),
  lastOutcome: Type.Optional(Type.Union([SessionLastOutcomeSchema, Type.Null()])),
  lastErrorCode: OptNullStr, archived: OptBool, unread: OptBool, lastMessagePreview: OptStr,
  executionDeviceId: OptNullStr,
})
export type SessionMetaContract = Static<typeof SessionMetaContractSchema>
export const SessionListQuerySchema = Type.Object({ limit: Type.Optional(PosInt), before: OptNum, includeArchived: OptBool })
export type SessionListQueryContract = Static<typeof SessionListQuerySchema>
export const SessionListResponseSchema = Type.Object({ sessions: Type.Array(SessionMetaContractSchema), nextCursor: OptNum })
export type SessionListResponseContract = Static<typeof SessionListResponseSchema>
export const PutSessionRequestSchema = Type.Object({
  agentId: OptStr, title: OptStr, pinned: OptBool, createdAt: OptNum, lastAt: OptNum,
  messages: Type.Optional(Type.Array(Type.Unknown())), modelId: OptStr, _baseSyncedAt: OptNum,
})
export type PutSessionRequestContract = Static<typeof PutSessionRequestSchema>
export const PutSessionAppliedResponseSchema = Type.Object({ ok: Type.Literal(true), applied: Type.Literal(true), updatedAt: Num })
export type PutSessionAppliedResponseContract = Static<typeof PutSessionAppliedResponseSchema>
export const PutSessionExistedResponseSchema = Type.Object({ ok: Type.Literal(true), applied: Type.Literal(false), existed: Type.Literal(true) })
export type PutSessionExistedResponseContract = Static<typeof PutSessionExistedResponseSchema>
export const PutSessionResponseSchema = Type.Union([PutSessionAppliedResponseSchema, PutSessionExistedResponseSchema])
export type PutSessionResponseContract = Static<typeof PutSessionResponseSchema>
export const SessionGetQuerySchema = Type.Object({ since: OptNum, since_history_revision: OptStr, permission_lookup: OptStr })
export type SessionGetQueryContract = Static<typeof SessionGetQuerySchema>
export const SessionDetailResponseSchema = Type.Object({
  id: OptStr, agentId: OptStr, title: OptStr, pinned: OptBool, createdAt: OptNum, lastAt: OptNum, updatedAt: OptNum,
  modelId: OptStr, projectId: OptNullStr, messages: Type.Optional(Type.Array(Type.Unknown())), isPartial: OptBool,
  totalMessageCount: Type.Optional(NonNegInt), maxSeq: OptNum, archivedCount: Type.Optional(NonNegInt),
  archivedThroughSeq: OptNum, timelineCursor: OptNullStr,
})
export type SessionDetailResponseContract = Static<typeof SessionDetailResponseSchema>
export const PatchSessionRequestSchema = Type.Object({ title: OptStr, modelId: OptStr, projectId: OptNullStr, pinned: OptBool, archived: OptBool, executionDeviceId: OptNullStr })
export type PatchSessionRequestContract = Static<typeof PatchSessionRequestSchema>
export const PatchSessionResponseSchema = Type.Object({ ok: Type.Literal(true), updatedAt: Num })
export type PatchSessionResponseContract = Static<typeof PatchSessionResponseSchema>
export const DeleteSessionResponseSchema = Type.Object({ ok: Type.Literal(true) })
export type DeleteSessionResponseContract = Static<typeof DeleteSessionResponseSchema>

// ─── 2. Billing ──────────────────────────────────────────────────────────────
export const BillingBalanceBreakdownSchema = Type.Object({ wallet: NonEmptyStr, period: NonEmptyStr, total: NonEmptyStr })
export type BillingBalanceBreakdownContract = Static<typeof BillingBalanceBreakdownSchema>
export const BillingSubscriptionSummarySchema = Type.Object({
  plan_code: NonEmptyStr, plan_name: Str, status: NonEmptyStr, period_start: Str, period_end: Str,
  period_credits: NonEmptyStr, monthly_credits: NonEmptyStr, price_cents: NonEmptyStr, tier: NonNegInt, paid: Bool,
})
export type BillingSubscriptionSummaryContract = Static<typeof BillingSubscriptionSummarySchema>
export const BillingSubscriptionMeResponseSchema = Type.Object({
  ok: Bool, data: Type.Object({ subscription: BillingSubscriptionSummarySchema, balance: BillingBalanceBreakdownSchema }),
})
export type BillingSubscriptionMeResponseContract = Static<typeof BillingSubscriptionMeResponseSchema>
export const BillingSubscriptionPlansQuerySchema = Type.Object({ scope: Type.Optional(Type.Union([Type.Literal('user'), Type.Literal('org')])) })
export type BillingSubscriptionPlansQueryContract = Static<typeof BillingSubscriptionPlansQuerySchema>
export const BillingSubscriptionPlanSchema = Type.Object({
  code: NonEmptyStr, name: Str, price_cents: NonEmptyStr, monthly_credits: NonEmptyStr,
  period_days: NonNegInt, tier: NonNegInt, min_seats: Type.Optional(Type.Union([NonNegInt, Type.Null()])),
})
export type BillingSubscriptionPlanContract = Static<typeof BillingSubscriptionPlanSchema>
export const BillingSubscriptionPlansResponseSchema = Type.Object({ ok: Bool, data: Type.Object({ plans: Type.Array(BillingSubscriptionPlanSchema) }) })
export type BillingSubscriptionPlansResponseContract = Static<typeof BillingSubscriptionPlansResponseSchema>
export const BillingUsageQuerySchema = Type.Object({
  sessions_limit: Type.Optional(PosInt), sessions_offset: Type.Optional(NonNegInt),
  ledger_limit: Type.Optional(PosInt), ledger_before: OptStr, boardProjectId: OptStr,
})
export type BillingUsageQueryContract = Static<typeof BillingUsageQuerySchema>
export const BillingUsageResponseSchema = Type.Object({
  summary: OpenRec, legacy_unattributed: OptOpenRec, savings: Type.Optional(Type.Unknown()),
  cache: Type.Optional(Type.Object({ hit_rate: Type.Union([Num, Type.Null()]) })),
  sessions: Type.Object({ rows: Type.Array(OpenRec), limit: NonNegInt, offset: NonNegInt, has_more: Bool }),
  ledger: Type.Optional(Type.Unknown()), cutoff_started_at: OptNullStr,
})
export type BillingUsageResponseContract = Static<typeof BillingUsageResponseSchema>

// ─── 3. Pending Decisions ────────────────────────────────────────────────────
export const PendingDecisionSourceSchema = Type.Union([Type.Literal('turn_permission'), Type.Literal('connector_write'), Type.Literal('taskboard'), Type.Literal('browser_handoff')])
export const PendingDecisionStatusSchema = Type.Union([Type.Literal('pending'), Type.Literal('approved'), Type.Literal('denied'), Type.Literal('expired'), Type.Literal('cancelled')])
export const PendingDecisionActionSchema = Type.Union([Type.Literal('approve'), Type.Literal('deny')])
export const PendingDecisionRiskLevelSchema = Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high'), Type.Literal('critical')])
export const PendingDecisionItemSchema = Type.Object({
  id: NonEmptyStr, source: PendingDecisionSourceSchema, sourceId: NonEmptyStr, userId: NonEmptyStr,
  sessionId: NullStr, title: Str, summary: Str, riskLevel: PendingDecisionRiskLevelSchema,
  status: PendingDecisionStatusSchema, metadata: OpenRec, createdAt: NonEmptyStr, expiresAt: NullStr,
  allowedActions: Type.Array(PendingDecisionActionSchema),
})
export type PendingDecisionItemContract = Static<typeof PendingDecisionItemSchema>
export const PendingDecisionWarningSchema = Type.Object({ source: PendingDecisionSourceSchema, code: NonEmptyStr, message: Str })
export type PendingDecisionWarningContract = Static<typeof PendingDecisionWarningSchema>
export const ListPendingDecisionsQuerySchema = Type.Object({ source: OptStr, limit: Type.Optional(PosInt) })
export type ListPendingDecisionsQueryContract = Static<typeof ListPendingDecisionsQuerySchema>
export const ListPendingDecisionsResponseSchema = Type.Object({
  items: Type.Array(PendingDecisionItemSchema),
  counts: Type.Object({
    total: NonNegInt,
    bySource: Type.Object({ turn_permission: NonNegInt, connector_write: NonNegInt, taskboard: NonNegInt, browser_handoff: NonNegInt }),
  }),
  warnings: Type.Optional(Type.Array(PendingDecisionWarningSchema)), generatedAt: NonEmptyStr,
})
export type ListPendingDecisionsResponseContract = Static<typeof ListPendingDecisionsResponseSchema>
export const ResolvePendingDecisionRequestSchema = Type.Object({
  decision: PendingDecisionActionSchema, reason: OptStr, idempotencyKey: OptStr, originChannel: OptStr,
})
export type ResolvePendingDecisionRequestContract = Static<typeof ResolvePendingDecisionRequestSchema>
export const ResolvePendingDecisionResponseSchema = Type.Object({
  id: NonEmptyStr, source: PendingDecisionSourceSchema, sourceId: NonEmptyStr, decision: PendingDecisionActionSchema,
  status: Type.Union([Type.Literal('approved'), Type.Literal('denied')]), idempotentReplay: Bool,
  resolvedAt: NonEmptyStr, message: OptStr,
})
export type ResolvePendingDecisionResponseContract = Static<typeof ResolvePendingDecisionResponseSchema>

// ─── 4. Sites ────────────────────────────────────────────────────────────────
export const UserSiteVisibilitySchema = Type.Union([Type.Literal('public'), Type.Literal('password'), Type.Literal('disabled')])
export const UserSiteCustomDomainStatusSchema = Type.Union([Type.Literal('none'), Type.Literal('pending'), Type.Literal('verified')])
export const UserSiteAccessRoleSchema = Type.Union([Type.Literal('owner'), Type.Literal('editor'), Type.Literal('viewer')])
export type UserSiteVisibilityContract = Static<typeof UserSiteVisibilitySchema>
export type UserSiteCustomDomainStatusContract = Static<typeof UserSiteCustomDomainStatusSchema>
export type UserSiteAccessRoleContract = Static<typeof UserSiteAccessRoleSchema>
export const UserSiteItemSchema = Type.Object({
  id: NonEmptyStr, slug: NonEmptyStr, url: NonEmptyStr, accessRole: Type.Optional(UserSiteAccessRoleSchema),
  ownerEmail: OptNullStr, ownerDisplayName: OptNullStr, collaboratorCount: Type.Optional(NonNegInt),
  customDomain: NullStr, customDomainStatus: Type.Optional(UserSiteCustomDomainStatusSchema),
  customDomainTxtName: OptNullStr, customDomainTxtValue: OptNullStr, originSessionId: NullStr,
  hasServerApi: Bool, title: Str, visibility: UserSiteVisibilitySchema, spaMode: Bool,
  fileCount: NonNegInt, sizeBytes: NonNegInt, contentSha256: Str, edgeRevision: NonNegInt,
  createdAt: NonEmptyStr, updatedAt: NonEmptyStr, lastPublishedAt: NonEmptyStr,
})
export type UserSiteItemContract = Static<typeof UserSiteItemSchema>
export const SiteEnvVarItemSchema = Type.Object({ key: NonEmptyStr, value: NullStr, isSecret: Bool, hasValue: Bool, updatedAt: NonEmptyStr })
export type SiteEnvVarItemContract = Static<typeof SiteEnvVarItemSchema>
export const SitesSummaryResponseSchema = Type.Object({
  enabled: Bool, baseDomain: Str, maxPerUser: NonNegInt, maxSiteBytes: NonNegInt, sites: Type.Array(UserSiteItemSchema),
})
export type SitesSummaryResponseContract = Static<typeof SitesSummaryResponseSchema>
export const SiteDetailResponseSchema = Type.Object({ site: UserSiteItemSchema, envVars: Type.Array(SiteEnvVarItemSchema) })
export type SiteDetailResponseContract = Static<typeof SiteDetailResponseSchema>
export const PatchSiteRequestSchema = Type.Object({
  title: OptStr, visibility: Type.Optional(UserSiteVisibilitySchema), password: OptStr, spaMode: OptBool,
  allowIndexing: OptBool, sourceDir: OptNullStr, customDomain: OptNullStr,
})
export type PatchSiteRequestContract = Static<typeof PatchSiteRequestSchema>
export const PatchSiteResponseSchema = Type.Object({ site: UserSiteItemSchema })
export type PatchSiteResponseContract = Static<typeof PatchSiteResponseSchema>

// ─── 5. Models ───────────────────────────────────────────────────────────────
export const PublicModelEffortSchema = Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high'), Type.Literal('xhigh'), Type.Literal('max')])
export const PublicModelEngineSchema = Type.Union([Type.Literal('ccb'), Type.Literal('codex'), Type.Literal('grok'), Type.Literal('cursor'), Type.Literal('zcode'), Type.Literal('antigravity'), Type.Literal('pi')])
export const PublicModelPlacementSchema = Type.Union([Type.Literal('local'), Type.Literal('remote_pool')])
export const PublicModelItemSchema = Type.Object({
  id: NonEmptyStr, display_name: OptStr, input_per_ktok_credits: OptStr, output_per_ktok_credits: OptStr,
  cache_read_per_ktok_credits: OptStr, cache_write_per_ktok_credits: OptStr, multiplier: OptStr,
  supported_efforts: Type.Optional(Type.Array(PublicModelEffortSchema)), engine: Type.Optional(PublicModelEngineSchema),
  placement: Type.Optional(PublicModelPlacementSchema), context_window: Type.Optional(Type.Union([NonNegInt, Type.Null()])),
  supports_vision: OptBool, provider_id: OptNullStr, cost_x: OptNum, degraded: OptBool, promo_label: OptStr,
})
export type PublicModelItemContract = Static<typeof PublicModelItemSchema>
export const LockedPublicModelItemSchema = Type.Object({
  id: NonEmptyStr, display_name: OptStr, engine: OptStr, min_plan_code: NonEmptyStr, min_plan_name: OptStr,
  cost_x: OptNum, promo_label: OptStr, placement: Type.Optional(PublicModelPlacementSchema),
})
export type LockedPublicModelItemContract = Static<typeof LockedPublicModelItemSchema>
export const PublicModelsResponseSchema = Type.Object({
  models: Type.Array(PublicModelItemSchema), locked_models: Type.Optional(Type.Array(LockedPublicModelItemSchema)),
  team_leader_model: OptNullStr,
})
export type PublicModelsResponseContract = Static<typeof PublicModelsResponseSchema>

// ─── 6. Auth ──────────────────────────────────────────────────────────────────
export const AuthLaneSchema = Type.Union([Type.Literal('active'), Type.Literal('candidate')])
export type AuthLaneContract = Static<typeof AuthLaneSchema>
export const AuthOrgMembershipSchema = Type.Object({
  id: Type.Union([Str, Num]), name: OptNullStr, role: OptNullStr, status: OptNullStr,
  billing_enabled: Type.Optional(Type.Union([Bool, Type.Null()])),
  billing_delegate: Type.Optional(Type.Union([Bool, Type.Null()])),
})
export type AuthOrgMembershipContract = Static<typeof AuthOrgMembershipSchema>
export const AuthUserContractSchema = Type.Object({
  id: NonEmptyStr, email: Str, email_verified: Bool, role: Type.Union([Type.Literal('user'), Type.Literal('admin')]),
  display_name: NullStr, avatar_url: NullStr, credits: Str, wallet_credits: OptStr, period_credits: OptStr,
  created_at: OptStr, studio_available: OptBool, assistant_mode_available: OptBool, org: Type.Optional(Type.Union([AuthOrgMembershipSchema, Type.Null()])),
})
export type AuthUserContract = Static<typeof AuthUserContractSchema>
export const AuthLoginRequestSchema = Type.Object({ email: NonEmptyStr, password: NonEmptyStr, turnstile_token: NonEmptyStr, remember: OptBool })
export type AuthLoginRequestContract = Static<typeof AuthLoginRequestSchema>
export const AuthLoginResponseSchema = Type.Object({
  user: AuthUserContractSchema, access_token: NonEmptyStr, access_exp: Num, refresh_exp: Num,
  remember: Bool, lane: Type.Optional(AuthLaneSchema),
})
export type AuthLoginResponseContract = Static<typeof AuthLoginResponseSchema>
export const AuthMeResponseSchema = Type.Object({ user: AuthUserContractSchema, lane: Type.Optional(AuthLaneSchema) })
export type AuthMeResponseContract = Static<typeof AuthMeResponseSchema>
export const AuthClientModeSchema = Type.Union([Type.Literal('web'), Type.Literal('native')])
export type AuthClientModeContract = Static<typeof AuthClientModeSchema>
export const AuthRefreshRequestSchema = Type.Object({ refresh_token: Type.Optional(NonEmptyStr), client_mode: Type.Optional(AuthClientModeSchema) })
export type AuthRefreshRequestContract = Static<typeof AuthRefreshRequestSchema>
export const AuthRefreshResponseSchema = Type.Object({
  access_token: NonEmptyStr, access_exp: Num, remember: Bool, lane: Type.Optional(AuthLaneSchema),
  refresh_token: Type.Optional(NonEmptyStr), refresh_exp: OptNum,
})
export type AuthRefreshResponseContract = Static<typeof AuthRefreshResponseSchema>
export const AuthOAuthExchangeRequestSchema = Type.Object({
  code: NonEmptyStr, code_verifier: Type.String({ minLength: 43, maxLength: 128 }),
  redirect_uri: Type.Optional(NonEmptyStr), device_id: Type.Optional(NonEmptyStr),
  device_public_key: Type.Optional(NonEmptyStr), device_cert_pem: Type.Optional(NonEmptyStr),
  device_cert_proof: Type.Optional(NonEmptyStr), device_cert_proof_at: Type.Optional(PosInt),
})
export type AuthOAuthExchangeRequestContract = Static<typeof AuthOAuthExchangeRequestSchema>
export const AuthOAuthExchangeSessionResponseSchema = Type.Object({
  user: AuthUserContractSchema, access_token: NonEmptyStr, access_exp: Num,
  refresh_token: NonEmptyStr, refresh_exp: Num, remember: Bool, lane: Type.Optional(AuthLaneSchema),
})
export type AuthOAuthExchangeSessionResponseContract = Static<typeof AuthOAuthExchangeSessionResponseSchema>
export const AuthOAuthExchangeLinkResponseSchema = Type.Object({ linked: NonEmptyStr, user: Type.Object({ id: NonEmptyStr }) })
export type AuthOAuthExchangeLinkResponseContract = Static<typeof AuthOAuthExchangeLinkResponseSchema>
export const AuthOAuthExchangeResponseSchema = Type.Union([AuthOAuthExchangeSessionResponseSchema, AuthOAuthExchangeLinkResponseSchema])
export type AuthOAuthExchangeResponseContract = Static<typeof AuthOAuthExchangeResponseSchema>
export const AuthNativeAuthorizeRequestSchema = Type.Object({
  code_challenge: Type.String({ minLength: 43, maxLength: 43 }),
  code_challenge_method: Type.Literal('S256'),
  redirect_uri: NonEmptyStr,
  state: NonEmptyStr,
})
export type AuthNativeAuthorizeRequestContract = Static<typeof AuthNativeAuthorizeRequestSchema>
export const AuthNativeAuthorizeResponseSchema = Type.Object({
  callback_url: NonEmptyStr,
  deep_link_url: NonEmptyStr,
  code: Type.String({ minLength: 43, maxLength: 43 }),
  state: NonEmptyStr,
  profile_hint: Str,
  expires_in: PosInt,
})
export type AuthNativeAuthorizeResponseContract = Static<typeof AuthNativeAuthorizeResponseSchema>
export const AuthLogoutRequestSchema = Type.Object({ refresh_token: OptStr })
export type AuthLogoutRequestContract = Static<typeof AuthLogoutRequestSchema>
export const AuthLogoutResponseSchema = Type.Object({ revoked: Bool })
export type AuthLogoutResponseContract = Static<typeof AuthLogoutResponseSchema>

// ─── 7. Projects (`/api/chat-projects` & `/api/project-assets`) ──────────────
export const ChatProjectTemplateSchema = Type.Union([Type.Literal('blank'), Type.Literal('repo'), Type.Literal('research'), Type.Literal('writing')])
export type ChatProjectTemplateContract = Static<typeof ChatProjectTemplateSchema>
export const ChatProjectContractSchema = Type.Object({
  id: NonEmptyStr, name: Str, instructions: OptNullStr, color: OptNullStr, sortOrder: Num,
  createdAt: Num, updatedAt: Num, sessionCount: NonNegInt, boardProjectId: OptNullStr,
  archivedAt: Type.Optional(Type.Union([Num, Type.Null()])), pinnedAt: Type.Optional(Type.Union([Num, Type.Null()])),
  template: Type.Optional(Type.Union([ChatProjectTemplateSchema, Type.Null()])),
})
export type ChatProjectContract = Static<typeof ChatProjectContractSchema>
export const DeletedChatProjectContractSchema = Type.Object({ id: NonEmptyStr, name: Str, deletedAt: Num, sessionCount: NonNegInt })
export type DeletedChatProjectContract = Static<typeof DeletedChatProjectContractSchema>
export const ListChatProjectsQuerySchema = Type.Object({ deleted: OptStr })
export type ListChatProjectsQueryContract = Static<typeof ListChatProjectsQuerySchema>
export const ListChatProjectsResponseSchema = Type.Object({ projects: Type.Array(Type.Union([ChatProjectContractSchema, DeletedChatProjectContractSchema])) })
export type ListChatProjectsResponseContract = Static<typeof ListChatProjectsResponseSchema>
export const CreateChatProjectRequestSchema = Type.Object({ name: NonEmptyStr, instructions: OptNullStr, color: OptNullStr })
export type CreateChatProjectRequestContract = Static<typeof CreateChatProjectRequestSchema>
export const ChatProjectResponseSchema = Type.Object({ project: ChatProjectContractSchema })
export type ChatProjectResponseContract = Static<typeof ChatProjectResponseSchema>
export const PatchChatProjectRequestSchema = Type.Object({
  name: Type.Optional(NonEmptyStr), instructions: OptNullStr, color: OptNullStr,
  sortOrder: Type.Optional(Type.Integer()), boardProjectId: OptNullStr, archived: OptBool, pinned: OptBool,
})
export type PatchChatProjectRequestContract = Static<typeof PatchChatProjectRequestSchema>
export const DeleteChatProjectRequestSchema = Type.Object({ pausedCronJobIds: Type.Optional(Type.Array(Str)) })
export type DeleteChatProjectRequestContract = Static<typeof DeleteChatProjectRequestSchema>
export const DeleteChatProjectResponseSchema = Type.Object({ ok: Type.Literal(true) })
export type DeleteChatProjectResponseContract = Static<typeof DeleteChatProjectResponseSchema>
export const RestoreChatProjectResponseSchema = Type.Object({
  project: ChatProjectContractSchema, pausedCronJobIds: Type.Optional(Type.Array(Str)),
  relinkedSessions: Type.Optional(NonNegInt), relinkedSessionIds: Type.Optional(Type.Array(Str)),
  relinkedAssets: Type.Optional(NonNegInt),
})
export type RestoreChatProjectResponseContract = Static<typeof RestoreChatProjectResponseSchema>

// ─── 8. Bootstrap (`GET /api/client/bootstrap`) ──────────────────────────────
export const ClientDeployEnvSchema = Type.Union([Type.Literal('prod'), Type.Literal('dogfood'), Type.Literal('staging')])
export type ClientDeployEnvContract = Static<typeof ClientDeployEnvSchema>
export const ClientUpgradePolicySchema = Type.Union([Type.Literal('none'), Type.Literal('recommended'), Type.Literal('required')])
export type ClientUpgradePolicyContract = Static<typeof ClientUpgradePolicySchema>
export const ClientOAuthProviderSchema = Type.Union([Type.Literal('linuxdo'), Type.Literal('github')])
export type ClientOAuthProviderContract = Static<typeof ClientOAuthProviderSchema>
export const ClientServerFeaturesSchema = Type.Object({
  chips: Bool, recipeSchedule: Bool, unfiledSuggest: Bool, timelineShadow: Bool, taskboard: OptBool, filecardSniff: OptBool,
})
export type ClientServerFeaturesContract = Static<typeof ClientServerFeaturesSchema>
export const ClientMinVersionSchema = Type.Object({ desktop: Type.Optional(NonEmptyStr), mobile: Type.Optional(NonEmptyStr), webBuildId: Type.Optional(NonEmptyStr) })
export type ClientMinVersionContract = Static<typeof ClientMinVersionSchema>
export const ClientCapabilitiesSchema = Type.Object({
  billingEnabled: Bool, oauthProviders: Type.Array(ClientOAuthProviderSchema),
  nativePkceEnabled: Bool, desktopLocalModeEnabled: Bool, mobilePushEnabled: Bool,
})
export type ClientCapabilitiesContract = Static<typeof ClientCapabilitiesSchema>
export const ClientAuthBootstrapBlockSchema = Type.Object({
  browserAuthorizePath: NonEmptyStr,
  browserAuthorizePagePath: NonEmptyStr,
  supportsLoopbackCallback: Bool,
})
export type ClientAuthBootstrapBlockContract = Static<typeof ClientAuthBootstrapBlockSchema>
export const ClientDesktopBootstrapBlockSchema = Type.Object({
  registerOrigin: NonEmptyStr, egressOrigin: NonEmptyStr, spkiPin: NonEmptyStr, deviceCaPem: NonEmptyStr, keyringFp: NonEmptyStr,
  deepLinkScheme: Type.Optional(NonEmptyStr),
})
export type ClientDesktopBootstrapBlockContract = Static<typeof ClientDesktopBootstrapBlockSchema>
export const ClientBootstrapResponseSchema = Type.Object({
  protocolVersion: PosInt, minSupportedProtocol: PosInt, minClientVersion: ClientMinVersionSchema,
  upgradePolicy: ClientUpgradePolicySchema, deployEnv: ClientDeployEnvSchema, instanceName: NonEmptyStr,
  features: ClientServerFeaturesSchema, capabilities: ClientCapabilitiesSchema,
  auth: Type.Optional(ClientAuthBootstrapBlockSchema),
  desktop: Type.Optional(ClientDesktopBootstrapBlockSchema),
})
export type ClientBootstrapResponseContract = Static<typeof ClientBootstrapResponseSchema>

// ─── 9–14. High-Frequency Expansion Schemas (Taskboard, Marketplace, Agents, ApiKeys, Usage, Org) ─
const OkFlexResp = Type.Object({ ok: OptBool })
const ItemsFlexResp = Type.Object({ items: OptOpenArr, total: Type.Optional(NonNegInt) })
const PagedQuery = Type.Object({ q: OptStr, limit: Type.Optional(PosInt), offset: Type.Optional(NonNegInt) })
const TbProjectSchema = Type.Object({ id: NonEmptyStr, key: NonEmptyStr, name: Str, description: OptNullStr, workspace: OptNullStr })
const TbProjectEnvelope = Type.Object({ ok: OptBool, project: Type.Optional(TbProjectSchema) })
const TbTicketSchema = Type.Object({ id: OptStr, identifier: OptStr, projectId: OptStr, type: OptStr, status: OptStr, priority: OptStr, title: OptStr, version: Type.Optional(NonNegInt) })
const TbTicketEnvelope = Type.Object({ ok: OptBool, ticket: Type.Optional(TbTicketSchema) })
const TbVersionReq = Type.Object({ expectedVersion: Type.Optional(NonNegInt) })

// User-owned learning settings. No skill content, target principal or
// evidence payload may cross this control surface.
const LearningId = Type.String({ pattern: '^[a-f0-9]{64}$' })
const LearningRevision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const LearningAction = Type.Union([
  Type.Object({
    revision: LearningRevision,
    action: Type.Union([
      Type.Literal('enable'), Type.Literal('disable'), Type.Literal('clear'),
      Type.Literal('enable-auto'), Type.Literal('disable-auto'),
    ]),
  }, { additionalProperties: false }),
  Type.Object({
    revision: LearningRevision,
    action: Type.Union([Type.Literal('pause'), Type.Literal('resume'), Type.Literal('revert')]),
    id: LearningId,
  }, { additionalProperties: false }),
])
const LearningSummary = Type.Object({
  enabled: Bool,
  autoMaintain: Type.Optional(Bool),
  unified: Type.Optional(Bool),
  revision: LearningRevision,
  items: Type.Array(Type.Object({
    id: LearningId, name: Str, reason: Str,
    kind: Type.Union([Type.Literal('suggestion'), Type.Literal('review'), Type.Literal('hint')]),
    status: Type.Union([Type.Literal('observed'), Type.Literal('candidate'), Type.Literal('active'), Type.Literal('paused')]),
    locked: Type.Optional(Bool), views: NonNegInt, issues: NonNegInt, verified: NonNegInt, unknown: NonNegInt,
  }, { additionalProperties: false })),
}, { additionalProperties: false })

// ─── Canonical Route Contract Registry ───────────────────────────────────────
export interface HttpRouteContractDef {
  readonly domain: HttpRestContractDomain
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly path: string
  readonly params?: TSchema
  readonly query?: TSchema
  readonly request?: TSchema
  readonly response: TSchema
}

export const HTTP_REST_CONTRACTS_MAP = {
  // ── 1. sessions (15) ──
  'GET /api/sessions/list': { domain: 'sessions', method: 'GET', path: '/api/sessions/list', query: SessionListQuerySchema, response: SessionListResponseSchema },
  'PUT /api/sessions/:id': { domain: 'sessions', method: 'PUT', path: '/api/sessions/:id', request: PutSessionRequestSchema, response: PutSessionResponseSchema },
  'GET /api/sessions/:id': { domain: 'sessions', method: 'GET', path: '/api/sessions/:id', query: SessionGetQuerySchema, response: SessionDetailResponseSchema },
  'PATCH /api/sessions/:id': { domain: 'sessions', method: 'PATCH', path: '/api/sessions/:id', request: PatchSessionRequestSchema, response: PatchSessionResponseSchema },
  'DELETE /api/sessions/:id': { domain: 'sessions', method: 'DELETE', path: '/api/sessions/:id', response: DeleteSessionResponseSchema },
  'GET /api/sessions/:id/meta': { domain: 'sessions', method: 'GET', path: '/api/sessions/:id/meta', response: Type.Object({ id: OptStr, agentId: OptStr, title: OptStr, pinned: OptBool, updatedAt: OptNum }) },
  'POST /api/sessions/:id/read': { domain: 'sessions', method: 'POST', path: '/api/sessions/:id/read', response: Type.Object({ ok: OptBool, updatedAt: OptNum }) },
  'POST /api/sessions/read-all': { domain: 'sessions', method: 'POST', path: '/api/sessions/read-all', response: Type.Object({ ok: OptBool, markedCount: Type.Optional(NonNegInt) }) },
  'POST /api/sessions/batch': { domain: 'sessions', method: 'POST', path: '/api/sessions/batch', request: Type.Object({ ids: Type.Optional(Type.Array(Str)), action: OptStr, projectId: OptNullStr, archived: OptBool, pinned: OptBool }), response: Type.Object({ ok: OptBool, sessions: OptOpenArr, updated: Type.Optional(NonNegInt) }) },
  'GET /api/sessions/search': { domain: 'sessions', method: 'GET', path: '/api/sessions/search', query: Type.Object({ q: OptStr, limit: Type.Optional(PosInt), projectId: OptStr }), response: Type.Object({ hits: OptOpenArr, results: OptOpenArr, sessions: OptOpenArr }) },
  'POST /api/sessions/preheat': { domain: 'sessions', method: 'POST', path: '/api/sessions/preheat', request: Type.Object({ agentId: OptStr, modelId: OptStr, sessionId: OptStr }), response: Type.Object({ ok: OptBool, status: OptStr }) },
  'POST /api/sessions/:id/user-message': { domain: 'sessions', method: 'POST', path: '/api/sessions/:id/user-message', request: Type.Object({ id: OptStr, content: OptStr, createdAt: OptNum }), response: Type.Object({ ok: OptBool, seq: OptNum, updatedAt: OptNum }) },
  'POST /api/sessions/:id/codex-ultra': {
    domain: 'sessions', method: 'POST', path: '/api/sessions/:id/codex-ultra',
    request: Type.Object({ action: NonEmptyStr, agentId: NonEmptyStr, model: NonEmptyStr, mode: NonEmptyStr, id: OptStr, digest: OptStr }, { additionalProperties: false }),
    response: Type.Object({ state: NonEmptyStr, id: OptStr, expiresAt: OptNum, reason: OptStr }),
  },
  'GET /api/sessions/:id/background-tasks': { domain: 'sessions', method: 'GET', path: '/api/sessions/:id/background-tasks', response: Type.Object({ tasks: OptOpenArr, items: OptOpenArr }) },
  'POST /api/sessions/:id/swarm/command': { domain: 'sessions', method: 'POST', path: '/api/sessions/:id/swarm/command', request: Type.Object({ action: OptStr, command: OptStr, targetAgentId: OptStr, message: OptStr, idempotencyKey: OptStr }), response: Type.Object({ ok: OptBool, result: Type.Optional(Type.Unknown()) }) },
  'GET /api/sessions/:id/inflight-delegates': { domain: 'sessions', method: 'GET', path: '/api/sessions/:id/inflight-delegates', response: Type.Object({ jobs: OptOpenArr, items: OptOpenArr }) },
  // ── 2. billing (6) ──
  'GET /api/subscription/me': { domain: 'billing', method: 'GET', path: '/api/subscription/me', response: BillingSubscriptionMeResponseSchema },
  'GET /api/subscription/plans': { domain: 'billing', method: 'GET', path: '/api/subscription/plans', query: BillingSubscriptionPlansQuerySchema, response: BillingSubscriptionPlansResponseSchema },
  'GET /api/me/usage': { domain: 'billing', method: 'GET', path: '/api/me/usage', query: BillingUsageQuerySchema, response: BillingUsageResponseSchema },
  'POST /api/subscription/subscribe': { domain: 'billing', method: 'POST', path: '/api/subscription/subscribe', request: Type.Object({ plan_code: OptStr, pay_channel: OptStr }), response: Type.Object({ ok: OptBool, data: OptOpenRec }) },
  'POST /api/subscription/upgrade': { domain: 'billing', method: 'POST', path: '/api/subscription/upgrade', request: Type.Object({ plan_code: OptStr }), response: Type.Object({ ok: OptBool, data: OptOpenRec }) },
  'GET /api/payment/plans': { domain: 'billing', method: 'GET', path: '/api/payment/plans', response: Type.Object({ ok: OptBool, plans: OptOpenArr, data: OptOpenRec }) },
  // ── 3. pendingDecisions (2) ──
  'GET /api/me/pending-decisions': { domain: 'pendingDecisions', method: 'GET', path: '/api/me/pending-decisions', query: ListPendingDecisionsQuerySchema, response: ListPendingDecisionsResponseSchema },
  'POST /api/me/pending-decisions/:id/resolve': { domain: 'pendingDecisions', method: 'POST', path: '/api/me/pending-decisions/:id/resolve', request: ResolvePendingDecisionRequestSchema, response: ResolvePendingDecisionResponseSchema },
  // ── 4. sites (3) ──
  'GET /api/sites': { domain: 'sites', method: 'GET', path: '/api/sites', response: SitesSummaryResponseSchema },
  'GET /api/sites/:slug': { domain: 'sites', method: 'GET', path: '/api/sites/:slug', response: SiteDetailResponseSchema },
  'PATCH /api/sites/:slug': { domain: 'sites', method: 'PATCH', path: '/api/sites/:slug', request: PatchSiteRequestSchema, response: PatchSiteResponseSchema },
  // ── 5. models (4) ──
  'GET /api/public/models': { domain: 'models', method: 'GET', path: '/api/public/models', response: PublicModelsResponseSchema },
  'GET /api/public/config': { domain: 'models', method: 'GET', path: '/api/public/config', response: Type.Object({ turnstile_site_key: OptNullStr, billing_enabled: OptBool, oauth_providers: Type.Optional(Type.Array(Str)) }) },
  'GET /api/public/changelog': { domain: 'models', method: 'GET', path: '/api/public/changelog', response: Type.Object({ entries: OptOpenArr, items: OptOpenArr, version: OptStr }) },
  'GET /api/features': { domain: 'models', method: 'GET', path: '/api/features', response: Type.Object({ features: OptOpenRec, taskboard: OptBool, chips: OptBool }) },
  // ── 6. auth (9) ──
  'POST /api/auth/login': { domain: 'auth', method: 'POST', path: '/api/auth/login', request: AuthLoginRequestSchema, response: AuthLoginResponseSchema },
  'GET /api/me': { domain: 'auth', method: 'GET', path: '/api/me', response: AuthMeResponseSchema },
  'POST /api/auth/refresh': { domain: 'auth', method: 'POST', path: '/api/auth/refresh', request: AuthRefreshRequestSchema, response: AuthRefreshResponseSchema },
  'POST /api/auth/logout': { domain: 'auth', method: 'POST', path: '/api/auth/logout', request: AuthLogoutRequestSchema, response: AuthLogoutResponseSchema },
  'POST /api/auth/oauth/exchange': { domain: 'auth', method: 'POST', path: '/api/auth/oauth/exchange', request: AuthOAuthExchangeRequestSchema, response: AuthOAuthExchangeResponseSchema },
  'POST /api/auth/native/authorize': { domain: 'auth', method: 'POST', path: '/api/auth/native/authorize', request: AuthNativeAuthorizeRequestSchema, response: AuthNativeAuthorizeResponseSchema },
  'POST /api/auth/register': { domain: 'auth', method: 'POST', path: '/api/auth/register', request: Type.Object({ email: OptStr, password: OptStr, turnstile_token: OptStr, display_name: OptStr }), response: Type.Object({ ok: OptBool, user: OptOpenRec }) },
  'POST /api/auth/request-password-reset': { domain: 'auth', method: 'POST', path: '/api/auth/request-password-reset', request: Type.Object({ email: OptStr, turnstile_token: OptStr }), response: OkFlexResp },
  'POST /api/auth/verify-email': { domain: 'auth', method: 'POST', path: '/api/auth/verify-email', request: Type.Object({ token: OptStr }), response: OkFlexResp },
  // ── 7. projects (6) ──
  'GET /api/chat-projects': { domain: 'projects', method: 'GET', path: '/api/chat-projects', query: ListChatProjectsQuerySchema, response: ListChatProjectsResponseSchema },
  'POST /api/chat-projects': { domain: 'projects', method: 'POST', path: '/api/chat-projects', request: CreateChatProjectRequestSchema, response: ChatProjectResponseSchema },
  'PATCH /api/chat-projects/:id': { domain: 'projects', method: 'PATCH', path: '/api/chat-projects/:id', request: PatchChatProjectRequestSchema, response: ChatProjectResponseSchema },
  'DELETE /api/chat-projects/:id': { domain: 'projects', method: 'DELETE', path: '/api/chat-projects/:id', request: DeleteChatProjectRequestSchema, response: DeleteChatProjectResponseSchema },
  'POST /api/chat-projects/:id/restore': { domain: 'projects', method: 'POST', path: '/api/chat-projects/:id/restore', response: RestoreChatProjectResponseSchema },
  'GET /api/project-assets': { domain: 'projects', method: 'GET', path: '/api/project-assets', query: Type.Object({ projectId: OptStr, limit: Type.Optional(PosInt) }), response: Type.Object({ assets: OptOpenArr, items: OptOpenArr }) },
  // ── 8. bootstrap (1) ──
  'GET /api/client/bootstrap': { domain: 'bootstrap', method: 'GET', path: '/api/client/bootstrap', response: ClientBootstrapResponseSchema },
  // ── 9. taskboard (19) ──
  'GET /api/board/projects': { domain: 'taskboard', method: 'GET', path: '/api/board/projects', query: Type.Object({ includeArchived: OptStr }), response: ItemsFlexResp },
  'POST /api/board/projects': { domain: 'taskboard', method: 'POST', path: '/api/board/projects', request: Type.Object({ key: OptStr, name: OptStr, description: OptNullStr, workspace: OptNullStr, labels: Type.Optional(Type.Array(Str)) }), response: TbProjectEnvelope },
  'GET /api/board/projects/:id': { domain: 'taskboard', method: 'GET', path: '/api/board/projects/:id', response: TbProjectEnvelope },
  'PATCH /api/board/projects/:id': { domain: 'taskboard', method: 'PATCH', path: '/api/board/projects/:id', request: Type.Object({ name: OptStr, description: OptNullStr, workspace: OptNullStr, labels: Type.Optional(Type.Array(Str)) }), response: TbProjectEnvelope },
  'DELETE /api/board/projects/:id': { domain: 'taskboard', method: 'DELETE', path: '/api/board/projects/:id', response: TbProjectEnvelope },
  'GET /api/board/projects/:id/board': { domain: 'taskboard', method: 'GET', path: '/api/board/projects/:id/board', query: Type.Object({ ticketType: OptStr }), response: Type.Object({ project: OptOpenRec, pipeline: OptOpenRec, ticketType: OptStr, columns: OptOpenArr, inbox: OptOpenArr }) },
  'POST /api/board/projects/:id/ensure': { domain: 'taskboard', method: 'POST', path: '/api/board/projects/:id/ensure', response: TbProjectEnvelope },
  'GET /api/board/projects/:id/context': { domain: 'taskboard', method: 'GET', path: '/api/board/projects/:id/context', response: Type.Object({ version: OptNum, instructions: OptNullStr, context: OptOpenRec }) },
  'PUT /api/board/projects/:id/context': { domain: 'taskboard', method: 'PUT', path: '/api/board/projects/:id/context', request: Type.Object({ expectedVersion: OptNum, instructions: OptNullStr, skillNames: Type.Optional(Type.Array(Str)) }), response: Type.Object({ ok: OptBool, context: OptOpenRec }) },
  'GET /api/board/tickets': { domain: 'taskboard', method: 'GET', path: '/api/board/tickets', query: Type.Object({ projectId: OptStr, status: OptStr, type: OptStr, priority: OptStr, assignee: OptStr, q: OptStr, limit: Type.Optional(PosInt), offset: Type.Optional(NonNegInt) }), response: ItemsFlexResp },
  'POST /api/board/tickets': { domain: 'taskboard', method: 'POST', path: '/api/board/tickets', request: Type.Object({ projectId: OptStr, type: OptStr, title: OptStr, body: OptStr, priority: OptStr, severity: OptNullStr, labels: Type.Optional(Type.Array(Str)), assignee: OptNullStr }), response: TbTicketEnvelope },
  'GET /api/board/tickets/:id': { domain: 'taskboard', method: 'GET', path: '/api/board/tickets/:id', query: Type.Object({ expand: OptStr }), response: TbTicketEnvelope },
  'PATCH /api/board/tickets/:id': { domain: 'taskboard', method: 'PATCH', path: '/api/board/tickets/:id', request: Type.Object({ expectedVersion: Type.Optional(NonNegInt), title: OptStr, body: OptStr, priority: OptStr, severity: OptNullStr, labels: Type.Optional(Type.Array(Str)), assignee: OptNullStr, blockedReason: OptNullStr }), response: TbTicketEnvelope },
  'GET /api/board/tickets/:id/comments': { domain: 'taskboard', method: 'GET', path: '/api/board/tickets/:id/comments', query: PagedQuery, response: ItemsFlexResp },
  'POST /api/board/tickets/:id/comment': { domain: 'taskboard', method: 'POST', path: '/api/board/tickets/:id/comment', request: Type.Object({ body: OptStr, runId: OptNullStr, author: OptStr }), response: Type.Object({ ok: OptBool, comment: OptOpenRec }) },
  'POST /api/board/tickets/:id/approve': { domain: 'taskboard', method: 'POST', path: '/api/board/tickets/:id/approve', request: TbVersionReq, response: TbTicketEnvelope },
  'POST /api/board/tickets/:id/move': { domain: 'taskboard', method: 'POST', path: '/api/board/tickets/:id/move', request: Type.Object({ expectedVersion: Type.Optional(NonNegInt), toStageId: OptNullStr, reason: OptNullStr, confirmSkippedStages: OptBool, cancelRunningRun: OptBool }), response: Type.Object({ ticket: OptOpenRec, move: OptOpenRec }) },
  'GET /api/board/tickets/:id/timeline': { domain: 'taskboard', method: 'GET', path: '/api/board/tickets/:id/timeline', query: Type.Object({ limit: Type.Optional(PosInt), window: OptStr, before: OptStr }), response: ItemsFlexResp },
  'GET /api/board/settings': { domain: 'taskboard', method: 'GET', path: '/api/board/settings', response: Type.Object({ settings: OptOpenRec, usage: OptOpenRec }) },
  // ── 10. marketplace (12) ──
  'GET /api/marketplace/search': { domain: 'marketplace', method: 'GET', path: '/api/marketplace/search', query: Type.Object({ q: OptStr, kind: OptStr, category: OptStr, sort: OptStr, limit: Type.Optional(PosInt), offset: Type.Optional(NonNegInt) }), response: ItemsFlexResp },
  'GET /api/marketplace/installed': { domain: 'marketplace', method: 'GET', path: '/api/marketplace/installed', response: Type.Object({ items: OptOpenArr, installed: OptOpenArr }) },
  'POST /api/marketplace/install': { domain: 'marketplace', method: 'POST', path: '/api/marketplace/install', request: Type.Object({ slug: OptStr, version: OptStr, agentId: OptStr }), response: Type.Object({ ok: OptBool, slug: OptStr, item: OptOpenRec }) },
  'DELETE /api/marketplace/installed/:slug': { domain: 'marketplace', method: 'DELETE', path: '/api/marketplace/installed/:slug', response: OkFlexResp },
  'POST /api/marketplace/publish': { domain: 'marketplace', method: 'POST', path: '/api/marketplace/publish', request: Type.Object({ slug: OptStr, name: OptStr, description: OptStr, category: OptStr }), response: Type.Object({ ok: OptBool, slug: OptStr, item: OptOpenRec }) },
  'POST /api/marketplace/revision': { domain: 'marketplace', method: 'POST', path: '/api/marketplace/revision', request: Type.Object({ slug: OptStr, changelog: OptStr }), response: Type.Object({ ok: OptBool, item: OptOpenRec }) },
  'POST /api/marketplace/agent/publish': { domain: 'marketplace', method: 'POST', path: '/api/marketplace/agent/publish', request: Type.Object({ slug: OptStr, name: OptStr, agentId: OptStr }), response: Type.Object({ ok: OptBool, item: OptOpenRec }) },
  'POST /api/marketplace/connector/publish': { domain: 'marketplace', method: 'POST', path: '/api/marketplace/connector/publish', request: Type.Object({ slug: OptStr, name: OptStr }), response: Type.Object({ ok: OptBool, item: OptOpenRec }) },
  'GET /api/marketplace/my-publishes': { domain: 'marketplace', method: 'GET', path: '/api/marketplace/my-publishes', response: ItemsFlexResp },
  'POST /api/marketplace/my-publishes/:id/withdraw': { domain: 'marketplace', method: 'POST', path: '/api/marketplace/my-publishes/:id/withdraw', response: OkFlexResp },
  'GET /api/marketplace/my-agents': { domain: 'marketplace', method: 'GET', path: '/api/marketplace/my-agents', response: ItemsFlexResp },
  'GET /api/marketplace/:slug': { domain: 'marketplace', method: 'GET', path: '/api/marketplace/:slug', response: Type.Object({ item: OptOpenRec, slug: OptStr }) },
  // ── 11. agents (13) ──
  'GET /api/agents': { domain: 'agents', method: 'GET', path: '/api/agents', response: Type.Object({ agents: OptOpenArr, items: OptOpenArr }) },
  'POST /api/agents': { domain: 'agents', method: 'POST', path: '/api/agents', request: Type.Object({ id: OptStr, name: OptStr, model: OptStr, description: OptStr }), response: Type.Object({ ok: OptBool, agent: OptOpenRec, id: OptStr }) },
  'GET /api/agents/:id': { domain: 'agents', method: 'GET', path: '/api/agents/:id', response: Type.Object({ agent: OptOpenRec, id: OptStr }) },
  'PATCH /api/agents/:id': { domain: 'agents', method: 'PATCH', path: '/api/agents/:id', request: Type.Object({ name: OptStr, model: OptStr, description: OptStr }), response: Type.Object({ ok: OptBool, agent: OptOpenRec }) },
  'DELETE /api/agents/:id': { domain: 'agents', method: 'DELETE', path: '/api/agents/:id', response: OkFlexResp },
  'GET /api/agents/:id/persona': { domain: 'agents', method: 'GET', path: '/api/agents/:id/persona', response: Type.Object({ content: OptStr, persona: OptStr }) },
  'PUT /api/agents/:id/persona': { domain: 'agents', method: 'PUT', path: '/api/agents/:id/persona', request: Type.Object({ content: OptStr, persona: OptStr }), response: Type.Object({ ok: OptBool, content: OptStr }) },
  'GET /api/agents/:id/context-health': { domain: 'agents', method: 'GET', path: '/api/agents/:id/context-health', response: Type.Object({ agentId: OptStr, files: OptOpenArr }) },
  'GET /api/agents/:id/memory/memory': { domain: 'agents', method: 'GET', path: '/api/agents/:id/memory/memory', response: Type.Object({ content: OptStr, entries: OptOpenArr }) },
  'GET /api/skills': { domain: 'agents', method: 'GET', path: '/api/skills', response: Type.Object({ skills: OptOpenArr, items: OptOpenArr }) },
  'GET /api/skills/lifecycle/settings': { domain: 'agents', method: 'GET', path: '/api/skills/lifecycle/settings', response: LearningSummary },
  'POST /api/skills/lifecycle/settings': { domain: 'agents', method: 'POST', path: '/api/skills/lifecycle/settings', request: LearningAction, response: LearningSummary },
  'GET /api/collaboration-config': { domain: 'agents', method: 'GET', path: '/api/collaboration-config', response: Type.Object({ enabled: OptBool, agents: OptOpenArr }) },
  // ── 12. apiKeys (5) ──
  'GET /api/me/api-keys': { domain: 'apiKeys', method: 'GET', path: '/api/me/api-keys', response: Type.Object({ keys: OptOpenArr, items: OptOpenArr }) },
  'POST /api/me/api-keys': { domain: 'apiKeys', method: 'POST', path: '/api/me/api-keys', request: Type.Object({ name: OptStr, credit_limit: OptNullStr, expires_at: OptNullStr }), response: Type.Object({ key: OptOpenRec, secret: OptStr, raw_key: OptStr }) },
  'PATCH /api/me/api-keys/:id': { domain: 'apiKeys', method: 'PATCH', path: '/api/me/api-keys/:id', request: Type.Object({ name: OptStr, credit_limit: OptNullStr, disabled: OptBool }), response: Type.Object({ ok: OptBool, key: OptOpenRec }) },
  'DELETE /api/me/api-keys/:id': { domain: 'apiKeys', method: 'DELETE', path: '/api/me/api-keys/:id', response: OkFlexResp },
  'GET /api/me/api-keys/models': { domain: 'apiKeys', method: 'GET', path: '/api/me/api-keys/models', response: Type.Object({ models: OptOpenArr }) },
  // ── 13. usage (6) ──
  'GET /api/me/usage/report': { domain: 'usage', method: 'GET', path: '/api/me/usage/report', query: Type.Object({ days: Type.Optional(PosInt), from: OptStr, to: OptStr }), response: Type.Object({ summary: OptOpenRec, daily: OptOpenArr, by_model: OptOpenArr }) },
  'GET /api/me/api-keys/usage': { domain: 'usage', method: 'GET', path: '/api/me/api-keys/usage', query: Type.Object({ days: Type.Optional(PosInt), key_id: OptStr }), response: Type.Object({ summary: OptOpenRec, rows: OptOpenArr }) },
  'GET /api/me/preferences': { domain: 'usage', method: 'GET', path: '/api/me/preferences', response: Type.Object({ preferences: OptOpenRec }) },
  'PATCH /api/me/preferences': { domain: 'usage', method: 'PATCH', path: '/api/me/preferences', request: Type.Object({ preferences: OptOpenRec, locale: OptStr, theme: OptStr }), response: Type.Object({ ok: OptBool, preferences: OptOpenRec }) },
  'GET /api/me/messages': { domain: 'usage', method: 'GET', path: '/api/me/messages', query: PagedQuery, response: Type.Object({ messages: OptOpenArr, items: OptOpenArr, unread_count: Type.Optional(NonNegInt) }) },
  'GET /api/me/messages/unread_count': { domain: 'usage', method: 'GET', path: '/api/me/messages/unread_count', response: Type.Object({ unread_count: Type.Optional(NonNegInt), count: Type.Optional(NonNegInt) }) },
  // ── 14. org (11) ──
  'GET /api/org': { domain: 'org', method: 'GET', path: '/api/org', response: Type.Object({ org: Type.Optional(Type.Union([OpenRec, Type.Null()])), membership: Type.Optional(Type.Union([OpenRec, Type.Null()])) }) },
  'POST /api/org/provision': { domain: 'org', method: 'POST', path: '/api/org/provision', request: Type.Object({ name: OptStr, slug: OptStr }), response: Type.Object({ ok: OptBool, org: OptOpenRec }) },
  'GET /api/org/balance': { domain: 'org', method: 'GET', path: '/api/org/balance', response: Type.Object({ wallet: OptStr, period: OptStr, total: OptStr, balance: OptOpenRec }) },
  'GET /api/org/usage': { domain: 'org', method: 'GET', path: '/api/org/usage', query: Type.Object({ days: Type.Optional(PosInt) }), response: Type.Object({ summary: OptOpenRec, rows: OptOpenArr }) },
  'GET /api/org/members': { domain: 'org', method: 'GET', path: '/api/org/members', query: PagedQuery, response: Type.Object({ members: OptOpenArr, items: OptOpenArr }) },
  'GET /api/org/invitations': { domain: 'org', method: 'GET', path: '/api/org/invitations', response: Type.Object({ invitations: OptOpenArr, items: OptOpenArr }) },
  'POST /api/org/invitations': { domain: 'org', method: 'POST', path: '/api/org/invitations', request: Type.Object({ email: OptStr, role: OptStr }), response: Type.Object({ ok: OptBool, invitation: OptOpenRec }) },
  'POST /api/org/invitations/accept': { domain: 'org', method: 'POST', path: '/api/org/invitations/accept', request: Type.Object({ token: OptStr }), response: OkFlexResp },
  'GET /api/org/plans': { domain: 'org', method: 'GET', path: '/api/org/plans', response: Type.Object({ plans: OptOpenArr, data: OptOpenRec }) },
  'GET /api/org/subscription': { domain: 'org', method: 'GET', path: '/api/org/subscription', response: Type.Object({ subscription: OptOpenRec, data: OptOpenRec }) },
  'GET /api/org/seats': { domain: 'org', method: 'GET', path: '/api/org/seats', response: Type.Object({ seats: OptOpenRec, used: Type.Optional(NonNegInt), total: Type.Optional(NonNegInt) }) },
} as const satisfies Readonly<Record<string, HttpRouteContractDef>>

export type HttpRestContractSchemaMap = typeof HTTP_REST_CONTRACTS_MAP
export type HttpRestRouteKey = keyof HttpRestContractSchemaMap

/** Pure compile-time DTO map derived directly from `HTTP_REST_CONTRACTS_MAP` (0 B runtime). */
export type HttpRestContractMap = {
  readonly [K in HttpRestRouteKey]: {
    readonly domain: HttpRestContractSchemaMap[K]['domain']
    readonly method: HttpRestContractSchemaMap[K]['method']
    readonly path: HttpRestContractSchemaMap[K]['path']
    readonly query: HttpRestContractSchemaMap[K] extends { readonly query: infer Q extends TSchema }
      ? Static<Q>
      : undefined
    readonly request: HttpRestContractSchemaMap[K] extends {
      readonly request: infer B extends TSchema
    }
      ? Static<B>
      : undefined
    readonly response: Static<HttpRestContractSchemaMap[K]['response']>
  }
}

export const HTTP_REST_CONTRACTS: Readonly<Record<string, HttpRouteContractDef>> =
  HTTP_REST_CONTRACTS_MAP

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

function canonicalizeJsonValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalizeJsonValue)
  if (val !== null && typeof val === 'object') {
    const src = val as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(src).sort()) {
      const v = src[key]
      if (v !== undefined) out[key] = canonicalizeJsonValue(v)
    }
    return out
  }
  return val
}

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
    if (def.params) entry.params = canonicalizeJsonValue(def.params) as Record<string, unknown>
    if (def.query) entry.query = canonicalizeJsonValue(def.query) as Record<string, unknown>
    if (def.request) entry.request = canonicalizeJsonValue(def.request) as Record<string, unknown>
    routes[key] = entry
  }
  return {
    schema: 1,
    domains: [...HTTP_REST_CONTRACT_DOMAINS],
    routes,
  }
}
