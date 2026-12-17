/**
 * Desktop enrollment + token lifecycle (design v2 §3).
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { rootLogger } from "../logging/logger.js";
import type { Pool, PoolClient } from "pg";
import { pkceChallengeS256 } from "../connectors/pkce.js";
import { compareHash, hashSecret, parseContainerToken } from "../auth/containerIdentity.js";
import { verifyDesktopIdentity, type DesktopIdentityRepo, type DesktopIdentityTlsCtx } from "../auth/desktopIdentity.js";
import { bumpAuthzEpoch, recordRevokedActionScope } from "../auth/revocationEpochs.js";
import { verifyCommercialJwtSync } from "../auth/jwtSync.js";
import { query, tx, type QueryRunner } from "../db/queries.js";
import { getPool } from "../db/index.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import { issueDeviceCertificate } from "../desktop/deviceCa.js";
import {
  DESKTOP_APP_ID,
  DESKTOP_ENROLL_TTL_MS,
  DESKTOP_PENDING_GLOBAL_CAP,
  DESKTOP_PENDING_IP_CAP,
  DESKTOP_TOKEN_TTL_SEC,
  getDesktopFlagSnapshot,
  isDesktopEntitled,
  isSimEnrollAllowed,
  type DesktopFlagSnapshot,
} from "../desktop/flags.js";
import { extractDesktopTlsContext } from "../desktop/tlsContext.js";
import { getDesktopTunnelRegistry, type DesktopTunnelRegistry } from "../ws/desktopTunnelRegistry.js";
import { ownerHeartbeatIsFresh } from "../ws/desktopTunnelOwnerStore.js";
import { invalidateDesktopRowMiss } from "../desktop/desktopRowCache.js";
import { OPENCLAUDE_CONTAINER_GATEWAY_PORT } from "@openclaude/protocol";
import { requireActiveAccountVerifyDb } from "./requireUser.js";
import { HttpError, readJsonBody, sendJson } from "./util.js";
import { enforceRateLimit, type CommercialHttpDeps, type RequestContext } from "./handlers.js";
import type { RateLimitConfig } from "../middleware/rateLimit.js";
import { getBearerToken } from "./authHelpers.js";

const DEVICE_LIMIT = 5;
const DESKTOP_PLATFORMS = ["windows", "macos", "sim"] as const;
type DesktopPlatform = (typeof DESKTOP_PLATFORMS)[number];

export const DESKTOP_RATE_LIMITS = {
  enrollStartIp: { scope: "desktop_enroll_start", windowSeconds: 600, max: 20 } satisfies RateLimitConfig,
  enrollConfirmIp: { scope: "desktop_enroll_confirm", windowSeconds: 600, max: 10 } satisfies RateLimitConfig,
  enrollConfirmUid: { scope: "desktop_enroll_confirm_uid", windowSeconds: 600, max: 5 } satisfies RateLimitConfig,
  enrollFinishIp: { scope: "desktop_enroll_finish", windowSeconds: 600, max: 10 } satisfies RateLimitConfig,
  tokenIp: { scope: "desktop_token", windowSeconds: 600, max: 30 } satisfies RateLimitConfig,
  tokenUid: { scope: "desktop_token_uid", windowSeconds: 600, max: 20 } satisfies RateLimitConfig,
  tokenDevice: { scope: "desktop_token_device", windowSeconds: 600, max: 10 } satisfies RateLimitConfig,
};

export function desktopTokenRequestContext(req: IncomingMessage): RequestContext {
  const ip = (req.socket?.remoteAddress ?? "0.0.0.0").replace(/^::ffff:/, "");
  return {
    requestId: randomUUID(),
    clientIp: ip,
    authBoundIp: ip,
    userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
    log: rootLogger.child({ subsys: "desktop-token" }),
  };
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

function isAllZero(buf: Buffer): boolean {
  return buf.every((b) => b === 0);
}

function randomSecretHex(): string {
  return randomBytes(32).toString("hex");
}

async function audit(
  client: PoolClient | typeof query,
  args: {
    event: string;
    userId: number;
    deviceId?: string | null;
    enrollmentId?: string | null;
    containerId?: number | null;
    ip?: string | null;
    userAgent?: string | null;
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  const sql = `INSERT INTO desktop_device_audit(device_id, enrollment_id, user_id, event, container_id, ip, user_agent, extra)
               VALUES ($1,$2,$3,$4,$5,$6::inet,$7,$8::jsonb)`;
  const params = [
    args.deviceId ?? null,
    args.enrollmentId ?? null,
    String(args.userId),
    args.event,
    args.containerId ?? null,
    args.ip ?? null,
    args.userAgent ?? null,
    JSON.stringify(args.extra ?? {}),
  ];
  if (typeof client === "function") {
    await query(sql, params);
  } else {
    await client.query(sql, params);
  }
}

export function createPgDesktopIdentityRepo(): DesktopIdentityRepo {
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
      await audit(query, {
        event,
        userId: args.userId,
        deviceId: args.deviceId,
        containerId: args.containerId,
        extra: args.extra,
      });
    },
  };
}

async function requireAssembled(flags: DesktopFlagSnapshot): Promise<void> {
  if (!flags.assembled) {
    throw new HttpError(404, "NOT_FOUND", "not found");
  }
}

async function requireNotKilled(flags: DesktopFlagSnapshot): Promise<void> {
  if (flags.killSwitch) {
    throw new HttpError(503, "DESKTOP_KILLSWITCH", "desktop runtime temporarily unavailable");
  }
}

function publicOrigin(deps: CommercialHttpDeps): string {
  const base = deps.verifyEmailUrlBase ?? process.env.OPENCLAUDE_PUBLIC_ORIGIN ?? "";
  try {
    if (base) return new URL(base).origin;
  } catch { /* ignore */ }
  return "https://claudeai.chat";
}

export interface DesktopEnrollHandlerOverrides {
  runner?: QueryRunner;
  loadUser?: (deps: CommercialHttpDeps, req: IncomingMessage) => Promise<{ uid: number; role: string }>;
}

export async function handleDesktopEnrollStart(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: DesktopEnrollHandlerOverrides = {},
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  await requireNotKilled(flags);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.enrollStartIp, ctx.clientIp);
  const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
  const pkce_challenge = typeof body.pkce_challenge === "string" ? body.pkce_challenge.trim() : "";
  const app_id = typeof body.app_id === "string" ? body.app_id.trim() : "";
  const public_name = typeof body.public_name === "string" ? body.public_name.slice(0, 128) : "";
  const platform = DESKTOP_PLATFORMS.find((value) => value === body.platform);
  if (app_id !== DESKTOP_APP_ID) throw new HttpError(400, "INVALID_APP_ID", "invalid app_id");
  if (!platform) throw new HttpError(400, "INVALID_PLATFORM", "invalid platform");
  if (!isSimEnrollAllowed(platform)) throw new HttpError(400, "INVALID_PLATFORM", "sim enroll disabled");
  if (pkce_challenge.length < 43 || pkce_challenge.length > 128) {
    throw new HttpError(400, "INVALID_PKCE", "invalid pkce_challenge");
  }
  const globalPending = await query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM desktop_enrollments WHERE consumed_at IS NULL`,
    [],
    overrides.runner,
  );
  if (Number(globalPending.rows[0]?.n ?? "0") >= DESKTOP_PENDING_GLOBAL_CAP) {
    throw new HttpError(429, "ENROLL_CAPACITY", "too many pending enrollments");
  }
  const ipPending = await query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM desktop_enrollments WHERE consumed_at IS NULL AND client_ip = $1::inet`,
    [ctx.clientIp],
    overrides.runner,
  );
  if (Number(ipPending.rows[0]?.n ?? "0") >= DESKTOP_PENDING_IP_CAP) {
    throw new HttpError(429, "ENROLL_CAPACITY", "too many pending enrollments from this IP");
  }
  const id = randomUUID();
  const expires = new Date(Date.now() + DESKTOP_ENROLL_TTL_MS);
  await query(
    `INSERT INTO desktop_enrollments(id, app_id, public_name, platform, pkce_challenge, expires_at, client_ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7::inet,$8)`,
    [id, DESKTOP_APP_ID, public_name, platform, pkce_challenge, expires, ctx.clientIp, ctx.userAgent],
    overrides.runner,
  );
  const baseAuthUrl = `${publicOrigin(deps)}/desktop/enroll?enrollment_id=${id}`;
  const trimmedPublicName = public_name.trim();
  const auth_url = trimmedPublicName
    ? `${baseAuthUrl}&public_name=${encodeURIComponent(trimmedPublicName)}`
    : baseAuthUrl;
  sendJson(res, 200, { enrollment_id: id, auth_url, expires_at: expires.toISOString() });
}

async function loadUser(deps: CommercialHttpDeps, req: IncomingMessage): Promise<{ uid: number; role: string }> {
  const token = getBearerToken(req);
  const claims = token ? verifyCommercialJwtSync(token, deps.jwtSecret) : null;
  if (!claims) throw new HttpError(401, "UNAUTHORIZED", "login required");
  const pool = getPool();
  const verified = await requireActiveAccountVerifyDb(claims.sub, ["user", "admin"], pool);
  if (!verified) throw new HttpError(403, "DESKTOP_NOT_ENTITLED", "not entitled");
  return { uid: Number(verified.id), role: verified.role };
}

async function requireDeviceCapacity(uid: number, runner: Pool | PoolClient = getPool()): Promise<void> {
  const live = await runner.query<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM desktop_devices WHERE user_id = $1 AND revoked_at IS NULL",
    [uid],
  );
  if (live.rows[0]!.n >= DEVICE_LIMIT) throw new HttpError(409, "DEVICE_LIMIT", "desktop device limit reached");
}

export async function handleDesktopEnrollConfirm(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  await requireNotKilled(flags);
  const user = await loadUser(deps, req);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.enrollConfirmIp, ctx.clientIp);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.enrollConfirmUid, `u:${user.uid}`);
  if (!isDesktopEntitled(user.uid, user.role, flags.allowlist)) {
    throw new HttpError(403, "DESKTOP_NOT_ENTITLED", "not entitled");
  }
  const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
  const enrollment_id = typeof body.enrollment_id === "string" ? body.enrollment_id : "";
  if (!enrollment_id) throw new HttpError(400, "INVALID_ENROLLMENT", "enrollment_id required");
  await requireDeviceCapacity(user.uid);
  const code = randomBytes(32).toString("hex");
  const codeHash = createHash("sha256").update(code, "utf8").digest();
  const upd = await query<{ id: string; platform: DesktopPlatform }>(
    `UPDATE desktop_enrollments
        SET user_id = $2, code_hash = $3, updated_at = NOW()
      WHERE id = $1 AND consumed_at IS NULL AND expires_at > NOW()
        AND (user_id IS NULL OR user_id = $2)
      RETURNING id::text AS id, platform`,
    [enrollment_id, user.uid, codeHash],
  );
  if (upd.rowCount === 0) throw new HttpError(409, "ENROLL_INVALID", "enrollment not pending");
  await audit(query, {
    event: "enroll_confirm",
    userId: user.uid,
    enrollmentId: enrollment_id,
    ip: ctx.clientIp,
    userAgent: ctx.userAgent,
  });
  const platform = upd.rows[0]!.platform;
  const deep_link = `openclaude://enroll/callback?enrollment_id=${enrollment_id}&code=${code}`;
  sendJson(res, 200, {
    enrollment_id,
    code,
    deep_link: platform === "sim" ? null : deep_link,
  });
}

async function lookupIssuedByHost(): Promise<string | null> {
  const envId = process.env.COMPUTE_POOL_SELF_HOST_UUID?.trim();
  if (envId) return envId;
  const r = await query<{ id: string }>(`SELECT id::text AS id FROM compute_hosts WHERE name = 'self' LIMIT 1`);
  return r.rows[0]?.id ?? null;
}

export async function handleDesktopEnrollFinish(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  await requireNotKilled(flags);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.enrollFinishIp, ctx.clientIp);
  const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
  const enrollment_id = typeof body.enrollment_id === "string" ? body.enrollment_id : "";
  const code = typeof body.code === "string" ? body.code : "";
  const pkce_verifier = typeof body.pkce_verifier === "string" ? body.pkce_verifier : "";
  if (!enrollment_id || !code || !pkce_verifier) {
    throw new HttpError(400, "INVALID_FINISH", "enrollment_id, code, pkce_verifier required");
  }
  const issuedBy = await lookupIssuedByHost();
  let finishedUid: number | undefined;
  const result = await tx(async (client) => {
    const sel = await client.query<{
      id: string;
      pkce_challenge: string;
      code_hash: Buffer | null;
      user_id: string | null;
      consumed_at: Date | null;
      expires_at: Date;
      platform: DesktopPlatform;
      public_name: string;
    }>(
      `SELECT id::text AS id, pkce_challenge, code_hash, user_id::text AS user_id,
              consumed_at, expires_at, platform, public_name
         FROM desktop_enrollments
        WHERE id = $1
        FOR UPDATE`,
      [enrollment_id],
    );
    const row = sel.rows[0];
    if (!row) throw new HttpError(404, "ENROLL_NOT_FOUND", "enrollment not found");
    if (row.consumed_at) throw new HttpError(409, "ENROLL_CONSUMED", "enrollment already consumed");
    if (row.expires_at.getTime() <= Date.now()) throw new HttpError(409, "ENROLL_EXPIRED", "enrollment expired");
    if (!row.user_id || !row.code_hash) throw new HttpError(409, "ENROLL_NOT_CONFIRMED", "enrollment not confirmed");
    const challenge = await pkceChallengeS256(pkce_verifier);
    if (challenge !== row.pkce_challenge) throw new HttpError(401, "PKCE_MISMATCH", "pkce verifier mismatch");
    const codeHash = createHash("sha256").update(code, "utf8").digest();
    if (!compareHash(codeHash, row.code_hash)) throw new HttpError(401, "CODE_MISMATCH", "authorization code mismatch");
    const uid = Number(row.user_id);
    // Enrollment locks only serialize callbacks for one code. Distinct machines
    // can race for the last place; lock the account then take a fresh snapshot.
    const account = await client.query<{ role: string }>(
      "SELECT role FROM users WHERE id = $1 AND status = 'active' AND role IN ('admin','user') FOR NO KEY UPDATE", [uid],
    );
    const current = account.rows[0];
    if (!current || !isDesktopEntitled(uid, current.role, flags.allowlist)) {
      throw new HttpError(403, "DESKTOP_NOT_ENTITLED", "not entitled");
    }
    if (row.expires_at.getTime() <= Date.now()) throw new HttpError(409, "ENROLL_EXPIRED", "enrollment expired");
    if (!isSimEnrollAllowed(row.platform)) throw new HttpError(400, "INVALID_PLATFORM", "sim enroll disabled");
    await requireDeviceCapacity(uid, client);
    const deviceId = randomUUID();
    const credentialSecret = randomSecretHex();
    const credentialBytes = Buffer.from(credentialSecret, "hex");
    if (isAllZero(credentialBytes)) throw new HttpError(500, "INTERNAL", "credential generation failed");
    const credentialHash = hashSecret(credentialSecret);
    if (isAllZero(credentialHash)) throw new HttpError(500, "INTERNAL", "credential generation failed");
    const placeholderSecret = randomSecretHex();
    const issued = await issueDeviceCertificate(deviceId);
    const channel = getRuntimeChannel();
    const ins = await client.query<{ id: string }>(
      `INSERT INTO agent_containers(
         user_id, host_uuid, bound_ip, secret_hash, state, port, image,
         runtime_channel, runtime_kind, issued_by_host_uuid, last_ws_activity, created_at, updated_at
       ) VALUES (
         $1, NULL, NULL, $2, 'active', $3, $4, $5, 'desktop', $6::uuid, NOW(), NOW(), NOW()
       ) RETURNING id::text AS id`,
      [
        uid,
        hashSecret(placeholderSecret),
        OPENCLAUDE_CONTAINER_GATEWAY_PORT,
        "desktop-gateway",
        channel,
        issuedBy && /^[0-9a-f-]{36}$/i.test(issuedBy) ? issuedBy : null,
      ],
    );
    const containerId = Number(ins.rows[0]!.id);
    await client.query(
      `INSERT INTO desktop_devices(
         id, user_id, container_id, enrollment_id, credential_hash, public_name, platform, app_id,
         tls_client_fp, cert_serial, cert_expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        deviceId,
        uid,
        containerId,
        enrollment_id,
        credentialHash,
        row.public_name,
        row.platform,
        DESKTOP_APP_ID,
        issued.tlsClientFp,
        issued.serial,
        issued.certExpiresAt,
      ],
    );
    const cas = await client.query(
      `UPDATE desktop_enrollments
          SET consumed_at = NOW(), container_id = $2, device_id = $3::uuid, updated_at = NOW()
        WHERE id = $1 AND consumed_at IS NULL
        RETURNING id`,
      [enrollment_id, containerId, deviceId],
    );
    if ((cas.rowCount ?? 0) === 0) throw new HttpError(409, "ENROLL_CONSUMED", "enrollment already consumed");
    await audit(client, {
      event: "enroll_finish",
      userId: uid,
      deviceId,
      enrollmentId: enrollment_id,
      containerId,
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
    });
    finishedUid = uid;
    return {
      deviceId,
      containerId,
      device_credential: `oc-dv.${deviceId}.${credentialSecret}`,
      device_cert: issued.certPem,
      device_key: issued.keyPem,
    };
  });
  if (finishedUid !== undefined) invalidateDesktopRowMiss(finishedUid);
  sendJson(res, 200, result);
}

async function loadLiveDeviceByCredential(raw: string): Promise<{
  deviceId: string;
  userId: number;
  containerId: number;
  tlsClientFp: Buffer;
}> {
  const { deviceId, secret } = parseDeviceCredential(raw);
  const r = await query<{
    id: string;
    user_id: string;
    container_id: string;
    credential_hash: Buffer;
    tls_client_fp: Buffer;
    revoked_at: Date | null;
  }>(
    `SELECT id::text AS id, user_id::text AS user_id, container_id::text AS container_id,
            credential_hash, tls_client_fp, revoked_at
       FROM desktop_devices WHERE id = $1 LIMIT 1`,
    [deviceId],
  );
  const row = r.rows[0];
  if (!row || row.revoked_at) throw new HttpError(401, "UNAUTHORIZED", "invalid device credential");
  if (!compareHash(hashSecret(secret), row.credential_hash)) {
    throw new HttpError(401, "UNAUTHORIZED", "invalid device credential");
  }
  return {
    deviceId: row.id,
    userId: Number(row.user_id),
    containerId: Number(row.container_id),
    tlsClientFp: row.tls_client_fp,
  };
}

function requireTls(req: IncomingMessage, deps: CommercialHttpDeps, expectedFp: Buffer): DesktopIdentityTlsCtx {
  const tls = (deps as CommercialHttpDeps & { desktopPeerCert?: Parameters<typeof extractDesktopTlsContext>[1] })
    .desktopPeerCert
    ? extractDesktopTlsContext(req, { peerCert: (deps as { desktopPeerCert: NonNullable<Parameters<typeof extractDesktopTlsContext>[1]>["peerCert"] }).desktopPeerCert })
    : extractDesktopTlsContext(req);
  if (!tls) throw new HttpError(401, "UNAUTHORIZED", "device mTLS required");
  if (!compareHash(tls.deviceCertFp, expectedFp)) {
    throw new HttpError(401, "UNAUTHORIZED", "device mTLS required");
  }
  return tls;
}

export async function handleDesktopTokenMint(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  await requireNotKilled(flags);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.tokenIp, ctx.clientIp);
  const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
  const cred = typeof body.device_credential === "string" ? body.device_credential : (req.headers.authorization ?? "");
  const device = await loadLiveDeviceByCredential(cred);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.tokenUid, `u:${device.userId}`);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.tokenDevice, `d:${device.deviceId}`);
  const tls = requireTls(req, deps, device.tlsClientFp);
  if (!tls.deviceSpiffe.endsWith(device.deviceId)) {
    await audit(query, {
      event: "token_device_mismatch",
      userId: device.userId,
      deviceId: device.deviceId,
      containerId: device.containerId,
      extra: { reason: "spiffe" },
    });
    throw new HttpError(401, "UNAUTHORIZED", "device mTLS required");
  }
  const token = await rotateContainerSecret(device.containerId, device.userId, device.deviceId, ctx, deps, "token_mint");
  sendJson(res, 200, token);
}

export async function handleDesktopTokenRefresh(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  await requireNotKilled(flags);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.tokenIp, ctx.clientIp);
  const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
  const cred = typeof body.device_credential === "string" ? body.device_credential : "";
  const ocV3 = typeof body.token === "string" ? body.token : (req.headers.authorization ?? "");
  const device = await loadLiveDeviceByCredential(cred);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.tokenUid, `u:${device.userId}`);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.tokenDevice, `d:${device.deviceId}`);
  requireTls(req, deps, device.tlsClientFp);
  const repo = createPgDesktopIdentityRepo();
  await verifyDesktopIdentity(repo, { tls: true, deviceCertFp: device.tlsClientFp, deviceSpiffe: `spiffe://openclaude/desktop-device/${device.deviceId}` }, ocV3);
  const presented = hashSecret(parseContainerToken(ocV3).secret);
  const token = await rotateContainerSecret(device.containerId, device.userId, device.deviceId, ctx, deps, "token_refresh", presented);
  sendJson(res, 200, token);
}

export type DesktopTokenRotateKind = "token_mint" | "token_refresh";

async function rotateContainerSecret(
  containerId: number,
  userId: number,
  deviceId: string,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  kind: DesktopTokenRotateKind = "token_mint",
  expectedSecretHash?: Buffer,
): Promise<{ token: string; expires_in: number; container_id: number; generation: number }> {
  const secret = randomSecretHex();
  const expires = new Date(Date.now() + DESKTOP_TOKEN_TTL_SEC * 1000);
  let fenceGeneration = 0;
  let newGeneration = 1;
  await tx(async (client) => {
    const locked = await client.query<{
      secret_hash: Buffer | null;
      session_secret_generation: number | null;
    }>(
      `SELECT secret_hash, COALESCE(session_secret_generation, 0)::int AS session_secret_generation
         FROM agent_containers
        WHERE id = $1 AND runtime_kind = 'desktop' AND state = 'active'
        FOR UPDATE`,
      [containerId],
    );
    const row = locked.rows[0];
    if (!row) throw new HttpError(401, "UNAUTHORIZED", "invalid device credential");
    if (expectedSecretHash && (!row.secret_hash || !compareHash(expectedSecretHash, row.secret_hash))) {
      throw new HttpError(409, "TOKEN_ROTATED", "token already rotated");
    }
    const oldGen = Number(row.session_secret_generation ?? 0);
    const upd = await client.query<{ session_secret_generation: number }>(
      `UPDATE agent_containers
          SET secret_hash = $2,
              session_secret_expires_at = $3,
              session_secret_generation = $4,
              updated_at = NOW()
        WHERE id = $1
          AND runtime_kind = 'desktop'
          AND state = 'active'
          AND COALESCE(session_secret_generation, 0) = $5
          AND ($6::bytea IS NULL OR secret_hash = $6)
        RETURNING session_secret_generation`,
      [containerId, hashSecret(secret), expires, oldGen + 1, oldGen, expectedSecretHash ?? null],
    );
    if ((upd.rowCount ?? 0) === 0) {
      throw new HttpError(409, "TOKEN_ROTATED", "token already rotated");
    }
    fenceGeneration = oldGen;
    newGeneration = Number(upd.rows[0]?.session_secret_generation ?? oldGen + 1);
    await client.query(`UPDATE desktop_devices SET last_token_at = NOW(), updated_at = NOW() WHERE id = $1`, [deviceId]);
    await audit(client, {
      event: kind,
      userId,
      deviceId,
      containerId,
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
    });
  });
  const registry: DesktopTunnelRegistry = (deps as CommercialHttpDeps & { desktopTunnelRegistry?: DesktopTunnelRegistry }).desktopTunnelRegistry
    ?? getDesktopTunnelRegistry();
  registry.drop(containerId, "token_rotated", fenceGeneration);
  return {
    token: `oc-v3.${containerId}.${secret}`,
    expires_in: DESKTOP_TOKEN_TTL_SEC,
    container_id: containerId,
    generation: newGeneration,
  };
}

export async function handleDesktopRevoke(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  const user = await loadUser(deps, req);
  const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
  const deviceId = requestedDevice(body);
  const row = await query<{
    id: string;
    user_id: string;
    container_id: string;
  }>(
    `SELECT id::text AS id, user_id::text AS user_id, container_id::text AS container_id
       FROM desktop_devices
      WHERE user_id = $1 AND revoked_at IS NULL
        AND ($2::uuid IS NULL OR id = $2::uuid)
      LIMIT 2`,
    [user.uid, deviceId],
  );
  if (row.rows.length > 1) throw new HttpError(409, "DEVICE_REQUIRED", "choose a device to revoke");
  if (!row.rows[0]) throw new HttpError(404, "NOT_FOUND", "no live device");
  const d = row.rows[0];
  if (user.role !== "admin" && Number(d.user_id) !== user.uid) {
    throw new HttpError(403, "FORBIDDEN", "not entitled");
  }
  await tx(async (client) => {
    await bumpAuthzEpoch(client, "user", d.user_id);
    await client.query(
      `UPDATE desktop_devices SET revoked_at = NOW(), revoke_reason = 'user_revoke', updated_at = NOW() WHERE id = $1`,
      [d.id],
    );
    await client.query(
      `UPDATE agent_containers SET state = 'vanished', updated_at = NOW()
        WHERE id = $1 AND runtime_kind = 'desktop'`,
      [d.container_id],
    );
    await recordRevokedActionScope(client, {
      scopeKey: `device:${d.id}`,
      reason: "desktop_user_revoke",
      actorId: String(user.uid),
    });
    await audit(client, {
      event: "device_revoke",
      userId: Number(d.user_id),
      deviceId: d.id,
      containerId: Number(d.container_id),
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
    });
  });
  const registry: DesktopTunnelRegistry = (deps as CommercialHttpDeps & { desktopTunnelRegistry?: DesktopTunnelRegistry }).desktopTunnelRegistry
    ?? getDesktopTunnelRegistry();
  invalidateDesktopRowMiss(Number(d.user_id));
  registry.drop(Number(d.container_id), "revoked");
  sendJson(res, 200, { revoked: true, device_id: d.id });
}

function toIsoOrNull(val: Date | string | null | undefined): string | null {
  if (val == null) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

export async function handleDesktopDevicesList(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: DesktopEnrollHandlerOverrides = {},
): Promise<void> {
  const user = await (overrides.loadUser ?? loadUser)(deps, req);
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
  }>(
    `SELECT d.id::text AS id, d.container_id::text AS container_id,
            d.public_name, d.platform, COALESCE(d.routing_mode, 'desktop') AS routing_mode,
            d.cert_expires_at, d.last_enrolled_at, d.last_seen_at,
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
      };
    }),
  );

  const activeRoutingMode: "desktop" | "cloud" =
    !flags.killSwitch && devices.some((d) => d.routing_mode === "desktop") ? "desktop" : "cloud";

  sendJson(res, 200, {
    local_mode_available: true,
    ...(native ? { native_local: { version: 1, account: String(user.uid), state: native[0], device_id: currentId } } : {}),
    device_limit: DEVICE_LIMIT,
    kill_switch: flags.killSwitch,
    active_routing_mode: activeRoutingMode,
    remote_pool_only: true,
    devices,
  });
}

function requestedDevice(body: Record<string, unknown>): string | null {
  if (!Object.hasOwn(body, "device_id")) return null;
  if (typeof body.device_id !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.device_id)) {
    throw new HttpError(400, "VALIDATION", "invalid device_id");
  }
  return body.device_id.toLowerCase();
}

export async function handleDesktopRename(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: DesktopEnrollHandlerOverrides = {},
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  const user = await (overrides.loadUser ?? loadUser)(deps, req);
  const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
  const deviceId = requestedDevice(body);
  const name = typeof body.public_name === "string" ? body.public_name.trim() : "";
  if (!deviceId || !name || name.length > 64 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) {
    throw new HttpError(400, "VALIDATION", "invalid desktop name or device_id");
  }
  const result = await query<{ id: string; public_name: string }>(
    'UPDATE desktop_devices SET public_name = $1, updated_at = NOW() WHERE user_id = $2 AND id = $3::uuid AND revoked_at IS NULL RETURNING id::text AS id, public_name',
    [name, user.uid, deviceId],
    overrides.runner,
  );
  const device = result.rows[0];
  if (!device) throw new HttpError(404, "NO_LIVE_DEVICE", "device not found");
  sendJson(res, 200, { device_id: device.id, public_name: device.public_name });
}

export async function handleDesktopRoutingMode(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: DesktopEnrollHandlerOverrides = {},
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  const user = await (overrides.loadUser ?? loadUser)(deps, req);
  const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
  const mode = body.mode;
  if (mode !== "desktop" && mode !== "cloud") {
    throw new HttpError(400, "VALIDATION", "mode must be 'desktop' or 'cloud'");
  }

  const deviceId = requestedDevice(body);
  // Legacy clients omit device_id. Only a singleton is unambiguous. Resolve
  // and update in one statement, never switch every device and drop only one.
  const updated = await query<{ id: string; container_id: string }>(
    `UPDATE desktop_devices
        SET routing_mode = $1, updated_at = NOW()
      WHERE user_id = $2 AND revoked_at IS NULL
        AND (id = $3::uuid OR ($3::uuid IS NULL AND
          (SELECT count(*) FROM desktop_devices WHERE user_id = $2 AND revoked_at IS NULL) = 1))
     RETURNING id::text AS id, container_id::text AS container_id`,
    [mode, user.uid, deviceId],
    overrides.runner,
  );
  const device = updated.rows[0];
  invalidateDesktopRowMiss(user.uid);
  if (!device) {
    if (deviceId) throw new HttpError(404, "NO_LIVE_DEVICE", "device not found");
    const live = await query<{ id: string }>(
      "SELECT id::text AS id FROM desktop_devices WHERE user_id = $1 AND revoked_at IS NULL LIMIT 2",
      [user.uid], overrides.runner,
    );
    if (live.rows.length) throw new HttpError(409, "DEVICE_REQUIRED", "choose a device to change");
    if (mode === "cloud") {
      sendJson(res, 200, { ok: true, mode: "cloud", has_device: false });
      return;
    }
    throw new HttpError(404, "NO_LIVE_DEVICE", "no live desktop device bound");
  }

  if (mode === "cloud") {
    const registry: DesktopTunnelRegistry =
      (deps as CommercialHttpDeps & { desktopTunnelRegistry?: DesktopTunnelRegistry }).desktopTunnelRegistry ??
      getDesktopTunnelRegistry();
    const cid = Number(device.container_id);
    if (Number.isInteger(cid) && cid > 0) {
      registry.drop(cid, "routing_cloud");
    }
  }

  sendJson(res, 200, {
    ok: true,
    mode,
    has_device: true,
    device_id: device.id,
  });
}

export async function sweepExpiredEnrollments(pool: Pool = getPool()): Promise<number> {
  const flags = await getDesktopFlagSnapshot();
  if (!flags.envEnabled) return 0;
  const expired = await pool.query<{ id: string; user_id: string | null }>(
    `SELECT id::text AS id, user_id::text AS user_id
       FROM desktop_enrollments
      WHERE consumed_at IS NULL AND expires_at < NOW()
      LIMIT 500`,
  );
  for (const row of expired.rows) {
    if (row.user_id) {
      try {
        await audit(query, { event: "enroll_expire", userId: Number(row.user_id), enrollmentId: row.id });
      } catch { /* best-effort */ }
    }
    await pool.query(`DELETE FROM desktop_enrollments WHERE id = $1 AND consumed_at IS NULL`, [row.id]);
  }
  return expired.rows.length;
}

let sweepTimer: ReturnType<typeof setInterval> | null = null;

export function startDesktopEnrollmentSweep(opts?: { intervalMs?: number }): { stop: () => void } {
  const intervalMs = opts?.intervalMs ?? 60_000;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = setInterval(() => {
    void sweepExpiredEnrollments().catch(() => {});
  }, intervalMs);
  sweepTimer.unref?.();
  return {
    stop() {
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
    },
  };
}

