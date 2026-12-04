import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { Ticket } from "../../lib/taskboard";
import type { AuthSession, CronJob } from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import {
  EventTasksTab,
  type EventTasksTabProps,
  isEventMonitorCronJob,
} from "./EventTasksTab";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok-events");

const MONITOR_JOB: CronJob = {
  id: "m1",
  label: "竞品动态变更监测",
  prompt: "监测竞品发布动态，有实质变化时整理差异并通知我",
  schedule: "*/30 * * * *",
  deliver: "webchat",
  enabled: true,
  nextRunAt: new Date(Date.now() + 1_800_000).toISOString(),
};

const REGULAR_JOB: CronJob = {
  id: "r1",
  label: "每日早报",
  prompt: "汇总昨日待办",
  schedule: "0 9 * * *",
  deliver: "webchat",
  enabled: true,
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

beforeEach(() => {
  vi.spyOn(api, "listCronChannels").mockResolvedValue([
    { value: "webchat", available: true },
    { value: "local", available: true },
  ]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("isEventMonitorCronJob", () => {
  test("准确区分变更监测/条件触发任务与普通日程", () => {
    expect(isEventMonitorCronJob(MONITOR_JOB)).toBe(true);
    expect(isEventMonitorCronJob({ ...REGULAR_JOB, heartbeat: true })).toBe(true);
    expect(isEventMonitorCronJob(REGULAR_JOB)).toBe(false);
  });
});

describe("EventTasksTab", () => {
  test("未连接外部事件源时诚实提示并引导跳转插件页；仅展示真实监测任务与真实 webhook 记录", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([MONITOR_JOB, REGULAR_JOB]);
    vi.spyOn(api, "getPluginManagement").mockResolvedValue({ catalog: [], accounts: [] });
    const onOpenPlugins = vi.fn();
    const onOpenTicket = vi.fn();
    const onAskInChat = vi.fn();

    renderTab({
      webhookTickets: [WEBHOOK_TICKET],
      onOpenPlugins,
      onOpenTicket,
      onAskInChat,
    });

    expect(await screen.findByTestId("event-plugin-empty")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("event-connect-plugin-btn"));
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);

    // 仅展示监测型任务，不混入普通早报
    const monitorGrid = await screen.findByTestId("event-monitor-grid");
    expect(monitorGrid.querySelectorAll("[data-event-monitor-card]")).toHaveLength(1);
    expect(within(monitorGrid).getByText("竞品动态变更监测")).toBeInTheDocument();
    expect(within(monitorGrid).queryByText("每日早报")).not.toBeInTheDocument();

    // 真实 webhook 触发记录可直达任务详情
    const webhookSection = screen.getByTestId("event-webhook-records");
    fireEvent.click(within(webhookSection).getByRole("button", { name: /GitHub Release/ }));
    expect(onOpenTicket).toHaveBeenCalledWith(WEBHOOK_TICKET);

    // 对话编排触发条件
    fireEvent.click(screen.getByTestId("event-template-natural-event"));
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("触发条件"));
  });

  test("无 webhook 记录时不渲染假占位；已连接知识星球账号展示外部事件源卡片与配置入口", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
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
    await waitFor(() => expect(onActiveCountChange).toHaveBeenCalledWith(1));
  });
});
