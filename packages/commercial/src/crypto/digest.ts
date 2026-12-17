/**
 * Platform SHA-256 and constant-time hex comparison primitives (L2 platform-auth-crypto).
 * Centralizes `node:crypto` digest calls so upper domain layers stay R3-crypto clean.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export function sha256HexUtf8(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function hmacSha256HexUtf8(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(payload, "utf8").digest("hex");
}

export function hmacSha256BufUtf8(key: Buffer, payload: string): Buffer {
  return createHmac("sha256", key).update(payload, "utf8").digest();
}

export function hkdfSha256Key(ikm: Buffer, info: Buffer, length = 32): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(0), info, length));
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  return bufA.length > 0 && bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function timingSafeBufEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function sealAes256Gcm12(
  key: Buffer,
  plaintext: Buffer,
): { iv: Buffer; ciphertext: Buffer; tag: Buffer } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, ciphertext, tag: cipher.getAuthTag() };
}

export function openAes256Gcm12(
  key: Buffer,
  iv: Buffer,
  ciphertext: Buffer,
  tag: Buffer,
): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
