/**
 * V3 Phase 1 — billing proxy finalizer orchestrator.
 *
 * Pure contracts live in `./billingContracts.ts` and stateless ledger/journal
 * writer primitives live in `./ledgerWriter.ts`. This module orchestrates
 * `makeFinalizer` (single-shot commit / fail / failClient + scheduler/preCheck
 * release) and re-exports the contracts and writer primitives for backward
 * compatibility.
 */

import { isBoxApiModel } from "@openclaude/protocol";
import type { Pool } from "pg";
import { type PoolOutcome, readPoolOutcome } from "../account-pool/policy/outcome.js";
import type { AccountScheduler, ReleaseResult } from "../account-pool/scheduler.js";
import { incrBillingDebit } from "../admin/metrics.js";
import { errMessageShort, errSummary } from "../http/util.js";
import {
  type BillingAuthorityStamp,
  type FinalizeContext,
  type FinalizeOutcome,
  type FinalizerHandle,
  type JournalFailureCode,
  type SettleResult,
  SettlementCommitOutcomeUnknownError,
  type UsageObservation,
} from "./billingContracts.js";
import { computeCost, type TokenUsage } from "./calculator.js";
import {
  abortInflightJournal,
  claimInflightJournalForSettlement,
  finalizeInflightJournal,
  loadUsageAttributionCredits,
  readJournalForTakeover,
  settleUsageAndLedger,
  shouldRetainBoxPrecheck,
  startInflightJournal,
} from "./ledgerWriter.js";
import { type PreCheckRedis, releasePreCheck } from "./preCheck.js";

export type {
  BillingAuthorityStamp,
  FinalizeContext,
  FinalizeOutcome,
  FinalizerHandle,
  JournalFailureCode,
  SettleResult,
  UsageObservation,
};
export {
  SettlementCommitOutcomeUnknownError,
  abortInflightJournal,
  claimInflightJournalForSettlement,
  finalizeInflightJournal,
  loadUsageAttributionCredits,
  readJournalForTakeover,
  settleUsageAndLedger,
  shouldRetainBoxPrecheck,
  startInflightJournal,
};

interface FinalizeDeps {
  pgPool: Pool;
  preCheckRedis: PreCheckRedis;
  scheduler: AccountScheduler;
}

/**
 * Single-shot finalizer 工厂。
 *
 * 返回的 commit / fail 内部用 once-flag 包裹,保证两者总共只有一次实际效果。
 * 第二次/第三次调用立即返回上次的结果。
 *
 * 不变量:
 *   - release(scheduler) 与 releasePreCheck(redis) 都在这里发生,**不在外面**
 *   - DB 出错绝不阻塞响应已 flush 的字节流(异常被 catch + log + alert metric 留待运营)
 *   - usage_records 可能写不进去(如 status='error');不写 ledger 也不写 journal final
 *
 * 调用契约:外层 try 里 commit(observed),catch 里 fail(observed, err)。
 * finally 里**不要**再调任何 release —— finalize 内部已经搞定。
 */
export function makeFinalizer(deps: FinalizeDeps, ctx: FinalizeContext): FinalizerHandle {
  let done: FinalizeOutcome | null = null;
  let inflight: Promise<FinalizeOutcome> | null = null;
  let servedUpstream: { provider: string; model: string } | null = null;

  async function runCommit(obs: UsageObservation): Promise<FinalizeOutcome> {
    if (obs.kind === "none") {
      // 看不到任何 usage 但 stream 正常结束 — 罕见(上游协议异常)。
      // 视为 abort,不扣费。
      return runAbort(obs, new Error("no usage observed in successful stream"), "BILLING_FAILED");
    }
    const usage = obs.usage;
    const { cost_credits, snapshot } = computeCost(usage, ctx.pricing);
    const status = obs.kind === "final" ? "success" : "billing_failed";
    // 免单规则(boss 2026-07-02):模型无响应/超时不向用户收费。代理层可判定的
    // 形态 = 流按"成功"收尾但 output_tokens 为 0 —— 正常回复(含 tool_use)至少
    // 产生 1 个 output token,零输出即"上游 hang/超时后吐了个空壳 usage"。此时
    // input/cache 成本平台自担:usage_records 照写(审计留痕,cost=0),ledger 不扣,
    // 前端不出 cost_charged。上游直接失败/中断的请求走 fail/abort 路径,本就不扣。
    const waivedNoOutput =
      status === "success" && BigInt(usage.output_tokens ?? 0) === 0n && cost_credits > 0n;
    const effectiveCredits = waivedNoOutput ? 0n : cost_credits;
    // 二阶段:journal→finalizing,再原子写 usage/ledger。只有结算事务尚未提交时
    // 才允许走 abort；结算一旦成功，journal 最终 CAS 失败必须留在 finalizing
    // 交给 reconciler，绝不能把已扣费请求回退成 aborted。
    let settled: SettleResult;
    let settlementClaimId: string | null = null;
    try {
      settlementClaimId = await claimInflightJournalForSettlement(deps.pgPool, ctx.requestId);
      if (settlementClaimId === null) {
        // A stale-stream reconciler may already have terminally aborted this
        // journal. Settling after that CAS loss would debit the user while the
        // durable request truth remains "aborted" (and later GC loses the
        // association entirely). Never create usage/ledger rows without first
        // owning a settleable journal state.
        ctx.log.warn("proxy_finalize_claim_lost", {
          requestId: ctx.requestId,
        });
        // Another bridge/finalizer owns `finalizing`, or the journal is already
        // terminal. Never let the loser abort the winner's claim.
        return {
          finalCredits: 0n,
          debitedCredits: null,
          state: "aborted",
          requestId: ctx.requestId,
          balanceAfter: null,
        };
      }
      // 写 usage_records + credit_ledger + 更新 users.credits 一个事务里
      settled = await settleUsageAndLedger(deps.pgPool, {
        userId: ctx.userId,
        accountId: ctx.accountId,
        requestId: ctx.requestId,
        model: ctx.model,
        usage,
        snapshotJson: JSON.stringify({
          ...snapshot,
          ...(servedUpstream ? { upstream: servedUpstream } : {}),
          ...(waivedNoOutput
            ? { waived: "no_output", wouldHaveCharged: cost_credits.toString() }
            : {}),
        }),
        costCredits: effectiveCredits,
        status,
        sessionId: ctx.sessionId ?? null,
        mode: ctx.mode,
        parentSessionId: ctx.parentSessionId,
        delegateAgentId: ctx.delegateAgentId,
        turnKey: ctx.turnKey,
        parentTurnKey: ctx.parentTurnKey,
        authority: ctx.authority ?? null,
        dispatchId: ctx.dispatchId ?? null,
        attemptNo: ctx.attemptNo ?? null,
        verificationSponsorship: ctx.verificationSponsorship ?? null,
        apiKeyId: ctx.apiKeyId ?? null,
      });
    } catch (err) {
      ctx.log.error("proxy_finalize_settle_db_failed", {
        err: errSummary(err),
        precheckCredits: ctx.precheckCredits.toString(),
      });
      // settle 写库失败 = billing_debit_failures_total{result="error"}
      incrBillingDebit("error");
      if (err instanceof SettlementCommitOutcomeUnknownError) {
        // Never turn an indeterminate COMMIT into an aborted waiver: a debit
        // may already exist and the reconciler will join durable usage truth.
        ctx.log.warn("proxy_finalize_commit_outcome_unknown", {
          requestId: ctx.requestId,
        });
        return {
          finalCredits: effectiveCredits,
          debitedCredits: null,
          attributionCredits: null,
          state: "committed",
          requestId: ctx.requestId,
          balanceAfter: null,
        };
      }
      return runAbort(obs, err, "BILLING_FAILED", settlementClaimId ?? undefined);
    }

    // OCV5-529: a turn waiver applied while this request was in flight zeroes the
    // charge inside the settle transaction; record what was actually settled.
    const settledCredits = settled.settledCostCredits ?? effectiveCredits;
    try {
      await finalizeInflightJournal(deps.pgPool, {
        requestId: ctx.requestId,
        finalCredits: settledCredits,
        ledgerId: settled.ledgerId,
        usageId: settled.usageId,
        settlementClaimId,
      });
    } catch (err) {
      ctx.log.warn("proxy_finalize_journal_pending", {
        errorClass: err instanceof Error ? "Error" : typeof err,
      });
      // Financial truth is already committed. The reconciler joins the durable
      // usage row by request_id and completes this journal CAS later.
    }
    ctx.log.info("proxy_finalize_committed", {
      finalCredits: settledCredits.toString(),
      kind: obs.kind,
      usage: usageToLog(usage),
      clamped: settled.clamped,
      ...(waivedNoOutput ? { waived: "no_output", wouldHaveCharged: cost_credits.toString() } : {}),
      ...(settledCredits < effectiveCredits
        ? { waived: "settle_waiver", wouldHaveCharged: effectiveCredits.toString() }
        : {}),
    });
    // 2I-2: billing_debit 三态语义重新对齐(Codex 审核结论):
    //   * success      = obs.kind='final' + cost>0 + 余额 >= cost (足额扣款)
    //   * insufficient = obs.kind='final' + cost>0 + 余额 < cost (debit 被夹到 0,欠费)
    //   * (不计数)    = obs.kind='partial' (status='billing_failed' 路径不走 ledger debit,settle 计 partial)
    //   * error        = settle 写库失败 (catch 块)
    if (status === "success" && settledCredits > 0n) {
      incrBillingDebit(settled.clamped ? "insufficient" : "success");
    }
    return {
      finalCredits: settledCredits,
      debitedCredits: settled.debitedCredits,
      attributionCredits: settled.attributionCredits,
      state: "committed",
      requestId: ctx.requestId,
      balanceAfter: settled.balanceAfter,
    };
  }

  async function runAbort(
    _obs: UsageObservation,
    err: unknown,
    failureCode: JournalFailureCode = "UNKNOWN",
    settlementClaimId?: string,
  ): Promise<FinalizeOutcome> {
    const msg = errMessageShort(err);
    try {
      await abortInflightJournal(
        deps.pgPool,
        ctx.requestId,
        msg,
        failureCode,
        settlementClaimId,
      );
    } catch (dbErr) {
      ctx.log.error("proxy_finalize_abort_db_failed", { err: errSummary(dbErr) });
    }
    ctx.log.warn("proxy_finalize_aborted", { reason: msg });
    return {
      finalCredits: 0n,
      debitedCredits: null,
      state: "aborted",
      requestId: ctx.requestId,
      balanceAfter: null,
    };
  }

  async function runFinalizeAndRelease(
    runner: () => Promise<FinalizeOutcome>,
    schedulerResult: "success" | "failure" | "client_error",
    schedulerErrMsg: string | null,
    schedulerOutcome: PoolOutcome | null = null,
  ): Promise<FinalizeOutcome> {
    if (done) return done;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const out = await runner();
        // A Box call can outlive its HTTP stream. On an aborted stream, do
        // not hand its reserved balance to another request while the paid CLI
        // still has no settled usage. An uncertain status retains until TTL.
        let retainBoxReservation = false;
        if (isBoxApiModel(ctx.model) && out.state === "aborted") {
          try {
            retainBoxReservation = await shouldRetainBoxPrecheck(
              deps.pgPool,
              ctx.requestId,
              ctx.userId,
            );
          } catch {
            retainBoxReservation = true;
          }
        }
        if (!retainBoxReservation) {
          try {
            await releasePreCheck(deps.preCheckRedis, ctx.preCheckReservation);
          } catch (e) {
            ctx.log.warn("proxy_release_precheck_failed", { err: errSummary(e) });
          }
        }
        // DeepSeek/MiniMax 路径(accountId===null)无 claude_accounts pool slot 要回流;
        // 跳过 scheduler.release。accountId 与 slotId 同生死,配对判 null 同时让 TS 收窄
        // slotId 为非 null(避免裸 `!`,Codex 计划审 nice-to-have)。
        if (ctx.accountId !== null && ctx.slotId !== null) {
          try {
            const releaseResult: ReleaseResult =
              schedulerResult === "success"
                ? { kind: "success" }
                : schedulerResult === "client_error"
                  ? { kind: "client_error", error: schedulerErrMsg }
                  : { kind: "failure", error: schedulerErrMsg, outcome: schedulerOutcome };
            await deps.scheduler.release({
              account_id: ctx.accountId,
              slotId: ctx.slotId,
              result: releaseResult,
            });
          } catch (e) {
            ctx.log.warn("proxy_release_scheduler_failed", { err: errSummary(e) });
          }
        }
        done = out;
        return out;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  return {
    commit: (obs) => runFinalizeAndRelease(() => runCommit(obs), "success", null),
    setUpstream: (upstream) => {
      servedUpstream = upstream;
    },
    fail: (obs, err, failureCode) =>
      runFinalizeAndRelease(
        () => runAbort(obs, err, failureCode),
        "failure",
        errMessageShort(err),
        readPoolOutcome(err),
      ),
    failClient: (obs, err, failureCode) =>
      runFinalizeAndRelease(
        () => runAbort(obs, err, failureCode),
        "client_error",
        errMessageShort(err),
      ),
  };
}

function usageToLog(u: TokenUsage): Record<string, string> {
  return {
    input_tokens: BigInt(u.input_tokens).toString(),
    output_tokens: BigInt(u.output_tokens).toString(),
    cache_read_tokens: BigInt(u.cache_read_tokens).toString(),
    cache_write_tokens: BigInt(u.cache_write_tokens).toString(),
  };
}
