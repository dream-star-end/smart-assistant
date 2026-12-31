import type { Server } from "node:http";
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
  /** Both late TLS startup and the current TLS listener can own a finalizer. */
  async function wait(tlsClosing: Promise<void>, tlsStarting: Promise<void>): Promise<void> {
    await Promise.allSettled([tlsClosing, tlsStarting]);
    while (active.size) await Promise.allSettled(active);
  }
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
    wait,
    /** A timeout is never evidence that the upstream or its accounting is done. */
    async retire(server: Server, opts: {
      warnAfterMs: number;
      tlsClosing: Promise<void>;
      tlsStarting: Promise<void>;
      onHttpDrained: () => void;
      onOverdue: (elapsedMs: number) => void;
      finish: () => Promise<void>;
    }): Promise<void> {
      // close() retires the listener and already-idle connections. Responses
      // still streaming at that point must not inherit the normal 120s idle
      // tail. This timeout starts *after* a response finishes; it is not a
      // socket inactivity timeout and never cuts a silent active stream.
      server.keepAliveTimeout = Math.min(server.keepAliveTimeout || 1_000, 1_000);
      const started = Date.now();
      const warnMs = Number.isFinite(opts.warnAfterMs) && opts.warnAfterMs <= 2_147_483_647
        ? Math.max(opts.warnAfterMs, 1_000) : 30 * 60_000;
      // Keep a referenced timer: promises alone cannot keep a Node process alive.
      const alarm = setInterval(() => opts.onOverdue(Date.now() - started), warnMs);
      try {
        await new Promise<void>(resolve => server.close(() => resolve()));
        opts.onHttpDrained();
        await wait(opts.tlsClosing, opts.tlsStarting);
        await opts.finish();
      } finally {
        clearInterval(alarm);
      }
    },
  };
}
