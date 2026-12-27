/**
 * Shared compute CA and certificate I/O. Keep OpenSSL, private file handling
 * and raw signing options local. Peer identity matching stays in the pool.
 */
import { caDir, leafDays, masterCertIpSansRaw } from "../configRegistry/certificateSettings.js";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { computeClientAddresses } from "../transport/computeClientAddresses.js";

import { MASTER_SPIFFE_URI, hostSpiffeUri } from "./computeHostProof.js";

const CA_KEY_FILE = "ca.key";
const CA_CRT_FILE = "ca.crt";
const MASTER_KEY_FILE = "master.key";
const MASTER_CRT_FILE = "master.crt";

// ─── 错误类型 ───────────────────────────────────────────────────────────

export class CaError extends Error {
  constructor(
    readonly stage: "init" | "sign" | "verify" | "fs",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CaError";
  }
}

// ─── openssl 包装 ───────────────────────────────────────────────────────

type OpensslStage = "init" | "sign" | "verify";

async function opensslRun(
  args: string[],
  stdin?: string,
  stage: OpensslStage = "sign",
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("openssl", args, { stdio: ["pipe", "pipe", "pipe"] });
    const outBufs: Buffer[] = [];
    const errBufs: Buffer[] = [];
    let outBytes = 0;
    const MAX = 4 * 1024 * 1024;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new CaError(stage, `openssl ${args[0]} timeout`));
    }, 30_000);

    child.stdout.on("data", (c: Buffer) => {
      outBytes += c.length;
      if (outBytes > MAX) {
        child.kill("SIGKILL");
        return;
      }
      outBufs.push(c);
    });
    child.stderr.on("data", (c: Buffer) => errBufs.push(c));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new CaError(stage, `openssl spawn failed: ${err.message}`, { cause: err }));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const stderr = Buffer.concat(errBufs).toString("utf8").trim();
        reject(new CaError(
          stage,
          `openssl ${args[0]} exit ${code}: ${stderr.slice(0, 500)}`,
        ));
        return;
      }
      resolve(Buffer.concat(outBufs).toString("utf8"));
    });

    if (stdin !== undefined) {
      child.stdin.end(stdin);
    } else {
      child.stdin.end();
    }
  });
}

/**
 * 生成 ECDSA P-256 keypair。返 PEM 字符串。
 * 写文件以便 openssl 后续 CLI 读取;调用方用完需 unlink。
 */
async function genEcdsaKeyPem(): Promise<string> {
  return opensslRun(["ecparam", "-name", "prime256v1", "-genkey", "-noout"], undefined, "init");
}

async function writeMode(file: string, data: string, mode: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data, { mode });
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** 计算 cert (DER) 的 sha256 指纹,lowercase hex。 */
export async function certFingerprintSha256(certPem: string): Promise<string> {
  // openssl x509 -noout -fingerprint -sha256 → "sha256 Fingerprint=AA:BB:..."
  const out = await opensslRun(
    ["x509", "-noout", "-fingerprint", "-sha256"],
    certPem,
    "verify",
  );
  const m = /Fingerprint=([0-9A-F:]+)/i.exec(out);
  if (!m) throw new CaError("verify", "cannot parse openssl fingerprint output");
  return m[1]!.replace(/:/g, "").toLowerCase();
}

/** Parse cert notBefore/notAfter → Date */
export async function certValidity(certPem: string): Promise<{ notBefore: Date; notAfter: Date }> {
  // openssl x509 -noout -startdate -enddate
  const out = await opensslRun(
    ["x509", "-noout", "-startdate", "-enddate"],
    certPem,
    "verify",
  );
  const mb = /notBefore=(.+)/.exec(out);
  const ma = /notAfter=(.+)/.exec(out);
  if (!mb || !ma) throw new CaError("verify", "cannot parse cert dates");
  const nb = new Date(mb[1]!.trim());
  const na = new Date(ma[1]!.trim());
  if (Number.isNaN(nb.getTime()) || Number.isNaN(na.getTime())) {
    throw new CaError("verify", "cert dates unparseable");
  }
  return { notBefore: nb, notAfter: na };
}

/** Extract SAN URIs from cert. 本 MVP 我们只放一个,返数组以防多个。 */
export async function extractSpiffeUris(certPem: string): Promise<string[]> {
  // openssl x509 -noout -ext subjectAltName
  //   prints: "X509v3 Subject Alternative Name: \n    URI:spiffe://.../host/<uuid>"
  const out = await opensslRun(
    ["x509", "-noout", "-ext", "subjectAltName"],
    certPem,
    "verify",
  );
  const uris: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    // 同一行可能是 "URI:foo, URI:bar"(openssl 用 ",\s*" 分隔 SAN 项)
    for (const part of line.split(/,\s*/)) {
      const m = /URI:(\S+)/.exec(part.trim());
      if (m) uris.push(m[1]!);
    }
  }
  return uris;
}

// ─── CA 自举 ────────────────────────────────────────────────────────────

export interface CaMaterial {
  caCertPem: string;
  /** 路径(不是内容),供 openssl 命令行传参。master key 不出内存就不可能。 */
  caKeyPath: string;
  caCertPath: string;
}

/**
 * 确保 CA 文件存在;没有就生成。幂等(多进程并发时,后来者看到已生成就复用)。
 * 返 CA material(key 内容 *不* 返,避免在 JS 堆里扩散)。
 */
export async function ensureCa(): Promise<CaMaterial> {
  const dir = caDir();
  const keyPath = path.join(dir, CA_KEY_FILE);
  const crtPath = path.join(dir, CA_CRT_FILE);

  if (!(await exists(keyPath)) || !(await exists(crtPath))) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    // 生成 CA key
    const caKey = await genEcdsaKeyPem();
    await writeMode(keyPath, caKey, 0o600);
    // 生成 self-signed CA cert(10y)
    // subj: /CN=openclaude-compute-pool-ca
    const caCrt = await opensslRun(
      [
        "req", "-new", "-x509", "-nodes",
        "-key", keyPath,
        "-days", "3650",
        "-subj", "/CN=openclaude-compute-pool-ca",
        "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext", "keyUsage=critical,keyCertSign,cRLSign",
      ],
      undefined,
      "init",
    );
    await writeMode(crtPath, caCrt, 0o644);
  }

  const caCertPem = await fs.readFile(crtPath, "utf8");
  return { caCertPem, caKeyPath: keyPath, caCertPath: crtPath };
}

/**
 * 确保 master leaf(master.{key,crt})存在或已过 renew 阈值。
 * 返 master cert material 供 nodeAgentClient TLS client 用。
 */
export interface MasterLeafMaterial {
  certPem: string;
  keyPath: string;
  certPath: string;
  fingerprintSha256: string;
  notAfter: Date;
}

export async function ensureMasterLeaf(): Promise<MasterLeafMaterial> {
  const ca = await ensureCa();
  const dir = caDir();
  const keyPath = path.join(dir, MASTER_KEY_FILE);
  const crtPath = path.join(dir, MASTER_CRT_FILE);

  let needGen = false;
  if (!(await exists(keyPath)) || !(await exists(crtPath))) {
    needGen = true;
  } else {
    const cur = await fs.readFile(crtPath, "utf8");
    const { notAfter } = await certValidity(cur);
    const msLeft = notAfter.getTime() - Date.now();
    if (msLeft < 30 * 24 * 3600 * 1000) needGen = true; // 30d 续期窗口
  }

  if (needGen) {
    const masterKey = await genEcdsaKeyPem();
    await writeMode(keyPath, masterKey, 0o600);
    // 读 env OPENCLAUDE_MASTER_CERT_IP_SANS(逗号分隔 IP 列表),去重 + isIP 校验。
    // 未设 / 全部非法 → ipSans 为空 → 退化到纯 URI SAN(历史行为)。
    // 注:renew 触发仅看 notAfter < 30d,env 变更不自动触发重签;运维需手动删
    // master.{key,crt} + 重启 commercial 才能吸收新 IP SAN(一次性动作)。
    const ipSans = computeClientAddresses(masterCertIpSansRaw());
    const cert = await signLeafFromCaKey({
      ca,
      subjectKeyPath: keyPath,
      isHostCsr: false,
      csrPem: undefined,
      spiffeUri: MASTER_SPIFFE_URI,
      cn: "openclaude-master",
      days: leafDays(),
      ipSans,
    });
    await writeMode(crtPath, cert, 0o644);
  }

  const certPem = await fs.readFile(crtPath, "utf8");
  const fp = await certFingerprintSha256(certPem);
  const { notAfter } = await certValidity(certPem);
  return {
    certPem,
    keyPath,
    certPath: crtPath,
    fingerprintSha256: fp,
    notAfter,
  };
}

// ─── 签 leaf cert ───────────────────────────────────────────────────────

interface SignLeafArgs {
  ca: CaMaterial;
  /** 给 master 用:subjectKeyPath(我们自己生成私钥)。给 host 用:csrPem(worker 给的)。 */
  subjectKeyPath?: string;
  csrPem?: string;
  isHostCsr: boolean;
  spiffeUri: string;
  cn: string;
  days: number;
  /**
   * 可选 IP SAN 列表。master leaf 用 —— 远端 node-agent(Go 标准 TLS)走 IP 直连
   * master baseline server 需要 IP 匹配。host leaf 不用(SAN URI + fingerprint pin 已够)。
   * 每个元素应是合法 IPv4/IPv6;调用方负责校验。
   */
  ipSans?: readonly string[];
}

async function signLeafFromCaKey(args: SignLeafArgs): Promise<string> {
  // 写 ext conf 文件:SAN URI + keyUsage + extendedKeyUsage
  // serverAuth + clientAuth(双角色:既可作 node-agent 入站 server cert,
  // 也可作 proxy-agent 出站 client cert)
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "oc-leaf-"));
  try {
    const extPath = path.join(tmp, "ext.cnf");
    // subjectAltName 支持内联多值列表:`URI:..., IP:..., IP:...`。openssl -extfile 可解析。
    const sanParts = [`URI:${args.spiffeUri}`];
    if (args.ipSans && args.ipSans.length > 0) {
      for (const ip of args.ipSans) sanParts.push(`IP:${ip}`);
    }
    const extBody = [
      `subjectAltName = ${sanParts.join(", ")}`,
      "basicConstraints = critical, CA:FALSE",
      "keyUsage = critical, digitalSignature, keyEncipherment",
      "extendedKeyUsage = serverAuth, clientAuth",
      "",
    ].join("\n");
    await fs.writeFile(extPath, extBody, { mode: 0o600 });

    if (args.isHostCsr) {
      if (!args.csrPem) throw new CaError("sign", "csrPem required for host leaf");
      const csrPath = path.join(tmp, "csr.pem");
      const outPath = path.join(tmp, "cert.pem");
      // openssl -set_serial 对 ASN.1 INTEGER 的正负性要求严格:
    // 高位 bit = 1 会被解释成负数导致签发失败。clear top bit 保证永远是正整数。
    const serialBuf = randomBytes(8);
    serialBuf[0]! &= 0x7f;
    const serialHex = serialBuf.toString("hex");
      await fs.writeFile(csrPath, args.csrPem, { mode: 0o600 });
      await opensslRun([
        "x509", "-req",
        "-in", csrPath,
        "-CA", args.ca.caCertPath,
        "-CAkey", args.ca.caKeyPath,
        "-set_serial", `0x${serialHex}`,
        "-days", String(args.days),
        "-extfile", extPath,
        "-sha256",
        "-out", outPath,
      ]);
      return await fs.readFile(outPath, "utf8");
    }

    // master leaf: 用 subjectKeyPath 自己造 CSR 再签
    if (!args.subjectKeyPath) throw new CaError("sign", "subjectKeyPath required for self leaf");
    const csrPath = path.join(tmp, "master.csr");
    const outPath = path.join(tmp, "master.crt");
    await opensslRun([
      "req", "-new", "-nodes",
      "-key", args.subjectKeyPath,
      "-subj", `/CN=${args.cn}`,
      "-out", csrPath,
    ]);
    // openssl -set_serial 对 ASN.1 INTEGER 的正负性要求严格:
    // 高位 bit = 1 会被解释成负数导致签发失败。clear top bit 保证永远是正整数。
    const serialBuf = randomBytes(8);
    serialBuf[0]! &= 0x7f;
    const serialHex = serialBuf.toString("hex");
    await opensslRun([
      "x509", "-req",
      "-in", csrPath,
      "-CA", args.ca.caCertPath,
      "-CAkey", args.ca.caKeyPath,
      "-set_serial", `0x${serialHex}`,
      "-days", String(args.days),
      "-extfile", extPath,
      "-sha256",
      "-out", outPath,
    ]);
    return await fs.readFile(outPath, "utf8");
  } finally {
    // 清临时文件(best-effort)
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

export async function issueHostCertificate(hostUuid: string, csrPem: string): Promise<string> {
  const ca = await ensureCa();
  return signLeafFromCaKey({
    ca,
    csrPem,
    isHostCsr: true,
    spiffeUri: hostSpiffeUri(hostUuid),
    cn: `host-${hostUuid}`,
    days: leafDays(),
  });
}

export async function verifyComputeChain(certPem: string): Promise<void> {
  const ca = await ensureCa();
  // 1. chain 验证
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "oc-verify-"));
  try {
    const certPath = path.join(tmp, "peer.crt");
    await fs.writeFile(certPath, certPem, { mode: 0o600 });
    try {
      await opensslRun(
        ["verify", "-CAfile", ca.caCertPath, certPath],
        undefined,
        "verify",
      );
    } catch (e) {
      throw new CaError("verify", "peer cert chain verification failed", { cause: e as Error });
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
