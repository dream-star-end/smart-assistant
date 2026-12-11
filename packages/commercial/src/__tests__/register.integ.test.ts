import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createPool, closePool, setPoolOverride, resetPool } from "../db/index.js";
import { query } from "../db/queries.js";
import { runMigrations } from "../db/migrate.js";
import { register, RegisterError, isEmailDomainBlocked } from "../auth/register.js";
import { verifyPassword } from "../auth/passwords.js";
import type { Mailer, MailMessage } from "../auth/mail.js";
import { resetTestSchemaForTest } from "./helpers/db.js";
import { prepareAuthRowResetForTest } from "./helpers/authRows.js";

/**
 * T-12 集成测试:注册流程端到端打通真 Postgres。
 *
 * 验收(对应 07-TASKS T-12):
 *   1. 成功注册 → users 出 1 行(email_verified=false), email_verifications 出 1 行
 *      (purpose=verify_email, used_at IS NULL),mailer 被调用一次,正文含验证 URL。
 *   2. 同邮箱重复注册 → RegisterError code=CONFLICT,且数据库不出现第二行 user。
 *   3. 弱密码(<8) → RegisterError code=VALIDATION,无副作用。
 *
 * 全部用 turnstileBypass=true 跳过外部 CF 调用。
 * Mailer 用本地 capture 实现,不污染 stdout。
 */

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  "postgres://test:test@127.0.0.1:55432/openclaude_test";

const REQUIRE_TEST_DB =
  process.env.CI === "true" || process.env.REQUIRE_TEST_DB === "1";

let pgAvailable = false;
let testIpSeq = 0;
/** 每次一个新 IP:这里的用例不验同 IP 上限,不让它们互相占名额。 */
function nextTestIp(): string {
  testIpSeq += 1;
  return `198.51.${Math.floor(testIpSeq / 250)}.${(testIpSeq % 250) + 1}`;
}
let resetAuthRows: (() => Promise<void>) | undefined;

async function cleanCommercialSchema(): Promise<void> {
  await resetTestSchemaForTest();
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

class CapturingMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  /** 设为 true 让下一次 send 抛错(测试 mailer 失败的非致命行为) */
  failNext = false;
  async send(msg: MailMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("simulated SMTP outage");
    }
    this.sent.push(msg);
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
  const pool = createPool({ connectionString: TEST_DB_URL, max: 5 });
  setPoolOverride(pool);
  await cleanCommercialSchema();
  await runMigrations();
  resetAuthRows = await prepareAuthRowResetForTest();
});

after(async () => {
  if (pgAvailable) {
    try { await cleanCommercialSchema(); } catch { /* ignore */ }
    await closePool();
  }
});

beforeEach(async () => {
  if (!pgAvailable) return;
  assert.ok(resetAuthRows, "real auth fixture setup must finish before each case");
  await resetAuthRows();
});

function skipIfNoPg(t: { skip: (reason: string) => void }): boolean {
  if (!pgAvailable) {
    t.skip("pg not running");
    return true;
  }
  return false;
}

describe("auth.register (integ)", () => {
  test("happy path: user + email_verifications inserted, mailer called with verify URL", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    const result = await register(
      {
        email: "alice@example.com",
        password: "correct horse battery staple",
        turnstile_token: "ignored-because-bypass",
      },
      {
        mailer,
        turnstileBypass: true, remoteIp: nextTestIp(),
        verifyEmailUrlBase: "https://claudeai.chat",
      },
    );

    assert.ok(result.user_id);
    assert.equal(result.verify_email_sent, true);

    const u = await query<{
      id: string;
      email: string;
      email_verified: boolean;
      password_hash: string;
      role: string;
      status: string;
    }>(
      "SELECT id::text AS id, email, email_verified, password_hash, role, status FROM users WHERE email = $1",
      ["alice@example.com"],
    );
    assert.equal(u.rows.length, 1);
    assert.equal(u.rows[0].id, result.user_id);
    assert.equal(u.rows[0].email_verified, false);
    assert.equal(u.rows[0].role, "user");
    assert.equal(u.rows[0].status, "active");

    // v3 退役:新号建号即 v5 原生(v5_migrated_at 非空 + status=migrated),
    // 满足 0099 consistency CHECK,永不落 v3。
    const v5row = await query<{ migrated_at: string | null; mstatus: string | null }>(
      "SELECT v5_migrated_at::text AS migrated_at, v5_migration_status AS mstatus FROM users WHERE id = $1",
      [result.user_id],
    );
    assert.notEqual(v5row.rows[0].migrated_at, null, "新号应即 v5 原生(v5_migrated_at 非空)");
    assert.equal(v5row.rows[0].mstatus, "migrated");

    // 2026-04-29 反薅羊毛改造:注册时不再发赠金,credits=0,ledger 0 行。
    // 赠金延后到 verifyEmail 时刻发(防"批量注册不读邮件"的薅羊毛 pipeline)。
    const credRow = await query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id = $1",
      [result.user_id],
    );
    assert.equal(credRow.rows[0].credits, "0", "register 不再即时发赠金,credits=0");
    const ledRows = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM credit_ledger WHERE user_id = $1",
      [result.user_id],
    );
    assert.equal(ledRows.rows[0].cnt, "0", "register 不应写任何 ledger 行");
    // password 真的被 argon2 哈希了
    assert.match(u.rows[0].password_hash, /^\$argon2id\$/);
    assert.equal(
      await verifyPassword("correct horse battery staple", u.rows[0].password_hash),
      true,
    );

    const ev = await query<{
      cnt: string;
      purpose: string;
      used_at: string | null;
    }>(
      `SELECT COUNT(*)::text AS cnt, MIN(purpose) AS purpose, MIN(used_at::text) AS used_at
         FROM email_verifications WHERE user_id = $1`,
      [result.user_id],
    );
    assert.equal(ev.rows[0].cnt, "1");
    assert.equal(ev.rows[0].purpose, "verify_email");
    assert.equal(ev.rows[0].used_at, null);

    assert.equal(mailer.sent.length, 1);
    assert.equal(mailer.sent[0].to, "alice@example.com");
    // 2026-04-23:注册邮件从 link 改为 6 位数字 code。正文必须:
    //   (a) 含 6 位数字验证码(四空格缩进行)
    //   (b) 主动提示检查垃圾邮件箱(boss 明确要求)
    //   (c) 不再出现 http/https 链接(别再留旧模板残骸混淆用户)
    // 2026-09-04 OCV5-97:文案补全过期重发/勿转发/落款;subject 不含验证码。
    assert.equal(mailer.sent[0].subject, "[从简] 邮箱验证码 · 完成注册");
    assert.doesNotMatch(mailer.sent[0].subject, /\d{6}/, "subject 不得含验证码");
    assert.match(mailer.sent[0].text, /\n {4}(\d{6})\n/, "邮件必须含 6 位验证码");
    assert.match(mailer.sent[0].text, /垃圾邮件|Spam/, "邮件必须提示检查垃圾邮箱");
    assert.doesNotMatch(mailer.sent[0].text, /https?:\/\//, "不应再有 URL 链接");
    assert.match(mailer.sent[0].text, /重新发送/, "须提示过期后可重新发送");
    assert.match(mailer.sent[0].text, /不要把验证码转发/, "须提示勿转发验证码");
    assert.match(mailer.sent[0].text, /账号不会被激活/);
    assert.match(mailer.sent[0].text, /—— 从简 团队\nclaudeai\.chat/);
    // OCV5-363:同时带 HTML 卡片版,验证码与文本版一致。
    const textCode = mailer.sent[0].text.match(/\n {4}(\d{6})\n/)?.[1] ?? "";
    assert.ok(mailer.sent[0].html?.includes(`>${textCode}<`), "html 必须含同一个验证码");
    // 邮件正文中的 raw code 不能等于 DB 里的 token_hash(存的是 sha256 hex)
    const code = mailer.sent[0].text.match(/\n {4}(\d{6})\n/)?.[1] ?? "";
    assert.ok(code.length === 6);
    const hashRow = await query<{ token_hash: string }>(
      "SELECT token_hash FROM email_verifications WHERE user_id = $1",
      [result.user_id],
    );
    assert.notEqual(code, hashRow.rows[0].token_hash, "raw code must not equal stored hash");
  });

  test("display_name <=32 is persisted; omitted/blank stays NULL", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    const named = await register(
      {
        email: "nick@example.com",
        password: "correct horse battery staple",
        turnstile_token: "tok",
        display_name: "  小明同学  ",
      },
      { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
    );
    const namedRow = await query<{ display_name: string | null }>(
      "SELECT display_name FROM users WHERE id = $1",
      [named.user_id],
    );
    assert.equal(namedRow.rows[0].display_name, "小明同学");

    const anon = await register(
      {
        email: "nonick@example.com",
        password: "correct horse battery staple",
        turnstile_token: "tok",
        display_name: "   ",
      },
      { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
    );
    const anonRow = await query<{ display_name: string | null }>(
      "SELECT display_name FROM users WHERE id = $1",
      [anon.user_id],
    );
    assert.equal(anonRow.rows[0].display_name, null);
  });

  test("display_name longer than 32 -> VALIDATION, no DB write", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    await assert.rejects(
      register(
        {
          email: "longnick@example.com",
          password: "correct horse battery staple",
          turnstile_token: "tok",
          display_name: "n".repeat(33),
        },
        { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
      ),
      (err: unknown) => err instanceof RegisterError && err.code === "VALIDATION",
    );
    const u = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM users WHERE email = $1",
      ["longnick@example.com"],
    );
    assert.equal(u.rows[0].cnt, "0");
  });

  test("terms consent(0125): terms_version 有值 → 两列同落;缺省 → 两列 NULL", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    const withTerms = await register(
      {
        email: "consent@example.com",
        password: "correct horse battery staple",
        turnstile_token: "ignored-because-bypass",
        terms_version: "2026-07-10",
      },
      { mailer, turnstileBypass: true, remoteIp: nextTestIp(), verifyEmailUrlBase: "https://claudeai.chat" },
    );
    const withoutTerms = await register(
      {
        email: "legacy-bundle@example.com",
        password: "correct horse battery staple",
        turnstile_token: "ignored-because-bypass",
      },
      { mailer, turnstileBypass: true, remoteIp: nextTestIp(), verifyEmailUrlBase: "https://claudeai.chat" },
    );

    const rows = await query<{ id: string; tv: string | null; ta: string | null }>(
      `SELECT id::text AS id, terms_version AS tv, terms_accepted_at::text AS ta
         FROM users WHERE id = ANY($1::bigint[]) ORDER BY id`,
      [[withTerms.user_id, withoutTerms.user_id]],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r]));
    const a = byId.get(withTerms.user_id)!;
    assert.equal(a.tv, "2026-07-10");
    assert.notEqual(a.ta, null, "带 terms_version 注册必须落 terms_accepted_at");
    const b = byId.get(withoutTerms.user_id)!;
    assert.equal(b.tv, null, "缺省 terms_version 不得伪造留证");
    assert.equal(b.ta, null);
  });

  test("email is normalized: trim + toLowerCase before insert", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    await register(
      {
        email: "  Bob@Example.COM  ",
        password: "another good one",
        turnstile_token: "tok",
      },
      { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
    );
    const u = await query<{ email: string }>("SELECT email FROM users");
    assert.equal(u.rows.length, 1);
    assert.equal(u.rows[0].email, "bob@example.com");
  });

  test("duplicate email → RegisterError code=CONFLICT, no second row inserted", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    await register(
      {
        email: "carol@example.com",
        password: "first password ok",
        turnstile_token: "tok",
      },
      { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
    );

    await assert.rejects(
      register(
        {
          email: "carol@example.com",
          password: "second password also ok",
          turnstile_token: "tok",
        },
        { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
      ),
      (err: unknown) =>
        err instanceof RegisterError && err.code === "CONFLICT",
    );

    const cnt = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM users WHERE email = $1",
      ["carol@example.com"],
    );
    assert.equal(cnt.rows[0].cnt, "1");
    // 也不应留下"幽灵" verification 记录
    const ev = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM email_verifications",
    );
    assert.equal(ev.rows[0].cnt, "1", "second register must not leave dangling verification");
    // 2026-04-29 反薅羊毛改造后:register 完全不写 ledger,无论第一次还是
    // 第二次(23505 回滚)都不会留 promotion 行。
    const ledCnt = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM credit_ledger WHERE reason = 'promotion'",
    );
    assert.equal(ledCnt.rows[0].cnt, "0", "register 不应写任何 promotion ledger 行");
  });

  test("weak password (<8 chars) → RegisterError code=VALIDATION, no DB writes", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    await assert.rejects(
      register(
        {
          email: "dan@example.com",
          password: "short",
          turnstile_token: "tok",
        },
        { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
      ),
      (err: unknown) => {
        if (!(err instanceof RegisterError)) return false;
        if (err.code !== "VALIDATION") return false;
        // issues 应该指出 password 字段
        return Array.isArray(err.issues) && err.issues.some((i) => i.path === "password");
      },
    );

    const u = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM users",
    );
    assert.equal(u.rows[0].cnt, "0");
    assert.equal(mailer.sent.length, 0);
  });

  test("invalid email format → RegisterError code=VALIDATION", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    await assert.rejects(
      register(
        {
          email: "not-an-email",
          password: "long enough password",
          turnstile_token: "tok",
        },
        { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
      ),
      (err: unknown) =>
        err instanceof RegisterError &&
        err.code === "VALIDATION" &&
        Array.isArray(err.issues) &&
        err.issues.some((i) => i.path === "email"),
    );
  });

  test("missing turnstile token → RegisterError code=VALIDATION", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    await assert.rejects(
      register(
        {
          email: "eve@example.com",
          password: "reasonable password",
          turnstile_token: "",
        },
        { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
      ),
      (err: unknown) =>
        err instanceof RegisterError && err.code === "VALIDATION",
    );
  });

  test("mailer failure does NOT roll back user creation; result.verify_email_sent=false", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    mailer.failNext = true;
    const result = await register(
      {
        email: "frank@example.com",
        password: "yet another password",
        turnstile_token: "tok",
      },
      { mailer, turnstileBypass: true, remoteIp: nextTestIp() },
    );
    assert.equal(result.verify_email_sent, false);
    const u = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM users WHERE email = $1",
      ["frank@example.com"],
    );
    assert.equal(u.rows[0].cnt, "1", "user must persist even when mail fails");
    const ev = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM email_verifications",
    );
    assert.equal(ev.rows[0].cnt, "1", "verification token must still be created");
  });

  test("turnstile failure → RegisterError code=TURNSTILE_FAILED, no DB writes", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    // 不开 bypass,提供一个 fetch 返回 success=false
    const fetchImpl = ((_url: string) =>
      Promise.resolve(
        new Response(JSON.stringify({ success: false }), { status: 200 }),
      )) as unknown as typeof fetch;

    await assert.rejects(
      register(
        {
          email: "grace@example.com",
          password: "this is fine",
          turnstile_token: "anything",
        },
        {
          mailer,
          turnstileBypass: false,
          remoteIp: nextTestIp(),
          turnstileSecret: "fake-secret",
          fetchImpl,
        },
      ),
      (err: unknown) =>
        err instanceof RegisterError && err.code === "TURNSTILE_FAILED",
    );

    const u = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM users",
    );
    assert.equal(u.rows[0].cnt, "0");
    assert.equal(mailer.sent.length, 0);
  });

  // ─── 邮箱域名黑名单(反薅羊毛 — 2026-05-22) ─────────────────────────
  //
  // 三例覆盖:
  //   1. 精确根域命中 → 拒,且无 DB 副作用
  //   2. 子域 endsWith 命中 → 拒(`mx.tempmail.test` 命中规则 `tempmail.test`)
  //   3. 不命中(@gmail.com vs blocklist=['tempmail.test']) → 正常注册

  test("blocklist exact root domain → EMAIL_DOMAIN_BLOCKED, no DB writes", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    await assert.rejects(
      register(
        {
          email: "abuse@tempmail.test",
          password: "this is fine",
          turnstile_token: "tok",
        },
        {
          mailer,
          turnstileBypass: true, remoteIp: nextTestIp(),
          emailDomainBlocklist: ["tempmail.test"],
        },
      ),
      (err: unknown) => err instanceof RegisterError && err.code === "EMAIL_DOMAIN_BLOCKED",
    );
    const u = await query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM users");
    assert.equal(u.rows[0].cnt, "0");
    assert.equal(mailer.sent.length, 0);
  });

  test("blocklist suffix match: subdomain of blocked rule → EMAIL_DOMAIN_BLOCKED", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    await assert.rejects(
      register(
        {
          email: "abuse@mx.tempmail.test",
          password: "another fine one",
          turnstile_token: "tok",
        },
        {
          mailer,
          turnstileBypass: true, remoteIp: nextTestIp(),
          emailDomainBlocklist: ["tempmail.test"],
        },
      ),
      (err: unknown) => err instanceof RegisterError && err.code === "EMAIL_DOMAIN_BLOCKED",
    );
    const u = await query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM users");
    assert.equal(u.rows[0].cnt, "0");
  });

  test("blocklist non-match: unrelated domain → registers normally", async (t) => {
    if (skipIfNoPg(t)) return;
    const mailer = new CapturingMailer();
    const r = await register(
      {
        email: "innocent@gmail.com",
        password: "perfectly valid",
        turnstile_token: "tok",
      },
      {
        mailer,
        turnstileBypass: true, remoteIp: nextTestIp(),
        emailDomainBlocklist: ["tempmail.test"],
      },
    );
    assert.ok(r.user_id);
    assert.equal(r.verify_email_sent, true);
  });
});

// ─── isEmailDomainBlocked 纯函数单元测试(无 DB) ─────────────────────
describe("auth.register same-IP 24h sliding-window account cap (integ)", () => {
  const ip = "203.0.113.7";
  const registerFrom = (
    email: string,
    remoteIp: string | undefined,
    mailer = new CapturingMailer(),
    extra?: { enterpriseInvite?: boolean },
  ) =>
    register(
      { email, password: "supersecret", turnstile_token: "tok" },
      { mailer, turnstileBypass: true, remoteIp, ...extra },
    );
  const seedIpRows = async (
    targetIp: string,
    count: number,
    opts?: { prefix?: string; ageHours?: number; deleted?: boolean },
  ): Promise<void> => {
    const prefix = opts?.prefix ?? "seed";
    const createdExpr = opts?.ageHours ? `NOW() - INTERVAL '${opts.ageHours} hours'` : "NOW()";
    const deletedExpr = opts?.deleted ? "NOW()" : "NULL";
    for (let i = 0; i < count; i++) {
      await query(
        `INSERT INTO users(email, password_hash, registration_ip, created_at, deleted_at)
         VALUES ($1, 'x', $2::inet, ${createdExpr}, ${deletedExpr})`,
        [`${prefix}${i}@example.com`, targetIp],
      );
    }
  };
  const countUsers = async (): Promise<number> =>
    (await query<{ n: number }>("SELECT COUNT(*)::int AS n FROM users")).rows[0].n;
  const isIpLimit = (err: unknown): boolean =>
    err instanceof RegisterError && err.code === "IP_REGISTRATION_LIMIT";

  test("20 active accounts within 24h allowed, 21st refused without side effects", async (t) => {
    if (skipIfNoPg(t)) return;
    await seedIpRows(ip, 18);
    for (const n of [19, 20]) {
      await registerFrom(`cap${n}@example.com`, ip);
      const stored = await query<{ ip: string }>(
        "SELECT host(registration_ip) AS ip FROM users WHERE email = $1",
        [`cap${n}@example.com`],
      );
      assert.equal(stored.rows[0].ip, ip);
    }
    const mailer = new CapturingMailer();
    await assert.rejects(registerFrom("cap21@example.com", ip, mailer), isIpLimit);
    assert.equal(await countUsers(), 20);
    assert.equal(mailer.sent.length, 0);
  });

  test("accounts older than 24h or soft-deleted do not consume the 24h quota", async (t) => {
    if (skipIfNoPg(t)) return;
    await seedIpRows(ip, 20, { prefix: "old", ageHours: 25 });
    await seedIpRows(ip, 5, { prefix: "del", deleted: true });
    await registerFrom("fresh_after_window@example.com", ip);
    assert.equal(await countUsers(), 26);
  });

  test("enterprise invite registration is exempt from the pure IP cap", async (t) => {
    if (skipIfNoPg(t)) return;
    await seedIpRows(ip, 20);
    const res = await registerFrom("invitee@example.com", ip, new CapturingMailer(), {
      enterpriseInvite: true,
    });
    assert.ok(res.user_id);
  });

  test("a different IP keeps its own quota", async (t) => {
    if (skipIfNoPg(t)) return;
    await seedIpRows(ip, 20);
    await registerFrom("other@example.com", "203.0.113.8");
    assert.equal(await countUsers(), 21);
  });

  test("legacy rows with NULL registration_ip take no quota", async (t) => {
    if (skipIfNoPg(t)) return;
    for (const n of [1, 2, 3, 4]) {
      await query("INSERT INTO users(email, password_hash) VALUES ($1, 'x')", [`legacy${n}@example.com`]);
    }
    await seedIpRows(ip, 19);
    await registerFrom("fresh20@example.com", ip);
    await assert.rejects(registerFrom("fresh21@example.com", ip), isIpLimit);
  });

  test("two spellings of one IPv6 address share a quota", async (t) => {
    if (skipIfNoPg(t)) return;
    await seedIpRows("2001:db8::1", 18, { prefix: "v6seed" });
    await registerFrom("v6a@example.com", "2001:DB8:0:0::1");
    await registerFrom("v6b@example.com", "2001:0db8::0001");
    await assert.rejects(registerFrom("v6c@example.com", "2001:db8::1"), isIpLimit);
  });

  test("no usable client IP fails closed", async (t) => {
    if (skipIfNoPg(t)) return;
    await assert.rejects(registerFrom("noip@example.com", undefined), isIpLimit);
    await assert.rejects(registerFrom("unknown@example.com", "unknown"), isIpLimit);
    assert.equal(await countUsers(), 0);
  });

  test("concurrent registrations from one IP cannot overshoot the cap", async (t) => {
    if (skipIfNoPg(t)) return;
    await seedIpRows(ip, 17);
    const results = await Promise.allSettled(
      [1, 2, 3, 4, 5, 6].map((n) => registerFrom(`race${n}@example.com`, ip)),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
    for (const r of results) {
      if (r.status === "rejected") assert.ok(isIpLimit(r.reason));
    }
    assert.equal(await countUsers(), 20);
  });
});

describe("isEmailDomainBlocked", () => {
  test("平台系统主体域名始终保留，不依赖动态黑名单", () => {
    assert.equal(isEmailDomainBlocked("x@system.openclaude", []), true);
    assert.equal(isEmailDomainBlocked("x@sub.system.openclaude", []), true);
  });

  test("empty blocklist → never blocked", () => {
    assert.equal(isEmailDomainBlocked("anyone@any.com", []), false);
  });

  test("exact root domain match", () => {
    assert.equal(isEmailDomainBlocked("a@tempmail.com", ["tempmail.com"]), true);
  });

  test("subdomain endsWith match (boundary on '.')", () => {
    assert.equal(isEmailDomainBlocked("a@mx.tempmail.com", ["tempmail.com"]), true);
    assert.equal(isEmailDomainBlocked("a@x.y.tempmail.com", ["tempmail.com"]), true);
  });

  test("boundary: 'notfoo.com' must NOT match rule 'foo.com'", () => {
    assert.equal(isEmailDomainBlocked("a@notfoo.com", ["foo.com"]), false);
    assert.equal(isEmailDomainBlocked("a@bar-foo.com", ["foo.com"]), false);
  });

  test("case-insensitive domain (email side normalized inside fn)", () => {
    assert.equal(isEmailDomainBlocked("a@TempMail.COM", ["tempmail.com"]), true);
  });

  test("LDC synthetic domain NOT auto-exempt — function is policy-agnostic", () => {
    // 政策与函数解耦:SSO 走 socialLogin.ts,本就不会进入本函数;但若有人手贱
    // 把合成域塞进 blocklist,函数仍正确命中。这是有意为之 — 防止把"SSO 例外"
    // 偷渡进通用域名规则。
    assert.equal(
      isEmailDomainBlocked("linuxdo-42@users.claudeai.chat", ["users.claudeai.chat"]),
      true,
    );
  });

  test("malformed email (no '@') → false (defensive)", () => {
    assert.equal(isEmailDomainBlocked("not-an-email", ["foo.com"]), false);
  });

  test("plus-tag in local part does not affect domain match", () => {
    assert.equal(isEmailDomainBlocked("a+spam@tempmail.com", ["tempmail.com"]), true);
  });
});
