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

export { isPersistBacklogProbeEnabled } from "../configRegistry/turnRouting.js";

/** Test-only helper to reset the process-wide probe registry. */
export function _clearDispatchPersistBacklogProbesForTest(): void {
  activeProbes.clear();
}
