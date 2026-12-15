/**
 * Container dial kinds. desktop-reverse is P1; docker paths stay direct | node-tunnel.
 */

export type ContainerEndpointKind = "direct" | "node-tunnel" | "desktop-reverse";

export type DesktopEndpointHint = { containerId: number; deviceId?: string };

export const DESKTOP_REQUIRES_REMOTE_POOL_MODEL = "DESKTOP_REQUIRES_REMOTE_POOL_MODEL";
export const DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE =
  "本地桌面执行环境仅支持远程服务池模型，切到云端容器可使用全部模型";

const REMOTE_POOL_SUPPORTED_ENGINES: ReadonlySet<string> = new Set([
  "ccb",
  "codex",
  "antigravity",
]);

/**
 * Execution-environment model admission policy:
 * - Cloud container (`!desktop`): allows all authorized models (local + remote_pool).
 * - Desktop local execution (`desktop === true`): allows ONLY `remote_pool` models
 *   across all remote-pool engines (`ccb`, `codex`, `antigravity`, etc.).
 */
export function desktopAllowsTurnPlacement(
  desktop: boolean | undefined,
  placement: "local" | "remote_pool" | undefined,
): boolean {
  if (!desktop) return true;
  return placement === "remote_pool";
}

/**
 * Backward-compatible helper for desktop execution policy.
 * When `placement` is provided, strictly checks `placement === "remote_pool"`.
 * When `placement` is omitted, permits remote-pool-capable engines (`ccb`/`codex`/`antigravity`)
 * and rejects local-only engines (`grok`, `cursor`, `zcode`, `pi`, etc.).
 */
export function desktopAllowsEngine(
  desktop: boolean | undefined,
  engine: string,
  placement?: "local" | "remote_pool",
): boolean {
  if (!desktop) return true;
  if (placement !== undefined) {
    return placement === "remote_pool";
  }
  return REMOTE_POOL_SUPPORTED_ENGINES.has(engine);
}
