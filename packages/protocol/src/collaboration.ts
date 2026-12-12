/**
 * Unified top-level collaboration mode (solo / advisor / team / swarm).
 *
 * Wire name is `collabMode`, never `collaborationMode`: Codex native runtime
 * payloads use that name and pgSessionsBackend strips it as a private field.
 */
export const COLLABORATION_MODES = ['solo', 'advisor', 'team', 'swarm'] as const
export type CollaborationMode = (typeof COLLABORATION_MODES)[number]

export const DEFAULT_ADVISOR_MODEL = 'gpt-6.3-astra'
export const ALLOWED_ADVISOR_MODEL_IDS = [
  'gpt-6.3-astra',
  'antigravity-gemini-4-neon',
  'antigravity-gemini-4-carbon',
] as const
export type AllowedAdvisorModelId = (typeof ALLOWED_ADVISOR_MODEL_IDS)[number]

export function isAllowedAdvisorModelId(modelId: unknown): modelId is AllowedAdvisorModelId {
  if (typeof modelId !== 'string') return false
  const trimmed = modelId.trim()
  return (ALLOWED_ADVISOR_MODEL_IDS as readonly string[]).includes(trimmed)
}

export const ADVISOR_AGENT_ID = 'advisor'
export const HIDDEN_REVIEWER_AGENT_ID = 'hidden-reviewer'

export const CONSULT_INVOCATION_HEADER = 'x-openclaude-consult-invocation'

export function isCollaborationMode(value: unknown): value is CollaborationMode {
  return value === 'solo' || value === 'advisor' || value === 'team' || value === 'swarm'
}

/**
 * Single priority: explicit collabMode wins. Legacy swarmMode=true maps to
 * swarm and legacy teamMode=true maps to team only when collabMode is omitted
 * (swarm takes precedence over team when both legacy booleans are true).
 * Conflicting legacy booleans are ignored when explicit collabMode is valid.
 */
export function normalizeCollabMode(input: {
  collabMode?: unknown
  teamMode?: unknown
  swarmMode?: unknown
}): CollaborationMode {
  if (isCollaborationMode(input.collabMode)) return input.collabMode
  if (input.swarmMode === true) return 'swarm'
  if (input.teamMode === true) return 'team'
  return 'solo'
}

export function collabModeToTeamMode(mode: CollaborationMode): boolean {
  return mode === 'team'
}

export function collabModeToSwarmMode(mode: CollaborationMode): boolean {
  return mode === 'swarm'
}

export function collabConfigVersionOf(input: {
  mode: CollaborationMode
  advisorModel?: string | null
}): string {
  const model = input.mode === 'advisor' ? (input.advisorModel ?? '').trim() : ''
  return `v1:${input.mode}:${model}`
}

export * from './executionSpan.js'
