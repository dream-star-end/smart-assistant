/**
 * v3 file proxy — HOST 侧 bridge secret 加载器。
 *
 * **作用**:HOST commercial 层给每个容器算一把 per-container nonce:
 *
 *   OC_BRIDGE_NONCE = HMAC_SHA256(rootSecret, containerId)
 *
 * 由 supervisor 在容器启动时作为 env 注入容器内部 gateway,容器处理 /api/file /
 * /api/media/* 请求前,拿 HTTP 请求头 `X-OpenClaude-Bridge-Nonce` 与 env 里的
 * OC_BRIDGE_NONCE 做 timingSafeEqual;HOST 侧 containerFileProxy 在转发前用同一
 * rootSecret 重新计算并写入请求头。容器端不持有 rootSecret,只持有自己那一份 nonce。
 *
 * **为什么要持久化**:若每次 HOST 重启都随机生成新 secret,容器 env 里 nonce 还是
 * 旧值 → /healthz 仍广播 `file-proxy-v1`,但真实 bypass 会 401,得等 supervisor 下次
 * force-recreate 容器才能恢复,窗口不可预测。落盘持久化后 HOST 重启 idempotent。
 *
 * **为什么不做 r6 那套 lstat/owner/EXCL/mode 复杂校验**:`/var/lib/openclaude` 在
 * HOST 本机,systemd `StateDirectory=openclaude` 默认创建为 root:root 0700。在它
 * 里面放一个 0600 文件的假想威胁 = 本机 root 已被攻破,此时 HMAC key 本就保不住。
 * 过度防护只会增加 bootstrap 失败路径。
 *
 * **部署前提**(见 v3-file-return-spec-mvp.md §5):
 *   - systemd unit 必须含 `StateDirectory=openclaude`
 *   - 首次挂载后 `/var/lib/openclaude` 已是 root:root 0700
 */

import { createHmac, randomBytes } from "node:crypto";
import { hmacSha256HexUtf8 } from "./crypto/requestDigest.js";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_BRIDGE_SECRET_PATH = "/var/lib/openclaude/.v3-bridge-secret";

/**
 * **WeChat broker inbound 通道 nonce 派生**(D3d HMAC 派生方案 B')。
 *
 * 与 file-proxy 反向(file-proxy 是 master 反代回容器,HMAC 输入 = 纯 containerId,hex 64);
 * inbound 是 master broker 主动 POST 到容器 `/internal/v3/wechat-inbound`,HMAC 输入加 `inbound:`
 * 前缀做 **domain separation**:即便有人拿到一个 file-proxy nonce 也无法当 inbound nonce 用,
 * 反之亦然 —— 两份输出落在 HMAC 不同子域,空间不重叠。
 *
 * **编码差异**:file-proxy 历史落地是 hex 64(32 byte * 2 chars),inbound 故意改成 base64url
 * 32B(43 chars,无 padding)。差异是 *signal*:env 名 `OPENCLAUDE_INBOUND_NONCE` 与
 * `OC_BRIDGE_NONCE` 一眼可区分,运维 / log grep 时不会混淆;同时避免容器侧任何"复用 file-proxy
 * 校验函数"的捷径冲动。Codex r4 note 2 明确禁止两个 nonce 共用编码。
 *
 * 入参 containerId 可以是 number 或 string(supervisor 那边 row.id 是 number,但调用方多 String()
 * 化以保字面一致)— 内部统一 String() 后喂给 HMAC,避免 buffer/number 模糊。
 */
export function computeInboundNonce(secret: string, containerId: number | string): string {
  return createHmac("sha256", secret)
    .update(`inbound:${String(containerId)}`)
    .digest("base64url");
}

/** Legacy file/API bridge wire contract. Do not substitute the domain-separated
 * inbound nonce above: both the input and the encoding are different. */
export function computeBridgeNonce(secret: string, containerId: number | string): string {
  return hmacSha256HexUtf8(secret, String(containerId));
}

/**
 * Snapshot the host-state directory itself, never a symlink target.
 * Consumers decide which owner/mode mismatches are fatal; no creation here.
 */
export function inspectHostStateDirectory(dir: string) {
  const st = lstatSync(dir);
  return {
    kind: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : "other",
    owner: st.uid,
    permissions: st.mode & 0o777,
  } as const;
}

/**
 * Codex R1/R2 SHOULD-4:启动时 self-check `/var/lib/openclaude` 的 owner/mode/symlink。
 *
 * systemd StateDirectory 生效时一定是 root:root 0700 实目录。
 * - symlink / not-directory:**throw**(fail-closed)—— attacker 用 symlink 把 secret
 *   引流到 world-writable / 别的用户目录是明确攻击面,不能只 log 继续。
 * - mode ≠ 0o700 或 owner ≠ root:**log 警告继续** —— 降级环境手工 mkdir 常见,
 *   运维看 journalctl 自行调整,不值得拖垮整个 HOST 启动。
 */
export function checkDirIntegrity(dir: string, log: (msg: string) => void): void {
  let st: ReturnType<typeof inspectHostStateDirectory>;
  try {
    st = inspectHostStateDirectory(dir);
  } catch (e) {
    // Mostly ENOENT — 目录还没建,下面 mkdir 会兜底。
    log(`bridge_secret_dir_stat_failed path=${dir} err=${(e as Error)?.message ?? String(e)}`);
    return;
  }
  if (st.kind === "symlink") {
    throw new Error(`bridge secret dir is a symlink (refusing): ${dir}`);
  }
  if (st.kind !== "directory") {
    throw new Error(`bridge secret dir is not a directory (refusing): ${dir}`);
  }
  const mode = st.permissions;
  if (mode !== 0o700) {
    log(`bridge_secret_dir_mode_unexpected path=${dir} mode=0o${mode.toString(8)} expected=0o700`);
  }
  if (st.owner !== 0) {
    log(`bridge_secret_dir_owner_unexpected path=${dir} uid=${st.owner} expected=0`);
  }
}

/**
 * Host state is replaced by rename, not mutated through this read path.
 * Do not cache file contents here: each owner validates before updating its own stamp.
 * A disappearance *after* stat must propagate rather than authorize initialization.
 */
export function readHostStateUpdate(path: string, cachedStamp: string | null):
  | { kind: "missing" }
  | { kind: "unchanged" }
  | { kind: "changed"; stamp: string; text: string } {
  let st: import("node:fs").Stats;
  try {
    st = statSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw err;
  }
  const stamp = `${st.ino}:${st.mtimeMs}:${st.size}`;
  if (stamp === cachedStamp) return { kind: "unchanged" };
  return { kind: "changed", stamp, text: readFileSync(path, "utf8") };
}

/**
 * 加载 or 初始化 bridge secret(32 byte hex)。
 *
 * - 已存在且内容为合法 64 位小写 hex → 原样返回
 * - 不存在 / 损坏 → 生成新 secret,0o600 写入;同步 chmod 防 umask 干扰
 *
 * 测试可传 `path` 覆盖目标文件位置,避免污染 /var/lib/openclaude。
 */
export function loadOrCreateBridgeSecret(
  path: string = DEFAULT_BRIDGE_SECRET_PATH,
  log: (msg: string) => void = (m) => console.warn(m),
): string {
  const dir = dirname(path);
  checkDirIntegrity(dir, log);
  const update = readHostStateUpdate(path, null);
  if (update.kind === "changed") {
    const s = update.text.trim();
    if (/^[0-9a-f]{64}$/.test(s)) return s;
    // 文件存在但内容被篡改 / 残缺 → 下方重新生成覆写
  }
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = randomBytes(32).toString("hex");
  writeFileSync(path, `${s}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return s;
}
