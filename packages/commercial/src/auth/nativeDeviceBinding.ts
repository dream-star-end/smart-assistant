/**
 * Native device binding (OCV5-1168): `(userId, deviceId) → device public key + trust tier + refresh family`.
 *
 * Stored in the existing short-TTL AEAD table (`oauth_pending_states`, namespace `native_device`)
 * so no new table / retention surface is introduced.
 *
 * Security invariants (T2 R1 + R2):
 *   - Trust tiers are cryptographically separated:
 *       * `enrolled_cert`: requires presenting the X.509 certificate (`device_cert_pem`) AND a fresh
 *         proof-of-possession signature (`device_cert_proof` + `device_cert_proof_at`) made with the
 *         certificate's private key over `deviceCertBindingPayload`, with server-computed
 *         `sha256(cert.raw)` matching an active, unrevoked `desktop_devices.tls_client_fp`. Self-
 *         reported fingerprint strings alone are NEVER accepted to upgrade trust tier.
 *       * `registered_device`: software/Keychain key bound during an authenticated login/exchange;
 *         rejected (fail-closed) by high-risk system-action confirmation gates.
 *   - Atomic concurrent bind protection: first bind uses `INSERT ... ON CONFLICT DO UPDATE WHERE
 *     expires_at <= now() RETURNING` so two concurrent sessions racing for the same `(userId,
 *     deviceId)` cannot overwrite each other's key; conflicts lock the live row (`FOR UPDATE`) and
 *     reject with `409 DEVICE_KEY_CONFLICT` while the winner's refresh family is active.
 */
import type { QueryRunner } from "../db/queries.js";
import { query, tx } from "../db/queries.js";
import {
  classifyDevicePublicKey,
  verifyEnrolledCertPoP,
  type DeviceKeyAlgorithm,
} from "../crypto/deviceSignature.js";
import { HttpError } from "../http/util.js";
import { refreshTokenHash } from "./jwt.js";
import { isUuid } from "./nativeAuth.js";
import {
  insertNativeRecordIfAbsent,
  peekNativeRecord,
  peekNativeRecordForUpdate,
  putNativeRecord,
} from "./oauthPendingStore.js";

/** Longer than any refresh family lifetime (30d); stale rows are inert (family liveness is re-checked). */
export const NATIVE_DEVICE_BINDING_TTL_MS = 400 * 24 * 60 * 60 * 1000;
export const DEVICE_CERT_PROOF_MAX_AGE_MS = 5 * 60 * 1000;
export const DEVICE_CERT_PROOF_MAX_SKEW_MS = 30 * 1000;
const HEX_64_RE = /^[a-f0-9]{64}$/;
const SIG_64B_B64URL_RE = /^[A-Za-z0-9_-]{86}$/;
const DEVICE_BIND_DOMAIN = "openclaude.device-bind.v1";

export type NativeDeviceTrustTier = "enrolled_cert" | "registered_device";

export interface NativeDeviceBinding {
  userId: string;
  deviceId: string;
  publicKey: string;
  algorithm: DeviceKeyAlgorithm;
  trustTier: NativeDeviceTrustTier;
  /** Server-computed 64-char lowercase hex SHA-256 of the enrolled desktop client cert (iff `enrolled_cert`). */
  certFp?: string;
  familyId: string;
  boundAt: number;
}

export interface NativeDeviceInput {
  deviceId: string;
  publicKey: string;
  /** Enrolled X.509 PEM certificate (required with certProof & certProofAt to obtain `enrolled_cert`). */
  certPem?: string;
  /** Base64url signature by the cert private key over `deviceCertBindingPayload(...)`. */
  certProof?: string;
  /** Fresh epoch ms signed into `deviceCertBindingPayload(...)`. */
  certProofAt?: number;
}

export interface NativeDeviceStoreOpts {
  runner?: QueryRunner;
  key?: Buffer;
  now?: () => number;
}

/** Canonical payload signed by the enrolled client certificate private key to prove key possession. */
export function deviceCertBindingPayload(input: {
  deviceId: string;
  publicKey: string;
  certFp: string;
  proofAt: number;
}): string {
  return JSON.stringify([
    DEVICE_BIND_DOMAIN,
    input.deviceId.toLowerCase(),
    input.publicKey,
    input.certFp,
    input.proofAt,
  ]);
}

/**
 * Parse optional `device_id` + `device_public_key` (+ optional enrolled cert PoP triple) from body.
 * Bare `device_cert_fp` without cryptographic `device_cert_pem` + `device_cert_proof` is rejected.
 */
export function parseNativeDeviceInput(body: unknown): NativeDeviceInput | null {
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const id = b.device_id;
  const pk = b.device_public_key;
  const certPem = b.device_cert_pem;
  const certProof = b.device_cert_proof;
  const certProofAt = b.device_cert_proof_at;
  const legacyCertFp = b.device_cert_fp;

  if (
    id === undefined &&
    pk === undefined &&
    certPem === undefined &&
    certProof === undefined &&
    certProofAt === undefined &&
    legacyCertFp === undefined
  ) {
    return null;
  }
  if (!isUuid(id) || typeof pk !== "string" || classifyDevicePublicKey(pk) === null) {
    throw new HttpError(400, "VALIDATION", "device_id (UUID) and device_public_key (Ed25519/P-256 SPKI base64url) are required together");
  }
  if (legacyCertFp !== undefined) {
    throw new HttpError(400, "VALIDATION", "device_cert_fp alone is not accepted; provide device_cert_pem, device_cert_proof and device_cert_proof_at");
  }
  const hasAnyCert = certPem !== undefined || certProof !== undefined || certProofAt !== undefined;
  if (hasAnyCert) {
    if (
      typeof certPem !== "string" ||
      !certPem.includes("BEGIN CERTIFICATE") ||
      typeof certProof !== "string" ||
      !SIG_64B_B64URL_RE.test(certProof) ||
      !Number.isSafeInteger(certProofAt) ||
      (certProofAt as number) <= 0
    ) {
      throw new HttpError(400, "VALIDATION", "enrolled_cert binding requires device_cert_pem, device_cert_proof and device_cert_proof_at");
    }
    return {
      deviceId: id.toLowerCase(),
      publicKey: pk,
      certPem,
      certProof,
      certProofAt: certProofAt as number,
    };
  }
  return { deviceId: id.toLowerCase(), publicKey: pk };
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

function validateBindingRecord(raw: Record<string, unknown> | null, userId: string, deviceId: string): NativeDeviceBinding | null {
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

/**
 * Atomically bind a device key to the (live) refresh family that owns `rawRefreshToken`.
 * Uses atomic insert-if-absent + row-locked conflict verification so concurrent sessions for the
 * same `(userId, deviceId)` can never overwrite an active first-binder's public key.
 */
export async function bindNativeDevice(
  input: NativeDeviceInput & { userId: string; rawRefreshToken: string },
  opts: NativeDeviceStoreOpts = {},
): Promise<NativeDeviceBinding> {
  const algorithm = classifyDevicePublicKey(input.publicKey);
  if (!algorithm || !isUuid(input.deviceId) || !/^[1-9][0-9]*$/.test(input.userId)) {
    throw new HttpError(400, "VALIDATION", "invalid device binding input");
  }
  const now = opts.now ?? Date.now;
  const nowMs = now();
  const normalizedDeviceId = input.deviceId.toLowerCase();

  // Verify cryptographic certificate PoP BEFORE touching DB (if enrolled_cert requested).
  let verifiedCertFp: string | undefined;
  const hasCert = input.certPem !== undefined || input.certProof !== undefined || input.certProofAt !== undefined;
  if (hasCert) {
    if (
      typeof input.certPem !== "string" ||
      typeof input.certProof !== "string" ||
      !Number.isSafeInteger(input.certProofAt)
    ) {
      throw new HttpError(400, "VALIDATION", "enrolled_cert binding requires certPem, certProof and certProofAt");
    }
    const proofAt = input.certProofAt as number;
    if (proofAt > nowMs + DEVICE_CERT_PROOF_MAX_SKEW_MS || nowMs - proofAt > DEVICE_CERT_PROOF_MAX_AGE_MS) {
      throw new HttpError(403, "DEVICE_CERT_PROOF_INVALID", "device certificate proof is expired or skewed");
    }
    const verified = verifyEnrolledCertPoP(
      input.certPem,
      (certFp) =>
        deviceCertBindingPayload({
          deviceId: normalizedDeviceId,
          publicKey: input.publicKey,
          certFp,
          proofAt,
        }),
      input.certProof,
      nowMs,
    );
    if (!verified) {
      throw new HttpError(403, "DEVICE_CERT_PROOF_INVALID", "invalid device certificate or proof-of-possession signature");
    }
    verifiedCertFp = verified.certFp;
  }

  const runBind = async (activeRunner: QueryRunner): Promise<NativeDeviceBinding> => {
    const family = await query<{ family_id: string }>(
      `SELECT family_id::text AS family_id FROM refresh_tokens
        WHERE token_hash = $1 AND user_id = $2::bigint
          AND revoked_at IS NULL AND rotated_to_id IS NULL AND expires_at > CURRENT_TIMESTAMP
        LIMIT 1`,
      [refreshTokenHash(input.rawRefreshToken), input.userId],
      activeRunner,
    );
    const familyId = family.rows[0]?.family_id;
    if (!familyId) throw new HttpError(401, "INVALID_GRANT", "session is no longer valid");

    let trustTier: NativeDeviceTrustTier = "registered_device";
    if (verifiedCertFp !== undefined) {
      const enrolled = await verifyEnrolledDeviceCertActive(input.userId, normalizedDeviceId, verifiedCertFp, activeRunner);
      if (!enrolled) {
        throw new HttpError(403, "DEVICE_NOT_ENROLLED", "enrolled device certificate is missing, expired or revoked");
      }
      trustTier = "enrolled_cert";
    }

    const binding: NativeDeviceBinding = {
      userId: input.userId,
      deviceId: normalizedDeviceId,
      publicKey: input.publicKey,
      algorithm,
      trustTier,
      ...(verifiedCertFp !== undefined ? { certFp: verifiedCertFp } : {}),
      familyId,
      boundAt: nowMs,
    };
    const recordId = bindingId(binding.userId, binding.deviceId);

    // Atomic first-bind: wins iff no live row exists; concurrent racers get `false` without overwriting.
    const inserted = await insertNativeRecordIfAbsent({
      namespace: "native_device",
      id: recordId,
      payload: binding as unknown as Record<string, unknown>,
      ttlMs: NATIVE_DEVICE_BINDING_TTL_MS,
      runner: activeRunner,
      key: opts.key,
      now: () => nowMs,
    });
    if (inserted) {
      return binding;
    }

    // Live row already exists: lock it (`FOR UPDATE`), inspect existing binding, enforce anti-hijack.
    const existingRaw = await peekNativeRecordForUpdate({
      namespace: "native_device",
      id: recordId,
      runner: activeRunner,
      key: opts.key,
    });
    const existing = validateBindingRecord(existingRaw, input.userId, normalizedDeviceId);
    if (existing && existing.familyId !== familyId) {
      const keyChanged = existing.publicKey !== input.publicKey;
      const tierDowngraded = existing.trustTier === "enrolled_cert" && trustTier !== "enrolled_cert";
      if ((keyChanged || tierDowngraded) && (await isRefreshFamilyLive(existing.familyId, input.userId, activeRunner))) {
        throw new HttpError(409, "DEVICE_KEY_CONFLICT", "device is already bound to an active session with a different key");
      }
    }

    await putNativeRecord({
      namespace: "native_device",
      id: recordId,
      payload: binding as unknown as Record<string, unknown>,
      ttlMs: NATIVE_DEVICE_BINDING_TTL_MS,
      upsert: true,
      runner: activeRunner,
      key: opts.key,
      now: () => nowMs,
    });
    return binding;
  };

  return opts.runner
    ? runBind(opts.runner)
    : tx((client) => runBind(client as unknown as QueryRunner));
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
  return validateBindingRecord(raw, userId, deviceId);
}
