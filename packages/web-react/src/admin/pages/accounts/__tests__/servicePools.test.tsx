import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";
import { parseAdminHash } from "../../../router";
import { adminPages, getAdminPage } from "../../../registry";
import type { PoolMember, PoolsResponse } from "../../pools/types";
import type { AccountRow } from "../types";

vi.mock("chart.js/auto", () => ({ default: class { destroy() {} } }));

const adminGet = vi.fn();
const adminSend = vi.fn();
vi.mock("../../../lib/adminApi", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/adminApi")>("../../../lib/adminApi");
  return { ...actual, adminGet: (...a: unknown[]) => adminGet(...a), adminSend: (...a: unknown[]) => adminSend(...a) };
});

import ServicePoolsPage from "../index";

function renderPage(node: ReactNode) {
  return render(
    <ToastProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ToastProvider>,
  );
}

const now = Date.now();
const base = {
  group_id: null, plan: "max", status: "active", health_score: 100, cooldown_until: null, oauth_expires_at: null,
  subscription_end_at: null, last_used_at: null, last_error: null, success_count: "1", fail_count: "0",
  quota_remaining: null, quota_5h_pct: null, quota_5h_resets_at: null, quota_7d_pct: null, quota_7d_resets_at: null,
  quota_updated_at: null, egress_proxy: null, has_egress_proxy: true, egress_proxy_id: "1", egress_proxy_pool_label: "e",
  egress_host_uuid: null, has_refresh_token: true, cursor_quota_class: null, cursor_credential_kind: null,
  created_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(), today_requests: 0, today_errors: 0,
};
const ROWS = [
  { ...base, id: "22", provider: "claude", label: "claude-main", quota_5h_pct: 23, quota_5h_resets_at: new Date(now + 3 * 3_600_000).toISOString(), quota_7d_pct: 41, quota_7d_resets_at: new Date(now + 4 * 86_400_000).toISOString(), quota_updated_at: new Date(now).toISOString() },
  { ...base, id: "26", provider: "codex", label: "codex-main", quota_7d_pct: 21, quota_7d_resets_at: new Date(now + 5 * 86_400_000).toISOString(), quota_updated_at: new Date(now).toISOString() },
  { ...base, id: "27", provider: "codex", label: "codex-idle" },
  { ...base, id: "24", provider: "grok", label: "grok-main", grok_credit_usage_pct: null, grok_usage_error: "http_401" },
  { ...base, id: "30", provider: "grok", label: "grok-off", status: "disabled", grok_credit_usage_pct: null, grok_usage_error: null },
  { ...base, id: "31", provider: "claude", label: "claude-old", status: "disabled", quota_5h_pct: 2, quota_5h_resets_at: new Date(now - 86_400_000).toISOString(), quota_7d_pct: 6, quota_7d_resets_at: new Date(now + 86_400_000).toISOString(), quota_updated_at: new Date(now - 30 * 86_400_000).toISOString() },
  { ...base, id: "25", provider: "cursor", label: "cursor-box", cursor_credential_kind: "session", cursor_sand_usage_pct: 30, cursor_sand_next_reset_at: new Date(now + 2 * 86_400_000).toISOString() },
] as unknown as AccountRow[];

function member(over: Partial<PoolMember>): PoolMember {
  return {
    service: "gemini", memberKind: "account", id: "1", credentialType: "subscription", label: "a@example.com",
    status: "active", disabledBy: null, healthScore: 100, cooldownReason: null, cooldownUntil: null, nextProbeAt: null,
    lastError: null, lastUsedAt: null, hints: {}, ...over,
  };
}
const POOLS: PoolsResponse = {
  pools: [
    { service: "claude", accepts_api_keys: true, members: [member({ service: "claude", id: "22" }), member({ service: "claude", memberKind: "api_key", credentialType: "api_key", id: "k1", label: "anthropic-key", hints: { key: "…abcd" } })], counts: { active: 2, cooldown: 0, disabled: 0, total: 2 } },
    {
      service: "gemini", accepts_api_keys: true, counts: { active: 1, cooldown: 0, disabled: 0, total: 1 },
      members: [member({
        id: "2", label: "eckersonhanner@gmail.com", hints: { plan: "Antigravity", name: "antigravity-2", bound_users: 1 },
        quota: { updatedAt: new Date(now).toISOString(), note: null, windows: [
          { label: "Gemini · 5 小时", usedPct: 0.1, resetsAt: new Date(now + 2 * 3_600_000).toISOString() },
          { label: "Claude/GPT · 每周", usedPct: 26.4, resetsAt: new Date(now + 6 * 86_400_000).toISOString() },
        ] },
      })],
    },
    {
      service: "box", accepts_api_keys: false, counts: { active: 2, cooldown: 0, disabled: 0, total: 2 },
      members: [
        member({ service: "box", id: "25", label: "cursor-box" }),
        member({ service: "box", memberKind: "box_profile", id: "25:account2", label: "account2" }),
      ],
    },
    {
      service: "platform-gemini", accepts_api_keys: true, counts: { active: 2, cooldown: 0, disabled: 0, total: 2 },
      members: [
        member({ service: "platform-gemini", memberKind: "api_key", credentialType: "api_key", id: "gp1", label: "Gemini 辅助池 #1", hints: { key: "…o-Xg" } }),
        member({ service: "platform-gemini", memberKind: "api_key", credentialType: "api_key", id: "gp2", label: "Gemini 辅助池 #2", hints: { key: "…HAwg" } }),
      ],
    },
    {
      service: "platform-openai", accepts_api_keys: true, counts: { active: 1, cooldown: 0, disabled: 0, total: 1 },
      members: [
        member({ service: "platform-openai", memberKind: "api_key", credentialType: "api_key", id: "op1", label: "OpenAI 辅助池 #1", hints: { key: "…j_YA" } }),
      ],
    },
    { service: "deepseek", accepts_api_keys: true, counts: { active: 1, cooldown: 0, disabled: 0, total: 1 }, members: [member({ service: "deepseek", memberKind: "api_key", credentialType: "api_key", id: "k2", label: "deepseek-env", hints: { key: "…1234", source: "env" } })] },
  ],
  box_claude: {
    routes: [
      { key: "A", runner: "print", models: [{ id: "box-api-claude-opus-5-5", upstream_model: "claude-opus-5-5", enabled: false, visibility: "admin", catalog_state: "active", engine: "ccb", provider: "box_cli", inflight: { current: 0, peak: 0 } }] },
      { key: "B", runner: "interactive", models: [
        { id: "box-claude-opus-5-5", upstream_model: "claude-opus-5-5", enabled: true, visibility: "public", catalog_state: "active", engine: "ccb", provider: "box_cli", inflight: { current: 2, peak: 3 } },
        { id: "box-claude-haiku-5-5", upstream_model: "claude-haiku-5-5", enabled: true, visibility: "public", catalog_state: null, engine: null, provider: null, inflight: { current: 0, peak: 1 } },
      ] },
    ],
    caps: { max_runs_per_account: 10, max_runs_per_user: 10, proxy_concurrency: 20, proxy_rate_per_minute: 120 },
    inflight_source: "egress",
    logins: [
      { account_id: "25", profile: "account2", enabled: true, is_default: true, login_state: "logged_in", email_hint: "a***@x.com", utilization: 0.12, cooldown_until: null, cooldown_reason: null, health_updated_at: new Date(now).toISOString(),
        quota: { five_hour: { used: 0.12, resets_at: new Date(now + 2 * 3_600_000).toISOString() }, weekly: { used: 0.4, resets_at: new Date(now + 3 * 86_400_000).toISOString() }, reason: null } },
      { account_id: "25", profile: "account3", enabled: false, is_default: false, login_state: "logged_in", email_hint: null, utilization: null, cooldown_until: null, cooldown_reason: null, health_updated_at: null,
        quota: { five_hour: null, weekly: null, reason: "登录未参与调度，不会被使用，额度不更新" } },
    ],
  },
  policy: { fail_threshold: 3, rate_limit_ms: [15_000, 900_000], auth_backoff_ms: [300_000, 21_600_000], credential_backoff_ms: [1_800_000, 86_400_000], upstream_backoff_ms: [600_000, 600_000], quota_default_ms: 3_600_000 },
};

beforeEach(() => {
  adminGet.mockReset();
  adminSend.mockReset();
  sessionStorage.clear();
  adminSend.mockResolvedValue({});
  adminGet.mockImplementation((path: string) => {
    if (path === "/accounts") return Promise.resolve({ rows: ROWS });
    if (path === "/accounts/stats") return Promise.resolve({ total: 4, active: 4, cooldown: 0, disabled: 0, banned: 0, expired_refreshable: 0, expired_unrefreshable: 0, expiring_24h: 0, today_requests: 0, today_errors: 0 });
    if (path === "/stats/account-pool") return Promise.resolve({ total: 0, active: 0, cooldown: 0, disabled: 0, banned: 0, avg_health: 0, today_success_rate: 1 });
    if (path === "/pools") return Promise.resolve(POOLS);
    return Promise.resolve({ rows: [] });
  });
});
afterEach(cleanup);

// Wait for the rows first: before the data arrives every section renders "· 0 条" and would match.
const section = async (desc: RegExp) => {
  await screen.findByText("claude-main");
  await screen.findByText("codex-idle");
  return screen.getByText(desc).closest("section") as HTMLElement;
};

describe("服务池(合并后的一个 tab)", () => {
  test("本地和远端服务池分开导航;旧的 #tab=accounts 链接打开本地池", () => {
    expect(adminPages.filter((p) => p.group === "账号与调度").map((p) => p.title)).toEqual(["服务池", "远端服务池", "账号分组", "代理池", "模型与服务商", "用户模型授权"]);
    expect(parseAdminHash("#tab=accounts").tab).toBe("pools");
    expect(getAdminPage("accounts").key).toBe("pools");
  });

  test("每个服务一组:订阅账号带使用额度,同组列出 API key", async () => {
    renderPage(<ServicePoolsPage />);
    const claude = await section(/Claude Code 订阅账号/);
    expect(within(claude).getByText("claude-main")).toBeTruthy();
    expect(within(claude).getAllByText("5 小时").length).toBeGreaterThan(0);
    expect(within(claude).getByText("已用 23%")).toBeTruthy();
    expect(within(claude).getByText("已用 41%")).toBeTruthy();
    expect(within(claude).getByText(/3h 后重置/)).toBeTruthy();
    expect(within(claude).getByText("anthropic-key")).toBeTruthy();
    expect(within(claude).getByText("按量计费,没有订阅额度")).toBeTruthy();
  });

  test("拿不到额度时写明原因,不留空", async () => {
    renderPage(<ServicePoolsPage />);
    const codex = await section(/Codex 订阅账号/);
    expect(within(codex).getByText("已用 21%")).toBeTruthy();
    expect(within(codex).getByText("上游未返回 5 小时窗口")).toBeTruthy();
    expect(within(codex).getByText("尚无数据:额度随上游响应更新,账号被调用后出现")).toBeTruthy();
    const grok = await section(/Grok Build 订阅账号/);
    expect(within(grok).getByText("读取失败:http_401")).toBeTruthy();
  });

  test("Gemini 组:Antigravity 订阅账号显示两组模型的额度,可在本页停用", async () => {
    renderPage(<ServicePoolsPage />);
    const gemini = await screen.findByTestId("pool-gemini");
    const g = within(gemini);
    expect(g.getByText("eckersonhanner@gmail.com")).toBeTruthy();
    expect(g.getByText("Antigravity · antigravity-2 · 绑定 1 人")).toBeTruthy();
    expect(g.getByText("Gemini · 5 小时")).toBeTruthy();
    expect(g.getByText("已用 0.1%")).toBeTruthy();
    expect(g.getByText("已用 26.4%")).toBeTruthy();
    fireEvent.click(g.getByRole("button", { name: "停用" }));
    fireEvent.click(await screen.findByRole("button", { name: "停用", hidden: false }));
    await waitFor(() => expect(adminSend).toHaveBeenCalledWith("PATCH", "/antigravity-accounts/2", { status: "disabled" }));
    expect(await screen.findByTestId("pool-deepseek")).toBeTruthy();
    const gp = within(await screen.findByTestId("pool-platform-gemini"));
    expect(gp.getByText("Gemini 辅助池（向量/多模态）")).toBeTruthy();
    expect(gp.getByText(/绝不参与正常会话 Agent/)).toBeTruthy();
    expect(gp.getByText("Gemini 辅助池 #1")).toBeTruthy();
    expect(gp.getByText("Gemini 辅助池 #2")).toBeTruthy();
    const op = within(await screen.findByTestId("pool-platform-openai"));
    expect(op.getByText("OpenAI 辅助池（语音/向量/审核）")).toBeTruthy();
    expect(op.getByText("OpenAI 辅助池 #1")).toBeTruthy();
  });

  test("手机宽度:状态徽标、名称、类型不换行", async () => {
    renderPage(<ServicePoolsPage />);
    const gemini = await screen.findByTestId("pool-gemini");
    for (const chip of within(gemini).getAllByText("可调度", { selector: "span.rounded-full" })) {
      expect(chip.className).toContain("whitespace-nowrap");
    }
    expect(within(gemini).getByText("eckersonhanner@gmail.com").className).toContain("whitespace-nowrap");
    expect(within(gemini).getByText("订阅账号").className).toContain("whitespace-nowrap");
  });

  test("Cursor 账号只出现一次(服务端的 box 池即 Cursor 账号)", async () => {
    renderPage(<ServicePoolsPage />);
    await screen.findByText("claude-main");
    expect(screen.queryByTestId("pool-box")).toBeNull();
    expect(screen.queryByTestId("pool-box-keys")).toBeNull();
    expect(screen.getAllByText("cursor-box")).toHaveLength(1);
  });

  test("Box Claude 组:两条路线、模型开关、当前并发、登录的 5 小时/每周额度,拿不到写原因", async () => {
    renderPage(<ServicePoolsPage />);
    // The section renders while loading; wait for the data before asserting.
    const box = within(await screen.findByTestId("box-claude-section"));
    expect(await box.findByText("路线 A · box-api-claude-*")).toBeTruthy();
    await box.findByText("account2");
    expect(box.getByText("路线 B · box-claude-*")).toBeTruthy();
    expect(box.getByText("已关闭")).toBeTruthy();
    expect(box.getByText("已开启")).toBeTruthy();
    expect(box.getByText("不在模型目录")).toBeTruthy();
    expect(box.getByText("· 峰值 3")).toBeTruthy();
    expect(box.getByTestId("box-claude-caps").textContent).toContain("每个 Box 账号 10 个运行");
    expect(box.getByText("已用 12%")).toBeTruthy();
    expect(box.getByText("已用 40%")).toBeTruthy();
    expect(box.getByText(/2h 后重置/)).toBeTruthy();
    expect(box.getByText("登录未参与调度，不会被使用，额度不更新")).toBeTruthy();
    expect(box.getByText("Box 账号 25 · a***@x.com")).toBeTruthy();
  });

  test("服务端没有 Box Claude 信息时写明原因", async () => {
    adminGet.mockImplementation((path: string) => {
      if (path === "/accounts") return Promise.resolve({ rows: ROWS });
      if (path === "/pools") return Promise.resolve({ ...POOLS, box_claude: null });
      return Promise.resolve(null);
    });
    renderPage(<ServicePoolsPage />);
    const box = within(await screen.findByTestId("box-claude-section"));
    expect(await box.findByText("Box Claude 信息读取失败,稍后自动刷新。")).toBeTruthy();
  });

  test("已重置的窗口不显示旧百分比;未在调度中的账号说明不读取额度", async () => {
    renderPage(<ServicePoolsPage />);
    const claude = await section(/Claude Code 订阅账号/);
    expect(within(claude).getByText("已重置,待下次使用后更新")).toBeTruthy();
    expect(within(claude).queryByText("已用 2%")).toBeNull();
    expect(within(claude).getByText("已用 6%")).toBeTruthy();
    const grok = await section(/Grok Build 订阅账号/);
    expect(within(grok).getByText("账号未在调度中,不读取额度")).toBeTruthy();
  });

  test("Gemini 远端异常成员展示待重验/探针过期/降级/需重新登录及错误原因,不误显可调度或停用", async () => {
    adminGet.mockImplementation((path: string) => {
      if (path === "/accounts") return Promise.resolve({ rows: ROWS });
      if (path === "/accounts/stats") return Promise.resolve({ total: 4, active: 4, cooldown: 0, disabled: 0, banned: 0, expired_refreshable: 0, expired_unrefreshable: 0, expiring_24h: 0, today_requests: 0, today_errors: 0 });
      if (path === "/stats/account-pool") return Promise.resolve({ total: 0, active: 0, cooldown: 0, disabled: 0, banned: 0, avg_health: 0, today_success_rate: 1 });
      if (path === "/pools") {
        return Promise.resolve({
          ...POOLS,
          pools: POOLS.pools.map((pool) =>
            pool.service === "gemini"
              ? {
                  ...pool,
                  counts: { active: 0, cooldown: 0, disabled: 0, total: 4 },
                  members: [
                    member({
                      id: "r1",
                      label: "remote-agy-reverify",
                      status: "degraded",
                      hints: { readiness: "reverify", execution_ready: "false" },
                      lastError: "REMOTE_PROBE_CORE_DIGEST_MISMATCH",
                    }),
                    member({
                      id: "r2",
                      label: "remote-agy-stale",
                      status: "degraded",
                      hints: { readiness: "stale", execution_ready: "false" },
                      lastError: "REMOTE_PROBE_STALE",
                    }),
                    member({
                      id: "r3",
                      label: "remote-agy-relogin",
                      status: "needs_relogin",
                      hints: {},
                      lastError: "AUTH_EXPIRED",
                    }),
                    member({
                      id: "r4",
                      label: "remote-agy-degraded",
                      status: "degraded",
                      hints: {},
                      lastError: "UPSTREAM_UNAVAILABLE",
                    }),
                  ],
                }
              : pool,
          ),
        });
      }
      return Promise.resolve({ rows: [] });
    });
    renderPage(<ServicePoolsPage />);
    const gemini = await screen.findByTestId("pool-gemini");
    const g = within(gemini);
    expect(g.queryByText("可调度", { selector: "span.rounded-full" })).toBeNull();
    expect(g.queryByText("管理员停用")).toBeNull();
    expect(g.getByText("待重验").className).toContain("bg-warning-soft");
    expect(g.getByText("探针过期").className).toContain("bg-warning-soft");
    expect(g.getByText("需重新登录").className).toContain("bg-danger-soft");
    expect(g.getByText("降级不可用").className).toContain("bg-danger-soft");
    expect(g.getByText("REMOTE_PROBE_CORE_DIGEST_MISMATCH")).toBeTruthy();
    expect(g.getByText(/4 个成员 · 可调度 0/)).toBeTruthy();
    expect(g.getByText("异常 4")).toBeTruthy();
  });
});


const releaseMusic = vi.fn(async () => true);
vi.mock("../../../../components/chat/LiveBrowserStage", () => ({
  LiveBrowserStage: ({ agentId, handoffRequest, releaseOnlyRef }: {
    agentId: string; handoffRequest: {url:string}; releaseOnlyRef?: { current: typeof releaseMusic }
  }) => {
    if (releaseOnlyRef) releaseOnlyRef.current = releaseMusic;
    return <div data-testid="pool-session" data-url={handoffRequest.url}>{agentId}</div>;
  },
}));

test("Flow: service account is opt-in, login failure stays open, activation and pause never submit credentials", async () => {
  const google_flow: NonNullable<PoolsResponse["google_flow"]> = {
    worker: true, managed: false, allUsers: true, queued: 0,
    members: [{ slot: 1, status: "empty", checkedAt: null, busy: false }],
  };
  const baseAdminGet = adminGet.getMockImplementation()!;
  adminGet.mockImplementation(async (path: string) =>
    path === "/pools" ? { ...POOLS, google_flow: structuredClone(google_flow) } : baseAdminGet(path),
  );
  renderPage(<ServicePoolsPage />);
  const section = await screen.findByRole("region", { name: "Google Flow 服务池" });
  expect(screen.queryByTestId("pool-session")).toBeNull();
  fireEvent.click(within(section).getByRole("button", { name: "接入服务账号" }));
  expect((await screen.findByTestId("pool-session")).textContent).toBe("flow-pool-1");
  expect(adminSend).not.toHaveBeenCalled();
  adminSend.mockRejectedValueOnce(new Error("login missing"));
  fireEvent.click(within(section).getByRole("button", { name: "验证并启用" }));
  expect(await within(section).findByRole("alert")).toBeTruthy();
  expect(screen.getByTestId("pool-session")).toBeTruthy();
  google_flow.members[0]!.status = "active";
  fireEvent.click(within(section).getByRole("button", { name: "验证并启用" }));
  await waitFor(() => expect(screen.queryByTestId("pool-session")).toBeNull());
  expect(adminSend).toHaveBeenLastCalledWith("PATCH", "/pools/google-flow", { slot: 1, active: true });
  fireEvent.click(await within(section).findByRole("button", { name: "暂停接单" }));
  expect(adminSend).toHaveBeenLastCalledWith("PATCH", "/pools/google-flow", { slot: 1, active: false });
});

test("Google audio has a dedicated add-key path separate from Flow sign-in", async () => {
  const audio = { service: "google-audio", accepts_api_keys: true, members: [],
    counts: { active: 0, cooldown: 0, disabled: 0, total: 0 } };
  const get = adminGet.getMockImplementation()!;
  adminGet.mockImplementation(async (path: string) =>
    path === "/pools" ? { ...POOLS, pools: [...POOLS.pools, audio] } : get(path),
  );
  renderPage(<ServicePoolsPage />);
  const section = await screen.findByTestId("pool-google-audio");
  expect(section.textContent).toContain("不消耗 Flow 积分");
  fireEvent.click(within(section).getByRole("button", { name: /添加 key/ }));
  expect((await screen.findByRole("dialog")).textContent).toContain("Google 音频");
  expect(adminSend).not.toHaveBeenCalled();
});

test("Flow Music authorization during video work never sends a pause or switches the video browser", async () => {
  const google_flow: NonNullable<PoolsResponse["google_flow"]> = {
    worker: true, managed: true, allUsers: true, queued: 2,
    members: [{ slot: 1, status: "active", checkedAt: null, busy: true }],
  };
  const base = adminGet.getMockImplementation()!;
  adminGet.mockImplementation(async (path: string) => path === "/pools" ? { ...POOLS, google_flow } : base(path));
  renderPage(<ServicePoolsPage />);
  const section = within(await screen.findByRole("region", {name:"Google Flow 服务池"}));
  const start = () => fireEvent.click(section.getByRole("button",{name:"授权音乐"}));
  start();
  const stage = await section.findByTestId("pool-session");
  expect(stage.textContent).toBe("flow-music-1");
  expect(stage.getAttribute("data-url")).toBe("https://www.flowmusic.app/");
  expect(section.getByText(/服务账号 1 · 已启用 · 使用中/)).toBeTruthy();
  fireEvent.click(section.getByRole("button",{name:"收起"}));
  expect(adminSend).not.toHaveBeenCalled();
  start();
  adminSend.mockRejectedValueOnce(new Error("login missing"));
  const verify = () => fireEvent.click(section.getByRole("button",{name:"验证音乐登录"}));
  releaseMusic.mockResolvedValueOnce(false);
  verify();
  expect(await section.findByText(/仍在接管中/)).toBeTruthy();
  expect(adminSend).not.toHaveBeenCalled();
  verify();
  expect(await section.findByRole("alert")).toBeTruthy();
  expect(section.getByTestId("pool-session").textContent).toBe("flow-music-1");
  adminSend.mockResolvedValueOnce({musicLogin:true});
  verify();
  expect(await section.findByText(/音乐登录已验证/)).toBeTruthy();
  expect(section.queryByTestId("pool-session")).toBeNull();
  expect(section.getByText(/2 个排队/)).toBeTruthy();
  const check = ["PATCH","/pools/google-flow",{slot:1,action:"verify-music-login"}];
  expect(adminSend.mock.calls).toEqual([check,check]);
  expect(releaseMusic).toHaveBeenCalledTimes(3);
  start();
  await section.findByTestId("pool-session");
  adminSend.mockResolvedValueOnce({musicLogin:true,direct:false});
  verify();
  expect(await section.findByText(/音乐登录已验证，无需重新登录/)).toBeTruthy();
  expect(section.getByText(/每次作曲会新建独立侧聊/)).toBeTruthy();
  expect(section.queryByTestId("pool-session")).toBeNull();
  expect(adminSend.mock.calls).toEqual([check,check,check]);
  fireEvent.click(section.getByRole("button", {name:"启用订阅配乐"}));
  expect(adminSend).toHaveBeenLastCalledWith("PATCH", "/pools/google-flow", {slot:1,channel:"music",active:true});
});
