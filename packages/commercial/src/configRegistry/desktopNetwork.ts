/**
 * Desktop process identity for the W-05 owner directory.
 *
 * Production MUST set OC_INSTANCE_ID to a stable slot identity (e.g. master-A)
 * so crash-restart can sweep leftover owner rows. hostname:pid is a local/dev
 * fallback; leftovers then age out via the 90s heartbeat stale window.
 */

import { hostname } from "node:os";

export function readDesktopInstanceId(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OC_INSTANCE_ID?.trim();
  if (explicit) return explicit;
  return `${hostname()}:${process.pid}`;
}

export function readDesktopInstanceAddr(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OC_INSTANCE_ADDR?.trim();
  if (explicit) return explicit;
  const { bind, port } = resolveDesktopTlsEndpoint("master", env);
  return `${bind}:${port}`;
}

/** Env flag off → owner-directory SQL must not run (W-05 / W-R03 docker path). */
export function isDesktopOwnerSqlEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_DESKTOP_VIRTUAL_CONTAINER === "1";
}

/** Bind endpoints historically accept positive finite port values. Public ports
 * below use a stricter integer/range check; keep these two policies distinct. */
export function resolveDesktopTlsEndpoint(
  role: "master" | "egress",
  env: NodeJS.ProcessEnv = process.env,
): { bind: string; port: number } {
  if (role === "egress") {
    const bind = env.OC_DESKTOP_EGRESS_TLS_BIND?.trim()
      || env.OC_DESKTOP_TLS_BIND?.trim()
      || "127.0.0.1";
    const port = Number(env.OC_DESKTOP_EGRESS_TLS_PORT ?? "18446");
    return { bind, port: Number.isFinite(port) && port > 0 ? port : 18446 };
  }
  const bind = env.OC_DESKTOP_TLS_BIND?.trim() || "127.0.0.1";
  const port = Number(env.OC_DESKTOP_TLS_PORT ?? "18445");
  return { bind, port: Number.isFinite(port) && port > 0 ? port : 18445 };
}

/** DNS and IP validation remain mandatory at the desktop boundary. */
export function desktopPublicHostCandidate(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_DESKTOP_PUBLIC_HOST?.trim() ?? "";
}

function parsePort(raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? "");
  if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
  return fallback;
}

/** Bind port (OC_DESKTOP_TLS_PORT, default 18445) unless OC_DESKTOP_PUBLIC_TLS_PORT overrides. */
export function readDesktopPublicTlsPort(env: NodeJS.ProcessEnv = process.env): number {
  return parsePort(env.OC_DESKTOP_PUBLIC_TLS_PORT, parsePort(env.OC_DESKTOP_TLS_PORT, 18445));
}

/** Bind port (OC_DESKTOP_EGRESS_TLS_PORT, default 18446) unless OC_DESKTOP_PUBLIC_EGRESS_PORT overrides. */
export function readDesktopPublicEgressPort(env: NodeJS.ProcessEnv = process.env): number {
  return parsePort(
    env.OC_DESKTOP_PUBLIC_EGRESS_PORT,
    parsePort(env.OC_DESKTOP_EGRESS_TLS_PORT, 18446),
  );
}

export function readDesktopMinAppVersion(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.OC_DESKTOP_MIN_APP_VERSION?.trim() ?? "";
  return v || "0.5.0";
}

export function readDesktopRuntimeManifestPath(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const p = env.OC_DESKTOP_RUNTIME_MANIFEST_PATH?.trim() ?? "";
  return p || null;
}

export function desktopSelfHostUuid(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.COMPUTE_POOL_SELF_HOST_UUID?.trim();
}
