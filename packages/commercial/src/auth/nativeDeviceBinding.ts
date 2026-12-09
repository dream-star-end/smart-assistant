/**
 * Native device binding (OCV5-1168): `(userId, deviceId) → device public key + refresh family`.
 *
 * Stored in the existing short-TTL AEAD table (`oauth_pending_states`, namespace `native_device`)
 * so no new table / retention surface is introduced. The binding is only trusted together with a
 * live refresh family (checked at proof time), so revoking the family (logout / theft / password
 * reset) instantly invalidates the device's ReauthProofs even though the row outlives it.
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

export interface NativeDeviceBinding {
  userId: string;
  deviceId: string;
  publicKey: string;
  algorithm: DeviceKeyAlgorithm;
  familyId: string;
  boundAt: number;
}

export interface NativeDeviceInput {
  deviceId: string;
  publicKey: string;
}

export interface NativeDeviceStoreOpts {
  runner?: QueryRunner;
  key?: Buffer;
  now?: () => number;
}

/**
 * Parse optional `device_id` + `device_public_key` body fields. Both absent → null (unbound
 * session, no ReauthProof capability). One without the other / malformed → 400.
 */
export function parseNativeDeviceInput(body: unknown): NativeDeviceInput | null {
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const id = b.device_id;
  const pk = b.device_public_key;
  if (id === undefined && pk === undefined) return null;
  if (!isUuid(id) || typeof pk !== "string" || classifyDevicePublicKey(pk) === null) {
    throw new HttpError(400, "VALIDATION", "device_id (UUID) and device_public_key (Ed25519/P-256 SPKI base64url) are required together");
  }
  return { deviceId: id.toLowerCase(), publicKey: pk };
}

function bindingId(userId: string, deviceId: string): string {
  return `${userId}:${deviceId.toLowerCase()}`;
}

/** Bind a device key to the (live) refresh family that owns `rawRefreshToken`. Upserts per (user, device). */
export async function bindNativeDevice(
  input: NativeDeviceInput & { userId: string; rawRefreshToken: string },
  opts: NativeDeviceStoreOpts = {},
): Promise<NativeDeviceBinding> {
  const algorithm = classifyDevicePublicKey(input.publicKey);
  if (!algorithm || !isUuid(input.deviceId) || !/^[1-9][0-9]*$/.test(input.userId)) {
    throw new HttpError(400, "VALIDATION", "invalid device binding input");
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
  const now = opts.now ?? Date.now;
  const binding: NativeDeviceBinding = {
    userId: input.userId,
    deviceId: input.deviceId.toLowerCase(),
    publicKey: input.publicKey,
    algorithm,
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
    classifyDevicePublicKey(b.publicKey) !== b.algorithm
  ) {
    return null;
  }
  return b as NativeDeviceBinding;
}
