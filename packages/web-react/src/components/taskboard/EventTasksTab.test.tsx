import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import type { Ticket } from "../../lib/taskboard";
import type { AuthSession, WebhookItem } from "../../lib/types";
import { webhooksLogsApi } from "../../lib/webhooksLogsApi";
import { ToastProvider, TooltipProvider } from "../ui";
import { EventTasksTab, type EventTasksTabProps, fullWebhookUrl } from "./EventTasksTab";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok-events");

const ACTIVE_WEBHOOK: WebhookItem = {
  id: "github-push",
  label: "GitHub 推送总结",
  agent: "main",
  prompt: "收到仓库 {{repository.full_name}} 的 {{ref}} 分支推送，请汇总改动。",
  deliver: "webchat",
  enabled: true,
  requireSignature: true,
  secret: "whsec_secret_1234567890",
  endpoint: "/api/webhooks/github-push",
  ingressPath: "/api/wh/tok_abc123/github-push",
  fireCount: 7,
  lastFiredAt: Date.now() - 120_000,
  lastStatus: "ok",
};

const PAUSED_ERROR_WEBHOOK: WebhookItem = {
  id: "ops-alert",
  label: "监控告警响应",
  agent: "ops-bot",
  prompt: "处理来自 {{service}} 的告警：{{message}}",
  deliver: "local",
  enabled: false,
  requireSignature: false,
  endpoint: "/api/webhooks/ops-alert",
  fireCount: 2,
  lastFiredAt: Date.now() - 300_000,
  lastStatus: "error",
  lastError: "目标专家执行超时",
};

const WEBHOOK_TICKET: Ticket = {
  id: "wh1",
  identifier: "EVT-1",
  projectId: "p1",
  type: "chore",
  title: "GitHub Release 新版本发布事件",
  body: "收到外部 webhook 触发",
  status: "running",
  stageId: "s1",
  pipelineId: "pipe1",
  priority: "P2",
  severity: null,
  labels: [],
  assignee: null,
  reporter: "system",
  source: "webhook",
  originSessionKey: null,
  dueDate: null,
  startDate: null,
  version: 1,
  blockedReason: null,
  stageLoopCount: 0,
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now() - 30_000,
  closedAt: null,
};

function renderTab(props: Partial<EventTasksTabProps> = {}) {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <EventTasksTab auth={auth} {...props} />
      </TooltipProvider>
    </ToastProvider>,
  );
}

function openWebhookMoreMenu(id: string) {
  const trigger = screen.getByTestId(`webhook-more-${id}`);
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
}

let writeTextMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  writeTextMock = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: writeTextMock },
  });
  vi.spyOn(api, "listMyAgents").mockResolvedValue([
    {
      id: "main",
      slug: "main",
      name: "全能助手",
      description: "默认助手",
      installed: true,
      isDefault: true,
    },
    {
      id: "ops-bot",
      slug: "ops-bot",
      name: "运维助手",
      description: "监控与排查",
      installed: true,
    },
  ]);
});

afterEach(() => {
  cleanup();
  setDeveloperModeEnabled(false);
  vi.restoreAllMocks();
});

describe("EventTasksTab", () => {
  test("空态展示引导与 3 个 Webhook 模板 + 对话编排入口，绝不拉取 Cron 定时任务", async () => {
    const listCronSpy = vi.spyOn(api, "listCron").mockResolvedValue([]);
    vi.spyOn(api, "listWebhooks").mockResolvedValue([]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    const onOpenPlugins = vi.fn();
    const onOpenTicket = vi.fn();
    const onAskInChat = vi.fn();
    const onActiveCountChange = vi.fn();

    renderTab({
      webhookTickets: [WEBHOOK_TICKET],
      onOpenPlugins,
      onOpenTicket,
      onAskInChat,
      onActiveCountChange,
    });

    expect(await screen.findByTestId("webhook-empty")).toBeInTheDocument();
    expect(screen.getByTestId("event-template-github-push")).toBeInTheDocument();
    expect(screen.getByTestId("event-template-monitor-alert")).toBeInTheDocument();
    expect(screen.getByTestId("event-template-generic-json")).toBeInTheDocument();
    expect(screen.getByTestId("event-template-natural-event")).toBeInTheDocument();

    // 不再调用 listCron
    expect(listCronSpy).not.toHaveBeenCalled();

    // 未连接外部事件源引导跳转插件页
    expect(screen.getByTestId("event-plugin-empty")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("event-connect-plugin-btn"));
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);

    // 真实 webhook 触发记录可直达任务详情
    const webhookSection = screen.getByTestId("event-webhook-records");
    fireEvent.click(within(webhookSection).getByRole("button", { name: /GitHub Release/ }));
    expect(onOpenTicket).toHaveBeenCalledWith(WEBHOOK_TICKET);

    // 对话编排触发器
    fireEvent.click(screen.getByTestId("event-template-natural-event"));
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("Webhook"));

    await waitFor(() => expect(onActiveCountChange).toHaveBeenCalledWith(0));
  });

  test("展示 Webhook 卡片、完整回调 URL 复制、启停开关、测试触发、接入示例与自定义 JSON 测试", async () => {
    vi.spyOn(api, "listWebhooks").mockResolvedValue([ACTIVE_WEBHOOK, PAUSED_ERROR_WEBHOOK]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    const updateSpy = vi.spyOn(api, "updateWebhook").mockResolvedValue({
      ...ACTIVE_WEBHOOK,
      enabled: false,
    });
    const testSpy = vi.spyOn(api, "testWebhook").mockResolvedValue({
      ok: true,
      webhook: {
        ...ACTIVE_WEBHOOK,
        fireCount: 8,
        lastFiredAt: Date.now(),
        lastStatus: "ok",
      },
    });
    const onActiveCountChange = vi.fn();

    renderTab({ onActiveCountChange });

    const grid = await screen.findByTestId("webhook-list-grid");
    const cards = grid.querySelectorAll("[data-webhook-card]");
    expect(cards).toHaveLength(2);
    // 只有 1 个启用中的 Webhook
    await waitFor(() => expect(onActiveCountChange).toHaveBeenCalledWith(1));

    const firstCard = grid.querySelector('[data-webhook-card="github-push"]') as HTMLElement;
    expect(within(firstCard).getByText("GitHub 推送总结")).toBeInTheDocument();
    expect(within(firstCard).getByText("监听中")).toBeInTheDocument();
    expect(within(firstCard).getByText("签名校验")).toBeInTheDocument();
    expect(within(firstCard).getByText("全能助手")).toBeInTheDocument();
    expect(within(firstCard).getByText("网页对话通知")).toBeInTheDocument();
    expect(within(firstCard).getByText("触发 7 次")).toBeInTheDocument();

    const expectedUrl = fullWebhookUrl(ACTIVE_WEBHOOK);
    expect(screen.getByTestId("webhook-url-github-push")).toHaveTextContent(expectedUrl);

    // 第二张卡片展示暂停态、专属链接、仅后台记录、失败错误态
    const secondCard = grid.querySelector('[data-webhook-card="ops-alert"]') as HTMLElement;
    expect(within(secondCard).getByText("已暂停")).toBeInTheDocument();
    expect(within(secondCard).getByText("专属链接")).toBeInTheDocument();
    expect(within(secondCard).getByText("运维助手")).toBeInTheDocument();
    expect(within(secondCard).getByText("仅后台记录")).toBeInTheDocument();
    expect(within(secondCard).getByText(/目标专家执行超时/)).toBeInTheDocument();

    // 一键复制回调 URL
    fireEvent.click(screen.getByTestId("webhook-copy-url-github-push"));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(expectedUrl));

    // 一键测试触发
    fireEvent.click(screen.getByTestId("webhook-test-github-push"));
    await waitFor(() => expect(testSpy).toHaveBeenCalledWith(auth, "github-push", undefined));
    expect(await within(firstCard).findByText("触发 8 次")).toBeInTheDocument();

    // 展开接入示例并复制 curl、测试自定义 JSON（P0-6：绝不在页面裸露明文密钥；P2-4：收进 ··· 菜单）
    openWebhookMoreMenu("github-push");
    fireEvent.click(await screen.findByTestId("webhook-example-github-push"));
    const examplePanel = await screen.findByTestId("webhook-example-panel-github-push");
    expect(examplePanel).toHaveTextContent("X-Webhook-Secret: <your-webhook-secret>");
    expect(examplePanel).not.toHaveTextContent("whsec_secret_1234567890");
    expect(examplePanel).toHaveTextContent(expectedUrl);

    fireEvent.click(screen.getByTestId("webhook-copy-curl-github-push"));
    await waitFor(() =>
      expect(writeTextMock).toHaveBeenCalledWith(
        expect.stringContaining("X-Webhook-Secret: <your-webhook-secret>"),
      ),
    );
    expect(writeTextMock).not.toHaveBeenCalledWith(
      expect.stringContaining("whsec_secret_1234567890"),
    );

    const jsonInput = screen.getByTestId("webhook-custom-json-github-push");
    fireEvent.change(jsonInput, { target: { value: "{ invalid json" } });
    fireEvent.click(screen.getByTestId("webhook-custom-test-send-github-push"));
    expect(await within(examplePanel).findByText(/JSON 格式有误/)).toBeInTheDocument();

    fireEvent.change(jsonInput, { target: { value: '{"ref":"refs/heads/release"}' } });
    fireEvent.click(screen.getByTestId("webhook-custom-test-send-github-push"));
    await waitFor(() =>
      expect(testSpy).toHaveBeenCalledWith(auth, "github-push", { ref: "refs/heads/release" }),
    );

    // 启停开关切换
    fireEvent.click(within(firstCard).getByRole("switch", { name: /启用「GitHub 推送总结」/ }));
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(auth, "github-push", { enabled: false }),
    );
  });

  test("通过模板新建 Webhook 后高亮卡片并展示复制回调链接提示条", async () => {
    const created: WebhookItem = {
      id: "alert-hook",
      label: "监控告警自动响应",
      agent: "main",
      prompt: "收到服务监控告警：{{service}} {{level}} {{message}}",
      deliver: "webchat",
      enabled: true,
      requireSignature: false,
      endpoint: "/api/webhooks/alert-hook",
      ingressPath: "/api/wh/tok_new/alert-hook",
      fireCount: 0,
    };
    vi.spyOn(api, "listWebhooks").mockResolvedValueOnce([]).mockResolvedValueOnce([created]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    const createSpy = vi.spyOn(api, "createWebhook").mockResolvedValue(created);

    renderTab();

    // 点击告警模板，弹窗预填内容
    fireEvent.click(await screen.findByTestId("event-template-monitor-alert"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("新建 Webhook 触发器")).toBeInTheDocument();
    expect(screen.getByTestId("webhook-form-label")).toHaveValue("监控告警自动响应");
    expect((screen.getByTestId("webhook-form-prompt") as HTMLTextAreaElement).value).toContain(
      "{{service}}",
    );

    fireEvent.change(screen.getByTestId("webhook-form-id"), { target: { value: "alert-hook" } });
    fireEvent.click(screen.getByTestId("webhook-form-submit"));

    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          id: "alert-hook",
          label: "监控告警自动响应",
          agent: "main",
          deliver: "webchat",
          enabled: true,
          requireSignature: false,
        }),
      ),
    );

    // 展示新建成功引导条并可一键复制链接
    const banner = await screen.findByTestId("webhook-created-banner");
    expect(banner).toHaveTextContent("/api/wh/tok_new/alert-hook");
    fireEvent.click(screen.getByTestId("webhook-created-copy-url"));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(fullWebhookUrl(created)));
  });

  test("编辑 Webhook（查看/重置密钥、保存修改）与确认删除全流程正常", async () => {
    const rotated: WebhookItem = {
      ...ACTIVE_WEBHOOK,
      secret: "whsec_rotated_999999",
    };
    const updated: WebhookItem = {
      ...rotated,
      label: "GitHub PR 与推送总览",
    };
    vi.spyOn(api, "listWebhooks")
      .mockResolvedValueOnce([ACTIVE_WEBHOOK])
      .mockResolvedValueOnce([updated]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    const updateSpy = vi
      .spyOn(api, "updateWebhook")
      .mockResolvedValueOnce(rotated)
      .mockResolvedValueOnce(updated);
    const deleteSpy = vi.spyOn(api, "deleteWebhook").mockResolvedValue(undefined);

    renderTab();

    await screen.findByTestId("webhook-more-github-push");
    openWebhookMoreMenu("github-push");
    fireEvent.click(await screen.findByTestId("webhook-edit-github-push"));
    expect(await screen.findByText("编辑 Webhook 触发器")).toBeInTheDocument();
    expect(screen.getByTestId("webhook-form-readonly-id")).toHaveTextContent("github-push");

    // 显示/复制/重置密钥
    expect(screen.getByTestId("webhook-secret-value")).not.toHaveTextContent(
      "whsec_secret_1234567890",
    );
    fireEvent.click(screen.getByTestId("webhook-secret-toggle"));
    expect(screen.getByTestId("webhook-secret-value")).toHaveTextContent("whsec_secret_1234567890");

    fireEvent.click(screen.getByTestId("webhook-secret-copy"));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("whsec_secret_1234567890"));

    fireEvent.click(screen.getByTestId("webhook-secret-rotate"));
    const confirmRotate = await screen.findByRole("button", { name: "确认重置" });
    fireEvent.click(confirmRotate);
    await waitFor(() =>
      expect(updateSpy).toHaveBeenNthCalledWith(1, auth, "github-push", { rotateSecret: true }),
    );
    expect(await screen.findByTestId("webhook-secret-value")).toHaveTextContent(
      "whsec_rotated_999999",
    );

    // 保存编辑
    fireEvent.change(screen.getByTestId("webhook-form-label"), {
      target: { value: "GitHub PR 与推送总览" },
    });
    fireEvent.click(screen.getByTestId("webhook-form-submit"));
    await waitFor(() =>
      expect(updateSpy).toHaveBeenNthCalledWith(
        2,
        auth,
        "github-push",
        expect.objectContaining({
          label: "GitHub PR 与推送总览",
        }),
      ),
    );
    expect(await screen.findByText("GitHub PR 与推送总览")).toBeInTheDocument();

    // 确认删除（从 ··· 菜单进入）
    openWebhookMoreMenu("github-push");
    fireEvent.click(await screen.findByTestId("webhook-delete-github-push"));
    const confirmDelete = await screen.findByRole("button", { name: "删除" });
    fireEvent.click(confirmDelete);
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith(auth, "github-push"));
    expect(await screen.findByTestId("webhook-empty")).toBeInTheDocument();
  });

  test("保留已连接知识星球外部事件源卡片与准确计数（启用 Webhook + 活跃插件账号），无记录不渲染假占位", async () => {
    vi.spyOn(api, "listWebhooks").mockResolvedValue([ACTIVE_WEBHOOK, PAUSED_ERROR_WEBHOOK]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({
      catalog: [],
      accounts: [
        {
          id: "kp-acc-1",
          provider: "knowledge_planet",
          pluginType: "managed-browser",
          displayName: "AI 研究星球",
          accountHint: "138****0000",
          status: "active",
          actions: [],
          versionId: "v1",
          executable: true,
          writeControl: {
            available: true,
            enabled: true,
            disclaimerVersion: 1,
            acceptedVersion: 1,
            acceptedAt: new Date().toISOString(),
            disclaimerText: "ok",
          },
        },
      ],
    });
    const onActiveCountChange = vi.fn();

    renderTab({ webhookTickets: [], onActiveCountChange });

    expect(await screen.findByTestId("event-plugin-sources")).toBeInTheDocument();
    expect(screen.getByText(/知识星球 · AI 研究星球/)).toBeInTheDocument();
    expect(screen.queryByTestId("event-webhook-records")).not.toBeInTheDocument();
    // 1 enabled webhook + 1 active knowledge_planet plugin = 2
    await waitFor(() => expect(onActiveCountChange).toHaveBeenCalledWith(2));
  });

  test("P0-6: 列表接口仅返回 hasSecret + secretPreview 脱敏摘要时，编辑弹窗展示脱敏预览并支持重置后查看新密钥", async () => {
    const redactedHook: WebhookItem = {
      ...ACTIVE_WEBHOOK,
      secret: undefined,
      hasSecret: true,
      secretPreview: "whsec_a1b2••••",
    };
    const rotatedHook: WebhookItem = {
      ...redactedHook,
      secret: "whsec_new_secret_7777",
      secretPreview: "whsec_new_••••",
    };
    vi.spyOn(api, "listWebhooks").mockResolvedValue([redactedHook]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    const updateSpy = vi.spyOn(api, "updateWebhook").mockResolvedValueOnce(rotatedHook);

    renderTab();

    await screen.findByTestId("webhook-more-github-push");
    openWebhookMoreMenu("github-push");
    fireEvent.click(await screen.findByTestId("webhook-edit-github-push"));
    expect(await screen.findByTestId("webhook-secret-value")).toHaveTextContent("whsec_a1b2••••");
    expect(screen.queryByTestId("webhook-secret-toggle")).not.toBeInTheDocument();
    expect(screen.getByText(/仅在创建或重置后显示一次/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("webhook-secret-rotate"));
    fireEvent.click(await screen.findByRole("button", { name: "确认重置" }));
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(auth, "github-push", { rotateSecret: true }),
    );
    expect(await screen.findByTestId("webhook-secret-value")).toHaveTextContent(
      "whsec_new_secret_7777",
    );
  });

  test("执行异常的正文和悬浮提示都不显示后台原文", async () => {
    vi.spyOn(api, "listWebhooks").mockResolvedValue([{ ...PAUSED_ERROR_WEBHOOK, lastError: "EPIPE /srv/worker" }]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    renderTab();
    const grid = await screen.findByTestId("webhook-list-grid");
    expect(within(grid).getByTitle("上次执行失败")).toHaveTextContent("上次执行失败");
    expect(grid.innerHTML).not.toContain("EPIPE");
  });

  test("P1-5: 卡片内「触发日志」展示最近调用明细并支持跳转原会话，底部区域明确标注为外部事件生成的看板任务", async () => {
    vi.spyOn(api, "listWebhooks").mockResolvedValue([ACTIVE_WEBHOOK]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    const logsSpy = vi.spyOn(webhooksLogsApi, "listWebhookLogs").mockResolvedValue([
      {
        id: "whlog_1",
        timestamp: Date.now() - 15_000,
        status: "ok",
        durationMs: 320,
        payloadSummary: '{"ref":"refs/heads/main"}',
        sessionId: "web-sess-99",
        isTest: true,
      },
      {
        id: "whlog_2",
        timestamp: Date.now() - 60_000,
        status: "error",
        durationMs: 15,
        payloadSummary: '{"event":"bad"}',
        error: "invalid signature",
      },
    ]);
    const onOpenSession = vi.fn();

    renderTab({ webhookTickets: [WEBHOOK_TICKET], onOpenSession });

    // 底部区域标题明确区分：外部事件生成的看板任务
    const recordsSection = await screen.findByTestId("event-webhook-records");
    expect(within(recordsSection).getByText("外部事件生成的看板任务")).toBeInTheDocument();
    expect(within(recordsSection).getByText(/触发日志/)).toBeInTheDocument();

    // 展开触发日志：webhook 列表是异步加载的，必须等卡片渲染出来再点，避免与首屏记录区抢时序。
    fireEvent.click(await screen.findByTestId("webhook-logs-toggle-github-push"));
    await waitFor(() => expect(logsSpy).toHaveBeenCalledWith(auth, "github-push"));

    const logsPanel = await screen.findByTestId("webhook-logs-panel-github-push");
    expect(within(logsPanel).getByText('{"ref":"refs/heads/main"}')).toBeInTheDocument();
    expect(within(logsPanel).getByText(/320ms/)).toBeInTheDocument();
    expect(within(logsPanel).getByText(/签名验证失败/)).toBeInTheDocument();
    expect(logsPanel).not.toHaveTextContent(/invalid signature/);

    // 一键跳转关联会话
    fireEvent.click(within(logsPanel).getByTestId("webhook-log-session-whlog_1"));
    expect(onOpenSession).toHaveBeenCalledWith("web-sess-99");
  });

  test("P1-6: 编辑 Webhook 清空触发器名称时显式提交 label: '' 并立即回退显示标识 ID", async () => {
    const cleared: WebhookItem = {
      ...ACTIVE_WEBHOOK,
      label: undefined,
    };
    vi.spyOn(api, "listWebhooks")
      .mockResolvedValueOnce([ACTIVE_WEBHOOK])
      .mockResolvedValueOnce([cleared]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    const updateSpy = vi.spyOn(api, "updateWebhook").mockResolvedValueOnce(cleared);

    renderTab();

    await screen.findByTestId("webhook-more-github-push");
    openWebhookMoreMenu("github-push");
    fireEvent.click(await screen.findByTestId("webhook-edit-github-push"));
    fireEvent.change(screen.getByTestId("webhook-form-label"), { target: { value: "   " } });
    fireEvent.click(screen.getByTestId("webhook-form-submit"));

    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(
        auth,
        "github-push",
        expect.objectContaining({ label: "" }),
      ),
    );
    // 卡片标题不再残留旧名称，回退展示 webhook id
    const grid = await screen.findByTestId("webhook-list-grid");
    expect(within(grid).queryByText("GitHub 推送总结")).not.toBeInTheDocument();
    expect(within(grid).getByText("github-push")).toBeInTheDocument();
  });

  test("P0-5 & P2-4: 非开发者模式首屏优先展示外部事件源与对话编排、折叠空 Webhook 并精简单卡按钮密度；开发者模式直出 Webhook 与 HMAC 说明", async () => {
    vi.spyOn(api, "listWebhooks").mockResolvedValue([]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    const onAskInChat = vi.fn();

    renderTab({ onAskInChat });

    expect(await screen.findByTestId("event-plugin-empty")).toBeInTheDocument();
    expect(screen.getByTestId("event-chat-orchestrator-card")).toBeInTheDocument();
    const devDetails = screen.getByTestId("event-developer-webhooks") as HTMLDetailsElement;
    expect(devDetails.open).toBe(false);

    fireEvent.click(screen.getByTestId("event-chat-orchestrator-btn"));
    expect(onAskInChat).toHaveBeenCalledTimes(1);

    // 切换为开发者模式后直接展示 Webhook 板块且暴露 HMAC 签名说明
    cleanup();
    setDeveloperModeEnabled(true);
    vi.spyOn(api, "listWebhooks").mockResolvedValue([ACTIVE_WEBHOOK]);
    renderTab();
    expect(await screen.findByTestId("webhook-list-grid")).toBeInTheDocument();
    expect(screen.queryByTestId("event-developer-webhooks")).not.toBeInTheDocument();
    expect(screen.queryByTestId("event-chat-orchestrator-card")).not.toBeInTheDocument();

    openWebhookMoreMenu("github-push");
    fireEvent.click(await screen.findByTestId("webhook-example-github-push"));
    const panel = await screen.findByTestId("webhook-example-panel-github-push");
    expect(panel).toHaveTextContent("X-Hub-Signature-256");
  });
});
