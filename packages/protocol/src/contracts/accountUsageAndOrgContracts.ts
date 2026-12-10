/**
 * Modular TypeBox REST contracts for `apiKeys`, `usage`, `org`, `billing`, and `auth`
 * extensions (OCV5-1185 P1-4B).
 *
 * L0 Contract Invariant: ZERO `node:*` imports; open object schemas; credit amounts remain
 * exact BigInt strings on the wire.
 */
import { type Static, Type } from '@sinclair/typebox'

// ─── API Keys (`/api/me/api-keys*`) ──────────────────────────────────────────
export const ApiKeyItemContractSchema = Type.Object({
  id: Type.Union([Type.String(), Type.Number()]),
  name: Type.String(),
  prefix: Type.Optional(Type.String()),
  created_at: Type.Optional(Type.String()),
  revoked_at: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type ApiKeyItemContract = Static<typeof ApiKeyItemContractSchema>

export const ListApiKeysResponseSchema = Type.Object({
  keys: Type.Optional(Type.Array(ApiKeyItemContractSchema)),
  items: Type.Optional(Type.Array(ApiKeyItemContractSchema)),
})
export type ListApiKeysResponseContract = Static<typeof ListApiKeysResponseSchema>

export const CreateApiKeyRequestSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  credit_limit: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  expires_at: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type CreateApiKeyRequestContract = Static<typeof CreateApiKeyRequestSchema>

export const CreateApiKeyResponseSchema = Type.Object({
  key: Type.Optional(ApiKeyItemContractSchema),
  secret: Type.Optional(Type.String()),
  raw_key: Type.Optional(Type.String()),
})
export type CreateApiKeyResponseContract = Static<typeof CreateApiKeyResponseSchema>

export const PatchApiKeyRequestSchema = Type.Object({
  name: Type.Optional(Type.String()),
  credit_limit: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  disabled: Type.Optional(Type.Boolean()),
})
export type PatchApiKeyRequestContract = Static<typeof PatchApiKeyRequestSchema>

export const ApiKeyMutationResponseSchema = Type.Object({
  ok: Type.Optional(Type.Boolean()),
  key: Type.Optional(ApiKeyItemContractSchema),
})
export type ApiKeyMutationResponseContract = Static<typeof ApiKeyMutationResponseSchema>

export const ApiKeyModelsResponseSchema = Type.Object({
  models: Type.Array(Type.Record(Type.String(), Type.Unknown())),
})
export type ApiKeyModelsResponseContract = Static<typeof ApiKeyModelsResponseSchema>

// ─── Usage, Preferences & Inbox (`/api/me/usage/*`, `/api/me/preferences`, `/api/me/messages*`) ─
export const UsageReportQuerySchema = Type.Object({
  days: Type.Optional(Type.Integer({ minimum: 1 })),
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
})
export type UsageReportQueryContract = Static<typeof UsageReportQuerySchema>

export const UsageReportResponseSchema = Type.Object({
  summary: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  daily: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  by_model: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type UsageReportResponseContract = Static<typeof UsageReportResponseSchema>

export const UserPreferencesResponseSchema = Type.Object({
  preferences: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
})
export type UserPreferencesResponseContract = Static<typeof UserPreferencesResponseSchema>

export const PatchUserPreferencesRequestSchema = Type.Object({
  preferences: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  locale: Type.Optional(Type.String()),
  theme: Type.Optional(Type.String()),
})
export type PatchUserPreferencesRequestContract = Static<typeof PatchUserPreferencesRequestSchema>

export const UserInboxMessagesResponseSchema = Type.Object({
  messages: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  unread_count: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type UserInboxMessagesResponseContract = Static<typeof UserInboxMessagesResponseSchema>

export const UserInboxUnreadCountResponseSchema = Type.Object({
  unread_count: Type.Optional(Type.Integer({ minimum: 0 })),
  count: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type UserInboxUnreadCountResponseContract = Static<typeof UserInboxUnreadCountResponseSchema>

// ─── Organization (`/api/org*`) ──────────────────────────────────────────────
export const OrgOverviewResponseSchema = Type.Object({
  org: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])),
  membership: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])),
})
export type OrgOverviewResponseContract = Static<typeof OrgOverviewResponseSchema>

export const OrgProvisionRequestSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  slug: Type.Optional(Type.String()),
})
export type OrgProvisionRequestContract = Static<typeof OrgProvisionRequestSchema>

export const OrgBalanceResponseSchema = Type.Object({
  wallet: Type.Optional(Type.String()),
  period: Type.Optional(Type.String()),
  total: Type.Optional(Type.String()),
  balance: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
})
export type OrgBalanceResponseContract = Static<typeof OrgBalanceResponseSchema>

export const OrgMembersResponseSchema = Type.Object({
  members: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type OrgMembersResponseContract = Static<typeof OrgMembersResponseSchema>

export const OrgInvitationsResponseSchema = Type.Object({
  invitations: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type OrgInvitationsResponseContract = Static<typeof OrgInvitationsResponseSchema>

export const OrgCreateInvitationRequestSchema = Type.Object({
  email: Type.String({ minLength: 1 }),
  role: Type.Optional(Type.String()),
})
export type OrgCreateInvitationRequestContract = Static<typeof OrgCreateInvitationRequestSchema>

export const OrgAcceptInvitationRequestSchema = Type.Object({
  token: Type.String({ minLength: 1 }),
})
export type OrgAcceptInvitationRequestContract = Static<typeof OrgAcceptInvitationRequestSchema>

export const OrgPlansResponseSchema = Type.Object({
  plans: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  data: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
})
export type OrgPlansResponseContract = Static<typeof OrgPlansResponseSchema>

export const OrgSeatsResponseSchema = Type.Object({
  seats: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  used: Type.Optional(Type.Integer({ minimum: 0 })),
  total: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type OrgSeatsResponseContract = Static<typeof OrgSeatsResponseSchema>

// ─── Auth & Billing Extensions ───────────────────────────────────────────────
export const AuthRegisterRequestSchema = Type.Object({
  email: Type.String({ minLength: 1 }),
  password: Type.String({ minLength: 1 }),
  turnstile_token: Type.Optional(Type.String()),
  display_name: Type.Optional(Type.String()),
})
export type AuthRegisterRequestContract = Static<typeof AuthRegisterRequestSchema>

export const AuthPasswordResetRequestSchema = Type.Object({
  email: Type.String({ minLength: 1 }),
  turnstile_token: Type.Optional(Type.String()),
})
export type AuthPasswordResetRequestContract = Static<typeof AuthPasswordResetRequestSchema>

export const AuthVerifyEmailRequestSchema = Type.Object({
  token: Type.String({ minLength: 1 }),
})
export type AuthVerifyEmailRequestContract = Static<typeof AuthVerifyEmailRequestSchema>

export const GenericOkEnvelopeResponseSchema = Type.Object({
  ok: Type.Optional(Type.Boolean()),
})
export type GenericOkEnvelopeResponseContract = Static<typeof GenericOkEnvelopeResponseSchema>

export const BillingSubscribeRequestSchema = Type.Object({
  plan_code: Type.String({ minLength: 1 }),
  pay_channel: Type.Optional(Type.String()),
})
export type BillingSubscribeRequestContract = Static<typeof BillingSubscribeRequestSchema>
