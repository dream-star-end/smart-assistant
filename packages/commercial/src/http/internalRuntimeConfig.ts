/**
 * OCV5-1155 Wave 3 — `GET /internal/v3/runtime-config`
 *
 * Container → Master strictly allowlisted L2 non-secret runtime configuration endpoint.
 *
 * Security invariants:
 *  1. Container dual-factor request verification (Bearer + bound_ip).
 *     `uid` and `role` are derived exclusively from the verified container identity;
 *     query params (`?uid=`, `?role=`) and untrusted headers are strictly ignored.
 *  2. Double-whitelist egress gate:
 *     - First gate: `ConfigRegistry.projectL2ForContainer({ uid, role })` projects ONLY
 *       registered `tier === 'L2' && sensitivity !== 'secret' && containerProjection` keys
 *       (and computes per-uid booleans for allowlist keys without leaking other UIDs).
 *     - Second gate: pre-serialization fail-closed assertion verifying zero keys match
 *       `SENSITIVE_KEY_RE` and every key belongs to the explicit L2 projection allowlist;
 *       any violation aborts with HTTP 500 + high-priority error log (never leaks plaintext).
 *  3. Conditional fetch: supports `If-None-Match` and `?since_epoch=<bigint>` returning
 *     `304 Not Modified` with `ETag`, `X-OpenClaude-Config-Epoch`, and `Cache-Control: no-store`.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { errMsg } from "@openclaude/kernel";
import {
  EXPERIENCE_BUDGET_WIRE,
  RUNTIME_CONFIG_PATH,
  RUNTIME_CONFIG_SCHEMA_VERSION,
  SENSITIVE_KEY_RE,
  type RuntimeConfigWirePayload,
} from "@openclaude/protocol";
import {
  ContainerIdentityError,
  makeContainerRequestVerifier,
  type ContainerIdentity,
  type ContainerIdentityRepo,
} from "../auth/containerIdentity.js";
import type { UserModelAuthzLoader } from "../auth/userModelAuthz.js";
import {
  configRegistry,
  type ConfigRegistry,
  type ProjectedL2Config,
} from "../configRegistry/index.js";
import { rootLogger, type Logger } from "../logging/logger.js";
import { recordExperienceBudgetObservation } from "../middleware/experienceBudgetObservation.js";
import {
  REQUEST_ID_HEADER,
  ensureRequestId,
  sendError,
  sendJson,
  setSecurityHeaders,
} from "./util.js";

export { RUNTIME_CONFIG_PATH };

export const CONFIG_EPOCH_HEADER = "x-openclaude-config-epoch";

export interface InternalRuntimeConfigCtx {
  hostUuid: string;
  boundIp: string;
}

export interface InternalRuntimeConfigDeps {
  identityRepo?: ContainerIdentityRepo;
  verify?: (
    req: IncomingMessage,
    ctx: InternalRuntimeConfigCtx,
  ) => Promise<ContainerIdentity>;
  /** Authoritative role lookup derived from verified uid (never from query/header). */
  loadUserRole?: (uid: bigint) => Promise<"user" | "admin">;
  /** Optional reuse of UserModelAuthzLoader when `loadUserRole` is omitted. */
  loadUserModelAuthz?: UserModelAuthzLoader;
  /** Registry source (defaults to singleton `configRegistry`; injectable for unit tests). */
  registry?: ConfigRegistry;
  /** Clock seam for `issued_at` (defaults to `() => new Date()`). */
  now?: () => Date;
  logger?: Logger;
}

export type InternalRuntimeConfigHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: InternalRuntimeConfigCtx,
) => Promise<void>;

function parseSinceEpoch(raw: string | null): bigint | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

function matchesIfNoneMatch(headerVal: string | string[] | undefined, etag: string): boolean {
  if (!headerVal) return false;
  const raw = Array.isArray(headerVal) ? headerVal.join(",") : headerVal;
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token === "*") return true;
    const normalized = token.startsWith("W/") ? token.slice(2).trim() : token;
    if (normalized === etag) return true;
  }
  return false;
}

/**
 * Secondary fail-closed egress assertion before JSON serialization.
 * Throws if ANY projected key matches `SENSITIVE_KEY_RE` or is not an explicitly
 * registered non-secret L2 projection in the registry.
 */
function assertSafeRuntimeConfigProjection(
  registry: ConfigRegistry,
  projected: ProjectedL2Config,
): void {
  const allowedFeatureKeys = new Set<string>();
  const allowedRuntimeKeys = new Set<string>();

  for (const spec of registry.listSpecs()) {
    if (spec.tier !== "L2" || spec.sensitivity === "secret" || !spec.containerProjection) {
      continue;
    }
    if (
      SENSITIVE_KEY_RE.test(spec.id) ||
      (spec.envKey && SENSITIVE_KEY_RE.test(spec.envKey)) ||
      (spec.settingKey && SENSITIVE_KEY_RE.test(spec.settingKey)) ||
      SENSITIVE_KEY_RE.test(spec.containerProjection.wireKey)
    ) {
      throw new Error(`sensitive spec "${spec.id}" leaked into L2 allowlist`);
    }
    if (spec.containerProjection.surface === "features") {
      allowedFeatureKeys.add(spec.containerProjection.wireKey);
    } else {
      allowedRuntimeKeys.add(spec.containerProjection.wireKey);
    }
  }

  for (const k of Object.keys(projected.features)) {
    if (SENSITIVE_KEY_RE.test(k) || !allowedFeatureKeys.has(k)) {
      throw new Error(`blocked unauthorized feature key at runtime-config egress: ${k}`);
    }
  }
  for (const k of Object.keys(projected.runtime)) {
    if (SENSITIVE_KEY_RE.test(k) || !allowedRuntimeKeys.has(k)) {
      throw new Error(`blocked unauthorized runtime key at runtime-config egress: ${k}`);
    }
  }
}

export function makeInternalRuntimeConfigHandler(
  deps: InternalRuntimeConfigDeps,
): InternalRuntimeConfigHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: "internalRuntimeConfig" });
  const registry = deps.registry ?? configRegistry;
  const now = deps.now ?? (() => new Date());
  const verifyFromRepo = deps.identityRepo ? makeContainerRequestVerifier(deps.identityRepo) : undefined;

  const resolveRole = async (uid: bigint): Promise<"user" | "admin"> => {
    if (deps.loadUserRole) {
      return await deps.loadUserRole(uid);
    }
    if (deps.loadUserModelAuthz) {
      // Omit requiredEpoch so role lookup uses soft-TTL without failing against live model_security_epoch.
      const authz = await deps.loadUserModelAuthz(uid);
      return authz.role === "admin" ? "admin" : "user";
    }
    return "user";
  };

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res);
    const requestId = ensureRequestId(req);
    res.setHeader(REQUEST_ID_HEADER, requestId);

    if (req.method !== "GET") {
      sendError(res, 405, "METHOD_NOT_ALLOWED", "GET required", requestId);
      return;
    }

    // 1) Container dual-factor identity verification (uid/role NEVER read from query/header)
    let identity: ContainerIdentity;
    try {
      if (deps.verify) {
        identity = await deps.verify(req, ctx);
      } else if (verifyFromRepo) {
        identity = await verifyFromRepo(req, ctx);
      } else {
        throw new ContainerIdentityError("BAD_TOKEN_FORMAT", "identity repo unavailable");
      }
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        sendError(res, 401, "UNAUTHORIZED", "container identity verification failed", requestId);
        return;
      }
      throw err;
    }

    const uidBigInt = BigInt(identity.userId);
    const uidStr = String(identity.userId);

    let role: "user" | "admin";
    try {
      role = await resolveRole(uidBigInt);
    } catch (err) {
      log.error("runtime_config_role_load_failed", { uid: uidStr, err: errMsg(err) });
      sendError(res, 503, "RUNTIME_CONFIG_UNAVAILABLE", "runtime config unavailable", requestId);
      return;
    }

    // 2) Strict L2 whitelist projection + secondary SENSITIVE_KEY_RE fail-closed egress assertion
    let projected: ProjectedL2Config;
    try {
      projected = registry.projectL2ForContainer({ uid: uidStr, role });
      assertSafeRuntimeConfigProjection(registry, projected);
    } catch (err) {
      log.error("runtime_config_egress_guard_triggered", {
        uid: uidStr,
        err: errMsg(err),
      });
      sendError(res, 500, "RUNTIME_CONFIG_EGRESS_BLOCKED", "runtime config projection blocked", requestId);
      return;
    }

    // Capture the previous loaded snapshot even on a 304. Never trust uid, role,
    // container identity or a timestamp supplied in query parameters or headers.
    if (role === "admin") {
      try {
        recordExperienceBudgetObservation(identity, req.headers[EXPERIENCE_BUDGET_WIRE.header], now().getTime());
      } catch {
        // An unavailable diagnostic must not affect delivery of the configuration.
      }
    }

    const etag = `"rc-v1-${projected.epoch}-${projected.revision}"`;
    const currentEpoch = BigInt(projected.epoch);
    const url = new URL(req.url ?? RUNTIME_CONFIG_PATH, "http://internal.local");
    const sinceEpoch = parseSinceEpoch(url.searchParams.get("since_epoch"));

    const commonHeaders: Record<string, string> = {
      [REQUEST_ID_HEADER]: requestId,
      ETag: etag,
      [CONFIG_EPOCH_HEADER]: projected.epoch,
      ...(role === "admin" ? { [EXPERIENCE_BUDGET_WIRE.acceptHeader]: EXPERIENCE_BUDGET_WIRE.version } : {}),
      "Cache-Control": "no-store",
    };

    // Deploying new defaults or changing env can change the projection without a DB
    // epoch bump. At the same epoch prefer the ETag; never roll a newer client back.
    const ifNoneMatch = req.headers["if-none-match"];
    const clientAhead = sinceEpoch !== null && sinceEpoch > currentEpoch;
    const epochOnlyHit = !ifNoneMatch && sinceEpoch === currentEpoch;
    if (clientAhead || epochOnlyHit || matchesIfNoneMatch(ifNoneMatch, etag)) {
      for (const [k, v] of Object.entries(commonHeaders)) {
        res.setHeader(k, v);
      }
      res.statusCode = 304;
      res.end();
      return;
    }

    const body: RuntimeConfigWirePayload = {
      schema_version: RUNTIME_CONFIG_SCHEMA_VERSION,
      config_epoch: projected.epoch,
      revision: projected.revision,
      issued_at: now().toISOString(),
      features: projected.features,
      runtime: projected.runtime,
    };

    sendJson(res, 200, body, commonHeaders);
  };
}
