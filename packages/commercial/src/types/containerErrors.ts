/** Shared by container lifecycle, deployment, HTTP and WebSocket transports.
 * Keep constructor identity stable for instanceof, with no dependency on a transport. */
/** 容器未就绪(provision 中 / 迁移中 / 临时不可达)。 */
export class ContainerUnreadyError extends Error {
  constructor(
    readonly retryAfterSec: number,
    readonly reason: string,
  ) {
    super(`container not ready: ${reason} (retry after ${retryAfterSec}s)`);
    this.name = "ContainerUnreadyError";
  }
}

/**
 * Supervisor 错误类型 —— 上层可以按需处理。
 *
 * 比如 lifecycle 收到 `ImageNotFound`,可以选择 pull 后重试;
 * 收到 `NameConflict`,可以决定是 remove-then-create 还是返回 409。
 */
export class SupervisorError extends Error {
  readonly code: SupervisorErrorCode;
  /** dockerode 原错误,仅保留 message/statusCode,不透传 stack */
  readonly cause?: { statusCode?: number; message: string };

  constructor(code: SupervisorErrorCode, message: string, cause?: { statusCode?: number; message: string }) {
    super(message);
    this.name = "SupervisorError";
    this.code = code;
    this.cause = cause;
  }
}

export type SupervisorErrorCode =
  | "ImageNotFound"
  | "NameConflict"
  | "NotFound"
  | "DockerUnavailable"
  | "InvalidArgument"
  | "HostFull"
  // v3→v5 迁移门控:该用户已迁移到 v5(migrated)或迁移进行中(migrating),v3 不再为其
  // 建/重建容器。路由层/HTTP handler 见此 code 应把用户导向 v5(而非当普通错误)。
  | "MigratedToV5"
  // R2 finding 加固:v3 stopAndRemove 已在 DB 翻 vanished 但 docker stop/remove
  // 后续步骤失败 —— 用户/admin 意图已落库,docker 清理交由后台 reconciler。
  // admin HTTP handler 见到此 code → 502 + 明确提示文案。
  | "PartialV3Cleanup"
  // V3 CCB 基线目录(平台守则 CLAUDE.md + system-info skill)缺失/校验失败。
  // 商用版默认 fail-closed:没有守则不许起容器,避免 AI 在无守则状态裸奔。
  // dev/test 可设 OC_V3_CCB_BASELINE_OPTIONAL=1 显式降级为 warn+跳过挂载。
  | "CcbBaselineMissing"
  // v1.0.7:node-agent 的 docker run 抛"地址/端口/容器名已占用"类宿主级冲突。
  // 单宿主短期内大概率会再撞;由 v3ensureRunning 标 host 进 nodeScheduler cooldown,
  // 下次 retry 5s 后自然走另一台。区别于 NameConflict(同 uid 并发),后者仍走老路径。
  | "TransientHostFault"
  // v1.0.8:node-agent /containers/run 返回 200 但 containerInternalId 为空/非字符串
  // —— 协议违约。守门后 ROLLBACK 防止 agent_containers 行 commit 时 container_internal_id
  // 为 NULL,继而被 getV3ContainerStatus 视作 "stopped" 卡住用户死循环重连。
  | "RemoteContractViolation"
  // v1.0.84 PR #4(image guard):provision 前置校验 image labels 缺
  // `oc.runtime.features=v3-sink`(supply-chain guard,防 label 错的镜像被 spawn
  // 后悄悄丢 server-authored 文本)。v3ensureRunning 翻成 setQuarantined
  // (image-mismatch hard) + ContainerUnreadyError("image_outdated") + critical alert。
  | "ImageOutdated"
  // V5 runtime tuple 热生效改造(docs/V5_RUNTIME_HOTCFG_PLAN.md §1/§3.2)—— 平台 bundle /
  // runtime release / 运行时放置(placement)三类专用失败码,替代原来一律 "InvalidArgument"
  // 的笼统归类,让 v3ensureRunning 能把它们与 CcbBaselineMissing 同款处理(部署级故障 →
  // critical 告警 + 长重试,而非当普通瞬态 5s 风暴重试)。
  //   - PlatformBundleInvalid:platform bundle(bin/entrypoint/prompts/seed/…+MANIFEST)
  //     结构 / MANIFEST / digest 校验失败,或启动期解析失败但仍配置了 OC_PLATFORM_BUNDLE。
  //   - RuntimeReleaseInvalid:runtime release(源码树+node_modules+ccb dist)结构深校验 /
  //     命名↔digest / 启动期解析失败但仍配置了 OC_RUNTIME_RELEASE。
  //   - RuntimePlacementInvalid:运行时产物**放置态**硬门 —— release 被要求调度到非 self-host
  //     (release 树 master-local only)。多机 placement 违约 = 真·部署态失控(长重试 + critical)。
  //   - RuntimeActivationInProgress:platform current symlink 激活**中间态**(current 尚未翻到声明
  //     bundle / 目标非规范 bundles/<rev> 相对形态 / current 暂不可读)。这是激活 saga 的**正常秒级
  //     窗口**(≈ 一次 restart 时长),不是坏产物 —— 与 RuntimePlacementInvalid 分离,让 v3ensureRunning
  //     对它走 5s 短重试 + 不发 critical(与 provisioning 同级),而非 300s 长重试 + critical 告警。
  //     (R2-M5:原先中间态误吃 RuntimePlacementInvalid 的 300s+critical,现拆出专用瞬态码。)
  | "PlatformBundleInvalid"
  | "RuntimeReleaseInvalid"
  | "RuntimePlacementInvalid"
  | "RuntimeActivationInProgress"
  | "Unknown";

/** HTTP creation and the WS ticket store share the same pending signal. */
export class PreviewTicketPending extends Error {}
