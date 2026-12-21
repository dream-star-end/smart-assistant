/**
 * Stateless low-level billing ledger and inflight journal writer primitives.
 *
 * Layering invariant (unidirectional DAG):
 *   Engine Finalizers (antigravitySettle / codexFinalizer / cursorExternalSettle /
 *   zcodeCatalogSettle / proxyBilling / finalizeJournalReconciler / refund / ...)
 *     → billing/ledgerWriter.ts
 *     → billing/billingContracts.ts
 *
 * Pure physical extraction from `billing/proxyBilling.ts` — 100% behaviorally
 * identical SQL, lock order, two-bucket spend order, clamping, and 23505
 * idempotency semantics.
 */

import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaude/kernel";
import { isServiceTier, type ServiceTier } from "@openclaude/protocol";
import type { Pool } from "pg";
import {
  loadSettledUsageAttribution,
  stageUsageCostLocatorInBillingTransaction,
} from "../db/sessions/pgUsageAttributionReader.js";
import {
  type FinalizeContext,
  type JournalFailureCode,
  type SettleResult,
  type SettleUsageAndLedgerArgs,
  SettlementCommitOutcomeUnknownError,
} from "./billingContracts.js";
import { resolveBoardProjectAttribution } from "./boardProjectAttribution.js";
import { unadmittedToolRolloverSql } from "./boxToolRolloverIdentity.js";
import { parseBillingPricing } from "./persistedBillingPricing.js";
import type { ModelPricing } from "./pricing.js";
import { lockSpendRows, resolveOrgBillingContext, spendTwoBucket } from "./spend.js";
import { lockTurnBillingKeys } from "./turnLock.js";
import { verifySponsorshipForSettlement } from "./verificationSponsorship.js";

export { loadUsageAttributionCredits } from "../db/sessions/pgUsageAttributionReader.js";

/**
 * 在 stream 开始前原子申请一行 `inflight` journal。
 *
 * 返回 true 才代表本请求取得执行权；同 requestId 已存在时返回 false，调用方
 * 必须在上游 fetch 前停止。这里不能把冲突当“幂等 noop”继续执行：系统没有
 * 缓存可重放的模型响应，继续执行会产生第二份响应却没有第二条计费/审计记录。
 *
 * journal INSERT 必须先于上游 fetch,这样进程哪怕在 fetch 时 crash,journal 里
 * 也有这条 inflight 记录,reconciler 后续可以扫到并兜底退预扣(P1)。
 */
export async function startInflightJournal(
  pool: Pick<Pool, "query">,
  ctx: Pick<
    FinalizeContext,
    "requestId" | "userId" | "containerId" | "model" | "precheckCredits"
  > & {
    /** PR2 v1.0.66 — codex 路径透传 agent/account/source 到 ctx JSONB，reconciler
     *  重跑 / 排障可复原 turn 上下文。模型权威开启后还会持久化 server-owned 的精确
     *  billing pricing；跨 bridge settle 必须消费它，不能回读另一代异步缓存。普通同桥
     *  settle 仍以本地 inflight Map 中的 pricing 为准。anthropic 路径默认只含 model。 */
    ctxJson?: Record<string, unknown>;
    /** durable dispatch 身份(RFC §2.2)— 落**列**而非仅 ctx:reconciler 财务联查按
     *  dispatch_id 列直查,不落列 = 有账不认 → 误写"未计费"。legacy 路径不传 = NULL。 */
    dispatchId?: string | null;
    attemptNo?: number | null;
  },
): Promise<boolean> {
  const journalCtx = { model: ctx.model, ...(ctx.ctxJson ?? {}) };
  const inserted = await pool.query(
    `INSERT INTO request_finalize_journal
       (request_id, user_id, container_id, state, ctx, precheck_credits, dispatch_id, attempt_no)
     VALUES ($1, $2, $3, 'inflight', $4::jsonb, $5, $6, $7)
     ON CONFLICT (request_id) DO NOTHING`,
    [
      ctx.requestId,
      ctx.userId.toString(),
      // 2026-05-18 CC 外接 plan Phase 0:containerId 可为 null(API key strategy),
      // SQL 列允许 NULL(0015 SET NULL FK),pg bind null 即写 NULL。
      ctx.containerId === null ? null : ctx.containerId.toString(),
      JSON.stringify(journalCtx),
      ctx.precheckCredits.toString(),
      ctx.dispatchId ?? null,
      ctx.attemptNo ?? null,
    ],
  );
  return inserted.rowCount === 1;
}

/** 接管路径读 journal 现行(RFC §7.7):比对用**列**(权威),ctx 只补 model。 */
export async function readJournalForTakeover(
  pool: Pool,
  requestId: string,
): Promise<{
  state: string;
  userId: string;
  dispatchId: string | null;
  attemptNo: number | null;
  model: string | null;
  serviceTier?: ServiceTier | null | "invalid";
  billingPricing?: ModelPricing | null;
  hasBillingPricing?: boolean;
} | null> {
  const row = (
    await pool.query<{
      state: string;
      user_id: string;
      dispatch_id: string | null;
      attempt_no: number | null;
      ctx: Record<string, unknown> | null;
    }>(
      `SELECT state, user_id, dispatch_id, attempt_no, ctx
         FROM request_finalize_journal WHERE request_id = $1`,
      [requestId],
    )
  ).rows[0];
  if (!row) return null;
  const ctx = row.ctx && typeof row.ctx === "object" && !Array.isArray(row.ctx) ? row.ctx : null;
  const model = typeof ctx?.model === "string" ? ctx.model : null;
  const rawTier = ctx?.serviceTier;
  const serviceTier: ServiceTier | null | "invalid" =
    rawTier === undefined || rawTier === null ? null : isServiceTier(rawTier) ? rawTier : "invalid";
  const rawBp = ctx?.billingPricing;
  return {
    state: row.state,
    userId: row.user_id,
    dispatchId: row.dispatch_id,
    attemptNo: row.attempt_no,
    model,
    serviceTier,
    hasBillingPricing: rawBp !== undefined,
    billingPricing:
      model !== null && rawBp !== undefined ? parseBillingPricing(rawBp, model) : null,
  };
}

/**
 * Acquire the durable right to create financial settlement rows for a request.
 * A stale-stream reconciler may have already terminally aborted the journal;
 * in that case callers must not debit, even if a late upstream/Codex terminal
 * event contains valid usage.
 *
 * The UPDATE is also the concurrency fence:only `inflight` may become
 * `finalizing`, and the winner stores a random owner token in journal ctx.
 * PostgreSQL rechecks the WHERE after waiting on a concurrent row update, so
 * exactly one bridge can win. The token then fences both finalize and rollback;
 * a loser can neither debit nor abort the winner's settlement.
 */
export async function claimInflightJournalForSettlement(
  pool: Pool,
  requestId: string,
): Promise<string | null> {
  const settlementClaimId = randomUUID();
  const result = await pool.query(
    `UPDATE request_finalize_journal
        SET state='finalizing',
            ctx=jsonb_set(COALESCE(ctx, '{}'::jsonb), '{settlementClaimId}', to_jsonb($2::text), true),
            updated_at=NOW()
      WHERE request_id=$1 AND state='inflight'`,
    [requestId, settlementClaimId],
  );
  return result.rowCount === 1 ? settlementClaimId : null;
}

/**
 * journal owner CAS:finalizing → committed,落 final_credits + ledger/usage 关联。
 *
 * **PR2 v1.0.66 抽出**:从 makeFinalizer.runCommit 内联 SQL 抽出,
 * 只有持有 settlementClaimId 的 finalizer 能提交；0-row 必须抛错，已提交的
 * usage/ledger 留给 reconciler 按 request_id 补齐 journal，不得伪装成功。
 */
export async function finalizeInflightJournal(
  pool: Pool,
  ctx: {
    requestId: string;
    finalCredits: bigint;
    ledgerId: bigint | null;
    usageId: bigint;
    settlementClaimId: string;
  },
): Promise<void> {
  const finalized = await pool.query(
    `UPDATE request_finalize_journal
        SET state='committed',
            final_credits=$2,
            ledger_id=$3,
            usage_id=$4,
            failure_code=NULL,
            ctx=ctx - 'settlementClaimId',
            updated_at=NOW()
      WHERE request_id=$1
        AND state='finalizing'
        AND ctx->>'settlementClaimId'=$5`,
    [
      ctx.requestId,
      ctx.finalCredits.toString(),
      ctx.ledgerId === null ? null : ctx.ledgerId.toString(),
      ctx.usageId.toString(),
      ctx.settlementClaimId,
    ],
  );
  if (finalized.rowCount !== 1) {
    throw new Error(`request journal settlement fence lost for ${ctx.requestId}`);
  }
}

/**
 * journal CAS → aborted,落 error_msg + final_credits=0。
 *
 * **PR2 v1.0.66 抽出**:从 makeFinalizer.runAbort 内联 SQL 抽出。
 * 默认只允许未认领的 inflight abort；结算失败时必须同时提供 owner token，
 * 才能回滚自己持有的 finalizing。already committed 或别人的 claim 永不回退。
 */
const UNADMITTED_TOOL_ROLLOVER_PREDICATE = unadmittedToolRolloverSql();

const ABORT_INFLIGHT_JOURNAL_SQL = `UPDATE request_finalize_journal
        SET state='aborted',
            error_msg=$2,
            failure_code=$3,
            final_credits=0,
            ctx=(ctx - 'settlementClaimId') || CASE
              -- This same abort CAS proves admission can never occur. Persist
              -- closure before a disconnect/process exit can lose any Stop RPC.
              WHEN state='inflight' AND ${UNADMITTED_TOOL_ROLLOVER_PREDICATE}
              THEN '{"boxState":"prestart_stopped","boxRolloverCancelled":true}'::jsonb
              ELSE '{}'::jsonb END,
            updated_at=NOW()
      WHERE request_id=$1
        AND NOT (ctx ? 'remoteNativeBillingRecovery')
        AND (COALESCE(ctx->>'boxInvocationRecovery', '') <> 'v1'
          OR COALESCE(ctx->>'boxState', '') IN ('', 'prestart_stopped'))
        AND (state='inflight')`;

const ABORT_FINALIZING_JOURNAL_SQL = `UPDATE request_finalize_journal
        SET state='aborted',
            error_msg=$2,
            failure_code=$3,
            final_credits=0,
            ctx=(ctx - 'settlementClaimId') || CASE
              -- This same abort CAS proves admission can never occur. Persist
              -- closure before a disconnect/process exit can lose any Stop RPC.
              WHEN state='inflight' AND ${UNADMITTED_TOOL_ROLLOVER_PREDICATE}
              THEN '{"boxState":"prestart_stopped","boxRolloverCancelled":true}'::jsonb
              ELSE '{}'::jsonb END,
            updated_at=NOW()
      WHERE request_id=$1
        AND NOT (ctx ? 'remoteNativeBillingRecovery')
        AND (COALESCE(ctx->>'boxInvocationRecovery', '') <> 'v1'
          OR COALESCE(ctx->>'boxState', '') IN ('', 'prestart_stopped'))
        AND (state='finalizing' AND ctx->>'settlementClaimId'=$4)`;

export async function abortInflightJournal(
  pool: Pool,
  requestId: string,
  errorMsg: string,
  failureCode: JournalFailureCode = "UNKNOWN",
  settlementClaimId?: string,
): Promise<boolean> {
  const aborted = await pool.query(
    settlementClaimId === undefined ? ABORT_INFLIGHT_JOURNAL_SQL : ABORT_FINALIZING_JOURNAL_SQL,
    settlementClaimId === undefined
      ? [requestId, errorMsg, failureCode]
      : [requestId, errorMsg, failureCode, settlementClaimId],
  );
  return aborted.rowCount === 1;
}

/** An already-paid Box invocation may finish after its HTTP client leaves.
 * Keep that request's Redis reservation until its original usage settles;
 * prelaunch failures and all other models retain the normal release path. */
export async function shouldRetainBoxPrecheck(
  pool: Pool,
  requestId: string,
  userId: bigint,
): Promise<boolean> {
  const found = await pool.query<{ retained: boolean }>(
    `SELECT (rfj.state IN ('inflight','finalizing')
        AND rfj.ctx->>'boxInvocationRecovery'='v1'
        AND (rfj.ctx->>'boxLaunchPermit'='true'
          OR rfj.ctx ? 'boxOwnerRequestId')
        AND NOT EXISTS (SELECT 1 FROM usage_records ur
          WHERE ur.request_id=rfj.request_id AND ur.user_id=rfj.user_id))
        AS retained
       FROM request_finalize_journal rfj
      WHERE rfj.request_id=$1 AND rfj.user_id=$2`,
    [requestId, userId.toString()],
  );
  return found.rowCount === 1 && found.rows[0]?.retained === true;
}

/**
 * **PR2 v1.0.66 — export 供 codex 计费路径复用**(`packages/commercial/src/billing/codexFinalizer.ts`)。
 *
 * 单 PG 事务:INSERT usage_records → (status='success' && cost>0) FOR UPDATE users
 * → INSERT credit_ledger → 反写 usage_records.ledger_id。
 *
 * 调用方约束:
 *   - costCredits 必须 caller 自己用 computeCost(usage, derivedPricing) 算好
 *     (multiplier 已 apply 进 derivedPricing 了);**这里不重算**
 *   - status='success' + cost>0 才走 ledger debit;'billing_failed'/'error'/cost=0
 *     只落 usage_records 不扣费(audit 痕)
 *   - 重入(同 requestId 二次调用)由 (user_id, request_id) UNIQUE 守门,
 *     返回的 debitedCredits=null,balanceAfter=null,clamped=false
 */
export interface UsageErrorAttributionFields {
  /** Optional explicit error message / code persisted to `usage_records.error_msg`. */
  errorMsg?: string | null;
  errorCode?: string | null;
  failureReason?: string | null;
}

const USAGE_ERROR_MSG_CHAR_BOUND = 240;

function sanitizeUsageErrorText(raw: string): string | null {
  const withoutControls = Array.from(raw, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f ? " " : ch;
  }).join("");
  const redacted = withoutControls
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|oc-[a-z0-9]+\.[A-Za-z0-9._-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, "[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password)=([^&\s]+)/gi, "$1=[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (redacted.length === 0) return null;
  const chars = Array.from(redacted);
  return chars.length > USAGE_ERROR_MSG_CHAR_BOUND
    ? chars.slice(0, USAGE_ERROR_MSG_CHAR_BOUND).join("")
    : redacted;
}

function pickNonEmptyString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const clean = sanitizeUsageErrorText(val);
      if (clean !== null) return clean;
    }
  }
  return null;
}

const SNAPSHOT_ERROR_KEYS = [
  "error_msg",
  "errorMsg",
  "codex_terminal_code",
  "antigravity_terminal_code",
  "cursor_terminal_code",
  "zcode_terminal_code",
  "terminal_code",
  "terminalCode",
  "error_code",
  "errorCode",
  "failure_code",
  "failureCode",
  "failure_reason",
  "failureReason",
] as const;

const RECEIPT_V5_ERROR_KEYS = [
  "terminalCode",
  "terminal_code",
  "errorCode",
  "error_code",
  "failureReason",
  "failure_reason",
  "reason",
] as const;

const ENGINE_STATUS_PREFIXES = [
  ["codex_status", "codex"],
  ["antigravity_status", "antigravity"],
  ["cursor_status", "cursor"],
  ["zcode_status", "zcode"],
] as const;

function extractRemoteNativeErrorMsg(parsed: Record<string, unknown>): string | null {
  const receiptV5 = parsed.turn_receipt_v5;
  if (isRecord(receiptV5)) {
    const fromV5 = pickNonEmptyString(receiptV5, RECEIPT_V5_ERROR_KEYS);
    if (fromV5 !== null) return fromV5;
  }
  const remoteNative = parsed.remote_native;
  if (!isRecord(remoteNative)) return null;
  const fromNative = pickNonEmptyString(remoteNative, ["errorCode", "terminalCode", "reason"]);
  if (fromNative !== null) return fromNative;
  const engineTag = pickNonEmptyString(remoteNative, ["engineId", "backendKind", "driverId"]);
  return engineTag !== null ? sanitizeUsageErrorText(`remote_native_error:${engineTag}`) : null;
}

function extractSnapshotErrorMsg(snapshotJson: string): string | null {
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(snapshotJson) as unknown;
    if (isRecord(raw)) parsed = raw;
  } catch {
    return null;
  }
  if (parsed === null) return null;

  const direct = pickNonEmptyString(parsed, SNAPSHOT_ERROR_KEYS);
  if (direct !== null) return direct;

  const remote = extractRemoteNativeErrorMsg(parsed);
  if (remote !== null) return remote;

  for (const [key, prefix] of ENGINE_STATUS_PREFIXES) {
    const val = parsed[key];
    if (typeof val === "string" && val.trim().length > 0 && val !== "success") {
      const clean = sanitizeUsageErrorText(`${prefix}_${val}`);
      if (clean !== null) return clean;
    }
  }

  const waived = pickNonEmptyString(parsed, ["waived"]);
  if (waived !== null) return waived;

  const extProto = pickNonEmptyString(parsed, ["external_protocol"]);
  return extProto !== null ? sanitizeUsageErrorText(`external_${extProto}_error`) : null;
}

/**
 * Derive a sanitized, bounded `usage_records.error_msg` without touching billing math.
 * Returns `null` for normal `status='success'` rows unless an explicit error field was passed;
 * guarantees a non-null attribution string for `status='error'` (and `'billing_failed'`).
 */
export function resolveUsageErrorMsg(
  args: Pick<SettleUsageAndLedgerArgs, "status" | "snapshotJson" | "mode"> &
    UsageErrorAttributionFields,
): string | null {
  for (const explicit of [args.errorMsg, args.errorCode, args.failureReason]) {
    if (typeof explicit === "string") {
      const clean = sanitizeUsageErrorText(explicit);
      if (clean !== null) return clean;
    }
  }
  if (args.status === "success") return null;

  const fromSnapshot = extractSnapshotErrorMsg(args.snapshotJson);
  if (fromSnapshot !== null) return fromSnapshot;

  if (args.status === "billing_failed") return "billing_partial";
  return args.mode === "delegate" ? "delegate_usage_error" : "usage_error";
}

export async function settleUsageAndLedger(
  pool: Pool,
  args: SettleUsageAndLedgerArgs & UsageErrorAttributionFields,
): Promise<SettleResult> {
  const client = await pool.connect();
  let commitAttempted = false;
  try {
    await client.query("BEGIN");
    // Exact turn-waiver fence. Delegate usage locks both child and parent/root
    // in canonical order; terminal finalization/refund uses the same key and
    // therefore cannot race between "checked marker" and debit COMMIT.
    const billingTurnKeys = await lockTurnBillingKeys(client, args.userId, [
      args.turnKey,
      args.parentTurnKey,
    ]);
    let turnWaived = false;
    if (billingTurnKeys.length > 0) {
      const waived = await client.query(
        `SELECT 1 FROM turn_waivers
          WHERE user_id=$1 AND turn_key = ANY($2::text[])
          LIMIT 1`,
        [args.userId.toString(), billingTurnKeys],
      );
      turnWaived = (waived.rowCount ?? 0) > 0;
    }
    const verificationSponsored = await verifySponsorshipForSettlement(
      client,
      args.verificationSponsorship,
    );
    const settledCostCredits = turnWaived || verificationSponsored ? 0n : args.costCredits;
    const settledSnapshotJson = turnWaived
      ? JSON.stringify({
          ...(JSON.parse(args.snapshotJson) as Record<string, unknown>),
          waived: "turn_auto_waive",
          wouldHaveCharged: args.costCredits.toString(),
        })
      : verificationSponsored
        ? JSON.stringify({
            ...(JSON.parse(args.snapshotJson) as Record<string, unknown>),
            waived: "verification_sponsorship",
            verificationRunId: args.verificationSponsorship!.runId,
            wouldHaveCharged: args.costCredits.toString(),
          })
        : args.snapshotJson;
    // org 归属解析(0112 企业版):tx 内、锁前一次索引点查。成员在某 active org 语境 →
    // 打戳 usage_records.org_id(**与扣费桶解耦**:只看成员是否在 org,无论钱从哪个桶扣);
    // billing_enabled=true 才让 org 钱包参与扣费(下面 spendTwoBucket 传 orgId)。
    const orgCtx = await resolveOrgBillingContext(client, args.userId);
    const spendOrgId = orgCtx?.billingEnabled ? orgCtx.orgId : undefined;
    const spends = args.status === "success" && settledCostCredits > 0n;
    // P2b F8: take the wallet row locks before INSERT usage_records. That INSERT's user_id foreign
    // key share-locks the users row; taking FOR UPDATE only afterwards (in spendTwoBucket) let two
    // concurrent settles of one user deadlock on the lock upgrade. Its org_id foreign key also
    // locks the stamped org, so that row goes first (orgs → users): FOR UPDATE when the org pays,
    // the same strength lockSpendRows takes, otherwise the KEY SHARE the INSERT would take.
    if (spends) {
      if (orgCtx) {
        await client.query(
          spendOrgId === undefined
            ? "SELECT 1 FROM orgs WHERE id = $1::bigint FOR KEY SHARE"
            : "SELECT 1 FROM orgs WHERE id = $1::bigint FOR UPDATE",
          [orgCtx.orgId],
        );
      }
      await lockSpendRows(client, { userId: args.userId, orgId: spendOrgId });
    }
    let usageId: bigint;
    let ledgerId: bigint | null = null;
    let clamped = false;
    let balanceAfter: bigint | null = null;
    let debitedCredits: bigint | null = null;
    try {
      const attribution = await resolveBoardProjectAttribution(client, {
        usageUserId: args.userId,
        sessionId: args.sessionId,
        parentSessionId: args.parentSessionId,
        mode: args.mode,
        explicit: args.boardProject ?? null,
      });
      const resolvedErrorMsg = resolveUsageErrorMsg(args);
      const baseUsageParams: unknown[] = [
        args.userId.toString(),
        // OCV5-392: Auto-Dream is a chat call by mode; the workload column (0304) tells it apart.
        args.mode === "auto_dream" ? "chat" : (args.mode ?? "chat"),
        // accountId === null → SQL NULL(deepseek 路径)
        args.accountId === null ? null : args.accountId.toString(),
        args.model,
        BigInt(args.usage.input_tokens).toString(),
        BigInt(args.usage.output_tokens).toString(),
        BigInt(args.usage.cache_read_tokens).toString(),
        BigInt(args.usage.cache_write_tokens).toString(),
        settledSnapshotJson,
        settledCostCredits.toString(),
        args.sessionId,
        args.parentSessionId ?? null,
        args.delegateAgentId ?? null,
        args.requestId,
        args.status,
        // org 语境即打戳(orgCtx 非空),不受 billing_enabled 影响。
        orgCtx?.orgId ?? null,
        // 0143 模型权威留证(不适用置 NULL)。BIGINT 列用十进制字符串绑,避免 JS number 丢精度。
        args.authority?.executionRevision ?? null,
        args.authority?.projectionRevision ?? null,
        args.authority ? args.authority.securityEpoch.toString() : null,
        args.authority?.kind ?? null,
        args.turnKey ?? null,
        args.parentTurnKey ?? null,
        // 0170 durable-turn dispatch 身份(双引擎收敛的唯一 usage_records 写入点)。
        args.dispatchId ?? null,
        args.attemptNo ?? null,
        verificationSponsored ? args.verificationSponsorship!.runId : null,
        verificationSponsored ? args.costCredits.toString() : null,
        attribution.boardProjectId,
        attribution.source,
        attribution.capturedAt,
        // 0277 外接 API key 归因(非 API key 路径 NULL)。
        args.apiKeyId === null || args.apiKeyId === undefined ? null : args.apiKeyId.toString(),
        args.mode === "auto_dream" ? "auto_dream" : null,
      ];
      // Omit `error_msg` when null (normal status='success') so column defaults to NULL
      // and minimal temp-table schemas without `error_msg` remain 100% compatible.
      const ins = await client.query<{ id: string }>(
        resolvedErrorMsg !== null
          ? `INSERT INTO usage_records
              (user_id, mode, account_id, model,
               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
               price_snapshot, cost_credits, session_id, parent_session_id,
               delegate_agent_id, request_id, status, org_id,
               execution_revision, projection_revision, security_epoch, authority_kind,
               turn_key, parent_turn_key, dispatch_id, attempt_no,
               verification_run_id, would_have_cost_credits,
               board_project_id, board_project_source, board_project_captured_at,
               api_key_id, workload, error_msg)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16,
                     $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32)
             RETURNING id::text AS id`
          : `INSERT INTO usage_records
              (user_id, mode, account_id, model,
               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
               price_snapshot, cost_credits, session_id, parent_session_id,
               delegate_agent_id, request_id, status, org_id,
               execution_revision, projection_revision, security_epoch, authority_kind,
               turn_key, parent_turn_key, dispatch_id, attempt_no,
               verification_run_id, would_have_cost_credits,
               board_project_id, board_project_source, board_project_captured_at,
               api_key_id, workload)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16,
                     $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31)
             RETURNING id::text AS id`,
        resolvedErrorMsg !== null ? [...baseUsageParams, resolvedErrorMsg] : baseUsageParams,
      );
      usageId = BigInt(ins.rows[0]!.id);
    } catch (err) {
      // 23505 = unique_violation;复用 (user_id, request_id) 上的 UNIQUE
      if (isUniqueViolation(err)) {
        // PG transaction 撞 23505 后整个 tx 进入 aborted state,
        // 后续语句直到 ROLLBACK/COMMIT 前全部报 25P02。
        // 幂等路径只需读出另一并发 tx 已提交的行,不再走本事务内 ledger 写入,
        // 因此先 ROLLBACK 结束 aborted tx,SELECT 走 autocommit 读已提交行即可。
        await client.query("ROLLBACK");
        const settled = await loadSettledUsageAttribution(client, args.userId, args.requestId);
        if (settled === null) throw err;
        // 重试时无法重新算 clamp(原始 balance 已变),保守标 false。
        // metric 只对首次 settle 路径完整反映 — 重复 settle 是边界场景,
        // 由 inflight 兜底,clamp 状态以原 ledger memo 为准(非 metric 来源)。
        return {
          usageId: settled.usageId,
          ledgerId: settled.ledgerId,
          clamped: false,
          // 重入路径 DB 已是提交态,原始 debit 金额无法安全重算,标 null
          // (caller 用 null 决定不对外广播 cost_charged,只靠 refreshBalance 更新气泡)。
          debitedCredits: null,
          // A crash may have happened after usage+ledger+pending committed but
          // before the post-commit fold/broadcast. Returning the existing exact
          // locator lets the retry drive that live refresh without re-debiting.
          attributionCredits: settled.attributionCredits,
          // 同上:余额可能被别的并发请求改过,无法还原当时的 balance_after。
          balanceAfter: null,
          commitDisposition: "existing",
          settledCostCredits: settled.costCredits,
        };
      }
      throw err;
    }
    if (spends) {
      // 双钱包扣费收口（0096）：先扣 period_credits 期内桶再扣 users.credits 持久钱包，
      // 各桶 FOR UPDATE 行锁串行化、按桶各写一条 credit_ledger（balance_after=该桶扣后值）。
      // 余额 < cost：不回滚 stream(已发字节回不来)，clamp 到总可用；status 仍 'success'，
      // billing_debit_total{result="insufficient"} +1 由 runCommit 据 settled.clamped 上报。
      const spend = await spendTwoBucket(client, {
        userId: args.userId,
        amount: settledCostCredits,
        reason: "chat",
        // OCV5-392: memory consolidation debits carry workload='auto_dream' (0304).
        workload: args.mode === "auto_dream" ? "auto_dream" : null,
        ref: { type: "usage_record", id: usageId.toString() },
        memo: `cost=${settledCostCredits}`,
        // billing_enabled=false 的成员:打戳但个人桶付(不传 orgId)。org 非 active 时
        // spendTwoBucket 内 FOR UPDATE 会再兜底 fail-open 降级个人桶。
        orgId: spendOrgId,
        // 成员月度 org 预算(§17.4):随 orgId 一并传入,org 桶超限静默落个人桶。
        monthlyOrgBudget: orgCtx?.billingEnabled ? orgCtx.monthlyOrgBudget : undefined,
      });
      clamped = spend.clamped;
      // balance_after 对外广播取"总可用"(期内桶+钱包)，对齐前端余额气泡语义。
      balanceAfter = spend.totalAfter;
      debitedCredits = spend.debited;
      ledgerId = spend.primaryLedgerId;
      if (ledgerId !== null) {
        await client.query("UPDATE usage_records SET ledger_id=$1 WHERE id=$2", [
          ledgerId.toString(),
          usageId.toString(),
        ]);
      }
      // 0277:单 key 累计(名义口径 = cost_credits,与报表 SUM(cost_credits) 一致;
      // 不用 debited,clamp 时也按名义累计,让上限语义与 "报表里看到的消耗" 对齐)。
      // 同事务:usage 行与 spent 快照要么一起提交要么一起回滚。
      if (args.apiKeyId !== null && args.apiKeyId !== undefined) {
        await client.query(
          "UPDATE user_api_keys SET spent_credits = spent_credits + $2 WHERE id = $1",
          [args.apiKeyId.toString(), settledCostCredits.toString()],
        );
      }
    }
    const targetTurnKey = args.parentTurnKey ?? args.turnKey ?? null;
    const attributionCredits = targetTurnKey === null ? null : (debitedCredits ?? 0n);
    if (attributionCredits !== null) {
      await stageUsageCostLocatorInBillingTransaction(client, {
        requestId: args.requestId,
        userId: `c:${args.userId.toString()}`,
        sessionId: args.sessionId,
        parentSessionId: args.parentSessionId ?? null,
        delegateAgentId: args.delegateAgentId ?? null,
        turnKey: args.turnKey ?? null,
        parentTurnKey: args.parentTurnKey ?? null,
        // The locator is also the durable join from usage_records to this
        // tape. A zero actual debit must therefore still be staged; the goal
        // token aggregate reads the usage row while the credit aggregate adds
        // exactly zero. This commits atomically with usage/ledger truth.
        costCredits: attributionCredits,
      });
    }
    commitAttempted = true;
    await client.query("COMMIT");
    return {
      usageId,
      ledgerId,
      clamped,
      debitedCredits,
      attributionCredits,
      balanceAfter,
      commitDisposition: "new_commit",
      settledCostCredits,
    };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    if (commitAttempted) {
      // Use a new pool checkout: the transaction connection may be dead or in
      // an indeterminate protocol state. A committed usage row is permanent
      // financial truth and lets the journal finalize idempotently.
      for (const delayMs of [0, 50, 150]) {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        try {
          const settled = await loadSettledUsageAttribution(pool, args.userId, args.requestId);
          if (settled) {
            return {
              usageId: settled.usageId,
              ledgerId: settled.ledgerId,
              clamped: false,
              debitedCredits: null,
              attributionCredits: settled.attributionCredits,
              balanceAfter: null,
              commitDisposition: "commit_proven",
              settledCostCredits: settled.costCredits,
            };
          }
        } catch {
          // A failed proof query is also indeterminate; retry, never abort.
        }
      }
      throw new SettlementCommitOutcomeUnknownError(args.requestId, { cause: err });
    }
    throw err;
  } finally {
    client.release();
  }
}

function isUniqueViolation(err: unknown): boolean {
  return isRecord(err) && err.code === "23505";
}
