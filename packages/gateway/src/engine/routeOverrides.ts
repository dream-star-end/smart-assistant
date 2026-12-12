/** Per-turn routes are issued by the control plane. This module only
 * applies them to an adapter. No selection, credentials or defaults persist here. */
export interface CodexProviderConfigOverride {
  modelProvider?: string
  baseUrl?: string
  providerName?: string | null
  wireApi?: string | null
  preferredAuthMethod?: string | null
  disableResponseStorage?: boolean | null
  /** v5 official_oauth relay override(方案 A2):true → 追加
   *  `-c model_providers.<id>.requires_openai_auth=true`,让 codex CLI 对自定义
   *  provider 仍走 auth.json 的 ChatGPT token(Authorization 发到容器 loopback
   *  relay,由 master egress 强制代理转发)。仅 override 路径支持 —— env
   *  OC_CODEX_* 六键属 api_relay 遗产(v5 部署已删),不为它新增第七键。 */
  requiresOpenaiAuth?: boolean | null
}

export interface GrokRouteOverride {
  baseUrl: string
  routeToken: string
}

export interface ZcodeRouteOverride {
  baseUrl: string
  routeToken: string
}

export interface AntigravityRouteOverride {
  baseUrl: string
  routeToken: string
  /** openid/userinfo-only Google token for the CLI token file. */
  accessToken: string
  accessTokenExpiresAt: string
  idToken?: string
}

export interface EngineRouteOverrides {
  codexRoute?: CodexProviderConfigOverride | null
  grokRoute?: GrokRouteOverride | null
  zcodeRoute?: ZcodeRouteOverride | null
  antigravityRoute?: AntigravityRouteOverride | null
}

export interface EngineRouteSetters {
  setCodexRoute?(route: CodexProviderConfigOverride | null): void
  setGrokRoute?(route: GrokRouteOverride | null): void
  setZcodeRoute?(route: ZcodeRouteOverride | null): void
  setAntigravityRoute?(route: AntigravityRouteOverride | null): void
}

/** Keep the receiver. Absence clears a prior turn's override, even on reuse. */
export function applyEngineRoutes(runner: EngineRouteSetters, routes?: EngineRouteOverrides): void {
  runner.setCodexRoute?.(routes?.codexRoute ?? null)
  runner.setGrokRoute?.(routes?.grokRoute ?? null)
  runner.setZcodeRoute?.(routes?.zcodeRoute ?? null)
  runner.setAntigravityRoute?.(routes?.antigravityRoute ?? null)
}
