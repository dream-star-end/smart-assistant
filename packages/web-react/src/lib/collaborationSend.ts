import { api, ApiError } from './api'
import type { ExpertTeamPreset } from './expertCatalog'
import {
  type CollabUiState,
  collaborationPutBody,
  continuePrimaryWithoutAdvisor,
  isTopLevelCollabAgent,
  recommendedAdvisorModel,
  refreshOriginalAdvisorForSend,
} from './collaborationConfig'

type Auth = Parameters<typeof api.getCollaborationConfig>[0]

/**
 * Turn-scoped routing rules when an expert team is active:
 * - Swarm-preferred expert teams auto-enable Antigravity native swarm when the selected model supports it
 *   (and otherwise run team-mode delegation via `sendCollabFields`).
 * - Active expert team turns must never persist into session/global collaboration-config preferences.
 */
export function resolveExpertTeamTurnRouting(input: {
  activeExpertTeam?: ExpertTeamPreset | null
  modelIsAntigravity: boolean
  activeSwarmMode: boolean
  slashSwarmMatched: boolean
}): {
  effectiveSwarmMode: boolean
  shouldPersistSessionCollab: boolean
} {
  const teamWantsSwarm = input.activeExpertTeam?.collabMode === 'swarm'
  const effectiveSwarmMode =
    input.modelIsAntigravity &&
    (input.activeSwarmMode || input.slashSwarmMatched || teamWantsSwarm)
  return {
    effectiveSwarmMode,
    shouldPersistSessionCollab: !input.activeExpertTeam,
  }
}

/** Bounded recovery of this send's original advisor; never adopt another send's intent. */
export async function prepareAdvisorSend(input: {
  agentId: string
  original: CollabUiState
  auth: Auth | null
  sessionId: string | null | undefined
  parentEngine?: string
  activeExpertTeam?: ExpertTeamPreset | null
  isCurrent: () => boolean
  update: (state: CollabUiState, recovered: boolean) => void
}): Promise<{ state: CollabUiState; recoveredAdvisor: boolean } | null> {
  if (input.activeExpertTeam) {
    return { state: input.original, recoveredAdvisor: false }
  }
  const { original, auth, isCurrent } = input
  const eligibleAgent = isTopLevelCollabAgent(input.agentId)
  let state = original
  let continueSolo = continuePrimaryWithoutAdvisor(original)
  let refreshed = false
  if (
    eligibleAgent &&
    original.mode === 'advisor' &&
    (!original.advisorCatalogResolved ||
      original.advisorModels.length === 0 ||
      original.advisorUnavailableReason) &&
    auth
  ) {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 5000)
    try {
      const fresh = await api.getCollaborationConfig(auth, input.sessionId || undefined, {
        signal: controller.signal,
      })
      if (!isCurrent()) return null
      const recovered = refreshOriginalAdvisorForSend(original, fresh, input.parentEngine)
      state = recovered.state
      continueSolo = recovered.continueSolo
      refreshed = true
    } catch {
      if (!isCurrent()) return null
      // Retain the submitted intent; recover a still-blocked catalog below.
    } finally {
      window.clearTimeout(timer)
    }
  }
  if (!isCurrent()) return null
  const blockedUnknownAdvisor =
    eligibleAgent &&
    original.mode === 'advisor' &&
    !state.advisorCatalogResolved &&
    !!state.advisorUnavailableReason
  continueSolo ||= blockedUnknownAdvisor
  const recoveredAdvisor = eligibleAgent && continueSolo
  if (recoveredAdvisor) {
    state = { ...state, mode: 'solo', advisorModel: null, configVersion: '' }
    input.update(state, true)
  } else if (refreshed) input.update(state, false)
  return { state, recoveredAdvisor }
}

/**
 * Materialize the first-send collaboration override for a new session.
 * Align with persistCollab: one CAS 409 → GET fresh rev → PUT retry so a
 * stale expectedRev (new-chat race / concurrent leave-team write) does not
 * surface as「协作配置保存失败」and leave the header stuck on default team.
 */
export async function saveInitialCollaboration(
  auth: Auth,
  sessionId: string,
  state: CollabUiState,
  asDefault: boolean,
  identityEpoch: number,
) {
  const bodyFor = (rev: number) =>
    collaborationPutBody({
      sessionId,
      mode: state.mode,
      advisorModel:
        state.mode === 'advisor' ? (state.advisorModel ?? recommendedAdvisorModel(state)) : null,
      expectedRev: rev,
      asDefault,
    })
  const stillCurrent = () => auth.snapshot().epoch === identityEpoch
  try {
    const doc = await api.putCollaborationConfig(auth, bodyFor(state.rev))
    return stillCurrent() ? doc : null
  } catch (error) {
    if (!stillCurrent()) return null
    if (!(error instanceof ApiError) || error.status !== 409) throw error
    try {
      const fresh = await api.getCollaborationConfig(auth, sessionId)
      if (!stillCurrent()) return null
      const saved = await api.putCollaborationConfig(auth, bodyFor(fresh.rev))
      return stillCurrent() ? saved : null
    } catch (retryErr) {
      if (!stillCurrent()) return null
      throw retryErr
    }
  }
}

/** Send already carries solo: session-only persistence must never block or replay it. */
export async function persistRecoveredAdvisor(input: {
  auth: Auth
  sessionId: string
  rev: number
  isCurrent: () => boolean
  ensureSession: (sessionId: string) => Promise<unknown> | undefined
}): Promise<void> {
  try {
    if (!input.isCurrent()) return
    const ensured = await input.ensureSession(input.sessionId)
    if (!ensured || !input.isCurrent()) return
    await api.putCollaborationConfig(
      input.auth,
      collaborationPutBody({
        sessionId: input.sessionId,
        mode: 'solo',
        advisorModel: null,
        expectedRev: input.rev,
      }),
    )
  } catch {
    /* The turn has already been sent exactly once. */
  }
}
