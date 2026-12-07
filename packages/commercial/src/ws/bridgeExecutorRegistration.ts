import type { WebSocket } from "ws";
import { getContainerLinkHandle } from "./containerLink.js";
import {
  type BridgeExecutors,
  ContainerLinkExecutors,
  type RecoveryExecutor,
  availableExecutors,
} from "./containerLinkExecutors.js";
import type { CronOriginExecutor } from "./userChatBridgeTypes.js";

export {
  availableExecutors,
  ContainerLinkExecutors,
  type BridgeExecutors,
  type RecoveryExecutor,
};

type ExecutorMaps = {
  recovery: Map<string, Set<RecoveryExecutor>>;
  origin: Map<string, Set<CronOriginExecutor>>;
};

export function registerBridgeExecutors(
  uid: bigint,
  socket: WebSocket,
  callbacks: BridgeExecutors,
  maps: ExecutorMaps,
): () => void {
  const mount = (value: BridgeExecutors): (() => void) => {
    const key = String(uid);
    const add = <T>(map: Map<string, Set<T>>, executor: T | null): (() => void) => {
      if (!executor) return () => {};
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      set.add(executor);
      return () => {
        set.delete(executor);
        if (!set.size) map.delete(key);
      };
    };
    const removeRecovery = add(maps.recovery, value.recovery);
    const removeOrigin = add(maps.origin, value.origin);
    return () => {
      removeRecovery();
      removeOrigin();
    };
  };
  const handle = getContainerLinkHandle(socket);
  return handle ? handle.link.executors.register(handle, callbacks, mount) : mount(callbacks);
}
