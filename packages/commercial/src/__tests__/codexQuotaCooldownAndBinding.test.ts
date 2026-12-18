/**
 * OCV5-1371 — Codex 满额回写触发冷却/换号 (outboundCodexBilling) 与
 * 配额感知容器绑定校验 (chatBridgeBootstrap.createCodexBindingHandle) 单元测试。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { encrypt } from "../crypto/aead.js";
import { KMS_KEY_BYTES } from "../crypto/keys.js";
import { _resetQuotaState } from "../account-pool/quota.js";
import type { PoolOutcome } from "../account-pool/policy/outcome.js";
import type { AccountScheduler } from "../account-pool/scheduler.js";
import { createCodexBindingHandle } from "../bootstrap/chatBridgeBootstrap.js";
import { resetPool, setPoolOverride } from "../db/index.js";
import {
  detectCodexRateLimitExhaustion,
  handleCodexBillingFrame,
  parseCodexBillingFrame,
} from "../ws/bridge/outboundCodexBilling.js";
import type { BridgeConnectionCtx, CodexTurnSnapshot } from "../ws/bridge/types.js";
import { deriveEngineSessionId } from "../billing/codexFinalizer.js";
import { settleDurableCodexBilling } from "../billing/durableCodexBilling.js";
import { InMemoryPreCheckRedis } from "../billing/preCheck.js";
import type { PricingCache } from "../billing/pricing.js";
import type { DurableCodexBilling } from "@openclaude/protocol";

const TEST_KEY = Buffer.alloc(KMS_KEY_BYTES, 0x42);

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

describe("OCV5-1371 detectCodexRateLimitExhaustion", () => {
  const NOW = Date.parse("2026-12-18T10:00:00.000Z");
  const FUTURE_5H = new Date(NOW + 2 * 3600 * 1000).toISOString();
  const FUTURE_7D = new Date(NOW + 4 * 86_400 * 1000).toISOString();
  const PAST = new Date(NOW - 60_000).toISOString();

  test("returns null when under 100% or non-object", () => {
    assert.equal(detectCodexRateLimitExhaustion(null, NOW), null);
    assert.equal(detectCodexRateLimitExhaustion({}, NOW), null);
    assert.equal(detectCodexRateLimitExhaustion({ util5h: 99, reset5h: FUTURE_5H }, NOW), null);
    assert.equal(detectCodexRateLimitExhaustion({ util7d: 95, reset7d: FUTURE_7D }, NOW), null);
  });

  test("detects 5h or 7d 100% with future or missing reset; ignores past reset", () => {
    const r5 = detectCodexRateLimitExhaustion({ util5h: 100, reset5h: FUTURE_5H }, NOW);
    assert.equal(r5?.resetAt?.toISOString(), FUTURE_5H);

    const r7 = detectCodexRateLimitExhaustion({ util7d: 100, reset7d: FUTURE_7D }, NOW);
    assert.equal(r7?.resetAt?.toISOString(), FUTURE_7D);

    const rNull = detectCodexRateLimitExhaustion({ util5h: 100 }, NOW);
    assert.deepEqual(rNull, { resetAt: null });

    assert.equal(detectCodexRateLimitExhaustion({ util5h: 100, reset5h: PAST }, NOW), null);
  });

  test("when both 5h and 7d are 100%, selects the later resetAt", () => {
    const both = detectCodexRateLimitExhaustion(
      { util5h: 100, reset5h: FUTURE_5H, util7d: 100, reset7d: FUTURE_7D },
      NOW,
    );
    assert.equal(both?.resetAt?.toISOString(), FUTURE_7D);
  });
});

describe("OCV5-1371 outboundCodexBilling 100% quota cooldown + fanout", () => {
  beforeEach(() => {
    _resetQuotaState();
  });

  function makeBillingCtx(opts: {
    accountId: bigint;
    containerId?: number;
    currentContainerAccountId?: string | null;
    pgQueries: Array<{ sql: string; params: unknown[] }>;
    applied: Array<{ id: bigint; outcome: PoolOutcome; errorMsg?: string | null }>;
    fanouts: bigint[];
    cooldownStatus?: "active" | "cooldown";
  }): { ctx: BridgeConnectionCtx; requestId: string } {
    const requestId = "a".repeat(32);
    const snap: CodexTurnSnapshot = {
      requestId,
      model: "gpt-5.6-sol",
      accountId: opts.accountId,
      traceId: "trace-1",
      codexRouteToken: null,
      dispatchId: null,
      attemptNo: null,
      reservation: { userId: "42", requestId },
      authority: null,
      authorityTurnId: null,
      getFinalizer: () => ({
        commit: async () => ({
          debitedCredits: 10n,
          costCredits: 10n,
          balanceAfter: 990n,
          clamped: false,
        }),
      }) as never,
      abandon: async () => {},
    };

    const fakePool = {
      query: async (sql: string, params: unknown[] = []) => {
        opts.pgQueries.push({ sql, params });
        if (sql.includes("FROM agent_containers")) {
          if (opts.currentContainerAccountId === undefined) {
            return { rowCount: 0, rows: [] };
          }
          return { rowCount: 1, rows: [{ codex_account_id: opts.currentContainerAccountId }] };
        }
        return { rowCount: 1, rows: [] };
      },
    } as unknown as Pool;

    const ctx = {
      uid: 42n,
      containerId: opts.containerId,
      bridgeLog: null,
      drainCause: null,
      inflightCodexTurns: new Map([[requestId, snap]]),
      locallySettledCodexTurns: new Set<string>(),
      pendingGrokLeaseReleases: new Map(),
      pendingJournalSettles: new Set<string>(),
      checkDrainComplete: () => {},
      shared: {
        codexBillingEnabled: true,
        deps: {
          pgPool: fakePool,
          healthTracker: {
            applyOutcome: async (id: bigint | string, outcome: PoolOutcome, o?: { errorMsg?: string | null }) => {
              opts.applied.push({ id: BigInt(id), outcome, errorMsg: o?.errorMsg });
              return {
                id: BigInt(id),
                status: opts.cooldownStatus ?? "cooldown",
                health_score: 100,
                cooldown_until: new Date(Date.now() + 3600_000),
              };
            },
          },
          triggerCodexDisableFanout: (id: bigint) => {
            opts.fanouts.push(id);
          },
        },
        broadcastToUser: () => 0,
      },
    } as unknown as BridgeConnectionCtx;

    return { ctx, requestId };
  }

  test("local settle with util5h=100 writes quota (bypassing 30s throttle), cools down account, and triggers fanout", async () => {
    const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
    const applied: Array<{ id: bigint; outcome: PoolOutcome; errorMsg?: string | null }> = [];
    const fanouts: bigint[] = [];
    const futureReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString();

    const { ctx, requestId } = makeBillingCtx({
      accountId: 77n,
      pgQueries,
      applied,
      fanouts,
      cooldownStatus: "cooldown",
    });

    handleCodexBillingFrame(ctx, {
      requestId,
      engineSessionId: deriveEngineSessionId("agent:codex:webchat:dm:p1"),
      status: "success",
      usage: { input_tokens: 10, output_tokens: 5 },
      rateLimits: { util5h: 100, reset5h: futureReset, util7d: 25 },
    });
    await flushTicks();

    assert.equal(pgQueries.length, 1);
    assert.match(pgQueries[0].sql, /UPDATE claude_accounts/);
    assert.doesNotMatch(pgQueries[0].sql, /INTERVAL '30 seconds'/);
    assert.equal(pgQueries[0].params[0], "77");
    assert.equal(pgQueries[0].params[1], 100);

    assert.equal(applied.length, 1);
    assert.equal(applied[0].id, 77n);
    assert.equal(applied[0].outcome.kind, "quota_exhausted");
    if (applied[0].outcome.kind === "quota_exhausted") {
      assert.equal(applied[0].outcome.resetAt?.toISOString(), futureReset);
    }
    assert.equal(applied[0].errorMsg, "codex_quota_100pct");
    assert.deepEqual(fanouts, [77n]);
  });

  test("local settle with util5h=95 or accountId=0n does NOT trigger cooldown or fanout", async () => {
    const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
    const applied: Array<{ id: bigint; outcome: PoolOutcome; errorMsg?: string | null }> = [];
    const fanouts: bigint[] = [];
    const futureReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString();

    const c95 = makeBillingCtx({ accountId: 78n, pgQueries, applied, fanouts });
    handleCodexBillingFrame(c95.ctx, {
      requestId: c95.requestId,
      engineSessionId: deriveEngineSessionId("agent:codex:webchat:dm:p2"),
      status: "success",
      usage: { input_tokens: 10, output_tokens: 5 },
      rateLimits: { util5h: 95, reset5h: futureReset },
    });
    await flushTicks();
    assert.equal(pgQueries.length, 1);
    assert.equal(applied.length, 0);
    assert.equal(fanouts.length, 0);

    const cZero = makeBillingCtx({ accountId: 0n, pgQueries, applied, fanouts });
    handleCodexBillingFrame(cZero.ctx, {
      requestId: cZero.requestId,
      engineSessionId: deriveEngineSessionId("agent:codex:webchat:dm:p3"),
      status: "success",
      usage: { input_tokens: 10, output_tokens: 5 },
      rateLimits: { util5h: 100, reset5h: futureReset },
    });
    await flushTicks();
    assert.equal(applied.length, 0);
    assert.equal(fanouts.length, 0);
  });

  test("cross-bridge settle with journalCtx.codexAccountId and util7d=100 cools down account and triggers fanout", async () => {
    const requestId = "b".repeat(32);
    const future7d = new Date(Date.now() + 3 * 86_400 * 1000).toISOString();
    const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
    const applied: Array<{ id: bigint; outcome: PoolOutcome; errorMsg?: string | null }> = [];
    const fanouts: bigint[] = [];

    const pricing = {
      get: () => ({
        model_id: "gpt-5.6-sol",
        display_name: "GPT",
        input_per_mtok: 1000n,
        output_per_mtok: 5000n,
        cache_read_per_mtok: 100n,
        cache_write_per_mtok: 500n,
        multiplier: "1.000",
        enabled: true,
        sort_order: 0,
        visibility: "public" as const,
        extra_system_prompt: null,
        default_effort: null,
        updated_at: new Date(0),
      }),
    } as unknown as PricingCache;

    const fakeClient = {
      query: async (sql: string, params: unknown[] = []) => {
        pgQueries.push({ sql, params });
        const s = sql.trim();
        if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (s.includes("FROM request_finalize_journal")) {
          return {
            rows: [
              {
                state: "inflight",
                user_id: "42",
                ctx: { model: "gpt-5.6-sol", codexAccountId: "91" },
                error_msg: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (s.includes("FROM agent_cost_overrides")) return { rows: [], rowCount: 0 };
        if (s.includes("UPDATE request_finalize_journal")) return { rows: [{ request_id: requestId }], rowCount: 1 };
        if (s.includes("INSERT INTO usage_records")) return { rows: [{ id: "1" }], rowCount: 1 };
        if (s.includes("SELECT credits FROM users")) return { rows: [{ credits: "100000" }], rowCount: 1 };
        if (s.includes("FROM user_subscriptions")) return { rows: [], rowCount: 0 };
        if (s.includes("INSERT INTO credit_ledger")) return { rows: [{ id: "10" }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
      release: () => {},
    };
    const fakePool = {
      query: fakeClient.query,
      connect: async () => fakeClient,
    } as unknown as Pool;

    const ctx = {
      uid: 42n,
      bridgeLog: null,
      drainCause: null,
      inflightCodexTurns: new Map(),
      locallySettledCodexTurns: new Set<string>(),
      pendingGrokLeaseReleases: new Map(),
      pendingJournalSettles: new Set<string>(),
      checkDrainComplete: () => {},
      shared: {
        codexBillingEnabled: true,
        deps: {
          pgPool: fakePool,
          preCheckRedis: new InMemoryPreCheckRedis(),
          pricing,
          healthTracker: {
            applyOutcome: async (id: bigint | string, outcome: PoolOutcome, o?: { errorMsg?: string | null }) => {
              applied.push({ id: BigInt(id), outcome, errorMsg: o?.errorMsg });
              return {
                id: BigInt(id),
                status: "cooldown" as const,
                health_score: 100,
                cooldown_until: new Date(future7d),
              };
            },
          },
          triggerCodexDisableFanout: (id: bigint) => {
            fanouts.push(id);
          },
        },
        broadcastToUser: () => 0,
      },
    } as unknown as BridgeConnectionCtx;

    handleCodexBillingFrame(ctx, {
      requestId,
      engineSessionId: deriveEngineSessionId("agent:codex:webchat:dm:p4"),
      status: "success",
      usage: { input_tokens: 10, output_tokens: 5 },
      rateLimits: { util7d: 100, reset7d: future7d },
    });
    await flushTicks();

    const quotaUpdate = pgQueries.find((q) => q.sql.includes("UPDATE claude_accounts"));
    assert.ok(quotaUpdate, "cross-bridge settle should write quota to claude_accounts");
    assert.equal(quotaUpdate!.params[0], "91");
    assert.equal(quotaUpdate!.params[3], 100);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].id, 91n);
    assert.equal(applied[0].outcome.kind, "quota_exhausted");
    assert.deepEqual(fanouts, [91n]);
  });

  test("parseCodexBillingFrame parses authRotatedInTurn strictly as boolean true", () => {
    const fTrue = parseCodexBillingFrame({ requestId: "c".repeat(32), authRotatedInTurn: true });
    assert.equal(fTrue?.authRotatedInTurn, true);
    const fMissing = parseCodexBillingFrame({ requestId: "c".repeat(32) });
    assert.equal(fMissing?.authRotatedInTurn, false);
    const fTruthy = parseCodexBillingFrame({ requestId: "c".repeat(32), authRotatedInTurn: "true" });
    assert.equal(fTruthy?.authRotatedInTurn, false);
  });

  test("local settle with authRotatedInTurn=true re-reads agent_containers and attributes rateLimits (and 100% cooldown/fanout) to NEW account only", async () => {
    const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
    const applied: Array<{ id: bigint; outcome: PoolOutcome; errorMsg?: string | null }> = [];
    const fanouts: bigint[] = [];
    const futureReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString();

    const { ctx, requestId } = makeBillingCtx({
      accountId: 77n,
      containerId: 19,
      currentContainerAccountId: "88",
      pgQueries,
      applied,
      fanouts,
      cooldownStatus: "cooldown",
    });

    handleCodexBillingFrame(ctx, {
      requestId,
      engineSessionId: deriveEngineSessionId("agent:codex:webchat:dm:rot1"),
      status: "success",
      usage: { input_tokens: 10, output_tokens: 5 },
      rateLimits: { util5h: 100, reset5h: futureReset },
      authRotatedInTurn: true,
    });
    await flushTicks();

    const lookupQuery = pgQueries.find((q) => q.sql.includes("FROM agent_containers"));
    assert.ok(lookupQuery, "must query agent_containers for current bound codex_account_id");
    assert.equal(lookupQuery!.params[0], 19);
    assert.match(lookupQuery!.sql, /state = 'active'/);
    assert.match(lookupQuery!.sql, /runtime_kind = 'docker'/);

    const quotaUpdates = pgQueries.filter((q) => q.sql.includes("UPDATE claude_accounts"));
    assert.equal(quotaUpdates.length, 1);
    assert.equal(quotaUpdates[0].params[0], "88", "quota must be written to new account 88, NOT old 77");
    assert.equal(quotaUpdates[0].params[1], 100);

    assert.equal(applied.length, 1);
    assert.equal(applied[0].id, 88n);
    assert.equal(applied[0].outcome.kind, "quota_exhausted");
    assert.deepEqual(fanouts, [88n]);
  });

  test("local settle with authRotatedInTurn=true skips rateLimits when container still points to old account or is missing", async () => {
    const futureReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString();

    // Case 1: DB still shows old accountId 77
    {
      const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
      const applied: Array<{ id: bigint; outcome: PoolOutcome; errorMsg?: string | null }> = [];
      const fanouts: bigint[] = [];
      const { ctx, requestId } = makeBillingCtx({
        accountId: 77n,
        containerId: 19,
        currentContainerAccountId: "77",
        pgQueries,
        applied,
        fanouts,
      });
      handleCodexBillingFrame(ctx, {
        requestId,
        engineSessionId: deriveEngineSessionId("agent:codex:webchat:dm:rot2"),
        status: "success",
        usage: { input_tokens: 10, output_tokens: 5 },
        rateLimits: { util5h: 100, reset5h: futureReset },
        authRotatedInTurn: true,
      });
      await flushTicks();
      assert.equal(pgQueries.filter((q) => q.sql.includes("UPDATE claude_accounts")).length, 0);
      assert.equal(applied.length, 0);
      assert.equal(fanouts.length, 0);
    }

    // Case 2: container row vanished / codex_account_id is null
    {
      const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
      const applied: Array<{ id: bigint; outcome: PoolOutcome; errorMsg?: string | null }> = [];
      const fanouts: bigint[] = [];
      const { ctx, requestId } = makeBillingCtx({
        accountId: 77n,
        containerId: 19,
        currentContainerAccountId: null,
        pgQueries,
        applied,
        fanouts,
      });
      handleCodexBillingFrame(ctx, {
        requestId,
        engineSessionId: deriveEngineSessionId("agent:codex:webchat:dm:rot3"),
        status: "success",
        usage: { input_tokens: 10, output_tokens: 5 },
        rateLimits: { util5h: 100, reset5h: futureReset },
        authRotatedInTurn: true,
      });
      await flushTicks();
      assert.equal(pgQueries.filter((q) => q.sql.includes("UPDATE claude_accounts")).length, 0);
      assert.equal(applied.length, 0);
      assert.equal(fanouts.length, 0);
    }
  });

  test("cross-bridge settle with authRotatedInTurn=true skips billingRl write, cooldown, and fanout", async () => {
    const requestId = "d".repeat(32);
    const future7d = new Date(Date.now() + 3 * 86_400 * 1000).toISOString();
    const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
    const applied: Array<{ id: bigint; outcome: PoolOutcome; errorMsg?: string | null }> = [];
    const fanouts: bigint[] = [];

    const pricing = {
      get: () => ({
        model_id: "gpt-5.6-sol",
        display_name: "GPT",
        input_per_mtok: 1000n,
        output_per_mtok: 5000n,
        cache_read_per_mtok: 100n,
        cache_write_per_mtok: 500n,
        multiplier: "1.000",
        enabled: true,
        sort_order: 0,
        visibility: "public" as const,
        extra_system_prompt: null,
        default_effort: null,
        updated_at: new Date(0),
      }),
    } as unknown as PricingCache;

    const fakeClient = {
      query: async (sql: string, params: unknown[] = []) => {
        pgQueries.push({ sql, params });
        const s = sql.trim();
        if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (s.includes("FROM request_finalize_journal")) {
          return {
            rows: [
              {
                state: "inflight",
                user_id: "42",
                ctx: { model: "gpt-5.6-sol", codexAccountId: "91" },
                error_msg: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (s.includes("FROM agent_cost_overrides")) return { rows: [], rowCount: 0 };
        if (s.includes("UPDATE request_finalize_journal")) return { rows: [{ request_id: requestId }], rowCount: 1 };
        if (s.includes("INSERT INTO usage_records")) return { rows: [{ id: "1" }], rowCount: 1 };
        if (s.includes("SELECT credits FROM users")) return { rows: [{ credits: "100000" }], rowCount: 1 };
        if (s.includes("FROM user_subscriptions")) return { rows: [], rowCount: 0 };
        if (s.includes("INSERT INTO credit_ledger")) return { rows: [{ id: "10" }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
      release: () => {},
    };
    const fakePool = {
      query: fakeClient.query,
      connect: async () => fakeClient,
    } as unknown as Pool;

    const ctx = {
      uid: 42n,
      containerId: 19,
      bridgeLog: null,
      drainCause: null,
      inflightCodexTurns: new Map(),
      locallySettledCodexTurns: new Set<string>(),
      pendingGrokLeaseReleases: new Map(),
      pendingJournalSettles: new Set<string>(),
      checkDrainComplete: () => {},
      shared: {
        codexBillingEnabled: true,
        deps: {
          pgPool: fakePool,
          preCheckRedis: new InMemoryPreCheckRedis(),
          pricing,
          healthTracker: {
            applyOutcome: async (id: bigint | string, outcome: PoolOutcome, o?: { errorMsg?: string | null }) => {
              applied.push({ id: BigInt(id), outcome, errorMsg: o?.errorMsg });
              return {
                id: BigInt(id),
                status: "cooldown" as const,
                health_score: 100,
                cooldown_until: new Date(future7d),
              };
            },
          },
          triggerCodexDisableFanout: (id: bigint) => {
            fanouts.push(id);
          },
        },
        broadcastToUser: () => 0,
      },
    } as unknown as BridgeConnectionCtx;

    handleCodexBillingFrame(ctx, {
      requestId,
      engineSessionId: deriveEngineSessionId("agent:codex:webchat:dm:rot4"),
      status: "success",
      usage: { input_tokens: 10, output_tokens: 5 },
      rateLimits: { util7d: 100, reset7d: future7d },
      authRotatedInTurn: true,
    });
    await flushTicks();

    assert.equal(pgQueries.filter((q) => q.sql.includes("UPDATE claude_accounts")).length, 0);
    assert.equal(applied.length, 0);
    assert.equal(fanouts.length, 0);
  });

  test("settleDurableCodexBilling skips quota write when authRotatedInTurn=true, writes when omitted", async () => {
    const pricing = {
      get: () => ({
        model_id: "gpt-5.6-sol",
        display_name: "GPT",
        input_per_mtok: 1000n,
        output_per_mtok: 5000n,
        cache_read_per_mtok: 100n,
        cache_write_per_mtok: 500n,
        multiplier: "1.000",
        enabled: true,
        sort_order: 0,
        visibility: "public" as const,
        extra_system_prompt: null,
        default_effort: null,
        updated_at: new Date(0),
      }),
    } as unknown as PricingCache;

    const runCase = async (requestId: string, rotated: boolean) => {
      _resetQuotaState();
      const pgQueries: Array<{ sql: string; params: unknown[] }> = [];
      const fakeClient = {
        query: async (sql: string, params: unknown[] = []) => {
          pgQueries.push({ sql, params });
          const s = sql.trim();
          if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [], rowCount: 0 };
          if (s.includes("FROM request_finalize_journal")) {
            return {
              rows: [
                {
                  state: "inflight",
                  user_id: "42",
                  ctx: { model: "gpt-5.6-sol", codexAccountId: "77" },
                  error_msg: null,
                },
              ],
              rowCount: 1,
            };
          }
          if (s.includes("FROM agent_cost_overrides")) return { rows: [], rowCount: 0 };
          if (s.includes("SET state='committed'") && s.includes("FROM usage_records ur")) {
            return { rows: [], rowCount: 0 };
          }
          if (s.startsWith("SELECT") && (s.includes("FROM usage_records") || s.includes("FROM turn_waivers"))) {
            return { rows: [], rowCount: 0 };
          }
          if (s.includes("UPDATE request_finalize_journal")) return { rows: [{ request_id: requestId }], rowCount: 1 };
          if (s.includes("INSERT INTO usage_records")) return { rows: [{ id: "1" }], rowCount: 1 };
          if (s.includes("FROM users")) return { rows: [{ credits: "100000" }], rowCount: 1 };
          if (s.includes("FROM user_subscriptions")) return { rows: [], rowCount: 0 };
          if (s.includes("INSERT INTO credit_ledger")) return { rows: [{ id: "10" }], rowCount: 1 };
          return { rows: [], rowCount: 1 };
        },
        release: () => {},
      };
      const fakePool = {
        query: fakeClient.query,
        connect: async () => fakeClient,
      } as unknown as Pool;

      const frame = {
        requestId,
        engineSessionId: deriveEngineSessionId(`agent:codex:webchat:dm:${requestId}`),
        status: "success" as const,
        durationMs: 120,
        usage: { input_tokens: 10, output_tokens: 5 },
        rateLimits: { util5h: 15, util7d: 8 },
        ...(rotated ? { authRotatedInTurn: true } : {}),
      } as DurableCodexBilling;

      const res = await settleDurableCodexBilling(
        {
          pgPool: fakePool,
          preCheckRedis: new InMemoryPreCheckRedis(),
          pricing,
        },
        42n,
        frame,
      );
      await flushTicks();
      return { res, quotaUpdates: pgQueries.filter((q) => q.sql.includes("UPDATE claude_accounts")) };
    };

    const rotatedRes = await runCase("e".repeat(32), true);
    assert.equal(rotatedRes.res, "committed");
    assert.equal(rotatedRes.quotaUpdates.length, 0, "durable settle with authRotatedInTurn=true must NOT overwrite old account quota");

    const normalRes = await runCase("f".repeat(32), false);
    assert.equal(normalRes.res, "committed");
    assert.equal(normalRes.quotaUpdates.length, 1, "durable settle without authRotatedInTurn writes quota normally");
    assert.equal(normalRes.quotaUpdates[0].params[0], "77");
    assert.equal(normalRes.quotaUpdates[0].params[1], 15);
  });
});

describe("OCV5-1371 createCodexBindingHandle quota-aware acquire", () => {
  let tmpDir: string;
  let savedKmsKey: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "oc-codex-binding-test-"));
    savedKmsKey = process.env.OPENCLAUDE_KMS_KEY;
    process.env.OPENCLAUDE_KMS_KEY = TEST_KEY.toString("base64");
  });

  afterEach(async () => {
    if (savedKmsKey === undefined) delete process.env.OPENCLAUDE_KMS_KEY;
    else process.env.OPENCLAUDE_KMS_KEY = savedKmsKey;
    await resetPool();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeFakeScheduler(): AccountScheduler {
    return {
      acquireCodexSlot: (accountId: bigint) => `slot-${accountId.toString()}`,
      releaseCodexSlot: () => {},
      renewCodexSlot: () => true,
    } as unknown as AccountScheduler;
  }

  function makeEncryptedTokenRow(id: string, accessToken: string) {
    const enc = encrypt(Buffer.from(accessToken, "utf8"), TEST_KEY);
    return {
      id,
      provider: "codex",
      oauth_token_enc: enc.ciphertext,
      oauth_nonce: enc.nonce,
      refresh_token_enc: null,
      refresh_nonce: null,
      token_expires_at: new Date(Date.now() + 3600_000),
    };
  }

  function setupMockPool(args: {
    containerRow: Record<string, unknown>;
    candidateRows: Array<Record<string, unknown>>;
    tokenById?: Record<string, string>;
    updatedAccountIds: string[];
  }): void {
    const fakeClient = {
      query: async (sql: string, params: unknown[] = []) => {
        const s = sql.trim();
        if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") {
          return { rows: [], rowCount: 0 };
        }
        if (s.includes("FROM agent_containers ac")) {
          return { rows: [args.containerRow], rowCount: 1 };
        }
        if (s.includes("oauth_token_enc")) {
          const id = String(params[0]);
          const tok = args.tokenById?.[id] ?? `tok-${id}`;
          return { rows: [makeEncryptedTokenRow(id, tok)], rowCount: 1 };
        }
        if (s.includes("FROM claude_accounts WHERE status = 'active'")) {
          return { rows: args.candidateRows, rowCount: args.candidateRows.length };
        }
        if (s.startsWith("UPDATE agent_containers")) {
          args.updatedAccountIds.push(String(params[0]));
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL in mock pool: ${s}`);
      },
      release: () => {},
    } as unknown as PoolClient;

    setPoolOverride({
      connect: async () => fakeClient,
      query: fakeClient.query,
      end: async () => {},
    } as unknown as Pool);
  }

  test("active hard-exhausted (100% future reset) rebinds to healthy account and writes auth.json", async () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000);
    const updatedAccountIds: string[] = [];
    setupMockPool({
      containerRow: {
        account_id: "100",
        account_status: "active",
        account_group_id: "5",
        quota_5h_pct: "100.00",
        quota_5h_resets_at: future,
        quota_7d_pct: "20.00",
        quota_7d_resets_at: future,
        quota_updated_at: new Date(),
        state: "active",
        container_internal_id: "cid-1",
        host_uuid: null,
        age_seconds: "300",
      },
      candidateRows: [
        { id: "200", plan: "pro", health_score: 100, quota_5h_pct: "15.00", quota_5h_resets_at: future },
      ],
      tokenById: { "200": "fresh-access-token-200" },
      updatedAccountIds,
    });

    const handle = createCodexBindingHandle({
      env: { OC_V3_CODEX_CONTAINER_DIR: tmpDir },
      v3Deps: { selfHostId: null } as never,
      scheduler: makeFakeScheduler(),
    })!;
    const acq = await handle.acquire(11, "5");
    assert.equal(acq?.account_id, 200n);
    assert.deepEqual(updatedAccountIds, ["200"]);
    const written = readFileSync(join(tmpDir, "11", "auth.json"), "utf8");
    assert.match(written, /fresh-access-token-200/);
  });

  test("active soft-backed-off (96%) rebinds when <95% peer exists in same group", async () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000);
    const updatedAccountIds: string[] = [];
    setupMockPool({
      containerRow: {
        account_id: "100",
        account_status: "active",
        account_group_id: "5",
        quota_5h_pct: "96.00",
        quota_5h_resets_at: future,
        state: "active",
        container_internal_id: "cid-1",
        host_uuid: null,
        age_seconds: "300",
      },
      candidateRows: [
        { id: "100", plan: "pro", health_score: 100, quota_5h_pct: "96.00", quota_5h_resets_at: future },
        { id: "201", plan: "pro", health_score: 100, quota_5h_pct: "10.00", quota_5h_resets_at: future },
      ],
      updatedAccountIds,
    });

    const handle = createCodexBindingHandle({
      env: { OC_V3_CODEX_CONTAINER_DIR: tmpDir },
      v3Deps: { selfHostId: null } as never,
      scheduler: makeFakeScheduler(),
    })!;
    const acq = await handle.acquire(11, "5");
    assert.equal(acq?.account_id, 201n);
    assert.deepEqual(updatedAccountIds, ["201"]);
  });

  test("active soft-backed-off (96%) keeps binding when NO <95% peer exists (avoids single-account 96% error)", async () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000);
    const updatedAccountIds: string[] = [];
    setupMockPool({
      containerRow: {
        account_id: "100",
        account_status: "active",
        account_group_id: "5",
        quota_5h_pct: "96.00",
        quota_5h_resets_at: future,
        state: "active",
        container_internal_id: "cid-1",
        host_uuid: null,
        age_seconds: "300",
      },
      candidateRows: [
        { id: "100", plan: "pro", health_score: 100, quota_5h_pct: "96.00", quota_5h_resets_at: future },
      ],
      updatedAccountIds,
    });

    const handle = createCodexBindingHandle({
      env: { OC_V3_CODEX_CONTAINER_DIR: tmpDir },
      v3Deps: { selfHostId: null } as never,
      scheduler: makeFakeScheduler(),
    })!;
    const acq = await handle.acquire(11, "5");
    assert.equal(acq?.account_id, 100n);
    assert.deepEqual(updatedAccountIds, []);
  });

  test("active hard-exhausted (100%) with empty pool throws pool empty error", async () => {
    const future = new Date(Date.now() + 2 * 3600 * 1000);
    setupMockPool({
      containerRow: {
        account_id: "100",
        account_status: "active",
        account_group_id: "5",
        quota_5h_pct: "100.00",
        quota_5h_resets_at: future,
        state: "active",
        container_internal_id: "cid-1",
        host_uuid: null,
        age_seconds: "300",
      },
      candidateRows: [],
      updatedAccountIds: [],
    });

    const handle = createCodexBindingHandle({
      env: { OC_V3_CODEX_CONTAINER_DIR: tmpDir },
      v3Deps: { selfHostId: null } as never,
      scheduler: makeFakeScheduler(),
    })!;
    await assert.rejects(() => handle.acquire(11, "5"), /codex pool empty/);
  });
});
