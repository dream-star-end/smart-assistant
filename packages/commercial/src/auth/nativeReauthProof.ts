/**
 * ReauthProof (OCV5-1168): device-key signed, server-challenged, biometric/passcode-verified
 * approval proof for high-risk system actions, replacing the Web-only Origin + Sec-Fetch-Site +
 * oc_rt gate for native clients.
 *
 * Wire format: header `X-OpenClaude-Reauth-Proof: base64url(JSON)` with EXACTLY these fields:
 *   {
 *     v: 1,
 *     operation: "challenge" | "confirm" | "deny" | "reconcile",
 *     actionId,
 *     previewHash,
 *     serverChallenge,      // 43-char base64url single-use challenge minted by server
 *     nonce,                // client anti-replay nonce (22..86 base64url)
 *     timestamp,            // signing epoch ms
 *     biometricAt,          // local user-verification epoch ms
 *     userVerified: true,   // explicit UV claim, cryptographically signed
 *     userVerification: "biometric" | "os_passcode",
 *     deviceId,
 *     signature             // 86-char base64url (64B Ed25519 or P-256 IEEE-P1363)
 *   }
 *
 * Arbitrary client-only self-signatures without a live server-issued `serverChallenge` and explicit
 * `operation` + `userVerified: true` are always rejected.
 */
import type { QueryRunner } from "../db/queries.js";
import { constantTimeEqualUtf8, randomBase64Url } from "../crypto/deviceSignature.js";
import { isUuid } from "./nativeAuth.js";
import { consumeNativeRecord, putNativeRecord } from "./oauthPendingStore.js";

export const REAUTH_PROOF_VERSION = 1;
/** `timestamp` and `biometricAt` must both be younger than this. */
export const REAUTH_PROOF_MAX_AGE_MS = 5 * 60 * 1000;
/** Tolerated future clock skew. */
export const REAUTH_PROOF_MAX_SKEW_MS = 30 * 1000;
/** Nonce retention: ≥ max-age + 2×skew, rounded up to 15 min so a proof can never outlive its nonce record. */
export const REAUTH_NONCE_TTL_MS = 15 * 60 * 1000;
/** Server-issued reauth challenge TTL (3 min). */
export const REAUTH_CHALLENGE_TTL_MS = 3 * 60 * 1000;
const MAX_HEADER_CHARS = 3072;
const SIGNING_DOMAIN = "openclaude.reauth.v1";
const SERVER_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export type ReauthOperation = "challenge" | "confirm" | "deny" | "reconcile";
export type UserVerificationMethod = "biometric" | "os_passcode";

const VALID_OPERATIONS = new Set<string>(["challenge", "confirm", "deny", "reconcile"]);
const VALID_UV_METHODS = new Set<string>(["biometric", "os_passcode"]);

export interface ReauthProof {
  v: 1;
  operation: ReauthOperation;
  actionId: string;
  previewHash: string;
  serverChallenge: string;
  nonce: string;
  timestamp: number;
  biometricAt: number;
  userVerified: true;
  userVerification: UserVerificationMethod;
  deviceId: string;
  signature: string;
}

const KEYS = [
  "v",
  "operation",
  "actionId",
  "previewHash",
  "serverChallenge",
  "nonce",
  "timestamp",
  "biometricAt",
  "userVerified",
  "userVerification",
  "deviceId",
  "signature",
] as const;

export function isReauthOperation(v: unknown): v is ReauthOperation {
  return typeof v === "string" && VALID_OPERATIONS.has(v);
}

/** Strict parse. Unknown / missing fields, wrong types, non-true userVerified or bad shapes → null. */
export function parseReauthProofHeader(raw: string | null | undefined): ReauthProof | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_HEADER_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.toString("base64url") !== raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(o, k))) return null;
  if (o.v !== REAUTH_PROOF_VERSION) return null;
  if (!isReauthOperation(o.operation)) return null;
  if (!isUuid(o.actionId) || !isUuid(o.deviceId)) return null;
  if (typeof o.previewHash !== "string" || !SHA256_HEX_RE.test(o.previewHash)) return null;
  if (typeof o.serverChallenge !== "string" || !SERVER_CHALLENGE_RE.test(o.serverChallenge)) return null;
  if (typeof o.nonce !== "string" || !/^[A-Za-z0-9_-]{22,86}$/.test(o.nonce)) return null;
  if (!Number.isSafeInteger(o.timestamp) || (o.timestamp as number) <= 0) return null;
  if (!Number.isSafeInteger(o.biometricAt) || (o.biometricAt as number) <= 0) return null;
  if (o.userVerified !== true) return null;
  if (typeof o.userVerification !== "string" || !VALID_UV_METHODS.has(o.userVerification)) return null;
  if (typeof o.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(o.signature)) return null;
  return {
    v: 1,
    operation: o.operation,
    actionId: o.actionId.toLowerCase(),
    previewHash: o.previewHash,
    serverChallenge: o.serverChallenge,
    nonce: o.nonce,
    timestamp: o.timestamp as number,
    biometricAt: o.biometricAt as number,
    userVerified: true,
    userVerification: o.userVerification as UserVerificationMethod,
    deviceId: o.deviceId.toLowerCase(),
    signature: o.signature,
  };
}

/** Canonical signed bytes: domain-separated JSON array covering operation, serverChallenge, UV & target. */
export function reauthSigningPayload(
  p: Pick<
    ReauthProof,
    "operation" | "actionId" | "previewHash" | "serverChallenge" | "nonce" | "timestamp" | "biometricAt" | "userVerified" | "userVerification" | "deviceId"
  >,
): string {
  return JSON.stringify([
    SIGNING_DOMAIN,
    p.operation,
    p.actionId.toLowerCase(),
    p.previewHash,
    p.serverChallenge,
    p.nonce,
    p.timestamp,
    p.biometricAt,
    p.userVerified,
    p.userVerification,
    p.deviceId.toLowerCase(),
  ]);
}

function fresh(t: number, nowMs: number): boolean {
  return t <= nowMs + REAUTH_PROOF_MAX_SKEW_MS && nowMs - t <= REAUTH_PROOF_MAX_AGE_MS;
}

/** Both timestamps within 5 min (≤ 30 s into the future); biometric gesture cannot post-date the signature. */
export function isReauthProofFresh(p: Pick<ReauthProof, "timestamp" | "biometricAt">, nowMs: number): boolean {
  return fresh(p.timestamp, nowMs) && fresh(p.biometricAt, nowMs) && p.biometricAt <= p.timestamp + REAUTH_PROOF_MAX_SKEW_MS;
}

// ─── Server-issued ReauthChallenge store (single-use, hash-only, AEAD) ────────

export interface NativeReauthChallengeInput {
  userId: string;
  actionId: string;
  previewHash: string;
  deviceId: string;
  operation: ReauthOperation;
  /** Optional server-minted challenge token (e.g. ledger challenge nonce for `confirm`). */
  challenge?: string;
}

export interface NativeReauthChallengeStoreOpts {
  runner?: QueryRunner;
  key?: Buffer;
  now?: () => number;
  ttlMs?: number;
}

/** Issue a single-use server challenge bound to `(userId, actionId, previewHash, deviceId, operation)`. */
export async function issueNativeReauthChallenge(
  input: NativeReauthChallengeInput,
  opts: NativeReauthChallengeStoreOpts = {},
): Promise<{ serverChallenge: string; expiresAt: number }> {
  const challenge = input.challenge ?? randomBase64Url(32);
  if (!SERVER_CHALLENGE_RE.test(challenge)) {
    throw new Error("invalid server challenge format");
  }
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? REAUTH_CHALLENGE_TTL_MS;
  await putNativeRecord({
    namespace: "native_challenge",
    id: challenge,
    payload: {
      userId: input.userId,
      actionId: input.actionId.toLowerCase(),
      previewHash: input.previewHash,
      deviceId: input.deviceId.toLowerCase(),
      operation: input.operation,
    },
    ttlMs,
    runner: opts.runner,
    key: opts.key,
    now,
  });
  return { serverChallenge: challenge, expiresAt: now() + ttlMs };
}

/** Atomically consume a server challenge and verify all bound fields match (fail-closed). */
export async function consumeNativeReauthChallenge(
  serverChallenge: string,
  expected: Omit<NativeReauthChallengeInput, "challenge">,
  opts: Pick<NativeReauthChallengeStoreOpts, "runner" | "key"> = {},
): Promise<boolean> {
  if (!SERVER_CHALLENGE_RE.test(serverChallenge)) return false;
  const raw = await consumeNativeRecord({
    namespace: "native_challenge",
    id: serverChallenge,
    runner: opts.runner,
    key: opts.key,
  });
  if (!raw) return false;
  return (
    raw.userId === expected.userId &&
    raw.actionId === expected.actionId.toLowerCase() &&
    typeof raw.previewHash === "string" &&
    constantTimeEqualUtf8(raw.previewHash, expected.previewHash) &&
    raw.deviceId === expected.deviceId.toLowerCase() &&
    raw.operation === expected.operation
  );
}
