/**
 * Master dual-slot cutover readiness tracker, admission fence & private control-port handlers (OCV5-854).
 *
 * Exposes four authenticated private-port endpoints (x-oc-egress-secret):
 *   - POST /internal/v5/deploy/refresh-desired
 *   - GET  /internal/v5/cutover-readiness
 *   - POST /internal/v5/cutover-fence
 *   - POST /internal/v5/drain-ws
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CUTOVER_FENCING_ERROR_CODE,
  createCutoverInFlightTracker,
  DEFAULT_CUTOVER_FENCE_TTL_MS,
  defaultCutoverInFlightTracker,
  MAX_CUTOVER_FENCE_TTL_MS,
  MIN_CUTOVER_FENCE_TTL_MS,
  rejectIfCutoverFencing,
  type CutoverFenceOptions,
  type CutoverFenceResult,
  type CutoverFenceState,
  type CutoverInFlightSnapshot,
  type CutoverInFlightTracker,
  type CutoverInFlightTrackerOptions,
  type NonSurvivableKind,
} from "../logging/cutoverInFlight.js";
import type { ControlListener } from "./controlListener.js";
import type { DesiredWatch, Slot } from "./deployState.js";
import type { LeadershipStatus } from "./leaderLease.js";

export {
  CUTOVER_FENCING_ERROR_CODE,
  createCutoverInFlightTracker,
  DEFAULT_CUTOVER_FENCE_TTL_MS,
  defaultCutoverInFlightTracker,
  MAX_CUTOVER_FENCE_TTL_MS,
  MIN_CUTOVER_FENCE_TTL_MS,
  rejectIfCutoverFencing,
  type CutoverFenceOptions,
  type CutoverFenceResult,
  type CutoverFenceState,
  type CutoverInFlightSnapshot,
  type CutoverInFlightTracker,
  type CutoverInFlightTrackerOptions,
  type NonSurvivableKind,
};

const FENCE_OWNER_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;

export const DEPLOY_REFRESH_DESIRED_PATH = "/internal/v5/deploy/refresh-desired";
export const CUTOVER_READINESS_PATH = "/internal/v5/cutover-readiness";
export const CUTOVER_FENCE_PATH = "/internal/v5/cutover-fence";
export const DRAIN_WS_PATH = "/internal/v5/drain-ws";

const MAX_FENCE_BODY_BYTES = 4_096;

export interface RemoteRelayReadinessSnapshot {
  readonly external: boolean;
  readonly healthy: boolean;
  readonly disabled?: boolean;
  readonly slot: "A" | "B" | null;
  readonly instanceId: string | null;
  readonly activeCount: number;
}

export interface CutoverControlDeps {
  slot: Slot;
  secret: string | undefined;
  verifySecret: (presented: string, expected: string) => boolean;
  getLeadership: () => LeadershipStatus;
  getControlListener: () => Pick<ControlListener, "status" | "isVipOwner"> | undefined;
  desiredWatch?: Pick<DesiredWatch, "current" | "refreshNow" | "pollNow">;
  tracker?: CutoverInFlightTracker;
  getActiveBrowserWs?: () => number;
  drainBrowserWebSockets?: () => number;
  /** Real runtime ContainerLink capability (links !== null on userChatBridge). */
  getContainerLinkEnabled?: () => boolean;
  /** Optional extra hook invoked after desiredWatch refreshes. */
  onDesiredRefreshed?: () => Promise<void> | void;
  /** Optional live readiness probe for the standalone external remote-relay daemon. */
  probeRemoteRelayReadiness?: () => Promise<RemoteRelayReadinessSnapshot>;
}

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  if (res.headersSent || res.destroyed) return;
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function authorizePrivateControl(
  req: IncomingMessage,
  res: ServerResponse,
  deps: Pick<CutoverControlDeps, "secret" | "verifySecret">,
): boolean {
  if (!deps.secret) {
    sendJson(res, 503, { ok: false, error: "EGRESS_SECRET_UNSET" });
    return false;
  }
  const presented = req.headers["x-oc-egress-secret"];
  if (typeof presented !== "string" || !deps.verifySecret(presented, deps.secret)) {
    sendJson(res, 401, { ok: false, error: "UNAUTHORIZED" });
    return false;
  }
  return true;
}

function isVipOwned(deps: CutoverControlDeps): boolean {
  const listener = deps.getControlListener();
  if (!listener) return false;
  return typeof listener.isVipOwner === "function"
    ? listener.isVipOwner()
    : listener.status().vipBound === true;
}

async function readSmallJsonObject(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_FENCE_BODY_BYTES) return null;
    chunks.push(buf);
  }
  if (total === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Dispatch the four cutover private-control endpoints.
 * Returns true if the request path was matched and handled (or is being handled asynchronously).
 */
function handleCutoverFencePost(
  req: IncomingMessage,
  res: ServerResponse,
  deps: CutoverControlDeps,
  tracker: CutoverInFlightTracker,
): boolean {
  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
    return true;
  }
  if (!authorizePrivateControl(req, res, deps)) return true;
  void readSmallJsonObject(req)
    .then((body) => {
      if (!body || typeof body.enabled !== "boolean") {
        sendJson(res, 400, { ok: false, error: "INVALID_FENCE_BODY" });
        return;
      }
      let ownerId: string | undefined;
      if (body.ownerId !== undefined && body.ownerId !== null) {
        if (typeof body.ownerId !== "string" || !FENCE_OWNER_RE.test(body.ownerId)) {
          sendJson(res, 400, { ok: false, error: "INVALID_FENCE_OWNER" });
          return;
        }
        ownerId = body.ownerId;
      }
      let ttlMs: number | undefined;
      if (body.ttlMs !== undefined && body.ttlMs !== null) {
        if (
          typeof body.ttlMs !== "number" ||
          !Number.isInteger(body.ttlMs) ||
          body.ttlMs < MIN_CUTOVER_FENCE_TTL_MS ||
          body.ttlMs > MAX_CUTOVER_FENCE_TTL_MS
        ) {
          sendJson(res, 400, { ok: false, error: "INVALID_FENCE_TTL" });
          return;
        }
        ttlMs = body.ttlMs;
      }
      const result = tracker.setFencing(body.enabled, {
        ownerId: ownerId ?? null,
        ttlMs: ttlMs ?? null,
        force: body.force === true,
      });
      if (!result.ok) {
        sendJson(res, 409, {
          ok: false,
          error: result.error ?? "FENCE_OWNER_CONFLICT",
          slot: deps.slot,
          fencing: result.fencing,
          ownerId: result.ownerId,
          expiresAtMs: result.expiresAtMs,
        });
        return;
      }
      const responseBody: Record<string, unknown> = {
        ok: true,
        slot: deps.slot,
        fencing: result.fencing,
      };
      if (ownerId !== undefined || ttlMs !== undefined || result.ownerId !== null) {
        responseBody.ownerId = result.ownerId;
        responseBody.fenceOwnerId = result.ownerId;
        responseBody.expiresAtMs = result.expiresAtMs;
        responseBody.fenceExpiresAtMs = result.expiresAtMs;
      }
      sendJson(res, 200, responseBody);
    })
    .catch(() => {
      sendJson(res, 400, { ok: false, error: "INVALID_FENCE_BODY" });
    });
  return true;
}

export function handleCutoverControlRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: CutoverControlDeps,
): boolean {
  const [urlPath, rawQuery = ""] = (req.url ?? "").split("?", 2);
  const queryParams = new URLSearchParams(rawQuery);
  if (
    urlPath !== DEPLOY_REFRESH_DESIRED_PATH &&
    urlPath !== CUTOVER_READINESS_PATH &&
    urlPath !== CUTOVER_FENCE_PATH &&
    urlPath !== DRAIN_WS_PATH
  ) {
    return false;
  }

  const tracker = deps.tracker ?? defaultCutoverInFlightTracker;

  if (urlPath === CUTOVER_READINESS_PATH) {
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
      return true;
    }
    if (!authorizePrivateControl(req, res, deps)) return true;

    const includeCapabilities = queryParams.get("capabilities") === "1";
    res.setHeader("x-oc-cutover-fence-owner", "1");
    const defaultRelay: RemoteRelayReadinessSnapshot = {
      external: false,
      healthy: false,
      disabled: false,
      slot: null,
      instanceId: null,
      activeCount: 0,
    };
    const buildReadinessBody = (relay: RemoteRelayReadinessSnapshot): Record<string, unknown> => {
      const snap = tracker.snapshot();
      const fenceState = tracker.getFenceState();
      const activeBrowserWs = Math.max(0, deps.getActiveBrowserWs?.() ?? 0);
      const leadership = deps.getLeadership();
      const body: Record<string, unknown> = {
        ok: true,
        slot: deps.slot,
        role: leadership.state,
        vipOwner: isVipOwned(deps),
        fencing: snap.fencing,
        containerLinkEnabled: Boolean(deps.getContainerLinkEnabled?.()),
        activeExternalApi: snap.activeExternalApi,
        activeCursorExternal: snap.activeCursorExternal,
        activeChatgptProxy: snap.activeChatgptProxy,
        activeMuse: snap.activeMuse,
        activeBrowserWs,
        nonSurvivableInFlight: snap.nonSurvivableInFlight,
        remoteRelayExternal: relay.external,
        remoteRelayHealthy: relay.healthy,
        remoteRelayDisabled: Boolean(relay.disabled),
        remoteRelaySlot: relay.slot,
        remoteRelayInstanceId: relay.instanceId,
        remoteRelayActiveCount: Math.max(0, relay.activeCount),
      };
      if (includeCapabilities) {
        body.fenceOwnerSupported = true;
        body.fenceTtlSupported = true;
      }
      if (fenceState.fencing) {
        body.fenceOwnerId = fenceState.ownerId;
        body.fenceExpiresAtMs = fenceState.expiresAtMs;
      }
      return body;
    };

    const probe = deps.probeRemoteRelayReadiness;
    if (!probe) {
      sendJson(res, 200, buildReadinessBody(defaultRelay));
      return true;
    }

    void (async () => {
      let relay: RemoteRelayReadinessSnapshot = defaultRelay;
      try {
        const probed = await probe();
        const external = Boolean(probed.external);
        const disabled = external && Boolean(probed.disabled);
        const slot = probed.slot === "A" || probed.slot === "B" ? probed.slot : null;
        const instanceId =
          typeof probed.instanceId === "string" && probed.instanceId.length > 0
            ? probed.instanceId
            : null;
        const activeCount =
          typeof probed.activeCount === "number" && Number.isFinite(probed.activeCount)
            ? Math.max(0, probed.activeCount)
            : 0;
        relay = {
          external,
          healthy: external && !disabled && Boolean(probed.healthy) && instanceId !== null,
          disabled,
          slot,
          instanceId,
          activeCount: disabled ? 0 : activeCount,
        };
      } catch {
        relay = defaultRelay;
      }
      sendJson(res, 200, buildReadinessBody(relay));
    })();
    return true;
  }

  if (urlPath === CUTOVER_FENCE_PATH) {
    return handleCutoverFencePost(req, res, deps, tracker);
  }

  if (urlPath === DRAIN_WS_PATH) {
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
      return true;
    }
    if (!authorizePrivateControl(req, res, deps)) return true;
    const closedCount = Math.max(0, deps.drainBrowserWebSockets?.() ?? 0);
    sendJson(res, 200, {
      ok: true,
      slot: deps.slot,
      closedCount,
    });
    return true;
  }

  // POST /internal/v5/deploy/refresh-desired
  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
    return true;
  }
  if (!authorizePrivateControl(req, res, deps)) return true;

  void (async () => {
    let snap = deps.desiredWatch?.current() ?? null;
    if (deps.desiredWatch) {
      if (typeof deps.desiredWatch.refreshNow === "function") {
        snap = await deps.desiredWatch.refreshNow();
      } else if (typeof deps.desiredWatch.pollNow === "function") {
        await deps.desiredWatch.pollNow();
        snap = deps.desiredWatch.current();
      }
    }
    if (deps.onDesiredRefreshed) {
      await deps.onDesiredRefreshed();
    }
    const leadership = deps.getLeadership();
    sendJson(res, 200, {
      ok: true,
      slot: deps.slot,
      activeSlot: snap?.activeSlot ?? null,
      desiredLeaderSlot: snap?.desiredLeaderSlot ?? null,
      desiredControlSlot: snap?.desiredControlSlot ?? null,
      role: leadership.state,
      vipOwner: isVipOwned(deps),
    });
  })().catch((err) => {
    sendJson(res, 500, {
      ok: false,
      error: "REFRESH_DESIRED_FAILED",
      message: err instanceof Error ? err.message : String(err),
    });
  });
  return true;
}
