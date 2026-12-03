import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../../lib/authSession";
import {
  type OpenApiPreviewResponse,
  type RemoteMcpServerView,
  remoteMcpApi,
} from "../../../lib/remoteMcpApi";
import type { AuthSession } from "../../../lib/types";
import { ToastProvider, TooltipProvider } from "../../ui";
import { RemoteMcpSection } from "./RemoteMcpSection";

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
  updatedAt: "2026-12-03T10:00:00.000Z",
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

function renderSection() {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <RemoteMcpSection auth={auth} />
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
  test("renders existing Remote MCP cards, toggles enabled switch, and re-probes server", async () => {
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

  test("adds a new Remote MCP server with live probe-preview before saving", async () => {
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

    fireEvent.change(screen.getByPlaceholderText("例如：GNSS-X 地学工具"), {
      target: { value: "Linear MCP" },
    });
    fireEvent.change(screen.getByPlaceholderText("https://mcp.gnss-x.ac.cn/rpc"), {
      target: { value: "https://mcp.linear.app/mcp" },
    });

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
    expect(screen.getByText("Blueprint 校验通过")).toBeInTheDocument();
    expect(screen.getByText("get_me")).toBeInTheDocument();
    expect(screen.getByText("create_task")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /复制 Blueprint JSON/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /发布连接器草稿/ })).toBeInTheDocument();
  });
});
