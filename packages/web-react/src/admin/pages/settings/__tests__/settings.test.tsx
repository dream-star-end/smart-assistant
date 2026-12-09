import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";
import SettingsPage from "../index";

// adminApi 用 vi.hoisted 提前建 spy，供 vi.mock 工厂引用（工厂被提升到文件顶）。
const { adminGet, adminSend } = vi.hoisted(() => ({
  adminGet: vi.fn(),
  adminSend: vi.fn(),
}));

vi.mock("../../../lib/adminApi", () => ({
  adminGet,
  adminSend,
  ApiError: class ApiError extends Error {},
  apiErrorMessage: (err: unknown, fallback: string) =>
    err instanceof Error && err.message ? err.message : fallback,
}));

// 混合 kind 的设置项，含一个 is_default 项。
const ROWS = [
  {
    key: "allow_registration",
    value: true,
    is_default: false,
    updated_at: "2026-07-01T00:00:00Z",
    updated_by: "7",
    meta: { kind: "boolean" },
  },
  {
    key: "signup_free_credits",
    value: 300,
    is_default: true, // 继承默认值 → 应出现「默认」徽标
    meta: { kind: "number", min: 0, max: 10000, description: "免费额度上限" },
  },
  {
    key: "risk_level",
    value: "medium",
    is_default: false,
    updated_at: "2026-07-05T00:00:00Z",
    meta: { kind: "enum", enumValues: ["low", "medium", "high"] },
  },
  {
    key: "billing_blocklist",
    value: ["FOO.com", "Bar.COM"],
    is_default: false,
    updated_at: "2026-07-06T00:00:00Z",
    meta: { kind: "string_array", max: 100 },
  },
];

const CATALOG_ITEMS = [
  {
    id: "DATABASE_URL",
    envKey: "DATABASE_URL",
    tier: "L0",
    sensitivity: "secret",
    riskTier: "T2",
    owner: "platform-pg",
    domain: "Infra/Boot",
    description: "主数据库连接串",
    effectiveValue: null,
    configured: true,
    redacted: true,
    provenance: "l0_env_only",
    updatedAt: null,
    updatedBy: null,
    epoch: "42",
  },
  {
    id: "REDIS_URL",
    envKey: "REDIS_URL",
    tier: "L0",
    sensitivity: "secret",
    riskTier: "T1",
    owner: "platform-cache",
    domain: "Infra/Boot",
    description: "Redis 连接串",
    effectiveValue: null,
    configured: false,
    redacted: true,
    provenance: "l0_env_only",
    updatedAt: null,
    updatedBy: null,
    epoch: "42",
  },
  {
    id: "maintenance_mode",
    envKey: "OC_MAINTENANCE_MODE",
    settingKey: "maintenance_mode",
    tier: "L1",
    sensitivity: "internal",
    riskTier: "T2",
    owner: "admin-ops",
    domain: "Auth/Security/Secrets",
    description: "全站维护模式开关",
    effectiveValue: false,
    configured: true,
    redacted: false,
    provenance: "db_override",
    updatedAt: "2026-12-08T10:00:00Z",
    updatedBy: "1",
    epoch: "42",
  },
  {
    id: "desktop_virtual_container",
    envKey: "OC_DESKTOP_VIRTUAL_CONTAINER",
    settingKey: "desktop_virtual_container",
    tier: "L1",
    sensitivity: "internal",
    riskTier: "T1",
    owner: "desktop",
    domain: "Container/Sandbox/RemotePool",
    description: "桌面虚拟容器门控",
    effectiveValue: false,
    configured: false,
    redacted: false,
    provenance: "l0_gate_blocked",
    updatedAt: null,
    updatedBy: null,
    epoch: "42",
  },
  {
    id: "feature_p5_chips",
    envKey: "OC_P5_CHIPS",
    settingKey: "feature_p5_chips",
    tier: "L2",
    sensitivity: "public",
    riskTier: "T0",
    owner: "web-react",
    domain: "FeatureFlag/UI",
    description: "消息操作栏记忆 chip 特性开关",
    effectiveValue: false,
    configured: true,
    redacted: false,
    provenance: "env_fallback",
    updatedAt: null,
    updatedBy: null,
    epoch: "42",
  },
];

function renderPage() {
  adminGet.mockImplementation(async (path: string) => {
    if (path === "/config-registry") {
      return { items: CATALOG_ITEMS, epoch: "42" };
    }
    return { rows: ROWS };
  });
  adminSend.mockResolvedValue({});
  return render(
    <ToastProvider>
      <TooltipProvider>
        <SettingsPage />
      </TooltipProvider>
    </ToastProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SettingsPage", () => {
  test("按前缀分组渲染 key，且 is_default 项显示「默认」徽标", async () => {
    renderPage();

    // 首载完成：所有 key 渲染出来
    expect(await screen.findByText("allow_registration")).toBeTruthy();
    expect(screen.getByText("signup_free_credits")).toBeTruthy();
    expect(screen.getByText("risk_level")).toBeTruthy();
    expect(screen.getByText("billing_blocklist")).toBeTruthy();

    // 前缀分组标题（signup→注册 / risk→风控 / billing→计费）
    expect(screen.getByText("注册")).toBeTruthy();
    expect(screen.getByText("风控")).toBeTruthy();
    expect(screen.getByText("计费")).toBeTruthy();

    // 「默认」徽标：顶部说明 1 个 + is_default 行 1 个 ⇒ ≥2，且不暴露数据库表名黑话
    expect(screen.getAllByText("默认").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/system_settings/)).toBeNull();
    expect(screen.queryByText(/admin_audit/)).toBeNull();

    // GET /settings 只拉一次（配置页无轮询，台账子页签惰性加载）
    expect(adminGet).toHaveBeenCalledTimes(1);
    expect(adminGet).toHaveBeenCalledWith("/settings");
  });

  test("支持搜索设置项与「仅看已修改项」一键筛选", async () => {
    renderPage();
    expect(await screen.findByText("signup_free_credits")).toBeTruthy();

    // 一键仅看已修改项：隐藏 is_default=true 的 signup_free_credits
    fireEvent.click(screen.getByRole("button", { name: /仅看已修改项/ }));
    expect(screen.queryByText("signup_free_credits")).toBeNull();
    expect(screen.getByText("allow_registration")).toBeTruthy();

    // 切回全部设置并按说明/键名快速搜索（SearchInput 内部走 setTimeout 回传）
    fireEvent.click(screen.getByRole("button", { name: "全部设置" }));
    expect(screen.getByText("signup_free_credits")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("搜索设置项名称或说明…"), {
      target: { value: "免费额度" },
    });
    await waitFor(() => expect(screen.queryByText("risk_level")).toBeNull());
    expect(screen.getByText("signup_free_credits")).toBeTruthy();
  });

  test("boolean 项改开关后保存 → PUT 携带布尔 false", async () => {
    renderPage();
    const row = await screen.findByTestId("setting-allow_registration");

    // 初值 true → 点开关切到 false
    const sw = within(row).getByRole("switch");
    fireEvent.click(sw);

    fireEvent.click(within(row).getByRole("button", { name: "保存" }));

    const dialog = await screen.findByRole("dialog", { name: "确认关键设置变更？" });
    expect(within(dialog).getByText("true")).toBeTruthy();
    expect(within(dialog).getByText("false")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "确认保存" }));

    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("PUT", "/settings/allow_registration", {
        value: false,
        description: "",
      }),
    );
    // value 必须是布尔类型，不是字符串 "false"
    const [, , body] = adminSend.mock.calls[0];
    expect(body.value).toBe(false);
    expect(typeof body.value).toBe("boolean");
  });

  test("string_array 项保存 → split+trim+lowercase 成数组", async () => {
    renderPage();
    const row = await screen.findByTestId("setting-billing_blocklist");

    const ta = within(row).getByLabelText("billing_blocklist 取值");
    fireEvent.change(ta, { target: { value: "Alpha.com, Beta.COM\nGamma.com\n" } });

    fireEvent.click(within(row).getByRole("button", { name: "保存" }));

    const dialog = await screen.findByRole("dialog", { name: "确认保存设置？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "确认保存" }));

    await waitFor(() => expect(adminSend).toHaveBeenCalledTimes(1));
    const [method, path, body] = adminSend.mock.calls[0];
    expect(method).toBe("PUT");
    expect(path).toBe("/settings/billing_blocklist");
    expect(body.value).toEqual(["alpha.com", "beta.com", "gamma.com"]);
  });

  test("显示风险等级、更新人和审计深链", async () => {
    renderPage();
    const row = await screen.findByTestId("setting-allow_registration");
    expect(within(row).getByText("关键风险")).toBeTruthy();
    expect(within(row).getByText((_, el) => el?.textContent === "by #7")).toBeTruthy();
    expect(within(row).getByText("查看审计").getAttribute("href")).toBe("#tab=audit");
  });

  test("number 项空串被拦截，不发请求", async () => {
    renderPage();
    const row = await screen.findByTestId("setting-signup_free_credits");

    const input = within(row).getByLabelText("signup_free_credits 取值");
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(within(row).getByRole("button", { name: "保存" }));

    // 空串被客户端拦截，adminSend 不应被调用
    await waitFor(() => expect(adminSend).not.toHaveBeenCalled());
  });

  test("配置台账子页签：展示 L0 密钥脱敏徽章、来源溯源、T2 高危标签与 Tier 筛选", async () => {
    renderPage();
    await screen.findByText("allow_registration");

    fireEvent.click(screen.getByRole("tab", { name: "配置台账（Config Registry）" }));

    const dbItem = await screen.findByTestId("registry-item-DATABASE_URL");
    expect(adminGet).toHaveBeenCalledWith("/config-registry");
    expect(within(dbItem).getByText("已配置")).toBeTruthy();
    expect(within(dbItem).getByText("L0 冷启")).toBeTruthy();
    expect(within(dbItem).getByText("T2 高危")).toBeTruthy();
    expect(within(dbItem).getByText("只读（L0 冷启）")).toBeTruthy();

    const redisItem = screen.getByTestId("registry-item-REDIS_URL");
    expect(within(redisItem).getByText("未配置")).toBeTruthy();

    const gateItem = screen.getByTestId("registry-item-desktop_virtual_container");
    expect(within(gateItem).getByText("L0 门控拦截")).toBeTruthy();

    const chipsItem = screen.getByTestId("registry-item-feature_p5_chips");
    expect(within(chipsItem).getByText("Env 回退")).toBeTruthy();

    // 按 Tier 筛选 L2
    fireEvent.click(screen.getByRole("button", { name: "L2 跨进程" }));
    expect(screen.queryByTestId("registry-item-DATABASE_URL")).toBeNull();
    expect(screen.getByTestId("registry-item-feature_p5_chips")).toBeTruthy();
  });

  test("配置台账 L2 键：支持编辑前 Diff 预览与一键回滚", async () => {
    renderPage();
    await screen.findByText("allow_registration");

    fireEvent.click(screen.getByRole("tab", { name: "配置台账（Config Registry）" }));
    const chipsItem = await screen.findByTestId("registry-item-feature_p5_chips");

    // 1. Diff 预览
    adminSend.mockResolvedValueOnce({
      key: "feature_p5_chips",
      tier: "L2",
      riskTier: "T0",
      before: false,
      after: true,
      provenanceBefore: "env_fallback",
      provenanceAfter: "db_override",
      affectedScopes: ["master", "container", "browser"],
      warnings: ["该变更将在 30 秒内推送至在线容器与浏览器前端"],
    });

    fireEvent.click(within(chipsItem).getByRole("button", { name: "编辑 / Diff 预览" }));
    const editDialog = await screen.findByRole("dialog", { name: "编辑配置与 Diff 预览" });
    fireEvent.click(within(editDialog).getByRole("switch", { name: "feature_p5_chips 开关" }));
    fireEvent.click(within(editDialog).getByRole("button", { name: "预览 Diff" }));

    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/settings/feature_p5_chips/preview", {
        value: true,
      }),
    );

    const previewBox = await within(editDialog).findByTestId("config-diff-preview");
    expect(within(previewBox).getByText("master")).toBeTruthy();
    expect(within(previewBox).getByText("container")).toBeTruthy();
    expect(within(previewBox).getByText("browser")).toBeTruthy();
    expect(within(previewBox).getByText("该变更将在 30 秒内推送至在线容器与浏览器前端")).toBeTruthy();

    fireEvent.click(within(editDialog).getByRole("button", { name: "取消" }));

    // 2. 一键回滚（恢复默认）
    adminSend.mockResolvedValueOnce({ ok: true });
    fireEvent.click(within(chipsItem).getByRole("button", { name: "一键回滚" }));
    const rollbackDialog = await screen.findByRole("dialog", { name: "一键回滚配置" });
    fireEvent.click(within(rollbackDialog).getByLabelText(/恢复默认/));
    fireEvent.change(within(rollbackDialog).getByLabelText(/回滚原因/), {
      target: { value: "回归演练回退" },
    });
    fireEvent.click(within(rollbackDialog).getByRole("button", { name: "确认回滚" }));

    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/settings/feature_p5_chips/rollback", {
        mode: "default",
        reason: "回归演练回退",
      }),
    );
  });
});
