// One byte-level primitive for request signing. Canonicalization stays
// with each protocol (S3, SiteDB, container ingress).
import { createHmac } from "node:crypto";

export function hmacSha256HexUtf8(key: string | Uint8Array, payload: string): string {
  return createHmac("sha256", key).update(payload, "utf8").digest("hex");
}

export function hmacSha256BufUtf8(key: string | Uint8Array, payload: string): Buffer {
  return createHmac("sha256", key).update(payload, "utf8").digest();
}
