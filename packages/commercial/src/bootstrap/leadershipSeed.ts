import type { LeaderBundle } from "../deploy/leaderBundle.js";

/** Keep the one-shot marketplace refresh under the same drain/ACK contract
 * as other writers, without making startup depend on dozens of transactions.
 * Each fresh lease gets a fresh handle, including rollback to a previous slot. */
export function registerLeadershipSeed(
  bundle: LeaderBundle,
  seed: (signal: AbortSignal) => Promise<void>,
  report: (error: unknown) => void,
) {
  type Run = { controller: AbortController; done?: Promise<void> };
  let current: Run | undefined;
  bundle.add({
    name: "platformPresetSeed",
    domain: "shared",
    start() {
      const run: Run = { controller: new AbortController() };
      current = run;
      return {
        stop() {
          run.controller.abort();
          if (current === run) current = undefined;
          // Do not race the in-flight DB operation against cancellation.
          // The bundle owns the deadline and refuses handoff if not drained.
          return run.done;
        },
      };
    },
  });
  return {
    onLeader() {
      const run = current;
      if (!run || run.done || run.controller.signal.aborted) return;
      run.done = Promise.resolve().then(() => {
        if (!run.controller.signal.aborted) return seed(run.controller.signal);
      }).catch(report);
    },
    cancel() {
      current?.controller.abort();
    },
  };
}
