/**
 * V3 anthropicProxy — Phase 0 BASELINE integration tests (BLOCKING for refactor).
 *
 * 目的:在 anthropicProxy.ts 拆分(identity / billing / proxy core)动手之前,
 * 用 spy/counter 把 5 条容易被搬运改坏的行为不变量锁死。任何 phase 完成都必
 * 须把这套 baseline 全部跑过 — 任何一条 fail 即"行为偏移",必须停下定位。
 *
 * 见 docs/V3_ANTHROPIC_PROXY_SPLIT_PLAN_2026-05-18.md §3.2 五条铁律 + Phase 0。
 *
 * 不变量清单:
 *   (1) Release ownership 4 阶段铁律
 *       - (a) pick 失败:仅 releasePreCheck,不 scheduler.release
 *       - (b) refresh 失败:scheduler.release({failure|transient_network}) + releasePreCheck
 *       - (c) startInflightJournal 失败:scheduler.release({failure}) + releasePreCheck
 *       - (d) finalizer 创建后:release 全部由 finalize.{commit,fail,failClient} 一次性接管
 *   (2) Abort 分类只看 isClientAbort(err),不看 ac.signal.aborted
 *       - 正常 commit:不走 client_error 路径
 *       - upstream 4xx/5xx (非 invalid_request_error):failure
 *       - upstream 400 invalid_request_error:client_error
 *       - 客户端 abort (AbortError / ABORT_ERR):client_error
 *   (3) Post-commit 顺序:committed && debitedCredits > 0 → appendCostCredits 先,
 *       broadcastToUser 后(串行)。debitedCredits=null|0n / aborted → 两者皆不调。
 *       appendCostCredits 抛错被 swallow,broadcast 仍照常发(fail-soft 持久化)。
 *   (4) DeepSeek (pick=null) full noop set:
 *       - scheduler.pick / scheduler.release / refresh / quota / dispatcher 全部跳过
 *       - strip 客户端传入的 anthropic-beta(不仅是"不注入"),也不重写 metadata.user_id
 *         claude 路径反过来:必须 merge oauth-2025-04-20 + 重写 metadata.user_id.device_id
 *   (5) 模型门关:pricing.get 返 null OR pricing.enabled=false → 400 UNKNOWN_MODEL,
 *       且发生在 loadUserModelAuthz / preCheck.atomicReserve / scheduler.pick 之前
 *
 * 实现策略:
 *   - **不依赖真实 PG / Redis** — Phase 0 锁的是 handler boundary behavior,
 *     深入 SQL 不属于本套用例范围(那是 settleUsageAndLedger 自己的 ledger
 *     integ test 该锁的)。用 fakePool / fakeRedis / fakeScheduler 注入。
 *   - **stub 真实 dep 注入点**(identityRepo / scheduler / preCheckRedis / pricing),
 *     不 stub 已封装的内部函数(verifyContainerIdentity / preCheckWithCost)。
 *   - 用 spy 数组 + 顺序断言验证调用栈,不只验返回值。
 *   - fakePool **explicit allowlist** — 未知 SQL prefix 直接抛(避免"未来代码加了
 *     新 query,沉默走 happy 默认值"的伪通过)。
 */

import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash, createCipheriv, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import {
  makeAnthropicProxyHandler,
  type AnthropicProxyDeps,
  type AnthropicProxyIdentityCtx,
} from "../http/anthropicProxy.js";
import type { ContainerIdentityRepo } from "../auth/containerIdentity.js";
import { makeContainerIdentityStrategy } from "../auth/proxyIdentity.js";
import { resetClaudeIdentityGuardForTest, setClaudeIdentityGuardRuntimeForTest } from "../http/proxy/claudeIdentityGuard.js";
import type {
  AccountScheduler,
  PickResult,
  ReleaseInput,
} from "../account-pool/scheduler.js";
import { generatePersona } from "../account-pool/persona.js";
import type { PreCheckRedis } from "../billing/preCheck.js";
import type { RateLimitRedis } from "../middleware/rateLimit.js";
import { PricingCache, type ModelPricing } from "../billing/pricing.js";
import { ModelCatalogSnapshot, type ModelCatalogEntry,
  type ModelCatalogPricing } from "../billing/modelCatalog.js";
import { LOCAL_CATALOG_HEADER, encodeLocalCatalogToken } from "../http/proxy/modelAuthorityGate.js";
import { deriveBoxCallFingerprint, deriveBoxContextHash, hashBoxAssistantContent,
  hashBoxAssistantEchoContent, hashBoxAssistantNoCallerContent } from "../http/proxy/boxCallFingerprint.js";
import { BoxTextFetch, BoxTextFetchError } from "../http/proxy/boxTextFetch.js";
import { BoxInvocationRegistry, BoxInvocationConflict } from "../http/proxy/boxInvocationRegistry.js";
import { BoxDurableJournal, BoxDurableJournalError } from "../http/proxy/boxDurableJournal.js";
import { BoxToolFetch } from "../http/proxy/boxToolFetch.js";
import { findCompletedBoxReplay } from "../http/proxy/boxReplayCompleted.js";
import { recoverBoxBillingRequest, settleBoxReplayBeforeDelivery } from "../billing/boxBillingRecovery.js";
import { compileBoxToolCatalog } from "../http/proxy/boxToolCatalog.js";
import { hashBoxToolInput } from "../http/proxy/boxToolInputHash.js";
import { BoxContinuationDecisionError, prepareBoxContinuation } from "../http/proxy/boxPreparedContinuation.js";
import { BoxToolResultEcho } from "../http/proxy/boxToolResultEcho.js";
import { readBoxReplayMessage, writeBoxReplayMessage } from "../http/proxy/boxReplayMessageFile.js";
import { createLogger } from "../logging/logger.js";
import { setPoolOverride, resetPool } from "../db/index.js";
import {
  _resetGateForTest,
  getDegradedProviders,
} from "../admin/providerHealthGate.js";
import { Pool as PgPool, type Pool, type QueryResult } from "pg";
import { matchObservabilitySql } from "./helpers/fakePoolSql.js";

// ─── 通用构件 ─────────────────────────────────────────────────────────────

/** 64 个 hex 字符的 secret(随机)。 */
function makeSecretHex(): string {
  const buf = createHash("sha256")
    .update(randomUUID())
    .digest();
  return buf.toString("hex"); // 64 chars
}

/** 给 identityRepo 返回的 row.secret_hash:Buffer = SHA-256(raw 32 字节)。 */
function hashSecretBytes(secretHex: string): Buffer {
  return createHash("sha256").update(Buffer.from(secretHex, "hex")).digest();
}

// 固定 32 字节 KMS key,用于伪造 claude_accounts.oauth_token_enc / refresh 解密通过
const TEST_KMS_KEY = Buffer.alloc(32, 7);

/** AES-256-GCM encrypt to {ct: Buffer(ciphertext||tag), nonce: Buffer(12)} */
function aeadEncrypt(plaintext: string): { ct: Buffer; nonce: Buffer } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", TEST_KMS_KEY, nonce);
  const enc = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { ct: Buffer.concat([enc, tag]), nonce };
}

const FIXED_PRICING: ModelPricing = {
  model_id: "claude-sonnet-4-6",
  display_name: "Claude Sonnet 4.6",
  input_per_mtok: 300n,
  output_per_mtok: 1500n,
  cache_read_per_mtok: 30n,
  cache_write_per_mtok: 375n,
  multiplier: "2.000",
  enabled: true,
  sort_order: 100,
  visibility: "public",
  extra_system_prompt: null,
  default_effort: null,
  updated_at: new Date("2026-04-01T00:00:00Z"),
};

const DEEPSEEK_PRICING: ModelPricing = {
  ...FIXED_PRICING,
  model_id: "deepseek-v4-pro",
  display_name: "DeepSeek V4 Pro",
};

const GLM_PRICING: ModelPricing = {
  ...FIXED_PRICING,
  model_id: "glm-5.2",
  display_name: "GLM 5.2",
};

/** 一个完整 SSE 流: message_start 带 input usage + message_delta 带 stop_reason + final usage。 */
function makeFullSseChunks(opts: { inputTok?: number; outputTok?: number } = {}): string[] {
  const inputTok = opts.inputTok ?? 100;
  const outputTok = opts.outputTok ?? 50;
  return [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        usage: {
          input_tokens: inputTok,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      delta: { type: "text_delta", text: "hi" },
    })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: {
        input_tokens: inputTok,
        output_tokens: outputTok,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
}

function sseResponse(status: number, chunks: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl): void {
      const enc = new TextEncoder();
      for (const c of chunks) ctrl.enqueue(enc.encode(c));
      ctrl.close();
    },
  });
  return new Response(stream, { status, headers: { "content-type": "text/event-stream" } });
}

// ─── Mock pg Pool — explicit allowlist,unknown SQL 抛错 ─────────────────────
//
// 行为约定:
//   * INSERT INTO request_finalize_journal → { rows: [], rowCount: 1 }
//   * UPDATE request_finalize_journal      → { rows: [], rowCount: 1 }
//   * INSERT INTO usage_records            → { rows: [{id: '1'}], rowCount: 1 }
//   * SELECT credits FROM users            → { rows: [{credits: '<userCredits>'}], rowCount: 1 }
//   * UPDATE users SET credits             → { rows: [], rowCount: 1 }
//   * INSERT INTO credit_ledger            → { rows: [{id: '101'}], rowCount: 1 }
//   * UPDATE usage_records SET ledger_id   → { rows: [], rowCount: 1 }
//   * SELECT a.id ... FROM claude_accounts → 取决于 claudeAccount override
//   * BEGIN / COMMIT / ROLLBACK            → { rows: [], rowCount: 0 }
//
// 任何 query 都记录在 pool.queries 数组,便于断言 SQL 序列。
// **未识别的 SQL prefix 抛 Error("unknown SQL in fakePool")** —— 让未来的源码改
// 动若沉默引入新 query 立即在测试里炸开,而不是走入"默认 happy fallthrough"
// 隐藏行为偏移。

interface FakePoolOverride {
  /** 让 startInflightJournal 抛错(invariant 1c)。 */
  failJournalInsert?: Error;
  /** 让 settleUsageAndLedger 的 BEGIN 抛错。 */
  failSettleBegin?: Error;
  /** 跨请求共享的 journal request_id → owner uid；用于模拟真实 UNIQUE 冲突。 */
  journalOwners?: Map<string, string>;
  /** 用户余额(分,默认 99_999_999 = 充足)。 */
  userCredits?: bigint;
  /** 注入 claude_accounts row;不注入则 SELECT a.id ... 返空(refreshAccountToken → account_not_found)。 */
  claudeAccount?: {
    id: string;
    plan: string;
    token: string;
    refresh: string | null;
    expiresAt: Date | null;
  };
}

function buildFakePool(override: FakePoolOverride = {}) {
  const queries: { sql: string; params: unknown[] }[] = [];

  const handle = (sql: string, params: unknown[]) => {
    queries.push({ sql, params });
    const trimmed = sql.trim();
    const head = trimmed.slice(0, 64).toUpperCase();

    // BEGIN / COMMIT / ROLLBACK (transaction control)
    if (head === "BEGIN" || head === "COMMIT" || head === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }
    // SET LOCAL ... (statement_timeout 等 — 不实际生效,允许通过)
    if (head.startsWith("SET LOCAL")) return { rows: [], rowCount: 0 };
    // Box 的真实 turn key 让结算锁同 turn 并检查免单栅栏；测试默认无 waiver。
    if (head.startsWith("SELECT PG_ADVISORY_XACT_LOCK(")) return { rows: [], rowCount: 1 };
    if (head.startsWith("SELECT 1 FROM TURN_WAIVERS")) return { rows: [], rowCount: 0 };
    // This fake's failed-response path has no durable paid launch. The real
    // retention query must answer explicitly; an unknown SQL error correctly
    // makes production retain the reservation rather than release it.
    if (head.startsWith("SELECT (RFJ.STATE IN")) {
      return { rows: [{ retained: false }], rowCount: 1 };
    }

    if (head.startsWith("INSERT INTO REQUEST_FINALIZE_JOURNAL")) {
      if (override.failJournalInsert) throw override.failJournalInsert;
      if (override.journalOwners) {
        const requestId = String(params[0]);
        const userId = String(params[1]);
        if (override.journalOwners.has(requestId)) {
          return { rows: [], rowCount: 0 };
        }
        override.journalOwners.set(requestId, userId);
      }
      return { rows: [], rowCount: 1 };
    }
    if (head.startsWith("UPDATE REQUEST_FINALIZE_JOURNAL")) {
      return { rows: [], rowCount: 1 };
    }
    if (head.startsWith("INSERT INTO USAGE_RECORDS")) {
      return { rows: [{ id: "1" }], rowCount: 1 };
    }
    // preCheckWithCost → 个人钱包 + 当期套餐桶。
    if (head.startsWith("SELECT U.CREDITS::TEXT AS WALLET")) {
      const c = override.userCredits ?? 99_999_999n;
      return { rows: [{ wallet: c.toString(), period: "0" }], rowCount: 1 };
    }
    // preCheckWithCost → 企业钱包；本基线默认用户不属于企业。
    if (head.startsWith("SELECT (O.CREDITS + COALESCE(OS.PERIOD_CREDITS")) {
      return { rows: [], rowCount: 0 };
    }
    // settleUsageAndLedger → 解析企业归属；本基线默认无企业 membership。
    if (head.startsWith("SELECT M.ORG_ID::TEXT AS ORG_ID")) {
      return { rows: [], rowCount: 0 };
    }
    // spendTwoBucket → 个人期内桶；本基线默认无 active subscription。
    if (head.startsWith("SELECT ID::TEXT AS ID, PERIOD_CREDITS::TEXT AS PERIOD_CREDITS")) {
      return { rows: [], rowCount: 0 };
    }
    // 兼容 getBalance 与 settleUsageAndLedger 的 select(SELECT credits::text AS credits)
    if (head.startsWith("SELECT CREDITS")) {
      const c = override.userCredits ?? 99_999_999n;
      return { rows: [{ credits: c.toString() }], rowCount: 1 };
    }
    if (head.startsWith("UPDATE USERS SET CREDITS")) {
      return { rows: [], rowCount: 1 };
    }
    if (head.startsWith("INSERT INTO CREDIT_LEDGER")) {
      return { rows: [{ id: "101" }], rowCount: 1 };
    }
    if (head.startsWith("UPDATE USAGE_RECORDS SET LEDGER_ID")) {
      return { rows: [], rowCount: 1 };
    }
    // maybeUpdateAccountQuota → UPDATE claude_accounts SET quota_5h_pct = ...
    // 故意 allowlist 但**不在 deepseek 用例中应被触发** —— deepseek 路径 pick=null,
    // 结构上跳过此 SQL;若 future bug 在 deepseek 路径误调,会被
    // `pool.queries.filter(/UPDATE CLAUDE_ACCOUNTS/i)` 直接捕获(见 invariant 4)。
    if (head.startsWith("UPDATE CLAUDE_ACCOUNTS SET")) {
      return { rows: [], rowCount: 1 };
    }
    // refreshAccountToken → getTokenForUse 查 claude_accounts
    // store.ts L523-548 query: SELECT a.id::text AS id, a.plan, a.oauth_token_enc, ...
    if (head.startsWith("SELECT A.ID::TEXT AS ID, A.PLAN")) {
      if (!override.claudeAccount) {
        return { rows: [], rowCount: 0 };
      }
      const acc = override.claudeAccount;
      const tokenEnc = aeadEncrypt(acc.token);
      const refreshEnc = acc.refresh !== null ? aeadEncrypt(acc.refresh) : null;
      return {
        rows: [{
          id: acc.id,
          plan: acc.plan,
          oauth_token_enc: tokenEnc.ct,
          oauth_nonce: tokenEnc.nonce,
          oauth_refresh_enc: refreshEnc ? refreshEnc.ct : null,
          oauth_refresh_nonce: refreshEnc ? refreshEnc.nonce : null,
          oauth_expires_at: acc.expiresAt,
          egress_proxy: null,
          egress_proxy_id: null,
          egress_host_uuid: null,
          egress_host_id: null,
          egress_host: null,
          egress_host_fp: null,
          egress_host_psk_nonce: null,
          egress_host_psk_ct: null,
          pool_url_enc: null,
          pool_url_nonce: null,
        }],
        rowCount: 1,
      };
    }

    const _obs = matchObservabilitySql(trimmed);
    if (_obs) return _obs;
    throw new Error(`unknown SQL in fakePool: ${trimmed.slice(0, 120)}`);
  };

  const fakeClient = {
    async query(sql: string, params: unknown[] = []) {
      if (sql === "BEGIN" && override.failSettleBegin) throw override.failSettleBegin;
      return handle(sql, params);
    },
    release: () => {},
  };

  const pool = {
    queries,
    async query(sql: string, params: unknown[] = []) {
      return handle(sql, params);
    },
    async connect() {
      return fakeClient;
    },
    // db/index closePool() 在 resetPool 中要求,fake 提供 noop
    async end() { /* noop */ },
  };
  return pool;
}

// ─── Mock 其它 deps ─────────────────────────────────────────────────────────

function buildFakeIdentityRepo(opts: {
  containerId: number;
  userId: number;
  secretHex: string;
  hostUuid: string;
  boundIp: string;
}): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(hostUuid, boundIp) {
      if (hostUuid !== opts.hostUuid || boundIp !== opts.boundIp) return null;
      return {
        id: opts.containerId,
        user_id: opts.userId,
        bound_ip: opts.boundIp,
        host_uuid: opts.hostUuid,
        secret_hash: hashSecretBytes(opts.secretHex),
      };
    },
  };
}

interface PreCheckSpy {
  redis: PreCheckRedis;
  reserveCalls: Array<{ userId: string; requestId: string;
    maxCost: string; ttlSeconds: number }>;
  releaseCalls: Array<{ userId: string; requestId: string }>;
}

function buildFakePreCheckRedis(releaseOrder?: string[]): PreCheckSpy {
  const reserveCalls: PreCheckSpy["reserveCalls"] = [];
  const releaseCalls: PreCheckSpy["releaseCalls"] = [];
  const redis: PreCheckRedis = {
    async atomicReserve(input) {
      reserveCalls.push({
        userId: String(input.userId),
        requestId: input.requestId,
        maxCost: input.maxCost.toString(),
        ttlSeconds: input.ttlSeconds,
      });
      return { ok: true, locked: BigInt(input.maxCost), needed: BigInt(input.maxCost) };
    },
    async releaseReservation(input) {
      releaseCalls.push({
        userId: String(input.userId),
        requestId: input.requestId,
      });
      releaseOrder?.push("preCheck");
      return true;
    },
  };
  return { redis, reserveCalls, releaseCalls };
}

function buildFakeRateLimitRedis() {
  // 永远 incr 返 1(首次窗口),expire noop。
  let counter = 0;
  const redis: RateLimitRedis = {
    async incr() {
      counter++;
      return counter;
    },
    async expire() {
      return 1;
    },
  };
  return redis;
}

interface PickSpec {
  pinned_user_id?: string;
  account_id?: bigint;
  expires_at?: Date | null;
}

interface SchedulerSpy {
  scheduler: AccountScheduler;
  pickCalls: unknown[];
  releaseCalls: ReleaseInput[];
  setPickError(err: Error | null): void;
  setPickSpec(spec: PickSpec | null): void;
}

function buildFakeScheduler(initialSpec: PickSpec | null = {}, releaseOrder?: string[]): SchedulerSpy {
  let pickError: Error | null = null;
  let pickSpec: PickSpec | null = initialSpec;
  const pickCalls: unknown[] = [];
  const releaseCalls: ReleaseInput[] = [];

  const scheduler = {
    async pick(input: unknown): Promise<PickResult> {
      pickCalls.push(input);
      if (pickError) throw pickError;
      if (!pickSpec) throw new Error("pickSpec=null but pick called");
      const pinned = pickSpec.pinned_user_id ??
        // 0067 schema:64-char lowercase hex
        createHash("sha256").update("test-device").digest("hex");
      return {
        account_id: pickSpec.account_id ?? 1001n,
        slotId: "slot-test",
        plan: "pro",
        token: Buffer.from("FAKE-TOKEN-VALUE"),
        refresh: null,
        expires_at: pickSpec.expires_at ?? null, // null → 不触发 refresh
        egress_proxy: null,
        egress_target: null,
        egress_proxy_id: null,
        egress_host_uuid: null,
        pinned_user_id: pinned,
        account_uuid: null,
        persona: FIXED_PERSONA,
      };
    },
    async release(input: ReleaseInput): Promise<void> {
      releaseCalls.push(input);
      releaseOrder?.push("scheduler");
    },
  } as unknown as AccountScheduler;

  return {
    scheduler,
    pickCalls,
    releaseCalls,
    setPickError(e) { pickError = e; },
    setPickSpec(s) { pickSpec = s; },
  };
}

function buildFakePricing(models: ModelPricing[] = [FIXED_PRICING]): PricingCache {
  const pricing = new PricingCache();
  pricing._setForTests(models);
  return pricing;
}

// ─── Mock IncomingMessage / ServerResponse ─────────────────────────────────

class MockReq extends Readable {
  url = "/v1/messages";
  method = "POST";
  headers: Record<string, string>;
  constructor(bodyJson: unknown, headersExtra: Record<string, string> = {}) {
    super();
    this.headers = {
      host: "x.invalid",
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...headersExtra,
    };
    const buf = Buffer.from(JSON.stringify(bodyJson));
    this.push(buf);
    this.push(null);
  }
  // Node IncomingMessage 接口要求,但 handler 不会调
  socket = { remoteAddress: "172.30.0.10" } as unknown as IncomingMessage["socket"];
}

class MockRes {
  statusCode = 0;
  responseHeaders: Record<string, string | number | readonly string[]> = {};
  chunks: Buffer[] = [];
  ended = false;
  headersSent = false;
  private listeners = new Map<string, Array<(...a: unknown[]) => void>>();

  setHeader(k: string, v: string | number | readonly string[]) {
    this.responseHeaders[k.toLowerCase()] = v;
  }
  writeHead(status: number, headers?: Record<string, string | number | readonly string[]>) {
    this.statusCode = status;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) {
        this.responseHeaders[k.toLowerCase()] = v;
      }
    }
    this.headersSent = true;
  }
  write(chunk: string | Buffer): boolean {
    this.chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    return true;
  }
  end(chunk?: string | Buffer): void {
    if (chunk != null) this.write(chunk);
    this.ended = true;
    this.emit("close");
  }
  on(ev: string, cb: (...a: unknown[]) => void): this {
    if (!this.listeners.has(ev)) this.listeners.set(ev, []);
    this.listeners.get(ev)!.push(cb);
    return this;
  }
  once(ev: string, cb: (...a: unknown[]) => void): this {
    const onceCb = (...args: unknown[]) => {
      this.off(ev, onceCb);
      cb(...args);
    };
    return this.on(ev, onceCb);
  }
  off(ev: string, cb: (...a: unknown[]) => void): this {
    const arr = this.listeners.get(ev);
    if (arr) {
      const idx = arr.indexOf(cb);
      if (idx >= 0) arr.splice(idx, 1);
    }
    return this;
  }
  emit(ev: string, ...args: unknown[]) {
    const arr = this.listeners.get(ev);
    if (arr) for (const cb of arr.slice()) cb(...args);
  }
  bodyText(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
  bodyJson(): unknown {
    return JSON.parse(this.bodyText());
  }
}

// ─── 完整 harness builder ──────────────────────────────────────────────────

interface HarnessOpts {
  poolOverride?: FakePoolOverride;
  pickSpec?: PickSpec | null;
  pricings?: ModelPricing[];
  /** 注入 fetch:测试上游响应 */
  fetchImpl?: typeof fetch;
  /** 用户 model authz:默认 user role + 空 grants */
  authz?: {
    role: "user" | "admin";
    grantedModelIds: ReadonlySet<string>;
    deniedModelIds?: ReadonlySet<string>;
  };
  /** loadUserModelAuthz throw → 模拟 500 路径 */
  authzError?: Error;
  /** deepseekApiKey 注入 */
  deepseekApiKey?: string;
  /** arkApiKey 注入 */
  arkApiKey?: string;
  /** 注入 refreshDeps 启用 refresh 路径(为 invariant 1(b) 用)。 */
  refreshHttpPost?: (
    url: string,
    headers: Record<string, string>,
    body: string,
    dispatcher?: unknown,
  ) => Promise<{ status: number; body: string }>;
  /** appendCostCredits 自定义实现(覆盖默认 push events.persist)。 */
  appendCostCreditsImpl?: AnthropicProxyDeps["appendCostCredits"];
  /** request-id 跨租户碰撞测试覆写；其它基线继续使用固定 uid/cid。 */
  userId?: number;
  containerId?: number;
}

const FIXED_USER_ID = 7;
const FIXED_CONTAINER_ID = 42;
const FIXED_HOST_UUID = "host-self";
const FIXED_BOUND_IP = "172.30.0.10";
const FIXED_ACCOUNT_ID = 1001n;
const FIXED_PERSONA = generatePersona(Buffer.from("n1-fake-pick-persona"));
const FIXED_PINNED_USER_ID = createHash("sha256")
  .update("test-pinned-account")
  .digest("hex");

function buildHarness(opts: HarnessOpts = {}) {
  const userId = opts.userId ?? FIXED_USER_ID;
  const containerId = opts.containerId ?? FIXED_CONTAINER_ID;
  const secretHex = makeSecretHex();
  const identityRepo = buildFakeIdentityRepo({
    containerId,
    userId,
    secretHex,
    hostUuid: FIXED_HOST_UUID,
    boundIp: FIXED_BOUND_IP,
  });
  const pool = buildFakePool(opts.poolOverride);
  // 注入到 db/index 模块 singleton — preCheckWithCost 内部 getBalance() 走模块 pool
  setPoolOverride(pool as unknown as Pool);
  // 共享的 release 顺序数组:用于 invariant 1(c) 等场景锁住 scheduler.release 先于 preCheck release
  const releaseOrder: string[] = [];
  const preCheckSpy = buildFakePreCheckRedis(releaseOrder);
  const rateLimitRedis = buildFakeRateLimitRedis();
  const initialPickSpec: PickSpec = {
    pinned_user_id: FIXED_PINNED_USER_ID,
    account_id: FIXED_ACCOUNT_ID,
    ...(opts.pickSpec ?? {}),
  };
  const schedulerSpy = buildFakeScheduler(
    opts.pickSpec === null ? null : initialPickSpec,
    releaseOrder,
  );
  const pricing = buildFakePricing(opts.pricings ?? [FIXED_PRICING, DEEPSEEK_PRICING]);

  const appendCostCreditsCalls: Array<{
    requestId: string;
    userId: string;
    costCredits: string;
  }> = [];
  const broadcastCalls: Array<{ uid: bigint; payload: unknown }> = [];
  const events: string[] = []; // 顺序追踪 (persist→broadcast)

  const refreshDeps = opts.refreshHttpPost
    ? {
        http: { post: opts.refreshHttpPost },
        keyFn: () => Buffer.from(TEST_KMS_KEY),
      }
    : undefined;

  // In-memory logger sink:每条 emit 出来的 JSON line 都 parse 进 logEvents。
  // 测试断言走 logEvents.some(e => e.msg === "proxy_refresh_failed" && e.code === ...) —
  // 这把"log evidence"从 grep 升格为 test-level 不变量。
  // level=trace 收全部,即使将来某条降级到 debug 也照样捕获。
  const logEvents: Array<Record<string, unknown>> = [];
  const testLogger = createLogger({
    level: "trace",
    base: { test: "anthropicProxy.integ" },
    out: (line: string) => {
      try {
        logEvents.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        /* 跳过非 JSON 行(不应该出现,但兜底) */
      }
    },
  });

  // V3 Phase 2(2026-05-18):身份层 strategy 物理切出后,把 loadUserModelAuthz
  // 行为留在 harness 闭包,strategy 透传。setAuthz() 让既有测试通过覆写一行就能
  // 调整 authz 实现(原来直接覆写 h.deps.loadUserModelAuthz)。
  // recordHostRequest 注入为可计数的 spy:绕开模块级全局 counter,允许测试断言
  // "post-auth 流量计数只在 verify 成功后 fire,且 authz deny 不回滚"。
  let authzImpl: (
    uid: bigint,
  ) => Promise<{
    role: "user" | "admin";
    grantedModelIds: ReadonlySet<string>;
    deniedModelIds?: ReadonlySet<string>;
  }> =
    async () => {
      if (opts.authzError) throw opts.authzError;
      return opts.authz ?? {
        role: "user",
        grantedModelIds: new Set<string>(),
      };
    };
  const recordHostRequestCalls: string[] = [];
  const identityStrategy = makeContainerIdentityStrategy({
    repo: identityRepo,
    pricing,
    loadUserModelAuthz: (uid) => authzImpl(uid),
    recordHostRequest: (hostUuid) => {
      recordHostRequestCalls.push(hostUuid);
    },
  });

  const deps: AnthropicProxyDeps = {
    pgPool: pool as unknown as AnthropicProxyDeps["pgPool"],
    pricing,
    preCheckRedis: preCheckSpy.redis,
    scheduler: schedulerSpy.scheduler,
    identity: identityStrategy,
    loadUserModelAuthz: (uid) => authzImpl(uid),
    rateLimitRedis,
    fetchImpl: opts.fetchImpl ?? (async () =>
      sseResponse(200, makeFullSseChunks())),
    upstreamEndpoint: "https://upstream.test/v1/messages",
    refreshDeps,
    logger: testLogger,
    // 静态 provider key:harness 只注入 deepseek(测试只覆盖 deepseek+claude),保持现有 scope。
    staticProviderKeys: {
      deepseek: opts.deepseekApiKey,
      ark: opts.arkApiKey,
    },
    appendCostCredits: opts.appendCostCreditsImpl
      ?? (async (requestId, userIdArg, costCredits) => {
        appendCostCreditsCalls.push({ requestId, userId: userIdArg, costCredits });
        events.push("persist");
      }),
    broadcastToUser: (uid, payload) => {
      broadcastCalls.push({ uid, payload });
      events.push("broadcast");
    },
  };

  const handler = makeAnthropicProxyHandler(deps);

  const ctx: AnthropicProxyIdentityCtx = { hostUuid: FIXED_HOST_UUID, boundIp: FIXED_BOUND_IP };
  const token = `oc-v3.${containerId}.${secretHex}`;

  async function run(
    body: Record<string, unknown>,
    extraReqHeaders: Record<string, string> = {},
  ): Promise<MockRes> {
    const req = new MockReq(body, {
      authorization: `Bearer ${token}`,
      ...extraReqHeaders,
    });
    const res = new MockRes();
    await handler(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      ctx,
    );
    return res;
  }

  return {
    deps,
    handler,
    run,
    pool,
    schedulerSpy,
    preCheckSpy,
    releaseOrder,
    appendCostCreditsCalls,
    broadcastCalls,
    events,
    logEvents,
    ctx,
    token, // Test-generated container secret; never a live credential.
    /** 覆写 strategy 内部的 loadUserModelAuthz 闭包(替代旧 `h.deps.loadUserModelAuthz = ...`)。 */
    setAuthz(
      fn: (uid: bigint) => Promise<{
        role: "user" | "admin";
        grantedModelIds: ReadonlySet<string>;
        deniedModelIds?: ReadonlySet<string>;
      }>,
    ) {
      authzImpl = fn;
    },
    /** Phase 2 obs spy:strategy.resolve 内部触发的 recordHostRequest 调用记录。 */
    recordHostRequestCalls,
  };
}

// 每个 test 跑完都重置 module-level pool override(避免泄漏到下个 test)
afterEach(async () => {
  _resetGateForTest();
  await resetPool();
});

// OCV5-289: Box API routing must reuse this handler's identity, authority,
// precheck and finalizer rather than opening a second public auth stack.
const BOX_API_MODEL = "box-api-claude-opus-5-5";
const BOX_API_PRICING: ModelPricing = {
  ...FIXED_PRICING, model_id: BOX_API_MODEL, display_name: "Box Claude API",
  default_effort: null,
};
function boxCatalogSnapshot(): ModelCatalogSnapshot {
  const entry: ModelCatalogEntry = {
    entryId: 289, modelId: BOX_API_MODEL, engine: "ccb", providerId: "box_cli",
    upstreamModelId: "claude-opus-5-5", contextWindow: 200_000,
    capabilityProfile: { supportsVision: false,
      reasoning: { supported: [], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: false } },
    capabilitySchemaVersion: 1, state: "active", lockVersion: 0,
  };
  const pricing: ModelCatalogPricing = {
    modelId: BOX_API_MODEL, displayName: BOX_API_PRICING.display_name,
    inputPerMtok: BOX_API_PRICING.input_per_mtok,
    outputPerMtok: BOX_API_PRICING.output_per_mtok,
    cacheReadPerMtok: BOX_API_PRICING.cache_read_per_mtok,
    cacheWritePerMtok: BOX_API_PRICING.cache_write_per_mtok,
    multiplier: BOX_API_PRICING.multiplier, visibility: "public", sortOrder: 289,
    defaultEffort: null,
  };
  return new ModelCatalogSnapshot({ entries: [entry], aliases: new Map(),
    pricing: new Map([[BOX_API_MODEL, pricing]]), securityEpoch: 7n });
}
function boxRouteHarness() {
  const h = buildHarness({ pricings: [FIXED_PRICING, DEEPSEEK_PRICING, BOX_API_PRICING] });
  const snapshot = boxCatalogSnapshot();
  const catalogStub = {
    async assertFresh() { return snapshot; },
    peek() { return snapshot; },
  };
  h.deps.modelCatalog = catalogStub as unknown as NonNullable<AnthropicProxyDeps["modelCatalog"]>;
  h.deps.modelAuthorityEnforce = true;
  const token = encodeLocalCatalogToken({ v: 1, kind: "local_catalog",
    projectionRevision: snapshot.projectionRevisionFor({ uid: String(FIXED_USER_ID),
      role: "user", grantedModelIds: new Set() }),
    securityEpoch: snapshot.securityEpoch.toString() });
  return { h, headers: { [LOCAL_CATALOG_HEADER]: token } };
}

test("OCV5-1345: old M4 CCB JSON fallback is rejected before reserve, but vision and streaming reach pricing", async () => {
  let launches = 0;
  const h = buildHarness({ fetchImpl: async () => { launches++; throw new Error("unexpected launch"); } });
  const request = minBody("MiniMax-M4");
  delete request.stream;
  const cli = { "x-app": "cli" };
  const fallback = await h.run(request, cli);
  assert.equal(fallback.statusCode, 400);
  assert.equal(readErrCode(fallback), "BAD_BODY");
  // Harness deliberately has no M4 pricing: these must pass the stream guard.
  assert.equal(readErrCode(await h.run(request)), "UNKNOWN_MODEL");
  assert.equal(readErrCode(await h.run({ ...request, stream: true }, cli)), "UNKNOWN_MODEL");
  assert.equal(launches, 0);
  assert.equal(h.preCheckSpy.reserveCalls.length, 0);
});

describe("OCV5-289 Box internal model route — existing proxy E2E", () => {
  test("authority absent never falls through to OAuth account pool", async () => {
    const h = buildHarness({ pricings: [FIXED_PRICING, DEEPSEEK_PRICING, BOX_API_PRICING] });
    const res = await h.run(minBody(BOX_API_MODEL));
    assert.equal(res.statusCode, 503);
    assert.equal(h.preCheckSpy.reserveCalls.length, 0);
    assert.equal(h.schedulerSpy.pickCalls.length, 0);
  });

  test("off flag or missing injected Box transport rejects before precheck", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      const { h, headers } = boxRouteHarness();
      let calls = 0;
      h.deps.boxModel = { async fetch() { calls++; throw new Error("SHOULD_NOT_CALL"); } };
      delete process.env.OC_BOX_MODEL_API;
      const off = await h.run(minBody(BOX_API_MODEL), headers);
      assert.equal(off.statusCode, 503);
      assert.equal(h.preCheckSpy.reserveCalls.length, 0);
      process.env.OC_BOX_MODEL_API = "1";
      h.deps.boxModel = undefined;
      const missing = await h.run(minBody(BOX_API_MODEL), headers);
      assert.equal(missing.statusCode, 503);
      assert.equal(h.preCheckSpy.reserveCalls.length, 0);
      assert.equal(calls, 0);
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  test("completed Box retry returns original JSON/SSE before any new reservation or launch", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      delete process.env.OC_BOX_MODEL_API;
      const { h, headers } = boxRouteHarness();
      let lookups = 0, launches = 0;
      const replayed = { type: "message", role: "assistant", id: "msg_replayed",
        model: "claude-opus-5-5", content: [{ type: "text", text: "same answer" }],
        stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 2,
          cache_read_input_tokens: 3, cache_creation_input_tokens: 0 } };
      h.deps.boxModel = { async fetch() { launches++; throw new Error("PAID_REPLAY_FORBIDDEN"); } };
      h.deps.boxReplay = { lookup: async ({ uid, canonicalBody }: {
        uid: bigint; canonicalBody: { model: string; stream?: boolean } }) => {
        lookups++;
        assert.equal(uid, BigInt(FIXED_USER_ID));
        assert.equal(canonicalBody.model, BOX_API_MODEL);
        return { kind: "ready", identity: {} as never,
          response: canonicalBody.stream === false
            ? new Response(JSON.stringify(replayed), { headers: {
              "content-type": "application/json" } })
            : new Response("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n", {
              headers: { "content-type": "text/event-stream" } }) };
      } } as never;
      const request = { ...minBody(BOX_API_MODEL), metadata: { user_id: JSON.stringify({
        session_id: "web-box-replay", oc_turn_key: "a".repeat(64) }) } };
      const realCcbFallback = { ...request } as Record<string, unknown>;
      delete realCcbFallback.stream;
      const json = await h.run(realCcbFallback, headers);
      assert.equal(json.statusCode, 200, json.bodyText());
      assert.deepEqual(JSON.parse(json.bodyText()), replayed);
      const sse = await h.run({ ...request, stream: true }, headers);
      assert.equal(sse.statusCode, 200, sse.bodyText());
      assert.match(sse.bodyText(), /event: message_stop/);
      assert.equal(lookups, 2);
      assert.equal(launches, 0);
      assert.equal(h.preCheckSpy.reserveCalls.length, 0);
      assert.equal(h.pool.queries.filter((query) =>
        query.sql.trim().toUpperCase().startsWith("INSERT INTO USAGE_RECORDS")).length, 0);
      assert.equal(h.pool.queries.filter((query) =>
        query.sql.trim().toUpperCase().startsWith("INSERT INTO REQUEST_FINALIZE_JOURNAL")).length, 0);
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  test("Box false missing or pending and non-Box false never dispatch a new paid call", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      const { h, headers } = boxRouteHarness();
      let lookups = 0, launches = 0;
      h.deps.boxModel = { async fetch() { launches++;
        return sseResponse(200, makeFullSseChunks()); } };
      h.deps.boxReplay = { lookup: async () => { lookups++;
        return { kind: "missing" }; } } as never;
      const request = { ...minBody(BOX_API_MODEL), metadata: { user_id: JSON.stringify({
        session_id: "web-box-replay", oc_turn_key: "a".repeat(64) }) } };
      const realCcbFallback = { ...request } as Record<string, unknown>;
      delete realCcbFallback.stream;
      const missing = await h.run(realCcbFallback, headers);
      assert.equal(missing.statusCode, 409);
      assert.match(missing.bodyText(), /BOX_REPLAY_NOT_FOUND/);
      assert.equal(launches, 0);
      assert.equal(h.preCheckSpy.reserveCalls.length, 0);
      h.deps.boxReplay = { lookup: async () => { lookups++;
        return { kind: "pending", identity: {} as never }; } } as never;
      const pending = await h.run(realCcbFallback, headers);
      assert.equal(pending.statusCode, 409);
      assert.match(pending.bodyText(), /BOX_REPLAY_PENDING/);
      assert.equal(launches, 0);
      h.deps.boxReplay = { lookup: async () => { lookups++;
        return { kind: "missing" }; } } as never;
      const first = await h.run({ ...request, stream: true }, headers);
      assert.equal(first.statusCode, 200, first.bodyText());
      assert.equal(launches, 1);
      assert.equal(h.preCheckSpy.reserveCalls.length, 1);
      const nonBox = await h.run({ ...minBody("claude-opus-5-5"), stream: false }, headers);
      assert.equal(nonBox.statusCode, 400);
      assert.equal(lookups, 3, "non-Box false must reject before replay or Cursor routing");
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  test("OCV5-306: a same-request retry waits for a still-resolving Box call and replays it", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      const { h, headers } = boxRouteHarness();
      let lookups = 0, launches = 0;
      const replayed = { id: "msg_replayed", type: "message", role: "assistant", content: [] };
      h.deps.boxModel = { async fetch() { launches++;
        return sseResponse(200, makeFullSseChunks()); } };
      h.deps.boxReplay = { pendingWait: { budgetMs: 2_000, intervalMs: 10 },
        lookup: async () => { lookups++;
          return lookups < 3 ? { kind: "pending", identity: {} as never }
            : { kind: "ready", identity: {} as never, response: new Response(JSON.stringify(replayed),
              { headers: { "content-type": "application/json" } }) }; } } as never;
      const request = { ...minBody(BOX_API_MODEL), metadata: { user_id: JSON.stringify({
        session_id: "web-box-replay", oc_turn_key: "a".repeat(64) }) } };
      const realCcbFallback = { ...request } as Record<string, unknown>;
      delete realCcbFallback.stream;
      const out = await h.run(realCcbFallback, headers);
      assert.equal(out.statusCode, 200, out.bodyText());
      assert.deepEqual(JSON.parse(out.bodyText()), replayed);
      assert.equal(lookups, 3);
      assert.equal(launches, 0);
      h.deps.boxReplay = { pendingWait: { budgetMs: 50, intervalMs: 10 },
        lookup: async () => { lookups++; return { kind: "pending", identity: {} as never }; } } as never;
      const still = await h.run(realCcbFallback, headers);
      assert.equal(still.statusCode, 409);
      assert.match(still.bodyText(), /BOX_REPLAY_PENDING/);
      assert.equal(launches, 0);
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  test("Box replay cannot bypass the current model authorization gate", async () => {
    const { h, headers } = boxRouteHarness();
    let lookups = 0;
    h.deps.boxReplay = { lookup: async () => { lookups++;
      return { kind: "ready", identity: {} as never,
        response: new Response("{}") }; } } as never;
    h.setAuthz(async () => ({ role: "user", grantedModelIds: new Set(),
      deniedModelIds: new Set([BOX_API_MODEL]) }));
    const denied = await h.run({ ...minBody(BOX_API_MODEL), stream: false,
      metadata: { user_id: JSON.stringify({ session_id: "web-box-replay",
        oc_turn_key: "a".repeat(64) }) } }, headers);
    assert.notEqual(denied.statusCode, 200);
    assert.equal(lookups, 0);
    assert.equal(h.preCheckSpy.reserveCalls.length, 0);
  });

  test("unsupported tools reject before reservation or Box call", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      const { h, headers } = boxRouteHarness();
      let calls = 0;
      h.deps.boxModel = { async fetch() { calls++; throw new Error("SHOULD_NOT_CALL"); } };
      const tools = await h.run({ ...minBody(BOX_API_MODEL), tools: [{ name: "Bash" }] }, headers);
      assert.equal(tools.statusCode, 400);
      assert.equal(h.preCheckSpy.reserveCalls.length, 0);
      assert.equal(calls, 0);
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  for (const rejected of [
        new BoxTextFetchError("BOX_CAPACITY_HELD"),
        new BoxDurableJournalError("BOX_CAPACITY_HELD"),
        new BoxInvocationConflict("BOX_USER_CAPACITY_FULL"),
        new BoxInvocationConflict("BOX_ACCOUNT_CAPACITY_FULL"),
        new BoxInvocationConflict("BOX_SESSION_BUSY"),
      ]) {
    test(`Box ${rejected.message} reaches the client as non-5xx busy`, async () => {
      const old = process.env.OC_BOX_MODEL_API;
      try {
        process.env.OC_BOX_MODEL_API = "1";
        const { h, headers } = boxRouteHarness();
        h.deps.boxModel = { async fetch() { throw rejected; } };
        const request = { ...minBody(BOX_API_MODEL), metadata: { user_id: JSON.stringify({
          session_id: `web-box-busy-${rejected.message}`, oc_turn_key: "a".repeat(64),
        }) } };
        const response = await h.run(request, headers);
        assert.equal(response.statusCode, 409, response.bodyText());
        assert.match(response.bodyText(), /BOX_CAPACITY_HELD/);
        assert.doesNotMatch(response.bodyText(), /CAPACITY_FULL|BOX_SESSION_BUSY|internal error|upstream/i);
      } finally {
        if (old === undefined) delete process.env.OC_BOX_MODEL_API;
        else process.env.OC_BOX_MODEL_API = old;
      }
    });
  }

  test("tool bridge requires its own flag and reuses the authenticated proxy finalizer", async () => {
    const oldModel = process.env.OC_BOX_MODEL_API;
    const oldTools = process.env.OC_BOX_TOOL_BRIDGE;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      process.env.OC_BOX_TOOL_BRIDGE = "1";
      const { h, headers } = boxRouteHarness();
      let calls = 0;
      const request = { ...minBody(BOX_API_MODEL),
        tools: [{ name: "local_echo", description: "OpenClaude local tool",
          input_schema: { type: "object", properties: {} } }],
        tool_choice: { type: "auto" }, metadata: { user_id: JSON.stringify({
          session_id: "web-box-tools", oc_turn_key: "a".repeat(64) }) } };
      h.deps.boxModel = { toolBridgeReady: false, async fetch() {
        calls++; throw new Error("TOOL_BRIDGE_NOT_READY"); } };
      const off = await h.run(request, headers);
      assert.equal(off.statusCode, 400);
      assert.equal(calls, 0);
      assert.equal(h.preCheckSpy.reserveCalls.length, 0);
      h.deps.boxModel = { toolBridgeReady: true, async fetch({ canonicalBody, init }) {
        calls++;
        assert.equal((canonicalBody.tools as Array<{ name: string }>)[0]?.name, "local_echo");
        assert.ok(!String(init.body).includes("oc_turn_key"));
        return sseResponse(200, makeFullSseChunks());
      } };
      const accepted = await h.run(request, headers);
      assert.equal(accepted.statusCode, 200, accepted.bodyText());
      assert.equal(calls, 1);
      assert.equal(h.preCheckSpy.reserveCalls.length, 1);
      assert.equal(h.preCheckSpy.reserveCalls[0]?.ttlSeconds, 14_700,
        "only Box paid rounds retain reservation through a four-hour keeper");
      assert.equal(h.pool.queries.filter((query) =>
        query.sql.trim().toUpperCase().startsWith("INSERT INTO USAGE_RECORDS")).length, 1);
    } finally {
      if (oldModel === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = oldModel;
      if (oldTools === undefined) delete process.env.OC_BOX_TOOL_BRIDGE;
      else process.env.OC_BOX_TOOL_BRIDGE = oldTools;
    }
  });

  test("fenced authorization denial makes zero Box calls and zero reservations", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      const { h, headers } = boxRouteHarness();
      let calls = 0;
      h.deps.boxModel = { async fetch() { calls++; throw new Error("SHOULD_NOT_CALL"); } };
      h.setAuthz(async () => ({ role: "user", grantedModelIds: new Set(),
        deniedModelIds: new Set([BOX_API_MODEL]) }));
      const denied = await h.run(minBody(BOX_API_MODEL), headers);
      assert.notEqual(denied.statusCode, 200);
      assert.equal(h.preCheckSpy.reserveCalls.length, 0);
      assert.equal(calls, 0);
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  test("authorized text request passes one Box fetch and the existing journal/finalizer", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      const { h, headers } = boxRouteHarness();
      let calls = 0;
      h.deps.boxModel = { async fetch({ uid, url, init }) {
        calls++;
        assert.equal(uid, BigInt(FIXED_USER_ID));
        assert.equal(url, "box-cli://messages");
        assert.equal(JSON.parse(String(init.body)).model, "claude-opus-5-5");
        return sseResponse(200, makeFullSseChunks());
      } };
      const res = await h.run({ ...minBody(BOX_API_MODEL), metadata: {
        user_id: JSON.stringify({ session_id: "web-box-normal",
          oc_turn_key: "a".repeat(64) }) } }, headers);
      assert.equal(res.statusCode, 200, res.bodyText());
      assert.equal(calls, 1);
      assert.equal(h.preCheckSpy.reserveCalls.length, 1);
      assert.equal(h.schedulerSpy.pickCalls.length, 0);
      assert.equal(h.schedulerSpy.releaseCalls.length, 0);
      const inserted = h.pool.queries.filter((query) =>
        query.sql.trim().toUpperCase().startsWith("INSERT INTO REQUEST_FINALIZE_JOURNAL"));
      assert.equal(inserted.length, 1);
      const journalCtx = JSON.parse(String(inserted[0]?.params[3])) as Record<string, unknown>;
      assert.equal(journalCtx.boxInvocationRecovery, "v1");
      assert.equal((journalCtx.boxBillingContext as { turnKey?: unknown }).turnKey, "a".repeat(64));
      assert.equal(h.pool.queries.filter((query) =>
        query.sql.trim().toUpperCase().startsWith("INSERT INTO USAGE_RECORDS")).length, 1,
      "the shared finalizer must settle the Box request exactly once");
      assert.ok(res.bodyText().includes("event: message_start"));
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  test("signed Box route settles a real TEMP wallet and ledger, without persistent writes",
    { skip: !process.env.OCV5_289_JOURNAL_TEST_DATABASE_URL }, async () => {
    const old = process.env.OC_BOX_MODEL_API;
    const pg = new PgPool({ connectionString: process.env.OCV5_289_JOURNAL_TEST_DATABASE_URL,
      max: 1 });
    const client = await pg.connect();
    try {
      await client.query("CREATE TEMP TABLE request_finalize_journal (LIKE public.request_finalize_journal INCLUDING ALL)");
      await client.query("CREATE TEMP SEQUENCE box_signed_usage_id_seq");
      await client.query("CREATE TEMP TABLE usage_records (LIKE public.usage_records INCLUDING ALL)");
      await client.query("ALTER TABLE pg_temp.usage_records ALTER COLUMN id SET DEFAULT nextval('pg_temp.box_signed_usage_id_seq'::regclass)");
      await client.query("CREATE TEMP TABLE pending_usage_patches (LIKE public.pending_usage_patches INCLUDING ALL)");
      await client.query("CREATE TEMP TABLE users (LIKE public.users INCLUDING ALL)");
      await client.query("CREATE TEMP TABLE user_subscriptions (LIKE public.user_subscriptions INCLUDING ALL)");
      await client.query("CREATE TEMP TABLE org_memberships (LIKE public.org_memberships INCLUDING ALL)");
      await client.query("CREATE TEMP TABLE orgs (LIKE public.orgs INCLUDING ALL)");
      await client.query("CREATE TEMP TABLE org_subscriptions (LIKE public.org_subscriptions INCLUDING ALL)");
      await client.query("CREATE TEMP TABLE turn_waivers (LIKE public.turn_waivers INCLUDING ALL)");
      await client.query("CREATE TEMP TABLE client_sessions (LIKE public.client_sessions INCLUDING ALL)");
      await client.query("CREATE TEMP TABLE chat_projects (LIKE public.chat_projects INCLUDING ALL)");
      await client.query("CREATE TEMP TABLE turn_upstream_performance (LIKE public.turn_upstream_performance INCLUDING ALL)");
      await client.query("CREATE TEMP SEQUENCE box_signed_ledger_id_seq");
      await client.query("CREATE TEMP TABLE credit_ledger (LIKE public.credit_ledger INCLUDING ALL)");
      await client.query("ALTER TABLE pg_temp.credit_ledger ALTER COLUMN id SET DEFAULT nextval('pg_temp.box_signed_ledger_id_seq'::regclass)");
      const shadow = await client.query<{ only_temp: boolean }>(`SELECT
        'request_finalize_journal'::regclass='pg_temp.request_finalize_journal'::regclass
        AND 'usage_records'::regclass='pg_temp.usage_records'::regclass
        AND 'pending_usage_patches'::regclass='pg_temp.pending_usage_patches'::regclass
        AND 'users'::regclass='pg_temp.users'::regclass
        AND 'user_subscriptions'::regclass='pg_temp.user_subscriptions'::regclass
        AND 'org_memberships'::regclass='pg_temp.org_memberships'::regclass
        AND 'orgs'::regclass='pg_temp.orgs'::regclass
        AND 'org_subscriptions'::regclass='pg_temp.org_subscriptions'::regclass
        AND 'turn_waivers'::regclass='pg_temp.turn_waivers'::regclass
        AND 'client_sessions'::regclass='pg_temp.client_sessions'::regclass
        AND 'chat_projects'::regclass='pg_temp.chat_projects'::regclass
        AND 'turn_upstream_performance'::regclass='pg_temp.turn_upstream_performance'::regclass
        AND 'credit_ledger'::regclass='pg_temp.credit_ledger'::regclass AS only_temp`);
      assert.equal(shadow.rows[0]?.only_temp, true);
      // The handler's fail-soft observability writes must not silently fall
      // through to public (or any later unshadowed relation).
      await client.query("SET search_path TO pg_temp");
      const path = await client.query<{ search_path: string }>("SHOW search_path");
      assert.equal(path.rows[0]?.search_path, "pg_temp");
      const initialCredits = 1000n;
      await client.query(`INSERT INTO users(id,email,password_hash,credits)
        VALUES ($1,$2,'temp-only',$3)`, [String(FIXED_USER_ID),
        `${randomUUID()}@example.invalid`, initialCredits.toString()]);
      const query = (sql: string, params?: unknown[]) => {
        assert.doesNotMatch(sql, /\bpublic\.|\b(?:SET|RESET)\s+(?:LOCAL\s+)?search_path\b/i,
          "handler may use only the isolated TEMP search path");
        return client.query(sql, params);
      };
      const sameConnection = { query, connect: async () => ({ query, release() {} }),
        async end() {} } as unknown as Pool;
      const { h, headers } = boxRouteHarness();
      await resetPool(); // replace the harness fake before any request is sent
      h.deps.pgPool = sameConnection;
      setPoolOverride(sameConnection);
      let modelCalls = 0;
      h.deps.boxModel = { async fetch() { modelCalls++;
        return sseResponse(200, makeFullSseChunks({ inputTok: 1000, outputTok: 5000 }));
      } };
      process.env.OC_BOX_MODEL_API = "1";
      const request = { ...minBody(BOX_API_MODEL), max_tokens: 8192,
        metadata: { user_id: JSON.stringify({ session_id: `web-box-pg-${randomUUID()}`,
          oc_turn_key: randomBytes(32).toString("hex") }) } };
      const res = await h.run(request, headers);
      assert.equal(res.statusCode, 200, res.bodyText());
      assert.equal(modelCalls, 1);
      const usage = await client.query<{ request_id: string; model: string;
        input_tokens: string; output_tokens: string; cost_credits: string;
        ledger_id: string | null }>(
        `SELECT request_id,model,input_tokens::text,output_tokens::text,
          cost_credits::text,ledger_id::text FROM usage_records`);
      const ledger = await client.query<{ delta: string }>(
        "SELECT delta::text FROM credit_ledger WHERE user_id=$1", [FIXED_USER_ID]);
      const wallet = await client.query<{ credits: string }>(
        "SELECT credits::text FROM users WHERE id=$1", [FIXED_USER_ID]);
      assert.equal(usage.rows.length, 1);
      assert.equal(ledger.rows.length, 1);
      const debit = BigInt(usage.rows[0]!.cost_credits);
      assert.equal(usage.rows[0]!.model, BOX_API_MODEL);
      assert.equal(usage.rows[0]!.input_tokens, "1000");
      assert.equal(usage.rows[0]!.output_tokens, "5000");
      assert.equal(debit, 16n, "independent fixed-price expectation: ceil((1000*300+5000*1500)*2/1e6)");
      assert.ok(usage.rows[0]!.ledger_id);
      assert.equal(BigInt(ledger.rows[0]!.delta), -debit);
      assert.equal(BigInt(wallet.rows[0]!.credits), initialCredits - debit);
      const performance = await client.query<{ request_id: string; model: string;
        outcome: string }>("SELECT request_id,model,outcome FROM turn_upstream_performance");
      assert.deepEqual(performance.rows, [{ request_id: usage.rows[0]!.request_id,
        model: BOX_API_MODEL, outcome: "success" }]);

      // Same authenticated handler and TEMP ledger, but now exercise the
      // actual detached BoxTextFetch/journal path with a nonpaid fake Box Exec.
      const capsuleDir = await mkdtemp(join(tmpdir(), "ocv5-box-signed-capsule-"));
      const oldInstance = process.env.OC_INSTANCE_ID;
      process.env.OC_INSTANCE_ID = "v5-selfhost-sg";
      try {
        const cliModel = "claude-opus-5-5";
        const event = (value: unknown) => ({ type: "stream_event", event: value });
        const cliLines = [
          { type: "system", subtype: "init", tools: [], mcp_servers: [] },
          event({ type: "message_start", message: { id: "msg_box_detached_pg",
            model: cliModel, role: "assistant", content: [],
            usage: { input_tokens: 1000, output_tokens: 0 } } }),
          event({ type: "content_block_start", index: 0,
            content_block: { type: "text", text: "" } }),
          event({ type: "content_block_delta", index: 0,
            delta: { type: "text_delta", text: "detached PG answer" } }),
          { type: "assistant", message: { id: "msg_box_detached_pg", model: cliModel,
            role: "assistant", content: [{ type: "text", text: "detached PG answer" }] } },
          event({ type: "content_block_stop", index: 0 }),
          event({ type: "message_delta", delta: { stop_reason: "end_turn" },
            usage: { input_tokens: 1000, output_tokens: 5000 } }),
          event({ type: "message_stop" }),
          { type: "result", subtype: "success", is_error: false,
            usage: { input_tokens: 1000, output_tokens: 5000 } },
        ];
        const spool = Buffer.from(cliLines.map((line) => JSON.stringify(line) + "\n").join(""));
        let launches = 0, nonce = "", epoch = "", cleans = 0, assetStages = 0;
        const ok = (stdout = "") => ({ stdout, stderrBytes: 0,
          exitCode: 0 as const });
        const exec = { run: async (command: { args: string[] }) => {
          const argv = command.args;
          if (argv[5] === "--read") {
            const offset = Number(argv[7]);
            const chunk = spool.subarray(offset);
            return ok(JSON.stringify({ data: chunk.toString("base64"),
              offset: offset + chunk.length }));
          }
          if (argv[2]?.includes("terminal.json")) return ok(JSON.stringify({
            runNonce: nonce, leaseEpoch: epoch, keeperPid: 101, cliPid: 102,
            reason: "worker_complete", revision: 1 }) + "\n");
          if (argv[2]?.includes("print('clean')")) { cleans++; return ok("clean\n"); }
          if (argv[2]?.includes("sys.argv=[p,*argv]")
            && argv[5]?.startsWith("/tmp/ocv5-289-run-")) {
            launches++;
            nonce = String(argv[argv.indexOf("--proof-dir") + 1]).slice(-24);
            epoch = String(argv[argv.indexOf("--lease-epoch") + 1]);
            return ok("launched\n");
          }
          if (argv[3]?.startsWith("/tmp/ocv5-289-v2-")) {
            assetStages++;
            return ok(Array.from({ length: (argv.length - 3) / 4 },
              (_, index) => argv[5 + index * 4]).join(","));
          }
          if (argv[2]?.includes("print('staged:'+str(len(steps)))")) {
            const steps = JSON.parse(Buffer.from(argv[3]!, "base64").toString()) as unknown[];
            return ok(`staged:${steps.length}\n`);
          }
          return ok(); // owner-scoped private stage; no model process here
        } };
        const journal = new BoxDurableJournal(sameConnection as never);
        const bridge = new BoxTextFetch({ supervisorAsset: Buffer.from("print('supervisor')\n"),
          keeperAsset: Buffer.from("print('keeper')\n"),
          detachedRunnerAsset: Buffer.from("print('runner')\n"),
          registry: new BoxInvocationRegistry({ maxPerUser: 1, maxPerAccount: 1,
            leaseMs: 900_000 }), journal,
          writeMessage: (id, message) => writeBoxReplayMessage(capsuleDir, id, message),
          maxOutputTokensForModel: (model) => model === BOX_API_MODEL ? 128_000 : null,
          resolveTarget: async () => ({ accountId: 20n, exec: exec as never }),
          onUnknown: async () => { throw new Error("DETACHED_OUTCOME_UNKNOWN"); },
        });
        h.deps.boxModel = { fetch: (args) => bridge.fetch(args) };
        const detachedRequest = { ...minBody(BOX_API_MODEL), max_tokens: 8192,
          metadata: { user_id: JSON.stringify({
            session_id: `web-box-detached-${randomUUID()}`,
            oc_turn_key: randomBytes(32).toString("hex") }) } };
        const detachedResponse = await h.run(detachedRequest, headers);
        assert.equal(detachedResponse.statusCode, 200, detachedResponse.bodyText());
        assert.match(detachedResponse.bodyText(), /detached PG answer/);
        assert.equal(launches, 1);
        assert.equal(assetStages, 1, "selfhost fast path stages all three assets once");
        assert.equal(cleans, 1);
        const rows = await client.query<{ request_id: string; ctx: Record<string, unknown> }>(
          `SELECT request_id,ctx FROM request_finalize_journal
            WHERE ctx->>'boxInvocationMode'='text' AND ctx->>'boxLaunchPermit'='true'`);
        assert.equal(rows.rows.length, 1);
        assert.equal(rows.rows[0]?.ctx.boxState, "terminal");
        assert.equal(rows.rows[0]?.ctx.boxRemoteCleanup, "done");
        assert.ok(rows.rows[0]?.ctx.boxReplayMessage);
        const usages = await client.query("SELECT 1 FROM usage_records");
        const ledgers = await client.query("SELECT 1 FROM credit_ledger");
        assert.equal(usages.rowCount, 2, "one debit per authenticated HTTP turn");
        assert.equal(ledgers.rowCount, 2);
      } finally {
        if (oldInstance === undefined) delete process.env.OC_INSTANCE_ID;
        else process.env.OC_INSTANCE_ID = oldInstance;
        await rm(capsuleDir, { recursive: true, force: true });
      }
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
      client.release();
      await pg.end();
    }
  });

  test("Box request without a turn key fails before paid transport", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      const { h, headers } = boxRouteHarness();
      let calls = 0;
      h.deps.boxModel = { async fetch() { calls++; throw new Error("SHOULD_NOT_CALL"); } };
      const res = await h.run(minBody(BOX_API_MODEL), headers);
      assert.notEqual(res.statusCode, 200);
      assert.equal(calls, 0);
      assert.equal(h.pool.queries.filter((query) =>
        query.sql.trim().toUpperCase().startsWith("INSERT INTO REQUEST_FINALIZE_JOURNAL")).length, 0);
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  test("handler preserves Box turn identity internally while stripping it upstream; duplicate fails closed", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      const { h, headers } = boxRouteHarness();
      const turnKey = "a".repeat(64);
      const request = { ...minBody(BOX_API_MODEL), metadata: {
        user_id: JSON.stringify({ session_id: "web-box-identity", oc_turn_key: turnKey }) } };
      const seen = new Set<string>();
      let paidCalls = 0;
      h.deps.boxModel = { async fetch({ uid, canonicalModel, canonicalBody, upstreamModel, init }) {
        assert.equal(canonicalModel, BOX_API_MODEL);
        assert.equal(upstreamModel, "claude-opus-5-5");
        const identity = deriveBoxCallFingerprint(uid, canonicalBody);
        assert.equal(identity.turnKey, turnKey);
        const forwarded = JSON.parse(String(init.body)) as { metadata?: { user_id?: string } };
        assert.ok(!forwarded.metadata?.user_id?.includes("oc_turn_key"),
          "only the internal snapshot may carry the platform turn key");
        if (seen.has(identity.replayFingerprint)) throw new Error("BOX_CALL_AMBIGUOUS");
        seen.add(identity.replayFingerprint);
        paidCalls++;
        return sseResponse(200, makeFullSseChunks());
      } };
      const first = await h.run(request, headers);
      assert.equal(first.statusCode, 200, first.bodyText());
      const second = await h.run(request, headers);
      assert.notEqual(second.statusCode, 200, second.bodyText());
      assert.equal(paidCalls, 1, "same-turn identical request must not start a second model call");
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  test("Box 429/503 failure responses never create usage or silently retry", async () => {
    const old = process.env.OC_BOX_MODEL_API;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      for (const status of [429, 503]) {
        const { h, headers } = boxRouteHarness();
        try {
          let calls = 0;
          h.deps.boxModel = { async fetch() {
            calls++;
            return new Response(JSON.stringify({ error: { type: "overloaded_error",
              message: "synthetic upstream unavailable" } }),
            { status, headers: { "content-type": "application/json" } });
          } };
          const request = { ...minBody(BOX_API_MODEL), metadata: {
            user_id: JSON.stringify({ session_id: `web-box-fault-${status}`,
              oc_turn_key: "a".repeat(64) }) } };
          const response = await h.run(request, headers);
          assert.notEqual(response.statusCode, 200, response.bodyText());
          assert.equal(calls, 1, "one model transport invocation, no hidden retry");
          assert.equal(h.pool.queries.filter((query) => query.sql.trim().toUpperCase()
            .startsWith("INSERT INTO USAGE_RECORDS")).length, 0,
          "failed Box response must not create a usage record");
          assert.equal(h.preCheckSpy.releaseCalls.length, 1,
            "failed Box response must release the precheck reservation");
        } finally { await resetPool(); }
      }
    } finally {
      if (old === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = old;
    }
  });

  test("wrong signed replay identity is rejected before reservation or settle", async () => {
    const { h, headers } = boxRouteHarness();
    let lookups = 0;
    let settled = 0;
    h.deps.boxReplay = { lookup: async (input: { prepared?: { authority: { kind: string };
      rawBoundarySha256: string }; canonicalBody: { model: string } }) => {
      lookups += 1;
      assert.equal(input.prepared?.authority.kind, "legacy_unsigned");
      assert.equal(input.canonicalBody.model, BOX_API_MODEL);
      settled += 1;
      throw new BoxDurableJournalError("BOX_AUTHORITY_REJECTED");
    } } as never;
    const response = await h.run({ ...minBody(BOX_API_MODEL), stream: false, metadata: {
      user_id: JSON.stringify({ session_id: "web-box-auth", oc_turn_key: "ab".repeat(32) }) } },
      headers);
    assert.equal(response.statusCode, 409, response.bodyText());
    assert.match(response.bodyText(), /BOX_AUTHORITY_REJECTED/);
    assert.equal(lookups, 1);
    assert.equal(settled, 1, "lookup itself ran; the handler must stop before a delivery settle");
    assert.equal(h.preCheckSpy.reserveCalls.length, 0);
    assert.equal(h.pool.queries.filter((query) => query.sql.trim().toUpperCase()
      .startsWith("INSERT INTO USAGE_RECORDS")).length, 0);
  });

  test("legal exact replay returns the capsule and does not debit this request", async () => {
    const { h, headers } = boxRouteHarness();
    const replayed = { type: "message", id: "msg_exact", role: "assistant", model: "claude-opus-5-5",
      content: [{ type: "text", text: "kept" }] };
    h.deps.boxReplay = { lookup: async (input: { prepared?: { classification: string } }) => {
      assert.equal(input.prepared?.classification, "fresh");
      return { kind: "ready", identity: {} as never, response: new Response(JSON.stringify(replayed), {
        status: 200, headers: { "content-type": "application/json" } }) };
    } } as never;
    const response = await h.run({ ...minBody(BOX_API_MODEL), stream: false, metadata: {
      user_id: JSON.stringify({ session_id: "web-box-exact", oc_turn_key: "cd".repeat(32) }) } },
      headers);
    assert.equal(response.statusCode, 200, response.bodyText());
    assert.equal(JSON.parse(response.bodyText()).id, "msg_exact");
    assert.equal(h.preCheckSpy.reserveCalls.length, 0);
    assert.equal(h.pool.queries.filter((query) => query.sql.trim().toUpperCase()
      .startsWith("INSERT INTO USAGE_RECORDS")).length, 0);
  });

  // OCV5-377: text beside the current tool results no longer rejects the
  // request; it is admitted (precheck) and runs fresh over the exchange.
  test("unknown current tool text is admitted and launched, never 409", async () => {
    const oldApi = process.env.OC_BOX_MODEL_API;
    const oldBridge = process.env.OC_BOX_TOOL_BRIDGE;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      process.env.OC_BOX_TOOL_BRIDGE = "1";
      const { h, headers } = boxRouteHarness();
      let launches = 0;
      h.deps.boxModel = { toolBridgeReady: true, async fetch() { launches += 1;
        throw new Error("FRESH_LAUNCH_REACHED"); } };
      h.deps.boxReplay = { lookup: async () => ({ kind: "missing" }) } as never;
      const response = await h.run({ ...minBody(BOX_API_MODEL), tools: [{ name: "Read",
        description: "read", input_schema: { type: "object", properties: {} } }],
        messages: [
          { role: "assistant", content: [{ type: "tool_use", id: "toolu_http_unknown",
            name: "Read", input: { file_path: "a.txt" } }] },
          { role: "user", content: [
            { type: "tool_result", tool_use_id: "toolu_http_unknown", content: "ok" },
            { type: "text", text: "please also change the plan" },
          ] },
        ], metadata: { user_id: JSON.stringify({ session_id: "web-box-unknown",
          oc_turn_key: "ef".repeat(32) }) } }, headers);
      assert.notEqual(response.statusCode, 409, response.bodyText());
      assert.doesNotMatch(response.bodyText(), /BOX_TOOL_RESULT_REQUIRES_LIVE_INVOCATION/);
      assert.equal(launches, 1);
      assert.equal(h.preCheckSpy.reserveCalls.length, 1);
    } finally {
      if (oldApi === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = oldApi;
      if (oldBridge === undefined) delete process.env.OC_BOX_TOOL_BRIDGE;
      else process.env.OC_BOX_TOOL_BRIDGE = oldBridge;
    }
  });

  test("continuation conflict is 409 from core and does not insert usage", async () => {
    const oldApi = process.env.OC_BOX_MODEL_API;
    const oldBridge = process.env.OC_BOX_TOOL_BRIDGE;
    try {
      process.env.OC_BOX_MODEL_API = "1";
      process.env.OC_BOX_TOOL_BRIDGE = "1";
      const { h, headers } = boxRouteHarness();
      const turn = "a".repeat(64);
      const request = { ...minBody(BOX_API_MODEL), max_tokens: 128, tools: [{ name: "Read",
        description: "read", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }],
        messages: [
          { role: "user", content: "look" },
          { role: "assistant", content: [{ type: "tool_use", id: "toolu_http_claim", name: "Read",
            input: { file_path: "a.txt" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_http_claim",
            content: "ok" }] },
        ], metadata: { user_id: JSON.stringify({ session_id: "web-box-claim", oc_turn_key: turn }) } };
      h.deps.boxReplay = { lookup: async () => ({ kind: "missing" }) } as never;
      h.deps.boxModel = { toolBridgeReady: true, fetch: async (args: { prepared?: ReturnType<
        typeof prepareBoxContinuation> }) => {
        assert.equal(args.prepared?.classification, "continuation_candidate");
        assert.ok(args.prepared?.catalog);
        assert.equal(args.prepared?.toolIds[0], "toolu_http_claim");
        throw new BoxContinuationDecisionError("in_progress_or_unknown", "BOX_RESUME_IN_PROGRESS");
      } };
      const response = await h.run(request, headers);
      assert.equal(response.statusCode, 409, response.bodyText());
      assert.match(response.bodyText(), /BOX_RESUME_IN_PROGRESS/);
      assert.equal(h.pool.queries.filter((query) => query.sql.trim().toUpperCase()
        .startsWith("INSERT INTO USAGE_RECORDS")).length, 0);
    } finally {
      if (oldApi === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = oldApi;
      if (oldBridge === undefined) delete process.env.OC_BOX_TOOL_BRIDGE;
      else process.env.OC_BOX_TOOL_BRIDGE = oldBridge;
    }
  });

  test("two HTTP requests race one handoff through the proxy and publish once", { timeout: 30_000 }, async () => {
    const oldApi = process.env.OC_BOX_MODEL_API;
    const oldBridge = process.env.OC_BOX_TOOL_BRIDGE;
    const db = "postgres://test:test@127.0.0.1:55432/openclaude_test";
    const admin = new PgPool({ connectionString: db, max: 1 });
    const raw = new PgPool({ connectionString: db, max: 4 });
    const schema = `ocv5_294_http_${randomBytes(3).toString("hex")}`;
    const nonce = randomBytes(12).toString("hex");
    const runDir = `/tmp/ocv5-289-run-${nonce}`;
    const client = await admin.connect();
    let dropped = false;
    try {
      assert.match(db, /^postgres:\/\/test:test@127\.0\.0\.1:55432\/openclaude_test$/);
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`CREATE TABLE ${schema}.request_finalize_journal (
        request_id text PRIMARY KEY, user_id bigint NOT NULL, container_id bigint,
        state text NOT NULL, ctx jsonb NOT NULL, precheck_credits bigint,
        dispatch_id text, attempt_no integer, updated_at timestamptz NOT NULL DEFAULT now(),
        error_msg text, failure_code text, final_credits bigint, ledger_id bigint, usage_id bigint)`);
      await client.query(`CREATE TABLE ${schema}.usage_records (
        id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        request_id text NOT NULL, user_id bigint NOT NULL,
        cost_credits bigint NOT NULL DEFAULT 0, status text)`);
      await client.query(`CREATE TABLE ${schema}.credit_ledger (
        id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        user_id bigint, delta bigint, reason text, ref_type text, ref_id text)`);
      await client.query(`CREATE TABLE ${schema}.users (
        id bigint PRIMARY KEY, credits bigint NOT NULL)`);
      await client.query(`CREATE TABLE ${schema}.user_subscriptions (
        user_id bigint, status text, period_credits bigint, period_end timestamptz)`);
      await client.query(`CREATE TABLE ${schema}.org_memberships (
        org_id bigint, user_id bigint, status text, billing_enabled boolean)`);
      await client.query(`CREATE TABLE ${schema}.orgs (
        id bigint, credits bigint, status text)`);
      await client.query(`CREATE TABLE ${schema}.org_subscriptions (
        org_id bigint, status text, period_credits bigint, period_end timestamptz)`);
      await client.query(`CREATE TABLE ${schema}.turn_upstream_performance (
        request_id text PRIMARY KEY, user_id bigint, dispatch_id text, model text,
        ttft_ms integer, stream_ms integer, outcome text,
        control_plane_release text, control_plane_commit text, observed_at timestamptz)`);
      await client.query(`INSERT INTO ${schema}.users(id, credits) VALUES ($1, 1000000)`,
        [FIXED_USER_ID]);
      await client.query(`SET search_path TO ${schema}`);
      const located = await client.query<{ name: string; nspname: string }>(
        `SELECT c.relname AS name, n.nspname FROM pg_class c
           JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE c.oid IN (to_regclass('request_finalize_journal'),
            to_regclass('usage_records'), to_regclass('credit_ledger'),
            to_regclass('users'), to_regclass('user_subscriptions'),
            to_regclass('org_memberships'), to_regclass('orgs'),
            to_regclass('org_subscriptions'))
          ORDER BY 1`);
      assert.deepEqual(located.rows.map((row) => row.name), [
        "credit_ledger", "org_memberships", "org_subscriptions", "orgs",
        "request_finalize_journal", "usage_records", "user_subscriptions", "users"]);
      assert.ok(located.rows.every((row) => row.nspname === schema));
      const turn = randomBytes(32).toString("hex");
      const session = `http-race-${nonce.slice(0, 8)}`;
      const toolId = "toolu_http_race";
      const requestBody = { ...minBody(BOX_API_MODEL), model: BOX_API_MODEL, max_tokens: 128,
        tools: [{ name: "Read", description: "read",
          input_schema: { type: "object", properties: { file_path: { type: "string" } } } }],
        messages: [
          { role: "user", content: "look" },
          { role: "assistant", content: [{ type: "tool_use", id: toolId, name: "Read",
            input: { file_path: "a.txt" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "bytes" }] },
        ],
        metadata: { user_id: JSON.stringify({ session_id: session, oc_turn_key: turn }) } };
      const catalog = compileBoxToolCatalog(requestBody.tools);
      const assistant = [{ type: "tool_use", id: toolId, name: "Read", input: { file_path: "a.txt" } }];
      const pricing = { v: 1, modelId: BOX_API_MODEL, displayName: "Box", inputPerMtok: "1",
        outputPerMtok: "1", cacheReadPerMtok: "1", cacheWritePerMtok: "1", multiplier: "1" };
      const billing = { v: 1, sessionId: session, mode: "chat", parentSessionId: null,
        delegateAgentId: null, turnKey: turn, parentTurnKey: null, authority: null,
        dispatchId: null, attemptNo: null, verificationSponsorship: null, apiKeyId: null };
      await client.query(`INSERT INTO request_finalize_journal
        (request_id,user_id,state,ctx) VALUES ($1,$2,'committed',$3::jsonb)`, [
        `own-${nonce.slice(0, 8)}`, String(FIXED_USER_ID), JSON.stringify({
          model: BOX_API_MODEL, boxInvocationRecovery: "v1", boxInvocationMode: "detached_tool",
          boxAccountId: "20", boxRunNonce: nonce, boxLeaseEpoch: "b".repeat(32),
          boxContextHash: deriveBoxContextHash(requestBody, true),
          boxHandoffRevision: "rev-http", boxState: "handoff", boxSessionId: session, boxTurnKey: turn,
          boxToolHandoff: { version: 1, roundNo: 1, messageId: `msg_${nonce.slice(0, 8)}`,
            assistantContentHash: hashBoxAssistantContent(assistant),
            assistantNoCallerHash: hashBoxAssistantNoCallerContent(assistant),
            assistantEchoHash: hashBoxAssistantEchoContent(assistant),
            spoolOffset: 8, detachedRunnerHash: "c".repeat(64), catalogHash: catalog.bindingSha256,
            toolUses: [{ id: toolId, boxName: "mcp__ocbridge__t0", clientName: "Read",
              inputHash: hashBoxToolInput({ file_path: "a.txt" }) }],
            verifiedPendingToolUseIds: [toolId],
            usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } },
          billingPricing: pricing, boxBillingContext: billing,
          boxNativeSessionId: "12345678-1234-4123-8123-123456789abc",
          boxNativeCliCwd: runDir })]);
      const wrapped = { connect: async () => {
        const held = await raw.connect();
        await held.query(`SET search_path TO ${schema}`);
        const seen = await held.query<{ nspname: string }>(
          `SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE c.oid = to_regclass('request_finalize_journal')`);
        if (seen.rows[0]?.nspname !== schema) { held.release(); throw new Error("BOX_TEST_SCHEMA_LEAK"); }
        return { query: held.query.bind(held), release: () => held.release() };
      }, query: async (sql: string, params?: unknown[]) => {
        const held = await raw.connect();
        try {
          await held.query(`SET search_path TO ${schema}`);
          return await held.query(sql, params);
        } finally { held.release(); }
      }, async end() {} } as unknown as Pool;
      const journal = new BoxDurableJournal(wrapped);
      let releaseHold!: () => void;
      const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
      let held = false;
      journal.resumeLookupBarrier = async () => {
        if (held) return;
        held = true;
        await hold;
      };
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      writeFileSync(`${runDir}/pending.${toolId}.json`, JSON.stringify({
        version: 1, modelToolUseId: toolId, mcpRequestId: 1, name: "t0",
        arguments: { file_path: "a.txt" } }), { mode: 0o600 });
      let finishes = 0;
      const fetchBox = new BoxToolFetch({
        supervisorAsset: Buffer.alloc(0), keeperAsset: Buffer.alloc(0),
        virtualMcpAsset: Buffer.alloc(0), detachedRunnerAsset: Buffer.alloc(0),
        journal, maxOutputTokensForModel: () => 128,
        resolveTarget: async () => ({ accountId: 20n, exec: { run: async (request: {
          command: string; args: string[]; cwd: string; environment?: Record<string, string> }) => {
          if (request.command !== "/usr/bin/python3" || request.args[0] !== "-I") {
            throw new Error("BOX_TEST_EXEC_NOT_PYTHON");
          }
          const ran = spawnSync(request.command, request.args, { cwd: request.cwd,
            env: { ...process.env, ...request.environment }, encoding: "utf8", timeout: 5000 });
          if (ran.status !== 0) throw new Error(ran.stderr || "python plan failed");
          if (request.args.some((arg) => arg.includes("os.link("))) finishes += 1;
          return { stdout: ran.stdout ?? "", stderrBytes: Buffer.byteLength(ran.stderr ?? ""),
            exitCode: 0 as const };
        } } }) as never,
        onUnknown: async () => { throw new Error("owner must not be marked unknown"); },
        runContinuation: async () => ({ kind: "tool_handoff" as const, spoolOffset: 8 }),
      });
      process.env.OC_BOX_MODEL_API = "1";
      process.env.OC_BOX_TOOL_BRIDGE = "1";
      const { h, headers } = boxRouteHarness();
      await resetPool();
      h.deps.pgPool = wrapped;
      setPoolOverride(wrapped);
      h.deps.boxReplay = { lookup: async () => ({ kind: "missing" }) } as never;
      h.deps.boxModel = { toolBridgeReady: true, fetch: (args) => fetchBox.fetch(args) };
      const one = h.run(requestBody, { ...headers, "x-request-id": `httpA${nonce.slice(0, 8)}` });
      const two = h.run(requestBody, { ...headers, "x-request-id": `httpB${nonce.slice(0, 8)}` });
      const started = Date.now();
      while (!held && Date.now() - started < 8000) await new Promise((r) => setTimeout(r, 15));
      assert.equal(held, true, "first claim reached the post-lookup barrier");
      releaseHold();
      const [left, right] = await Promise.all([one, two]);
      const statuses = [left.statusCode, right.statusCode].sort();
      assert.equal(statuses.filter((code) => code === 200).length, 1, `${left.bodyText()}\n${right.bodyText()}`);
      assert.equal(statuses.filter((code) => code !== 200).length, 1);
      assert.equal(finishes, 1, "the plan's os.link write runs once; a second dispatch is red");
      assert.deepEqual(readdirSync(runDir).filter((name) => name.startsWith("result.")),
        [`result.${toolId}.json`]);
      const published = JSON.parse(readFileSync(`${runDir}/result.${toolId}.json`, "utf8")) as {
        modelToolUseId: string; content: Array<{ type: string; text: string }>; isError: boolean };
      assert.equal(published.modelToolUseId, toolId);
      assert.equal(published.isError, false);
      assert.equal(published.content[0]?.text, "bytes");
      const contentHash = createHash("sha256").update(JSON.stringify({
        content: published.content, isError: false })).digest("hex");
      const echo = new BoxToolResultEcho([{ modelToolUseId: toolId, contentHash, isError: false }]);
      echo.accept({ type: "user", message: { role: "user", content: [{
        type: "tool_result", tool_use_id: toolId, content: "bytes" }] } });
      echo.assertComplete();
      const loser = left.statusCode === 200 ? right : left;
      assert.match(loser.bodyText(), /BOX_CALL_AMBIGUOUS|BOX_RESUME_IN_PROGRESS/);
      const owner = await client.query<{ state: string }>(
        "SELECT ctx->>'boxState' AS state FROM request_finalize_journal WHERE request_id=$1",
        [`own-${nonce.slice(0, 8)}`]);
      assert.equal(owner.rows[0]?.state, "resuming");
      assert.notEqual(owner.rows[0]?.state, "unknown");
    } finally {
      rmSync(runDir, { recursive: true, force: true });
      const droppedResult = await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch((error: unknown) => error);
      dropped = !(droppedResult instanceof Error);
      if (!dropped) throw droppedResult;
      const gone = await client.query<{ rel: string | null }>(
        "SELECT to_regclass($1)::text AS rel", [`${schema}.request_finalize_journal`]);
      assert.equal(gone.rows[0]?.rel ?? null, null);
      client.release();
      await admin.end();
      await raw.end();
      if (oldApi === undefined) delete process.env.OC_BOX_MODEL_API;
      else process.env.OC_BOX_MODEL_API = oldApi;
      if (oldBridge === undefined) delete process.env.OC_BOX_TOOL_BRIDGE;
      else process.env.OC_BOX_TOOL_BRIDGE = oldBridge;
    }
  });

  test("real replay identity rejects before settle and consumes one committed capsule", { timeout: 30_000 }, async () => {
    const db = "postgres://test:test@127.0.0.1:55432/openclaude_test";
    assert.match(db, /^postgres:\/\/test:test@127\.0\.0\.1:55432\/openclaude_test$/);
    const pool = new PgPool({ connectionString: db, max: 1 });
    const client = await pool.connect();
    const capsuleDir = await mkdtemp(join(tmpdir(), "ocv5-294-replay-"));
    try {
      const where = await client.query<{ db: string; port: number }>(
        "SELECT current_database() AS db, inet_server_port() AS port");
      assert.equal(where.rows[0]?.db, "openclaude_test");
      assert.equal(Number(where.rows[0]?.port), 55432);
      await client.query(readFileSync(new URL("../billing/boxBillingRecoveryTempSchema.sql", import.meta.url), "utf8"));
      await client.query("CREATE TEMP SEQUENCE box_294_usage_id_seq");
      await client.query("ALTER TABLE pg_temp.usage_records ALTER COLUMN id SET DEFAULT nextval('pg_temp.box_294_usage_id_seq'::regclass)");
      await client.query("CREATE TEMP SEQUENCE box_294_ledger_id_seq");
      await client.query("ALTER TABLE pg_temp.credit_ledger ALTER COLUMN id SET DEFAULT nextval('pg_temp.box_294_ledger_id_seq'::regclass)");
      const shadow = await client.query<{ only_temp: boolean }>(`SELECT
        'request_finalize_journal'::regclass='pg_temp.request_finalize_journal'::regclass
        AND 'usage_records'::regclass='pg_temp.usage_records'::regclass
        AND 'users'::regclass='pg_temp.users'::regclass
        AND 'credit_ledger'::regclass='pg_temp.credit_ledger'::regclass
        AND 'org_memberships'::regclass='pg_temp.org_memberships'::regclass AS only_temp`);
      assert.equal(shadow.rows[0]?.only_temp, true);
      const same = { connect: async () => ({ query: client.query.bind(client), release() {} }),
        query: client.query.bind(client) } as unknown as Pool;
      const journal = new BoxDurableJournal(same);
      const uid = BigInt(FIXED_USER_ID);
      await client.query(`INSERT INTO users(id,email,password_hash,credits)
        VALUES ($1,$2,'temp-only',1000)`,
        [uid.toString(), `replay-${randomBytes(4).toString("hex")}@example.invalid`]);
      const turnA = "ab".repeat(16);
      const turnB = "cd".repeat(16);
      const nonce = "e".repeat(24);
      const epoch = "f".repeat(32);
      const usageCount = async () => Number((await client.query<{ n: string }>(
        "SELECT COUNT(*)::text AS n FROM usage_records")).rows[0]?.n ?? "0");
      const ledgerCount = async () => Number((await client.query<{ n: string }>(
        "SELECT COUNT(*)::text AS n FROM credit_ledger")).rows[0]?.n ?? "0");
      function replayBody(session: string, turn: string): Record<string, unknown> {
        return { ...minBody(BOX_API_MODEL), stream: false, max_tokens: 128,
          messages: [{ role: "user", content: `hi ${session}` }],
          metadata: { user_id: JSON.stringify({ session_id: session, oc_turn_key: turn }) } };
      }
      async function seed(id: string, session: string, turn: string,
        authority: { authorityKind: string; authorityTurnId: string } | null) {
        const body = replayBody(session, turn);
        const prepared = prepareBoxContinuation({ uid, canonicalModel: BOX_API_MODEL,
          rawBody: body as never,
          authorityKind: authority?.authorityKind ?? "local_catalog",
          authorityTurnId: authority?.authorityTurnId ?? null });
        await client.query(`INSERT INTO request_finalize_journal
          (request_id,user_id,state,ctx,precheck_credits)
          VALUES ($1,$2,'committed',$3::jsonb,0)`, [id, uid.toString(), JSON.stringify({
          model: BOX_API_MODEL, ...(authority ?? {}),
          boxInvocationRecovery: "v1", boxInvocationMode: "text", boxAccountId: "20",
          boxRunNonce: nonce, boxLeaseEpoch: epoch, boxState: "terminal",
          boxSessionId: session, boxTurnKey: turn, boxRoundNo: 1,
          boxReplayFingerprint: prepared.fingerprint?.replayFingerprint,
          boxFallbackAlias: prepared.fallbackAlias })]);
        return { body, prepared };
      }
      const before = await usageCount();
      let settleCalls = 0;
      const mismatch = await seed("id-mismatch", "sess-mismatch", "11".repeat(32),
        { authorityKind: "bridge_signed", authorityTurnId: turnB });
      const signedPrepared = prepareBoxContinuation({ uid, canonicalModel: BOX_API_MODEL,
        rawBody: mismatch.body as never, authorityKind: "bridge_signed", authorityTurnId: turnA });
      await assert.rejects(() => journal.findReplayIdentity({ uid, canonicalModel: BOX_API_MODEL,
        canonicalBody: mismatch.body as never, prepared: signedPrepared,
        trustedAuthority: signedPrepared.authority }),
      (error: unknown) => error instanceof BoxDurableJournalError
        && error.code === "BOX_AUTHORITY_REJECTED");
      const oneSided = await seed("id-oneside", "sess-oneside", "22".repeat(32), null);
      const signedOnly = prepareBoxContinuation({ uid, canonicalModel: BOX_API_MODEL,
        rawBody: oneSided.body as never, authorityKind: "bridge_signed", authorityTurnId: turnA });
      await assert.rejects(() => findCompletedBoxReplay({ uid, canonicalModel: BOX_API_MODEL,
        canonicalBody: oneSided.body as never, upstreamModel: "claude-opus-5-5",
        prepared: signedOnly, trustedAuthority: signedOnly.authority },
      { journal, readMessage: async () => { throw new Error("observer must not run"); } }),
      (error: unknown) => error instanceof BoxDurableJournalError
        && error.code === "BOX_AUTHORITY_REJECTED");
      const malformed = await seed("id-malformed", "sess-malformed", "33".repeat(32),
        { authorityKind: "bridge_signed", authorityTurnId: "short" });
      await assert.rejects(() => journal.findReplayIdentity({ uid, canonicalModel: BOX_API_MODEL,
        canonicalBody: malformed.body as never, prepared: malformed.prepared,
        trustedAuthority: malformed.prepared.authority }),
      (error: unknown) => error instanceof BoxDurableJournalError
        && error.code === "BOX_AUTHORITY_MALFORMED");
      const legacy = await seed("id-legacy", "sess-legacy", "44".repeat(32), null);
      const legacyHit = await findCompletedBoxReplay({ uid, canonicalModel: BOX_API_MODEL,
        canonicalBody: legacy.body as never, upstreamModel: "claude-opus-5-5",
        prepared: legacy.prepared, trustedAuthority: legacy.prepared.authority },
      { journal, readMessage: async () => { throw new Error("legacy positive has no capsule yet"); } });
      assert.equal(legacyHit.kind, "pending");
      if (legacyHit.kind === "pending") assert.equal(legacyHit.identity.requestId, "id-legacy");
      assert.equal(settleCalls, 0);
      assert.equal(await usageCount(), before, "identity rejection must not settle");

      const httpSession = "sess-http-side";
      const httpTurn = "55".repeat(32);
      const httpBody = replayBody(httpSession, httpTurn);
      const httpPrepared = prepareBoxContinuation({ uid, canonicalModel: BOX_API_MODEL,
        rawBody: httpBody as never, authorityKind: "local_catalog", authorityTurnId: null });
      await client.query(`INSERT INTO request_finalize_journal
        (request_id,user_id,state,ctx,precheck_credits) VALUES ($1,$2,'committed',$3::jsonb,0)`,
      ["id-http-side", uid.toString(), JSON.stringify({
        model: BOX_API_MODEL, authorityKind: "bridge_signed", authorityTurnId: turnA,
        boxInvocationRecovery: "v1", boxInvocationMode: "text", boxAccountId: "20",
        boxRunNonce: nonce, boxLeaseEpoch: epoch, boxState: "terminal",
        boxSessionId: httpSession, boxTurnKey: httpTurn, boxRoundNo: 1,
        boxReplayFingerprint: httpPrepared.fingerprint?.replayFingerprint,
        boxFallbackAlias: httpPrepared.fallbackAlias })]);
      await resetPool();
      const { h, headers } = boxRouteHarness();
      h.deps.boxReplay = { lookup: (input: Parameters<typeof findCompletedBoxReplay>[0]) =>
        findCompletedBoxReplay(input, { journal, readMessage: async () => {
          throw new Error("observer must not run");
        } }) } as never;
      const rejected = await h.run(httpBody, headers);
      assert.equal(rejected.statusCode, 409, rejected.bodyText());
      assert.match(rejected.bodyText(), /BOX_AUTHORITY_REJECTED/);
      assert.equal(h.preCheckSpy.reserveCalls.length, 0);
      assert.equal(await usageCount(), before);

      // A settled worker failure survives cleanup as a failure, not NOT_FOUND.
      // The real PG identity/proof reader and HTTP handler are both exercised.
      const failed = await seed("id-failed", "sess-failed", "77".repeat(32), null);
      const failedProof = { runNonce: nonce, leaseEpoch: epoch, keeperPid: 101, cliPid: 102,
        reason: "worker_failed", revision: 2, workerExitCode: 1 };
      await client.query(`UPDATE request_finalize_journal SET state='aborted',final_credits=0,
        ctx=ctx || $2::jsonb WHERE request_id=$1`, ["id-failed", JSON.stringify({
        boxState: "failed_stopped", boxStopOutcome: "failed", boxTerminalProof: failedProof,
        boxRemoteCleanup: "done" })]);
      const failureInput = { uid, canonicalModel: BOX_API_MODEL, canonicalBody: failed.body as never,
        prepared: failed.prepared, trustedAuthority: failed.prepared.authority };
      assert.equal(await journal.findReplayIdentity(failureInput), null,
        "existing replay exclusion is unchanged");
      assert.equal((await journal.findSettledFailure(failureInput))?.requestId, "id-failed");
      assert.equal(await journal.findSettledFailure({ ...failureInput,
        canonicalBody: { ...failed.body, stream: true } as never, prepared: undefined }), null);
      assert.equal(await journal.findSettledFailure({ ...failureInput, uid: uid + 1n,
        prepared: undefined, trustedAuthority: undefined }), null);
      assert.equal(await journal.findSettledFailure({ ...failureInput,
        canonicalBody: { ...failed.body, messages: [{ role: "user", content: "different" }] } as never,
        prepared: undefined, trustedAuthority: undefined }), null);
      const signedFailure = prepareBoxContinuation({ uid, canonicalModel: BOX_API_MODEL,
        rawBody: failed.body as never, authorityKind: "bridge_signed", authorityTurnId: turnA });
      await assert.rejects(() => journal.findSettledFailure({ ...failureInput,
        prepared: signedFailure, trustedAuthority: signedFailure.authority }), /BOX_AUTHORITY_REJECTED/);
      for (const poison of [{ boxTerminalProof: { ...failedProof, runNonce: "0".repeat(24) } },
        { boxTerminalProof: null }, { boxOwnerRequestId: "id-failed" },
        { boxOwnerRequestId: "missing-parent" }, { boxRoundNo: 2 }]) {
        await client.query(`UPDATE request_finalize_journal SET ctx=ctx || $2::jsonb WHERE request_id=$1`,
          ["id-failed", JSON.stringify(poison)]);
        await assert.rejects(() => journal.findSettledFailure(failureInput), /BOX_REPLAY_EVIDENCE_INVALID/);
        await client.query(`UPDATE request_finalize_journal SET ctx=(ctx-'boxOwnerRequestId') || $2::jsonb
          WHERE request_id=$1`, ["id-failed", JSON.stringify({ boxTerminalProof: failedProof, boxRoundNo: 1 })]);
      }
      await client.query(`INSERT INTO request_finalize_journal(request_id,user_id,state,ctx,precheck_credits)
        SELECT 'id-failed-duplicate',user_id,state,ctx,0 FROM request_finalize_journal WHERE request_id='id-failed'`);
      await assert.rejects(() => journal.findSettledFailure(failureInput), /BOX_CALL_AMBIGUOUS/);
      await client.query("DELETE FROM request_finalize_journal WHERE request_id='id-failed-duplicate'");
      await resetPool();
      const { h: failedH, headers: failedHeaders } = boxRouteHarness();
      let failureLaunches = 0;
      failedH.deps.boxModel = { async fetch() { failureLaunches++;
        throw new Error("failure fallback must not launch"); } };
      failedH.deps.boxReplay = { lookup: (input: Parameters<typeof findCompletedBoxReplay>[0]) =>
        findCompletedBoxReplay(input, { journal, readMessage: async () => {
          throw new Error("failure must not read capsule"); },
        readFailureDiagnosticId: async (id) => { assert.equal(id.requestId, "id-failed");
          return "bdiag_" + "a".repeat(24); } }) };
      const usageBeforeFailure = await usageCount(), ledgerBeforeFailure = await ledgerCount();
      for (const fallbackBody of [failed.body, Object.fromEntries(Object.entries(failed.body)
        .filter(([key]) => key !== "stream"))]) {
        const response = await failedH.run(fallbackBody, failedHeaders);
        assert.equal(response.statusCode, 409, response.bodyText());
        const payload = JSON.parse(response.bodyText());
        assert.equal(payload.error.code, "BOX_REPLAY_FAILED");
        assert.equal(payload.error.diagnosticId, "bdiag_" + "a".repeat(24));
        assert.ok(!response.bodyText().includes("id-failed"));
        assert.ok(!response.bodyText().includes(nonce));
      }
      assert.equal(failureLaunches, 0);
      assert.equal(failedH.preCheckSpy.reserveCalls.length, 0);
      assert.equal(failedH.pool.queries.filter((query) => /INSERT INTO (REQUEST_FINALIZE_JOURNAL|USAGE_RECORDS)/
        .test(query.sql.trim().toUpperCase())).length, 0);
      assert.equal(await usageCount(), usageBeforeFailure);
      assert.equal(await ledgerCount(), ledgerBeforeFailure);

      const legalSession = "sess-legal";
      const legalTurn = "66".repeat(32);
      const legalBody = replayBody(legalSession, legalTurn);
      const legalPrepared = prepareBoxContinuation({ uid, canonicalModel: BOX_API_MODEL,
        rawBody: legalBody as never, authorityKind: "local_catalog", authorityTurnId: null });
      const legalId = "id-legal";
      const message = { type: "message", id: "msg_exact_replay", role: "assistant",
        model: "claude-opus-5-5", content: [{ type: "text", text: "kept" }],
        stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 3 } };
      const pointer = await writeBoxReplayMessage(capsuleDir, {
        uid: uid.toString(), requestId: legalId, runNonce: nonce, leaseEpoch: epoch, roundNo: 1,
      }, message);
      await client.query(`INSERT INTO request_finalize_journal
        (request_id,user_id,state,ctx,precheck_credits,updated_at)
        VALUES ($1,$2,'inflight',$3::jsonb,0,NOW()-INTERVAL '10 minutes')`,
      [legalId, uid.toString(), JSON.stringify({
        model: BOX_API_MODEL,
        boxInvocationRecovery: "v1", boxInvocationMode: "text", boxAccountId: "20",
        boxRunNonce: nonce, boxLeaseEpoch: epoch, boxState: "terminal",
        boxSessionId: legalSession, boxTurnKey: legalTurn, boxRoundNo: 1,
        boxReplayFingerprint: legalPrepared.fingerprint?.replayFingerprint,
        boxFallbackAlias: legalPrepared.fallbackAlias,
        boxReplayRequired: true, boxReplayMessage: pointer,
        boxTerminalProof: { runNonce: nonce, leaseEpoch: epoch, keeperPid: 101, cliPid: 102,
          reason: "worker_complete", revision: 1 },
        boxUsage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
        billingPricing: { v: 1, modelId: BOX_API_MODEL, displayName: "Opus",
          inputPerMtok: "100000000", outputPerMtok: "100000000",
          cacheReadPerMtok: "100000000", cacheWritePerMtok: "100000000", multiplier: "1" },
        boxBillingContext: { v: 1, sessionId: legalSession, mode: "chat", parentSessionId: null,
          delegateAgentId: null, turnKey: legalTurn, parentTurnKey: null, authority: null,
          dispatchId: null, attemptNo: null, verificationSponsorship: null, apiKeyId: null },
      })]);
      assert.equal(await recoverBoxBillingRequest(same, legalId, uid), "settled");
      const settledUsage = await usageCount();
      const settledLedger = await ledgerCount();
      assert.equal(settledUsage, before + 1);
      assert.ok(settledLedger >= 1);
      settleCalls += 1;
      assert.equal(await settleBoxReplayBeforeDelivery(same, { uid, pointer }), true);
      assert.equal(await usageCount(), settledUsage);
      assert.equal(await ledgerCount(), settledLedger);
      const retryId = "retryLegal01";
      await resetPool();
      const { h: legalH, headers: legalHeaders } = boxRouteHarness();
      legalH.deps.boxReplay = { lookup: (input: Parameters<typeof findCompletedBoxReplay>[0]) =>
        findCompletedBoxReplay(input, { journal,
          readMessage: (stored) => readBoxReplayMessage(capsuleDir, stored) }) } as never;
      const delivered = await legalH.run(legalBody, { ...legalHeaders, "x-request-id": retryId });
      assert.equal(delivered.statusCode, 200, delivered.bodyText());
      assert.equal(JSON.parse(delivered.bodyText()).id, "msg_exact_replay");
      assert.equal(legalH.preCheckSpy.reserveCalls.length, 0);
      assert.equal(legalH.pool.queries.filter((query) => query.sql.trim().toUpperCase()
        .startsWith("INSERT INTO REQUEST_FINALIZE_JOURNAL")).length, 0);
      assert.equal(legalH.pool.queries.filter((query) => query.sql.trim().toUpperCase()
        .startsWith("INSERT INTO USAGE_RECORDS")).length, 0);
      const retryUsage = await client.query<{ n: string }>(
        "SELECT COUNT(*)::text AS n FROM usage_records WHERE request_id=$1", [retryId]);
      assert.equal(retryUsage.rows[0]?.n, "0");
      assert.equal(await usageCount(), settledUsage);
      assert.equal(await ledgerCount(), settledLedger);
      assert.equal(settleCalls, 1);
    } finally {
      client.release();
      await pool.end();
      await rm(capsuleDir, { recursive: true, force: true });
    }
  });
});

/** sendJsonError 输出 `{error: {code, message}}` —— body.error.code 才是 code。 */
function readErrCode(res: MockRes): string | undefined {
  const j = res.bodyJson() as { error?: { code?: string } };
  return j.error?.code;
}

// 一个最小可用 body(默认非 deepseek)
function minBody(modelOverride?: string): Record<string, unknown> {
  return {
    model: modelOverride ?? "claude-sonnet-4-6",
    max_tokens: 100,
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  };
}

async function primeProviderGate(rows: Array<Record<string, unknown>>): Promise<void> {
  _resetGateForTest();
  await getDegradedProviders(Date.now(), {
    async query() {
      return { rows, rowCount: rows.length } as unknown as QueryResult;
    },
  });
}

// ─── 不变量 (1):Release ownership 4 阶段 ─────────────────────────────────

describe("invariant 1 — release ownership 4 阶段铁律", () => {
  // (a) pick 失败 → 仅 releasePreCheck;无 scheduler.release
  test("(a) scheduler.pick 抛 AccountPoolBusy → 仅 releasePreCheck,不 scheduler.release", async () => {
    const h = buildHarness();
    const { AccountPoolBusyError } = await import("../account-pool/scheduler.js");
    h.schedulerSpy.setPickError(new AccountPoolBusyError("all busy"));

    const res = await h.run(minBody());
    assert.equal(res.statusCode, 429, "pool busy → 429");
    assert.equal(
      h.schedulerSpy.releaseCalls.length,
      0,
      "stage (a): 不应调用 scheduler.release",
    );
    assert.equal(
      h.preCheckSpy.releaseCalls.length,
      1,
      "stage (a): 应释放 preCheck 1 次",
    );
    assert.equal(h.preCheckSpy.releaseCalls[0]!.userId, String(FIXED_USER_ID));
    // 在 pick 之前已 reserve 过一次(invariant 5 已锁顺序;这里只是确认 release args 对齐)
    assert.equal(h.preCheckSpy.reserveCalls.length, 1);
  });

  // (a2) pick throws an error nothing classifies → the outer finally releases the reservation (it
  // used to wait for the TTL); scheduler.release still not called (no session yet).
  test("(a2) scheduler.pick 抛未分类异常 → 预留仍释放 1 次,不 scheduler.release", async () => {
    const h = buildHarness();
    h.schedulerSpy.setPickError(new Error("unclassified pick failure"));
    await h.run(minBody()).catch(() => undefined);
    assert.equal(h.preCheckSpy.reserveCalls.length, 1);
    assert.equal(h.preCheckSpy.releaseCalls.length, 1, "stage (a2): 应释放 preCheck 1 次");
    assert.equal(h.schedulerSpy.releaseCalls.length, 0, "stage (a2): 不应调用 scheduler.release");
  });

  // (b1) refresh RefreshError(account_not_found) → kind="failure"
  // 触发方式:expires_at 已过期 + refreshDeps 配置好,但 fakePool 没有 claudeAccount
  // → getTokenForUse 返 null → RefreshError("account_not_found")
  test("(b1) refresh 失败 RefreshError(account_not_found, 非 transient) → scheduler.release({failure}) + releasePreCheck + 502", async () => {
    const h = buildHarness({
      // 不注入 claudeAccount → SELECT a.id 返空 → RefreshError("account_not_found")
      pickSpec: { expires_at: new Date(0) }, // 强制 shouldRefresh=true
      refreshHttpPost: async () => {
        // 永远不会被调用 — getTokenForUse 先返 null 抛 account_not_found
        throw new Error("http should not be called");
      },
    });
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 502, "refresh fail → 502");
    assert.equal(readErrCode(res), "UPSTREAM_AUTH_REFRESH_FAILED");
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(
      h.schedulerSpy.releaseCalls[0]!.result.kind,
      "failure",
      "account_not_found 不是 network_transient → kind=failure(扣健康分)",
    );
    assert.equal(
      h.schedulerSpy.releaseCalls[0]!.account_id,
      FIXED_ACCOUNT_ID,
      "release 必须带 pick.account_id",
    );
    assert.equal(h.preCheckSpy.releaseCalls.length, 1);
    assert.deepEqual(h.releaseOrder, ["scheduler", "preCheck"], "(b1) 顺序锁");
    // MINOR 1:把 "code 分类" 从 grep 升格为 test 级断言
    const refreshFail = h.logEvents.find(
      (e) => e["msg"] === "proxy_refresh_failed",
    );
    assert.ok(refreshFail, "(b1) 必须发 proxy_refresh_failed 日志");
    assert.equal(
      refreshFail!["code"],
      "account_not_found",
      "(b1) 日志 code=account_not_found(对应 getTokenForUse 返 null)",
    );
    assert.equal(refreshFail!["transient"], false, "(b1) account_not_found 不算 transient");
  });

  // (b2) refresh RefreshError(network_transient) → kind="transient_network"
  // 触发方式:有效 claudeAccount + http.post 抛网络错 → catch 包成 network_transient
  test("(b2) refresh 失败 RefreshError(network_transient) → scheduler.release({transient_network})", async () => {
    const h = buildHarness({
      poolOverride: {
        claudeAccount: {
          id: FIXED_ACCOUNT_ID.toString(),
          plan: "pro",
          token: "ANTHROPIC_TOKEN_OLD",
          refresh: "REFRESH_TOKEN_OLD",
          expiresAt: new Date(0),
        },
      },
      pickSpec: { expires_at: new Date(0) },
      refreshHttpPost: async () => {
        // 模拟代理 / DNS / TLS 抖动:fetch 抛 generic Error
        throw new Error("ECONNREFUSED upstream OAuth endpoint");
      },
    });
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 502);
    assert.equal(readErrCode(res), "UPSTREAM_AUTH_REFRESH_FAILED");
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(
      h.schedulerSpy.releaseCalls[0]!.result.kind,
      "transient_network",
      "网络层抖动 → transient_network(不扣健康分)— 这条铁律决定了代理一抖整池不被烧",
    );
    assert.equal(h.preCheckSpy.releaseCalls.length, 1);
    assert.deepEqual(h.releaseOrder, ["scheduler", "preCheck"], "(b2) 顺序锁");
    // MINOR 1:code 分类是 transient_network(代理一抖整池不被烧的核心字段)
    const refreshFail = h.logEvents.find(
      (e) => e["msg"] === "proxy_refresh_failed",
    );
    assert.ok(refreshFail, "(b2) 必须发 proxy_refresh_failed 日志");
    assert.equal(
      refreshFail!["code"],
      "network_transient",
      "(b2) 日志 code=network_transient(http.post 抛 generic Error → catch 包成)",
    );
    assert.equal(refreshFail!["transient"], true, "(b2) network_transient 必须 transient=true");
  });

  // (b3) refresh RefreshError(http_error 4xx) → kind="failure"
  // 触发方式:有效 claudeAccount + http.post 返 401 → isTransientHttpStatus(401)=false → http_error
  test("(b3) refresh 失败 RefreshError(http_error 401) → scheduler.release({failure})", async () => {
    const h = buildHarness({
      poolOverride: {
        claudeAccount: {
          id: FIXED_ACCOUNT_ID.toString(),
          plan: "pro",
          token: "ANTHROPIC_TOKEN_OLD",
          refresh: "REFRESH_TOKEN_OLD",
          expiresAt: new Date(0),
        },
      },
      pickSpec: { expires_at: new Date(0) },
      refreshHttpPost: async () => ({ status: 401, body: '{"error":"invalid_grant"}' }),
    });
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 502);
    assert.equal(readErrCode(res), "UPSTREAM_AUTH_REFRESH_FAILED");
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(
      h.schedulerSpy.releaseCalls[0]!.result.kind,
      "failure",
      "HTTP 401 = 永久拒绝 → failure(扣健康分,符合 disableOnFailure 语义)",
    );
    assert.equal(h.preCheckSpy.releaseCalls.length, 1);
    assert.deepEqual(h.releaseOrder, ["scheduler", "preCheck"], "(b3) 顺序锁");
    // MINOR 1:401 这种永久拒绝必须分类为 http_error,不能错误归到 network_transient
    // 否则 disableOnFailure 语义破坏(账号永久挂了反而不扣健康分)
    const refreshFail = h.logEvents.find(
      (e) => e["msg"] === "proxy_refresh_failed",
    );
    assert.ok(refreshFail, "(b3) 必须发 proxy_refresh_failed 日志");
    assert.equal(
      refreshFail!["code"],
      "http_error",
      "(b3) 日志 code=http_error(401 走 isTransientHttpStatus=false 分支)",
    );
    assert.equal(refreshFail!["transient"], false, "(b3) http_error 不算 transient");
  });

  // (c) startInflightJournal 失败 → scheduler.release({failure}) + releasePreCheck
  // 顺序锁:scheduler.release 必须先于 preCheck release(避免"账号未释放前已宣告 quota 退还"
  // 的窗口期被并发 reserve 撞上)
  test("(c) journal INSERT 抛错 → scheduler.release({failure}) 先 → preCheck release 后", async () => {
    const h = buildHarness({
      poolOverride: { failJournalInsert: new Error("journal-down") },
    });
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 500, "journal 失败应 500 INTERNAL");
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(h.schedulerSpy.releaseCalls[0]!.result.kind, "failure");
    assert.equal(h.schedulerSpy.releaseCalls[0]!.account_id, FIXED_ACCOUNT_ID);
    assert.equal(h.preCheckSpy.releaseCalls.length, 1);
    assert.deepEqual(
      h.releaseOrder,
      ["scheduler", "preCheck"],
      "stage (c) 顺序铁律:scheduler.release 必须先,preCheck release 后",
    );
  });

  test("(c admission) 同 UID 重放与跨 UID request-id 碰撞均在 fetch 前统一 409", async () => {
    const requestId = "stable-replay-id";
    const journalOwners = new Map<string, string>();
    let ownerFetchCalls = 0;
    const owner = buildHarness({
      poolOverride: { journalOwners },
      fetchImpl: async () => {
        ownerFetchCalls++;
        return sseResponse(200, makeFullSseChunks());
      },
    });

    const first = await owner.run(minBody(), { "x-request-id": requestId });
    assert.equal(first.statusCode, 200);
    assert.equal(ownerFetchCalls, 1);
    assert.equal(journalOwners.get(requestId), String(FIXED_USER_ID));

    const sameUserReplay = await owner.run(minBody(), { "x-request-id": requestId });
    assert.equal(sameUserReplay.statusCode, 409);
    assert.equal(readErrCode(sameUserReplay), "REQUEST_ID_CONFLICT");
    assert.equal(ownerFetchCalls, 1, "同用户重放不得再次调用上游 fetch");
    assert.equal(owner.schedulerSpy.releaseCalls.at(-1)?.result.kind, "client_error");
    assert.equal(owner.preCheckSpy.releaseCalls.length, 2, "原请求和重放的预扣都必须释放");

    await resetPool();
    let crossUserFetchCalls = 0;
    const otherUser = buildHarness({
      userId: 8,
      containerId: 43,
      poolOverride: { journalOwners },
      fetchImpl: async () => {
        crossUserFetchCalls++;
        return sseResponse(200, makeFullSseChunks());
      },
    });
    const crossUserCollision = await otherUser.run(minBody(), { "x-request-id": requestId });
    assert.equal(crossUserCollision.statusCode, 409);
    assert.equal(readErrCode(crossUserCollision), "REQUEST_ID_CONFLICT");
    assert.equal(crossUserFetchCalls, 0, "跨用户碰撞不得调用上游 fetch");
    assert.deepEqual(
      crossUserCollision.bodyJson(),
      sameUserReplay.bodyJson(),
      "同用户重放与跨用户碰撞必须返回完全相同的非披露响应",
    );
    assert.equal(journalOwners.get(requestId), String(FIXED_USER_ID), "原 owner 不得被覆盖");
    assert.equal(otherUser.schedulerSpy.releaseCalls.at(-1)?.result.kind, "client_error");
    assert.equal(otherUser.preCheckSpy.releaseCalls.length, 1);
  });

  // (d) 正常 commit → finalize 接管,scheduler.release 一次,kind=success
  test("(d) normal commit → finalize 一次性释放,kind='success'", async () => {
    const h = buildHarness();
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 200);
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(h.schedulerSpy.releaseCalls[0]!.result.kind, "success");
    assert.equal(h.schedulerSpy.releaseCalls[0]!.account_id, FIXED_ACCOUNT_ID);
    assert.equal(h.preCheckSpy.releaseCalls.length, 1);
  });

  // (d) negative — upstream 5xx error → finalize.fail,kind=failure
  test("(d negative) upstream 5xx → finalize.fail,kind='failure'", async () => {
    const h = buildHarness({
      fetchImpl: async () =>
        new Response("oops", { status: 503 }),
    });
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 502, "上游 5xx 翻 502");
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(h.schedulerSpy.releaseCalls[0]!.result.kind, "failure");
    assert.equal(h.preCheckSpy.releaseCalls.length, 1);
  });

  // (d) negative — upstream 400 invalid_request_error → failClient,kind=client_error
  test("(d negative) upstream 400 invalid_request_error → finalize.failClient,kind='client_error'", async () => {
    const h = buildHarness({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { type: "invalid_request_error", message: "bad sig" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    });
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 400);
    assert.equal(readErrCode(res), "INVALID_REQUEST");
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(
      h.schedulerSpy.releaseCalls[0]!.result.kind,
      "client_error",
      "invalid_request_error 不扣账号健康分 — 必须走 client_error",
    );
  });

  test("(d negative) upstream context rejection → 413 PROMPT_TOO_LONG + client_error", async () => {
    const h = buildHarness({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              message: "input tokens exceed the maximum limit",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    });
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 413);
    assert.equal(readErrCode(res), "PROMPT_TOO_LONG");
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(h.schedulerSpy.releaseCalls[0]!.result.kind, "client_error");
  });
});

// ─── 不变量 (5):模型门关 fail-closed,且在 authz / preCheck / pick 之前 ─────

describe("invariant 5 — 模型门关:pricing.enabled=false → 400 UNKNOWN_MODEL", () => {
  test("pricing.get(model)=null → 400 + authz/preCheck.atomicReserve/scheduler.pick 全未调用", async () => {
    let authzCalled = false;
    const h = buildHarness({ pricings: [] });
    h.setAuthz(async () => {
      authzCalled = true;
      return { role: "user", grantedModelIds: new Set() };
    });
    const res = await h.run(minBody("claude-sonnet-4-6"));
    assert.equal(res.statusCode, 400);
    assert.equal(readErrCode(res), "UNKNOWN_MODEL");
    // 三道锁,缺一不可:位置位于 authz / preCheck / pick 之前
    assert.equal(
      authzCalled,
      false,
      "loadUserModelAuthz 不能在 model gate 之前调用(fail-closed 顺序)",
    );
    assert.equal(
      h.preCheckSpy.reserveCalls.length,
      0,
      "preCheck.atomicReserve 必须在 model gate 之后(否则 UNKNOWN_MODEL 会先吃 Redis quota 配额)",
    );
    assert.equal(
      h.schedulerSpy.pickCalls.length,
      0,
      "scheduler.pick 必须在 model gate 之后(否则 UNKNOWN_MODEL 会占账号 inflight)",
    );
    // release 由"没分配"自动 0 次(已被上面 reserveCalls/pickCalls=0 蕴含)
    assert.equal(h.schedulerSpy.releaseCalls.length, 0);
    assert.equal(h.preCheckSpy.releaseCalls.length, 0);
  });

  test("pricing.enabled=false → 400 + 顺序锁同上", async () => {
    const disabled: ModelPricing = { ...FIXED_PRICING, enabled: false };
    let authzCalled = false;
    const h = buildHarness({ pricings: [disabled] });
    h.setAuthz(async () => {
      authzCalled = true;
      return { role: "user", grantedModelIds: new Set() };
    });
    const res = await h.run(minBody("claude-sonnet-4-6"));
    assert.equal(res.statusCode, 400);
    assert.equal(readErrCode(res), "UNKNOWN_MODEL");
    assert.equal(authzCalled, false);
    assert.equal(h.preCheckSpy.reserveCalls.length, 0);
    assert.equal(h.schedulerSpy.pickCalls.length, 0);
  });

  test("pricing.visibility='admin' + user role + 无 grant → 403 NOT_AUTHORIZED(在 model gate **之后**,preCheck/pick **之前**)", async () => {
    const adminOnly: ModelPricing = { ...FIXED_PRICING, visibility: "admin" };
    let authzCalled = false;
    const h = buildHarness({ pricings: [adminOnly] });
    h.setAuthz(async () => {
      authzCalled = true;
      return { role: "user", grantedModelIds: new Set() };
    });
    const res = await h.run(minBody("claude-sonnet-4-6"));
    assert.equal(res.statusCode, 403);
    assert.equal(readErrCode(res), "NOT_AUTHORIZED");
    assert.equal(authzCalled, true, "authz 在 model gate 通过后必须被调");
    // authz 失败后,后续不应继续到 preCheck / pick
    assert.equal(h.preCheckSpy.reserveCalls.length, 0);
    assert.equal(h.schedulerSpy.pickCalls.length, 0);
  });
});

describe("provider unavailable responses — alternatives honor account denials", () => {
  test("health degraded response does not recommend a test-account denied model", async () => {
    const previous = process.env.OC_PROVIDER_HEALTH_ENFORCE;
    process.env.OC_PROVIDER_HEALTH_ENFORCE = "1";
    try {
      await primeProviderGate([{
        provider_id: "ark",
        health_status: "degraded",
        health_mode: "auto",
        degraded_since: new Date(Date.now() - 60_000),
        degrade_reason: "probe",
        quota_retry_at: null,
        quota_probe_lease_until: null,
      }]);
      const h = buildHarness({
        pricings: [GLM_PRICING, DEEPSEEK_PRICING],
        authz: {
          role: "user",
          grantedModelIds: new Set<string>(),
          deniedModelIds: new Set(["deepseek-v4-pro"]),
        },
      });

      const res = await h.run(minBody("glm-5.2"));
      const error = (res.bodyJson() as {
        error: { code: string; alternatives: string[] };
      }).error;
      assert.equal(res.statusCode, 503);
      assert.equal(error.code, "PROVIDER_DEGRADED");
      assert.deepEqual(error.alternatives, []);
    } finally {
      if (previous === undefined) delete process.env.OC_PROVIDER_HEALTH_ENFORCE;
      else process.env.OC_PROVIDER_HEALTH_ENFORCE = previous;
    }
  });

  test("quota exhausted response does not recommend a test-account denied model", async () => {
    await primeProviderGate([{
      provider_id: "ark",
      health_status: "healthy",
      health_mode: "auto",
      degraded_since: null,
      degrade_reason: null,
      quota_retry_at: new Date(Date.now() + 60_000),
      quota_probe_lease_until: null,
    }]);
    const h = buildHarness({
      pricings: [GLM_PRICING, DEEPSEEK_PRICING],
      arkApiKey: "ark-test-key",
      authz: {
        role: "user",
        grantedModelIds: new Set<string>(),
        deniedModelIds: new Set(["deepseek-v4-pro"]),
      },
    });

    const res = await h.run(minBody("glm-5.2"));
    const error = (res.bodyJson() as {
      error: { code: string; alternatives: string[] };
    }).error;
    assert.equal(res.statusCode, 400);
    assert.equal(error.code, "PROVIDER_QUOTA_EXHAUSTED");
    assert.deepEqual(error.alternatives, []);
  });
});

// ─── Phase 2 新增 invariant 组(Codex 评审建议)── 身份策略边界 ────────────────
//
// 这些测试不再属于"模型门关"语义,而是 Phase 2 IdentityStrategy 抽出后新增的
// 三联耦合 invariant(身份双因子 + post-auth metric + 401 errcode 透传)。
// 单独成 describe 是为了让未来读者一眼看出:这些是 strategy 契约的护栏,
// 不是 pricing.enabled 门关的延伸。
//
// 避免的回归:
//  (a) 新 strategy 实现时把 recordHostRequest 漏掉,导致 oncall 流量计数失踪
//  (b) 把 recordHostRequest 错位到 verify 之前 / authz 之后,导致"未授权流量被计数"
//  (c) identity 401 路径漏掉 metric `incrAnthropicProxyReject("identity")` 计数

describe("Phase 2 — identity strategy boundary invariants", () => {
  test("identity 成功 + authz 403 deny → recordHostRequest 仍 fire 一次(post-auth = 身份通过,不是模型授权通过)", async () => {
    const adminOnly: ModelPricing = { ...FIXED_PRICING, visibility: "admin" };
    const h = buildHarness({ pricings: [adminOnly] });
    h.setAuthz(async () => ({ role: "user", grantedModelIds: new Set() }));
    const res = await h.run(minBody("claude-sonnet-4-6"));
    assert.equal(res.statusCode, 403);
    assert.equal(readErrCode(res), "NOT_AUTHORIZED");
    assert.deepEqual(
      h.recordHostRequestCalls,
      [FIXED_HOST_UUID],
      "post-auth recordHostRequest 在 verify 成功后立即 fire,authz deny 不回滚 — " +
      "证明 post-auth ≡ 身份双因子通过,不依赖模型授权",
    );
  });

  test("identity 验证失败(BAD_SECRET)→ 401 + log proxy_identity_failed{errcode=BAD_SECRET} + metric identity + recordHostRequest 不 fire", async () => {
    const h = buildHarness();
    // 构造一个错的 Authorization header:secret 段不匹配
    const wrongSecret = "f".repeat(64);
    const badToken = `oc-v3.${FIXED_CONTAINER_ID}.${wrongSecret}`;
    const req = new MockReq(minBody(), { authorization: `Bearer ${badToken}` });
    const res = new MockRes();
    await h.handler(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      h.ctx,
    );
    assert.equal(res.statusCode, 401);
    const j = res.bodyJson() as { error?: { code?: string } };
    assert.equal(
      j.error?.code,
      "UNAUTHORIZED",
      "401 response code 锁 UNAUTHORIZED(body 不外泄 errcode)",
    );
    // log evidence:errcode 必须出现在 server log 里,不能因 strategy 包装丢失
    const identityFailedLog = h.logEvents.find(
      (e) => e.msg === "proxy_identity_failed",
    );
    assert.ok(
      identityFailedLog,
      "proxy_identity_failed log 必须 fire — Phase 2 strategy 包装不能吞 errcode 信号",
    );
    assert.equal(
      identityFailedLog?.errcode,
      "BAD_SECRET",
      "errcode 透传:IdentityError.code 等于原 ContainerIdentityError.code",
    );
    // recordHostRequest 不能 fire(verify 不通过不算成功请求)
    assert.equal(
      h.recordHostRequestCalls.length,
      0,
      "post-auth recordHostRequest 必须只在 verify 成功后 fire — 失败路径不能污染流量统计",
    );
    // preCheck / pick / authz 全都不能调
    assert.equal(h.preCheckSpy.reserveCalls.length, 0);
    assert.equal(h.schedulerSpy.pickCalls.length, 0);
  });
});

// ─── 不变量 (3):Post-commit persist→broadcast 顺序 + gate + fail-soft ──────

describe("invariant 3 — post-commit persist → broadcast 顺序 + gate + fail-soft", () => {
  test("正常 commit + debitedCredits>0 → 先 appendCostCredits,后 broadcastToUser", async () => {
    const h = buildHarness();
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 200);
    assert.equal(h.appendCostCreditsCalls.length, 1, "appendCostCredits 调用一次");
    assert.equal(h.broadcastCalls.length, 1, "broadcastToUser 调用一次");
    // 顺序锁:persist 必须在 broadcast 之前
    assert.deepEqual(
      h.events,
      ["persist", "broadcast"],
      "顺序:persist → broadcast",
    );
    // payload + args 校验(MINOR 7:不仅 count,还要锁 arg shape)
    assert.equal(h.appendCostCreditsCalls[0]!.userId, String(FIXED_USER_ID));
    assert.match(
      h.appendCostCreditsCalls[0]!.costCredits,
      /^\d+$/,
      "costCredits BigInt 字符串",
    );
    const payload = h.broadcastCalls[0]!.payload as { type?: string; costCredits?: string };
    assert.equal(payload.type, "outbound.cost_charged");
    assert.equal(payload.costCredits, h.appendCostCreditsCalls[0]!.costCredits, "broadcast 与 persist 用同一数值");
    assert.equal(h.broadcastCalls[0]!.uid, BigInt(FIXED_USER_ID));
  });

  test("commit 但 debitedCredits=0 (零 output token)→ persist 与 broadcast 都不调", async () => {
    const h = buildHarness({
      fetchImpl: async () =>
        sseResponse(
          200,
          makeFullSseChunks({ inputTok: 0, outputTok: 0 }),
        ),
    });
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 200);
    // cost=0 → debitedCredits 路径:status='success' 但 cost_credits=0,
    // settleUsageAndLedger 不走 ledger 分支 → debitedCredits=null
    // → gate (committed && debitedCredits !== null && debitedCredits > 0n) = false
    assert.equal(h.appendCostCreditsCalls.length, 0);
    assert.equal(h.broadcastCalls.length, 0);
  });

  test("aborted(stream 抛错)→ persist 与 broadcast 都不调", async () => {
    const errStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.error(new Error("network reset mid-stream"));
      },
    });
    const h = buildHarness({
      fetchImpl: async () =>
        new Response(errStream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    await h.run(minBody());
    // mid-stream error → finalize.fail → outcome.state='aborted' → gate=false
    assert.equal(h.appendCostCreditsCalls.length, 0);
    assert.equal(h.broadcastCalls.length, 0);
  });

  // MAJOR 5 (Codex CR):persist 抛错时 broadcast **必须仍然发**(fail-soft)。
  // 这条对应 anthropicProxy.ts L2258-2271 的 try/catch + 注释 "Failure here is
  // logged but does NOT block the broadcast"。重构若把 broadcast 放到 try 块内
  // 就会变成"persist 失败 broadcast 也丢"—— 本 test 锁住这条不变量。
  test("appendCostCredits 抛错 → broadcastToUser 仍然 fire(fail-soft 持久化语义)", async () => {
    const broadcastFiredAfterPersistThrow: string[] = [];
    const h = buildHarness({
      appendCostCreditsImpl: async () => {
        broadcastFiredAfterPersistThrow.push("persist-attempted");
        throw new Error("simulated DB write failure");
      },
    });
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 200);
    assert.equal(
      broadcastFiredAfterPersistThrow.length,
      1,
      "appendCostCredits 必须被调一次(即使会抛)",
    );
    assert.equal(
      h.broadcastCalls.length,
      1,
      "appendCostCredits throw 不能 short-circuit broadcast — in-page 即时更新仍需保证",
    );
  });
});

// ─── 不变量 (4):DeepSeek pick=null full noop set + 反向 claude 路径锚定 ─────

describe("invariant 4 — DeepSeek (pick=null) noop set + 反向 claude 锚定", () => {
  // DeepSeek strip 测试 — 明确传入 anthropic-beta + metadata.user_id,确保不是 vacuous
  // MINOR 2 加固:
  //   - 注入 refreshHttpPost spy 并断言 calls=0(直接证 refresh path 没 fire)
  //   - 上游响应**故意带 anthropic-ratelimit-unified-* 配额 headers**;如果 deepseek
  //     路径误调 maybeUpdateAccountQuota → fakePool 会捕获 `UPDATE claude_accounts`,
  //     断言 0 行 → 证明 pick=null 的 `if (pick)` 结构性 gate 真生效
  test("deepseek 模型:full noop set — strip beta + 保留 device_id + refresh 与 quota update 都不 fire", async () => {
    let upstreamHeaders: Record<string, string> | null = null;
    let upstreamUrl: string | null = null;
    let upstreamBody: { metadata?: { user_id?: unknown } } | null = null;
    const fetchImpl = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      upstreamUrl = String(url);
      upstreamHeaders = init?.headers as Record<string, string>;
      upstreamBody = init?.body ? JSON.parse(String(init.body)) : null;
      // 故意带配额 headers:若 maybeUpdateAccountQuota 在 deepseek 路径误 fire,
      // 这些 headers 会触发 UPDATE claude_accounts;无 headers 时函数会 early-return,
      // 测试就退化为 vacuous(分不清"gate 生效" vs "headers 缺失")。
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl): void {
          const enc = new TextEncoder();
          for (const c of makeFullSseChunks()) ctrl.enqueue(enc.encode(c));
          ctrl.close();
        },
      });
      const resetEpoch = String(Math.floor(Date.now() / 1000) + 18000);
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          // util 是 fraction 0-1(Anthropic 文档约定),quota.ts parseUtil ×100 clamp
          "anthropic-ratelimit-unified-5h-utilization": "0.42",
          "anthropic-ratelimit-unified-5h-reset": resetEpoch,
          "anthropic-ratelimit-unified-7d-utilization": "0.30",
          "anthropic-ratelimit-unified-7d-reset": resetEpoch,
        },
      });
    }) as unknown as typeof fetch;

    // refreshHttpPost spy:deepseek 路径根本无 pick.expires_at 可触发 refresh,
    // calls 必须恒为 0。直接证 refresh path 在 pick=null 下被结构性绕开。
    const refreshHttpCalls: Array<{ url: string }> = [];
    const refreshHttpPost = async (
      url: string,
      _headers: Record<string, string>,
      _body: string,
      _dispatcher?: unknown,
    ): Promise<{ status: number; body: string }> => {
      refreshHttpCalls.push({ url });
      return { status: 200, body: "{}" };
    };

    const h = buildHarness({
      fetchImpl,
      deepseekApiKey: "DS-SECRET-KEY",
      pricings: [DEEPSEEK_PRICING, FIXED_PRICING],
      authz: { role: "user", grantedModelIds: new Set(["deepseek-v4-pro"]) },
      refreshHttpPost,
    });

    // 客户端 explicitly 传入 anthropic-beta 与 metadata.user_id(plain object JSON)
    const clientDeviceId = "client-original-device";
    const body = {
      ...minBody("deepseek-v4-pro"),
      metadata: { user_id: JSON.stringify({ device_id: clientDeviceId, session_id: "s1" }) },
    };
    const res = await h.run(body, {
      "anthropic-beta": "interleaved-thinking-2025-05-14",
    });

    assert.equal(res.statusCode, 200);
    assert.equal(h.schedulerSpy.pickCalls.length, 0, "deepseek 不调 scheduler.pick");
    assert.equal(h.schedulerSpy.releaseCalls.length, 0, "deepseek 不调 scheduler.release");
    assert.equal(h.preCheckSpy.releaseCalls.length, 1, "preCheck 仍按 payment 维度释放");
    // MINOR 2:refresh path 必须结构性绕开(pick=null 没 expires_at 可 refresh)
    assert.equal(
      refreshHttpCalls.length,
      0,
      "deepseek 路径不应触发 refresh httpPost — pick=null 即没 token 可 refresh",
    );
    // MINOR 2:即使上游带了 quota headers,maybeUpdateAccountQuota 也不能 fire
    // —— 因为 anthropicProxy.ts 把它放在 `if (pick) { ... }` 块内
    const quotaUpdates = h.pool.queries.filter(
      (q) => /UPDATE\s+CLAUDE_ACCOUNTS/i.test(q.sql),
    );
    assert.equal(
      quotaUpdates.length,
      0,
      "deepseek 路径不应 UPDATE claude_accounts(maybeUpdateAccountQuota 被 if(pick) gate 跳过)",
    );

    assert.ok(upstreamHeaders, "fetch 必须被调用");
    assert.equal(
      (upstreamHeaders as Record<string, string>).authorization,
      "Bearer DS-SECRET-KEY",
      "Authorization 必须用 deepseekApiKey",
    );
    assert.equal(
      upstreamHeaders!["anthropic-beta"],
      undefined,
      "客户端传入的 anthropic-beta 必须被 strip(不是 'noop' 而是显式 delete)",
    );
    assert.match(upstreamUrl!, /deepseek/i, "endpoint 切到 DEEPSEEK_UPSTREAM_ENDPOINT");

    // metadata.user_id 不应被重写(pick=null,无 pinned_user_id 可锚)
    const parsedUserId = JSON.parse(String(upstreamBody!.metadata!.user_id));
    assert.equal(
      parsedUserId.device_id,
      clientDeviceId,
      "deepseek 路径必须保留客户端原 device_id(不锚定到 pinned)",
    );
    assert.equal(parsedUserId.session_id, "s1", "其他字段也不应被改");
  });

  test("deepseek 模型 + deepseekApiKey 未配置 → 503 DEEPSEEK_NOT_CONFIGURED + scheduler/preCheck 都不调用", async () => {
    const h = buildHarness({
      pricings: [DEEPSEEK_PRICING],
      authz: { role: "user", grantedModelIds: new Set(["deepseek-v4-pro"]) },
    });
    const res = await h.run(minBody("deepseek-v4-pro"));
    assert.equal(res.statusCode, 503);
    assert.equal(readErrCode(res), "DEEPSEEK_NOT_CONFIGURED");
    assert.equal(h.schedulerSpy.pickCalls.length, 0);
    assert.equal(h.schedulerSpy.releaseCalls.length, 0);
    // 5c) DEEPSEEK_NOT_CONFIGURED 在 preCheck 之前 → reserve 也 0
    assert.equal(h.preCheckSpy.reserveCalls.length, 0);
    assert.equal(h.preCheckSpy.releaseCalls.length, 0);
  });

  test("INC-20260920-CC-BETA-FALLBACK-CREDIT: HTTP beta forwarding delivers SSE and rejects unknown beta", { timeout: 30_000 }, async () => {
    // Real HTTP and production handler/identity/header/finalizer code. Only
    // external repositories/scheduler are fixtures; this is not paid live inference.
    const upstreamRequests: Array<{ beta: string; body: Record<string, unknown> }> = [];
    const handlerRuns: Promise<void>[] = [];
    const handlerErrors: unknown[] = [];
    const listen = (server: Server) => new Promise<string>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        resolve(`http://127.0.0.1:${address.port}/v1/messages`);
      });
    });
    const close = (server: Server) => new Promise<void>((resolve, reject) => {
      if (!server.listening) return resolve();
      server.closeAllConnections();
      server.close((err) => err ? reject(err) : resolve());
    });
    const upstream = createServer((req, res) => {
      const run = async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/v1/messages");
        upstreamRequests.push({ beta: String(req.headers["anthropic-beta"] ?? ""),
          body: JSON.parse(Buffer.concat(chunks).toString()) });
        const sse = makeFullSseChunks();
        const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
        sse.splice(1, 0,
          event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
          event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fallback-beta-answer" } }),
          event({ type: "content_block_stop", index: 0 }));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse.join(""));
      };
      handlerRuns.push(run().catch((err) => { handlerErrors.push(err); res.destroy(); }));
    });
    let endpoint = "";
    const h = buildHarness({ fetchImpl: (async (url, init) => {
      assert.equal(String(url), endpoint, "fixture must never send to a public upstream");
      return fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    }) as typeof fetch });
    const proxy = createServer((req, res) => {
      handlerRuns.push(h.handler(req, res, h.ctx).catch((err) => {
        handlerErrors.push(err); res.destroy();
      }));
    });
    try {
      // Keep identity enforcement enabled, but never probe the public internet.
      setClaudeIdentityGuardRuntimeForTest({ enabled: true, pinnedIp: "127.0.0.1",
        pinnedCountry: "",
        probeExit: async () => ({ ip: "127.0.0.1", country: null, timezone: FIXED_PERSONA.timezone }) });
      endpoint = await listen(upstream);
      h.deps.upstreamEndpoint = endpoint;
      const url = await listen(proxy);
      const betaValues = ["fallback-credit-2026-06-01", "fallback-credit-2026-07-01",
        "server-side-fallback-2026-06-01", "server-side-fallback-2026-07-01"];
      for (const beta of [...betaValues, betaValues.join(",")]) {
        const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(10_000),
          headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json",
            "anthropic-version": "2023-06-01", "anthropic-beta": `oauth-2025-04-20,${beta}` },
          body: JSON.stringify(minBody("claude-sonnet-4-6")) });
        const text = await response.text();
        assert.equal(response.status, 200, `legal beta ${beta}: ${text}; upstream=${upstreamRequests.length}`);
        assert.match(text, /fallback-beta-answer/);
        assert.match(text, /"type":"message_stop"/);
        await Promise.all(handlerRuns);
        const request = upstreamRequests.at(-1)!;
        const forwarded = request.beta.split(",").map((v) => v.trim());
        for (const value of ["oauth-2025-04-20", ...beta.split(",")]) assert.ok(forwarded.includes(value), value);
        assert.equal(request.body.model, "claude-sonnet-4-6");
        assert.equal(h.schedulerSpy.releaseCalls.at(-1)!.result.kind, "success");
      }
      assert.equal(upstreamRequests.length, 5);
      const denied = await fetch(url, { method: "POST", signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json",
          "anthropic-beta": "oauth-2025-04-20,unknown-beta-2099-01-01" },
        body: JSON.stringify(minBody("claude-sonnet-4-6")) });
      const error = await denied.text();
      assert.equal(denied.status, 400, error);
      assert.match(error, /ANTHROPIC_BETA_NOT_ALLOWED/);
      await Promise.all(handlerRuns);
      assert.equal(upstreamRequests.length, 5, "unknown beta must not reach upstream");
      assert.deepEqual(handlerErrors, []);
    } finally {
      await Promise.all([close(proxy), close(upstream)]);
      await Promise.all(handlerRuns);
      resetClaudeIdentityGuardForTest();
    }
  });

  // 反向锚定:claude 路径必须 merge oauth-2025-04-20 + 重写 metadata.user_id.device_id
  test("claude 路径(对照组):merge oauth-2025-04-20 到 anthropic-beta + metadata.user_id.device_id 被锚定到 pinned_user_id", async () => {
    let upstreamHeaders: Record<string, string> | null = null;
    let upstreamBody: { metadata?: { user_id?: unknown } } | null = null;
    const fetchImpl = (async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      upstreamHeaders = init?.headers as Record<string, string>;
      upstreamBody = init?.body ? JSON.parse(String(init.body)) : null;
      return sseResponse(200, makeFullSseChunks());
    }) as unknown as typeof fetch;

    const h = buildHarness({ fetchImpl });

    const clientDeviceId = "client-original-device";
    const body = {
      ...minBody("claude-sonnet-4-6"),
      metadata: { user_id: JSON.stringify({ device_id: clientDeviceId, session_id: "s2" }) },
    };
    await h.run(body, {
      "anthropic-beta": "interleaved-thinking-2025-05-14",
    });

    assert.ok(upstreamHeaders);
    const beta = (upstreamHeaders as Record<string, string>)["anthropic-beta"] ?? "";
    const tokens = beta.split(",").map((s) => s.trim());
    assert.ok(
      tokens.includes("oauth-2025-04-20"),
      `claude 路径必须 merge oauth-2025-04-20,实际: ${beta}`,
    );
    assert.ok(
      tokens.includes("interleaved-thinking-2025-05-14"),
      `客户端 anthropic-beta 必须保留(allowlist 内),实际: ${beta}`,
    );

    const parsedUserId = JSON.parse(String(upstreamBody!.metadata!.user_id));
    assert.equal(
      parsedUserId.device_id,
      FIXED_PINNED_USER_ID,
      "claude 路径 metadata.user_id.device_id 必须被锚定到 pick.pinned_user_id",
    );
    assert.equal(parsedUserId.session_id, "s2", "其他字段保留");
  });
});

// ─── 不变量 (2):isClientAbort 分类源 ────────────────────────────────────

describe("invariant 2 — abort 分类只看 isClientAbort(err),不看 ac.signal.aborted", () => {
  test("正常 commit → kind=success(不是 client_error,也不是 failure)", async () => {
    const h = buildHarness();
    const res = await h.run(minBody());
    assert.equal(res.statusCode, 200);
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(h.schedulerSpy.releaseCalls[0]!.result.kind, "success");
  });

  test("fetch 抛 AbortError(客户端断流)→ kind=client_error", async () => {
    const fetchImpl = (async () => {
      const err: Error & { name: string } = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }) as unknown as typeof fetch;
    const h = buildHarness({ fetchImpl });
    await h.run(minBody());
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(
      h.schedulerSpy.releaseCalls[0]!.result.kind,
      "client_error",
      "AbortError 必须归到 client_error(不扣账号健康分)",
    );
  });

  test("mid-stream upstream network error → kind=failure(不是 client_error)", async () => {
    const errStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const enc = new TextEncoder();
        ctrl.enqueue(enc.encode(
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}\n\n',
        ));
        ctrl.error(new Error("socket hang up"));
      },
    });
    const h = buildHarness({
      fetchImpl: async () =>
        new Response(errStream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    await h.run(minBody());
    assert.equal(h.schedulerSpy.releaseCalls.length, 1);
    assert.equal(
      h.schedulerSpy.releaseCalls[0]!.result.kind,
      "failure",
      "mid-stream net error 不是 client abort,必须算 failure(扣健康分)",
    );
  });
});
