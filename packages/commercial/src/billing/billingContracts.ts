/**
 * Pure billing contracts, settlement result types, error types, and stateless
 * Codex waiver/recovery identity constants.
 *
 * Layering invariant (unidirectional DAG):
 *   Engine Finalizers (antigravitySettle / codexFinalizer / cursorExternalSettle /
 *   zcodeCatalogSettle / proxyBilling / finalizeJournalReconciler / refund / ...)
 *     → billing/ledgerWriter.ts
 *     → billing/billingContracts.ts
 *
 * This module must NEVER value-import upper billing finalizers, HTTP proxy
 * modules, db facade barrels, dispatch, or ws modules.
 */

import type { Logger } from "../logging/logger.js";
import type { TokenUsage } from "./calculator.js";
import type { ReservationHandle } from "./preCheck.js";
import type { ModelPricing } from "./pricing.js";
import type { VerificationSponsorshipSnapshot } from "./verificationSponsorship.js";

/**
 * 解析过程中观察到的 usage。MVP 只关心终态(message_delta 携带的最新 usage)。
 *   - kind="final": 看到 message_stop / message_delta with stop_reason → usage 是最终值
 *   - kind="partial": 收到 message_start / 中间 message_delta → usage 是部分值(input known,
 *                     output 是已发字符)。流被 abort 时用这个值结算,代价只算客户已收到的 token。
 *   - kind="none": 整条流未见任何 usage(网络死/最早就 4xx)。结算 cost=0,但仍记一笔 status=error
 */
export type UsageObservation =
  | { kind: "none" }
  | { kind: "partial"; usage: TokenUsage }
  | { kind: "final"; usage: TokenUsage };

/**
 * 模型权威留证(0143 usage_records 四列;方案 §4 / R3-m11)。
 *
 * 语义:这一笔钱是**按哪个执行快照、哪个安全 epoch、凭哪类权威**扣的。
 *   - `bridge_signed`  = 浏览器 turn,凭 master Ed25519 签名的 authority/lease;
 *   - `local_catalog`  = 容器本地路径(cron/synthetic/delegate),凭容器 catalog token
 *                        (只做 epoch fence,授权仍走服务端权威)。
 * gate 未生效(legacy / 影子期)→ 整个对象为 null → 四列写 NULL(落库形状与旧版一致)。
 */
export interface BillingAuthorityStamp {
  executionRevision: string;
  /** bridge 路径无 per-uid 投影概念 → null。 */
  projectionRevision: string | null;
  securityEpoch: bigint;
  kind: "bridge_signed" | "local_catalog";
}

export interface FinalizeContext {
  requestId: string;
  userId: bigint;
  /**
   * agent_containers.id;**为 null 表示非容器 strategy**(如 API key 外接入口)。
   *
   * SQL 层 0015 `request_finalize_journal.container_id BIGINT REFERENCES ... NULL`
   * 早已允许 NULL,startInflightJournal 在 bind 时把 null 透传(见下方 SQL bind)。
   * settle 路径(usage_records / credit_ledger)本就不消费此字段,只按 user 维度。
   */
  containerId: bigint | null;
  /**
   * Claude 路径:scheduler.pick 选中的 claude_accounts.id,用于:
   *   - finalize 时 scheduler.release(account_id, result) 回流健康分
   *   - usage_records.account_id FK 关联(0044 已 nullable)
   *
   * **DeepSeek 路径(2026-05-02 接入):accountId=null**。理由:
   *   - DeepSeek 用 API key,不走 claude_accounts 池,无 account_id 概念
   *   - finalizer 在 accountId===null 时跳过 scheduler.release(没账号要回流)
   *   - usage_records.account_id 写 NULL(0044 SET NULL FK 支持)
   *   - 计费、journal、ledger 全部按 user 维度走,与 accountId 解耦
   */
  accountId: bigint | null;
  /**
   * B7 per-slot 租约 id。OAuth 路径 = pick.slotId(非 null);DeepSeek/MiniMax = null
   * (与 accountId 同生死)。finalize 权威 release 按此精确还槽。
   */
  slotId: string | null;
  model: string;
  pricing: ModelPricing;
  precheckCredits: bigint;
  preCheckReservation: ReservationHandle;
  log: Logger;
  /**
   * 调用方传来的 session_id(已 trim,空串→null)。
   * 仅用于写 usage_records.session_id,方便「使用消耗统计」按会话聚合。
   * 不参与调度 / 鉴权 / 限流;旧记录 session_id=NULL 属于 legacy 归属数据。
   */
  sessionId: string | null;
  /**
   * delegate 子会话计费归因(0104 migration)。三字段由 handler 从
   * extractUsageAttribution(body.metadata) 一次提取(权威源:gateway 对 delegate
   * 子会话 CCB 注入的 CLAUDE_CODE_EXTRA_METADATA env → metadata.user_id JSON)。
   *
   * 缺省语义(可选字段):mode 'chat' + null/null —— 未打标路径(codexFinalizer /
   * 旧容器镜像 / 普通 chat)与 0104 之前的落库行为完全一致。
   * 只做归因展示,不参与扣费判定 / 调度 / 限流。
   */
  mode?: "chat" | "delegate" | "auto_dream";
  parentSessionId?: string | null;
  delegateAgentId?: string | null;
  /** Stable lossless tape locators. When a real debit happens they are
   * persisted in the same PG transaction as the ledger entry, closing the
   * crash window before the egress cost outbox is fsynced. */
  turnKey?: string | null;
  parentTurnKey?: string | null;
  /**
   * 模型权威留证(0143 四列)。null / 缺省 = gate 未生效 → 四列写 NULL。
   * handler(http/proxy/index.ts)从每请求 gate 结果透传;codexFinalizer 等其它 settle
   * 调用方不传 → 行为与本批次之前一致。
   */
  authority?: BillingAuthorityStamp | null;
  /**
   * 0170 durable-turn dispatch 身份(RFC §2/§3)。handler 按每请求 dispatch 反查后透传;
   * 非 dispatch 路径(legacy / codexFinalizer)不传 → usage_records 两列写 NULL。
   */
  dispatchId?: string | null;
  attemptNo?: number | null;
  /** Release-bound test sponsorship admitted before provider work. */
  verificationSponsorship?: VerificationSponsorshipSnapshot | null;
  /**
   * 0277:经外接 API key 进来的请求 → user_api_keys.id;容器 / 网页路径 null。
   * settle 打戳 usage_records.api_key_id 并累加 user_api_keys.spent_credits。
   */
  apiKeyId?: bigint | null;
}

export interface FinalizeOutcome {
  /** 写入 usage_records.cost_credits 的标称积分(基于 pricing 算出);abort/none → 0n */
  finalCredits: bigint;
  /**
   * 真正 debit 进 credit_ledger 的积分数(== ledger delta 绝对值)。
   *
   * 与 finalCredits 的区别:
   *   - clamp 场景:余额不足,debitedCredits = balance (< finalCredits)
   *   - billing_failed 场景(obs.kind='partial'):不走 ledger,debitedCredits=null
   *   - 23505 重入:DB 已提交,无法重读当次 debit → null
   *   - abort / cost=0 / 广播器想知道"有没有真的扣"→ null 表示不可用
   *
   * 广播/UI 应该用这个,不要用 finalCredits,否则 billing_failed/clamp 时会误报。
   */
  debitedCredits: bigint | null;
  /** Exact actual-debit amount persisted with the turn locator for GoalState
   * attribution. Unlike debitedCredits, zero is meaningful. Idempotent and
   * commit-proven recovery paths return the existing immutable locator amount
   * when available so callers can repair a missed fold/live refresh. */
  attributionCredits?: bigint | null;
  /** 'committed' | 'aborted' */
  state: "committed" | "aborted";
  /** journal 行的 PG 主键(== requestId) */
  requestId: string;
  /**
   * debit 完成后的 users.credits(== credit_ledger.balance_after)。
   *
   * 语义与 SettleResult.balanceAfter 一致:只要走了 ledger debit 事务就可读,
   * 即便 clamp 到 0n 也是合法值;非扣费路径 / 23505 重入 → null。
   * 调用方想展示"当前余额"且此处为 null 时,得另查 users 表。
   */
  balanceAfter: bigint | null;
}

export type JournalFailureCode =
  | "UNKNOWN"
  | "INVALID_REQUEST"
  | "RATE_LIMITED"
  | "UPSTREAM_UNAVAILABLE"
  | "UPSTREAM_REJECTED"
  | "CLIENT_ABORT"
  | "STREAM_FAILED"
  | "BILLING_FAILED"
  | "INTERNAL_ERROR"
  | "USER_CANCELLED";

/**
 * `makeFinalizer` 的返回类型。Phase 4(2026-05-18)切出 proxy/core.ts 时引入:
 * 让 `RoundTripCtx.finalize` 字段有命名类型,而不是裸 `ReturnType<typeof ...>`。
 */
export type FinalizerHandle = {
  commit: (obs: UsageObservation) => Promise<FinalizeOutcome>;
  /** OCV5-482: provider/model that actually served, kept in usage_records.price_snapshot.upstream. */
  setUpstream?: (upstream: { provider: string; model: string }) => void;
  fail: (
    obs: UsageObservation,
    err: unknown,
    failureCode?: JournalFailureCode,
  ) => Promise<FinalizeOutcome>;
  /**
   * 与 fail 同写库 + 写 abort journal,但 scheduler.release 走 client_error,
   * 不调 health.onFailure → 不扣账号健康分。用于上游 400 invalid_request_error
   * (用户参数损坏)与 ac.abort 客户端主动断流场景。
   */
  failClient: (
    obs: UsageObservation,
    err: unknown,
    failureCode?: JournalFailureCode,
  ) => Promise<FinalizeOutcome>;
};

export interface SettleResult {
  usageId: bigint;
  ledgerId: bigint | null;
  /**
   * true 表示 debit 被夹到余额(`debit < costCredits`),用户余额已扣到 0 但还欠 cost - balance。
   * 此时 metrics 应记 `billing_debit_total{result="insufficient"}` 而非 "success"。
   * 仅在 `args.status === 'success'` 且 `costCredits > 0n` 路径才可能为 true。
   */
  clamped: boolean;
  /**
   * 真正 debit 进 ledger 的积分数(负号已去掉,就是绝对值)。
   *   - status='success' + cost>0:实际 debit (clamp 时 = balance,否则 = costCredits)
   *   - status='billing_failed' / cost=0:不走 ledger → null
   *   - 23505 重入:无法重算 → null
   *
   * 调用方用这个值决定是否向前端广播"已扣费"事件,以及广播多少。
   */
  debitedCredits: bigint | null;
  /** Actual debit persisted beside the lossless turn locator. Zero preserves
   * usage-only/error/waived attribution without inventing a charge. */
  attributionCredits: bigint | null;
  /**
   * debit 完成后的 users.credits(即 ledger balance_after)。
   *
   * 取值规则:
   *   - 走 ledger debit 的事务路径(status='success' + cost>0 + 非 23505 重入)
   *     → debit 后的 newBalance(clamp 场景下可能是 0n,也算合法值)
   *   - status='billing_failed' / cost=0 / abort / 23505 重入 → null
   *
   * caller 想展示"当前余额"且这里拿到 null 时,请另查 users 表。
   */
  balanceAfter: bigint | null;
  /**
   * How this return was produced. Optional so historical callers stay valid.
   *   - new_commit: this invocation inserted usage (+ ledger when charged)
   *   - existing: UNIQUE (user_id, request_id) hit; row was already committed
   *   - commit_proven: COMMIT itself errored, independent read proved the row
   */
  commitDisposition?: "new_commit" | "existing" | "commit_proven";
  /**
   * OCV5-529: the cost_credits actually written to usage_records. A turn waiver or
   * verification sponsorship found inside the settle transaction makes this 0 even
   * when the caller passed costCredits > 0; the journal and logs must record this
   * value, not the pre-settle amount. Optional so historical test doubles stay valid.
   */
  settledCostCredits?: bigint;
}

export interface SettleUsageAndLedgerArgs {
  userId: bigint;
  /**
   * Claude 路径 = claude_accounts.id;DeepSeek 路径 = null(无账号池概念,
   * usage_records.account_id 写 NULL,0044 SET NULL FK 支持)。
   */
  accountId: bigint | null;
  requestId: string;
  model: string;
  usage: TokenUsage;
  snapshotJson: string;
  costCredits: bigint;
  status: "success" | "billing_failed" | "error";
  sessionId: string | null;
  /**
   * delegate 计费归因(0104):缺省 'chat' + null/null = 0104 前落库行为。
   * mode CHECK 约束允许 ('chat','agent','delegate');'agent' 是 v3 legacy 值,
   * 本函数不产出。
   */
  mode?: "chat" | "delegate" | "auto_dream";
  parentSessionId?: string | null;
  delegateAgentId?: string | null;
  /** Stable logical tape locators. Optional only for rolling compatibility
   * with usage created before lossless turn tapes. */
  turnKey?: string | null;
  parentTurnKey?: string | null;
  /**
   * 模型权威留证(0143 四列;方案 §4)。缺省/null → 四列写 NULL —— codexFinalizer、
   * 旧测试、影子期的 CCB 路径都不传,落库形状与本批次之前完全一致。
   */
  authority?: BillingAuthorityStamp | null;
  /**
   * 0170 durable-turn dispatch 身份(RFC-v5-durable-turn-dispatch §2/§3)。缺省/null →
   * dispatch_id / attempt_no 两列写 NULL(legacy 路径 / 非 dispatch 请求,rollback-safe)。
   * 双引擎(CCB proxy + codex durable)在此单点收敛写入。
   */
  dispatchId?: string | null;
  attemptNo?: number | null;
  verificationSponsorship?: VerificationSponsorshipSnapshot | null;
  boardProject?: {
    boardProjectId: string | null;
    source?: "session_bind" | "delegate_parent" | "explicit" | "migration_backfill";
  } | null;
  /**
   * 0277:外接 API key 归因。缺省/null → usage_records.api_key_id 写 NULL,
   * 不碰 user_api_keys(容器 / 网页 / codex 路径落库形状与之前完全一致)。
   */
  apiKeyId?: bigint | null;
}

/** COMMIT returned an error and independent reads could not yet prove whether
 * it committed. Callers must leave the journal recoverable; aborting could
 * contradict a debit that became visible after the connection was lost. */
export class SettlementCommitOutcomeUnknownError extends Error {
  constructor(
    readonly requestId: string,
    options?: { cause?: unknown },
  ) {
    super(`settlement COMMIT outcome is unknown for ${requestId}`, options);
    this.name = "SettlementCommitOutcomeUnknownError";
  }
}

/** Durable Codex billing recovery version persisted in request_finalize_journal.ctx. */
export const DURABLE_CODEX_RECOVERY_VERSION = "lossless_turn_tape_v2";

/** Prefix marking a permanently waived Codex journal that can never be reopened. */
export const PERMANENT_CODEX_WAIVER_PREFIX = "permanent_codex_waiver:";

export function permanentCodexWaiverReason(reason: string): string {
  return `${PERMANENT_CODEX_WAIVER_PREFIX}${reason}`.slice(0, 500);
}

export function isPermanentCodexWaiver(reason: unknown): reason is string {
  return typeof reason === "string" && reason.startsWith(PERMANENT_CODEX_WAIVER_PREFIX);
}

/** Antigravity route authority decision (OCV5-761). */
export type AntigravityRouteAuthority = "active" | "legacy" | "denied";
