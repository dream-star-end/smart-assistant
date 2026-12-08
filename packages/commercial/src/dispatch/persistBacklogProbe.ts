/**
 * OCV5-1146 (P0-2a): Zero-`ws/`-dependency read-only watermark probe interface
 * bridging `userChatBridge`'s in-memory outbound persist queue backlog into
 * `turnDispatchReconciler` without introducing a `dispatch/` -> `ws/` import cycle.
 */

export type DispatchPersistBacklogProbe = (dispatchId: string) => boolean;

const activeProbes = new Set<DispatchPersistBacklogProbe>();

/**
 * Registers an in-process persist backlog probe (typically owned by a live
 * `userChatBridge` instance) and returns an unregister callback for shutdown.
 */
export function registerDispatchPersistBacklogProbe(
  probe: DispatchPersistBacklogProbe,
): () => void {
  activeProbes.add(probe);
  return () => {
    activeProbes.delete(probe);
  };
}

/**
 * Queries all registered in-process persist backlog probes for `dispatchId`.
 * Best-effort: probe errors are isolated so a misbehaving probe cannot break
 * reconciliation.
 */
export function hasRegisteredDispatchPersistBacklog(dispatchId: string): boolean {
  if (!dispatchId) return false;
  for (const probe of activeProbes) {
    try {
      if (probe(dispatchId)) return true;
    } catch {
      /* best-effort watermark check */
    }
  }
  return false;
}

/**
 * Env rollback switch: set `OC_V5_PERSIST_BACKLOG_PROBE=0` to revert
 * `turnDispatchReconciler` to the legacy `persistBacklogUndetermined: false` behavior.
 */
export function isPersistBacklogProbeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_V5_PERSIST_BACKLOG_PROBE !== "0";
}

/** Test-only helper to reset the process-wide probe registry. */
export function _clearDispatchPersistBacklogProbesForTest(): void {
  activeProbes.clear();
}
