/** Filesystem roots and expiry policy only. No key access or certificate I/O. */
import { join } from "node:path";

/** CA 文件目录。生产 = /etc/openclaude;测试可以 env 覆盖到 tmp。 */
export function caDir(): string {
  return process.env.OPENCLAUDE_CA_DIR ?? "/etc/openclaude";
}

/** Leaf cert 有效期(天)。renew 在剩余 < 30d 时触发。 */
export function leafDays(): number {
  const raw = process.env.OPENCLAUDE_LEAF_DAYS ?? "90";
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 7 || n > 365) return 90;
  return n;
}

export function deviceCaDir(): string {
  return process.env.OPENCLAUDE_DEVICE_CA_DIR?.trim() || join(caDir(), "device-ca");
}

/** Validation, deduplication and warning ownership stay with certificate issuance. */
export function masterCertIpSanCandidates(): string[] {
  return (process.env.OPENCLAUDE_MASTER_CERT_IP_SANS ?? "").split(",");
}
