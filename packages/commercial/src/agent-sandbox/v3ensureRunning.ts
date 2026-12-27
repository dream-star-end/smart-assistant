/**
 * V3 Phase 3D — userChatBridge ↔ v3 supervisor 接入层(见 docs/v3/02-DEVELOPMENT-PLAN.md §9.3 Task 3D)。
 *
 *   bridge(uid) → status = getV3ContainerStatus(uid)
 *     - null → provisionV3Container(uid)
 *     - 'provisioning'(young cid=NULL) → 短重试等待(不误销毁在途容器)
 *     - 'stopped'/'missing' → stopAndRemove + provision
 *     - 'running' → waitContainerReady(boundIp, port) → { host, port }
 *   抛 ContainerUnreadyError(retryAfterSec, reason) → bridge close 4503;其它错 → 1011。
 */

import { shouldForceStaleImageRecycle } from "../configRegistry/computeSettings.js";
import { RUNTIME_RECYCLE_DRAIN_PATH } from "@openclaude/protocol";
import {
  acquireContainerStopInFlight,
  clearContainerCrashFence,
  isContainerCrashFenced,
  isContainerStopInFlight,
  isContainerStopTainted,
  markContainerCrashFenced,
} from "../dispatch/containerStopFence.js";
import {
  DEFAULT_HEALTHZ_SELF_HEAL_COLD_START_GRACE_MS,
  DEFAULT_HEALTHZ_SELF_HEAL_COOLDOWN_MS,
  DEFAULT_HEALTHZ_SELF_HEAL_MIN_FAILURES,
  DEFAULT_HEALTHZ_SELF_HEAL_RESET_GAP_MS,
  DEFAULT_HEALTHZ_SELF_HEAL_UNREADY_DURATION_MS,
  V3HealthzSelfHealTracker,
  type V3HealthzSelfHealConfig,
  type V3HealthzSelfHealEvent,
} from "./v3HealthzSelfHeal.js";
export type { V3HealthzSelfHealConfig, V3HealthzSelfHealEvent };
import { ContainerUnreadyError } from "../types/containerErrors.js";
import { SupervisorError, type SupervisorErrorCode } from "./types.js";
import {
  buildDrainRequestHeaders,
  convergeRetiringContainerNonForce,
  gracefulLocalRetirement,
  parseDrainResponseJson,
  readRemoteRuntimeRecycleDrainStatus,
  type RuntimeRecycleDrainResponseMeta,
} from "./v3retireCleanup.js";
export type { RuntimeRecycleDrainResponseMeta };
import {
  getV3ContainerStatus,
  markV3ContainerActivity,
  provisionV3Container,
  stopAndRemoveV3Container,
  V3_CONTAINER_PORT,
  type V3SupervisorDeps,
  type V3ContainerStatus,
} from "./v3supervisor.js";
import { findOpenByUser, type OpenMigrationSummary } from "./v3migrationLedger.js";
import type { QueryRunner } from "../db/queries.js";
import { safeEnqueueAlert } from "../admin/alertOutbox.js";
import { EVENTS } from "../admin/alertEvents.js";
import {
  waitContainerReady,
  DEFAULT_READINESS_TIMEOUT_MS,
  DEFAULT_READINESS_TIMEOUT_REMOTE_MS,
  DEFAULT_READINESS_INTERVAL_MS,
  DEFAULT_HTTP_PROBE_MS,
  DEFAULT_WS_PROBE_MS,
  type WaitContainerReadyOptions,
  type ReadinessEndpoint,
} from "./v3readiness.js";
import {
  schedule as schedulePlacement,
  markHostCooldown,
  type SchedulePlacement,
} from "../compute-pool/nodeScheduler.js";
import { DataHostUnavailableError, NodePoolBusyError, NodePoolUnavailableError } from "../compute-pool/types.js";
import { getHostById, setQuarantined } from "../compute-pool/queries.js";
import {
  dialTunnelSocket,
  hostRowToTarget,
  type NodeAgentTarget,
  type TunnelDialOptions,
} from "../compute-pool/nodeAgentClient.js";
import { promoteOnce } from "../compute-pool/imagePromote.js";
import { observeContainerEnsureDuration } from "../admin/metrics.js";
import { isV5Channel } from "../runtimeChannel.js";
import { randomUUID } from "node:crypto";
import { basename as pathBasename } from "node:path";
import { request as httpRequest } from "node:http";
import {
  RUNTIME_RELEASE_LABEL_KEY,
  RUNTIME_BOOT_HASH_LABEL_KEY,
  RUNTIME_BUNDLE_REV_LABEL_KEY,
} from "./platformBundle.js";
import {
  RUNTIME_MOUNT_MODE_LABEL_KEY,
  RUNTIME_MOUNT_MODE_SYMLINK,
} from "./runtimeSymlinkMount.js";

/** 前端 retry-after 提示秒数(provision 中)。冷启平均 5-8s,5s 比较合理。 */
const RETRY_AFTER_PROVISIONING_SEC = 5;
const TRANSIENT_HOST_FAULT_COOLDOWN_MS = 60_000;
const RETRY_AFTER_HOST_FULL_SEC = 10;
const RETRY_AFTER_IMAGE_MISSING_SEC = 300;
const RETRY_AFTER_BASELINE_MISSING_SEC = 300;
const RETRY_AFTER_RUNTIME_ARTIFACT_INVALID_SEC = 300;
const RETRY_AFTER_MIGRATED_V5_SEC = 3;

export interface RuntimeArtifactFailureClass {
  retryAfterSec: number;
  reason: string;
  critical: boolean;
}
export function classifyRuntimeArtifactFailure(
  code: SupervisorErrorCode,
): RuntimeArtifactFailureClass | null {
  switch (code) {
    case "RuntimeActivationInProgress":
      return { retryAfterSec: RETRY_AFTER_PROVISIONING_SEC, reason: "activation_in_progress", critical: false };
    case "PlatformBundleInvalid":
      return { retryAfterSec: RETRY_AFTER_RUNTIME_ARTIFACT_INVALID_SEC, reason: "platform_bundle_invalid", critical: true };
    case "RuntimeReleaseInvalid":
      return { retryAfterSec: RETRY_AFTER_RUNTIME_ARTIFACT_INVALID_SEC, reason: "runtime_release_invalid", critical: true };
    case "RuntimePlacementInvalid":
      return { retryAfterSec: RETRY_AFTER_RUNTIME_ARTIFACT_INVALID_SEC, reason: "runtime_placement_invalid", critical: true };
    default:
      return null;
  }
}
const V5_RECYCLE_DRAIN_TIMEOUT_MS = 1_500;

export type RuntimeRecycleDrainResult = "accepted" | "busy" | "failed";

export interface RuntimeRecycleDrainRequestOptions {
  /** Only foreground, local, release-only probes. Never sent by retire or the idle reconciler. */
  turnTarget?: string;
  ownerToken?: string;
  mode?: "prepare" | "retire" | "cancel";
  onResponseMeta?: (meta: RuntimeRecycleDrainResponseMeta) => void;
  onConflictReason?: (reason?: string) => void;
  resolveTarget?: (hostId: string) => Promise<NodeAgentTarget>;
  dialTunnel?: (options: TunnelDialOptions) => ReturnType<typeof dialTunnelSocket>;
}

async function requestRemoteRuntimeRecycleDrain(
  bridgeSecret: string,
  status: V3ContainerStatus,
  timeoutMs: number,
  options: RuntimeRecycleDrainRequestOptions,
): Promise<RuntimeRecycleDrainResult> {
  const resolveTarget = options.resolveTarget ?? defaultResolveBridgeTunnelTarget;
  const dialTunnel = options.dialTunnel ?? dialTunnelSocket;
  let target: NodeAgentTarget | null = null;
  let socket: Awaited<ReturnType<typeof dialTunnelSocket>> | null = null;
  let pendingDial: ReturnType<typeof dialTunnelSocket> | null = null;
  let connectTimer: NodeJS.Timeout | null = null;
  try {
    target = await resolveTarget(status.hostId as string);
    pendingDial = dialTunnel({
      target,
      method: "POST",
      containerInternalId: status.dockerContainerId,
      pathAndQuery: `/internal/v3/runtime-recycle-drain?port=${V3_CONTAINER_PORT}`,
      headers: buildDrainRequestHeaders(bridgeSecret, status.containerId, options.ownerToken, options.mode),
      connectTimeoutMs: timeoutMs,
    });
    socket = await Promise.race([
      pendingDial,
      new Promise<never>((_, reject) => {
        connectTimer = setTimeout(
          () => reject(new Error("runtime recycle tunnel connect timeout")),
          timeoutMs,
        );
      }),
    ]);
    const code = await readRemoteRuntimeRecycleDrainStatus(socket, timeoutMs, options);
    if (code === 200) return "accepted";
    if (code === 409) return "busy";
    return "failed";
  } catch {
    if (!socket && pendingDial) {
      void pendingDial.then(
        (lateSocket) => { try { lateSocket.destroy(); } catch { /* */ } },
        () => {},
      );
    }
    return "failed";
  } finally {
    if (connectTimer) clearTimeout(connectTimer);
    try { socket?.destroy(); } catch { /* */ }
    try { target?.psk?.fill(0); } catch { /* */ }
  }
}

function requestLocalRuntimeRecycleDrain(
  bridgeSecret: string,
  status: V3ContainerStatus,
  timeoutMs: number,
  options: RuntimeRecycleDrainRequestOptions,
): Promise<RuntimeRecycleDrainResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RuntimeRecycleDrainResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = httpRequest({
      host: status.boundIp,
      port: status.port,
      path: RUNTIME_RECYCLE_DRAIN_PATH,
      method: "POST",
      headers: {
        ...buildDrainRequestHeaders(bridgeSecret, status.containerId, options.ownerToken, options.mode),
        ...(options.turnTarget && !options.ownerToken && !options.mode
          ? { "x-openclaude-turn-target": options.turnTarget } : {}),
      },
    }, (res) => {
      const code = res.statusCode ?? 0;
      const wantsBody = Boolean(options.onResponseMeta || (code === 409 && options.onConflictReason));
      if (wantsBody) {
        let rawBody = "";
        let streamFailed = false;
        const failTruncated = (): void => {
          if (streamFailed) return;
          streamFailed = true;
          options.onResponseMeta?.({ httpStatus: code, truncated: true });
          if (code === 409) options.onConflictReason?.(undefined);
          finish(code === 409 ? "busy" : "failed");
        };
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (rawBody.length < 4096) rawBody += chunk;
        });
        res.on("error", failTruncated);
        res.on("aborted", failTruncated);
        res.on("end", () => {
          if (streamFailed) return;
          if (!res.complete) {
            failTruncated();
            return;
          }
          const meta = parseDrainResponseJson(rawBody, code) ?? { httpStatus: code, truncated: true };
          options.onResponseMeta?.(meta);
          if (code === 409) options.onConflictReason?.(meta.reason);
          if (code === 200 && (!options.onResponseMeta || !meta.truncated)) finish("accepted");
          else if (code === 409) finish("busy");
          else finish("failed");
        });
        return;
      }
      res.resume();
      if (code === 200) finish("accepted");
      else if (code === 409) finish("busy");
      else finish("failed");
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("runtime recycle drain timeout")));
    req.once("error", () => finish("failed"));
    req.end();
  });
}

/** Authenticated v5 host→container turn-drain handshake. */
export async function requestRuntimeRecycleDrain(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  timeoutMs = V5_RECYCLE_DRAIN_TIMEOUT_MS,
  options: RuntimeRecycleDrainRequestOptions = {},
): Promise<RuntimeRecycleDrainResult> {
  const bridgeSecret = deps.bridgeSecret;
  if (!bridgeSecret) return "failed";
  return isRemoteHost(status.hostId, deps.selfHostId)
    ? requestRemoteRuntimeRecycleDrain(bridgeSecret, status, timeoutMs, options)
    : requestLocalRuntimeRecycleDrain(bridgeSecret, status, timeoutMs, options);
}

/**
 * ensureRunning 注入项 — 测试可以覆盖 readiness 探活实现。
 *
 * 字段沿用 3D 命名(向后兼容),但语义已改为 §3E 的 readiness:HTTP /healthz +
 * WS upgrade probe 双过 才算 ready。
 */
export interface EnsureRunningOptions {
  /** readiness 总超时,默认 10s(对应 §9.3 task 3E) */
  healthzTimeoutMs?: number;
  /** 轮询间隔,默认 200ms */
  healthzIntervalMs?: number;
  /** 单次 HTTP /healthz probe 超时,默认 1s */
  healthzProbeMs?: number;
  /** 单次 WS upgrade probe 超时,默认 1.5s(3E 新增) */
  wsProbeMs?: number;
  /** 测试钩子:覆盖 HTTP /healthz 探活 */
  probeHealthz?: () => Promise<boolean>;
  /** 测试钩子:覆盖 WS upgrade 探活(3E 新增) */
  probeWsUpgrade?: () => Promise<boolean>;
  /** 测试钩子:覆盖 setTimeout(主要给 fake-timer/排测试) */
  sleep?: (ms: number) => Promise<void>;
  /** 测试钩子:可注入"现在是几号"用于 timeout 计算 */
  now?: () => number;
  /** 测试钩子:覆盖 v5 stale-image drain handshake。 */
  requestRuntimeRecycleDrain?: (
    deps: V3SupervisorDeps,
    status: V3ContainerStatus,
  ) => Promise<RuntimeRecycleDrainResult>;
  /** @internal 测试隔离:避免并发 test 通过 process.env 串扰。 */
  runtimeChannelForTest?: "v3" | "v5";
  /** @internal 测试隔离:生产默认仍读 OC_V5_FORCE_STALE_IMAGE_RECYCLE。 */
  forceStaleImageRecycle?: boolean;
  /**
   * 测试钩子:跨 host 路径下用 hostId hydrate NodeAgentTarget(给 bridge 用)。
   * 默认实现:`getHostById` + `hostRowToTarget`。生产代码不必传。
   *
   * 重要:这个 target 的 psk 由 caller(bridge)持有,**不能**复用 readiness 那个
   * (waitContainerReady 在 finally 段 fill(0))。所以这里每次都现 hydrate 新 target。
   */
  resolveBridgeTunnelTarget?: (hostId: string) => Promise<NodeAgentTarget>;
  /**
   * OCV5-1050 P1-3: running-container `/healthz` continuous-unready self-heal thresholds
   * (cold-start grace, unready duration, consecutive failure count, cooldown, stale-gap reset).
   */
  healthzSelfHeal?: V3HealthzSelfHealConfig;
  /** Optional observability hook invoked whenever `/healthz` self-heal triggers teardown + rebuild. */
  onHealthzSelfHeal?: (event: V3HealthzSelfHealEvent) => void;
}

/**
 * 容器是否在 remote host(非自己) — readiness + bridge 共用判定,SSOT。
 *
 *   - hostId 为 null(单机 MVP 遗留行)→ false
 *   - selfHostId 未注入(MVP 部署)→ false(即使 hostId 非 null,也只能按本机处理)
 *   - hostId === selfHostId → false
 *   - 其余 → true
 */
function isRemoteHost(hostId: string | null, selfHostId: string | undefined): boolean {
  return !!(hostId && selfHostId && hostId !== selfHostId);
}

/**
 * B.4:根据 hostId vs selfHostId 选 direct / node-tunnel readiness endpoint。
 */
function chooseReadinessEndpoint(
  hostId: string | null,
  selfHostId: string | undefined,
  boundIp: string,
  port: number,
  containerInternalId: string,
): ReadinessEndpoint {
  if (isRemoteHost(hostId, selfHostId)) {
    return { kind: "node-tunnel", hostId: hostId as string, containerInternalId };
  }
  return { kind: "direct", host: boundIp, port };
}

/**
 * 跨 host 容器:为 bridge hydrate 一份新 NodeAgentTarget。同 host / 单机直连 → undefined。
 *
 * 失败语义:
 *   - host 行从 DB 消失(extreme race)→ ContainerUnreadyError("host_gone"),前端短重试
 *   - resolveTarget 抛(典型:psk 解密失败)→ 透传,被 bridge 兜底为 1011
 *
 * caller(bridge)拿到 NodeAgentTarget 后立即用于 createTunnelContainerSocket;
 * 那个工厂内部 .toString("hex") 拷一份给 ws header,然后 fill(0) 清原 Buffer
 * (匹配 readiness finally 的清零模式)。本函数不做 cleanup。
 */
async function buildBridgeTunnelIfRemote(
  hostId: string | null,
  selfHostId: string | undefined,
  containerInternalId: string,
  resolveTarget: (hostId: string) => Promise<NodeAgentTarget>,
): Promise<{ hostId: string; containerInternalId: string; nodeAgent: NodeAgentTarget } | undefined> {
  if (!isRemoteHost(hostId, selfHostId)) return undefined;
  const id = hostId as string;
  const nodeAgent = await resolveTarget(id);
  return { hostId: id, containerInternalId, nodeAgent };
}

/** 默认 bridge tunnel target resolver:DB 查 + 解密 psk。 */
async function defaultResolveBridgeTunnelTarget(hostId: string): Promise<NodeAgentTarget> {
  const row = await getHostById(hostId);
  if (!row) {
    throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "host_gone");
  }
  // A3 — 终态 revoked host 不再建 bridge tunnel(deny;caller 视为暂不可用)。
  if (row.status === "revoked") {
    throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "host_revoked");
  }
  const target = hostRowToTarget(row);
  target.requireFingerprint = true;
  return target;
}

/**
 * @internal exported for regression test only。
 *
 * 注意:不 eager 填 timeoutMs(self/remote 默认值不同,由 waitContainerReady 按
 * endpoint kind 决策)。caller 显式传 healthzTimeoutMs 时才透传。本约定靠
 * v3EnsureRunning.test.ts 的 buildReadinessOpts 用例守门 — 历史上有人把 eager
 * default 加回来会让 remote 默认 25s 退化回 10s,该测试会 fail。
 */
export function buildReadinessOpts(opts: EnsureRunningOptions): WaitContainerReadyOptions {
  const out: WaitContainerReadyOptions = {
    intervalMs: opts.healthzIntervalMs ?? DEFAULT_READINESS_INTERVAL_MS,
    httpProbeMs: opts.healthzProbeMs ?? DEFAULT_HTTP_PROBE_MS,
    wsProbeMs: opts.wsProbeMs ?? DEFAULT_WS_PROBE_MS,
  };
  if (opts.healthzTimeoutMs !== undefined) out.timeoutMs = opts.healthzTimeoutMs;
  if (opts.probeHealthz) out.probeHttp = opts.probeHealthz;
  if (opts.probeWsUpgrade) out.probeWs = opts.probeWsUpgrade;
  if (opts.sleep) out.sleep = opts.sleep;
  if (opts.now) out.now = opts.now;
  return out;
}

/**
 * runtimeStale 判定结果。stale=是否需要回收;reasons 供日志(泛化自旧 stale-image)。
 */
export interface RuntimeStaleResult {
  stale: boolean;
  reasons: string[];
}

/**
 * desired runtime 三元组(ensureRunning 或 idleSweep tick 时从 deps.runtimeTuple 动态派生)。
 * 纯字符串派生,无 IO —— bootHash/imageId 直取,release 取 releasePath 的 basename。
 * 昂贵的 bundle 全量校验在 index.ts 启动期做,这里只消费其结果。
 */
export interface DesiredRuntime {
  imageId?: string;
  release?: string;
  bootHash?: string;
}

export function deriveDesiredRuntime(deps: V3SupervisorDeps): DesiredRuntime {
  // M1 v3 channel stale 污染根治:runtime tuple 是 v5-only 热生效机制。**非 v5 实际 channel**
  // (OC_RUNTIME_CHANNEL != v5,含 v3 休眠路径)一律忽略 imageId/release/bootHash,退回旧语义纯
  // tag imageStale(computeRuntimeStale 见 desired 三字段全空 → tag 回落)。
  // 否则:误配 tuple 时 v3 容器(无 runtime label)会被 release/boot_hash desired 判成永久 stale
  // → 每次 ensure 都 stopAndRemove+重建,循环回收烧资源。v3 虽退役,休眠路径必须无害。
  if (!isV5Channel()) return {};
  const t = deps.runtimeTuple;
  if (!t) return {};
  const imageId = t.imageId?.trim() || undefined;
  const release = t.releasePath ? pathBasename(t.releasePath) : undefined;
  const bootHash = t.bootHash?.trim() || undefined;
  return { imageId, release, bootHash };
}

/**
 * runtimeStale 泛化(plan §1.4):运行中容器是否需要回收重建。
 *   stale = imageStale ∨ releaseStale ∨ bootHashStale
 *
 *   - imageStale:
 *       · desired.imageId 有(部署已填 OC_RUNTIME_IMAGE_ID)→ 用 **immutable image ID** 比较
 *         (status.imageId != desired.imageId);拿不到 status.imageId(远端未扩契约)→ **保守不判 stale**
 *         (行为同旧,避免误回收远端)。同 tag 重指新镜像也能判出(plan R2-M4)。
 *       · desired.imageId 空(过渡兼容)→ 回落 **tag 比较**(status.image != deps.image),即旧 imageStale。
 *   - releaseStale(desired.release 非空才评估):容器 release label != desired.release。label 缺失
 *     (旧容器 / 未扩契约远端)+ desired 非空 → stale(fail toward converge,滚动升级抵达存量容器)。
 *   - bootHashStale(desired.bootHash 非空才评估):同 release,比 boot_hash label。
 *
 * desired 三字段全空(v3 常态 / 未配 tuple)→ 退化为纯 tag imageStale,行为逐字节同旧。
 */
export function computeRuntimeStale(
  status: V3ContainerStatus,
  deps: V3SupervisorDeps,
  desired: DesiredRuntime,
): RuntimeStaleResult {
  const reasons: string[] = [];
  if (status.state !== "running") return { stale: false, reasons };

  // (a) image staleness
  if (desired.imageId) {
    // 有不可变 ID 权威:只有拿到容器 imageId 才比较(拿不到=保守放行,行为同旧)。
    if (typeof status.imageId === "string" && status.imageId !== desired.imageId) {
      reasons.push(`image_id ${status.imageId} != ${desired.imageId}`);
    }
  } else if (
    typeof status.image === "string" &&
    typeof deps.image === "string" &&
    status.image !== deps.image
  ) {
    // 过渡兼容:tag 比较(旧 imageStale)。
    reasons.push(`image_tag ${status.image} != ${deps.image}`);
  }

  // (b) release label staleness(desired 非空才评估)
  // P1 (OCV5-957): 软链挂载容器(`mount_mode=symlink`)挂只读父目录并经 `runtime-current` 原子解析新版本,
  // 仅 release 变更无需杀掉运行中容器(imageId / bootHash 变更仍正常触发滚动升级);
  // 传统直接 bind-mount 容器(无此 label)100% 保持原 releaseStale 回收语义。
  const isSymlinkReleaseMount =
    status.labels?.[RUNTIME_MOUNT_MODE_LABEL_KEY] === RUNTIME_MOUNT_MODE_SYMLINK;
  if (desired.release && !isSymlinkReleaseMount) {
    const cur = status.labels?.[RUNTIME_RELEASE_LABEL_KEY];
    if (cur !== desired.release) {
      reasons.push(`release ${cur ?? "<missing>"} != ${desired.release}`);
    }
  }

  // (c) boot_hash label staleness(desired 非空才评估)
  if (desired.bootHash) {
    const cur = status.labels?.[RUNTIME_BOOT_HASH_LABEL_KEY];
    if (cur !== desired.bootHash) {
      reasons.push(`boot_hash ${cur ?? "<missing>"} != ${desired.bootHash}`);
    }
  }

  return { stale: reasons.length > 0, reasons };
}

/**
 * 运行中容器**实际跑的** platform bundle rev(= 容器 `bundle_rev` label)。
 *
 * 模型权威批次 §5 阶段 B:master 按它读**这个容器那个 rev** 的 seed 声明推导计费模型。
 * 权威必须是"容器身上贴着的 label",不是 master 的 desired tuple —— 滚动窗口里(新 bundle 已发、
 * 老容器未回收)两者可以不同,拿 desired 就是"master 按新声明计费、容器按旧 seed 执行"的分叉本身。
 *
 * 空串(bundle 轴 OPTIONAL 降级,生产禁用)/ label 缺失(远端 inspect 未扩契约、bundle 轴未启用)
 * → undefined → bridge 在 flag 开启时 fail-closed 拒帧(阶段 A 的全量核验已保证生产不出现)。
 */
function bundleRevOfStatus(status: V3ContainerStatus): string | undefined {
  const rev = status.labels?.[RUNTIME_BUNDLE_REV_LABEL_KEY];
  return typeof rev === "string" && rev !== "" ? rev : undefined;
}

function runtimeReleaseOfStatus(status: V3ContainerStatus): string | undefined {
  const release = status.labels?.[RUNTIME_RELEASE_LABEL_KEY];
  return typeof release === "string" && release !== "" ? release : undefined;
}

/**
 * Phase 3D 主入口 — bridge 注入这个 lambda 给 resolveContainerEndpoint。
 *
 * 闭包持 V3SupervisorDeps + EnsureRunningOptions。返回的函数签名严格匹配
 * `ResolveContainerEndpoint = (uid: bigint) => Promise<{host, port}>`。
 *
 * 行为分支(bridge 看到的结果):
 *   - active + running + healthz ok        → return {host, port}
 *   - active + running + healthz timeout   → throw ContainerUnreadyError(5, "starting")
 *   - active + stopped(docker exited)     → stopAndRemove (vanished) + provision + waitHealthz
 *   - active + missing(docker 容器消失)   → stopAndRemove (vanished) + provision + waitHealthz
 *   - 无 active 行                         → provision + waitHealthz
 *   - provision 抛 NameConflict / IP 池满  → ContainerUnreadyError(5, "provisioning")
 *
 * 设计取舍:
 *   - 不做 retry / backoff(bridge 自己 close 4503,前端按 retryAfter 重连)
 *   - 不做 lock / mutex(单 host 单进程,DB uniq + INSERT race 已经够;P1 多 host 才需要)
 *   - stopped/missing 一视同仁(v1.0.117 起):原本 stopped 走 ContainerUnreadyError("stopped")
 *     等 idleSweep 清,实测会让用户在 docker exit / SIGKILL 等场景下卡几分钟。现在统一
 *     直接清旧 row 重 provision,体感冷启 5-8s,且当前 deps.image 重建保证滚动升级生效。
 */
/** INV-3 (R6.11 §13.3): 用户有未结束的 agent_migrations 行时禁止走 reuse/provision,短窗口重试。 */
async function assertNoOpenMigrationForUser(uidBig: bigint, pool: V3SupervisorDeps["pool"]): Promise<void> {
  let openMig: OpenMigrationSummary | null;
  try {
    openMig = await findOpenByUser(uidBig, pool as unknown as QueryRunner);
  } catch {
    throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "supervisor_error");
  }
  if (openMig !== null) {
    throw new ContainerUnreadyError(2, "migration_in_progress");
  }
}

/** Routing only, NOT permission to stop. A skipped/deferred handoff must not
 * fall through to the one-phase drain, even when a receipt is unavailable.
 * Keep the pre-existing image fence, and leave unrelated skills-only drift
 * and symlink-only releases on their existing paths. */
export function usesGenerationHandoff(
  deps: V3SupervisorDeps, status: V3ContainerStatus, desired: DesiredRuntime,
): boolean {
  if (!deps.imageHandoff || status.state !== "running") return false;
  if (desired.imageId && status.imageId && status.imageId !== desired.imageId) return true;
  return !!deps.selfHostId && status.hostId === deps.selfHostId &&
    computeRuntimeStale(status, deps, desired).stale;
}

export function foregroundTurnTarget(deps: V3SupervisorDeps, status: V3ContainerStatus): string | undefined {
  const tuple = deps.runtimeTuple;
  if (!deps.localTurnRollout || status.retiring || status.state !== "running"
    || isRemoteHost(status.hostId, deps.selfHostId) || !tuple?.releaseResolvedPath
    || !tuple.imageId || status.imageId !== tuple.imageId || !tuple.bootHash
    || status.labels?.[RUNTIME_BOOT_HASH_LABEL_KEY] !== tuple.bootHash) return undefined;
  const release = pathBasename(tuple.releaseResolvedPath);
  return /^rel-[0-9a-f]{12}$/.test(release) && release === pathBasename(tuple.releasePath ?? "")
    && status.labels?.[RUNTIME_RELEASE_LABEL_KEY] !== release ? release : undefined;
}

async function resolveNonForcedStaleDrain(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  uid: number,
  staleReasons: string[],
  drainRuntime: typeof requestRuntimeRecycleDrain,
): Promise<boolean> {
  const turnTarget = foregroundTurnTarget(deps, status);
  let ready = false;
  const drainResult = turnTarget
    ? await drainRuntime(deps, status, undefined, {
      turnTarget,
      onConflictReason: (reason) => { ready = reason === "turn_runtime_ready"; },
    })
    : await drainRuntime(deps, status);
  if (drainResult === "accepted") return true;
  if (drainResult === "busy" && ready) return false;
  console.warn("[v3ensureRunning] stale-image recycle deferred", {
    uid,
    reason: drainResult === "busy" ? "active_turn" : "drain_failed",
    staleReasons,
  });
  return false;
}

async function checkRetiringDrainGateForEnsure(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  ownerToken: string,
  customDrainHook: EnsureRunningOptions["requestRuntimeRecycleDrain"],
): Promise<"confirmed_retired" | "busy" | "unconfirmed"> {
  if (customDrainHook) {
    const res = await customDrainHook(deps, status);
    if (res === "busy") return "busy";
    return res === "accepted" ? "confirmed_retired" : "unconfirmed";
  }
  let meta: RuntimeRecycleDrainResponseMeta | undefined;
  const retireRes = await requestRuntimeRecycleDrain(deps, status, undefined, {
    ownerToken,
    mode: "retire",
    onResponseMeta: (m) => { meta = m; },
  });
  if (retireRes === "accepted") {
    return !meta?.truncated && meta?.retired === true ? "confirmed_retired" : "unconfirmed";
  }
  if (retireRes === "busy") return "busy";
  if (meta?.truncated || meta?.httpStatus !== 503) return "unconfirmed";

  let prepMeta: RuntimeRecycleDrainResponseMeta | undefined;
  const prepRes = await requestRuntimeRecycleDrain(deps, status, undefined, {
    ownerToken,
    mode: "prepare",
    onResponseMeta: (m) => { prepMeta = m; },
  });
  if (prepRes === "busy") return "busy";
  if (prepRes !== "accepted" || prepMeta?.truncated || !prepMeta?.supportsRetire) return "unconfirmed";

  let secondMeta: RuntimeRecycleDrainResponseMeta | undefined;
  const secondRetire = await requestRuntimeRecycleDrain(deps, status, undefined, {
    ownerToken,
    mode: "retire",
    onResponseMeta: (m) => { secondMeta = m; },
  });
  if (secondRetire === "busy") return "busy";
  return secondRetire === "accepted" && !secondMeta?.truncated && secondMeta?.retired === true
    ? "confirmed_retired"
    : "unconfirmed";
}

async function convergeRetiringStatusOrThrow(
  deps: V3SupervisorDeps,
  status: V3ContainerStatus,
  customDrainHook: EnsureRunningOptions["requestRuntimeRecycleDrain"],
): Promise<void> {
  let outcome: Awaited<ReturnType<typeof convergeRetiringContainerNonForce>>;
  try {
    outcome = await convergeRetiringContainerNonForce(deps, status, (ownerToken) =>
      checkRetiringDrainGateForEnsure(deps, status, ownerToken, customDrainHook),
    );
  } catch {
    throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "supervisor_error");
  }
  if (outcome === "migration_blocked") {
    throw new ContainerUnreadyError(2, "migration_in_progress");
  }
  if (outcome !== "converged" && outcome !== "already_vanished") {
    throw new ContainerUnreadyError(2, "starting");
  }
}

function emitHealthzSelfHealAlert(
  healEvent: V3HealthzSelfHealEvent,
  onHealthzSelfHeal?: (event: V3HealthzSelfHealEvent) => void,
): void {
  console.warn(
    "[v3ensureRunning] healthz unready self-heal triggered — tearing down frozen container",
    healEvent,
  );
  safeEnqueueAlert({
    event_type: EVENTS.CONTAINER_PROVISION_FAILED,
    severity: "warning",
    title: `容器 /healthz 连续超时触发自动强拆重建 [uid=${healEvent.uid}]`,
    body:
      `uid=${healEvent.uid} 容器 containerId=${healEvent.containerId}(docker=${healEvent.dockerContainerId}) ` +
      `处于 running 但 /healthz 连续失败 ${healEvent.consecutiveFailures} 次、持续 ${Math.round(healEvent.unreadyElapsedMs / 1000)}s` +
      `(everReady=${healEvent.everReady})，已触发自动强拆重建。`,
    payload: {
      uid: healEvent.uid,
      reason: "healthz_unready_self_heal",
      container_id: healEvent.containerId,
      docker_container_id: healEvent.dockerContainerId,
      host_id: healEvent.hostId,
      consecutive_failures: healEvent.consecutiveFailures,
      unready_elapsed_ms: healEvent.unreadyElapsedMs,
      ever_ready: healEvent.everReady,
    },
    dedupe_key: `container.healthz_self_heal:${healEvent.uid}:${healEvent.containerId}`,
  });
  onHealthzSelfHeal?.(healEvent);
}

async function handleRunningContainerHealthzUnready(args: {
  readonly deps: V3SupervisorDeps;
  readonly uidBig: bigint;
  readonly uid: number;
  readonly status: V3ContainerStatus;
  readonly probeStartedAt: number;
  readonly probeFinishedAt: number;
  readonly healthzSelfHeal: V3HealthzSelfHealTracker;
  readonly onHealthzSelfHeal?: (event: V3HealthzSelfHealEvent) => void;
}): Promise<void> {
  const { deps, uidBig, uid, status, probeStartedAt, probeFinishedAt, healthzSelfHeal } = args;
  const decision = healthzSelfHeal.recordUnready({
    containerId: status.containerId,
    dockerContainerId: status.dockerContainerId,
    probeStartedAtMs: probeStartedAt,
    nowMs: probeFinishedAt,
  });
  if (decision.action !== "self_heal") {
    if (decision.consecutiveFailures >= 2) {
      console.warn("[v3ensureRunning] running container healthz unready (waiting before self-heal)", {
        uid,
        containerId: status.containerId,
        dockerContainerId: status.dockerContainerId,
        reason: decision.reason,
        consecutiveFailures: decision.consecutiveFailures,
        unreadyElapsedMs: decision.unreadyElapsedMs,
        coldStartRemainingMs: decision.coldStartRemainingMs,
        everReady: decision.everReady,
      });
    }
    throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "starting");
  }
  if (
    status.retiring === true
    || isContainerStopInFlight(status.containerId)
    || isContainerStopTainted(status.containerId)
  ) {
    throw new ContainerUnreadyError(2, "starting");
  }
  await assertNoOpenMigrationForUser(uidBig, deps.pool);
  const healGate = healthzSelfHeal.tryBeginSelfHeal(uid, status.containerId, probeFinishedAt);
  if (!healGate.ok) {
    if (healGate.reason === "cooldown") {
      console.warn("[v3ensureRunning] healthz unready self-heal suppressed by cooldown", {
        uid,
        containerId: status.containerId,
        dockerContainerId: status.dockerContainerId,
        consecutiveFailures: decision.consecutiveFailures,
        unreadyElapsedMs: decision.unreadyElapsedMs,
        cooldownRemainingMs: healGate.cooldownRemainingMs,
      });
      throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "starting");
    }
    throw new ContainerUnreadyError(2, "starting");
  }

  emitHealthzSelfHealAlert(
    {
      uid,
      containerId: status.containerId,
      dockerContainerId: status.dockerContainerId,
      hostId: status.hostId,
      consecutiveFailures: decision.consecutiveFailures,
      unreadyElapsedMs: decision.unreadyElapsedMs,
      sinceStartedMs: decision.sinceStartedMs,
      everReady: decision.everReady,
    },
    args.onHealthzSelfHeal,
  );
  const releaseStopFence = acquireContainerStopInFlight(
    status.containerId,
    `healthz-self-heal:${randomUUID()}`,
  );
  markContainerCrashFenced(status.containerId, "healthz_unready_self_heal", probeFinishedAt);
  try {
    await stopAndRemoveV3Container(deps, {
      id: status.containerId,
      container_internal_id: status.dockerContainerId || null,
    });
    clearContainerCrashFence(status.containerId);
    healthzSelfHeal.clearContainer(status.containerId);
  } catch {
    throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "supervisor_error");
  } finally {
    releaseStopFence();
    healGate.release();
  }
}

type RunningContainerEndpoint = {
  host: string;
  port: number;
  containerId: number;
  /** 本次调用是否走了 provision 冷启分支(非用户全链路体感冷启;见 wsBridgeTtft 文档)。 */
  coldStart: boolean;
  /** 容器实际运行的 platform bundle rev(label `bundle_rev`);阶段 B 用于推导计费模型。 */
  bundleRev?: string;
  /** 容器实际运行的 runtime release label (`com.openclaude.runtime.release`)。 */
  runtimeRelease?: string;
  tunnel?: { hostId: string; containerInternalId: string; nodeAgent: NodeAgentTarget };
};

function resolveEnsurePolicy(options: EnsureRunningOptions) {
  const readinessOpts = buildReadinessOpts(options);
  const resolveBridgeTunnelTarget =
    options.resolveBridgeTunnelTarget ?? defaultResolveBridgeTunnelTarget;
  const drainRuntime = options.requestRuntimeRecycleDrain ?? requestRuntimeRecycleDrain;
  const applyV5StalePolicy = options.runtimeChannelForTest
    ? options.runtimeChannelForTest === "v5"
    : isV5Channel();
  const clock = options.now ?? Date.now;
  const healthzSelfHeal = new V3HealthzSelfHealTracker(options.healthzSelfHeal);
  return { readinessOpts, resolveBridgeTunnelTarget, drainRuntime, applyV5StalePolicy, clock, healthzSelfHeal };
}

function needsCrashCleanup(deps: V3SupervisorDeps, status: V3ContainerStatus) {
  if (status.state === "provisioning" || !isContainerCrashFenced(status.containerId)) return false;
  // A late carrier failure during an already fenced handoff is not permission
  // to tear down a writer that might still be flushing its final state.
  const retiring = status.retiring === true || isContainerStopTainted(status.containerId);
  return !retiring || !gracefulLocalRetirement(deps, status.hostId);
}

export function makeV3EnsureRunning(
  deps: V3SupervisorDeps,
  options: EnsureRunningOptions = {},
): (uid: bigint) => Promise<RunningContainerEndpoint> {
  const { readinessOpts, resolveBridgeTunnelTarget, drainRuntime, applyV5StalePolicy, clock, healthzSelfHeal } =
    resolveEnsurePolicy(options);
  return async function ensureRunning(uidBig: bigint): Promise<RunningContainerEndpoint> {
    const ensureStartedAt = Date.now();
    if (uidBig <= 0n || uidBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ContainerUnreadyError(60, "invalid_uid");
    }
    const uid = Number(uidBig);
    if (healthzSelfHeal.isUidSelfHealInFlight(uid)) {
      throw new ContainerUnreadyError(2, "starting");
    }
    await assertNoOpenMigrationForUser(uidBig, deps.pool);

    // 1) 当前态(若在途后台滚动正在停止该容器,短重试等待其收敛 vanished 后重建)
    let status: V3ContainerStatus | null;
    try {
      status = await getV3ContainerStatus(deps, uid);
    } catch (err) {
      if (err instanceof DataHostUnavailableError) {
        throw new ContainerUnreadyError(RETRY_AFTER_HOST_FULL_SEC, "data_host_unavailable");
      }
      throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "supervisor_error");
    }
    if (status && isContainerStopInFlight(status.containerId)) {
      throw new ContainerUnreadyError(2, "starting");
    }
    if (status && needsCrashCleanup(deps, status)) {
      // OCV5-995: crash-fenced container (RUNNER_CRASHED / dead carrier) must be
      // torn down and replaced immediately instead of blocking on a graceful drain
      // handshake to an unresponsive gateway.
      try {
        await stopAndRemoveV3Container(deps, {
          id: status.containerId,
          container_internal_id: status.dockerContainerId || null,
        });
      } catch {
        throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "supervisor_error");
      }
      clearContainerCrashFence(status.containerId);
      healthzSelfHeal.clearContainer(status.containerId);
      status = null;
    }
    if (
      status
      && status.state !== "provisioning"
      && (status.retiring === true || isContainerStopTainted(status.containerId))
    ) {
      await convergeRetiringStatusOrThrow(deps, status, options.requestRuntimeRecycleDrain);
      clearContainerCrashFence(status.containerId);
      healthzSelfHeal.clearContainer(status.containerId);
      status = null;
    }

    // runtime 滚动回收(plan §1.4):image_id / release / boot_hash 任一 != desired 视作过期,
    // v5 经 drain 三闸确认无在途工作后落 (2b) stopAndRemove + 新版重建。
    // 动态从 deps.runtimeTuple 派生(纯字符串派生,无 IO),使原地热刷新的新 bundle bootHash 立即生效。
    const desiredRuntime = deriveDesiredRuntime(deps);
    const runtimeStale = status
      ? computeRuntimeStale(status, deps, desiredRuntime)
      : { stale: false, reasons: [] as string[] };
    let syntheticEvalStale = false;
    if (status?.state === "running" && deps.syntheticEvalOverlay) {
      const overlayState = deps.syntheticEvalOverlay.classifyContainer(
        uid,
        status.labels,
        status.dockerContainerId,
      );
      if (overlayState.mode === "stale") {
        syntheticEvalStale = true;
        runtimeStale.stale = true;
        runtimeStale.reasons.push(`synthetic_eval ${overlayState.reason}`);
      }
    }
    let recycleStaleImage = runtimeStale.stale;
    let handoffDeps: V3SupervisorDeps | undefined;
    if (runtimeStale.stale && applyV5StalePolicy) {
      const force = options.forceStaleImageRecycle
        ?? shouldForceStaleImageRecycle();
      if (syntheticEvalStale && status) {
        const drainResult = await drainRuntime(deps, status);
        if (drainResult !== "accepted") {
          console.warn("[v3ensureRunning] synthetic-eval recycle blocked", {
            uid,
            reason: drainResult === "busy" ? "active_turn" : "drain_failed",
            staleReasons: runtimeStale.reasons,
          });
          throw new ContainerUnreadyError(
            RETRY_AFTER_PROVISIONING_SEC,
            "synthetic_eval_recycle_blocked",
          );
        }
      } else if (status && deps.imageHandoff && usesGenerationHandoff(deps, status, desiredRuntime)) {
        // Never fall through to the old one-phase stop, even on probe failure.
        recycleStaleImage = false;
        const pinned = { ...deps, image: desiredRuntime.imageId ?? deps.image, runtimeTuple: { ...deps.runtimeTuple } };
        try {
          if (await deps.imageHandoff.retire(status) === "removed") {
            healthzSelfHeal.clearContainer(status.containerId);
            status = null;
            handoffDeps = pinned;
          }
        } catch (err) {
          console.warn("[v3ensureRunning] image handoff fenced", { uid, error: (err as Error).message });
          throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "starting");
        }
      } else if (!force && status) {
        recycleStaleImage = await resolveNonForcedStaleDrain(
          deps,
          status,
          uid,
          runtimeStale.reasons,
          drainRuntime,
        );
      } else if (force) {
        console.warn("[v3ensureRunning] forced stale-image recycle may terminate active work", {
          uid,
          staleReasons: runtimeStale.reasons,
        });
      }
    }
    if (recycleStaleImage) {
      console.warn("[v3ensureRunning] recycling stale-image container", {
        uid,
        current: status?.image,
        desired: deps.image,
        staleReasons: runtimeStale.reasons,
      });
    }

    // 2a) running 且镜像最新 → 直接进 readiness 探活(HTTP /healthz + WS upgrade)
    if (status && status.state === "running" && !recycleStaleImage) {
      const endpoint = chooseReadinessEndpoint(
        status.hostId,
        deps.selfHostId,
        status.boundIp,
        status.port,
        status.dockerContainerId,
      );
      const probeStartedAt = clock();
      const ready = await waitContainerReady(endpoint, readinessOpts);
      const probeFinishedAt = clock();
      if (ready) {
        healthzSelfHeal.recordHealthy(status.containerId, status.dockerContainerId, probeFinishedAt);
        // 3F: 用户重连即视作活跃 — 刷新 last_ws_activity,推迟 idle sweep。
        // 不 await 失败、也不阻塞 caller(markV3ContainerActivity 自吞错)。
        void markV3ContainerActivity(deps, status.containerId);
        // 跨 host 容器:为 bridge hydrate 一份 NodeAgentTarget(readiness 那份 psk 已被 fill(0))。
        const tunnel = await buildBridgeTunnelIfRemote(
          status.hostId,
          deps.selfHostId,
          status.dockerContainerId,
          resolveBridgeTunnelTarget,
        );
        observeContainerEnsureDuration("warm", (Date.now() - ensureStartedAt) / 1000);
        const warmBundleRev = bundleRevOfStatus(status);
        const warmRuntimeRelease = runtimeReleaseOfStatus(status);
        return {
          host: status.boundIp,
          port: status.port,
          containerId: status.containerId,
          coldStart: false,
          ...(warmBundleRev ? { bundleRev: warmBundleRev } : {}),
          ...(warmRuntimeRelease ? { runtimeRelease: warmRuntimeRelease } : {}),
          ...(tunnel ? { tunnel } : {}),
        };
      }

      // OCV5-1050 P1-3: running 容器 `/healthz` 连续超时自愈护栏。
      // 冷启宽限期内或未达连续失败+时长阈值时保持短重试；超阈值后受控强拆重建并落入 step 3 provision。
      await handleRunningContainerHealthzUnready({
        deps,
        uidBig,
        uid,
        status,
        probeStartedAt,
        probeFinishedAt,
        healthzSelfHeal,
        onHealthzSelfHeal: options.onHealthzSelfHeal,
      });
      status = null;
    }

    // 2a-bis) provisioning(active + cid=NULL 且 age<grace):短重试等待,有界自愈缓冲不误销毁。
    if (status && status.state === "provisioning") {
      throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "provisioning");
    }

    // 2b) stopped / missing / recycleStaleImage:翻 vanished + stop/remove(保留用户数据卷)后落 (3) 新版重建。
    if (status && (status.state === "stopped" || status.state === "missing" || recycleStaleImage)) {
      try {
        await stopAndRemoveV3Container(deps, {
          id: status.containerId,
          container_internal_id: status.dockerContainerId || null,
        });
      } catch {
        throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "supervisor_error");
      }
      healthzSelfHeal.clearContainer(status.containerId);
    }

    // 3) provision 新容器(v5 单机本地实例跳过多机 schedulePlacement,避免落入 v3 172.30/24 网段)
    let placement: SchedulePlacement | undefined;
    if (deps.containerService && !isV5Channel()) {
      try {
        placement = await schedulePlacement({ userId: uid });
      } catch (err) {
        if (err instanceof DataHostUnavailableError) {
          throw new ContainerUnreadyError(RETRY_AFTER_HOST_FULL_SEC, "data_host_unavailable");
        }
        if (err instanceof NodePoolBusyError || err instanceof NodePoolUnavailableError) {
          throw new ContainerUnreadyError(RETRY_AFTER_HOST_FULL_SEC, "host_full");
        }
        throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "supervisor_error");
      }
    }

    let provisioned: Awaited<ReturnType<typeof provisionV3Container>>;
    try {
      provisioned = await provisionV3Container(
        handoffDeps ?? deps,
        uid,
        placement?.hostId,
        placement?.boundIp,
        placement?.bridgeCidr,
      );
    } catch (err) {
      if (err instanceof DataHostUnavailableError) {
        throw new ContainerUnreadyError(RETRY_AFTER_HOST_FULL_SEC, "data_host_unavailable");
      }
      // 单 host 达 per-host max_containers:正常调度压力,前端按 10s retryAfter 重试换台。
      if (err instanceof SupervisorError && err.code === "HostFull") {
        throw new ContainerUnreadyError(RETRY_AFTER_HOST_FULL_SEC, "host_full");
      }
      // ImageNotFound:部署级故障,按 host+image+hour 去重告警并隔离 host 触发异步重分发。
      if (err instanceof SupervisorError && err.code === "ImageNotFound") {
        const hostId = placement?.hostId ?? "unknown-host";
        let hostName: string = hostId;
        if (placement?.hostId) {
          try {
            const row = await getHostById(placement.hostId);
            if (row?.name) hostName = row.name;
          } catch {
            // 静默吞;hostName 退回 hostId 已经能表达
          }
        }
        const imageRef = deps.image;
        safeEnqueueAlert({
          event_type: EVENTS.CONTAINER_PROVISION_FAILED,
          severity: "critical",
          title: `容器 provision 失败 — 镜像缺失 [${hostName}]`,
          body: `uid=${uid} 在 host=${hostName}(${hostId})上 provision 失败:image=\`${imageRef}\` 不存在。部署级故障,placement gate 已自动 quarantine 该 host,后台 imagePromote 会异步重分发。`,
          payload: { uid, reason: "image_missing", host_id: hostId, host_name: hostName, image: imageRef },
          dedupe_key: `container.provision_failed:image_missing:${hostId}:${imageRef}:${new Date().toISOString().slice(0, 13)}`,
        });
        // Plan v4:host 报告 image 已加载但 runtime 实际拉容器时撞 ImageNotFound
        // → 立即 hard quarantine(reason='runtime-image-missing'),关 placement gate,
        //   后续用户被 schedule 到其它 host;同时 fire-and-forget 一轮 promoteOnce 异步重分发,
        //   若成功 imagePromote 会清掉 quarantine 让 host 重回 ready。
        if (placement?.hostId) {
          const operationId = randomUUID();
          await setQuarantined(placement.hostId, {
            reason: "runtime-image-missing",
            detail: `runtime ImageNotFound: ${imageRef}`,
            operationId,
            actor: "system:v3ensureRunning",
          }).catch(() => {
            // 静默吞;quarantine 失败也不能改变控制流(throw 仍按 ImageNotFound 走)
          });
          // 不 await,避免阻塞 user-facing throw。
          // plan v4 round-2:把同一 operationId 透给 promoteOnce,使
          // setQuarantined → distribute → clearQuarantineByReason 三段审计行
          // 通过 operation_id 索引串起来,运维追溯一次故障只需一次查询。
          void promoteOnce({ imageTag: imageRef, operationId }).catch(() => undefined);
        }
        throw new ContainerUnreadyError(RETRY_AFTER_IMAGE_MISSING_SEC, "image_missing");
      }
      // v1.0.84 PR #4 — image label guard:image 在该 host 是有的(否则就是
      // ImageNotFound 路径),但 labels 里缺 oc.runtime.features=v3-sink token。
      // 行为镜像 ImageNotFound:critical alert + setQuarantined(image-mismatch
      // hard reason),但**不**触发 promoteOnce —— 自动 promote 会重分发同一份
      // 错 label 镜像,只会让告警更难排错;修复必须 ops 重 build & push。
      if (err instanceof SupervisorError && err.code === "ImageOutdated") {
        const hostId = placement?.hostId ?? "unknown-host";
        let hostName: string = hostId;
        if (placement?.hostId) {
          try {
            const row = await getHostById(placement.hostId);
            if (row?.name) hostName = row.name;
          } catch {
            /* hostName fallback ok */
          }
        }
        const imageRef = deps.image;
        safeEnqueueAlert({
          event_type: EVENTS.CONTAINER_PROVISION_FAILED,
          severity: "critical",
          title: `容器 provision 失败 — 镜像 label 过期 [${hostName}]`,
          body:
            `uid=${uid} 在 host=${hostName}(${hostId})上 provision 被 image guard 拒绝:` +
            `${err.message}。需要 ops 重 build & push 包含 oc.runtime.features=v3-sink 的镜像。`,
          payload: {
            uid,
            reason: "image_outdated",
            host_id: hostId,
            host_name: hostName,
            image: imageRef,
          },
          dedupe_key: `container.provision_failed:image_outdated:${hostId}:${imageRef}:${new Date().toISOString().slice(0, 13)}`,
        });
        if (placement?.hostId) {
          const operationId = randomUUID();
          await setQuarantined(placement.hostId, {
            reason: "image-mismatch",
            detail: `image guard: ${err.message}`,
            operationId,
            actor: "system:v3ensureRunning",
          }).catch(() => {
            /* 静默吞;quarantine 失败不改控制流 */
          });
          // 故意不调 promoteOnce —— 见函数顶部注释。
        }
        throw new ContainerUnreadyError(RETRY_AFTER_IMAGE_MISSING_SEC, "image_outdated");
      }
      // Codex R2 fix:CcbBaselineMissing 同为部署级故障 — baseline rsync 漏了
      // 或权限被改。走长重试避免风暴,留给运维修基线。
      if (err instanceof SupervisorError && err.code === "CcbBaselineMissing") {
        safeEnqueueAlert({
          event_type: EVENTS.CONTAINER_PROVISION_FAILED,
          severity: "critical",
          title: "容器 provision 失败 — baseline 缺失",
          body: `uid=${uid} provision 失败:claude-code-best baseline 目录不存在或权限错。需人工 rsync 修复。`,
          payload: { uid, reason: "baseline_missing" },
          dedupe_key: `container.provision_failed:baseline_missing:${new Date().toISOString().slice(0, 13)}`,
        });
        throw new ContainerUnreadyError(RETRY_AFTER_BASELINE_MISSING_SEC, "baseline_missing");
      }
      // V5 runtime tuple 产物分级:部署级坏产物告警+300s 长退避;激活中间态不告警+5s 短重试。
      const artifactClass =
        err instanceof SupervisorError ? classifyRuntimeArtifactFailure(err.code) : null;
      if (artifactClass) {
        if (artifactClass.critical) {
          safeEnqueueAlert({
            event_type: EVENTS.CONTAINER_PROVISION_FAILED,
            severity: "critical",
            title: "容器 provision 失败 — v5 runtime 产物非法",
            body:
              `uid=${uid} provision 失败(${(err as SupervisorError).code}):platform bundle / runtime release / ` +
              `多机 placement 校验未过。需人工修复产物(bundle/release 目录)或纠正调度。详情:${(err as SupervisorError).message}`,
            payload: { uid, reason: artifactClass.reason, code: (err as SupervisorError).code },
            dedupe_key: `container.provision_failed:${artifactClass.reason}:${new Date().toISOString().slice(0, 13)}`,
          });
          // eslint-disable-next-line no-console
          console.error("[v3ensureRunning] v5 runtime artifact invalid — refusing provision", {
            uid,
            code: (err as SupervisorError).code,
            errMsg: (err as SupervisorError).message,
          });
        } else {
          // eslint-disable-next-line no-console
          console.warn("[v3ensureRunning] platform activation in progress — short retry (no alert)", {
            uid,
            code: (err as SupervisorError).code,
            errMsg: (err as SupervisorError).message,
          });
        }
        throw new ContainerUnreadyError(artifactClass.retryAfterSec, artifactClass.reason);
      }
      if (err instanceof SupervisorError && err.code === "MigratedToV5") {
        throw new ContainerUnreadyError(RETRY_AFTER_MIGRATED_V5_SEC, "migrated_to_v5");
      }
      const errCode =
        err instanceof SupervisorError ? err.code : (err as { code?: string } | null)?.code;
      const errMsg = err instanceof Error ? err.message : String(err);
      if (
        err instanceof SupervisorError &&
        (err.code === "TransientHostFault" || err.code === "RemoteContractViolation") &&
        placement?.hostId
      ) {
        markHostCooldown(placement.hostId, TRANSIENT_HOST_FAULT_COOLDOWN_MS);
      }
      // eslint-disable-next-line no-console
      console.warn("[v3ensureRunning] provision failed (catch-all)", {
        uid,
        errCode,
        errMsg,
        hostId: placement?.hostId,
        boundIp: placement?.boundIp,
      });
      throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "provisioning");
    }

    // 4) waitContainerReady —— 容器冷启可达十几秒;默认连续轮询 30s(remote 45s),HTTP+WS 双过才算 ready
    healthzSelfHeal.recordProvisioned(provisioned.containerId, provisioned.dockerContainerId, clock());
    const endpoint = chooseReadinessEndpoint(
      provisioned.hostId,
      deps.selfHostId,
      provisioned.boundIp,
      provisioned.port,
      provisioned.dockerContainerId,
    );
    const ready = await waitContainerReady(endpoint, readinessOpts);
    if (!ready) {
      // 起来了但 readiness 没通 — 前端按 retryAfter 重连(下次再调本 ensureRunning,
      // 那时 status='running',probe 可能已经 ok)
      throw new ContainerUnreadyError(RETRY_AFTER_PROVISIONING_SEC, "starting");
    }
    healthzSelfHeal.recordHealthy(provisioned.containerId, provisioned.dockerContainerId, clock());
    if (handoffDeps) {
      console.info("[v3ensureRunning] image handoff ready", {
        uid, containerId: provisioned.containerId, image: handoffDeps.image, runtimeRelease: provisioned.runtimeRelease,
      });
    }

    // 跨 host 容器:为 bridge hydrate 一份 NodeAgentTarget(同 running 路径)。
    const tunnel = await buildBridgeTunnelIfRemote(
      provisioned.hostId,
      deps.selfHostId,
      provisioned.dockerContainerId,
      resolveBridgeTunnelTarget,
    );
    observeContainerEnsureDuration("cold", (Date.now() - ensureStartedAt) / 1000);
    return {
      host: provisioned.boundIp,
      port: provisioned.port,
      containerId: provisioned.containerId,
      coldStart: true,
      // 冷启:provision 回传的是它**实际打在 label 上**的值(与 warm 路径的 docker inspect
      // 同一权威源),不是 desired tuple 的镜像 —— 两条路径不可能漂移。
      ...(provisioned.bundleRev ? { bundleRev: provisioned.bundleRev } : {}),
      ...(provisioned.runtimeRelease ? { runtimeRelease: provisioned.runtimeRelease } : {}),
      ...(tunnel ? { tunnel } : {}),
    };
  };
}

// 给测试用的 default constants(也作为 wrapper 默认值的 SSOT,改这里要同步)
export const ENSURE_RUNNING_DEFAULTS = Object.freeze({
  /** self-host(direct) readiness 默认总超时 */
  HEALTHZ_TIMEOUT_MS: DEFAULT_READINESS_TIMEOUT_MS,
  /** remote host(node-tunnel) readiness 默认总超时 — 比 self 长,吸收 mTLS RTT */
  HEALTHZ_TIMEOUT_REMOTE_MS: DEFAULT_READINESS_TIMEOUT_REMOTE_MS,
  HEALTHZ_INTERVAL_MS: DEFAULT_READINESS_INTERVAL_MS,
  HEALTHZ_PROBE_MS: DEFAULT_HTTP_PROBE_MS,
  WS_PROBE_MS: DEFAULT_WS_PROBE_MS,
  RETRY_AFTER_PROVISIONING_SEC,
  RETRY_AFTER_HOST_FULL_SEC,
  RETRY_AFTER_IMAGE_MISSING_SEC,
  RETRY_AFTER_BASELINE_MISSING_SEC,
  CONTAINER_PORT: V3_CONTAINER_PORT,
  HEALTHZ_SELF_HEAL_COLD_START_GRACE_MS: DEFAULT_HEALTHZ_SELF_HEAL_COLD_START_GRACE_MS,
  HEALTHZ_SELF_HEAL_UNREADY_DURATION_MS: DEFAULT_HEALTHZ_SELF_HEAL_UNREADY_DURATION_MS,
  HEALTHZ_SELF_HEAL_MIN_FAILURES: DEFAULT_HEALTHZ_SELF_HEAL_MIN_FAILURES,
  HEALTHZ_SELF_HEAL_COOLDOWN_MS: DEFAULT_HEALTHZ_SELF_HEAL_COOLDOWN_MS,
  HEALTHZ_SELF_HEAL_RESET_GAP_MS: DEFAULT_HEALTHZ_SELF_HEAL_RESET_GAP_MS,
});
