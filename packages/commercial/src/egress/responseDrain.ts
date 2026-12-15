import type { ListenPlan } from "./listenPlan.js";

/** Active only on verified selfhost socket-activated slots. The business
 * handler can still be working after the HTTP response/socket has closed. */
export function selfhostResponseDrain(
  identity: { status: string; flavor?: string | null },
  plan: Pick<ListenPlan, "slot" | "mode">,
) {
  if (identity.status !== "ok" || identity.flavor !== "selfhost" ||
      plan.mode !== "sd_activation" || !plan.slot) return undefined;

  const active = new Set<Promise<unknown>>();
  return {
    pendingHandlers: () => active.size,
    track<T>(value: T): Promise<Awaited<T>> {
      const work = Promise.resolve(value);
      active.add(work);
      const release = () => { active.delete(work); };
      // Observe settlement, but return the original promise for normal error handling.
      void work.then(release, release);
      return work;
    },
    /** Invoke after the shared HTTP listener closes. Include startup in case a
     * TLS listener bound just before abort and its teardown belongs to startup. */
    async wait(tlsClosing: Promise<void>, tlsStarting: Promise<void>): Promise<void> {
      await Promise.allSettled([tlsClosing, tlsStarting]);
      await Promise.allSettled(active);
    },
  };
}
