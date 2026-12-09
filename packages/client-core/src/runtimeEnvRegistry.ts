/**
 * 进程级 `RuntimeEnvAdapter` 注册表：client-core 内部需要读取「前后台 / 在线态 / 构建号」的纯逻辑
 * （如 snapshotSync、first-text-paint 探针）统一从这里取，宿主在组合根 `setRuntimeEnv(...)` 注入。
 * 未注入时使用保守的无宿主默认值（前台、在线、无构建号），保证纯 Node 下可直接执行。
 */
import type { RuntimeEnvAdapter } from "./adapters";

const DEFAULT_RUNTIME_ENV: RuntimeEnvAdapter = {
  clientKind: "web",
  clientVersion: "0.0.0",
  isBackground: () => false,
  isOnline: () => true,
  createWebSocket: () => {
    throw new Error("RuntimeEnvAdapter.createWebSocket is not installed");
  },
  fetch: () => Promise.reject(new Error("RuntimeEnvAdapter.fetch is not installed")),
};

let current: RuntimeEnvAdapter = DEFAULT_RUNTIME_ENV;

export function setRuntimeEnv(env: RuntimeEnvAdapter | null): void {
  current = env ?? DEFAULT_RUNTIME_ENV;
}

export function getRuntimeEnv(): RuntimeEnvAdapter {
  return current;
}
