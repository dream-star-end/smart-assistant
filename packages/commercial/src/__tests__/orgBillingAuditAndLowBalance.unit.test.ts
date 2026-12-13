/**
 * OCV5-1190 纯单元测试(无需 PG,使用假 Pool / PoolClient 验证 SQL 契约与路由行为):
 *   1. G1 计费路由(topup/subscribe/seats)成功路径写入 billing.* 审计事件,且审计失败不破坏 200 响应
 *   2. G1 自助开通履约(fulfillOrgProvisionTx)通过 SAVEPOINT 写入 billing.org_provisioned 审计,且审计失败不回滚开通事务
 *   3. G1 发票路由(PUT /api/org/invoice-profile & POST /api/org/invoices)写入 invoice.* 审计,税号/邮箱/地址脱敏,且审计失败不破坏 200/201 响应
 *   4. G1 listOrgAuditEvents(category='billing') 筛选规则命中 billing.* / invoice.* / subscription.*
 *   5. G2 sweepOrgLowBalance 单一真源 orgs.low_balance_threshold:0 关闭预警、正阈值按配置触发、通知文案携带阈值
 *   6. G2 updateOrgSettings 修改 low_balance_threshold 按口径重置 low_balance_notified_at(关/开/调高/调低至健康水位 vs 仍低于新阈值)
 */

import { describe, test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { Pool, PoolClient } from "pg";
import { setPoolOverride, resetPool } from "../db/index.js";
import { signAccess } from "../auth/jwt.js";
import { dispatchOrgRoute } from "../http/org/routes.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { sweepOrgLowBalance } from "../org/orgLowBalance.js";
import { updateOrgSettings } from "../org/orgs.js";
import { listOrgAuditEvents } from "../org/orgAudit.js";
import { fulfillOrgProvisionTx } from "../org/orgProvision.js";
import "../billing/orgLedger.js";
import type { Mailer } from "../auth/mail.js";

const JWT_SECRET = "k".repeat(64);

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

async function installFakePool(
  handler: (sql: string, params: unknown[]) => { rows: unknown[]; rowCount: number } | Promise<{ rows: unknown[]; rowCount: number }>,
): Promise<{ calls: RecordedQuery[] }> {
  await resetPool();
  const calls: RecordedQuery[] = [];
  const exec = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return await handler(sql, params);
  };
  const fakeClient = {
    query: exec,
    release() {},
  } as unknown as PoolClient;
  const fakePool = {
    query: exec,
    connect: async () => fakeClient,
    end: async () => {},
  } as unknown as Pool;
  setPoolOverride(fakePool);
  return { calls };
}

function makeReq(method: string, path: string, tok: string, body?: unknown): Readable {
  const bodyStr = body === undefined ? "" : JSON.stringify(body);
  const req = Readable.from(bodyStr.length > 0 ? [Buffer.from(bodyStr)] : []) as Readable & {
    method?: string;
    url?: string;
    headers?: Record<string, string>;
    socket?: { remoteAddress: string };
  };
  req.method = method;
  req.url = path;
  req.headers = { host: "x.invalid", authorization: `Bearer ${tok}` };
  req.socket = { remoteAddress: "127.0.0.1" };
  return req;
}

function makeRes() {
  const headers: Record<string, unknown> = {};
  return {
    statusCode: 200,
    _body: "",
    headers,
    headersSent: false,
    setHeader(k: string, v: unknown) {
      headers[k.toLowerCase()] = v;
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    end(b?: string) {
      this._body = b ?? "";
    },
  };
}

const fakeCtx = {
  requestId: "unit-req",
  clientIp: "127.0.0.1",
  authBoundIp: "127.0.0.1",
  userAgent: "UnitTest",
  log: { child: () => ({}), info() {}, warn() {}, error() {} },
} as unknown as RequestContext;

function makeBillingDeps(): CommercialHttpDeps {
  return {
    jwtSecret: JWT_SECRET,
    mailer: { send: async () => {} },
    verifyEmailUrlBase: "https://app.test",
    paymentGateway: {
      activeProvider: "hupijiao",
      ready: true,
      createCheckoutQr: async ({ orderNo }: { orderNo: string }) => ({
        qrcodeUrl: `https://pay.test/qr/${orderNo}`,
        mobileUrl: null,
        provider: "hupijiao",
      }),
    },
  } as unknown as CommercialHttpDeps;
}

afterEach(async () => {
  await resetPool();
});

describe("OCV5-1190 G1: 计费与发票路由审计事件落库、脱敏与容错", () => {
  test("POST /api/org/topup /subscribe /seats 成功路径写入 billing.* 审计且审计失败不破坏 200 响应", async () => {
    const tok = (await signAccess({ sub: "101", role: "user" }, JWT_SECRET)).token;
    let failAudit = false;

    const { calls } = await installFakePool((sql, params) => {
      if (/FROM org_memberships m\s+JOIN orgs o/i.test(sql) || /JOIN orgs o ON o\.id = m\.org_id/i.test(sql)) {
        return {
          rows: [
            {
              org_id: "55",
              org_role: "owner",
              org_status: "active",
              billing_enabled: true,
              billing_delegate: true,
            },
          ],
          rowCount: 1,
        };
      }
      if (/FROM orgs\s+WHERE id = \$1::bigint/i.test(sql)) {
        return { rows: [{ id: "55", status: "active", max_members: 20 }], rowCount: 1 };
      }
      if (/FROM subscription_plans/i.test(sql)) {
        return {
          rows: [
            {
              code: "org-pro",
              name: "Org Pro",
              price_cents: "8800",
              monthly_credits: "10000",
              period_days: 30,
              min_seats: 2,
              tier: 1,
              sort_order: 1,
              enabled: true,
              scope: "org",
            },
          ],
          rowCount: 1,
        };
      }
      if (/FROM org_subscriptions/i.test(sql)) {
        return {
          rows: [
            {
              id: "1",
              org_id: "55",
              plan_code: "org-pro",
              seats: 2,
              status: "active",
              period_start: new Date(),
              period_end: new Date(Date.now() + 86400_000),
              period_credits: "20000",
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (/INSERT INTO orders/i.test(sql)) {
        const orderNo = String(params[0]);
        const isTopup = /'topup'/.test(sql);
        const isSub = /'subscription'/.test(sql);
        return {
          rows: [
            {
              id: "9001",
              order_no: orderNo,
              user_id: "101",
              org_id: "55",
              provider: "hupijiao",
              amount_cents: isTopup ? "10000" : isSub ? "17600" : "8800",
              credits: isTopup ? "10000" : isSub ? "20000" : "10000",
              status: "pending",
              kind: isTopup ? "topup" : isSub ? "subscription" : "upgrade",
              plan_code: isTopup ? null : "org-pro",
              plan_seats: isTopup ? null : isSub ? 2 : 1,
              from_plan_code: null,
              org_name: null,
              provider_order: null,
              ledger_id: null,
              expires_at: new Date(Date.now() + 900_000),
              paid_at: null,
              created_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (/INSERT INTO org_audit_events/i.test(sql)) {
        if (failAudit) throw new Error("audit table temporarily unavailable");
        return { rows: [{ id: "700" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const deps = makeBillingDeps();
    for (const [pathStr, body] of [
      ["/api/org/topup", { amount_cents: 10000 }],
      ["/api/org/subscribe", { plan_code: "org-pro", seats: 2 }],
      ["/api/org/seats", { seats: 1 }],
    ] as const) {
      const res = makeRes();
      await dispatchOrgRoute(makeReq("POST", pathStr, tok, body) as never, res as never, fakeCtx, deps);
      assert.equal(res.statusCode, 200, `${pathStr} should return 200`);
      const parsed = JSON.parse(res._body);
      assert.equal(parsed.ok, true);
    }

    const auditInserts = calls.filter((c) => /INSERT INTO org_audit_events/i.test(c.sql));
    assert.equal(auditInserts.length, 3);
    assert.deepEqual(
      auditInserts.map((c) => c.params[2]),
      [
        "billing.topup_order_created",
        "billing.subscription_order_created",
        "billing.seats_order_created",
      ],
    );
    for (const ins of auditInserts) {
      assert.equal(ins.params[0], "55", "orgId");
      assert.equal(ins.params[1], "101", "actorUserId");
      const meta = JSON.parse(String(ins.params[6]));
      assert.equal(meta.qrcode_url, undefined, "不得记录支付二维码链接");
      assert.ok(typeof meta.order_no === "string" && meta.order_no.length > 0);
    }

    // 审计写失败不得破坏已成功的订单响应
    failAudit = true;
    const resFailAudit = makeRes();
    await dispatchOrgRoute(
      makeReq("POST", "/api/org/topup", tok, { amount_cents: 5000 }) as never,
      resFailAudit as never,
      fakeCtx,
      deps,
    );
    assert.equal(resFailAudit.statusCode, 200);
    assert.equal(JSON.parse(resFailAudit._body).ok, true);
  });

  test("PUT /api/org/invoice-profile 与 POST /api/org/invoices 写入脱敏 invoice.* 审计且容错", async () => {
    const tok = (await signAccess({ sub: "202", role: "user" }, JWT_SECRET)).token;
    let failAudit = false;

    const { calls } = await installFakePool((sql) => {
      if (/FROM org_memberships m\s+JOIN orgs o/i.test(sql) || /JOIN orgs o ON o\.id = m\.org_id/i.test(sql)) {
        return {
          rows: [
            {
              org_id: "66",
              org_role: "owner",
              org_status: "active",
              billing_enabled: true,
              billing_delegate: true,
            },
          ],
          rowCount: 1,
        };
      }
      if (/INSERT INTO org_invoice_profiles/i.test(sql)) {
        return {
          rows: [
            {
              org_id: "66",
              title: "星河智能有限公司",
              tax_id: "91110105MA01SECRET99",
              address: "上海市浦东新区机密路 88 号",
              email: "finance-secret@xinghe.cn",
              updated_by: "202",
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (/SELECT status FROM orgs WHERE id = \$1::bigint FOR UPDATE/i.test(sql)) {
        return { rows: [{ status: "active" }], rowCount: 1 };
      }
      if (/FROM org_invoice_profiles WHERE org_id = \$1::bigint/i.test(sql)) {
        return {
          rows: [
            {
              org_id: "66",
              title: "星河智能有限公司",
              tax_id: "91110105MA01SECRET99",
              address: "上海市浦东新区机密路 88 号",
              email: "finance-secret@xinghe.cn",
              updated_by: "202",
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (/FROM orders\s+WHERE id = ANY/i.test(sql)) {
        return { rows: [{ n: "2", total: "30000" }], rowCount: 1 };
      }
      if (/FROM org_invoice_requests\s+WHERE org_id/i.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      if (/INSERT INTO org_invoice_requests/i.test(sql)) {
        return {
          rows: [
            {
              id: "501",
              org_id: "66",
              order_ids: ["11", "12"],
              amount_cents: "30000",
              profile_snapshot: {
                title: "星河智能有限公司",
                tax_id: "91110105MA01SECRET99",
                address: "上海市浦东新区机密路 88 号",
                email: "finance-secret@xinghe.cn",
              },
              status: "pending",
              requested_by: "202",
              admin_note: null,
              processed_by: null,
              processed_at: null,
              created_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (/INSERT INTO org_audit_events/i.test(sql)) {
        if (failAudit) throw new Error("audit write failed");
        return { rows: [{ id: "701" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const deps = makeBillingDeps();

    // 1) 更新抬头
    const profRes = makeRes();
    await dispatchOrgRoute(
      makeReq("PUT", "/api/org/invoice-profile", tok, {
        title: "星河智能有限公司",
        tax_id: "91110105MA01SECRET99",
        address: "上海市浦东新区机密路 88 号",
        email: "finance-secret@xinghe.cn",
      }) as never,
      profRes as never,
      fakeCtx,
      deps,
    );
    assert.equal(profRes.statusCode, 200);

    // 2) 提交开票申请
    const invRes = makeRes();
    await dispatchOrgRoute(
      makeReq("POST", "/api/org/invoices", tok, { order_ids: ["11", "12"] }) as never,
      invRes as never,
      fakeCtx,
      deps,
    );
    assert.equal(invRes.statusCode, 201);

    const auditInserts = calls.filter((c) => /INSERT INTO org_audit_events/i.test(c.sql));
    assert.equal(auditInserts.length, 2);
    assert.equal(auditInserts[0]!.params[2], "invoice.profile_updated");
    assert.equal(auditInserts[0]!.params[1], "202");
    const profAuditBlob = JSON.stringify(auditInserts[0]!.params);
    assert.equal(profAuditBlob.includes("91110105MA01SECRET99"), false, "税号明文严禁落审计");
    assert.equal(profAuditBlob.includes("finance-secret@xinghe.cn"), false, "邮箱明文严禁落审计");
    assert.equal(profAuditBlob.includes("机密路"), false, "地址明文严禁落审计");
    const profMeta = JSON.parse(String(auditInserts[0]!.params[6]));
    assert.equal(profMeta.tax_id_masked, "91***99");
    assert.equal(profMeta.email_masked, "f***@xinghe.cn");
    assert.equal(profMeta.has_address, true);

    assert.equal(auditInserts[1]!.params[2], "invoice.request_created");
    assert.equal(auditInserts[1]!.params[4], "501");
    const reqAuditBlob = JSON.stringify(auditInserts[1]!.params);
    assert.equal(reqAuditBlob.includes("91110105MA01SECRET99"), false, "开票申请审计不得泄露快照税号");
    assert.equal(reqAuditBlob.includes("finance-secret@xinghe.cn"), false, "开票申请审计不得泄露快照邮箱");

    // 3) 审计失败仍返回 200
    failAudit = true;
    const profRes2 = makeRes();
    await dispatchOrgRoute(
      makeReq("PUT", "/api/org/invoice-profile", tok, { title: "星河智能有限公司" }) as never,
      profRes2 as never,
      fakeCtx,
      deps,
    );
    assert.equal(profRes2.statusCode, 200);
  });

  test("fulfillOrgProvisionTx 通过 SAVEPOINT 写入 billing.org_provisioned 审计且失败不回滚开通", async () => {
    const calls: RecordedQuery[] = [];
    let failAudit = false;
    const fakeClient = {
      async query(sql: string, params: unknown[] = []) {
        calls.push({ sql, params });
        if (/SELECT id(?:::text AS id)? FROM users WHERE id = \$1::bigint FOR UPDATE/i.test(sql)) {
          return { rows: [{ id: "303" }], rowCount: 1 };
        }
        if (/SELECT org_id::text AS org_id FROM org_memberships/i.test(sql)) {
          return { rows: [], rowCount: 0 };
        }
        if (/SELECT id(?:::text AS id)? FROM orgs WHERE id = \$1::bigint FOR UPDATE/i.test(sql)) {
          return { rows: [{ id: "88" }], rowCount: 1 };
        }
        if (/INSERT INTO credit_ledger/i.test(sql)) {
          return { rows: [{ id: "400" }], rowCount: 1 };
        }
        if (/INSERT INTO orgs/i.test(sql)) {
          return {
            rows: [
              {
                id: "88",
                name: "NewCorp",
                status: "active",
                credits: "0",
                max_members: 100,
                created_by: "303",
                created_at: new Date(),
                updated_at: new Date(),
                slug: null,
                description: "",
                avatar_color: "terracotta",
                default_member_monthly_budget: null,
                default_billing_enabled: true,
                allowed_email_domains: [],
                allow_member_directory: true,
                low_balance_threshold: "10000",
              },
            ],
            rowCount: 1,
          };
        }
        if (/FROM subscription_plans/i.test(sql)) {
          return {
            rows: [
              {
                code: "org-pro",
                name: "Org Pro",
                price_cents: "8800",
                monthly_credits: "10000",
                period_days: 30,
                min_seats: 2,
                tier: 1,
                sort_order: 1,
                enabled: true,
                scope: "org",
              },
            ],
            rowCount: 1,
          };
        }
        if (/FROM org_subscriptions WHERE org_id = \$1::bigint FOR UPDATE/i.test(sql)) {
          return { rows: [], rowCount: 0 };
        }
        if (/SELECT period_credits::text AS period_credits, period_end FROM org_subscriptions/i.test(sql)) {
          return {
            rows: [{ period_credits: "30000", period_end: new Date(Date.now() + 86400_000) }],
            rowCount: 1,
          };
        }
        if (/INSERT INTO authz_revocation_epochs/i.test(sql)) {
          return { rows: [{ epoch: "1" }], rowCount: 1 };
        }
        if (/INSERT INTO org_audit_events/i.test(sql)) {
          if (failAudit) throw new Error("audit failed inside tx");
          return { rows: [{ id: "900" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PoolClient;

    const r1 = await fulfillOrgProvisionTx(fakeClient, {
      orderId: "1001",
      orderNo: "ord-prov-1",
      payerUserId: "303",
      orgName: "NewCorp",
      planCode: "org-pro",
      seats: 3,
    });
    assert.deepEqual(r1, { created: true, orgId: "88" });
    const auditCall = calls.find((c) => /INSERT INTO org_audit_events/i.test(c.sql));
    assert.ok(auditCall);
    assert.equal(auditCall.params[0], "88");
    assert.equal(auditCall.params[1], "303");
    assert.equal(auditCall.params[2], "billing.org_provisioned");
    assert.ok(calls.some((c) => /SAVEPOINT org_provision_audit/.test(c.sql)));
    assert.ok(calls.some((c) => /RELEASE SAVEPOINT org_provision_audit/.test(c.sql)));

    // 审计失败时回滚 SAVEPOINT 而非整个开通事务
    calls.length = 0;
    failAudit = true;
    const r2 = await fulfillOrgProvisionTx(fakeClient, {
      orderId: "1002",
      orderNo: "ord-prov-2",
      payerUserId: "303",
      orgName: "NewCorp2",
      planCode: "org-pro",
      seats: 3,
    });
    assert.deepEqual(r2, { created: true, orgId: "88" });
    assert.ok(calls.some((c) => /ROLLBACK TO SAVEPOINT org_provision_audit/.test(c.sql)));
  });

  test("listOrgAuditEvents(category='billing') 生成包含 billing./invoice./subscription. 的筛选谓词", async () => {
    const { calls } = await installFakePool(() => ({ rows: [], rowCount: 0 }));
    await listOrgAuditEvents("55", { category: "billing", limit: 20 });
    assert.equal(calls.length, 1);
    const sql = calls[0]!.sql;
    assert.match(sql, /e\.action LIKE 'billing\.%'/);
    assert.match(sql, /e\.action LIKE 'invoice\.%'/);
    assert.match(sql, /e\.action LIKE 'subscription\.%'/);
  });
});

describe("OCV5-1190 G2: 低余额预警阈值单一真源与设置重置口径", () => {
  test("sweepOrgLowBalance SQL 以 orgs.low_balance_threshold > 0 为唯一真源(不再使用 2000 / 10% 旧公式)", async () => {
    const sentEmails: Array<{ to: string; subject: string; text: string }> = [];
    const sentInbox: Array<{ title: string; body_md: string }> = [];
    const mailer: Mailer = {
      async send(m) {
        sentEmails.push({ to: m.to, subject: m.subject, text: m.text });
      },
    };

    const { calls } = await installFakePool((sql) => {
      if (/FROM orgs o/i.test(sql)) {
        return {
          rows: [
            {
              org_id: "77",
              org_name: "Acme",
              spendable: "12000",
              threshold: "50000",
              owner_id: "9",
              owner_email: "owner@acme.test",
              owner_name: "Alice",
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const n = await sweepOrgLowBalance({
      mailer,
      sendInbox: async (_actor, msg) => {
        const m = msg as { title: string; body_md: string };
        sentInbox.push({ title: m.title, body_md: m.body_md });
        return { id: "1" } as never;
      },
    });
    assert.equal(n, 1);

    const selectSql = calls[0]!.sql;
    assert.match(selectSql, /o\.low_balance_threshold > 0/, "必须显式过滤 threshold = 0 关闭预警");
    assert.match(
      selectSql,
      /\(o\.credits \+ COALESCE\(os\.period_credits, 0\)\) < o\.low_balance_threshold/,
      "必须按 orgs.low_balance_threshold 比较",
    );
    assert.equal(selectSql.includes("GREATEST(2000"), false, "不得保留旧 2000/10% 硬编码公式");
    assert.equal(selectSql.includes("subscription_plans"), false, "不再依赖套餐满池旧公式");

    assert.equal(sentInbox.length, 1);
    assert.match(sentInbox[0]!.body_md, /50000/);
    assert.equal(sentEmails.length, 1);
    assert.match(sentEmails[0]!.text, /50000/);
    assert.ok(
      calls.some((c) => /UPDATE orgs SET low_balance_notified_at = NOW\(\)/i.test(c.sql)),
      "预警后打去重戳",
    );
  });

  test("updateOrgSettings 修改 low_balance_threshold 按口径决定是否重置 low_balance_notified_at", async () => {
    async function runPatchCase(opts: {
      currentThreshold: string;
      currentCredits: string;
      periodCredits: string;
      nextThreshold: bigint;
    }): Promise<boolean> {
      const { calls } = await installFakePool((sql) => {
        if (/FROM orgs\s+WHERE id = \$1::bigint\s+FOR UPDATE/i.test(sql)) {
          return {
            rows: [
              {
                id: "55",
                name: "Org",
                status: "active",
                credits: opts.currentCredits,
                max_members: 20,
                created_by: "1",
                created_at: new Date(),
                updated_at: new Date(),
                slug: null,
                description: "",
                avatar_color: "terracotta",
                default_member_monthly_budget: null,
                default_billing_enabled: true,
                allowed_email_domains: [],
                allow_member_directory: true,
                low_balance_threshold: opts.currentThreshold,
                settings_version: "1",
              },
            ],
            rowCount: 1,
          };
        }
        if (/FROM org_subscriptions/i.test(sql)) {
          return { rows: [{ period_credits: opts.periodCredits }], rowCount: 1 };
        }
        if (/FROM orgs o\s+WHERE o\.id = \$1::bigint/i.test(sql)) {
          return {
            rows: [
              {
                id: "55",
                name: "Org",
                status: "active",
                credits: opts.currentCredits,
                max_members: 20,
                created_by: "1",
                created_at: new Date(),
                updated_at: new Date(),
                slug: null,
                description: "",
                avatar_color: "terracotta",
                default_member_monthly_budget: null,
                default_billing_enabled: true,
                allowed_email_domains: [],
                allow_member_directory: true,
                low_balance_threshold: opts.nextThreshold.toString(),
                settings_version: "2",
                member_count: "1",
                team_count: "0",
              },
            ],
            rowCount: 1,
          };
        }
        if (/INSERT INTO org_audit_events/i.test(sql)) {
          return { rows: [{ id: "1" }], rowCount: 1 };
        }
        if (/FROM credit_ledger/i.test(sql)) {
          return { rows: [{ spent: "0" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      });

      await updateOrgSettings(
        "55",
        { low_balance_threshold: opts.nextThreshold },
        { userId: "1", role: "owner" },
      );
      const upd = calls.find((c) => /UPDATE orgs\s+SET/i.test(c.sql));
      assert.ok(upd, "应执行 UPDATE orgs");
      assert.match(upd.sql, /low_balance_notified_at = CASE WHEN \$10::boolean THEN NULL/);
      return Boolean(upd.params[9]);
    }

    // 1) 从 0 重新开启 → 重置
    assert.equal(
      await runPatchCase({
        currentThreshold: "0",
        currentCredits: "5000",
        periodCredits: "0",
        nextThreshold: 10_000n,
      }),
      true,
    );
    // 2) 置为 0 关闭 → 重置
    assert.equal(
      await runPatchCase({
        currentThreshold: "10000",
        currentCredits: "5000",
        periodCredits: "0",
        nextThreshold: 0n,
      }),
      true,
    );
    // 3) 调高阈值 → 重置
    assert.equal(
      await runPatchCase({
        currentThreshold: "10000",
        currentCredits: "5000",
        periodCredits: "0",
        nextThreshold: 30_000n,
      }),
      true,
    );
    // 4) 调低正阈值且当前余额(钱包+期内池) >= 新阈值 → 重置(以便未来再次跌破时预警)
    assert.equal(
      await runPatchCase({
        currentThreshold: "50000",
        currentCredits: "10000",
        periodCredits: "15000",
        nextThreshold: 20_000n,
      }),
      true,
    );
    // 5) 调低正阈值但当前余额仍低于新阈值 → 不重置(避免重复打扰)
    assert.equal(
      await runPatchCase({
        currentThreshold: "50000",
        currentCredits: "5000",
        periodCredits: "2000",
        nextThreshold: 20_000n,
      }),
      false,
    );
  });
});
