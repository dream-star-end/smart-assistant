/**
 * Desktop enrollment + token lifecycle (design v2 §3).
 */

import { desktopSelfHostUuid } from "../configRegistry/desktopNetwork.js";
import { configuredPublicOrigin } from "../configRegistry/publicOrigins.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLimitRegistry, type LimitOnHit, type LimitTier } from "@openclaude/kernel";
import { rootLogger } from "../logging/logger.js";
import type { Pool, PoolClient } from "pg";
import { pkceChallengeS256 } from "../connectors/pkce.js";
import { compareHash, hashSecret, parseContainerToken } from "../auth/containerIdentity.js";
import { verifyDesktopIdentity, type DesktopIdentityRepo, type DesktopIdentityTlsCtx } from "../auth/desktopIdentity.js";
import { bumpAuthzEpoch, recordRevokedActionScope } from "../auth/revocationEpochs.js";
import { query, tx } from "../db/queries.js";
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
} from "../desktop/flags.js";
import { extractDesktopTlsContext } from "../desktop/tlsContext.js";
import { getDesktopTunnelRegistry, type DesktopTunnelRegistry } from "../ws/desktopTunnelRegistry.js";
import { invalidateDesktopRowMiss } from "../desktop/desktopRowCache.js";
import { OPENCLAUDE_CONTAINER_GATEWAY_PORT } from "@openclaude/protocol";
import { HttpError, readJsonBody, sendJson } from "./util.js";
import { enforceRateLimit, type CommercialHttpDeps, type RequestContext } from "./handlers.js";
import {
  DESKTOP_PLATFORMS,
  DESKTOP_RATE_LIMITS,
  type DesktopEnrollHandlerOverrides,
  type DesktopPlatform,
  buildPgDesktopIdentityRepo,
  desktopDeviceLimit,
  handleDesktopDevicesListImpl,
  isAllZero,
  loadDesktopUser,
  parseDeviceCredential,
  requestedDevice,
  requireAssembled,
  requireNotKilled,
} from "./desktopEnrollHelpers.js";
import { DESKTOP_ROUTE_CONTRACT_VERSION } from "./desktopInternalDispatch.js";

const _lim = createLimitRegistry();
const reg = (
  id: string,
  value: number,
  unit: string,
  rationale: string,
  tier: LimitTier = "L1_protocol",
  onHit: LimitOnHit = "fail_loud",
) => {
  _lim.register({ id, domain: "commercial.http_desktop_enroll", tier, unit, rationale, onHit, owner: "commercial-desktop", value });
  return _lim.resolve(id);
};

export const DEVICE_CERT_RENEW_WINDOW_MS = reg(
  "commercial.http_desktop_enroll.device_cert_renew_window_ms",
  30 * 24 * 60 * 60 * 1000,
  "ms",
  "Smoothly renew desktop device certificate when remaining validity drops below 30 days",
);

export function normalizeEnrollPlatform(raw: unknown): DesktopPlatform | undefined {
  if (typeof raw !== "string") return undefined;
  const candidate = raw === "linux" ? "sim" : raw;
  return DESKTOP_PLATFORMS.find((value) => value === candidate);
}

export function handleDesktopDevicesList(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: DesktopEnrollHandlerOverrides = {},
): Promise<void> {
  return handleDesktopDevicesListImpl(req, res, ctx, deps, () =>
    (deps as CommercialHttpDeps & { desktopTunnelRegistry?: DesktopTunnelRegistry }).desktopTunnelRegistry ??
    getDesktopTunnelRegistry(), overrides);
}

export {
  DESKTOP_RATE_LIMITS,
  type DesktopEnrollHandlerOverrides,
  parseDeviceCredential,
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
  return buildPgDesktopIdentityRepo((args) => audit(query, args));
}

function publicOrigin(deps: CommercialHttpDeps): string {
  const base = deps.verifyEmailUrlBase ?? configuredPublicOrigin();
  try {
    if (base) return new URL(base).origin;
  } catch { /* ignore */ }
  return "https://claudeai.chat";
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
  const platform = normalizeEnrollPlatform(body.platform);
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

async function requireDeviceCapacity(uid: number, runner: Pool | PoolClient = getPool()): Promise<void> {
  const live = await runner.query<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM desktop_devices WHERE user_id = $1 AND revoked_at IS NULL",
    [uid],
  );
  if (live.rows[0]!.n >= (await desktopDeviceLimit(runner))) {
    throw new HttpError(409, "DEVICE_LIMIT", "desktop device limit reached");
  }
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
  const user = await loadDesktopUser(deps, req);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.enrollConfirmIp, ctx.clientIp);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.enrollConfirmUid, `u:${user.uid}`);
  if (!isDesktopEntitled(user.uid, user.role, flags.allowlist, flags.allowAll)) {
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
  const envId = desktopSelfHostUuid();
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
    if (!current || !isDesktopEntitled(uid, current.role, flags.allowlist, flags.allowAll)) {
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

interface LiveDesktopDeviceCredential {
  deviceId: string;
  userId: number;
  containerId: number;
  tlsClientFp: Buffer;
  certExpiresAt: Date | null;
  userRole: string;
}

function registryFromDeps(deps: CommercialHttpDeps): DesktopTunnelRegistry {
  return (
    (deps as CommercialHttpDeps & { desktopTunnelRegistry?: DesktopTunnelRegistry }).desktopTunnelRegistry ??
    getDesktopTunnelRegistry()
  );
}

async function loadLiveDeviceByCredential(
  raw: string,
  registry: DesktopTunnelRegistry,
): Promise<LiveDesktopDeviceCredential> {
  const { deviceId, secret } = parseDeviceCredential(raw);
  const r = await query<{
    id: string;
    user_id: string;
    container_id: string;
    credential_hash: Buffer;
    tls_client_fp: Buffer;
    revoked_at: Date | null;
    cert_expires_at: Date | string | null;
    user_status: string | null;
    user_role: string | null;
  }>(
    `SELECT d.id::text AS id, d.user_id::text AS user_id, d.container_id::text AS container_id,
            d.credential_hash, d.tls_client_fp, d.revoked_at, d.cert_expires_at,
            u.status AS user_status, u.role AS user_role
       FROM desktop_devices d
       JOIN users u ON u.id = d.user_id
      WHERE d.id = $1
      LIMIT 1`,
    [deviceId],
  );
  const row = r.rows[0];
  if (!row || row.revoked_at) throw new HttpError(401, "UNAUTHORIZED", "invalid device credential");
  if (!compareHash(hashSecret(secret), row.credential_hash)) {
    throw new HttpError(401, "UNAUTHORIZED", "invalid device credential");
  }
  const userId = Number(row.user_id);
  const containerId = Number(row.container_id);
  if (row.user_status !== "active" || (row.user_role !== "admin" && row.user_role !== "user")) {
    registry.drop(containerId, "user_disabled");
    try {
      await audit(query, {
        event: "token_user_disabled",
        userId,
        deviceId: row.id,
        containerId,
        extra: { status: row.user_status ?? "unknown" },
      });
    } catch {
      /* ignore: audit insert is best-effort on disabled account rejection */
    }
    throw new HttpError(403, "ACCOUNT_DISABLED", "account is not active");
  }
  const certExpiresAt =
    row.cert_expires_at instanceof Date
      ? row.cert_expires_at
      : row.cert_expires_at
        ? new Date(row.cert_expires_at)
        : null;
  if (certExpiresAt && !Number.isNaN(certExpiresAt.getTime()) && certExpiresAt.getTime() <= Date.now()) {
    registry.drop(containerId, "cert_expired");
    throw new HttpError(401, "CERT_EXPIRED", "device certificate expired");
  }
  return {
    deviceId: row.id,
    userId,
    containerId,
    tlsClientFp: row.tls_client_fp,
    certExpiresAt: certExpiresAt && !Number.isNaN(certExpiresAt.getTime()) ? certExpiresAt : null,
    userRole: row.user_role,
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
  const device = await loadLiveDeviceByCredential(cred, registryFromDeps(deps));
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
  const renewCert = body.supports_cert_renewal === true || body.renew_cert === true;
  const token = await rotateContainerSecret(
    device.containerId,
    device.userId,
    device.deviceId,
    ctx,
    deps,
    "token_mint",
    undefined,
    { renewCert, certExpiresAt: device.certExpiresAt },
  );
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
  const device = await loadLiveDeviceByCredential(cred, registryFromDeps(deps));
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
  const repo = createPgDesktopIdentityRepo();
  await verifyDesktopIdentity(repo, { tls: true, deviceCertFp: device.tlsClientFp, deviceSpiffe: `spiffe://openclaude/desktop-device/${device.deviceId}` }, ocV3);
  const presented = hashSecret(parseContainerToken(ocV3).secret);
  const renewCert = body.supports_cert_renewal === true || body.renew_cert === true;
  const token = await rotateContainerSecret(
    device.containerId,
    device.userId,
    device.deviceId,
    ctx,
    deps,
    "token_refresh",
    presented,
    { renewCert, certExpiresAt: device.certExpiresAt },
  );
  sendJson(res, 200, token);
}

export async function handleDesktopCertRenew(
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
  const device = await loadLiveDeviceByCredential(cred, registryFromDeps(deps));
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.tokenUid, `u:${device.userId}`);
  await enforceRateLimit(deps, DESKTOP_RATE_LIMITS.tokenDevice, `d:${device.deviceId}`);
  const tls = requireTls(req, deps, device.tlsClientFp);
  if (!tls.deviceSpiffe.endsWith(device.deviceId)) {
    throw new HttpError(401, "UNAUTHORIZED", "device mTLS required");
  }
  const issued = await issueDeviceCertificate(device.deviceId);
  await tx(async (client) => {
    const upd = await client.query(
      `UPDATE desktop_devices
          SET tls_client_fp = $2,
              cert_serial = $3,
              cert_expires_at = $4,
              updated_at = NOW()
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING id`,
      [device.deviceId, issued.tlsClientFp, issued.serial, issued.certExpiresAt],
    );
    if ((upd.rowCount ?? 0) === 0) {
      throw new HttpError(401, "UNAUTHORIZED", "invalid device credential");
    }
    await audit(client, {
      event: "device_cert_renewed",
      userId: device.userId,
      deviceId: device.deviceId,
      containerId: device.containerId,
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
      extra: { cert_expires_at: issued.certExpiresAt.toISOString() },
    });
  });
  sendJson(res, 200, {
    device_id: device.deviceId,
    device_cert: issued.certPem,
    device_key: issued.keyPem,
    cert_expires_at: issued.certExpiresAt.toISOString(),
    cert_renewed: true,
  });
}

export type DesktopTokenRotateKind = "token_mint" | "token_refresh";

interface RotateContainerSecretResult {
  token: string;
  expires_in: number;
  container_id: number;
  /**
   * Authenticated desktop owner.  The desktop gateway uses this only as its
   * process-local OC_USER_ID identity when consuming model-authority frames;
   * it is not a credential and is safe to return alongside container_id.
   */
  user_id: number;
  generation: number;
  session_kept_alive?: boolean;
  cert_expires_at?: string;
  cert_renewal_recommended?: boolean;
  cert_renewed?: boolean;
  device_cert?: string;
  device_key?: string;
}

async function rotateContainerSecret(
  containerId: number,
  userId: number,
  deviceId: string,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  kind: DesktopTokenRotateKind = "token_mint",
  expectedSecretHash?: Buffer,
  options?: { renewCert?: boolean; certExpiresAt?: Date | null; certRenewWindowMs?: number },
): Promise<RotateContainerSecretResult> {
  const secret = randomSecretHex();
  const expires = new Date(Date.now() + DESKTOP_TOKEN_TTL_SEC * 1000);
  const renewWindowMs = options?.certRenewWindowMs ?? DEVICE_CERT_RENEW_WINDOW_MS;
  const certExpiringSoon =
    options?.certExpiresAt != null &&
    options.certExpiresAt.getTime() - Date.now() < renewWindowMs;
  const renewedCert = options?.renewCert && certExpiringSoon
    ? await issueDeviceCertificate(deviceId)
    : null;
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
    if (renewedCert) {
      await client.query(
        `UPDATE desktop_devices
            SET tls_client_fp = $2,
                cert_serial = $3,
                cert_expires_at = $4,
                last_token_at = NOW(),
                updated_at = NOW()
          WHERE id = $1 AND revoked_at IS NULL`,
        [deviceId, renewedCert.tlsClientFp, renewedCert.serial, renewedCert.certExpiresAt],
      );
      await audit(client, {
        event: "device_cert_renewed",
        userId,
        deviceId,
        containerId,
        ip: ctx.clientIp,
        userAgent: ctx.userAgent,
        extra: { via: kind, cert_expires_at: renewedCert.certExpiresAt.toISOString() },
      });
    } else {
      await client.query(`UPDATE desktop_devices SET last_token_at = NOW(), updated_at = NOW() WHERE id = $1`, [deviceId]);
    }
    await audit(client, {
      event: kind,
      userId,
      deviceId,
      containerId,
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
    });
  });
  const registry = registryFromDeps(deps);
  let sessionKeptAlive: boolean | undefined;
  if (kind === "token_refresh") {
    // Routine 50-minute token refresh keeps healthy in-flight streams alive by
    // advancing the attached slot generation/expiry/fence in place instead of
    // dropping the tunnel. Revoke/killSwitch/token_mint still drop immediately.
    sessionKeptAlive =
      typeof registry.refreshSession === "function"
        ? registry.refreshSession(containerId, {
            generation: newGeneration,
            expiresAt: expires,
            fenceGeneration,
          })
        : false;
  } else {
    registry.drop(containerId, "token_rotated", fenceGeneration);
  }
  const effectiveCertExpiresAt = renewedCert?.certExpiresAt ?? options?.certExpiresAt ?? null;
  return {
    token: `oc-v3.${containerId}.${secret}`,
    expires_in: DESKTOP_TOKEN_TTL_SEC,
    container_id: containerId,
    user_id: userId,
    generation: newGeneration,
    ...(sessionKeptAlive !== undefined ? { session_kept_alive: sessionKeptAlive } : {}),
    ...(effectiveCertExpiresAt ? { cert_expires_at: effectiveCertExpiresAt.toISOString() } : {}),
    ...(certExpiringSoon && !renewedCert ? { cert_renewal_recommended: true } : {}),
    ...(renewedCert
      ? {
          cert_renewed: true,
          device_cert: renewedCert.certPem,
          device_key: renewedCert.keyPem,
        }
      : {}),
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
  const user = await loadDesktopUser(deps, req);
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

export async function handleDesktopRename(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: DesktopEnrollHandlerOverrides = {},
): Promise<void> {
  const flags = await getDesktopFlagSnapshot();
  await requireAssembled(flags);
  const user = await (overrides.loadUser ?? loadDesktopUser)(deps, req);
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
  const user = await (overrides.loadUser ?? loadDesktopUser)(deps, req);
  const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
  const mode = body.mode;
  if (mode !== "desktop" && mode !== "cloud") {
    throw new HttpError(400, "VALIDATION", "mode must be 'desktop' or 'cloud'");
  }

  // New desktop agents negotiate before changing the route. A legacy client
  // may omit the version; returning to cloud must always remain possible.
  const negotiating = mode === "desktop" && body.route_contract !== undefined;
  if (negotiating && body.route_contract !== DESKTOP_ROUTE_CONTRACT_VERSION) {
    throw new HttpError(409, "DESKTOP_ROUTE_VERSION_MISMATCH", "incompatible desktop route contract");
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
    ...(negotiating ? { route_contract: DESKTOP_ROUTE_CONTRACT_VERSION } : {}),
    device_id: device.id,
  });
}

export async function sweepExpiredEnrollments(pool: Pool = getPool()): Promise<number> {
  const flags = await getDesktopFlagSnapshot();
  if (!flags.envEnabled) return 0;
  const expired = await pool.query<{ id: string; user_id: string | null }>(
    `DELETE FROM desktop_enrollments
      WHERE id IN (
        SELECT id FROM desktop_enrollments
         WHERE consumed_at IS NULL AND expires_at < NOW()
         LIMIT 500
      )
      AND consumed_at IS NULL
     RETURNING id::text AS id, user_id::text AS user_id`,
  );
  for (const row of expired.rows) {
    if (row.user_id) {
      try {
        await audit(query, { event: "enroll_expire", userId: Number(row.user_id), enrollmentId: row.id });
      } catch { /* best-effort */ }
    }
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

