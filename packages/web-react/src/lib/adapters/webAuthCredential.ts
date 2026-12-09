/**
 * Web `AuthCredentialAdapter`：refresh token 只存在于 `HttpOnly; SameSite=Strict` cookie（`oc_rt`），
 * JS 永远读不到也不写——Web 安全模型 100% 不退化。Native 宿主用 `token` 模式实现替换。
 */
import type { AuthCredentialAdapter } from "@openclaude/client-core/adapters";

export function createWebAuthCredentialAdapter(): AuthCredentialAdapter {
  return {
    mode: "cookie",
    getRefreshToken: async () => null,
    setRefreshToken: async () => {},
    clearRefreshToken: async () => {},
  };
}
