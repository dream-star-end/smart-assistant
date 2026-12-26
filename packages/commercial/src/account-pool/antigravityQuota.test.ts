/**
 * OCV5-424 — Antigravity quota for the admin 服务池 page.
 * Run: npx tsx --test packages/commercial/src/account-pool/antigravityQuota.test.ts
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { ANTIGRAVITY_OAUTH_USER_AGENT } from "./antigravityOAuth.js";
import {
  ANTIGRAVITY_QUOTA_TTL_MS,
  ANTIGRAVITY_QUOTA_USER_AGENT,
  _resetAntigravityQuotaCacheForTest,
  antigravityAccountQuota,
  parseQuotaSummary,
} from "./antigravityQuota.js";

// Shape captured from retrieveUserQuotaSummary on 2026-10-15 (values trimmed).
const SUMMARY = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        { bucketId: "gemini-weekly", window: "weekly", resetTime: "2026-10-21T01:10:20Z", remainingFraction: 0.98953944 },
        { bucketId: "gemini-5h", window: "5h", resetTime: "2026-10-15T11:21:54Z", remainingFraction: 0.99882746 },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        { bucketId: "3p-weekly", window: "weekly", resetTime: "2026-10-21T11:51:19Z", remainingFraction: 0.735804 },
        { bucketId: "3p-5h", window: "5h", resetTime: "2026-10-15T12:41:24Z", remainingFraction: 1 },
      ],
    },
  ],
  description: "x",
};

describe("Antigravity quota", () => {
  beforeEach(() => _resetAntigravityQuotaCacheForTest());

  it("parses every group's 5-hour and weekly bucket into used % and reset time", () => {
    assert.deepEqual(parseQuotaSummary(SUMMARY), [
      { label: "Gemini · 每周", usedPct: 1, resetsAt: "2026-10-21T01:10:20Z" },
      { label: "Gemini · 5 小时", usedPct: 0.1, resetsAt: "2026-10-15T11:21:54Z" },
      { label: "Claude/GPT · 每周", usedPct: 26.4, resetsAt: "2026-10-21T11:51:19Z" },
      { label: "Claude/GPT · 5 小时", usedPct: 0, resetsAt: "2026-10-15T12:41:24Z" },
    ]);
    assert.deepEqual(parseQuotaSummary({}), []);
    assert.deepEqual(parseQuotaSummary(null), []);
  });

  it("refreshes the project and tier every 10 minutes, and keeps the last windows when a refresh fails", async () => {
    let now = 1_000_000;
    const calls: string[] = [];
    let quotaStatus = 200;
    const deps = {
      clientSecret: () => "secret",
      saveMetadata: async () => {},
      freshToken: async () => Buffer.from("tok"),
      now: () => now,
      post: async (path: string, _t: string, body: unknown) => {
        calls.push(path);
        if (path.endsWith("loadCodeAssist")) return { status: 200, json: { cloudaicompanionProject: "proj-1" } };
        if (path.endsWith("fetchAvailableModels")) return { status: 200, json: { models: {} } };
        assert.deepEqual(body, { project: "proj-1" });
        return { status: quotaStatus, json: quotaStatus === 200 ? SUMMARY : null };
      },
    };
    const first = await antigravityAccountQuota("1", deps);
    assert.equal(first.windows.length, 4);
    assert.equal(first.note, null);
    await antigravityAccountQuota("1", deps);
    assert.deepEqual(calls, ["/v1internal:loadCodeAssist", "/v1internal:fetchAvailableModels", "/v1internal:retrieveUserQuotaSummary"], "cached");
    now += ANTIGRAVITY_QUOTA_TTL_MS + 1;
    quotaStatus = 503;
    const stale = await antigravityAccountQuota("1", deps);
    assert.equal(stale.windows.length, 4, "last good windows kept");
    assert.equal(stale.note, "上游额度接口返回 HTTP 503");
    assert.equal(calls.filter((c) => c.endsWith("loadCodeAssist")).length, 2, "tier refreshes with quota TTL");
  });

  it("says why there is no quota instead of returning nothing", async () => {
    assert.match((await antigravityAccountQuota("2", { clientSecret: () => "" })).note ?? "", /未配置/);
    const dead = await antigravityAccountQuota("3", {
      clientSecret: () => "secret",
      freshToken: async () => {
        throw new Error("invalid_grant");
      },
    });
    assert.match(dead.note ?? "", /登录凭证无法刷新/);
    assert.deepEqual(dead.windows, []);
  });
});


describe("paidTier and model metadata refresh (OCV5-516)", () => {
  it("persists upgrades on TTL and keeps known models when the directory fails", async () => {
    _resetAntigravityQuotaCacheForTest();
    let now = 1000000;
    let tier = 'g1-pro-tier';
    let directoryStatus = 200;
    const saved: unknown[][] = [];
    const deps = {
      clientSecret: () => 'secret', freshToken: async () => Buffer.from('tok'), now: () => now,
      saveMetadata: async (...args: [string, string | null, unknown]) => { saved.push(args); },
      post: async (path: string) => {
        if (path.endsWith('loadCodeAssist')) return { status: 200, json: { cloudaicompanionProject: 'p', paidTier: { id: tier } } };
        if (path.endsWith('fetchAvailableModels')) {
          now += 150;
          return { status: directoryStatus, json: { models: {
            'gpt-oss-120b-medium': { quotaInfo: { remainingFraction: 0.5, resetTime: '2030-01-01T00:00:00Z', observedAtMs: 123 } },
            'gemini-4-argon-disabled': { disabled: true },
          } } };
        }
        return { status: 200, json: SUMMARY };
      },
    };
    await antigravityAccountQuota('1', deps);
    await antigravityAccountQuota('1', deps);
    assert.equal(saved.length, 1);
    assert.equal(saved[0][1], 'g1-pro-tier');
    assert.deepEqual(saved[0][2], {
      'gpt-oss-120b-medium': { remainingFraction: 0.5, resetTime: '2030-01-01T00:00:00Z', observedAtMs: 1000150 },
    }, 'only enabled entries, stamped locally after the directory response');
    now += ANTIGRAVITY_QUOTA_TTL_MS + 1;
    tier = 'g1-ultra-lite-tier'; directoryStatus = 503;
    const next = await antigravityAccountQuota('1', deps);
    assert.equal(next.paidTier, tier);
    assert.equal(saved[1][1], tier);
    assert.equal(saved[1][2], null, 'SQL COALESCE preserves last valid directory');
  });

  it("uses CLI 1.6.4 cl=1051926885 user-agent matching the pinned Antigravity binary", () => {
    assert.match(ANTIGRAVITY_QUOTA_USER_AGENT, /^antigravity\/cli\/1\.6\.4 /);
    assert.match(ANTIGRAVITY_QUOTA_USER_AGENT, /cl=1051926885;/);
    assert.equal(ANTIGRAVITY_OAUTH_USER_AGENT, ANTIGRAVITY_QUOTA_USER_AGENT);
    assert.equal(ANTIGRAVITY_QUOTA_USER_AGENT.includes("cl=1041714785"), false);
    assert.equal(ANTIGRAVITY_QUOTA_USER_AGENT.includes("cl=1040625269"), false);
    assert.equal(ANTIGRAVITY_QUOTA_USER_AGENT.includes("cl=1037545395"), false);
    assert.equal(ANTIGRAVITY_QUOTA_USER_AGENT.includes("cl=1030252320"), false);
    assert.equal(ANTIGRAVITY_QUOTA_USER_AGENT.includes("cl=1027744018"), false);
    assert.equal(ANTIGRAVITY_QUOTA_USER_AGENT.includes("cl=1020628950"), false);
    assert.equal(ANTIGRAVITY_QUOTA_USER_AGENT.includes("cl=1000494485"), false);
  });

  it("propagates resolveDispatcher acceptLanguage and fixed headers to defaultPost (OCV5-1123)", async () => {
    _resetAntigravityQuotaCacheForTest();
    const seenHeaders: Array<Record<string, string>> = [];
    const res = await antigravityAccountQuota("9", {
      clientSecret: () => "secret",
      freshToken: async () => Buffer.from("tok"),
      saveMetadata: async () => {},
      resolveDispatcher: async () => ({
        dispatcher: {} as never,
        acceptLanguage: "ja-JP,ja;q=0.9,en;q=0.8",
      }),
      requestFn: (async (url: string | URL, opts?: Record<string, unknown>) => {
        seenHeaders.push((opts?.headers ?? {}) as Record<string, string>);
        const u = String(url);
        const json = u.endsWith("loadCodeAssist")
          ? { cloudaicompanionProject: "proj-jp" }
          : u.endsWith("fetchAvailableModels")
            ? { models: {} }
            : SUMMARY;
        const text = JSON.stringify(json);
        return { statusCode: 200, headers: {}, body: { text: async () => text } } as never;
      }) as never,
    });
    assert.equal(res.note, null);
    assert.equal(seenHeaders.length, 3);
    for (const h of seenHeaders) {
      assert.equal(h["user-agent"], ANTIGRAVITY_QUOTA_USER_AGENT);
      assert.equal(h.accept, "application/json");
      assert.equal(h["accept-language"], "ja-JP,ja;q=0.9,en;q=0.8");
    }
  });
});
