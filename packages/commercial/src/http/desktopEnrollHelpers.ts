import type { IncomingMessage, ServerResponse } from "node:http";
import type { DesktopIdentityRepo } from "../auth/desktopIdentity.js";
import { verifyCommercialJwtSync } from "../auth/jwtSync.js";
import { getPool } from "../db/index.js";
import { query, type QueryRunner } from "../db/queries.js";
import { getDesktopFlagSnapshot, type DesktopFlagSnapshot } from "../desktop/flags.js";
import type { RateLimitConfig } from "../middleware/rateLimit.js";
import { ownerHeartbeatIsFresh } from "../ws/desktopTunnelOwnerStore.js";
import { getDesktopTunnelRegistry, type DesktopTunnelRegistry } from "../ws/desktopTunnelRegistry.js";
import { getBearerToken } from "./authHelpers.js";
import type { CommercialHttpDeps, RequestContext } from "./handlers.js";
import { requireActiveAccountVerifyDb } from "./requireUser.js";
import { HttpError, sendJson } from "./util.js";

export const DESKTOP_PLATFORMS = ["windows", "macos", "sim"] as const;
export type DesktopPlatform = (typeof DESKTOP_PLATFORMS)[number];

export const DESKTOP_RATE_LIMITS = {
  enrollStartIp: { scope: "desktop_enroll_start", windowSeconds: 600, max: 20 } satisfies RateLimitConfig,
  enrollConfirmIp: { scope: "desktop_enroll_confirm", windowSeconds: 600, max: 10 } satisfies RateLimitConfig,
  enrollConfirmUid: { scope: "desktop_enroll_confirm_uid", windowSeconds: 600, max: 5 } satisfies RateLimitConfig,
  enrollFinishIp: { scope: "desktop_enroll_finish", windowSeconds: 600, max: 10 } satisfies RateLimitConfig,
  tokenIp: { scope: "desktop_token", windowSeconds: 600, max: 30 } satisfies RateLimitConfig,
  tokenUid: { scope: "desktop_token_uid", windowSeconds: 600, max: 20 } satisfies RateLimitConfig,
  tokenDevice: { scope: "desktop_token_device", windowSeconds: 600, max: 10 } satisfies RateLimitConfig,
};

export interface DesktopEnrollHandlerOverrides {
  runner?: QueryRunner;
  loadUser?: (deps: CommercialHttpDeps, req: IncomingMessage) => Promise<{ uid: number; role: string }>;
}

export function parseDeviceCredential(raw: string | undefined): { deviceId: string; secret: string } {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new HttpError(401, "BAD_TOKEN_FORMAT", "missing device credential");
  }
  const trimmed = raw.startsWith("Bearer ") ? raw.slice(7).trim() : raw.trim();
  const m = /^oc-dv\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{64})$/i.exec(trimmed);
  if (!m) throw new HttpError(401, "BAD_TOKEN_FORMAT", "device credential does not match oc-dv.<uuid>.<secret>");
  return { deviceId: m[1]!.toLowerCase(), secret: m[2]!.toLowerCase() };
}

export function isAllZero(buf: Buffer): boolean {
  return buf.every((b) => b === 0);
}

export async function requireAssembled(flags: DesktopFlagSnapshot): Promise<void> {
  if (!flags.assembled) {
    throw new HttpError(404, "NOT_FOUND", "not found");
  }
}

export async function requireNotKilled(flags: DesktopFlagSnapshot): Promise<void> {
  if (flags.killSwitch) {
    throw new HttpError(503, "DESKTOP_KILLSWITCH", "desktop runtime temporarily unavailable");
  }
}

export async function loadDesktopUser(deps: CommercialHttpDeps, req: IncomingMessage): Promise<{ uid: number; role: string }> {
  const token = getBearerToken(req);
  const claims = token ? verifyCommercialJwtSync(token, deps.jwtSecret) : null;
  if (!claims) throw new HttpError(401, "UNAUTHORIZED", "login required");
  const pool = getPool();
  const verified = await requireActiveAccountVerifyDb(claims.sub, ["user", "admin"], pool);
  if (!verified) throw new HttpError(403, "DESKTOP_NOT_ENTITLED", "not entitled");
  return { uid: Number(verified.id), role: verified.role };
}

export function requestedDevice(body: Record<string, unknown>): string | null {
  if (!Object.hasOwn(body, "device_id")) return null;
  if (typeof body.device_id !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.device_id)) {
    throw new HttpError(400, "VALIDATION", "invalid device_id");
  }
  return body.device_id.toLowerCase();
}

export interface DesktopProjectRoot {
  project_id: string;
  folder_name: string;
  path: string;
}

export function storedProjectRoots(raw: unknown): DesktopProjectRoot[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const { project_id, folder_name, path } = item as Record<string, unknown>;
    return typeof project_id === "string" && typeof folder_name === "string" && typeof path === "string"
      ? [{ project_id, folder_name, path }]
      : [];
  });
}

function toIsoOrNull(val: Date | string | null | undefined): string | null {
  if (val == null) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

export function buildPgDesktopIdentityRepo(
  recordAudit: (args: {
    event: string;
    userId: number;
    deviceId?: string | null;
    containerId?: number | null;
    extra?: Record<string, unknown>;
  }) => Promise<void>,
): DesktopIdentityRepo {
  return {
    async findActiveDesktopById(id, channel) {
      const r = await query<{
        id: string;
        user_id: string;
        secret_hash: Buffer | null;
        session_secret_expires_at: Date | null;
        session_secret_generation: number;
        issued_by_host_uuid: string | null;
        update_required: boolean;
        runtime_kind: string;
        state: string;
      }>(
        `SELECT id::text AS id, user_id::text AS user_id, secret_hash, session_secret_expires_at,
                COALESCE(session_secret_generation, 0)::int AS session_secret_generation,
                issued_by_host_uuid::text AS issued_by_host_uuid, update_required, runtime_kind, state
           FROM agent_containers
          WHERE id = $1 AND state = 'active' AND runtime_kind = 'desktop' AND runtime_channel = $2
          LIMIT 1`,
        [id, channel],
      );
      const row = r.rows[0];
      if (!row) return null;
      return {
        id: Number(row.id),
        user_id: Number(row.user_id),
        secret_hash: row.secret_hash,
        session_secret_expires_at: row.session_secret_expires_at,
        session_secret_generation: Number(row.session_secret_generation ?? 0),
        issued_by_host_uuid: row.issued_by_host_uuid,
        update_required: row.update_required,
        runtime_kind: row.runtime_kind,
        state: row.state,
      };
    },
    async findLiveDeviceByContainerId(containerId) {
      const r = await query<{
        id: string;
        user_id: string;
        container_id: string;
        tls_client_fp: Buffer;
        revoked_at: Date | null;
      }>(
        `SELECT id::text AS id, user_id::text AS user_id, container_id::text AS container_id,
                tls_client_fp, revoked_at
           FROM desktop_devices
          WHERE container_id = $1 AND revoked_at IS NULL
          LIMIT 1`,
        [containerId],
      );
      const row = r.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        user_id: Number(row.user_id),
        container_id: Number(row.container_id),
        tls_client_fp: row.tls_client_fp,
        revoked_at: row.revoked_at,
      };
    },
    async recordDeviceAudit(event, args) {
      await recordAudit({
        event,
        userId: args.userId,
        deviceId: args.deviceId,
        containerId: args.containerId,
        extra: args.extra,
      });
    },
  };
}

// Confirm, locked finish and the authenticated list must agree, including during
// either concurrent DROP and on application rollback. Never cache across requests.
export async function desktopDeviceLimit(runner?: QueryRunner): Promise<1 | 5> {
  const { rows } = await query<{ ready: boolean }>(
    `WITH expected(idx, tbl, keys, pred) AS (VALUES
       ('uniq_ac_docker_channel_active', 'agent_containers', 'user_id,runtime_channel,runtime_kind',
        '((state = ''active''::text) AND (runtime_kind = ''docker''::text))'),
       ('uniq_desktop_live_container', 'desktop_devices', 'container_id', '(revoked_at IS NULL)'),
       ('uniq_desktop_live_cert', 'desktop_devices', 'tls_client_fp', '(revoked_at IS NULL)'),
       ('uniq_desktop_live_credential', 'desktop_devices', 'credential_hash', '(revoked_at IS NULL)')
     )
     SELECT to_regclass('public.uniq_ac_user_channel_kind_active') IS NULL
        AND to_regclass('public.desktop_devices_one_live_per_user') IS NULL
        AND (SELECT count(DISTINCT version) FROM public.schema_migrations WHERE version IN
          ('20261215070000_desktop_fleet_expand','20261215095530_desktop_fleet_contract')) = 2
        AND count(*) = 4 AS ready
       FROM expected e JOIN pg_index i ON i.indexrelid = to_regclass('public.' || e.idx)
        AND i.indrelid = to_regclass('public.' || e.tbl)
        AND i.indisvalid AND i.indisready AND i.indislive AND i.indisunique AND i.indimmediate
        AND i.indexprs IS NULL AND pg_get_expr(i.indpred, i.indrelid) = e.pred
        AND (SELECT string_agg(pg_get_indexdef(i.indexrelid,k,true), ',' ORDER BY k)
               FROM generate_series(1,i.indnkeyatts) k) = e.keys`,
    [],
    runner,
  );
  return rows[0]?.ready === true ? 5 : 1;
}

export async function handleDesktopDevicesListImpl(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: DesktopEnrollHandlerOverrides = {},
): Promise<void> {
  const user = await (overrides.loadUser ?? loadDesktopUser)(deps, req);
  const flags = await getDesktopFlagSnapshot();
  if (!flags.assembled) {
    sendJson(res, 200, {
      local_mode_available: false,
      kill_switch: false,
      active_routing_mode: "cloud",
      remote_pool_only: true,
      devices: [],
    });
    return;
  }

  const rows = await query<{
    id: string;
    container_id: string;
    public_name: string;
    platform: DesktopPlatform;
    routing_mode: string | null;
    cert_expires_at: Date | string | null;
    last_enrolled_at: Date | string | null;
    last_seen_at: Date | string | null;
    generation: number | null;
    project_roots: unknown;
  }>(
    `SELECT d.id::text AS id, d.container_id::text AS container_id,
            d.public_name, d.platform, COALESCE(d.routing_mode, 'desktop') AS routing_mode,
            d.cert_expires_at, d.last_enrolled_at, d.last_seen_at, d.project_roots,
            ac.session_secret_generation::int AS generation
       FROM desktop_devices d
       LEFT JOIN agent_containers ac ON ac.id = d.container_id AND ac.user_id = d.user_id
         AND ac.state = 'active' AND ac.runtime_kind = 'desktop'
         AND ac.session_secret_expires_at > NOW() AND d.cert_expires_at > NOW()
      WHERE d.user_id = $1 AND d.revoked_at IS NULL
      ORDER BY d.last_enrolled_at DESC, d.id`,
    [user.uid],
    overrides.runner,
  );

  const registry: DesktopTunnelRegistry =
    (deps as CommercialHttpDeps & { desktopTunnelRegistry?: DesktopTunnelRegistry }).desktopTunnelRegistry ??
    getDesktopTunnelRegistry();
  const nowMs = Date.now();
  // This is an untrusted UI hint, not an authorization credential. The
  // transport independently verifies the native capability on every attach.
  const view = req.headers?.["x-clarvy-local-view"];
  const native = typeof view === "string" && /^(starting|ready|failed|paused|folder|revoked|limit|unavailable)\.(?:[a-f0-9-]{36}|-)$/.test(view)
    ? view.split(".") : null;
  const currentId = native ? rows.rows.find(row => row.id === native[1])?.id ?? null : null;

  const devices = await Promise.all(
    rows.rows.map(async (row) => {
      const cid = Number(row.container_id);
      const valid = Number.isSafeInteger(cid) && cid > 0 && row.generation != null;
      const slot = valid ? registry.get(cid) : undefined;
      let online = !!slot && slot.uid === user.uid && slot.deviceId === row.id &&
        slot.expiresAt.getTime() > nowMs && slot.generation === row.generation;
      if (valid && !slot) {
        try {
          const owner = await registry.lookupOwner(cid);
          online = owner !== null && owner.agentContainerId === cid &&
            owner.instanceId !== registry.instanceId && owner.generation === row.generation &&
            ownerHeartbeatIsFresh(owner, nowMs);
        } catch {
          online = false;
        }
      }
      const routingMode: "desktop" | "cloud" = row.routing_mode === "cloud" ? "cloud" : "desktop";
      return {
        id: row.id,
        public_name: row.public_name,
        platform: row.platform,
        online: online && (!slot?.localProofHash || currentId === row.id),
        ...(slot?.localProofHash && currentId !== row.id ? { local_only: true } : {}),
        routing_mode: routingMode,
        cert_expires_at: toIsoOrNull(row.cert_expires_at),
        last_enrolled_at: toIsoOrNull(row.last_enrolled_at),
        last_seen_at: toIsoOrNull(row.last_seen_at),
        project_roots: storedProjectRoots(row.project_roots),
      };
    }),
  );

  const activeRoutingMode: "desktop" | "cloud" =
    !flags.killSwitch && devices.some((d) => d.routing_mode === "desktop") ? "desktop" : "cloud";

  sendJson(res, 200, {
    local_mode_available: true,
    ...(native ? { native_local: { version: 1, account: String(user.uid), state: native[0], device_id: currentId } } : {}),
    device_limit: await desktopDeviceLimit(overrides.runner),
    kill_switch: flags.killSwitch,
    active_routing_mode: activeRoutingMode,
    remote_pool_only: true,
    devices,
  });
}
