/**
 * Web 宿主 Adapter 组合出口（OCV5-1167）。架构门禁禁止 index.ts 使用 `export *`，故显式具名导出。
 */
export { createWebAuthCredentialAdapter } from "./webAuthCredential";
export { createWebCrossTabSync } from "./webCrossTabSync";
export type { BroadcastChannelLike, StorageLike, WebCrossTabSyncOptions } from "./webCrossTabSync";
export { createWebKeyValueStorage } from "./webKeyValueStorage";
export { createWebRefreshLock } from "./webRefreshLock";
export {
  createWebRuntimeEnv,
  getWebRuntimeEnv,
  isWebBackground,
  readWebClientBuildId,
} from "./webRuntimeEnv";
export { SessionStore, createWebSessionStorage } from "./webSessionStorage";
export type { SessionStoreOptions } from "./webSessionStorage";
