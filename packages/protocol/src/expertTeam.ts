import { type Static, Type } from '@sinclair/typebox'
import { isHiddenSystemAgentId } from './agentVisibility.js'
import {
  type ExpertTeamExecutionMode,
  type SwarmPlaybookId,
  isExpertTeamExecutionMode,
  isSwarmPlaybookId,
} from './swarmPlaybookCatalog.js'

export const EXPERT_TEAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const EXPERT_TEAM_SLUG_RE = /^[a-zA-Z0-9_-]{1,64}$/
export const EXPERT_TEAM_NAME_MAX_CHARS = 80
export const EXPERT_TEAM_SYSTEM_HINT_MAX_CHARS = 1200
export const EXPERT_TEAM_MAX_MEMBERS = 8

export const ExpertTeamPayloadSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64 }),
    name: Type.String({ minLength: 1, maxLength: EXPERT_TEAM_NAME_MAX_CHARS }),
    leadAgentId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    memberSlugs: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
      minItems: 1,
      maxItems: EXPERT_TEAM_MAX_MEMBERS,
    }),
    collabMode: Type.Union([Type.Literal('swarm'), Type.Literal('team')]),
    systemHint: Type.String({ minLength: 1, maxLength: EXPERT_TEAM_SYSTEM_HINT_MAX_CHARS }),
    playbookId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    executionMode: Type.Optional(
      Type.Union([
        Type.Literal('swarm_playbook'),
        Type.Literal('council'),
        Type.Literal('team_crew'),
      ]),
    ),
  },
  { additionalProperties: false },
)

export type ExpertTeamPayload = Static<typeof ExpertTeamPayloadSchema> & {
  playbookId?: SwarmPlaybookId
  executionMode?: ExpertTeamExecutionMode
}

const BOUNDARY_TAG_RE = /<\/?\s*expert_team_directive[^>]*>/gi

function stripControlChars(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      continue
    }
    out += input[i]
  }
  return out
}

function sanitizeBoundedText(raw: unknown, maxChars: number, singleLine: boolean): string {
  if (typeof raw !== 'string') return ''
  let text = stripControlChars(raw.replace(/\r\n?/g, '\n')).replace(BOUNDARY_TAG_RE, '')
  if (singleLine) {
    text = text.replace(/\s+/g, ' ').trim()
  } else {
    text = text.replace(/\n{3,}/g, '\n\n').trim()
  }
  if (!text) return ''
  return text.length > maxChars ? text.slice(0, maxChars).trimEnd() : text
}

/**
 * Validate and sanitize an inbound expert-team payload so only bounded,
 * boundary-safe collaboration hints reach the turn preamble and model context.
 * Returns undefined for malformed, empty, or hidden-agent-targeting inputs.
 */
export function sanitizeExpertTeamPayload(raw: unknown): ExpertTeamPayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>

  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  if (!EXPERT_TEAM_ID_RE.test(id)) return undefined

  const name = sanitizeBoundedText(obj.name, EXPERT_TEAM_NAME_MAX_CHARS, true)
  if (!name) return undefined

  const rawLead = typeof obj.leadAgentId === 'string' ? obj.leadAgentId.trim() : ''
  const leadAgentId =
    rawLead && EXPERT_TEAM_SLUG_RE.test(rawLead) && !isHiddenSystemAgentId(rawLead)
      ? rawLead
      : undefined

  const collabMode = obj.collabMode
  if (collabMode !== 'swarm' && collabMode !== 'team') return undefined

  const systemHint = sanitizeBoundedText(obj.systemHint, EXPERT_TEAM_SYSTEM_HINT_MAX_CHARS, false)
  if (!systemHint) return undefined

  if (!Array.isArray(obj.memberSlugs)) return undefined
  const memberSlugs: string[] = []
  const seen = new Set<string>()
  for (const candidate of obj.memberSlugs) {
    if (typeof candidate !== 'string') continue
    const slug = candidate.trim()
    if (!EXPERT_TEAM_SLUG_RE.test(slug) || isHiddenSystemAgentId(slug) || seen.has(slug)) {
      continue
    }
    seen.add(slug)
    memberSlugs.push(slug)
    if (memberSlugs.length >= EXPERT_TEAM_MAX_MEMBERS) break
  }
  if (memberSlugs.length === 0) return undefined

  let playbookId: SwarmPlaybookId | undefined
  if (obj.playbookId !== undefined) {
    if (typeof obj.playbookId !== 'string') return undefined
    const trimmedPlaybook = obj.playbookId.trim().toLowerCase()
    if (!isSwarmPlaybookId(trimmedPlaybook)) return undefined
    playbookId = trimmedPlaybook
  }

  let executionMode: ExpertTeamExecutionMode | undefined
  if (obj.executionMode !== undefined) {
    if (!isExpertTeamExecutionMode(obj.executionMode)) return undefined
    executionMode = obj.executionMode
  }

  return {
    id,
    name,
    ...(leadAgentId ? { leadAgentId } : {}),
    memberSlugs,
    collabMode,
    systemHint,
    ...(playbookId ? { playbookId } : {}),
    ...(executionMode ? { executionMode } : {}),
  }
}
