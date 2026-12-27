import type { AssistantBoardPort } from '../contracts/featurePorts.js'
import type { ProjectBoardPort } from '../contracts/projectBoardPort.js'
import { registerGatewayPort } from '../gatewayTypes.js'
import { getTaskboardDb } from './db/index.js'
import { getRun, updateRun } from './db/runs.js'
import { getSettings } from './db/settings.js'
import { getTicket, updateTicket } from './db/tickets.js'
import { isTaskboardEnabled } from './feature.js'
import { recordActivity, recordAudit } from './httpValidators.js'
import { assertTransition } from './stateMachine.js'

export { projectTaskboardRunSnapshots } from './runSnapshots.js'
export { createTaskboardPreflight } from './stagePreflight.js'

// The feature flag and database handle are both resolved on use, never at
// module load. All acceptance writes remain inside the caller's transaction.
export function installAssistantBoardPort(): void {
  registerGatewayPort<ProjectBoardPort>('projectBoard', projectStorage)
  registerGatewayPort<AssistantBoardPort>('assistantBoard', Object.freeze({
    open: () => isTaskboardEnabled() ? getTaskboardDb() : null,
    getSettings, getTicket, updateTicket, assertTransition, recordActivity, recordAudit,
  }))
}

// Project context is independent of assistant taskboard enablement. Resolve
// each live handle on use; board close/reopen must not leave a stale ledger.
const projectStorage: ProjectBoardPort = Object.freeze({
  async openProjectMemory() {
    const { ProjectMemoryLedger } = await import('@openclaude/storage')
    return new ProjectMemoryLedger(getTaskboardDb())
  },
  recordRunSnapshot(runId, snapshot) {
    const db = getTaskboardDb()
    if (!getRun(db, runId)) return
    const { contextSnapshotId, contextSha256, contextVersion } = snapshot
    updateRun(db, runId, { contextSnapshotId, contextSha256, contextVersion })
  },
} satisfies ProjectBoardPort)
