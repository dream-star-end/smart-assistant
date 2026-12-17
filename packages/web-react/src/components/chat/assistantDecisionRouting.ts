import type { AssistantPendingDecisionItem } from '../../lib/assistantMode'

/** Both surfaces must agree: only ordinary, non-interactive project approvals can leave chat. */
export function isRoutineProjectDecision(item: AssistantPendingDecisionItem): boolean {
  return (
    item.source === 'taskboard' &&
    item.status === 'pending' &&
    (item.riskLevel === 'low' || item.riskLevel === 'medium') &&
    item.metadata?.priority !== 'P0' &&
    item.metadata?.priority !== 'P1' &&
    item.metadata?.requiresInteractiveAnswer !== true &&
    item.allowedActions.includes('approve')
  )
}
