/**
 * 18445 HTTPS + WSS listener (device mTLS). Flag off → do not bind.
 */

import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { assertOriginCertCoversHost, ensureDesktopOriginCert } from "../desktop/deviceCa.js";
import { readDesktopPublicHost } from "../desktop/publicHost.js";
import { extractDesktopTlsContext, stripUntrustedDeviceHeaders } from "../desktop/tlsContext.js";
import { getDesktopFlagSnapshot } from "../desktop/flags.js";
import {
  verifyDesktopIdentity,
  makeDesktopIdentityStrategy,
  type DesktopIdentityRepo,
} from "../auth/desktopIdentity.js";
import { createPgDesktopIdentityRepo } from "./desktopEnroll.js";
import { liveKeyringFp } from "./desktopBootstrap.js";
import { DESKTOP_REGISTER_PATH, handleDesktopRegisterUpgrade } from "../ws/desktopRegister.js";
import {
  DESKTOP_ROUTE_CONTRACT_VERSION,
  DESKTOP_ROUTE_VERSION_HEADER,
  classifyDesktopPath,
  desktopMasterInternalAction,
  desktopRemoteRelayAction,
  desktopRuntimeManifestAction,
  desktopTokenAction,
  parseDesktopRemoteRelayPath,
  pathnameOf,
  sendDesktopEngineDisabled,
  sendDesktopNotFound,
  type DesktopRemoteRelayPostPath,
} from "./desktopInternalDispatch.js";
import { getDesktopTunnelRegistry, sweepDesktopOwnersBeforeListen } from "../ws/desktopTunnelRegistry.js";
import { HttpError, sendJson } from "./util.js";
import { type Logger, rootLogger } from "../logging/logger.js";
import type { V3SupervisorDeps } from "../agent-sandbox/v3supervisor.js";

export interface DesktopTlsHandlers {
  messages: (req: IncomingMessage, res: ServerResponse, ctx: { hostUuid: string; boundIp: string }) => Promise<void> | void;
  serverAuthored: (req: IncomingMessage, res: ServerResponse, ctx: { hostUuid: string; boundIp: string }) => Promise<void> | void;
  turnTape: (req: IncomingMessage, res: ServerResponse, ctx: { hostUuid: string; boundIp: string }) => Promise<void> | void;
  turnLease: (req: IncomingMessage, res: ServerResponse, ctx: { hostUuid: string; boundIp: string }) => Promise<void> | void;
  catalog: (req: IncomingMessage, res: ServerResponse, ctx: { hostUuid: string; boundIp: string }) => Promise<void> | void;
  /** Master-only: device mTLS token mint. Egress omits → 404. */
  tokenMint?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  /** Master-only: device mTLS token refresh. Egress omits → 404. */
  tokenRefresh?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  /** Master-only: runtime manifest (device mTLS). Egress omits → 404. */
  runtimeManifest?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  /** Master-only: remote-relay lane binding + public keyring (device mTLS + oc-v3). Egress omits → 404. */
  remoteRelayBinding?: (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: { operationId: string; uid: number; containerDbId: string },
  ) => Promise<void> | void;
  /** Master-only: remote-relay lane RPC/SSE proxy (device mTLS + oc-v3). Egress omits → 404. */
  remoteRelayRpc?: (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: {
      operationId: string;
      subPath: DesktopRemoteRelayPostPath;
      uid: number;
      containerDbId: string;
    },
  ) => Promise<void> | void;
  /** Master-only: marketplace sync / identityCompat projection (device mTLS + oc-v3). Egress omits → 404. */
  marketplaceSync?: (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: { hostUuid: string; boundIp: string },
  ) => Promise<void> | void;
  /** Master-only: platform prompt slots & privacy policy (device mTLS + oc-v3). Egress omits → 404. */
  platformPromptSlots?: (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: { hostUuid: string; boundIp: string },
  ) => Promise<void> | void;
  /** Master-only: remote-pool delegate / swarm lane ensure & release (device mTLS + oc-v3). Egress omits → 404. */
  delegateRemoteLane?: (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: { hostUuid: string; boundIp: string },
    path: string,
  ) => Promise<void> | void;
}

export type DesktopTlsRole = "master" | "egress";

const DEFAULT_BUSY_RETRY_MS = 250;
const DEFAULT_BUSY_MAX_RETRY_MS = 5_000;
const DEFAULT_BUSY_WARN_INTERVAL_MS = 5 * 60_000;
const DEFAULT_BUSY_WARN_BACKOFF_CEILING_MS = 60 * 60_000;

export interface DesktopTlsListenerOpts {
  bind?: string;
  port?: number;
  role?: DesktopTlsRole;
  /** WSS register belongs on master (same process as DesktopTunnelRegistry). Egress must 404. */
  allowRegister?: boolean;
  /** Selfhost split egress only. Old Master/register teardown is unchanged. */
  drainActive?: boolean;
  handlers: DesktopTlsHandlers;
  identityRepo?: DesktopIdentityRepo;
  v3Deps?: V3SupervisorDeps | null;
  /** Retry listen on EADDRINUSE so dual-slot/egress cutovers take over 18445/18446 once the prior slot drains. */
  retryOnBusy?: boolean;
  retryMs?: number;
  maxRetryMs?: number;
  warnIntervalMs?: number;
  maxWarnIntervalMs?: number;
  logger?: Logger;
  /** Finite positive deadline in ms; omit, 0, or Infinity to keep retrying until bound or aborted. */
  maxWaitMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

export interface DesktopTlsListener {
  server: HttpsServer;
  address: { host: string; port: number };
  close(): Promise<void>;
}

export function desktopTlsBindPort(role: DesktopTlsRole = "master"): { bind: string; port: number } {
  if (role === "egress") {
    const bind = process.env.OC_DESKTOP_EGRESS_TLS_BIND?.trim()
      || process.env.OC_DESKTOP_TLS_BIND?.trim()
      || "127.0.0.1";
    const port = Number(process.env.OC_DESKTOP_EGRESS_TLS_PORT ?? "18446");
    return { bind, port: Number.isFinite(port) && port > 0 ? port : 18446 };
  }
  const bind = process.env.OC_DESKTOP_TLS_BIND?.trim() || "127.0.0.1";
  const port = Number(process.env.OC_DESKTOP_TLS_PORT ?? "18445");
  return { bind, port: Number.isFinite(port) && port > 0 ? port : 18445 };
}

/** Master owns WSS register (registry lives in-process). Egress HTTPS must not attach a second registry. */
export function desktopUpgradeAction(role: DesktopTlsRole, pathname: string): "register" | "not_found" {
  if (pathname !== DESKTOP_REGISTER_PATH) return "not_found";
  return role === "egress" ? "not_found" : "register";
}

export async function startDesktopTlsListener(opts: DesktopTlsListenerOpts): Promise<DesktopTlsListener | null> {
  if (opts.signal?.aborted) return null;
  const flags = await getDesktopFlagSnapshot();
  if (!flags.assembled || opts.signal?.aborted) return null;
  const origin = await ensureDesktopOriginCert();
  await assertOriginCertCoversHost(origin.certPem, readDesktopPublicHost());
  if (opts.signal?.aborted) return null;
  const role: DesktopTlsRole = opts.role ?? "master";
  const allowRegister = opts.allowRegister ?? role !== "egress";
  const explicit = opts.bind !== undefined && opts.port !== undefined;
  const { bind, port } = explicit ? { bind: opts.bind!, port: opts.port! } : desktopTlsBindPort(role);
  const repo = opts.identityRepo ?? createPgDesktopIdentityRepo();

  const pending = role === "egress" && !allowRegister && opts.drainActive
    ? new Set<Promise<void>>() : undefined;
  let draining = false;

  const server = createHttpsServer(
    {
      key: origin.keyPem,
      cert: origin.certPem,
      ca: origin.caCertPem,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
    },
    (req, res) => {
      if (draining) {
        // Existing keep-alive, not a request admitted before the slot retired.
        res.writeHead(503, { Connection: "close" });
        res.end();
        return;
      }
      const closed = pending && new Promise<void>(resolve => res.once("close", resolve));
      const work = handleHttps(req, res, opts, repo).catch((err) => {
        rootLogger.warn("desktop_tls_handler_threw", { err: (err as Error)?.message });
        if (!res.headersSent) {
          try {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: { code: "INTERNAL", message: "desktop tls error" } }));
          } catch { /* */ }
        }
      });
      if (pending && closed) {
        // The response can outlive the handler, or finish first while the
        // handler is still recording its outcome. Retain neither payload.
        const done = Promise.allSettled([work, closed]).then(() => { pending.delete(done); });
        pending.add(done);
      }
    },
  );

  // Track raw TCP sockets (including pre-TLS sockets that closeAllConnections may miss)
  // so slot stop/cutover releases 18445/18446 promptly instead of stalling past stop timeout.
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("clientError", (_err, socket) => {
    try {
      socket.destroy();
    } catch { /* best-effort socket cleanup */ }
  });

  const closeServer = async (): Promise<void> => {
    draining = !!pending;
    // Release the listening port synchronously; the successor must be able to
    // bind even when the old connection is still sending its first response.
    const stopped = server.listening
      ? new Promise<void>(resolve => server.close(() => resolve()))
      : undefined;
    if (pending?.size) {
      const count = pending.size;
      await Promise.all(pending);
      rootLogger.info("desktop_tls_egress_drained", { count });
    }
    // Do not wait for a pre-TLS socket or idle keep-alive to send a request.
    if (stopped) {
      try { server.closeAllConnections?.(); } catch { /* best effort */ }
    }
    for (const socket of sockets) {
      try { socket.destroy(); } catch { /* best effort */ }
    }
    sockets.clear();
    await stopped;
  };

  await sweepDesktopOwnersBeforeListen();
  if (opts.signal?.aborted) return null;

  server.on("upgrade", (req, socket, head) => {
    const path = pathnameOf(req);
    const action = allowRegister ? desktopUpgradeAction("master", path) : desktopUpgradeAction("egress", path);
    if (action !== "register") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    handleDesktopRegisterUpgrade(req, socket, head, {
      identityRepo: repo,
      v3Deps: opts.v3Deps ?? null,
      expectedKeyringFp: () => liveKeyringFp(),
    });
  });

  // Keep a persistent 'error' listener attached before listen() so neither runtime
  // socket errors nor a late EADDRINUSE after abort can crash master/egress.
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (server.listening) {
      rootLogger.warn("desktop_tls_server_error", {
        role,
        bind,
        port,
        err: err?.message ?? String(err),
      });
    }
  });

  const log = opts.logger ?? rootLogger;
  const retryEnabled = opts.retryOnBusy === true && port > 0;
  const now = opts.now ?? Date.now;
  const initialRetryMs = Math.max(1, opts.retryMs ?? DEFAULT_BUSY_RETRY_MS);
  const maxRetryMs = Math.max(initialRetryMs, opts.maxRetryMs ?? DEFAULT_BUSY_MAX_RETRY_MS);
  const initialWarnIntervalMs = Math.max(0, opts.warnIntervalMs ?? DEFAULT_BUSY_WARN_INTERVAL_MS);
  const warnCeilingMs = Math.max(
    initialWarnIntervalMs,
    opts.maxWarnIntervalMs ?? DEFAULT_BUSY_WARN_BACKOFF_CEILING_MS,
  );
  const hasFiniteMaxWait =
    opts.maxWaitMs !== undefined && Number.isFinite(opts.maxWaitMs) && opts.maxWaitMs > 0;
  const startedAt = now();
  const deadline = hasFiniteMaxWait ? startedAt + opts.maxWaitMs! : Number.POSITIVE_INFINITY;
  let attempts = 0;
  let nextRetryMs = initialRetryMs;
  let nextWarnIntervalMs = initialWarnIntervalMs;
  let lastWarnAt: number | null = null;

  const listenResult = await new Promise<"listening" | "aborted">((resolve, reject) => {
    let settled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let activeCleanup: (() => void) | null = null;

    const finish = (outcome: { ok: true; value: "listening" | "aborted" } | { ok: false; err: unknown }) => {
      if (settled) return;
      settled = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      activeCleanup?.();
      activeCleanup = null;
      opts.signal?.removeEventListener("abort", onAbort);
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.err);
    };

    const onAbort = () => {
      finish({ ok: true, value: "aborted" });
    };

    if (opts.signal?.aborted) {
      finish({ ok: true, value: "aborted" });
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const attempt = () => {
      retryTimer = null;
      if (settled || opts.signal?.aborted) {
        finish({ ok: true, value: "aborted" });
        return;
      }
      let attemptDone = false;
      const cleanup = () => {
        if (attemptDone) return;
        attemptDone = true;
        server.off("listening", onListening);
        server.off("error", onError);
        if (activeCleanup === cleanup) activeCleanup = null;
      };
      const onError = (err: NodeJS.ErrnoException) => {
        cleanup();
        if (settled || opts.signal?.aborted) {
          finish({ ok: true, value: "aborted" });
          return;
        }
        const t = now();
        const remaining = deadline - t;
        // During dual-slot / egress cutover, the prior slot holds 18445/18446 until warm-stop or drain exits.
        if (retryEnabled && err?.code === "EADDRINUSE" && remaining > 0) {
          attempts += 1;
          const delay = Number.isFinite(remaining)
            ? Math.min(nextRetryMs, Math.max(1, remaining))
            : nextRetryMs;
          nextRetryMs = Math.min(nextRetryMs * 2, maxRetryMs);
          const elapsedMs = Math.max(0, t - startedAt);
          const retryMeta = {
            role,
            bind,
            port,
            retryMs: delay,
            attempts,
            elapsedMs,
          };
          if (lastWarnAt === null) {
            lastWarnAt = t;
            log.warn("desktop_tls_port_busy_retry", retryMeta);
          } else if (t - lastWarnAt >= nextWarnIntervalMs) {
            lastWarnAt = t;
            nextWarnIntervalMs = Math.min(nextWarnIntervalMs * 2, warnCeilingMs);
            log.warn("desktop_tls_port_busy_retry", retryMeta);
          } else {
            log.debug("desktop_tls_port_busy_retry", retryMeta);
          }
          retryTimer = setTimeout(attempt, delay);
          retryTimer.unref?.();
          return;
        }
        finish({ ok: false, err });
      };
      const onListening = () => {
        cleanup();
        if (settled || opts.signal?.aborted) {
          finish({ ok: true, value: "aborted" });
          return;
        }
        finish({ ok: true, value: "listening" });
      };
      activeCleanup = cleanup;
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, bind);
    };

    attempt();
  });

  if (listenResult === "aborted") {
    if (!server.listening) {
      server.once("listening", () => {
        void closeServer();
      });
    }
    await closeServer();
    return null;
  }

  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  rootLogger.info("desktop_tls_listening", {
    bind,
    port: boundPort,
    role,
    allowRegister,
    ...(attempts > 0 ? { attempts, elapsedMs: Math.max(0, now() - startedAt) } : {}),
  });
  let closePromise: Promise<void> | null = null;
  return {
    server,
    address: { host: bind, port: boundPort },
    close: () => {
      if (!closePromise) closePromise = closeServer();
      return closePromise;
    },
  };
}

async function handleHttps(
  req: IncomingMessage,
  res: ServerResponse,
  opts: DesktopTlsListenerOpts,
  repo: DesktopIdentityRepo,
): Promise<void> {
  stripUntrustedDeviceHeaders(req);
  const flags = await getDesktopFlagSnapshot();
  if (!flags.assembled) {
    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "not found" } });
    return;
  }
  if (flags.killSwitch) {
    getDesktopTunnelRegistry().dropAll("killswitch");
    sendJson(res, 503, { error: { code: "DESKTOP_KILLSWITCH", message: "desktop runtime temporarily unavailable" } });
    return;
  }
  const method = req.method ?? "GET";
  const path = pathnameOf(req);
  const kind = classifyDesktopPath(method, path);
  if (kind === "engine_disabled") {
    sendDesktopEngineDisabled(res);
    return;
  }
  if (kind === "not_found") {
    sendDesktopNotFound(res);
    return;
  }
  const role: DesktopTlsRole = opts.role ?? "master";
  // Legacy proxies did not send a version. A declared incompatible major
  // must fail before invoking a handler, never reroute or retry the turn.
  const version = req.headers[DESKTOP_ROUTE_VERSION_HEADER];
  delete req.headers[DESKTOP_ROUTE_VERSION_HEADER];
  if (role === "master" && version !== undefined && version !== String(DESKTOP_ROUTE_CONTRACT_VERSION)) {
    sendJson(res, 409, { error: { code: "DESKTOP_ROUTE_VERSION_MISMATCH", message: "incompatible desktop route contract" } });
    return;
  }
  if (kind === "tokenMint" || kind === "tokenRefresh") {
    if (desktopTokenAction(role, kind) !== "handle") {
      sendDesktopNotFound(res);
      return;
    }
    const tokenHandler = kind === "tokenMint" ? opts.handlers.tokenMint : opts.handlers.tokenRefresh;
    if (!tokenHandler) {
      sendDesktopNotFound(res);
      return;
    }
    // Token handlers pin the listener-verified peer cert themselves (device
    // credential + fp). They must not go through oc-v3 verifyDesktopIdentity.
    try {
      await tokenHandler(req, res);
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { error: { code: err.code, message: err.message } });
        return;
      }
      throw err;
    }
    return;
  }
  if (kind === "runtimeManifest") {
    if (desktopRuntimeManifestAction(role, kind) !== "handle") {
      sendDesktopNotFound(res);
      return;
    }
    const manifestHandler = opts.handlers.runtimeManifest;
    if (!manifestHandler) {
      sendDesktopNotFound(res);
      return;
    }
    const tlsManifest = extractDesktopTlsContext(req);
    if (!tlsManifest) {
      sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "container identity verification failed" } });
      return;
    }
    try {
      await manifestHandler(req, res);
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { error: { code: err.code, message: err.message } });
        return;
      }
      throw err;
    }
    return;
  }
  if (kind === "remoteRelayBinding" || kind === "remoteRelayRpc") {
    if (desktopRemoteRelayAction(role, kind) !== "handle") {
      sendDesktopNotFound(res);
      return;
    }
    const parsedRoute = parseDesktopRemoteRelayPath(method, path);
    if (!parsedRoute || parsedRoute.kind !== kind) {
      sendDesktopNotFound(res);
      return;
    }
    if (
      (parsedRoute.kind === "remoteRelayBinding" && !opts.handlers.remoteRelayBinding) ||
      (parsedRoute.kind === "remoteRelayRpc" && !opts.handlers.remoteRelayRpc)
    ) {
      sendDesktopNotFound(res);
      return;
    }
    const tlsRelay = extractDesktopTlsContext(req);
    if (!tlsRelay) {
      sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "container identity verification failed" } });
      return;
    }
    let ident;
    try {
      ident = await verifyDesktopIdentity(repo, tlsRelay, req.headers.authorization);
    } catch {
      sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "container identity verification failed" } });
      return;
    }
    try {
      if (parsedRoute.kind === "remoteRelayBinding") {
        await opts.handlers.remoteRelayBinding!(req, res, {
          operationId: parsedRoute.operationId,
          uid: ident.userId,
          containerDbId: String(ident.containerId),
        });
      } else {
        await opts.handlers.remoteRelayRpc!(req, res, {
          operationId: parsedRoute.operationId,
          subPath: parsedRoute.subPath,
          uid: ident.userId,
          containerDbId: String(ident.containerId),
        });
      }
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) sendJson(res, err.status, { error: { code: err.code, message: err.message } });
        return;
      }
      throw err;
    }
    return;
  }
  if (
    kind === "marketplaceSync" ||
    kind === "platformPromptSlots" ||
    kind === "delegateRemoteLaneEnsure" ||
    kind === "delegateRemoteLaneRelease"
  ) {
    if (desktopMasterInternalAction(role, kind) !== "handle") {
      sendDesktopNotFound(res);
      return;
    }
    const isDelegateLane =
      kind === "delegateRemoteLaneEnsure" || kind === "delegateRemoteLaneRelease";
    const handler =
      kind === "marketplaceSync"
        ? opts.handlers.marketplaceSync
        : kind === "platformPromptSlots"
          ? opts.handlers.platformPromptSlots
          : undefined;
    const delegateLaneHandler = isDelegateLane ? opts.handlers.delegateRemoteLane : undefined;
    if (!handler && !delegateLaneHandler) {
      sendDesktopNotFound(res);
      return;
    }
    const tlsInternal = extractDesktopTlsContext(req);
    if (!tlsInternal) {
      sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "container identity verification failed" } });
      return;
    }
    try {
      await verifyDesktopIdentity(repo, tlsInternal, req.headers.authorization);
    } catch {
      sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "container identity verification failed" } });
      return;
    }
    const ctx = { hostUuid: "", boundIp: "" };
    if (delegateLaneHandler) {
      await delegateLaneHandler(req, res, ctx, path);
    } else {
      await handler!(req, res, ctx);
    }
    return;
  }
  const tls = extractDesktopTlsContext(req);
  if (!tls) {
    sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "container identity verification failed" } });
    return;
  }
  // Identity for /v1/messages is inside the proxy strategy; other handlers use deps.verify.
  if (kind !== "messages") {
    try {
      await verifyDesktopIdentity(repo, tls, req.headers.authorization);
    } catch {
      sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "container identity verification failed" } });
      return;
    }
  }
  const ctx = { hostUuid: "", boundIp: "" };
  const handler =
    kind === "messages" ? opts.handlers.messages
    : kind === "serverAuthored" ? opts.handlers.serverAuthored
    : kind === "turnTape" ? opts.handlers.turnTape
    : kind === "turnLease" ? opts.handlers.turnLease
    : opts.handlers.catalog;
  await handler(req, res, ctx);
}

export function makeDesktopRequestVerifier(repo: DesktopIdentityRepo) {
  return async (req: IncomingMessage, _ctx: { hostUuid: string; boundIp: string }) => {
    const tls = extractDesktopTlsContext(req);
    if (!tls) {
      const { DesktopIdentityError } = await import("../auth/desktopIdentity.js");
      throw new DesktopIdentityError("TLS_REQUIRED", "missing device cert");
    }
    return verifyDesktopIdentity(repo, tls, req.headers.authorization);
  };
}

export { makeDesktopIdentityStrategy };
