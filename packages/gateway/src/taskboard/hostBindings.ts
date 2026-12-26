import type { AssistantBoardPort } from '../contracts/featurePorts.js'
import { registerGatewayPort } from '../gatewayTypes.js'
import { getTaskboardDb } from './db/index.js'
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
  registerGatewayPort<AssistantBoardPort>('assistantBoard', Object.freeze({
    open: () => isTaskboardEnabled() ? getTaskboardDb() : null,
    getSettings, getTicket, updateTicket, assertTransition, recordActivity, recordAudit,
  }))
}
