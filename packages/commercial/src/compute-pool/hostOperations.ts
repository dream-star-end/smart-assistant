/** Compute-pool lifecycle operations. Admin authorization and audit remain at the command boundary. */
import { randomBytes, randomUUID } from "node:crypto";
import { HttpError } from "../http/util.js";
import type { Logger } from "../logging/logger.js";
import { getBaselineServer } from "./baselineServer.js";
import { encryptSshPassword, encryptAgentPsk } from "./crypto.js";
import { getBaselineVersion as rpcGetBaselineVersion, hostRowToTarget } from "./nodeAgentClient.js";
import { bootstrapHost } from "./nodeBootstrap.js";
import * as queries from "./queries.js";
import type { ComputeHostRow, ComputeHostStatus } from "./types.js";

export interface HostEnrollment {
  name: string;
  host: string;
  ssh_port: number;
  ssh_user: string;
  password: string;
  agent_port: number;
  bridge_cidr: string;
  max_containers: number;
  expires_at: Date | null;
}

/** Bind both credentials to one host id and enqueue bootstrap only after INSERT succeeds.
 * Neither the encrypted fields nor the plaintext PSK leave this operation. */
export async function enrollComputeHost(
  input: HostEnrollment,
  log: Logger,
): Promise<{ id: string; status: ComputeHostStatus }> {
  // 预生成 UUID → 加密用它绑 AAD → INSERT 用同一个
  const hostId = randomUUID();
  const sshEnc = encryptSshPassword(hostId, input.password);
  const pskPlain = randomBytes(32);
  let pskEnc: ReturnType<typeof encryptAgentPsk>;
  try {
    pskEnc = encryptAgentPsk(hostId, pskPlain);
  } finally {
    pskPlain.fill(0);
  }

  // `getHostByName` 预检只缓解 race 的一小部分——两个并发 create 仍可能都通过预检
  // 走到 INSERT,此时 DB 的 unique(name) 约束会抛 23505。兜底一次映射成 409,
  // 避免把业务语义退化成 500。
  let row: ComputeHostRow;
  try {
    row = await queries.createHost({
      id: hostId,
      name: input.name,
      host: input.host,
      sshPort: input.ssh_port,
      sshUser: input.ssh_user,
      agentPort: input.agent_port,
      sshPasswordNonce: sshEnc.nonce,
      sshPasswordCt: sshEnc.ciphertext,
      agentPskNonce: pskEnc.nonce,
      agentPskCt: pskEnc.ciphertext,
      maxContainers: input.max_containers,
      bridgeCidr: input.bridge_cidr,
      expiresAt: input.expires_at,
    });
  } catch (err) {
    if (err && typeof err === "object" && (err as { code?: string }).code === "23505") {
      throw new HttpError(409, "DUPLICATE_NAME", `host name '${input.name}' already exists`);
    }
    throw err;
  }

  // 异步 kick off bootstrap —— admin UI 立即看到 bootstrapping,轮询 bootstrap-log
  // 观察 step。bootstrap 内部自己 markBootstrapResult(成功 ready / 失败 broken)。
  // 用 setImmediate 避开同一 tick 的 unhandledRejection,更容易观测。
  setImmediate(() => {
    bootstrapHost({
      hostId: row.id,
      bridgeCIDR: input.bridge_cidr,
      agentPort: input.agent_port,
    })
      .then((result) => {
        log.info("bootstrap finished", { hostId: row.id, kind: result.kind });
      })
      .catch((err) => {
        log.error("bootstrap threw unexpectedly", {
          hostId: row.id,
          err: err instanceof Error ? err.message : String(err),
        });
      });
  });

  return { id: row.id, status: row.status };
}

/** Compute a transient activity snapshot without persisting request counters. */
export async function readHostActivity() {
  const hosts = await queries.listAllHostsForAdmin();
  // 0045:in-memory 5min 滑动窗口计数器(/v1/messages 上行请求,见 hostReqCounter.ts)。
  // 仅在 admin response 时合并,不入库。
  const { getHostReqCount5m } = await import("../compute-pool/hostReqCounter.js");
  return hosts.map((host) => ({ ...host, requestCount5m: getHostReqCount5m(host.row.id) }));
}

export interface BaselineVersionPerHost {
  host_id: string;
  name: string;
  remote_version: string | null;
  err: string | null;
}

/** Probe only eligible remote agents; partial failures never discard other hosts. */
export async function probeHostBaselines() {
  // master 侧:baselineServer 可能未初始化(启动序列相关)→ 降级返 null + err,不 500
  let masterVersion: string | null = null;
  let masterErr: string | null = null;
  try {
    masterVersion = getBaselineServer().getVersion() || null;
  } catch (e) {
    masterErr = e instanceof Error ? e.message : String(e);
  }

  const hosts = await queries.listAllHosts();
  const perHostResults = await Promise.allSettled(
    hosts
      .filter((h) => h.name !== "self" && h.status !== "revoked") // self 不跑 node-agent;A3:跳过 revoked
      .map(async (row): Promise<BaselineVersionPerHost> => {
        try {
          // A3/B8 — 已在上面 filter 掉 revoked;这里再 requireFingerprint 保证缺 pin 的 host
          // 也 fail-closed(与 service 路径对齐:任何 outbound node-agent 接触都要求 pinned fp)。
          const target = hostRowToTarget(row);
          target.requireFingerprint = true;
          const v = await rpcGetBaselineVersion(target, { timeoutMs: 5000 });
          return { host_id: row.id, name: row.name, remote_version: v || null, err: null };
        } catch (e) {
          return {
            host_id: row.id,
            name: row.name,
            remote_version: null,
            err: e instanceof Error ? e.message : String(e),
          };
        }
      }),
  );
  return { masterVersion, masterErr, perHostResults };
}
