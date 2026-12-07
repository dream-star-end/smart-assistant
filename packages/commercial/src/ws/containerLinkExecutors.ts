/**
 * Stateless executor registration container for physical container links.
 *
 * Extracted from `bridgeExecutorRegistration.ts` so `containerLink.ts` can own
 * a `ContainerLinkExecutors` instance without creating a `containerLink <->
 * bridgeExecutorRegistration` value-import cycle.
 */
import type { ClaimedRecoveryJob } from "../dispatch/turnRecoveryStore.js";
import type { CronOriginExecutor } from "./userChatBridgeTypes.js";

export type RecoveryExecutor = (job: ClaimedRecoveryJob, epoch?: number) => void;
export type BridgeExecutors = {
  recovery: RecoveryExecutor | null;
  origin: CronOriginExecutor | null;
};

export interface ContainerLinkHandleLike {
  readonly active: boolean;
  readonly detached: boolean;
  readonly disposed: boolean;
  readonly hasOpenDispatches: boolean;
  readonly keepAlive: boolean;
}

type Executor = (...args: never[]) => unknown;
const availability = new WeakMap<Executor, () => boolean>();

export function availableExecutors<T extends Executor>(values: Iterable<T> | undefined): T[] {
  return [...(values ?? [])].filter((value) => {
    const check = availability.get(value);
    if (check) return check();
    const live = (value as { isAvailable?: () => boolean }).isAvailable;
    return live ? live() : true;
  });
}

/** One registration per physical link; callbacks retain existing admission and billing code. */
export class ContainerLinkExecutors {
  private readonly candidates = new Map<ContainerLinkHandleLike, BridgeExecutors>();
  private unmount: (() => void) | null = null;
  private isEligible(kind: "recovery" | "origin", value: BridgeExecutors): boolean {
    if (kind === "recovery") return value.recovery !== null;
    return value.origin !== null && (value.origin.isAvailable?.() ?? true);
  }
  private currentFor(kind: "recovery" | "origin"): BridgeExecutors | undefined {
    for (const [handle, value] of this.candidates) {
      if (handle.active && !handle.detached && !handle.disposed && this.isEligible(kind, value)) {
        return value;
      }
    }
    for (const [handle, value] of this.candidates) {
      if (
        handle.active &&
        !handle.disposed &&
        (handle.hasOpenDispatches || handle.keepAlive) &&
        this.isEligible(kind, value)
      ) {
        return value;
      }
    }
    return undefined;
  }
  readonly recovery: RecoveryExecutor = (job, epoch) => {
    const executor = this.currentFor("recovery")?.recovery;
    if (!executor) throw new Error("container link has no execution context");
    executor(job, epoch);
  };
  readonly origin: CronOriginExecutor = (payload) => {
    return this.currentFor("origin")?.origin?.(payload) ?? { kind: "not_claimed" };
  };
  constructor() {
    availability.set(this.recovery, () => this.currentFor("recovery")?.recovery != null);
    availability.set(this.origin, () => this.currentFor("origin")?.origin != null);
    Object.defineProperties(this.origin, {
      agentContainerId: {
        enumerable: true,
        get: () => this.currentFor("origin")?.origin?.agentContainerId,
      },
      runtimeKind: {
        enumerable: true,
        get: () => this.currentFor("origin")?.origin?.runtimeKind,
      },
    });
  }
  register(
    handle: ContainerLinkHandleLike,
    callbacks: BridgeExecutors,
    mount: (value: BridgeExecutors) => () => void,
  ): () => void {
    this.candidates.set(handle, callbacks);
    this.unmount ??= mount({
      recovery: callbacks.recovery && this.recovery,
      origin: callbacks.origin && this.origin,
    });
    return () => this.candidates.delete(handle);
  }
  release(handle: ContainerLinkHandleLike): void {
    this.candidates.delete(handle);
  }
  close(): void {
    this.candidates.clear();
    this.unmount?.();
    this.unmount = null;
  }
}
