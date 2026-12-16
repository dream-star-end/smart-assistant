/**
 * Zero-DOM PendingDecisions controller entrypoint (`@openclaude/client-core/pendingDecisions/index`).
 * Note: architecture gate forbids `export *` in `index.ts`; all exports are explicit.
 */
export {
  DEFAULT_PENDING_DECISIONS_POLL_MS,
  DEFAULT_PENDING_DECISIONS_THROTTLE_MS,
  DEFAULT_PENDING_DECISIONS_WS_POLL_MS,
  PENDING_DECISION_SOURCES,
  PENDING_DECISION_SOURCE_LABELS,
  computePendingDecisionCounts,
  createEmptyPendingDecisionsSnapshot,
  createPendingDecisionsController,
  isInteractiveOnlyPendingDecision,
  sanitizePendingDecisionItems,
} from "./controller";
export type {
  PendingDecisionResolveOptions,
  PendingDecisionResolveOutcome,
  PendingDecisionResolvedEvent,
  PendingDecisionResolvingEntry,
  PendingDecisionsController,
  PendingDecisionsControllerDeps,
  PendingDecisionsErrorInfo,
  PendingDecisionsListPayload,
  PendingDecisionsRefreshOptions,
  PendingDecisionsRefreshResult,
  PendingDecisionsSnapshot,
  PendingDecisionsTransportError,
} from "./controller";
