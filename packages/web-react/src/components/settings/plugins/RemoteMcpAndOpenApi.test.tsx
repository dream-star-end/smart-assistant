import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../../lib/api";
import { createMemoryAuthSession } from "../../../lib/authSession";
import {
  type OpenApiPreviewResponse,
  type RemoteMcpServerView,
  remoteMcpApi,
} from "../../../lib/remoteMcpApi";
import {
  REMOTE_MCP_PRESETS,
  findMatchingServerForPreset,
  maskSensitiveRemoteMcpUrl,
} from "../../../lib/remoteMcpPresets";
import type { AuthSession } from "../../../lib/types";
import { ToastProvider, TooltipProvider } from "../../ui";
import { RemoteMcpSection, type RemoteMcpSectionProps } from "./RemoteMcpSection";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

const SAMPLE_SERVER: RemoteMcpServerView = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "GNSS-X 地学工具",
  slug: "gnss-x",
  url: "https://mcp.gnss-x.ac.cn/rpc",
  transport: "streamable-http",
  authType: "bearer",
  hasCredentials: true,
  headerKeys: ["Authorization"],
  enabled: true,
  tools: [
    { name: "time", description: "GNSS 时间系统换算" },
    { name: "orbit", description: "卫星轨道计算" },
  ],
  toolCount: 2,
  lastProbedAt: "2026-12-03T10:00:00.000Z",
  lastProbeError: null,
  createdAt: "2026-12-03T09:00:00.000Z",
  updatedAt: "2026-12-03T09:00:00.000Z",
};

const SAMPLE_OPENAPI_PREVIEW: OpenApiPreviewResponse = {
  blueprint: {
    format: "plugin-blueprint-v1",
    slug: "acme-api",
    name: "Acme API",
    apiOrigin: "https://api.acme.example.com",
    actions: [],
  },
  compiledPublishBody: {
    kind: "connector",
    version: "1.0.0",
    spec: { id: "acme-api" },
    securityDecision: {},
  },
  summary: {
    title: "Acme API",
    description: "Acme REST API",
    specVersion: "OpenAPI 3.0.3",
    apiOrigin: "https://api.acme.example.com",
    basePath: "/v1",
    detectedAuth: "bearer",
    blueprintAuthMode: "static-token",
    totalOperationsFound: 2,
    importedActions: 2,
    skippedOperations: 0,
    readActions: 1,
    writeActions: 1,
    highRiskActions: 0,
    validForPublish: true,
  },
  warnings: ["写操作 'create_task' 默认标记为 write（需用户确认门），请确认风险等级。"],
  validationErrors: [],
  actionsPreview: [
    {
      id: "get_me",
      method: "GET",
      path: "/v1/me",
      description: "获取当前用户",
      effect: "read",
      riskLevel: "low",
      paramCount: 0,
      hasBody: false,
    },
    {
      id: "create_task",
      method: "POST",
      path: "/v1/tasks",
      description: "创建任务",
      effect: "write",
      riskLevel: "medium",
      paramCount: 2,
      hasBody: true,
    },
  ],
};

function renderSection(props: Partial<RemoteMcpSectionProps> = {}) {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <RemoteMcpSection auth={auth} {...props} />
      </TooltipProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [SAMPLE_SERVER] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("RemoteMcpSection + RemoteMcpModal + OpenApiImportModal", () => {
  test("renders existing Remote MCP cards without duplicate preset grid, toggles switch, and re-probes", async () => {
    const updateSpy = vi.spyOn(remoteMcpApi, "updateServer").mockResolvedValue({
      server: { ...SAMPLE_SERVER, enabled: false },
    });
    const probeSpy = vi.spyOn(remoteMcpApi, "probeServer").mockResolvedValue({
      server: SAMPLE_SERVER,
      probe: {
        ok: true,
        protocolVersion: "2025-03-26",
        tools: SAMPLE_SERVER.tools,
        latencyMs: 88,
      },
    });

    renderSection();

    expect(await screen.findByText("GNSS-X 地学工具")).toBeInTheDocument();
    expect(screen.getByText("已发现 2 个工具")).toBeInTheDocument();
    // 彻底移除抽屉内重复的国内生态 MCP 快捷模板网格
    expect(screen.queryByTestId("remote-mcp-presets")).not.toBeInTheDocument();

    // Expand tool list
    fireEvent.click(screen.getByRole("button", { name: /已发现 2 个工具/ }));
    expect(screen.getByText("GNSS 时间系统换算")).toBeInTheDocument();

    // Toggle switch
    const toggle = screen.getByRole("switch", { name: /启用或停用「GNSS-X 地学工具」/ });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(auth, SAMPLE_SERVER.id, { enabled: false }),
    );

    // Re-probe
    fireEvent.click(screen.getByRole("button", { name: /重测/ }));
    await waitFor(() => expect(probeSpy).toHaveBeenCalledWith(auth, SAMPLE_SERVER.id));
  });

  test("adds a new Remote MCP server with live probe-preview and auto-detects SSE transport", async () => {
    const probePreviewSpy = vi.spyOn(remoteMcpApi, "probePreview").mockResolvedValue({
      ok: true,
      protocolVersion: "2025-03-26",
      serverInfo: { name: "Linear MCP" },
      tools: [{ name: "list_issues", description: "列出 Linear 工单" }],
      latencyMs: 65,
    });
    const createSpy = vi.spyOn(remoteMcpApi, "createServer").mockResolvedValue({
      server: {
        ...SAMPLE_SERVER,
        id: "22222222-2222-4222-8222-222222222222",
        name: "Linear MCP",
        slug: "linear-mcp",
        url: "https://mcp.linear.app/mcp",
        toolCount: 1,
        tools: [{ name: "list_issues", description: "列出 Linear 工单" }],
      },
    });

    renderSection();
    fireEvent.click(await screen.findByTestId("add-remote-mcp-btn"));

    // 精简弹窗不再重复堆叠快捷模板芯片栏
    expect(screen.queryByTestId("remote-mcp-modal-quick-presets")).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("例如：Linear MCP"), {
      target: { value: "Linear MCP" },
    });
    const urlInput = screen.getByPlaceholderText("https://mcp.example.com/mcp");
    fireEvent.change(urlInput, {
      target: { value: "https://mcp.linear.app/sse" },
    });
    const transportGroup = screen.getByRole("radiogroup", { name: "MCP 传输方式" });
    expect(within(transportGroup).getByRole("radio", { name: "SSE" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    fireEvent.change(urlInput, {
      target: { value: "https://mcp.linear.app/mcp" },
    });
    expect(within(transportGroup).getByRole("radio", { name: "Streamable HTTP" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: /测试连接并拉取工具/ }));
    await waitFor(() => expect(probePreviewSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("remote-mcp-probe-preview")).toBeInTheDocument();
    expect(screen.getByText("list_issues")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "保存服务" }));
    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          name: "Linear MCP",
          url: "https://mcp.linear.app/mcp",
          transport: "streamable-http",
          authType: "none",
          autoProbe: true,
        }),
      ),
    );
    expect(await screen.findByText("Linear MCP")).toBeInTheDocument();
  });

  test("imports OpenAPI YAML/JSON and previews detected domain, auth, actions, and warnings", async () => {
    const previewSpy = vi
      .spyOn(remoteMcpApi, "previewOpenApi")
      .mockResolvedValue(SAMPLE_OPENAPI_PREVIEW);

    renderSection();
    fireEvent.click(await screen.findByTestId("open-openapi-import-btn"));

    const textarea = await screen.findByPlaceholderText(/openapi: "3.0.3"/);
    fireEvent.change(textarea, {
      target: { value: 'openapi: "3.0.3"\ninfo:\n  title: Acme API\npaths: {}' },
    });

    fireEvent.click(screen.getByRole("button", { name: /解析并预览/ }));

    await waitFor(() => expect(previewSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("openapi-preview-result")).toBeInTheDocument();
    expect(screen.getByText("https://api.acme.example.com")).toBeInTheDocument();
    expect(screen.getByText("插件配置校验通过")).toBeInTheDocument();
    expect(screen.getByText("get_me")).toBeInTheDocument();
    expect(screen.getByText("create_task")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /复制配置 JSON/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /发布插件草稿/ })).toBeInTheDocument();
  });

  test("masks sensitive URL query keys and preserves existing queryParamKeys on edit", async () => {
    const queryServer: RemoteMcpServerView = {
      ...SAMPLE_SERVER,
      id: "66666666-6666-4666-8666-666666666666",
      name: "高德地图",
      slug: "amap-maps",
      url: "https://mcp.amap.com/mcp?format=0&key=super-secret-value",
      transport: "streamable-http",
      authType: "none",
      hasCredentials: true,
      headerKeys: [],
      queryParamKeys: ["key"],
    };
    vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({ servers: [queryServer] });
    const updateSpy = vi.spyOn(remoteMcpApi, "updateServer").mockResolvedValue({
      server: { ...queryServer, name: "高德地图（主力）" },
    });

    renderSection({ connectedOnly: true });

    expect(await screen.findByText("高德地图")).toBeInTheDocument();
    expect(screen.queryByTestId("remote-mcp-presets")).not.toBeInTheDocument();

    // Masked URL + Query Key badge on card
    expect(
      screen.getByText("https://mcp.amap.com/mcp?format=0&key=••••"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/super-secret-value/)).not.toBeInTheDocument();
    expect(screen.getByText("Query Key")).toBeInTheDocument();

    // Edit existing server: auto-selects query-param, prefills param name, keeps creds when value left blank
    fireEvent.click(screen.getByRole("button", { name: "编辑「高德地图」" }));
    const authGroup = screen.getByRole("radiogroup", { name: "MCP 鉴权方式" });
    expect(within(authGroup).getByRole("radio", { name: "Query 密钥" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByLabelText("Query 参数名")).toHaveValue("key");

    fireEvent.change(screen.getByDisplayValue("高德地图"), {
      target: { value: "高德地图（主力）" },
    });
    const saveBtn = screen.getByRole("button", { name: "保存修改" });
    expect(saveBtn).toBeEnabled();
    fireEvent.click(saveBtn);

    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(auth, queryServer.id, {
        name: "高德地图（主力）",
        url: queryServer.url,
        transport: "streamable-http",
        authType: "none",
      }),
    );
  });

  test("maskSensitiveRemoteMcpUrl and findMatchingServerForPreset pure helpers", () => {
    expect(maskSensitiveRemoteMcpUrl("https://mcp.amap.com/mcp?key=abc123")).toBe(
      "https://mcp.amap.com/mcp?key=••••",
    );
    expect(maskSensitiveRemoteMcpUrl("https://mcp.example.com/mcp?AK=xyz&foo=bar")).toBe(
      "https://mcp.example.com/mcp?AK=••••&foo=bar",
    );
    expect(maskSensitiveRemoteMcpUrl("not-a-valid-url")).toBe("not-a-valid-url");

    const amapPreset = REMOTE_MCP_PRESETS.find((p) => p.slug === "amap-maps")!;
    const context7Preset = REMOTE_MCP_PRESETS.find((p) => p.slug === "context7")!;
    const byUrlServer: RemoteMcpServerView = {
      ...SAMPLE_SERVER,
      slug: "custom-amap",
      url: "https://mcp.amap.com/mcp?key=xxx",
    };
    expect(findMatchingServerForPreset(amapPreset, [byUrlServer])?.id).toBe(byUrlServer.id);
    expect(
      findMatchingServerForPreset(context7Preset, [
        { ...SAMPLE_SERVER, slug: "context7", url: "https://mcp.context7.com/mcp" },
      ])?.slug,
    ).toBe("context7");
  });

  test("P1-3: 粘贴 MCP JSON 自动识别远程服务与 stdio 本地配置友好提示", async () => {
    renderSection();
    fireEvent.click(await screen.findByTestId("add-remote-mcp-btn"));

    fireEvent.click(screen.getByTestId("remote-mcp-json-paste-toggle"));
    const jsonTextarea = screen.getByLabelText("MCP JSON 配置");

    // 1. 本地 stdio 配置提示清晰说明
    fireEvent.change(jsonTextarea, {
      target: {
        value: JSON.stringify({
          mcpServers: {
            filesystem: {
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            },
          },
        }),
      },
    });
    fireEvent.click(screen.getByTestId("remote-mcp-json-paste-apply"));
    expect(screen.getByTestId("remote-mcp-json-paste-feedback")).toHaveTextContent(
      /云端工作区仅支持远程 Streamable HTTP \/ SSE/,
    );

    // 2. 常见 mcpServers + Bearer header JSON 自动填入名称、URL 与鉴权
    fireEvent.change(jsonTextarea, {
      target: {
        value: JSON.stringify({
          mcpServers: {
            "linear-remote": {
              url: "https://mcp.linear.app/sse",
              headers: { Authorization: "Bearer lin_tok_999" },
            },
          },
        }),
      },
    });
    fireEvent.click(screen.getByTestId("remote-mcp-json-paste-apply"));
    expect(screen.getByDisplayValue("linear-remote")).toBeInTheDocument();
    expect(screen.getByDisplayValue("https://mcp.linear.app/sse")).toBeInTheDocument();
    expect(screen.getByDisplayValue("lin_tok_999")).toBeInTheDocument();
    const transportGroup = screen.getByRole("radiogroup", { name: "MCP 传输方式" });
    expect(within(transportGroup).getByRole("radio", { name: "SSE" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  test("P1-3: 编辑已有带凭据服务留空密钥时解除「测试连接并拉取工具」灰锁并携带 serverId", async () => {
    const probePreviewSpy = vi.spyOn(remoteMcpApi, "probePreview").mockResolvedValue({
      ok: true,
      protocolVersion: "2025-03-26",
      tools: [{ name: "orbit_v2", description: "新版轨道工具" }],
      latencyMs: 42,
    });

    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: "编辑「GNSS-X 地学工具」" }));

    const probeBtn = screen.getByRole("button", { name: /测试连接并拉取工具/ });
    expect(probeBtn).toBeEnabled();

    fireEvent.change(screen.getByDisplayValue(SAMPLE_SERVER.url), {
      target: { value: "https://mcp.gnss-x.ac.cn/v2/rpc" },
    });
    fireEvent.click(probeBtn);

    await waitFor(() =>
      expect(probePreviewSpy).toHaveBeenCalledWith(auth, {
        serverId: SAMPLE_SERVER.id,
        url: "https://mcp.gnss-x.ac.cn/v2/rpc",
        transport: "streamable-http",
        authType: "bearer",
      }),
    );
    expect(await screen.findByText("orbit_v2")).toBeInTheDocument();
  });

  test("P1-5: RemoteMcpSection 拉取失败时保留已有服务列表并展示重试条，不回传空数组", async () => {
    const listSpy = vi
      .spyOn(remoteMcpApi, "listServers")
      .mockRejectedValueOnce(new Error("network jitter"))
      .mockResolvedValueOnce({ servers: [SAMPLE_SERVER] });
    const onServersChange = vi.fn();

    renderSection({ servers: [SAMPLE_SERVER], onServersChange });

    const loadErr = await screen.findByTestId("remote-mcp-load-error");
    expect(loadErr).toHaveTextContent("加载失败");
    // 原有已连接服务依然保留展示，且绝未触发 onServersChange([])
    expect(screen.getByText("GNSS-X 地学工具")).toBeInTheDocument();
    expect(onServersChange).not.toHaveBeenCalledWith([]);

    fireEvent.click(within(loadErr).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onServersChange).toHaveBeenCalledWith([SAMPLE_SERVER]));
    expect(screen.queryByTestId("remote-mcp-load-error")).not.toBeInTheDocument();
  });

  test("OpenAPI 导入发布草稿自动补齐缺失的 category/useCases/tags 并触发 onConnectorPublished 刷新", async () => {
    vi.spyOn(remoteMcpApi, "previewOpenApi").mockResolvedValue(SAMPLE_OPENAPI_PREVIEW);
    const publishSpy = vi.spyOn(api, "publishMarketplaceConnector").mockResolvedValue({
      ok: true,
      versionId: "v-openapi-1",
      status: "pending",
      riskFlags: [],
      note: "submitted",
    });
    const onConnectorPublished = vi.fn();

    renderSection({ onConnectorPublished });
    fireEvent.click(await screen.findByTestId("open-openapi-import-btn"));

    const textarea = await screen.findByPlaceholderText(/openapi: "3.0.3"/);
    fireEvent.change(textarea, {
      target: { value: 'openapi: "3.0.3"\ninfo:\n  title: Acme API\npaths: {}' },
    });
    fireEvent.click(screen.getByRole("button", { name: /解析并预览/ }));

    const publishBtn = await screen.findByRole("button", { name: /发布插件草稿/ });
    fireEvent.click(publishBtn);

    await waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1));
    expect(publishSpy).toHaveBeenCalledWith(
      auth,
      expect.objectContaining({
        version: "1.0.0",
        spec: { id: "acme-api" },
        category: "coding-dev",
        useCases: [expect.stringContaining("Acme API")],
        tags: ["API插件", "OpenAPI"],
      }),
    );
    await waitFor(() => expect(onConnectorPublished).toHaveBeenCalledTimes(1));
  });
});
