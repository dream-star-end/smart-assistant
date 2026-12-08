import { type Static, Type } from '@sinclair/typebox'
import {
  EXPERT_TEAM_MAX_MEMBERS,
  EXPERT_TEAM_NAME_MAX_CHARS,
  EXPERT_TEAM_SYSTEM_HINT_MAX_CHARS,
} from './expertTeamTypes.js'
import type { ExpertTeamExecutionMode, SwarmPlaybookId } from './swarmPlaybookCatalog.js'

export {
  EXPERT_TEAM_ID_RE,
  EXPERT_TEAM_MAX_MEMBERS,
  EXPERT_TEAM_NAME_MAX_CHARS,
  EXPERT_TEAM_SLUG_RE,
  EXPERT_TEAM_SYSTEM_HINT_MAX_CHARS,
  sanitizeExpertTeamPayload,
} from './expertTeamTypes.js'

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
