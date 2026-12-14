import { useMemo, useSyncExternalStore } from "react";
import { type ClientEnvironment, getClientEnvironment } from "../lib/desktopClientEnv";

const COMPACT_DESKTOP_QUERY = "(min-width: 420px) and (max-width: 767.98px)";

function subscribeCompactDesktop(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mq = window.matchMedia(COMPACT_DESKTOP_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

function getCompactDesktopSnapshot(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(COMPACT_DESKTOP_QUERY).matches
  );
}

export interface UseClientEnvResult extends ClientEnvironment {
  /** 桌面端窄窗伴侣模式（420px <= width < 768px）。 */
  isCompactDesktop: boolean;
}

/**
 * 响应式客户端环境与能力适配 hook。
 * 运行时动态读取 UA，确保测试切换 navigator.userAgent 时即时生效。
 */
export function useClientEnv(userAgent?: string): UseClientEnvResult {
  const effectiveUa =
    typeof userAgent === "string"
      ? userAgent
      : typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
        ? navigator.userAgent
        : "";
  const env = useMemo(() => getClientEnvironment(effectiveUa), [effectiveUa]);
  const matchesCompact = useSyncExternalStore(
    subscribeCompactDesktop,
    getCompactDesktopSnapshot,
    () => false,
  );
  return useMemo(
    () => ({
      ...env,
      isCompactDesktop: env.isDesktopApp && matchesCompact,
    }),
    [env, matchesCompact],
  );
}
