import type { PendingDecisionsSnapshot } from '@openclaude/client-core/pendingDecisions/index'
import type { AssistantPendingDecisionItem } from '../../lib/assistantMode'

/** One predicate for the header count and the rows, including urgent approvals. */
function isProjectDecision(item: AssistantPendingDecisionItem): boolean {
  return (
    item.source === 'taskboard' &&
    item.status === 'pending' &&
    item.metadata?.requiresInteractiveAnswer !== true &&
    item.allowedActions.includes('approve')
  )
}

export function projectDecisionState(snapshot: PendingDecisionsSnapshot) {
  return {
    rows: snapshot.items.filter(isProjectDecision),
    unavailable: !!snapshot.lastError || snapshot.warnings.some((w) => w.source === 'taskboard'),
  }
}

/** Only ordinary, non-interactive project approvals can leave chat. */
export function isRoutineProjectDecision(item: AssistantPendingDecisionItem): boolean {
  return (
    isProjectDecision(item) &&
    (item.riskLevel === 'low' || item.riskLevel === 'medium') &&
    item.metadata?.priority !== 'P0' &&
    item.metadata?.priority !== 'P1'
  )
}
