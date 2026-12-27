/**
 * Compute-pool mTLS CA.
 *
 * 职责:
 *   1. 自举 master CA(ECDSA P-256,self-signed,10y,存 /etc/openclaude/ca.{key,crt},0600/0644)
 *   2. 自举 master leaf cert(SAN URI spiffe://openclaude/master,90d,30d 续期窗口)
 *      — master 向 node-agent 建 mTLS 客户端连接时出示这张
 *   3. signHostLeafCsr(hostUuid, csrPem): 接 worker 本地生成的 CSR,签 90d leaf,
 *      SAN URI = spiffe://openclaude/host/<uuid>,返 {certPem, fingerprintSha256, notBefore, notAfter}
 *   4. verifyPeerLeaf(certPem): 验叶子证书 (a) 链到本地 CA (b) SAN URI 解出的 subject
 *      (host 或 master) (c) fingerprint 校验由调用方对照库完成
 *
 * 为什么 exec openssl 而不是 node-forge / @peculiar/x509:
 *   - 无新 npm 依赖(生产机必有 openssl,bootstrap 也靠它)
 *   - 签发路径每 host 每 90d 一次,低频,~20ms/次可接受
 *   - 私钥全程用临时文件传递(mode 0600,完工即 unlink)— 命令行参数不泄露 key
 *
 * 不做的:
 *   - OCSP/CRL 文件(M1:cert 撤销通过更新 compute_hosts.agent_cert_fingerprint_sha256 + 内存 cache 生效)
 *   - intermediate CA(直签 leaf;两人团队不需要多层)
 *   - key rotation(CA key 10y 不动;泄露走灾难流程重建)
 */

import { createHash } from "node:crypto";
import { SPIFFE_NS, MASTER_SPIFFE_URI, hostSpiffeUri, extractHostUuidFromSpiffe } from "../crypto/computeHostProof.js";
import {
  CaError, certFingerprintSha256, certValidity, extractSpiffeUris,
  issueHostCertificate, verifyComputeChain,
} from "../crypto/computeCertificates.js";

export { CaError, certFingerprintSha256, certValidity, extractSpiffeUris, MASTER_SPIFFE_URI, hostSpiffeUri, extractHostUuidFromSpiffe };
export { caDir, leafDays } from "../configRegistry/certificateSettings.js";
export { ensureCa, ensureMasterLeaf, type CaMaterial, type MasterLeafMaterial } from "../crypto/computeCertificates.js";

/**
 * 为某 host 的 CSR 签 leaf。
 *
 * worker 本地 `openssl req -new -newkey ec:... -keyout ... -out ...` 生成 CSR,
 * scp 到 master,master 调这个函数签,再 scp cert 回去。
 */
export interface SignHostLeafResult {
  certPem: string;
  fingerprintSha256: string;
  notBefore: Date;
  notAfter: Date;
}

export async function signHostLeafCsr(
  hostUuid: string,
  csrPem: string,
): Promise<SignHostLeafResult> {
  const cert = await issueHostCertificate(hostUuid, csrPem);
  const fp = await certFingerprintSha256(cert);
  const { notBefore, notAfter } = await certValidity(cert);
  return { certPem: cert, fingerprintSha256: fp, notBefore, notAfter };
}

// ─── 对端 cert 校验(识别 host_uuid) ──────────────────────────────────

export interface VerifiedPeer {
  /** 从 SAN URI 解出的 host uuid;master 对端则为 null。 */
  hostUuid: string | null;
  isMaster: boolean;
  fingerprintSha256: string;
  notAfter: Date;
}

/**
 * 把对端出示的 leaf(PEM)做完整验证:
 *   1. openssl verify 链到本地 CA
 *   2. 解 SAN URI,必须是 spiffe://openclaude/{master | host/<uuid>}
 *   3. 校验 notBefore ≤ now ≤ notAfter
 *   4. 算 sha256 指纹(caller 之后对照 compute_hosts.agent_cert_fingerprint_sha256)
 *
 * **不在这里查 DB**(避免 cert 验证被动触发 DB I/O);fingerprint 比对由调用方做。
 */
export async function verifyPeerLeaf(certPem: string): Promise<VerifiedPeer> {
  await verifyComputeChain(certPem);

  // 2. SAN URI
  const uris = await extractSpiffeUris(certPem);
  if (uris.length === 0) {
    throw new CaError("verify", "peer cert has no SAN URI");
  }
  const spiffe = uris.find((u) => u.startsWith(SPIFFE_NS + "/"));
  if (!spiffe) {
    throw new CaError("verify", `peer cert SAN URI not in namespace: ${uris.join(",")}`);
  }
  let hostUuid: string | null = null;
  let isMaster = false;
  if (spiffe === MASTER_SPIFFE_URI) {
    isMaster = true;
  } else {
    hostUuid = extractHostUuidFromSpiffe(spiffe);
    if (!hostUuid) {
      throw new CaError("verify", `peer cert SAN URI malformed: ${spiffe}`);
    }
  }

  // 3. 有效期
  const { notBefore, notAfter } = await certValidity(certPem);
  const now = Date.now();
  if (now < notBefore.getTime() || now > notAfter.getTime()) {
    throw new CaError(
      "verify",
      `peer cert outside validity window: ${notBefore.toISOString()} .. ${notAfter.toISOString()}`,
    );
  }

  // 4. 指纹
  const fp = await certFingerprintSha256(certPem);

  return { hostUuid, isMaster, fingerprintSha256: fp, notAfter };
}

/** 便捷:DER 的 sha256(不经 openssl,对已经 parse 过的 cert buffer)。 */
export function sha256DerHex(der: Buffer): string {
  return createHash("sha256").update(der).digest("hex");
}
