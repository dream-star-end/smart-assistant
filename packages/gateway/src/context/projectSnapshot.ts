/**
 * A live session and a launch selected from a frozen prompt write the same
 * record. The caller supplies its storage implementation; this layer owns the
 * projection, not the choice of session store or runner.
 */
import type { ProjectRunSlotHash } from '@openclaude/storage'
import { projectBoard } from '../contracts/projectBoardPort.js'
import type { PersistRunContextInput, PersistRunContextResult } from '../runContextPersist.js'

type SnapshotStorage = Pick<typeof import('@openclaude/storage'),
  | 'isProjectContextEnabled'
  | 'classifySlot'
  | 'emptyProjectRunSnapshot'
  | 'realpathOrNull'
  | 'writeProjectRunContextFile'
  | 'safeRunIdSegment'
  | 'pruneProjectRunSnapshots'
>

function attachBoardSnapshot(
  runId: string, contextSnapshotId: string, contextSha256: string, contextVersion: number,
): void {
  try {
    projectBoard().recordRunSnapshot(runId, { contextSnapshotId, contextSha256, contextVersion })
  } catch {
    // A standalone launch may have no board host. A failed link must not
    // invalidate the completed snapshot or suppress the normal pruning.
    return
  }
}

export async function writeRunSnapshot(
  storage: SnapshotStorage,
  input: PersistRunContextInput,
): Promise<PersistRunContextResult> {
  try {
    const desc = input.descriptor
    if (!desc) return { wrote: false }
    if (!storage.isProjectContextEnabled()) return { wrote: false }
    if (!desc.persistSnapshot || !desc.boardProjectId) return { wrote: false }

    const slots: ProjectRunSlotHash[] = input.applied.map((s) => {
      const { volatile, redacted } = storage.classifySlot(s.name)
      return { name: s.name, bytes: s.bytes, sha256: s.sha256, volatile, redacted }
    })
    const frozen = input.frozen
    const cwd = input.cwd ?? desc.workspaceCwd
    const snapshot = storage.emptyProjectRunSnapshot({
      runId: desc.runId,
      boardProjectId: desc.boardProjectId,
      contextVersion: frozen?.contextVersion ?? 0,
      createdAt: Date.now(),
      agentId: desc.agentId,
      channel: desc.channel,
      sessionKey: desc.sessionKey,
      ticket: desc.ticket,
      workspace: {
        spec: desc.workspaceSpec,
        cwd,
        cwdRealpath: storage.realpathOrNull(cwd),
        cwdSource: input.cwdSource ?? desc.cwdSource,
        sessionRepoOverlay: input.sessionRepoOverlay ?? desc.cwdSource === 'session_repo',
        repo: input.repo,
      },
      hashes: {
        promptContentSha256: input.promptContentSha256,
        slots,
        projectMdSha256: frozen?.projectMdSha256 ?? undefined,
        projectSkillsSha256: frozen?.skillManifestSha256 ?? undefined,
        officialMemoryManifestSha256: frozen?.officialMemoryManifestSha256 ?? null,
      },
      promotion: {
        officialCount: 0,
        officialManifestSha256: frozen?.officialMemoryManifestSha256 ?? null,
      },
    })
    const written = await storage.writeProjectRunContextFile(snapshot)
    const snapshotId = storage.safeRunIdSegment(desc.runId)
    attachBoardSnapshot(desc.runId, snapshotId, written.sha256, frozen?.contextVersion ?? 0)
    void storage.pruneProjectRunSnapshots(desc.boardProjectId).catch(() => {})
    return {
      wrote: true,
      sha256: written.sha256,
      snapshotId,
      contextVersion: frozen?.contextVersion,
    }
  } catch (err) {
    return { wrote: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export type LaunchRunTarget = Pick<PersistRunContextInput, 'descriptor' | 'cwd' | 'cwdSource' | 'sessionRepoOverlay'>

export type SelectedProjectPrompt = {
  applied: PersistRunContextInput['applied']
  contentSha256: string
  frozenProjectContext?: PersistRunContextInput['frozen']
}

/** Persist the actual selected slot set, not a fresh projection reconstructed
 * from the project's current state. The descriptor may be adopted between turns. */
export function writeSelectedProjectRun(
  storage: SnapshotStorage,
  target: LaunchRunTarget,
  prompt: SelectedProjectPrompt,
) {
  return writeRunSnapshot(storage, {
    descriptor: target.descriptor,
    applied: prompt.applied,
    promptContentSha256: prompt.contentSha256,
    frozen: prompt.frozenProjectContext,
    cwd: target.cwd,
    cwdSource: target.cwdSource,
    sessionRepoOverlay: target.sessionRepoOverlay,
  })
}
