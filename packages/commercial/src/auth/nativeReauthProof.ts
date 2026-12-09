/**
 * ReauthProof (OCV5-1168): device-key signed, biometric-timestamped approval proof for
 * high-risk system actions, replacing the Web-only Origin + Sec-Fetch-Site + oc_rt gate for
 * native clients.
 *
 * Wire format: header `X-OpenClaude-Reauth-Proof: base64url(JSON)` with EXACTLY these fields
 *   { v: 1, actionId, previewHash, nonce, timestamp, biometricAt, deviceId, signature }
 * where timestamp / biometricAt are epoch milliseconds and `signature` is base64url of the
 * device key signature (Ed25519, or ECDSA P-256 P1363) over `reauthSigningPayload(proof)`.
 *
 * This module is pure (parse / canonical payload / freshness). Binding lookup, live-refresh-family
 * check and atomic nonce consumption are orchestrated in browserConfirmation.ts.
 */
import { isUuid } from "./nativeAuth.js";

export const REAUTH_PROOF_VERSION = 1;
/** `timestamp` and `biometricAt` must both be younger than this. */
export const REAUTH_PROOF_MAX_AGE_MS = 5 * 60 * 1000;
/** Tolerated future clock skew. */
export const REAUTH_PROOF_MAX_SKEW_MS = 30 * 1000;
/** Nonce retention: ≥ max-age + 2×skew, rounded up to 15 min so a proof can never outlive its nonce record. */
export const REAUTH_NONCE_TTL_MS = 15 * 60 * 1000;
const MAX_HEADER_CHARS = 2048;
const SIGNING_DOMAIN = "openclaude.reauth.v1";

export interface ReauthProof {
  v: 1;
  actionId: string;
  previewHash: string;
  nonce: string;
  timestamp: number;
  biometricAt: number;
  deviceId: string;
  signature: string;
}

const KEYS = ["v", "actionId", "previewHash", "nonce", "timestamp", "biometricAt", "deviceId", "signature"] as const;

/** Strict parse. Unknown / missing fields, wrong types or shapes → null. */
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
  if (!isUuid(o.actionId) || !isUuid(o.deviceId)) return null;
  if (typeof o.previewHash !== "string" || !/^[a-f0-9]{64}$/.test(o.previewHash)) return null;
  if (typeof o.nonce !== "string" || !/^[A-Za-z0-9_-]{22,86}$/.test(o.nonce)) return null;
  if (!Number.isSafeInteger(o.timestamp) || (o.timestamp as number) <= 0) return null;
  if (!Number.isSafeInteger(o.biometricAt) || (o.biometricAt as number) <= 0) return null;
  if (typeof o.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(o.signature)) return null;
  return {
    v: 1,
    actionId: o.actionId.toLowerCase(),
    previewHash: o.previewHash,
    nonce: o.nonce,
    timestamp: o.timestamp as number,
    biometricAt: o.biometricAt as number,
    deviceId: o.deviceId.toLowerCase(),
    signature: o.signature,
  };
}

/** Canonical signed bytes: domain-separated JSON array (no ambiguity, no delimiter injection). */
export function reauthSigningPayload(p: Pick<ReauthProof, "actionId" | "previewHash" | "nonce" | "timestamp" | "biometricAt" | "deviceId">): string {
  return JSON.stringify([SIGNING_DOMAIN, p.actionId.toLowerCase(), p.previewHash, p.nonce, p.timestamp, p.biometricAt, p.deviceId.toLowerCase()]);
}

function fresh(t: number, nowMs: number): boolean {
  return t <= nowMs + REAUTH_PROOF_MAX_SKEW_MS && nowMs - t <= REAUTH_PROOF_MAX_AGE_MS;
}

/** Both timestamps within 5 min (≤ 30 s into the future); biometric gesture cannot post-date the signature. */
export function isReauthProofFresh(p: Pick<ReauthProof, "timestamp" | "biometricAt">, nowMs: number): boolean {
  return fresh(p.timestamp, nowMs) && fresh(p.biometricAt, nowMs) && p.biometricAt <= p.timestamp + REAUTH_PROOF_MAX_SKEW_MS;
}
