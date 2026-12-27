/** Shared agent proofs. No SSH credentials, certificate issuance, remote access or routing. */
import { timingSafeEqual } from "node:crypto";
import { decryptToBuffer, encrypt, type AeadCiphertext } from "./aead.js";
import { loadKmsKey, zeroBuffer } from "./keys.js";

export const SPIFFE_NS = "spiffe://openclaude";
export const MASTER_SPIFFE_URI = `${SPIFFE_NS}/master`;
export function hostSpiffeUri(hostUuid: string): string {
  return `${SPIFFE_NS}/host/${hostUuid}`;
}

/** 从 SAN URI 解出 host uuid;master 或格式不符返 null。 */
export function extractHostUuidFromSpiffe(uri: string): string | null {
  const prefix = `${SPIFFE_NS}/host/`;
  if (!uri.startsWith(prefix)) return null;
  const id = uri.slice(prefix.length);
  // UUID v4 宽松匹配(8-4-4-4-12,hex)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return null;
  }
  return id.toLowerCase();
}

const AAD_PSK_PREFIX = "compute-host-psk:";

function buildPskAad(hostId: string): Buffer {
  return Buffer.from(`${AAD_PSK_PREFIX}${hostId}`, "utf8");
}

/** 加密 node-agent psk(32 bytes 随机)。输入传 Buffer,避免 hex 转换暴露。 */
export function encryptAgentPsk(hostId: string, psk: Buffer): AeadCiphertext {
  const key = loadKmsKey();
  try {
    // encrypt() 接受 string | Buffer;Buffer 情况直接走字节路径
    return encrypt(psk, key, buildPskAad(hostId));
  } finally {
    zeroBuffer(key);
  }
}

/** 解密 psk → Buffer。调用方用完 .fill(0)。 */
export function decryptAgentPsk(
  hostId: string,
  nonce: Buffer,
  ciphertext: Buffer,
): Buffer {
  const key = loadKmsKey();
  try {
    return decryptToBuffer(ciphertext, nonce, key, buildPskAad(hostId));
  } finally {
    zeroBuffer(key);
  }
}

/** 是否是 migration 写入的 self 占位(空 bytea)。空密钥不能解,直接跳过 AEAD。 */
export function isSelfPlaceholder(nonce: Buffer, ct: Buffer): boolean {
  return nonce.length === 0 && ct.length === 0;
}

/** Compare the protocol bytes as supplied: PSK text or decoded certificate fingerprint. */
export function matchesComputeProof(presented: Buffer, expected: Buffer): boolean {
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
