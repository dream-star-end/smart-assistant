/**
 * Resident prompt inputs. Hold only this submission's optional reads and
 * closures; a retry may reuse the prepared note but never a different user's
 * recall. The hot generation supplies build-mode functions on each call.
 */
import type { SessionSubmitHost } from './sessionSubmit.js'
import type { AgentSession } from './sessionTypes.js'
import type { SubmitContextPrepDeps } from './session/submitContextPrep.js'
import type { TurnPromptProof } from '@openclaude/protocol'
import { readAssistantTail, readTurnRecallIndex, withAssistantTail } from './assistant/contextPort.js'
import { attachHistoricalContextImages, buildHistoricalContextPayload, buildHistoricalContextPrompt } from './historicalContextPayload.js'
import { finalizeEfficiencyTurn, prepareEfficiencyTurnNote } from './agentEfficiencyGuard.js'
import { isRemoteV4ResumeId, parseRemoteV4ResumeId } from './contracts/remoteResumeId.js'
import { decideEngineCwd } from './engineCwd.js'
import { getDesiredIntelligentUi, intelligentUiNeedsRestart, isIntelligentUiApplied } from './intelligentUiDesired.js'
import { clearRunnerPromptPrivacy, prepareRunnerPromptPrivacy } from './promptPrivacyRuntime.js'

// Query UI only for runners with a recorded fingerprint. A provided proof
// supersedes live reads for this turn. Start the privacy check first.
export function readRunnerPromptRevision(session: AgentSession, assertCurrent: () => void, proof?: TurnPromptProof) {
  const applied = (session.runner as { promptIntelligentUi?: unknown }).promptIntelligentUi
  const check = isIntelligentUiApplied(applied)
  const pending = Promise.all([
    prepareRunnerPromptPrivacy(session.runner, session.peerId, { assertCurrent }, proof),
    check && !proof ? getDesiredIntelligentUi(session.sessionKey).catch(() => undefined)
      : Promise.resolve(proof?.intelligentUi ?? undefined),
  ])
  return {
    pending,
    needsUiRestart: (desired: Awaited<typeof pending>[1]) => check && intelligentUiNeedsRestart(applied, desired),
  }
}

function buildContextPrepDeps(
  host: SessionSubmitHost,
  generation: Pick<SubmitContextPrepDeps, 'buildModeTitle' | 'withBuildModeWorkflow'>,
  note: Promise<string | null> | null,
): SubmitContextPrepDeps {
  return {
    // Build-mode helpers travel with this exact submit generation. The media
    // adapter and runner lifecycle stay on their resident host modules.
    ...generation,
    attachHistoricalContextImages,
    isRemoteV4ResumeId,
    parseRemoteV4ResumeId,
    buildHistoricalContextPrompt,
    buildHistoricalContextPayload,
    prepareEfficiencyTurnNote: note ? () => note : prepareEfficiencyTurnNote,
    getResumeMapId: (key) => host._resumeMap.get(key),
    getResumeHeadPromotedFromHistory: (key) => host._resumeHeadPromotedFromHistory.get(key),
    forgetResumeEntry: (key) => host._forgetResumeEntry(key),
    saveResumeMap: () => host._saveResumeMap(),
    awaitResumeMapFlush: () => host.awaitResumeMapFlush(),
    buildWorkspaceForSession: (s) => decideEngineCwd({
      agentBaseDir: s.workspaceCwd,
      repoSnapshot: host._getRepoSnapshot?.(s.repoSessionId ?? s.peerId),
      projectBound: Boolean(s.projectId),
    }).cwd,
    cursorWorkspacePathForSession: (s) => host._cursorWorkspacePathForSession(s),
    ccbJsonlExists: (id) => host._ccbJsonlExists(id),
    resumeIdFor: (key, wantProvider, cwd) => host._resumeIdFor(key, wantProvider, cwd),
  }
}

// The logical turn cleanup path runs even if input preparation fails.
export const submitInputCleanup = Object.freeze({ clearRunnerPromptPrivacy, finalizeEfficiencyTurn })

export function beginSubmitInputs(
  host: SessionSubmitHost,
  session: AgentSession,
  query: string,
  memoryAllowed: boolean,
  skipNote: boolean,
  onNoteFailure: (error: unknown) => void,
) {
  const note = skipNote ? null : prepareEfficiencyTurnNote(session, session.currentUserText ?? '').catch(error => {
    onNoteFailure(error)
    return null
  })
  return {
    context: (generation: Pick<SubmitContextPrepDeps, 'buildModeTitle' | 'withBuildModeWorkflow'>) =>
      buildContextPrepDeps(host, generation, note),
    readRecall: (semantic: { file?: string }) => readTurnRecallIndex(session.sessionKey, query, semantic),
    readTail: () => readAssistantTail(host, session, query, memoryAllowed),
    withAssistantTail,
  }
}
