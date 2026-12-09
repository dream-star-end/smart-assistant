/**
 * Native device binding (OCV5-1168): `(userId, deviceId) → device public key + trust tier + refresh family`.
 *
 * Stored in the existing short-TTL AEAD table (`oauth_pending_states`, namespace `native_device`)
 * so no new table / retention surface is introduced.
 *
 * Security invariants:
 *   - Trust tiers are explicitly separated:
 *       * `enrolled_cert`: backed by a live, unrevoked `desktop_devices` X.509 client certificate
 *         (`tls_client_fp` verified at bind time AND re-verified at every ReauthProof).
 *       * `registered_device`: software/Keychain key bound during an authenticated login/exchange.
 *   - Anti-hijack: a different live session cannot silently overwrite or downgrade an existing
 *     live `(userId, deviceId)` binding with a different public key (`409 DEVICE_KEY_CONFLICT`).
 *   - Family liveness: the binding is only trusted together with a live refresh family checked at
 *     proof time, so logout / theft / password reset immediately invalidates ReauthProofs.
 */
import type { QueryRunner } from "../db/queries.js";
import { query } from "../db/queries.js";
import { classifyDevicePublicKey, type DeviceKeyAlgorithm } from "../crypto/deviceSignature.js";
import { HttpError } from "../http/util.js";
import { refreshTokenHash } from "./jwt.js";
import { isUuid } from "./nativeAuth.js";
import { peekNativeRecord, putNativeRecord } from "./oauthPendingStore.js";

/** Longer than any refresh family lifetime (30d); stale rows are inert (family liveness is re-checked). */
export const NATIVE_DEVICE_BINDING_TTL_MS = 400 * 24 * 60 * 60 * 1000;
const HEX_64_RE = /^[a-f0-9]{64}$/;

export type NativeDeviceTrustTier = "enrolled_cert" | "registered_device";

export interface NativeDeviceBinding {
  userId: string;
  deviceId: string;
  publicKey: string;
  algorithm: DeviceKeyAlgorithm;
  trustTier: NativeDeviceTrustTier;
  /** 64-char lowercase hex SHA-256 of the enrolled desktop client cert (present iff `enrolled_cert`). */
  certFp?: string;
  familyId: string;
  boundAt: number;
}

export interface NativeDeviceInput {
  deviceId: string;
  publicKey: string;
  certFp?: string;
}

export interface NativeDeviceStoreOpts {
  runner?: QueryRunner;
  key?: Buffer;
  now?: () => number;
}

/**
 * Parse optional `device_id` + `device_public_key` (+ optional `device_cert_fp`) body fields.
 * All absent → null (unbound session, no ReauthProof capability). Partial / malformed → 400.
 */
export function parseNativeDeviceInput(body: unknown): NativeDeviceInput | null {
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const id = b.device_id;
  const pk = b.device_public_key;
  const certFp = b.device_cert_fp;
  if (id === undefined && pk === undefined && certFp === undefined) return null;
  if (!isUuid(id) || typeof pk !== "string" || classifyDevicePublicKey(pk) === null) {
    throw new HttpError(400, "VALIDATION", "device_id (UUID) and device_public_key (Ed25519/P-256 SPKI base64url) are required together");
  }
  if (certFp !== undefined && (typeof certFp !== "string" || !HEX_64_RE.test(certFp))) {
    throw new HttpError(400, "VALIDATION", "device_cert_fp must be 64-char lowercase hex");
  }
  return {
    deviceId: id.toLowerCase(),
    publicKey: pk,
    ...(certFp !== undefined ? { certFp } : {}),
  };
}

function bindingId(userId: string, deviceId: string): string {
  return `${userId}:${deviceId.toLowerCase()}`;
}

/** Re-verify that an enrolled desktop device certificate is still active and unrevoked in DB. */
export async function verifyEnrolledDeviceCertActive(
  userId: string,
  deviceId: string,
  certFp: string,
  runner?: QueryRunner,
): Promise<boolean> {
  if (!isUuid(deviceId) || !/^[1-9][0-9]*$/.test(userId) || !HEX_64_RE.test(certFp)) return false;
  const res = await query<{ id: string }>(
    `SELECT id::text AS id FROM desktop_devices
      WHERE id = $1::uuid AND user_id = $2::bigint
        AND encode(tls_client_fp, 'hex') = $3
        AND revoked_at IS NULL AND cert_expires_at > CURRENT_TIMESTAMP
      LIMIT 1`,
    [deviceId.toLowerCase(), userId, certFp],
    runner,
  );
  return res.rows.length === 1;
}

async function isRefreshFamilyLive(familyId: string, userId: string, runner?: QueryRunner): Promise<boolean> {
  const res = await query<{ id: string }>(
    `SELECT rt.id::text AS id FROM refresh_tokens rt
      WHERE rt.family_id = $1::uuid AND rt.user_id = $2::bigint
        AND rt.revoked_at IS NULL AND rt.rotated_to_id IS NULL AND rt.expires_at > CURRENT_TIMESTAMP
      LIMIT 1`,
    [familyId, userId],
    runner,
  );
  return res.rows.length === 1;
}

/**
 * Bind a device key to the (live) refresh family that owns `rawRefreshToken`.
 * Prevents a different active session from hijacking or downgrading an existing live device binding.
 */
export async function bindNativeDevice(
  input: NativeDeviceInput & { userId: string; rawRefreshToken: string },
  opts: NativeDeviceStoreOpts = {},
): Promise<NativeDeviceBinding> {
  const algorithm = classifyDevicePublicKey(input.publicKey);
  if (!algorithm || !isUuid(input.deviceId) || !/^[1-9][0-9]*$/.test(input.userId)) {
    throw new HttpError(400, "VALIDATION", "invalid device binding input");
  }
  if (input.certFp !== undefined && !HEX_64_RE.test(input.certFp)) {
    throw new HttpError(400, "VALIDATION", "invalid device_cert_fp");
  }
  const family = await query<{ family_id: string }>(
    `SELECT family_id::text AS family_id FROM refresh_tokens
      WHERE token_hash = $1 AND user_id = $2::bigint
        AND revoked_at IS NULL AND rotated_to_id IS NULL AND expires_at > CURRENT_TIMESTAMP
      LIMIT 1`,
    [refreshTokenHash(input.rawRefreshToken), input.userId],
    opts.runner,
  );
  const familyId = family.rows[0]?.family_id;
  if (!familyId) throw new HttpError(401, "INVALID_GRANT", "session is no longer valid");

  let trustTier: NativeDeviceTrustTier = "registered_device";
  if (input.certFp !== undefined) {
    const enrolled = await verifyEnrolledDeviceCertActive(input.userId, input.deviceId, input.certFp, opts.runner);
    if (!enrolled) {
      throw new HttpError(403, "DEVICE_NOT_ENROLLED", "enrolled device certificate is missing, expired or revoked");
    }
    trustTier = "enrolled_cert";
  }

  const normalizedDeviceId = input.deviceId.toLowerCase();
  const existing = await loadNativeDeviceBinding(input.userId, normalizedDeviceId, opts);
  if (existing && existing.familyId !== familyId) {
    const keyChanged = existing.publicKey !== input.publicKey;
    const tierDowngraded = existing.trustTier === "enrolled_cert" && trustTier !== "enrolled_cert";
    if ((keyChanged || tierDowngraded) && (await isRefreshFamilyLive(existing.familyId, input.userId, opts.runner))) {
      throw new HttpError(409, "DEVICE_KEY_CONFLICT", "device is already bound to an active session with a different key");
    }
  }

  const now = opts.now ?? Date.now;
  const binding: NativeDeviceBinding = {
    userId: input.userId,
    deviceId: normalizedDeviceId,
    publicKey: input.publicKey,
    algorithm,
    trustTier,
    ...(input.certFp !== undefined ? { certFp: input.certFp } : {}),
    familyId,
    boundAt: now(),
  };
  await putNativeRecord({
    namespace: "native_device",
    id: bindingId(binding.userId, binding.deviceId),
    payload: binding as unknown as Record<string, unknown>,
    ttlMs: NATIVE_DEVICE_BINDING_TTL_MS,
    upsert: true,
    runner: opts.runner,
    key: opts.key,
    now: opts.now,
  });
  return binding;
}

export async function loadNativeDeviceBinding(
  userId: string,
  deviceId: string,
  opts: NativeDeviceStoreOpts = {},
): Promise<NativeDeviceBinding | null> {
  if (!isUuid(deviceId) || !/^[1-9][0-9]*$/.test(userId)) return null;
  const raw = await peekNativeRecord({
    namespace: "native_device",
    id: bindingId(userId, deviceId),
    runner: opts.runner,
    key: opts.key,
  });
  if (!raw) return null;
  const b = raw as Partial<NativeDeviceBinding>;
  if (
    b.userId !== userId ||
    typeof b.deviceId !== "string" ||
    b.deviceId !== deviceId.toLowerCase() ||
    typeof b.publicKey !== "string" ||
    typeof b.familyId !== "string" ||
    (b.trustTier !== "enrolled_cert" && b.trustTier !== "registered_device") ||
    (b.trustTier === "enrolled_cert" && (typeof b.certFp !== "string" || !HEX_64_RE.test(b.certFp))) ||
    classifyDevicePublicKey(b.publicKey) !== b.algorithm
  ) {
    return null;
  }
  return b as NativeDeviceBinding;
}
