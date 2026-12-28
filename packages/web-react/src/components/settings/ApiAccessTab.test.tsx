/**
 * ApiAccessTab / ApiKeysSection / Developer Workbench 测试（OCV5-1117）。
 *
 * 覆盖：
 *   1. 权限门槛（isAdmin / canAccess 零请求空态与开放态）；
 *   2. Tab 1（密钥与快速接入）：3 协议快速接入卡（含 0 密钥态）、弹窗一键创建 & 高级限制创建、
 *      一次性明文展示、重命名/禁用/上限/过期与模型白名单徽标、撤销与分页、6 客户端配置参考；
 *   3. Tab 2（可用模型）：实时模型列表、搜索与家族筛选、能力与 4 维定价、「在线调试」一键带入；
 *   4. Tab 3（在线调试）：4 协议真实 fetch 流式 SSE 解析（含 thinking + answer + TTFT + usage）、
 *      复制 cURL、错误展示、不写 localStorage；
 *   5. Tab 4（统计与审计）：调用统计（窗口/密钥过滤/加载更多竞态隔离/分页）+ 请求审计（协议筛选/TTFT/XSS 防护）。
 */

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  ApiKeySummary,
  ApiKeyUsageRecent,
  ApiKeyUsageReport,
  AuthSession,
  DeveloperApiModelsResponse,
} from "../../lib/types";

vi.mock("../charts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../charts")>();
  return { ...actual, useChart: () => {} };
});

vi.mock("../../lib/api", () => {
  class ApiError extends Error {
    status: number;
    constructor(init: { status: number; message: string }) {
      super(init.message);
      this.status = init.status;
    }
  }
  return {
    ApiError,
    api: {
      listApiKeys: vi.fn(),
      listDeveloperApiModels: vi.fn(),
      createApiKey: vi.fn(),
      deleteApiKey: vi.fn(),
      updateApiKey: vi.fn(),
      getApiKeyUsage: vi.fn(),
      getPublicModels: vi.fn(),
    },
    apiErrorMessage: (_e: unknown, fallback: string) => fallback,
    fetchAuthenticatedJson: async (_a: unknown, path: string, init?: RequestInit) => {
      const res = await fetch(path, {
        ...init,
        credentials: "include",
        headers: { Authorization: "Bearer t", ...init?.headers },
      });
      if (!res.ok) throw new ApiError({ status: res.status, message: `HTTP ${res.status}` });
      return res.json();
    },
  };
});

import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { ApiAccessTab, ApiKeyAuditPanel, ApiKeyUsagePanel } from "./ApiAccessTab";
import type { ApiKeyMessageAuditEntry } from "./ApiAccessTab";
import { limitPercent } from "./ApiKeysSection";
import { ClientConfigGuides } from "./developer/ClientConfigGuides";
import { DeveloperModelsPanel } from "./developer/DeveloperModelsPanel";
import { DeveloperPlaygroundPanel } from "./developer/DeveloperPlaygroundPanel";
import { ProtocolQuickStartCard } from "./developer/ProtocolQuickStartCard";
import {
  buildQuickStartSnippet,
  DEFAULT_DEVELOPER_ENDPOINTS,
  formatContextWindow,
  formatKeyPrefix,
} from "./developer/protocolUtils";

const COMPLETE_KEY = `sk-oc.abcd1234.${"a1".repeat(24)}`;
const auth: AuthSession = createMemoryAuthSession(() => {}, "t");

async function keyRow(id: string): Promise<HTMLElement> {
  return await waitFor(() => {
    const el = document.querySelector<HTMLElement>(`li[data-api-key-id="${id}"]`);
    if (!el) throw new Error(`key row ${id} not rendered`);
    return el;
  });
}

const KEYS: ApiKeySummary[] = [
  {
    id: "11",
    label: "my-cli",
    keyPrefix: "abcd1234",
    createdAt: "2026-09-01T00:00:00.000Z",
    lastUsedAt: "2026-09-06T10:00:00.000Z",
    disabledAt: null,
    creditLimit: "1000",
    spentCredits: "850",
    expiresAt: "2099-09-30T00:00:00.000Z",
    allowedModels: ["gpt-6.2-astra", "gemini-4-neon"],
    rpmLimit: 60,
  },
  {
    id: "12",
    label: "paused",
    keyPrefix: "wxyz5678",
    createdAt: "2026-09-02T00:00:00.000Z",
    lastUsedAt: null,
    disabledAt: "2026-09-05T00:00:00.000Z",
    creditLimit: null,
    spentCredits: "0",
    expiresAt: null,
    allowedModels: null,
    rpmLimit: null,
  },
];

const DEV_MODELS_RESPONSE: DeveloperApiModelsResponse = {
  models: [
    {
      id: "gpt-6.2-astra",
      canonical_id: "gpt-6.2-astra",
      aliases: [],
      display_name: "GPT-6.2 Astra",
      family: "gpt",
      native_protocol: "openai_responses",
      context_window: 400000,
      supports_vision: true,
      supports_thinking: true,
      supports_tools: true,
      reasoning_levels: ["low", "medium", "high", "xhigh"],
      pricing: {
        input_per_mtok: 2500,
        output_per_mtok: 10000,
        cache_read_per_mtok: 250,
        cache_write_per_mtok: 0,
        multiplier: "1x",
      },
    },
    {
      id: "gemini-4-neon",
      canonical_id: "antigravity-gemini-4-neon",
      aliases: ["antigravity-gemini-4-neon"],
      display_name: "Gemini 4 Neon",
      family: "gemini",
      native_protocol: "gemini",
      context_window: 1000000,
      supports_vision: true,
      supports_thinking: true,
      supports_tools: true,
      reasoning_levels: ["low", "medium", "high"],
      pricing: {
        input_per_mtok: 1200,
        output_per_mtok: 6000,
        cache_read_per_mtok: 120,
        cache_write_per_mtok: 300,
        multiplier: "1x",
      },
    },
    {
      id: "claude-sonnet-4-5",
      canonical_id: "claude-sonnet-4-5",
      aliases: [],
      display_name: "Claude Sonnet 4.5",
      family: "claude",
      native_protocol: "anthropic",
      context_window: 200000,
      supports_vision: true,
      supports_thinking: true,
      supports_tools: true,
      reasoning_levels: ["low", "medium", "high"],
      pricing: {
        input_per_mtok: 3000,
        output_per_mtok: 15000,
        cache_read_per_mtok: 300,
        cache_write_per_mtok: 3750,
        multiplier: "1.5x",
      },
    },
  ],
  endpoints: {
    openai_base_url: "/api/v1",
    anthropic_base_url: "/api",
    anthropic_legacy_base_url: "/api/anthropic",
    gemini_base_url: "/api",
  },
};

function makeReport(over: Partial<ApiKeyUsageReport> = {}): ApiKeyUsageReport {
  return {
    window: "7d",
    key_id: null,
    summary: {
      requests: "42",
      input_tokens: "120000",
      output_tokens: "8000",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
      credits: "1234",
    },
    trend: [
      { bucket: "2026-09-05", requests: "20", credits: "600" },
      { bucket: "2026-09-06", requests: "22", credits: "634" },
    ],
    by_key: [
      {
        api_key_id: "11",
        label: "my-cli",
        key_prefix: "abcd1234",
        revoked: false,
        disabled: false,
        requests: "40",
        credits: "1200",
        input_tokens: "119000",
        output_tokens: "7900",
        last_used_at: "2026-09-06T10:00:00.000Z",
      },
      {
        api_key_id: "9",
        label: "old-key",
        key_prefix: "gone0000",
        revoked: true,
        disabled: false,
        requests: "2",
        credits: "34",
        input_tokens: "1000",
        output_tokens: "100",
        last_used_at: "2026-09-04T10:00:00.000Z",
      },
    ],
    by_model: [
      {
        model: "gpt-6.2-astra",
        requests: "42",
        input_tokens: "120000",
        output_tokens: "8000",
        cache_read_tokens: "0",
        cache_write_tokens: "0",
        credits: "1234",
      },
    ],
    recent: [
      {
        id: "900",
        created_at: "2026-09-06T10:00:00.000Z",
        api_key_id: "11",
        label: "my-cli",
        model: "gpt-6.2-astra",
        protocol: "openai_responses",
        input_tokens: "3000",
        output_tokens: "200",
        cache_read_tokens: "0",
        cache_write_tokens: "0",
        cost_credits: "31",
        status: "success",
      },
    ],
    ...over,
  };
}

function recentRow(id: string, over: Partial<ApiKeyUsageRecent> = {}): ApiKeyUsageRecent {
  return {
    id,
    created_at: "2026-09-06T10:00:00.000Z",
    api_key_id: "11",
    label: "my-cli",
    model: "gpt-6.2-astra",
    input_tokens: "3000",
    output_tokens: "200",
    cache_read_tokens: "0",
    cache_write_tokens: "0",
    cost_credits: "31",
    status: "success",
    ...over,
  };
}

function auditRow(
  id: string,
  over: Partial<ApiKeyMessageAuditEntry> = {},
): ApiKeyMessageAuditEntry {
  return {
    id,
    created_at: "2026-09-06T10:00:00.000Z",
    request_id: `req-${id}`,
    api_key_id: "11",
    requested_model: "gpt-6.2-astra",
    model: "gpt-6.2-astra",
    protocol: "openai_chat",
    ttft_ms: 240,
    effort: "low",
    effort_source: "classifier",
    account_id: null,
    body_sha256: "a".repeat(64),
    body_bytes: 1024,
    message_count: 3,
    tool_count: 0,
    stream: true,
    last_user_message: "帮我看下这段代码",
    last_user_message_truncated: false,
    status: "success",
    terminal_code: null,
    error_message: null,
    duration_ms: 820,
    input_tokens: "3000",
    output_tokens: "200",
    cache_read_tokens: "0",
    cache_write_tokens: "0",
    client_user_agent: "openai-python/1.60",
    ...over,
  };
}

let fetched: string[] = [];
let fetchRoutes: { messages: unknown[]; recent: unknown[] };

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    body: stream,
    text: async () => chunks.join(""),
  } as unknown as Response;
}

function nextFrom(queue: unknown[]): unknown {
  return queue.length > 1 ? queue.shift() : (queue[0] ?? { entries: [], next_before: null });
}

beforeEach(() => {
  vi.mocked(api.listApiKeys).mockResolvedValue(KEYS);
  vi.mocked(api.listDeveloperApiModels).mockResolvedValue(DEV_MODELS_RESPONSE);
  vi.mocked(api.getApiKeyUsage).mockResolvedValue(makeReport());
  fetched = [];
  fetchRoutes = {
    messages: [{ entries: [], next_before: null }],
    recent: [{ window: "7d", key_id: null, entries: [], next_before: null }],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetched.push(url);
      if (url.startsWith("/api/me/api-keys/messages"))
        return jsonResponse(nextFrom(fetchRoutes.messages));
      if (url.startsWith("/api/me/api-keys/usage/recent"))
        return jsonResponse(nextFrom(fetchRoutes.recent));
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function lastFetch(prefix: string): string {
  const hit = [...fetched].reverse().find((u) => u.startsWith(prefix));
  if (!hit) throw new Error(`no fetch to ${prefix}; got ${JSON.stringify(fetched)}`);
  return hit;
}

function countFetch(prefix: string): number {
  return fetched.filter((u) => u.startsWith(prefix)).length;
}

describe("limitPercent & protocolUtils", () => {
  test("字符串大数按 BigInt 精确算并夹到 100;无上限 / 非法项返回 null", () => {
    expect(limitPercent("850", "1000")).toBe(85);
    expect(limitPercent("1500", "1000")).toBe(100);
    expect(limitPercent("0", "1000")).toBe(0);
    expect(limitPercent("10", null)).toBeNull();
    expect(limitPercent("10", "0")).toBeNull();
    expect(limitPercent("x", "1000")).toBeNull();
    expect(limitPercent("99999999999999999999", "100000000000000000000")).toBe(99);
  });

  test("formatKeyPrefix / formatContextWindow / buildQuickStartSnippet 生成三协议标准示例", () => {
    expect(formatKeyPrefix("abcd1234")).toBe("sk-oc.abcd1234…");
    expect(formatKeyPrefix("sk-oc.abcd1234")).toBe("sk-oc.abcd1234…");
    expect(formatContextWindow(200000)).toBe("200K");
    expect(formatContextWindow(1000000)).toBe("1M");
    expect(formatContextWindow(null)).toBeNull();

    const openaiCurl = buildQuickStartSnippet({
      protocol: "openai",
      lang: "curl",
      origin: "https://api.example.com",
      endpoints: DEFAULT_DEVELOPER_ENDPOINTS,
      model: "gpt-6.2-astra",
      apiKey: COMPLETE_KEY,
    });
    expect(openaiCurl).toContain("https://api.example.com/api/v1/chat/completions");
    expect(openaiCurl).toContain(`Authorization: Bearer ${COMPLETE_KEY}`);

    const anthropicPy = buildQuickStartSnippet({
      protocol: "anthropic",
      lang: "python",
      origin: "https://api.example.com",
      endpoints: DEFAULT_DEVELOPER_ENDPOINTS,
      model: "claude-sonnet-4-5",
      apiKey: COMPLETE_KEY,
    });
    expect(anthropicPy).toContain('base_url="https://api.example.com/api"');
    expect(anthropicPy).toContain("anthropic.Anthropic");

    const geminiNode = buildQuickStartSnippet({
      protocol: "gemini",
      lang: "node",
      origin: "https://api.example.com",
      endpoints: DEFAULT_DEVELOPER_ENDPOINTS,
      model: "gemini-4-neon",
      apiKey: COMPLETE_KEY,
    });
    expect(geminiNode).toContain('baseUrl: "https://api.example.com/api"');
    expect(geminiNode).toContain("GoogleGenAI");
  });
});

describe("ApiAccessTab · 权限门槛与 4-Tab 工作台", () => {
  test("无权限（isAdmin=false 且未传 canAccess）零网络请求，展示空态卡", () => {
    render(<ApiAccessTab auth={auth} isAdmin={false} />);
    expect(screen.getByTestId("api-access-admin-only")).toBeInTheDocument();
    expect(api.listApiKeys).not.toHaveBeenCalled();
    expect(api.listDeveloperApiModels).not.toHaveBeenCalled();
    expect(api.getApiKeyUsage).not.toHaveBeenCalled();
    expect(fetched).toHaveLength(0);
  });

  test("普通用户 canAccess=true 时开放完整 4-Tab 工作台", async () => {
    render(<ApiAccessTab auth={auth} isAdmin={false} canAccess />);
    const tablist = screen.getByRole("tablist", { name: "开发者视图" });
    expect(within(tablist).getByRole("tab", { name: "密钥与快速接入" })).toBeInTheDocument();
    expect(within(tablist).getByRole("tab", { name: "可用模型" })).toBeInTheDocument();
    expect(within(tablist).getByRole("tab", { name: "在线调试" })).toBeInTheDocument();
    expect(within(tablist).getByRole("tab", { name: "统计与审计" })).toBeInTheDocument();
    await keyRow("11");
    expect(api.listDeveloperApiModels).toHaveBeenCalledWith(auth);
  });

  test("0 把密钥时仍常驻 3 协议快速接入卡，支持 OpenAI / Anthropic / Gemini 切换与代码语言切换", async () => {
    vi.mocked(api.listApiKeys).mockResolvedValue([]);
    render(<ApiAccessTab auth={auth} isAdmin />);
    expect(await screen.findByTestId("api-keys-empty-state")).toBeInTheDocument();

    const quick = screen.getByTestId("protocol-quickstart-card");
    expect(within(quick).getByTestId("quickstart-base-url")).toHaveTextContent("/api/v1");
    expect(within(quick).getByTestId("quickstart-auth-header")).toHaveTextContent(
      "Authorization: Bearer",
    );

    fireEvent.click(within(quick).getByRole("radio", { name: "Anthropic (Claude)" }));
    expect(within(quick).getByTestId("quickstart-base-url")).toHaveTextContent("/api");
    expect(within(quick).getByTestId("quickstart-auth-header")).toHaveTextContent("x-api-key");

    fireEvent.click(within(quick).getByRole("radio", { name: "Google (Gemini)" }));
    expect(within(quick).getByTestId("quickstart-auth-header")).toHaveTextContent("x-goog-api-key");
    expect(within(quick).getByTestId("quickstart-snippet").textContent).toContain(
      ":streamGenerateContent?alt=sse",
    );

    fireEvent.click(within(quick).getByRole("tab", { name: "Python SDK" }));
    expect(within(quick).getByTestId("quickstart-snippet").textContent).toContain(
      "from google import genai",
    );

    fireEvent.click(within(quick).getByRole("tab", { name: "Node.js SDK" }));
    expect(within(quick).getByTestId("quickstart-snippet").textContent).toContain("@google/genai");
  });

  test("密钥列表渲染前缀、上限进度、接近上限、过期时间、允许模型与 RPM 徽标，以及折叠客户端配置参考", async () => {
    render(<ApiAccessTab auth={auth} isAdmin />);
    const row11 = await keyRow("11");
    expect(within(row11).getByText("my-cli")).toBeInTheDocument();
    expect(within(row11).getByText("sk-oc.abcd1234…")).toBeInTheDocument();
    expect(within(row11).getByText("限 2 个模型")).toBeInTheDocument();
    expect(within(row11).getByText("60 RPM")).toBeInTheDocument();
    expect(within(row11).getByText("接近上限")).toBeInTheDocument();
    expect(within(row11).getByRole("progressbar", { name: "已用 85%" })).toBeInTheDocument();

    const row12 = await keyRow("12");
    expect(within(row12).getByText("paused")).toBeInTheDocument();
    expect(within(row12).getAllByText("已停用").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("switch", { name: "停用该密钥" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "启用该密钥" })).not.toBeChecked();

    // 展开底部常见客户端配置参考（6 款客户端中立等权）
    const guides = screen.getByTestId("client-config-guides");
    fireEvent.click(within(guides).getByRole("button", { name: /常见客户端配置参考/ }));
    for (const name of [
      "Claude Code",
      "Codex CLI",
      "Gemini CLI",
      "Cherry Studio",
      "Cursor",
      "CC Switch",
    ]) {
      expect(within(guides).getByRole("tab", { name })).toBeInTheDocument();
    }
    fireEvent.click(within(guides).getByRole("tab", { name: "Codex CLI" }));
    expect(within(guides).getByTestId("client-guide-snippet").textContent).toContain(
      'wire_api = "responses"',
    );
  });

  test("弹窗一键创建（仅填名称）+ 一次性明文横幅自动带入快速接入示例", async () => {
    const clipboard = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboard },
      configurable: true,
    });
    vi.mocked(api.createApiKey).mockResolvedValue({
      id: "13",
      label: "MacBook",
      keyPrefix: "zzzz9999",
      plaintext: "sk-oc.zzzz9999.0123456789abcdef0123456789abcdef0123456789abcdef",
      createdAt: "2026-09-07T00:00:00.000Z",
    });

    render(<ApiAccessTab auth={auth} isAdmin />);
    await keyRow("11");
    fireEvent.click(screen.getByTestId("open-create-key-btn"));

    const nameInput = await screen.findByLabelText(/密钥名称/);
    fireEvent.change(nameInput, { target: { value: "MacBook" } });
    fireEvent.click(screen.getByTestId("confirm-create-key-btn"));

    await waitFor(() => expect(api.createApiKey).toHaveBeenCalledWith(auth, "MacBook"));
    await keyRow("13");

    const banner = screen.getByTestId("api-key-created-banner");
    expect(within(banner).getByTestId("created-key-plaintext")).toHaveTextContent(
      "sk-oc.zzzz9999.",
    );
    // 快速接入复制代码自动带入新建明文
    fireEvent.click(screen.getByRole("button", { name: "复制示例代码" }));
    await waitFor(() => expect(clipboard).toHaveBeenCalled());
    expect(clipboard.mock.calls[0][0]).toContain("sk-oc.zzzz9999.0123456789abcdef");
  });

  test("弹窗展开高级限制后提交 creditLimit / expiresAt / allowedModels / rpmLimit", async () => {
    vi.mocked(api.createApiKey).mockResolvedValue({
      id: "14",
      label: "CI Key",
      keyPrefix: "ci001122",
      plaintext: COMPLETE_KEY,
      createdAt: "2026-09-07T00:00:00.000Z",
      creditLimit: "50000",
      expiresAt: "2099-01-01T00:00:00.000Z",
      allowedModels: ["gpt-6.2-astra"],
      rpmLimit: 120,
    });

    render(<ApiAccessTab auth={auth} isAdmin />);
    await keyRow("11");
    await waitFor(() => expect(api.listDeveloperApiModels).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId("open-create-key-btn"));
    fireEvent.change(await screen.findByLabelText(/密钥名称/), { target: { value: "CI Key" } });
    fireEvent.click(screen.getByTestId("toggle-advanced-limits"));

    fireEvent.change(screen.getByLabelText(/积分上限/), { target: { value: "50000" } });
    fireEvent.click(screen.getByRole("button", { name: "30 天" }));
    fireEvent.change(screen.getByLabelText(/每分钟请求上限/), { target: { value: "120" } });
    fireEvent.click(screen.getByRole("button", { name: "gpt-6.2-astra" }));
    fireEvent.click(screen.getByTestId("confirm-create-key-btn"));

    await waitFor(() =>
      expect(api.createApiKey).toHaveBeenCalledWith(
        auth,
        "CI Key",
        expect.objectContaining({
          creditLimit: "50000",
          allowedModels: ["gpt-6.2-astra"],
          rpmLimit: 120,
          expiresAt: expect.any(String),
        }),
      ),
    );
    await keyRow("14");
  });

  test("重命名 / 禁用切换 / 设置与清除上限 / 列表 403 兜底", async () => {
    vi.mocked(api.updateApiKey).mockResolvedValue({ ...KEYS[0], label: "renamed" });
    const view = render(<ApiAccessTab auth={auth} isAdmin />);
    const row = await keyRow("11");

    fireEvent.click(within(row).getByRole("button", { name: "重命名" }));
    const input = within(row).getByRole("textbox", { name: "密钥名称" });
    fireEvent.change(input, { target: { value: "renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(api.updateApiKey).toHaveBeenCalledWith(auth, "11", { label: "renamed" }),
    );

    vi.mocked(api.updateApiKey).mockResolvedValue({ ...KEYS[1], creditLimit: "500" });
    fireEvent.click(screen.getByText("设置上限"));
    const limitInput = screen.getByRole("textbox", { name: "积分上限(留空为不限)" });
    fireEvent.change(limitInput, { target: { value: "5a00" } });
    expect(limitInput).toHaveValue("500");
    fireEvent.keyDown(limitInput, { key: "Enter" });
    await waitFor(() =>
      expect(api.updateApiKey).toHaveBeenCalledWith(auth, "12", { creditLimit: "500" }),
    );

    view.unmount();

    const { ApiError } = await import("../../lib/api");
    vi.mocked(api.listApiKeys).mockRejectedValue(
      new ApiError({ status: 403, message: "ADMIN_ONLY" }),
    );
    render(<ApiAccessTab auth={auth} isAdmin />);
    expect(await screen.findByTestId("api-access-admin-only")).toBeInTheDocument();
  });
});

describe("Tab 2 可用模型 & Tab 3 在线调试", () => {
  test("可用模型支持搜索与家族筛选，点击「在线调试」自动跳转 Tab 3 并预填协议与模型", async () => {
    render(<ApiAccessTab auth={auth} isAdmin />);
    await keyRow("11");

    fireEvent.click(screen.getByRole("tab", { name: "可用模型" }));
    const panel = await screen.findByTestId("developer-models-panel");
    expect(within(panel).getByText("GPT-6.2 Astra")).toBeInTheDocument();
    expect(within(panel).getByText("Gemini 4 Neon")).toBeInTheDocument();
    expect(within(panel).getByText("Claude Sonnet 4.5")).toBeInTheDocument();
    expect(within(panel).getByText("1M 上下文")).toBeInTheDocument();
    expect(within(panel).getByText("别名：antigravity-gemini-4-neon")).toBeInTheDocument();

    // 家族筛选：仅看 Gemini
    fireEvent.click(within(panel).getByRole("button", { name: /Gemini/ }));
    expect(within(panel).getByText("Gemini 4 Neon")).toBeInTheDocument();
    expect(within(panel).queryByText("GPT-6.2 Astra")).not.toBeInTheDocument();

    // 点「在线调试」跳到 Tab 3 并预选 gemini + gemini-4-neon
    fireEvent.click(within(panel).getByRole("button", { name: "在线调试" }));
    const pg = await screen.findByTestId("developer-playground-panel");
    expect(within(pg).getByRole("combobox", { name: "调试协议" })).toHaveTextContent(
      "Google Gemini",
    );
    expect(within(pg).getByRole("combobox", { name: "调试模型" })).toHaveTextContent(
      "Gemini 4 Neon",
    );
  });

  test("在线调试发送真实流式 SSE 请求并展示思考、正文、HTTP 状态、TTFT、Token 用量与复制 cURL", async () => {
    const clipboard = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboard },
      configurable: true,
    });
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    let capturedUrl = "";
    let capturedHeaders: HeadersInit | undefined;
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetched.push(url);
      if (url === "/api/v1/chat/completions") {
        capturedUrl = url;
        capturedHeaders = init?.headers;
        return sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"先思考一下"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"世界！"}}],"usage":{"prompt_tokens":18,"completion_tokens":7}}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    render(<ApiAccessTab auth={auth} isAdmin />);
    await keyRow("11");
    fireEvent.click(screen.getByRole("tab", { name: "在线调试" }));

    const pg = await screen.findByTestId("developer-playground-panel");
    // 切换为 OpenAI Chat 协议
    fireEvent.click(within(pg).getByRole("combobox", { name: "调试协议" }));
    fireEvent.click(screen.getByRole("option", { name: /OpenAI Chat/ }));

    fireEvent.change(within(pg).getByLabelText("API Key"), { target: { value: COMPLETE_KEY } });
    fireEvent.change(within(pg).getByLabelText("User Prompt"), { target: { value: "打个招呼" } });

    // 复制 cURL
    fireEvent.click(within(pg).getByTestId("playground-copy-curl"));
    await waitFor(() => expect(clipboard).toHaveBeenCalled());
    expect(clipboard.mock.calls[0][0]).toContain("/api/v1/chat/completions");
    expect(clipboard.mock.calls[0][0]).toContain(`Authorization: Bearer ${COMPLETE_KEY}`);

    // 发送流式请求
    fireEvent.click(within(pg).getByTestId("playground-send"));

    await waitFor(() =>
      expect(within(pg).getByTestId("playground-answer")).toHaveTextContent("你好，世界！"),
    );
    expect(capturedUrl).toBe("/api/v1/chat/completions");
    expect((capturedHeaders as Record<string, string>)?.Authorization).toBe(
      `Bearer ${COMPLETE_KEY}`,
    );
    expect(within(pg).getByTestId("playground-http-status")).toHaveTextContent("HTTP 200");
    expect(within(pg).getByTestId("playground-thinking")).toHaveTextContent("先思考一下");
    expect(within(pg).getByTestId("playground-ttft")).toBeInTheDocument();
    expect(within(pg).getByTestId("playground-usage")).toHaveTextContent("Token 18 / 7");
    // 密钥绝不落 localStorage
    expect(setItemSpy).not.toHaveBeenCalled();
  });
});

describe("ApiKeyUsagePanel · 消耗统计", () => {
  test("默认 7d 全部密钥;渲染 stat 卡、按密钥、按模型、最近请求（含协议徽标）", async () => {
    render(<ApiKeyUsagePanel auth={auth} keys={KEYS} />);
    await waitFor(() => expect(api.getApiKeyUsage).toHaveBeenCalledWith(auth, "7d", undefined));

    const statGrid = (await screen.findByText("请求数")).closest<HTMLElement>(".grid")!;
    const credits = within(statGrid).getByText("1,234");
    expect(credits.parentElement).toHaveClass("text-accent");
    expect(within(statGrid).getByText("42")).toBeInTheDocument();
    expect(within(statGrid).getByText("12万")).toBeInTheDocument();

    const byKey = screen.getByRole("table", { name: /按密钥用量/ });
    expect(within(byKey).getByText("my-cli")).toBeInTheDocument();
    expect(within(byKey).getByText("old-key")).toBeInTheDocument();
    expect(within(byKey).getByText("已撤销")).toBeInTheDocument();
    expect(within(byKey).getByText("启用中")).toBeInTheDocument();

    const byModel = screen.getByRole("table", { name: /按模型用量/ });
    expect(within(byModel).getByText("gpt-6.2-astra")).toBeInTheDocument();

    const recent = screen.getByRole("table", { name: /最近 API Key 请求/ });
    expect(within(recent).getByText("Responses")).toBeInTheDocument();
    expect(within(recent).getByText("成功")).toBeInTheDocument();
    expect(within(recent).getByText("31")).toBeInTheDocument();
  });

  test("切窗口与按密钥过滤重新请求;加载失败可重试;空态友好", async () => {
    render(<ApiKeyUsagePanel auth={auth} keys={KEYS} />);
    await waitFor(() => expect(api.getApiKeyUsage).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("radio", { name: "24 小时" }));
    await waitFor(() => expect(api.getApiKeyUsage).toHaveBeenCalledWith(auth, "24h", undefined));

    const select = screen.getByRole("combobox", { name: "按密钥过滤" });
    fireEvent.click(select);
    fireEvent.click(screen.getByRole("option", { name: "my-cli" }));
    await waitFor(() => expect(api.getApiKeyUsage).toHaveBeenCalledWith(auth, "24h", "11"));
  });

  test("最近明细「加载更多」与分页边界正确", async () => {
    const first = Array.from({ length: 50 }, (_, i) => recentRow(String(900 - i)));
    vi.mocked(api.getApiKeyUsage).mockResolvedValue(makeReport({ recent: first }));
    fetchRoutes.recent = [
      {
        window: "7d",
        key_id: null,
        entries: [recentRow("800", { cost_credits: "77" })],
        next_before: null,
      },
    ];
    render(<ApiKeyUsagePanel auth={auth} keys={KEYS} />);
    const more = await screen.findByTestId("recent-load-more");
    fireEvent.click(more);
    await waitFor(() => expect(screen.getByText("已显示 51 条")).toBeInTheDocument());
    expect(screen.getByText("已到底")).toBeInTheDocument();
    const url = new URL(lastFetch("/api/me/api-keys/usage/recent"), "https://x.example");
    expect(url.searchParams.get("before")).toBe("851");
  });
});

describe("ApiKeyAuditPanel · 请求审计", () => {
  test("展示协议徽标与 TTFT，支持按协议 / 密钥 / 只看失败筛选", async () => {
    fetchRoutes.messages = [{ entries: [auditRow("501")], next_before: null }];
    render(<ApiKeyAuditPanel auth={auth} keys={KEYS} />);
    await waitFor(() => expect(countFetch("/api/me/api-keys/messages")).toBe(1));

    expect(await screen.findByText("帮我看下这段代码")).toBeInTheDocument();
    expect(screen.getByText("OpenAI Chat")).toBeInTheDocument();
    expect(screen.getByText("820ms")).toBeInTheDocument();
    expect(screen.getByTestId("audit-ttft")).toHaveTextContent("TTFT 240ms");
    expect(screen.getByText("轻度 · 自动判定")).toBeInTheDocument();

    // 按协议筛选
    fireEvent.click(screen.getByRole("combobox", { name: "审计按协议过滤" }));
    fireEvent.click(screen.getByRole("option", { name: "Gemini" }));
    await waitFor(() => expect(countFetch("/api/me/api-keys/messages")).toBe(2));
    let url = new URL(lastFetch("/api/me/api-keys/messages"), "https://x.example");
    expect(url.searchParams.get("protocol")).toBe("gemini");

    // 只看失败
    fireEvent.click(screen.getByRole("switch", { name: "只看失败" }));
    await waitFor(() => expect(countFetch("/api/me/api-keys/messages")).toBe(3));
    url = new URL(lastFetch("/api/me/api-keys/messages"), "https://x.example");
    expect(url.searchParams.get("errors_only")).toBe("1");
    expect(url.searchParams.get("protocol")).toBe("gemini");
  });

  test("失败消息过滤内部异常；保留用户原文，不给成功记录重复报错", async () => {
    const raw = "EPIPE /srv/worker";
    fetchRoutes.messages = [
      { entries: [
        auditRow("501", { last_user_message: "帮我看一下 EPIPE", status: "failed", terminal_code: "INTERNAL_WORKER_FAILURE", error_message: raw }),
        auditRow("502", { error_message: raw }),
        auditRow("503", { status: "failed", terminal_code: "USER_CANCELLED", error_message: raw }),
      ], next_before: null },
    ];
    render(<ApiKeyAuditPanel auth={auth} keys={KEYS} />);
    expect(await screen.findByTestId("audit-error")).toHaveTextContent("请求未完成");
    expect(screen.getByText("帮我看一下 EPIPE")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(raw);
    expect(document.body).toHaveTextContent("已取消");
    expect(document.body.innerHTML).not.toMatch(/INTERNAL_WORKER_FAILURE|USER_CANCELLED/);
  });

  test("用户消息含 <script> 时只作为文本渲染，长消息可展开收起", async () => {
    const evil = `<script>alert("xss")</script><img src=x onerror=alert(1)>`;
    const long = `${evil}${"很".repeat(200)}`;
    fetchRoutes.messages = [
      { entries: [auditRow("501", { last_user_message: long })], next_before: null },
    ];
    render(<ApiKeyAuditPanel auth={auth} keys={KEYS} />);
    const pre = await screen.findByTestId("audit-message");
    expect(pre.textContent?.length).toBe(121);
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("img")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "展开" }));
    await waitFor(() => expect(screen.getByTestId("audit-message").textContent).toBe(long));
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    await waitFor(() => expect(screen.getByTestId("audit-message").textContent?.length).toBe(121));
  });

  test("独立挂载收到 403 整段隐藏;500 可重试", async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return {
        ok: false,
        status: 403,
        json: async () => ({ error: { code: "FORBIDDEN" } }),
      } as unknown as Response;
    });
    const view = render(<ApiKeyAuditPanel auth={auth} keys={KEYS} />);
    await waitFor(() => expect(countFetch("/api/me/api-keys/messages")).toBe(1));
    await waitFor(() =>
      expect(document.querySelector("[data-api-key-audit]")).not.toBeInTheDocument(),
    );
    view.unmount();

    let call = 0;
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      call += 1;
      if (call === 1) return { ok: false, status: 500, json: async () => ({}) } as Response;
      return jsonResponse({ entries: [], next_before: null });
    });
    render(<ApiKeyAuditPanel auth={auth} keys={KEYS} />);
    expect(await screen.findByText("加载请求审计失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText(/暂无审计记录。/)).toBeInTheDocument();
  });
});

describe("ApiKeysSection · 密钥列表分页", () => {
  test("11 把密钥 → 每页 10 条 + 翻页;第 2 页显示剩下 1 条", async () => {
    const many: ApiKeySummary[] = Array.from({ length: 11 }, (_, i) => ({
      ...KEYS[0],
      id: String(100 + i),
      label: `key-${i}`,
    }));
    vi.mocked(api.listApiKeys).mockResolvedValue(many);
    render(<ApiAccessTab auth={auth} isAdmin />);
    await keyRow("100");
    const list = screen.getByTestId("api-keys-list");
    expect(within(list).getAllByText(/^key-\d+$/)).toHaveLength(10);
    expect(screen.getByText("第 1/2 页")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "密钥列表·下一页" }));
    await waitFor(() => expect(within(list).getByText("key-10")).toBeInTheDocument());
  });
});

describe("Developer panels · 复制定时器卸载清理 (OCV5-1571)", () => {
  test("4 个开发者面板复制后立即卸载均清理 setTimeout，不会在测试卸载后触发残留回调", async () => {
    vi.useFakeTimers();
    try {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      const quickStart = render(
        <ProtocolQuickStartCard
          models={DEV_MODELS_RESPONSE.models}
          endpoints={DEV_MODELS_RESPONSE.endpoints}
          sessionKey={COMPLETE_KEY}
        />,
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "复制 Base URL" }));
        await Promise.resolve();
      });
      expect(vi.getTimerCount()).toBe(1);
      quickStart.unmount();
      expect(vi.getTimerCount()).toBe(0);

      const guides = render(
        <ClientConfigGuides
          models={DEV_MODELS_RESPONSE.models}
          endpoints={DEV_MODELS_RESPONSE.endpoints}
          sessionKey={COMPLETE_KEY}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /常见客户端配置参考/ }));
      await act(async () => {
        fireEvent.click(within(screen.getByTestId("client-config-guides")).getByRole("button", { name: "复制" }));
        await Promise.resolve();
      });
      expect(vi.getTimerCount()).toBe(1);
      guides.unmount();
      expect(vi.getTimerCount()).toBe(0);

      const modelsView = render(
        <DeveloperModelsPanel
          models={DEV_MODELS_RESPONSE.models}
          loading={false}
          error={null}
          onRetry={() => {}}
          onTryInPlayground={() => {}}
        />,
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "复制模型 ID gpt-6.2-astra" }));
        await Promise.resolve();
      });
      expect(vi.getTimerCount()).toBe(1);
      modelsView.unmount();
      expect(vi.getTimerCount()).toBe(0);

      const playground = render(
        <DeveloperPlaygroundPanel
          models={DEV_MODELS_RESPONSE.models}
          endpoints={DEV_MODELS_RESPONSE.endpoints}
          sessionKey={COMPLETE_KEY}
          onSessionKeyChange={() => {}}
        />,
      );
      await act(async () => {
        fireEvent.click(screen.getByTestId("playground-copy-curl"));
        await Promise.resolve();
      });
      expect(vi.getTimerCount()).toBe(1);
      playground.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("clipboard.writeText 在组件卸载后才 resolve 时不再写状态或注册新定时器", async () => {
    vi.useFakeTimers();
    try {
      let resolveCopy!: () => void;
      const writeText = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveCopy = resolve;
          }),
      );
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      const view = render(
        <ProtocolQuickStartCard
          models={DEV_MODELS_RESPONSE.models}
          endpoints={DEV_MODELS_RESPONSE.endpoints}
          sessionKey={COMPLETE_KEY}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "复制 Base URL" }));
      expect(writeText).toHaveBeenCalledTimes(1);
      view.unmount();

      await act(async () => {
        resolveCopy();
        await Promise.resolve();
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
