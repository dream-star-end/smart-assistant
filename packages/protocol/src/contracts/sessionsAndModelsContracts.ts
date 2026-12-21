/**
 * Modular TypeBox REST contracts for `sessions`, `models`, `pendingDecisions`, and `projects`
 * domains (OCV5-1185 P1-4B).
 *
 * L0 Contract Invariant: ZERO `node:*` imports; open object schemas (`additionalProperties`
 * omitted) so legacy clients/servers pass extra fields cleanly.
 */
import { type Static, Type } from '@sinclair/typebox'

// ─── Sessions Extensions ─────────────────────────────────────────────────────
export const SessionMetaEndpointResponseSchema = Type.Object({
  id: Type.Optional(Type.String()),
  agentId: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  pinned: Type.Optional(Type.Boolean()),
  updatedAt: Type.Optional(Type.Number()),
  modelId: Type.Optional(Type.String()),
  projectId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  executionDeviceId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
})
export type SessionMetaEndpointResponseContract = Static<typeof SessionMetaEndpointResponseSchema>

export const SessionMarkReadResponseSchema = Type.Object({
  ok: Type.Boolean(),
  updatedAt: Type.Optional(Type.Number()),
})
export type SessionMarkReadResponseContract = Static<typeof SessionMarkReadResponseSchema>

export const SessionReadAllResponseSchema = Type.Object({
  ok: Type.Boolean(),
  markedCount: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type SessionReadAllResponseContract = Static<typeof SessionReadAllResponseSchema>

export const SessionBatchRequestSchema = Type.Object({
  ids: Type.Optional(Type.Array(Type.String())),
  action: Type.Optional(Type.String()),
  projectId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  archived: Type.Optional(Type.Boolean()),
  pinned: Type.Optional(Type.Boolean()),
})
export type SessionBatchRequestContract = Static<typeof SessionBatchRequestSchema>

export const SessionBatchResponseSchema = Type.Object({
  ok: Type.Optional(Type.Boolean()),
  sessions: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  updated: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type SessionBatchResponseContract = Static<typeof SessionBatchResponseSchema>

export const SessionSearchQuerySchema = Type.Object({
  q: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  projectId: Type.Optional(Type.String()),
})
export type SessionSearchQueryContract = Static<typeof SessionSearchQuerySchema>

export const SessionSearchResponseSchema = Type.Object({
  hits: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  results: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  sessions: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type SessionSearchResponseContract = Static<typeof SessionSearchResponseSchema>

export const SessionPreheatRequestSchema = Type.Object({
  agentId: Type.Optional(Type.String()),
  modelId: Type.Optional(Type.String()),
  sessionId: Type.Optional(Type.String()),
})
export type SessionPreheatRequestContract = Static<typeof SessionPreheatRequestSchema>

export const SessionPreheatResponseSchema = Type.Object({
  ok: Type.Boolean(),
  status: Type.Optional(Type.String()),
})
export type SessionPreheatResponseContract = Static<typeof SessionPreheatResponseSchema>

export const SessionUserMessageRequestSchema = Type.Object({
  id: Type.Optional(Type.String()),
  content: Type.Optional(Type.String()),
  createdAt: Type.Optional(Type.Number()),
  attachments: Type.Optional(Type.Array(Type.Unknown())),
})
export type SessionUserMessageRequestContract = Static<typeof SessionUserMessageRequestSchema>

export const SessionUserMessageResponseSchema = Type.Object({
  ok: Type.Boolean(),
  seq: Type.Optional(Type.Number()),
  updatedAt: Type.Optional(Type.Number()),
})
export type SessionUserMessageResponseContract = Static<typeof SessionUserMessageResponseSchema>

export const SessionBackgroundTasksResponseSchema = Type.Object({
  tasks: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type SessionBackgroundTasksResponseContract = Static<
  typeof SessionBackgroundTasksResponseSchema
>

export const SessionSwarmCommandRequestSchema = Type.Object({
  action: Type.Optional(Type.String()),
  command: Type.Optional(Type.String()),
  targetAgentId: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  idempotencyKey: Type.Optional(Type.String()),
})
export type SessionSwarmCommandRequestContract = Static<typeof SessionSwarmCommandRequestSchema>

export const SessionSwarmCommandResponseSchema = Type.Object({
  ok: Type.Boolean(),
  result: Type.Optional(Type.Unknown()),
})
export type SessionSwarmCommandResponseContract = Static<typeof SessionSwarmCommandResponseSchema>

export const SessionInflightDelegatesResponseSchema = Type.Object({
  jobs: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type SessionInflightDelegatesResponseContract = Static<
  typeof SessionInflightDelegatesResponseSchema
>

// ─── Models & Public Feature Discovery Extensions ────────────────────────────
export const PublicConfigResponseSchema = Type.Object({
  turnstile_site_key: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  billing_enabled: Type.Optional(Type.Boolean()),
  oauth_providers: Type.Optional(Type.Array(Type.String())),
  edition: Type.Optional(Type.String()),
})
export type PublicConfigResponseContract = Static<typeof PublicConfigResponseSchema>

export const PublicChangelogResponseSchema = Type.Object({
  entries: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  version: Type.Optional(Type.String()),
})
export type PublicChangelogResponseContract = Static<typeof PublicChangelogResponseSchema>

export const ServerFeaturesEndpointResponseSchema = Type.Object({
  features: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  taskboard: Type.Optional(Type.Boolean()),
  chips: Type.Optional(Type.Boolean()),
})
export type ServerFeaturesEndpointResponseContract = Static<
  typeof ServerFeaturesEndpointResponseSchema
>

// ─── Projects Assets Extension ───────────────────────────────────────────────
export const ListProjectAssetsQuerySchema = Type.Object({
  projectId: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
})
export type ListProjectAssetsQueryContract = Static<typeof ListProjectAssetsQuerySchema>

export const ListProjectAssetsResponseSchema = Type.Object({
  assets: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type ListProjectAssetsResponseContract = Static<typeof ListProjectAssetsResponseSchema>
