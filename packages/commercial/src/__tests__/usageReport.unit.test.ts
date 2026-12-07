/**
 * 个人版用量报表口径对齐单测（无需 PG，拦截 pool.query 校验 SQL 与返回形态）。
 *
 * 锁 OCV5-997 根因修复：
 *  - summary / models / ledger.by_reason 必须与 trend / ledger.trend 共享同一自然日（7d/30d）
 *    或小时（24h）截断下界，禁止混用滚动 `NOW() - (168 * INTERVAL '1 hour')`；
 *  - 7d/30d 下 `trend` 每桶带精确 `date: 'YYYY-MM-DD'`，与 `summary` 聚合之和严格一致。
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/usageReport.unit.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { resetPool, setPoolOverride } from "../db/index.js";
import { getUserUsageReport, usageWindowStartSql } from "../billing/usageReport.js";

afterEach(async () => {
  await resetPool();
});

describe("getUserUsageReport summary/trend window alignment (OCV5-997)", () => {
  test("usageWindowStartSql matches trendBuckets boundary expressions", () => {
    assert.equal(
      usageWindowStartSql("day", "$2"),
      "((date_trunc('day', NOW() AT TIME ZONE 'Asia/Shanghai') - ($2::int - 1) * INTERVAL '1 day') AT TIME ZONE 'Asia/Shanghai')",
    );
    assert.equal(
      usageWindowStartSql("hour", "$2"),
      "date_trunc('hour', NOW()) - ($2::int - 1) * INTERVAL '1 hour'",
    );
  });

  test("7d: summary, models, trend, ledger.trend, and ledger.by_reason share the exact 7-calendar-day Asia/Shanghai boundary", async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const fakeTrend = [
      { bucket: "2026-11-27", requests: "10", credits: "100" },
      { bucket: "2026-11-28", requests: "0", credits: "0" },
      { bucket: "2026-11-29", requests: "25", credits: "250" },
      { bucket: "2026-11-30", requests: "15", credits: "150" },
      { bucket: "2026-12-01", requests: "12", credits: "120" },
      { bucket: "2026-12-02", requests: "8", credits: "80" },
      { bucket: "2026-12-03", requests: "0", credits: "0" },
    ];
    const fakePool = {
      query: async (sql: string, params: unknown[] = []) => {
        captured.push({ sql, params });
        if (sql.includes("FROM usage_records") && !sql.includes("GROUP BY") && !sql.includes("WITH days")) {
          return {
            rows: [
              {
                requests: "70",
                input_tokens: "7000",
                output_tokens: "3500",
                cache_read_tokens: "1000",
                cache_write_tokens: "200",
                credits: "700",
              },
            ],
          };
        }
        if (sql.includes("WITH days") && sql.includes("FROM usage_records")) {
          return { rows: fakeTrend };
        }
        if (sql.includes("WITH days") && sql.includes("FROM credit_ledger")) {
          return {
            rows: fakeTrend.map((p) => ({ bucket: p.bucket, credited: "0", debited: p.credits })),
          };
        }
        return { rows: [] };
      },
      end: async () => {},
    };
    setPoolOverride(fakePool as never);

    const report = await getUserUsageReport("42", "7d");
    assert.equal(captured.length, 5);

    const expectedBound = usageWindowStartSql("day", "$2");
    for (const q of captured) {
      assert.equal(
        q.sql.includes(expectedBound),
        true,
        `expected query to use aligned 7-day boundary:\n${q.sql}`,
      );
      assert.equal(
        q.sql.includes("INTERVAL '1 hour'"),
        false,
        `7d query must NOT use rolling hour lookback:\n${q.sql}`,
      );
      assert.equal(q.params[0], "42");
      assert.equal(q.params[1], 7);
    }

    // Trend points expose exact calendar date alongside bucket, and sum matches summary.
    assert.equal(report.trend.length, 7);
    for (const pt of report.trend) {
      assert.equal(pt.date, pt.bucket);
      assert.match(pt.date!, /^\d{4}-\d{2}-\d{2}$/);
    }
    const sumRequests = report.trend.reduce((acc, p) => acc + BigInt(p.requests), 0n);
    const sumCredits = report.trend.reduce((acc, p) => acc + BigInt(p.credits), 0n);
    assert.equal(sumRequests.toString(), report.summary.requests);
    assert.equal(sumCredits.toString(), report.summary.credits);
  });

  test("24h: all 5 queries use aligned 24-hour bucket boundary and omit date on hour buckets", async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const fakePool = {
      query: async (sql: string, params: unknown[] = []) => {
        captured.push({ sql, params });
        if (sql.includes("WITH hours") && sql.includes("FROM usage_records")) {
          return { rows: [{ bucket: "12-03 08:00", requests: "3", credits: "30" }] };
        }
        return { rows: [] };
      },
      end: async () => {},
    };
    setPoolOverride(fakePool as never);

    const report = await getUserUsageReport("42", "24h");
    assert.equal(captured.length, 5);
    const expectedBound = usageWindowStartSql("hour", "$2");
    for (const q of captured) {
      assert.equal(q.sql.includes(expectedBound), true, `24h boundary mismatch:\n${q.sql}`);
      assert.equal(q.params[1], 24);
    }
    assert.equal(report.trend[0]?.date, undefined);
  });
});
