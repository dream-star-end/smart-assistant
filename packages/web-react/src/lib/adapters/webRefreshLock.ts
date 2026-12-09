/**
 * Web `RefreshLockAdapter`：Web Locks（`navigator.locks`）独占锁，不支持时降级为 BroadcastChannel claim。
 * Web 的锁名是全站唯一（cookie 罐按浏览器全局共享），因此 `profileId` 仅作接口对齐，不参与锁名。
 */
import type { RefreshLockAdapter } from "@openclaude/client-core/adapters";
import { withCrossTabRefreshLock } from "../refreshCrossTabLock";

export function createWebRefreshLock(): RefreshLockAdapter {
  return {
    withRefreshLock: <T>(_profileId: string, run: () => Promise<T>) => withCrossTabRefreshLock(run),
  };
}
