/**
 * Native-client device-key primitives (L2 platform-auth-crypto, OCV5-1168).
 *
 * Centralizes the `node:crypto` calls needed by the native auth channel (PKCE S256,
 * device-bound ReauthProof signatures, high-entropy code generation) so domain layers
 * (auth/native*.ts) stay R3-crypto clean.
 *
 * Supported device keys (SPKI DER, base64url): Ed25519 or ECDSA P-256. ECDSA signatures use the
 * WebCrypto IEEE-P1363 (r || s, 64 bytes) encoding; Ed25519 signatures are 64 bytes.
 */
import { X509Certificate, createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";

export type DeviceKeyAlgorithm = "ed25519" | "p256";

const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_SPKI_B64URL_CHARS = 200;

export function randomBase64Url(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256Base64Url(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("base64url");
}

/** Constant-time comparison of two UTF-8 strings (length is not secret for fixed-size digests). */
export function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    // Still burn a comparison so timing does not leak which side was short.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function loadKey(spkiB64Url: string): { key: KeyObject; alg: DeviceKeyAlgorithm } | null {
  if (typeof spkiB64Url !== "string" || spkiB64Url.length === 0 || spkiB64Url.length > MAX_SPKI_B64URL_CHARS) return null;
  if (!B64URL.test(spkiB64Url)) return null;
  const der = Buffer.from(spkiB64Url, "base64url");
  if (der.toString("base64url") !== spkiB64Url) return null;
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType === "ed25519") return { key, alg: "ed25519" };
    if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") return { key, alg: "p256" };
    return null;
  } catch {
    return null;
  }
}

/** Validate a device public key; returns its algorithm or null (fail-closed). */
export function classifyDevicePublicKey(spkiB64Url: string): DeviceKeyAlgorithm | null {
  return loadKey(spkiB64Url)?.alg ?? null;
}

/** Verify `signatureB64Url` over the UTF-8 `message` with the device public key. Never throws. */
export function verifyDeviceSignature(spkiB64Url: string, message: string, signatureB64Url: string): boolean {
  const loaded = loadKey(spkiB64Url);
  if (!loaded) return false;
  return verifyWithLoadedKey(loaded, message, signatureB64Url);
}

function classifyKeyObject(key: KeyObject): DeviceKeyAlgorithm | null {
  if (key.asymmetricKeyType === "ed25519") return "ed25519";
  if (key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1") return "p256";
  return null;
}

function verifyWithLoadedKey(
  loaded: { key: KeyObject; alg: DeviceKeyAlgorithm },
  message: string,
  signatureB64Url: string,
): boolean {
  if (typeof signatureB64Url !== "string" || !B64URL.test(signatureB64Url) || signatureB64Url.length > 128) return false;
  const sig = Buffer.from(signatureB64Url, "base64url");
  if (sig.length !== 64 || sig.toString("base64url") !== signatureB64Url) return false;
  try {
    const data = Buffer.from(message, "utf8");
    if (loaded.alg === "ed25519") return verify(null, data, loaded.key, sig);
    return verify("sha256", data, { key: loaded.key, dsaEncoding: "ieee-p1363" }, sig);
  } catch {
    return false;
  }
}

export interface VerifiedEnrolledCertPoP {
  certFp: string;
  certPublicKey: string;
  algorithm: DeviceKeyAlgorithm;
}

const MAX_CERT_PEM_CHARS = 16_384;

/**
 * Verify an enrolled X.509 client certificate and a proof-of-possession signature made by its
 * private key. Computes `certFp = sha256(cert.raw)` server-side (never trusts a caller-supplied
 * fingerprint string) and checks the certificate validity window. Never throws; returns null on
 * any failure.
 */
export function verifyEnrolledCertPoP(
  certPem: string,
  buildMessage: (certFp: string) => string,
  signatureB64Url: string,
  nowMs: number = Date.now(),
): VerifiedEnrolledCertPoP | null {
  if (
    typeof certPem !== "string" ||
    certPem.length === 0 ||
    certPem.length > MAX_CERT_PEM_CHARS ||
    !certPem.includes("BEGIN CERTIFICATE")
  ) {
    return null;
  }
  try {
    const cert = new X509Certificate(certPem);
    const validFrom = Date.parse(cert.validFrom);
    const validTo = Date.parse(cert.validTo);
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || nowMs < validFrom || nowMs > validTo) {
      return null;
    }
    const alg = classifyKeyObject(cert.publicKey);
    if (!alg) return null;
    const certFp = createHash("sha256").update(cert.raw).digest("hex");
    if (!verifyWithLoadedKey({ key: cert.publicKey, alg }, buildMessage(certFp), signatureB64Url)) {
      return null;
    }
    const certPublicKey = cert.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
    return { certFp, certPublicKey, algorithm: alg };
  } catch {
    return null;
  }
}
