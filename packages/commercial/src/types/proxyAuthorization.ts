/**
 * Identity 解析结果。**只**包含下游业务逻辑要消费的最小字段。
 *
 * 不包含 hostUuid / boundIp:它们是 listener 侧 ctx 入参,由 wiring 层直传给
 * observability(log child 早已写入 hostUuid/boundIp)。Identity 是"用户/会话"
 * 维度的抽象,不该承担"物理路径"信息(plan §3.2)。
 */
export interface ProxyIdentity {
  /** users.id,后续 rate-limit / preCheck / authz / log child 全部使用 */
  uid: bigint;
  /**
   * agent_containers.id,**为 null 表示非容器 strategy**(如 ApiKeyIdentityStrategy)。
   *
   * SQL 层(`request_finalize_journal.container_id BIGINT REFERENCES agent_containers(id)
   *  ON DELETE SET NULL`,见 0015)早已 nullable;TS 这里只是把语义对齐 SQL 真实约束。
   * usage_records / credit_ledger 本就没有 container_id 列,只按 user 维度计费。
   *
   * 历史(2026-05-18 CC 外接 plan §5 决策):此前注释写 "future API key strategy
   * 这里放 api_key_id";已废弃 —— 不要把 api_key_id 塞进 containerId 字段(语义错位)。
   * 未来若需 per-key 维度审计,新增独立 `apiKeyId?: bigint` 字段贯穿至 journal。
   */
  containerId: bigint | null;
  /**
   * 0277 / OCV5-1117:API key strategy 专属。容器 strategy 不填(undefined)。
   * handler 用 `id` 打戳 usage_records.api_key_id(settle 透传),用
   * `creditLimit / spentCredits` 做单 key 上限 O(1) 预检(402 API_KEY_LIMIT_EXCEEDED),
   * 用 `allowedModels / rpmLimit / expiresAt` 做模型白名单、限流与过期校验。
   * spentCredits 是 resolve 时的快照,允许与并发结算有事务粒度的瞬时差。
   */
  apiKey?: {
    id: bigint;
    keyPrefix?: string;
    creditLimit: bigint | null;
    spentCredits: bigint;
    expiresAt?: Date | null;
    allowedModels?: string[] | null;
    rpmLimit?: number | null;
  } | null;
}

/**
 * Authz 加载失败(loadUserModelAuthz 内部 throw)。
 * handler 把它映射成 500 INTERNAL + log `proxy_authz_load_failed { err: errSummary(cause) }`。
 *
 * `cause` 是原 throw 的对象,handler 用 errSummary 序列化,与重构前等价
 * (原 handler 代码:`userLog.error("proxy_authz_load_failed", { err: errSummary(err) })`)。
 */
export class AuthzLoadError extends Error {
  constructor(readonly cause: unknown) {
    super("authz load failed");
    this.name = "AuthzLoadError";
  }
}

/**
 * 模型未授权(canUseModel 返回 false)。
 * handler 把它映射成 403 NOT_AUTHORIZED + log `proxy_unauthorized_model { model, role }`
 *  + metric `incrAnthropicProxyReject("unauthorized_model")`。
 */
export class AuthzDeniedError extends Error {
  constructor(
    readonly modelId: string,
    readonly role: "user" | "admin",
  ) {
    super("model not authorized");
    this.name = "AuthzDeniedError";
  }
}
