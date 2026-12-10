/**
 * Modular TypeBox REST contracts for `marketplace` and `agents` domains (OCV5-1185 P1-4B).
 *
 * L0 Contract Invariant: ZERO `node:*` imports; open object schemas.
 */
import { type Static, Type } from '@sinclair/typebox'

// ─── Marketplace (`/api/marketplace/*`) ──────────────────────────────────────
export const MarketplaceSearchQuerySchema = Type.Object({
  q: Type.Optional(Type.String()),
  kind: Type.Optional(Type.String()),
  category: Type.Optional(Type.String()),
  sort: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type MarketplaceSearchQueryContract = Static<typeof MarketplaceSearchQuerySchema>

export const MarketplaceSearchResponseSchema = Type.Object({
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  total: Type.Optional(Type.Integer({ minimum: 0 })),
})
export type MarketplaceSearchResponseContract = Static<typeof MarketplaceSearchResponseSchema>

export const MarketplaceInstalledResponseSchema = Type.Object({
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  installed: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type MarketplaceInstalledResponseContract = Static<typeof MarketplaceInstalledResponseSchema>

export const MarketplaceInstallRequestSchema = Type.Object({
  slug: Type.String({ minLength: 1 }),
  version: Type.Optional(Type.String()),
  agentId: Type.Optional(Type.String()),
})
export type MarketplaceInstallRequestContract = Static<typeof MarketplaceInstallRequestSchema>

export const MarketplaceMutationResponseSchema = Type.Object({
  ok: Type.Optional(Type.Boolean()),
  slug: Type.Optional(Type.String()),
  item: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
})
export type MarketplaceMutationResponseContract = Static<typeof MarketplaceMutationResponseSchema>

export const MarketplacePublishRequestSchema = Type.Object({
  slug: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
  category: Type.Optional(Type.String()),
})
export type MarketplacePublishRequestContract = Static<typeof MarketplacePublishRequestSchema>

export const MarketplaceDetailResponseSchema = Type.Object({
  item: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  slug: Type.Optional(Type.String()),
})
export type MarketplaceDetailResponseContract = Static<typeof MarketplaceDetailResponseSchema>

// ─── Agents & Skills (`/api/agents/*`, `/api/skills`, `/api/collaboration-config`) ──
export const AgentItemContractSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  name: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
})
export type AgentItemContract = Static<typeof AgentItemContractSchema>

export const ListAgentsResponseSchema = Type.Object({
  agents: Type.Optional(Type.Array(AgentItemContractSchema)),
  items: Type.Optional(Type.Array(AgentItemContractSchema)),
})
export type ListAgentsResponseContract = Static<typeof ListAgentsResponseSchema>

export const CreateAgentRequestSchema = Type.Object({
  id: Type.Optional(Type.String()),
  name: Type.String({ minLength: 1 }),
  model: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
})
export type CreateAgentRequestContract = Static<typeof CreateAgentRequestSchema>

export const PatchAgentRequestSchema = Type.Object({
  name: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
})
export type PatchAgentRequestContract = Static<typeof PatchAgentRequestSchema>

export const AgentDetailResponseSchema = Type.Object({
  ok: Type.Optional(Type.Boolean()),
  agent: Type.Optional(AgentItemContractSchema),
  id: Type.Optional(Type.String()),
})
export type AgentDetailResponseContract = Static<typeof AgentDetailResponseSchema>

export const AgentPersonaRequestSchema = Type.Object({
  content: Type.Optional(Type.String()),
  persona: Type.Optional(Type.String()),
})
export type AgentPersonaRequestContract = Static<typeof AgentPersonaRequestSchema>

export const AgentPersonaResponseSchema = Type.Object({
  ok: Type.Optional(Type.Boolean()),
  content: Type.Optional(Type.String()),
  persona: Type.Optional(Type.String()),
})
export type AgentPersonaResponseContract = Static<typeof AgentPersonaResponseSchema>

export const AgentContextHealthResponseSchema = Type.Object({
  agentId: Type.Optional(Type.String()),
  files: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type AgentContextHealthResponseContract = Static<typeof AgentContextHealthResponseSchema>

export const AgentMemoryResponseSchema = Type.Object({
  content: Type.Optional(Type.String()),
  entries: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type AgentMemoryResponseContract = Static<typeof AgentMemoryResponseSchema>

export const ListSkillsResponseSchema = Type.Object({
  skills: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  items: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type ListSkillsResponseContract = Static<typeof ListSkillsResponseSchema>

export const CollaborationConfigResponseSchema = Type.Object({
  enabled: Type.Optional(Type.Boolean()),
  agents: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
})
export type CollaborationConfigResponseContract = Static<typeof CollaborationConfigResponseSchema>
