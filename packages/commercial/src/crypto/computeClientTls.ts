/** A single certificate generation for node RPC and egress proxy clients. */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { ensureCa, ensureMasterLeaf } from "./computeCertificates.js";

// ─── Master TLS material 缓存 ─────────────────────────────────────────

interface MasterTlsMaterial {
  key: Buffer;
  cert: Buffer;
  ca: Buffer;
  notAfter: Date;
  /**
   * cert PEM 字节的 sha256 前 16 hex(64-bit 熵足够区分续期版本)。
   * 用作 egressDispatcher cache key 的一部分:master leaf 续期 → version 变 → 旧 ProxyAgent
   * 自动失效,避免新连接继续出示老 cert(节点 :9444 端会基于 SAN 拒绝)。
   * 用 PEM 而非 DER 算:省一步 PEM→DER 转换;PEM 与 DER 一一对应,版本变化检测等价。
   */
  version: string;
}

let cachedMaster: MasterTlsMaterial | null = null;
let cachedMasterLoadedAt = 0;
const MASTER_RELOAD_CHECK_MS = 60_000; // 1 分钟看一次是否要续期

export async function getMasterTls(): Promise<MasterTlsMaterial> {
  const now = Date.now();
  if (cachedMaster && now - cachedMasterLoadedAt < MASTER_RELOAD_CHECK_MS) {
    return cachedMaster;
  }
  const leaf = await ensureMasterLeaf();
  const ca = await ensureCa();
  const [key, cert, caBuf] = await Promise.all([
    fs.readFile(leaf.keyPath),
    fs.readFile(leaf.certPath),
    fs.readFile(ca.caCertPath),
  ]);
  const version = createHash("sha256").update(cert).digest("hex").slice(0, 16);
  cachedMaster = { key, cert, ca: caBuf, notAfter: leaf.notAfter, version };
  cachedMasterLoadedAt = now;
  return cachedMaster;
}

/** 测试 / 续期后调用清缓存。 */
export function invalidateMasterTlsCache(): void {
  cachedMaster = null;
  cachedMasterLoadedAt = 0;
}

/**
 * Master TLS material + 版本 hash,供 egressDispatcher 构造 mTLS ProxyAgent。
 *
 * 版本来源:cert PEM 字节的 sha256 前 16 hex。master leaf 续期 → version 变 →
 * dispatcher cache key 变 → 旧 ProxyAgent 自动失效,新连接以新 cert 出口。
 *
 * 1 分钟内多次调用复用同一 material;cert renewal 周期(月级)远长于此,
 * 实际不会有"续期完仍用旧 cert"的窗口。
 */
export async function getMasterTlsForEgress(): Promise<{
  key: Buffer;
  cert: Buffer;
  ca: Buffer;
  version: string;
}> {
  const m = await getMasterTls();
  return { key: m.key, cert: m.cert, ca: m.ca, version: m.version };
}
