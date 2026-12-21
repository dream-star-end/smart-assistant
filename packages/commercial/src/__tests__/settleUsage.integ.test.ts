/**
 * settleUsageAndLedger 真 PG 集成测试。
 *
 * `settleUsageAndLedger`(`billing/proxyBilling.ts`)是计费链路的最后落库点:
 *   一个 PG 事务 = INSERT usage_records →(status='success' && cost>0)→
 *   SELECT FOR UPDATE users → INSERT credit_ledger → UPDATE usage_records.ledger_id。
 *
 * `codexFinalizer.test.ts` 用 fakePool 验调用栈;`ledger.integ.test.ts` 只测
 * debit/credit/adminAdjust 原语。本套件锁的是真 PG 行为:UNIQUE 约束、FOR UPDATE
 * 行锁、外键、JSONB 字段、事务回滚等"上层 mock 无法覆盖"的不变量。
 *
 * 覆盖:
 *   1. 正常 settle(success + cost>0)→ 3 表原子写入,debitedCredits/balanceAfter 正确
 *   2. 23505 幂等(同 user_id+request_id 二次进入)→ 返回已有行,debitedCredits/balanceAfter=null
 *   3. clamp(余额 < cost)→ debit 夹到 balance,status 仍 success,ledger memo 含 'clamped'
 *   4. DeepSeek path(accountId=null)→ usage_records.account_id IS NULL,其余正常 debit
 *   5. status='billing_failed' → 只写 usage_records,不写 ledger,users.credits 未变
 *   6. status='error' → 同上不走 ledger
 *   7. cost=0 + success → 写 usage_records 但不写 ledger
 *
 * 不覆盖(归 codexFinalizer.test fakePool / ledger.integ):
 *   - finalize 上层调用栈、release scheduler/redis 交互
 *   - ledger 原语本身的并发 / RULE / adminAdjust
 */

import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  createPool,
  closePool,
  setPoolOverride,
  resetPool,
} from "../db/index.js";
import { query } from "../db/queries.js";
import { runMigrations } from "../db/migrate.js";
import {
  loadUsageAttributionCredits,
  settleUsageAndLedger,
} from "../billing/proxyBilling.js";
import type { TokenUsage } from "../billing/calculator.js";
import { getPool } from "../db/index.js";
import { generatePersona } from "../account-pool/persona.js";
import {
  resolveAuthorityTurnDispatchSponsorship,
  admitVerificationSponsorship,
  bindAuthorityTurnDispatch,
  VerificationSponsorshipInvariantError,
} from "../billing/verificationSponsorship.js";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgres://test:test@127.0.0.1:55432/openclaude_test";

const REQUIRE_TEST_DB =
  process.env.CI === "true" || process.env.REQUIRE_TEST_DB === "1";

let pgAvailable = false;

/** 防线:DROP SCHEMA 一旦误指 staging/prod 杀伤面极大。强制要求 dbname 以 `_test`
 *  结尾,unmet 直接 throw,不去碰 schema。 */
function assertTestDatabase(url: string): void {
  let dbName: string;
  try {
    dbName = new URL(url).pathname.replace(/^\//, "");
  } catch {
    throw new Error(`invalid TEST_DATABASE_URL: ${url}`);
  }
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `refusing to reset non-test database: ${dbName} (must end with _test)`,
    );
  }
}

/** 重置 public schema —— 全量 migration 创建 40+ 表(含 system_settings、oauth_identities
 *  等多次新增),手工维护白名单成本高。DROP SCHEMA CASCADE 一次清干净,
 *  CREATE SCHEMA 后由 runMigrations() 全量重建。
 *  仅用于测试 DB,assertTestDatabase 阻挡 prod 误炸。 */
async function cleanCommercialSchema(): Promise<void> {
  assertTestDatabase(TEST_DB_URL);
  await query("DROP SCHEMA IF EXISTS public CASCADE");
  await query("CREATE SCHEMA public");
  await query("GRANT ALL ON SCHEMA public TO public");
}

async function probe(): Promise<boolean> {
  const p = createPool({
    connectionString: TEST_DB_URL,
    max: 2,
    connectionTimeoutMillis: 1500,
  });
  try {
    await p.query("SELECT 1");
    await p.end();
    return true;
  } catch {
    try { await p.end(); } catch { /* ignore */ }
    return false;
  }
}

before(async () => {
  pgAvailable = await probe();
  if (!pgAvailable) {
    if (REQUIRE_TEST_DB) {
      throw new Error(
        "Postgres test fixture required (CI=true or REQUIRE_TEST_DB=1). " +
          "See packages/commercial/README.md for bootstrap.",
      );
    }
    return;
  }
  await resetPool();
  const pool = createPool({ connectionString: TEST_DB_URL, max: 10 });
  setPoolOverride(pool);
  await cleanCommercialSchema();
  await runMigrations();
});

after(async () => {
  if (pgAvailable) {
    try { await cleanCommercialSchema(); } catch { /* ignore */ }
    await closePool();
  }
});

beforeEach(async () => {
  if (!pgAvailable) return;
  // claude_accounts 加入 TRUNCATE — usage_records.account_id FK → claude_accounts(id)
  // (0004 + 0044),fixture 每个 test 重建 account,避免 id 跨 test 漂移。
  // egress_proxies 一并 TRUNCATE — 0055 CHECK 强制 claude_accounts.egress_proxy_id
  // NOT NULL,FK 指向 egress_proxies(id),所以 fixture 必须一起重建。
  await query(
    "TRUNCATE TABLE client_sessions, pending_usage_patches, admin_audit, usage_records, credit_ledger, claude_accounts, egress_proxies, refresh_tokens, email_verifications, users RESTART IDENTITY CASCADE",
  );
});

function skipIfNoPg(t: { skip: (reason: string) => void }): boolean {
  if (!pgAvailable) {
    t.skip("pg not running");
    return true;
  }
  return false;
}

async function createUser(email: string, credits = 0n): Promise<bigint> {
  const r = await query<{ id: string }>(
    "INSERT INTO users(email, password_hash, credits, role) VALUES ($1, 'argon2$stub', $2, 'user') RETURNING id::text AS id",
    [email, credits.toString()],
  );
  return BigInt(r.rows[0].id);
}

async function createVerificationCcbTurn(input: {
  email: string;
  prefix: string;
  generation: number;
  authorityTurnId: string;
}): Promise<{
  uid: bigint;
  sessionId: string;
  dispatchId: string;
  ownerId: string;
  runId: string;
  binding: Awaited<ReturnType<typeof bindAuthorityTurnDispatch>>;
}> {
  const uid = await createUser(input.email, 1000n);
  const sessionId = `${input.prefix}ccb`;
  const release = `/srv/rel-lease-${input.generation}`;
  const dispatchId = `00000000-0000-4000-8000-${String(input.generation).padStart(12, "0")}`;
  const ownerId = `owner-${input.generation}`;
  await query(
    `UPDATE deploy_state
        SET generation=$1,phase='stable',active_slot='A',active_release=$2,
            candidate_slot=NULL,candidate_release=NULL
      WHERE singleton=true`,
    [input.generation, release],
  );
  const run = await query<{ id: string }>(
    `INSERT INTO verification_runs
       (token_hash,user_id,session_prefix,allowed_models,expected_release,
        expected_generation,approval_ref,expires_at)
     VALUES (encode(public.digest(convert_to($1,'UTF8'),'sha256'),'hex'),$2,$1,
             ARRAY['deepseek-v4-flash','gpt-6-luna']::text[],$3,$4,
             'test:lease-sponsorship',NOW()+INTERVAL '10 minutes')
     RETURNING id::text`,
    [input.prefix, uid.toString(), release, input.generation],
  );
  await query(
    `INSERT INTO turn_dispatches
       (dispatch_id,user_id,session_id,client_message_id,agent_id,model,request_hash,
        billing_request_id,attempt_no,status,owner_id,lease_epoch,lease_until)
     VALUES ($1,$2,$3,$4,'main','deepseek-v4-flash',$5,$6,1,'admitted',$7,0,
             NOW()+INTERVAL '90 seconds')`,
    [
      dispatchId,
      uid.toString(),
      sessionId,
      `cmid-${input.generation}`,
      "a".repeat(64),
      `billing-${input.generation}`,
      ownerId,
    ],
  );
  const binding = await bindAuthorityTurnDispatch(getPool(), {
    authorityTurnId: input.authorityTurnId,
    dispatchId,
    userId: uid,
    sessionId,
    dispatchModel: "deepseek-v4-flash",
    canonicalModel: "deepseek-v4-flash",
    attemptNo: 1,
    ownerId,
    leaseEpoch: 0,
  });
  return { uid, sessionId, dispatchId, ownerId, runId: run.rows[0].id, binding };
}

/** 创建一个最小可用的 egress_proxies 行,返回 id。
 *  0052 定义:label TEXT UNIQUE NOT NULL, url_enc/url_nonce BYTEA NOT NULL,
 *  status 默认 'active'。本测试不发真实流量,塞 stub 字节即可。 */
async function createEgressProxy(label: string): Promise<bigint> {
  const r = await query<{ id: string }>(
    `INSERT INTO egress_proxies(label, url_enc, url_nonce)
     VALUES ($1, '\\x00'::bytea, '\\x00'::bytea)
     RETURNING id::text AS id`,
    [label],
  );
  return BigInt(r.rows[0].id);
}

/** 创建一个最小可用的 claude_accounts 行,返回 id。
 *  usage_records.account_id FK → claude_accounts(id),Claude 路径 case 必须用真 id。
 *  oauth_token_enc / oauth_nonce 是 BYTEA NOT NULL,塞 stub 字节即可,不参与本测试。
 *  0055 加了 CHECK (egress_proxy IS NULL AND egress_proxy_id IS NOT NULL),
 *  所以必须先建 egress_proxies 行再把 id 灌进 egress_proxy_id。
 *  0074 把 persona 锁 NOT NULL + shape CHECK,所以 raw INSERT 必须塞合法 persona。 */
async function createClaudeAccount(label: string): Promise<bigint> {
  const epId = await createEgressProxy(`${label}-ep`);
  const r = await query<{ id: string }>(
    `INSERT INTO claude_accounts(label, plan, oauth_token_enc, oauth_nonce, egress_proxy_id, persona)
     VALUES ($1, 'pro', '\\x00'::bytea, '\\x00'::bytea, $2, $3::jsonb)
     RETURNING id::text AS id`,
    [label, epId.toString(), JSON.stringify(generatePersona())],
  );
  return BigInt(r.rows[0].id);
}

function makeUsage(input = 1000, output = 500): TokenUsage {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  };
}

const SNAPSHOT_JSON = JSON.stringify({
  model_id: "test-model",
  display_name: "Test",
  input_per_mtok: "1000",
  output_per_mtok: "5000",
  cache_read_per_mtok: "0",
  cache_write_per_mtok: "0",
  multiplier: "1.000",
  captured_at: new Date(0).toISOString(),
});

describe("settleUsageAndLedger (integ)", () => {
  test("happy path: status=success + cost>0 → 3 表原子写入", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("happy@example.com", 1000n);
    const acctId = await createClaudeAccount("happy-acct");

    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: acctId,
      requestId: "req-happy-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 300n,
      status: "success",
      sessionId: "sess-1",
    });

    assert.equal(result.debitedCredits, 300n);
    assert.equal(result.balanceAfter, 700n);
    assert.equal(result.clamped, false);
    assert.ok(result.ledgerId !== null && result.ledgerId > 0n);
    assert.ok(result.usageId > 0n);

    // users.credits 减少
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1",
      [uid.toString()],
    );
    assert.equal(u.rows[0].credits, "700");

    // credit_ledger 一行
    const led = await query<{
      delta: string;
      balance_after: string;
      reason: string;
      ref_type: string;
      ref_id: string;
      memo: string | null;
    }>(
      "SELECT delta::text AS delta, balance_after::text AS balance_after, reason, ref_type, ref_id::text AS ref_id, memo FROM credit_ledger WHERE user_id=$1",
      [uid.toString()],
    );
    assert.equal(led.rowCount, 1);
    assert.equal(led.rows[0].delta, "-300");
    assert.equal(led.rows[0].balance_after, "700");
    assert.equal(led.rows[0].reason, "chat");
    assert.equal(led.rows[0].ref_type, "usage_record");
    assert.equal(led.rows[0].ref_id, result.usageId.toString());
    assert.equal(led.rows[0].memo, "cost=300"); // preserve requested cost authority

    // usage_records ledger_id 反写
    const ur = await query<{
      ledger_id: string | null;
      status: string;
      account_id: string | null;
      session_id: string | null;
      cost_credits: string;
    }>(
      "SELECT ledger_id::text AS ledger_id, status, account_id::text AS account_id, session_id, cost_credits::text AS cost_credits FROM usage_records WHERE id=$1",
      [result.usageId.toString()],
    );
    assert.equal(ur.rows[0].ledger_id, result.ledgerId!.toString());
    assert.equal(ur.rows[0].status, "success");
    assert.equal(ur.rows[0].account_id, acctId.toString());
    assert.equal(ur.rows[0].session_id, "sess-1");
    assert.equal(ur.rows[0].cost_credits, "300");
  });

  test("auto_dream (OCV5-392): same chat debit, tagged workload auto_dream on usage and ledger", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("dream@example.com", 1000n);
    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: null,
      requestId: "req-dream-1",
      model: "deepseek-v4-flash",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 4n,
      status: "success",
      sessionId: "sess-dream",
      mode: "auto_dream",
    });
    assert.equal(result.debitedCredits, 4n);
    assert.equal(result.balanceAfter, 996n);
    const ur = await query<{ mode: string; workload: string | null; cost_credits: string }>(
      "SELECT mode, workload, cost_credits::text AS cost_credits FROM usage_records WHERE id=$1",
      [result.usageId.toString()],
    );
    assert.deepEqual(ur.rows[0], { mode: "chat", workload: "auto_dream", cost_credits: "4" });
    const led = await query<{ reason: string; workload: string | null; delta: string; ref_id: string }>(
      "SELECT reason, workload, delta::text AS delta, ref_id FROM credit_ledger WHERE user_id=$1",
      [uid.toString()],
    );
    assert.deepEqual(led.rows, [
      { reason: "chat", workload: "auto_dream", delta: "-4", ref_id: result.usageId.toString() },
    ]);
    // An ordinary chat settle leaves both columns NULL.
    const plain = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: null,
      requestId: "req-dream-2",
      model: "deepseek-v4-flash",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 4n,
      status: "success",
      sessionId: "sess-dream",
    });
    const pw = await query<{ u: string | null; l: string | null }>(
      `SELECT (SELECT workload FROM usage_records WHERE id=$1) AS u,
              (SELECT workload FROM credit_ledger WHERE ref_id=$2) AS l`,
      [plain.usageId.toString(), plain.usageId.toString()],
    );
    assert.deepEqual(pw.rows[0], { u: null, l: null });
  });

  test("lossless locator is committed atomically with the real ledger debit", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("lossless-cost@example.com", 1000n);
    const turnKey = "a".repeat(64);
    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: null,
      requestId: "req-lossless-cost-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 300n,
      status: "success",
      sessionId: "ccb-lossless-1",
      turnKey,
    });
    assert.equal(result.debitedCredits, 300n);
    const pending = await query<{
      user_id: string;
      session_id: string | null;
      turn_key: string | null;
      cost_credits: string;
    }>(
      `SELECT user_id,session_id,turn_key,cost_credits
         FROM pending_usage_patches WHERE request_id=$1`,
      ["req-lossless-cost-1"],
    );
    assert.deepEqual(pending.rows, [{
      user_id: `c:${uid.toString()}`,
      session_id: "ccb-lossless-1",
      turn_key: turnKey,
      cost_credits: "300",
    }]);

    // Simulate process loss after COMMIT but before appendCostCredits folds the
    // pending locator. The idempotent retry must recover the exact attribution
    // amount so its caller can fold and broadcast without another debit.
    const replay = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: null,
      requestId: "req-lossless-cost-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 300n,
      status: "success",
      sessionId: "ccb-lossless-1",
      turnKey,
    });
    assert.equal(replay.debitedCredits, null);
    assert.equal(replay.attributionCredits, 300n);
    assert.equal(
      await loadUsageAttributionCredits(getPool(), uid, "req-lossless-cost-1"),
      300n,
    );

    // Simulate the normal sessions-backend fold. The shared proof reader must
    // preserve the same amount after pending_usage_patches becomes a durable
    // turn_tape_cost_components row.
    await query(
      `INSERT INTO client_sessions(id,user_id,created_at,last_at,updated_at)
       VALUES ($1,$2,1,1,1)`,
      ["ccb-lossless-1", `c:${uid.toString()}`],
    );
    await query(
      `INSERT INTO client_session_turn_tapes
         (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,
          tape_sha256,total_bytes,part_count,billing_anchor_id,created_at,finalized_at)
       VALUES ($1,$2,$3,'main',0,'completed',$4,$5,0,1,$6,1,1)`,
      [
        "ccb-lossless-1",
        `c:${uid.toString()}`,
        "tape-lossless-1",
        turnKey,
        "d".repeat(64),
        "billing-anchor-1",
      ],
    );
    await query(
      `INSERT INTO turn_tape_cost_components
         (request_id,user_id,session_id,tape_id,billing_anchor_id,cost_credits,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,1)`,
      [
        "req-lossless-cost-1",
        `c:${uid.toString()}`,
        "ccb-lossless-1",
        "tape-lossless-1",
        "billing-anchor-1",
        "300",
      ],
    );
    await query(
      "DELETE FROM pending_usage_patches WHERE request_id=$1 AND user_id=$2",
      ["req-lossless-cost-1", `c:${uid.toString()}`],
    );
    assert.equal(
      await loadUsageAttributionCredits(getPool(), uid, "req-lossless-cost-1"),
      300n,
    );
    const foldedReplay = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: null,
      requestId: "req-lossless-cost-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 300n,
      status: "success",
      sessionId: "ccb-lossless-1",
      turnKey,
    });
    assert.equal(foldedReplay.usageId, result.usageId);
    assert.equal(foldedReplay.debitedCredits, null);
    assert.equal(foldedReplay.attributionCredits, 300n);
    const ledgerCount = await query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM credit_ledger WHERE user_id=$1",
      [uid.toString()],
    );
    assert.equal(ledgerCount.rows[0].count, "1");
  });

  test("zero-debit usage commits a zero locator atomically for GoalState attribution", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("lossless-zero@example.com", 1000n);
    const turnKey = "c".repeat(64);
    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: null,
      requestId: "req-lossless-zero-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 300n,
      status: "billing_failed",
      sessionId: "ccb-lossless-zero",
      turnKey,
    });
    assert.equal(result.debitedCredits, null);
    assert.equal(result.attributionCredits, 0n);
    const pending = await query<{
      user_id: string;
      turn_key: string | null;
      cost_credits: string;
    }>(
      `SELECT user_id,turn_key,cost_credits
         FROM pending_usage_patches WHERE request_id=$1`,
      ["req-lossless-zero-1"],
    );
    assert.deepEqual(pending.rows, [{
      user_id: `c:${uid.toString()}`,
      turn_key: turnKey,
      cost_credits: "0",
    }]);
    const truth = await query<{ input_tokens: string; ledger_id: string | null }>(
      `SELECT input_tokens::text,ledger_id::text
         FROM usage_records WHERE id=$1`,
      [result.usageId.toString()],
    );
    assert.equal(truth.rows[0].input_tokens, String(makeUsage().input_tokens));
    assert.equal(truth.rows[0].ledger_id, null);
  });

  test("immutable lossless locator conflict rolls back usage and debit together", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("lossless-conflict@example.com", 1000n);
    await query(
      `INSERT INTO pending_usage_patches
         (request_id,user_id,turn_key,cost_credits)
       VALUES ($1,$2,$3,$4)`,
      ["req-lossless-conflict", `c:${uid.toString()}`, "b".repeat(64), "999"],
    );
    await assert.rejects(
      settleUsageAndLedger(getPool(), {
        userId: uid,
        accountId: null,
        requestId: "req-lossless-conflict",
        model: "test-model",
        usage: makeUsage(),
        snapshotJson: SNAPSHOT_JSON,
        costCredits: 300n,
        status: "success",
        sessionId: "ccb-lossless-2",
        turnKey: "a".repeat(64),
      }),
      /immutable lossless cost locator conflict/,
    );
    const user = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1",
      [uid.toString()],
    );
    assert.equal(user.rows[0].credits, "1000");
    const usage = await query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM usage_records WHERE user_id=$1",
      [uid.toString()],
    );
    const ledger = await query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM credit_ledger WHERE user_id=$1",
      [uid.toString()],
    );
    assert.equal(usage.rows[0].count, "0");
    assert.equal(ledger.rows[0].count, "0");
  });

  test("23505 幂等: 同 (user_id, request_id) 二次进入 → 返回已有行 + debitedCredits=null", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("idem@example.com", 1000n);
    const acctId = await createClaudeAccount("idem-acct");

    const first = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: acctId,
      requestId: "req-idem-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 200n,
      status: "success",
      sessionId: null,
    });
    assert.equal(first.debitedCredits, 200n);
    assert.equal(first.balanceAfter, 800n);

    // 二次:同 requestId
    const second = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: acctId,
      requestId: "req-idem-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 999n, // 故意改成不同 cost,看是否被 SELECT 路径覆盖
      status: "success",
      sessionId: null,
    });
    assert.equal(second.usageId, first.usageId, "应返回已有 usage 行");
    assert.equal(second.ledgerId, first.ledgerId, "应返回已有 ledger 行");
    assert.equal(second.debitedCredits, null);
    assert.equal(second.balanceAfter, null);
    assert.equal(second.clamped, false);

    // users.credits 没被二次扣 → 仍 800
    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1",
      [uid.toString()],
    );
    assert.equal(u.rows[0].credits, "800");

    // ledger 仅 1 行
    const led = await query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM credit_ledger WHERE user_id=$1",
      [uid.toString()],
    );
    assert.equal(led.rows[0].c, "1");
  });

  test("clamp: 余额 < cost → debit 夹到 balance, balanceAfter=0, ledger memo 含 'clamped'", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("clamp@example.com", 100n);
    const acctId = await createClaudeAccount("clamp-acct");

    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: acctId,
      requestId: "req-clamp-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 300n,
      status: "success",
      sessionId: null,
    });

    assert.equal(result.debitedCredits, 100n, "debit 夹到 balance");
    assert.equal(result.balanceAfter, 0n);
    assert.equal(result.clamped, true);

    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1",
      [uid.toString()],
    );
    assert.equal(u.rows[0].credits, "0");

    const led = await query<{ delta: string; memo: string | null }>(
      "SELECT delta::text AS delta, memo FROM credit_ledger WHERE user_id=$1",
      [uid.toString()],
    );
    assert.equal(led.rows[0].delta, "-100");
    assert.ok(led.rows[0].memo !== null);
    assert.equal(
      led.rows[0].memo,
      "cost=300 clamped requested=300 total=100",
      "clamp memo keeps both requested cost and the actually available total",
    );
  });

  test("DeepSeek path: accountId=null → usage_records.account_id IS NULL, debit 正常", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("deepseek@example.com", 500n);

    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: null,
      requestId: "req-ds-1",
      model: "deepseek-chat",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 150n,
      status: "success",
      sessionId: null,
    });

    assert.equal(result.debitedCredits, 150n);
    assert.equal(result.balanceAfter, 350n);

    const ur = await query<{ account_id: string | null }>(
      "SELECT account_id::text AS account_id FROM usage_records WHERE id=$1",
      [result.usageId.toString()],
    );
    assert.equal(ur.rows[0].account_id, null);

    // ledger 仍写
    const led = await query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM credit_ledger WHERE user_id=$1",
      [uid.toString()],
    );
    assert.equal(led.rows[0].c, "1");
  });

  test("status='billing_failed': 只写 usage_records, 不走 ledger, users.credits 未变", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("bf@example.com", 1000n);
    const acctId = await createClaudeAccount("bf-acct");

    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: acctId,
      requestId: "req-bf-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 200n,
      status: "billing_failed",
      sessionId: null,
    });

    assert.equal(result.ledgerId, null);
    assert.equal(result.debitedCredits, null);
    assert.equal(result.balanceAfter, null);
    assert.equal(result.clamped, false);
    assert.ok(result.usageId > 0n);

    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1",
      [uid.toString()],
    );
    assert.equal(u.rows[0].credits, "1000", "users.credits 未变");

    const led = await query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM credit_ledger WHERE user_id=$1",
      [uid.toString()],
    );
    assert.equal(led.rows[0].c, "0");

    const ur = await query<{ status: string; ledger_id: string | null }>(
      "SELECT status, ledger_id::text AS ledger_id FROM usage_records WHERE id=$1",
      [result.usageId.toString()],
    );
    assert.equal(ur.rows[0].status, "billing_failed");
    assert.equal(ur.rows[0].ledger_id, null);
  });

  test("status='error': 同 billing_failed,不走 ledger", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("err@example.com", 1000n);
    const acctId = await createClaudeAccount("err-acct");

    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: acctId,
      requestId: "req-err-1",
      model: "test-model",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 200n,
      status: "error",
      sessionId: null,
    });

    assert.equal(result.ledgerId, null);
    assert.equal(result.debitedCredits, null);
    assert.equal(result.balanceAfter, null);
    assert.ok(result.usageId > 0n);

    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1",
      [uid.toString()],
    );
    assert.equal(u.rows[0].credits, "1000");
  });

  test("cost=0 + success: 写 usage_records 但不写 ledger", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("zero@example.com", 1000n);
    const acctId = await createClaudeAccount("zero-acct");

    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: acctId,
      requestId: "req-zero-1",
      model: "test-model",
      usage: makeUsage(0, 0),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 0n,
      status: "success",
      sessionId: null,
    });

    assert.equal(result.ledgerId, null);
    assert.equal(result.debitedCredits, null);
    assert.equal(result.balanceAfter, null);
    assert.ok(result.usageId > 0n);

    const u = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id=$1",
      [uid.toString()],
    );
    assert.equal(u.rows[0].credits, "1000");

    const led = await query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM credit_ledger WHERE user_id=$1",
      [uid.toString()],
    );
    assert.equal(led.rows[0].c, "0");
  });

  test("release-bound verification sponsorship preserves nominal cost and never debits", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("v5-evals@example.com", 1000n);
    const sessionPrefix = "e2e-aaaaaaaaaaaaaaaaaaaa-";
    const sessionId = `${sessionPrefix}deepseek`;
    await query(
      `UPDATE deploy_state
          SET generation=7, phase='stable', active_slot='A', active_release='/srv/rel-sponsored-test',
              candidate_slot=NULL, candidate_release=NULL
        WHERE singleton=true`,
    );
    await query(
      `INSERT INTO verification_runs
         (token_hash,user_id,session_prefix,allowed_models,expected_release,
          expected_generation,approval_ref,expires_at)
       VALUES (encode(public.digest(convert_to($1,'UTF8'),'sha256'),'hex'),$2,$1,
               ARRAY['deepseek-v4-flash','gpt-6-luna']::text[],
               '/srv/rel-sponsored-test',7,'test:verification',NOW()+INTERVAL '10 minutes')`,
      [sessionPrefix, uid.toString()],
    );

    const sponsorship = await admitVerificationSponsorship(getPool(), {
      requestId: "req-sponsored-1",
      userId: uid,
      model: "deepseek-v4-flash",
      sessionId,
    });
    assert.ok(sponsorship);

    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: null,
      requestId: "req-sponsored-1",
      model: "deepseek-v4-flash",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 300n,
      status: "success",
      sessionId,
      verificationSponsorship: sponsorship,
    });
    assert.equal(result.ledgerId, null);
    assert.equal(result.debitedCredits, null);

    const row = await query<{
      cost_credits: string;
      would_have_cost_credits: string;
      verification_run_id: string;
      price_snapshot: Record<string, unknown>;
    }>(
      `SELECT cost_credits::text,would_have_cost_credits::text,
              verification_run_id::text,price_snapshot
         FROM usage_records WHERE id=$1`,
      [result.usageId.toString()],
    );
    assert.equal(row.rows[0].cost_credits, "0");
    assert.equal(row.rows[0].would_have_cost_credits, "300");
    assert.equal(row.rows[0].verification_run_id, sponsorship.runId);
    assert.equal(row.rows[0].price_snapshot.waived, "verification_sponsorship");

    const balance = await query<{ credits: string }>(
      "SELECT credits::text FROM users WHERE id=$1",
      [uid.toString()],
    );
    assert.equal(balance.rows[0].credits, "1000");
  });

  test("tampered verification snapshot fails closed to ordinary billing", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("v5-evals-tamper@example.com", 1000n);
    const prefix = "e2e-bbbbbbbbbbbbbbbbbbbb-";
    const sessionId = `${prefix}codex`;
    await query(
      `UPDATE deploy_state
          SET generation=8,phase='stable',active_slot='A',active_release='/srv/rel-tamper-test',
              candidate_slot=NULL,candidate_release=NULL
        WHERE singleton=true`,
    );
    await query(
      `INSERT INTO verification_runs
         (token_hash,user_id,session_prefix,allowed_models,expected_release,
          expected_generation,approval_ref,expires_at)
       VALUES (encode(public.digest(convert_to($1,'UTF8'),'sha256'),'hex'),$2,$1,
               ARRAY['deepseek-v4-flash','gpt-6-luna']::text[],
               '/srv/rel-tamper-test',8,'test:tamper',NOW()+INTERVAL '10 minutes')`,
      [prefix, uid.toString()],
    );
    const sponsorship = await admitVerificationSponsorship(getPool(), {
      requestId: "req-sponsored-tamper",
      userId: uid,
      model: "gpt-6-luna",
      sessionId,
    });
    assert.ok(sponsorship);

    const result = await settleUsageAndLedger(getPool(), {
      userId: uid,
      accountId: null,
      requestId: "req-sponsored-tamper",
      model: "gpt-6-luna",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 300n,
      status: "success",
      sessionId,
      verificationSponsorship: { ...sponsorship, releaseId: "/srv/rel-forged" },
    });
    assert.equal(result.debitedCredits, 300n);
    assert.ok(result.ledgerId);
    const row = await query<{
      cost: string;
      run_id: string | null;
      nominal: string | null;
    }>(
      `SELECT cost_credits::text AS cost,verification_run_id::text AS run_id,
              would_have_cost_credits::text AS nominal
         FROM usage_records WHERE id=$1`,
      [result.usageId.toString()],
    );
    assert.deepEqual(row.rows[0], { cost: "300", run_id: null, nominal: null });
  });

  test("lease-only CCB sponsorship restores exact dispatch and sponsors multiple upstream requests", async (t) => {
    if (skipIfNoPg(t)) return;
    const turn = await createVerificationCcbTurn({
      email: "v5-evals-lease@example.com",
      prefix: "e2e-cccccccccccccccccccc-",
      generation: 21,
      authorityTurnId: "c".repeat(32),
    });

    const first = await resolveAuthorityTurnDispatchSponsorship(getPool(), {
      requestId: "lease-request-1",
      userId: turn.uid,
      model: "deepseek-v4-flash",
      canonicalModel: "deepseek-v4-flash",
      authorityTurnId: turn.binding.authorityTurnId,
    });
    const second = await resolveAuthorityTurnDispatchSponsorship(getPool(), {
      requestId: "lease-request-2",
      userId: turn.uid,
      model: "deepseek-v4-flash",
      canonicalModel: "deepseek-v4-flash",
      authorityTurnId: turn.binding.authorityTurnId,
    });
    assert.equal(first.kind, "admitted");
    assert.equal(second.kind, "admitted");
    if (first.kind !== "admitted" || second.kind !== "admitted") return;
    assert.deepEqual(first.dispatchIdentity, {
      dispatchId: turn.dispatchId,
      attemptNo: 1,
      sessionId: turn.sessionId,
    });
    assert.equal(second.dispatchIdentity.dispatchId, turn.dispatchId);

    const result = await settleUsageAndLedger(getPool(), {
      userId: turn.uid,
      accountId: null,
      requestId: first.sponsorship.requestId,
      model: "deepseek-v4-flash",
      usage: makeUsage(),
      snapshotJson: SNAPSHOT_JSON,
      costCredits: 300n,
      status: "success",
      sessionId: turn.sessionId,
      dispatchId: turn.dispatchId,
      attemptNo: 1,
      verificationSponsorship: first.sponsorship,
    });
    const evidence = await query<{
      cost: string; nominal: string; dispatch_id: string; attempt_no: number; run_id: string;
    }>(
      `SELECT cost_credits::text AS cost,would_have_cost_credits::text AS nominal,
              dispatch_id::text,attempt_no,verification_run_id::text AS run_id
         FROM usage_records WHERE id=$1`,
      [result.usageId.toString()],
    );
    assert.deepEqual(evidence.rows[0], {
      cost: "0",
      nominal: "300",
      dispatch_id: turn.dispatchId,
      attempt_no: 1,
      run_id: first.sponsorship.runId,
    });
    const requestCount = await query<{ count: string }>(
      "SELECT count(*)::text FROM verification_sponsored_requests WHERE run_id=$1",
      [first.sponsorship.runId],
    );
    assert.equal(requestCount.rows[0].count, "2");
  });

  test("ordinary lease-only CCB request restores durable dispatch without sponsorship", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("ordinary-lease@example.com", 1000n);
    const dispatchId = "00000000-0000-4000-8000-000000000024";
    const sessionId = "ordinary-lease-session";
    await query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,model,request_hash,
          billing_request_id,attempt_no,status,owner_id,lease_epoch,lease_until)
       VALUES ($1,$2,$3,'cmid-ordinary','main',NULL,$4,'billing-ordinary',1,
               'admitted','owner-ordinary',0,NOW()+INTERVAL '90 seconds')`,
      [dispatchId, uid.toString(), sessionId, "b".repeat(64)],
    );
    const binding = await bindAuthorityTurnDispatch(getPool(), {
      authorityTurnId: "4".repeat(32),
      dispatchId,
      userId: uid,
      sessionId,
      dispatchModel: null,
      canonicalModel: "glm-5.2",
      attemptNo: 1,
      ownerId: "owner-ordinary",
      leaseEpoch: 0,
    });
    const resolved = await resolveAuthorityTurnDispatchSponsorship(getPool(), {
      requestId: "ordinary-lease-request",
      userId: uid,
      model: "glm-5.2",
      canonicalModel: "glm-5.2",
      authorityTurnId: binding.authorityTurnId,
    });
    assert.equal(resolved.kind, "ineligible");
    if (resolved.kind === "ineligible") {
      assert.deepEqual(resolved.dispatchIdentity, { dispatchId, attemptNo: 1, sessionId });
    }
    const sponsored = await query<{ count: string }>(
      "SELECT count(*)::text FROM verification_sponsored_requests WHERE request_id='ordinary-lease-request'",
    );
    assert.equal(sponsored.rows[0].count, "0");
  });

  test("verification turn mapping rejects dispatch mismatch and concurrent turn-id reuse", async (t) => {
    if (skipIfNoPg(t)) return;
    const turn = await createVerificationCcbTurn({
      email: "v5-evals-conflict@example.com",
      prefix: "e2e-dddddddddddddddddddd-",
      generation: 22,
      authorityTurnId: "d".repeat(32),
    });

    await assert.rejects(
      bindAuthorityTurnDispatch(getPool(), {
        authorityTurnId: "e".repeat(32),
        dispatchId: turn.dispatchId,
        userId: turn.uid,
        sessionId: `${turn.sessionId}-wrong`,
        dispatchModel: "deepseek-v4-flash",
        canonicalModel: "deepseek-v4-flash",
        attemptNo: 1,
        ownerId: turn.ownerId,
        leaseEpoch: 0,
      }),
      VerificationSponsorshipInvariantError,
    );
    await query("DELETE FROM authority_turn_dispatches WHERE dispatch_id=$1", [turn.dispatchId]);

    const contenders = await Promise.allSettled([
      bindAuthorityTurnDispatch(getPool(), {
        authorityTurnId: "f".repeat(32),
        dispatchId: turn.dispatchId,
        userId: turn.uid,
        sessionId: turn.sessionId,
        dispatchModel: "deepseek-v4-flash",
        canonicalModel: "deepseek-v4-flash",
        attemptNo: 1,
        ownerId: turn.ownerId,
        leaseEpoch: 0,
      }),
      bindAuthorityTurnDispatch(getPool(), {
        authorityTurnId: "1".repeat(32),
        dispatchId: turn.dispatchId,
        userId: turn.uid,
        sessionId: turn.sessionId,
        dispatchModel: "deepseek-v4-flash",
        canonicalModel: "deepseek-v4-flash",
        attemptNo: 1,
        ownerId: turn.ownerId,
        leaseEpoch: 0,
      }),
    ]);
    assert.equal(contenders.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(contenders.filter((x) => x.status === "rejected").length, 1);
    assert.ok(contenders.some(
      (x) => x.status === "rejected" && x.reason instanceof VerificationSponsorshipInvariantError,
    ));
    const count = await query<{ count: string }>(
      "SELECT count(*)::text FROM authority_turn_dispatches WHERE dispatch_id=$1",
      [turn.dispatchId],
    );
    assert.equal(count.rows[0].count, "1");
  });

  test("cron-origin placeholder is adopted onto the live conn then bound", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("cron-origin-adopt@example.com", 1000n);
    const dispatchId = "00000000-0000-4000-8000-000000000091";
    const sessionId = "cron-origin-adopt-session";
    await query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,model,request_hash,
          billing_request_id,attempt_no,status,owner_id,lease_epoch,lease_until)
       VALUES ($1,$2,$3,'cmid-cron-adopt','main',NULL,$4,'billing-cron-adopt',1,
               'admitted','cron-origin:cmid-cron-adopt',0,NULL)`,
      [dispatchId, uid.toString(), sessionId, "c".repeat(64)],
    );
    const binding = await bindAuthorityTurnDispatch(getPool(), {
      authorityTurnId: "9".repeat(32),
      dispatchId,
      userId: uid,
      sessionId,
      dispatchModel: null,
      canonicalModel: "glm-5.2",
      attemptNo: 1,
      ownerId: "conn-cron-live",
      leaseEpoch: 0,
    });
    assert.equal(binding.dispatchId, dispatchId);
    const adopted = await query<{
      owner_id: string; model: string | null; lease_until: Date | null;
    }>(
      `SELECT owner_id, model, lease_until FROM turn_dispatches WHERE dispatch_id=$1`,
      [dispatchId],
    );
    assert.equal(adopted.rows[0].owner_id, "conn-cron-live");
    assert.equal(adopted.rows[0].model, null);
    assert.ok(adopted.rows[0].lease_until !== null && adopted.rows[0].lease_until.getTime() > Date.now());
  });

  test("cron-origin concurrent adoption has a single winner", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("cron-origin-race@example.com", 1000n);
    const dispatchId = "00000000-0000-4000-8000-000000000092";
    const sessionId = "cron-origin-race-session";
    await query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,model,request_hash,
          billing_request_id,attempt_no,status,owner_id,lease_epoch,lease_until)
       VALUES ($1,$2,$3,'cmid-cron-race','main',NULL,$4,'billing-cron-race',1,
               'admitted','cron-origin:cmid-cron-race',0,NULL)`,
      [dispatchId, uid.toString(), sessionId, "d".repeat(64)],
    );
    const contenders = await Promise.allSettled([
      bindAuthorityTurnDispatch(getPool(), {
        authorityTurnId: "8".repeat(32),
        dispatchId,
        userId: uid,
        sessionId,
        dispatchModel: null,
        canonicalModel: "glm-5.2",
        attemptNo: 1,
        ownerId: "conn-cron-a",
        leaseEpoch: 0,
      }),
      bindAuthorityTurnDispatch(getPool(), {
        authorityTurnId: "7".repeat(32),
        dispatchId,
        userId: uid,
        sessionId,
        dispatchModel: null,
        canonicalModel: "glm-5.2",
        attemptNo: 1,
        ownerId: "conn-cron-b",
        leaseEpoch: 0,
      }),
    ]);
    assert.equal(contenders.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(contenders.filter((x) => x.status === "rejected").length, 1);
    const winner = await query<{ owner_id: string }>(
      `SELECT owner_id FROM turn_dispatches WHERE dispatch_id=$1`,
      [dispatchId],
    );
    assert.ok(winner.rows[0].owner_id === "conn-cron-a" || winner.rows[0].owner_id === "conn-cron-b");
    const mapped = await query<{ count: string }>(
      "SELECT count(*)::text FROM authority_turn_dispatches WHERE dispatch_id=$1",
      [dispatchId],
    );
    assert.equal(mapped.rows[0].count, "1");
  });

  test("ordinary owner/lease/model mismatch still rejects after cron-origin adoption exists", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("cron-origin-fence@example.com", 1000n);
    const dispatchId = "00000000-0000-4000-8000-000000000093";
    const sessionId = "cron-origin-fence-session";
    await query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,model,request_hash,
          billing_request_id,attempt_no,status,owner_id,lease_epoch,lease_until)
       VALUES ($1,$2,$3,'cmid-cron-fence','main','glm-5.2',$4,'billing-cron-fence',1,
               'admitted','owner-real',0,NOW()+INTERVAL '90 seconds')`,
      [dispatchId, uid.toString(), sessionId, "e".repeat(64)],
    );
    await assert.rejects(
      bindAuthorityTurnDispatch(getPool(), {
        authorityTurnId: "6".repeat(32),
        dispatchId,
        userId: uid,
        sessionId,
        dispatchModel: "glm-5.2",
        canonicalModel: "glm-5.2",
        attemptNo: 1,
        ownerId: "owner-other",
        leaseEpoch: 0,
      }),
      VerificationSponsorshipInvariantError,
    );
    await assert.rejects(
      bindAuthorityTurnDispatch(getPool(), {
        authorityTurnId: "5".repeat(32),
        dispatchId,
        userId: uid,
        sessionId,
        dispatchModel: "deepseek-v4-flash",
        canonicalModel: "glm-5.2",
        attemptNo: 1,
        ownerId: "owner-real",
        leaseEpoch: 0,
      }),
      VerificationSponsorshipInvariantError,
    );
    await query(
      `UPDATE turn_dispatches SET lease_until=NOW()-INTERVAL '5 seconds' WHERE dispatch_id=$1`,
      [dispatchId],
    );
    await assert.rejects(
      bindAuthorityTurnDispatch(getPool(), {
        authorityTurnId: "4".repeat(32),
        dispatchId,
        userId: uid,
        sessionId,
        dispatchModel: "glm-5.2",
        canonicalModel: "glm-5.2",
        attemptNo: 1,
        ownerId: "owner-real",
        leaseEpoch: 0,
      }),
      VerificationSponsorshipInvariantError,
    );
  });

  test("lease-only mapping distinguishes missing, identity conflict, and expired-run billing", async (t) => {
    if (skipIfNoPg(t)) return;
    const turn = await createVerificationCcbTurn({
      email: "v5-evals-expired@example.com",
      prefix: "e2e-eeeeeeeeeeeeeeeeeeee-",
      generation: 23,
      authorityTurnId: "2".repeat(32),
    });
    const missing = await resolveAuthorityTurnDispatchSponsorship(getPool(), {
      requestId: "lease-missing",
      userId: turn.uid,
      model: "deepseek-v4-flash",
      canonicalModel: "deepseek-v4-flash",
      authorityTurnId: "3".repeat(32),
    });
    assert.deepEqual(missing, { kind: "missing" });

    const conflict = await resolveAuthorityTurnDispatchSponsorship(getPool(), {
      requestId: "lease-conflict",
      userId: turn.uid + 1n,
      model: "deepseek-v4-flash",
      canonicalModel: "deepseek-v4-flash",
      authorityTurnId: turn.binding.authorityTurnId,
    });
    assert.equal(conflict.kind, "conflict");

    // 同一 turn 的 aux 请求(CCB SMALL_FAST / cursor 子 agent 钉的次级模型):请求模型 != turn 主模型。
    // 调用方(proxy)必须把票据里的 turn 主模型作 canonicalModel 传入 —— 身份匹配、回收 dispatch
    // 身份,但因请求模型不是 turn 主模型而 ineligible(不给 sponsorship),**绝不能**是 conflict。
    const aux = await resolveAuthorityTurnDispatchSponsorship(getPool(), {
      requestId: "lease-aux",
      userId: turn.uid,
      model: "gpt-6-luna",
      canonicalModel: "deepseek-v4-flash",
      authorityTurnId: turn.binding.authorityTurnId,
    });
    assert.equal(aux.kind, "ineligible");
    if (aux.kind === "ineligible") {
      assert.equal(aux.dispatchIdentity.dispatchId, turn.dispatchId);
      assert.equal(aux.dispatchIdentity.sessionId, turn.sessionId);
    }
    // 反例:拿请求模型当 canonicalModel 比对(2026-09-03 之前 proxy 的写法)会被判成身份冲突 → 409。
    const auxAsCanonical = await resolveAuthorityTurnDispatchSponsorship(getPool(), {
      requestId: "lease-aux-wrong-canonical",
      userId: turn.uid,
      model: "gpt-6-luna",
      canonicalModel: "gpt-6-luna",
      authorityTurnId: turn.binding.authorityTurnId,
    });
    assert.equal(auxAsCanonical.kind, "conflict");
    const auxSponsored = await query<{ count: string }>(
      "SELECT count(*)::text FROM verification_sponsored_requests WHERE request_id IN ('lease-aux','lease-aux-wrong-canonical')",
    );
    assert.equal(auxSponsored.rows[0].count, "0");

    await query(
      "UPDATE verification_runs SET status='failed',closed_at=NOW() WHERE id=$1",
      [turn.runId],
    );
    const expired = await resolveAuthorityTurnDispatchSponsorship(getPool(), {
      requestId: "lease-expired",
      userId: turn.uid,
      model: "deepseek-v4-flash",
      canonicalModel: "deepseek-v4-flash",
      authorityTurnId: turn.binding.authorityTurnId,
    });
    assert.equal(expired.kind, "ineligible");
    if (expired.kind === "ineligible") {
      assert.equal(expired.dispatchIdentity.dispatchId, turn.dispatchId);
    }
    const sponsored = await query<{ count: string }>(
      "SELECT count(*)::text FROM verification_sponsored_requests WHERE request_id='lease-expired'",
    );
    assert.equal(sponsored.rows[0].count, "0");
  });

  test("OCV5-1502: widened checks retain historical gpt-5.6-luna rows while runtime sponsorship admits only gpt-6-luna", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = await createUser("v5-evals-ocv5-1502@example.com", 1000n);
    const legacyPrefix = "e2e-cccccccccccccccccccc-";
    const activePrefix = "e2e-dddddddddddddddddddd-";
    await query(
      `UPDATE deploy_state
          SET generation=1502, phase='stable', active_slot='A', active_release='/srv/rel-1502',
              candidate_slot=NULL, candidate_release=NULL
        WHERE singleton=true`,
    );
    const legacyRun = await query<{ id: string }>(
      `INSERT INTO verification_runs
         (token_hash,user_id,session_prefix,allowed_models,expected_release,
          expected_generation,approval_ref,expires_at)
       VALUES (encode(public.digest(convert_to($1,'UTF8'),'sha256'),'hex'),$2,$1,
               ARRAY['deepseek-v4-flash','gpt-5.6-luna']::text[],
               '/srv/rel-1502',1502,'test:legacy-row',NOW()+INTERVAL '10 minutes')
       RETURNING id::text`,
      [legacyPrefix, uid.toString()],
    );
    await query(
      `INSERT INTO verification_sponsored_requests
         (request_id,run_id,user_id,model,session_id,release_id,generation)
       VALUES ('req-legacy-1502',$1,$2,'gpt-5.6-luna',$3,'/srv/rel-1502',1502)`,
      [legacyRun.rows[0].id, uid.toString(), `${legacyPrefix}codex`],
    );
    const retiredAdmitted = await admitVerificationSponsorship(getPool(), {
      requestId: "req-retired-1502",
      userId: uid,
      model: "gpt-5.6-luna",
      sessionId: `${legacyPrefix}codex`,
    });
    assert.equal(retiredAdmitted, null);

    await query(
      `INSERT INTO verification_runs
         (token_hash,user_id,session_prefix,allowed_models,expected_release,
          expected_generation,approval_ref,expires_at)
       VALUES (encode(public.digest(convert_to($1,'UTF8'),'sha256'),'hex'),$2,$1,
               ARRAY['deepseek-v4-flash','gpt-6-luna']::text[],
               '/srv/rel-1502',1502,'test:active-1502',NOW()+INTERVAL '10 minutes')`,
      [activePrefix, uid.toString()],
    );
    const activeAdmitted = await admitVerificationSponsorship(getPool(), {
      requestId: "req-active-1502",
      userId: uid,
      model: "gpt-6-luna",
      sessionId: `${activePrefix}codex`,
    });
    assert.ok(activeAdmitted);
    assert.equal(activeAdmitted.model, "gpt-6-luna");
  });
});
