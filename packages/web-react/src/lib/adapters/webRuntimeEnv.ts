/**
 * Web `RuntimeEnvAdapter`：前后台（`document.visibilityState`）、在线态（`navigator.onLine`）、
 * 构建号（`<meta name="oc-build">`）、WebSocket / fetch 工厂。所有 DOM 读取都在调用时惰性发生，SSR 安全。
 */
import type { HttpRequestInitLike, RuntimeEnvAdapter, WebSocketLike } from "@openclaude/client-core/adapters";
import { setRuntimeEnv } from "@openclaude/client-core/runtimeEnvRegistry";
import { fetchWithExecutionGuard } from "../api/http";

export function readWebClientBuildId(): string | undefined {
  return typeof document !== "undefined"
    ? document.querySelector<HTMLMetaElement>('meta[name="oc-build"]')?.content || undefined
    : undefined;
}

export function isWebBackground(): boolean {
  return typeof document !== "undefined" && document.visibilityState !== "visible";
}

export function createWebRuntimeEnv(opts?: { clientVersion?: string }): RuntimeEnvAdapter {
  return {
    clientKind: "web",
    clientVersion: opts?.clientVersion ?? "web",
    get clientBuildId() {
      return readWebClientBuildId();
    },
    isBackground: isWebBackground,
    isOnline: () => (typeof navigator === "undefined" ? true : navigator.onLine !== false),
    createWebSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as WebSocketLike,
    fetch: (input, init) => fetchWithExecutionGuard(input, (init ?? {}) as RequestInit),
  };
}

let shared: RuntimeEnvAdapter | null = null;

/** Web 组合根使用的进程级单例。 */
export function getWebRuntimeEnv(): RuntimeEnvAdapter {
  shared ??= createWebRuntimeEnv();
  return shared;
}

export type { HttpRequestInitLike };

// 组合根：导入本模块即把 Web RuntimeEnv 装进 client-core（snapshotSync / first-text-paint 等读取）。
setRuntimeEnv(getWebRuntimeEnv());
