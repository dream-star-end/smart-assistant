import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type { AuthSession, CronJob } from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import {
  AutomationsWorkspaceView,
  type AutomationsWorkspaceViewProps,
} from "./AutomationsWorkspaceView";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

const ACTIVE_JOB: CronJob = {
  id: "a1",
  label: "每日早报",
  prompt: "汇总昨日进展与今日重点",
  schedule: "0 9 * * *",
  deliver: "webchat",
  enabled: true,
  nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
  lastRunAt: new Date(Date.now() - 3_600_000).toISOString(),
};

const PAUSED_JOB: CronJob = {
  id: "a2",
  label: "竞品监测",
  prompt: "每 30 分钟检查竞品更新",
  schedule: "*/30 * * * *",
  deliver: "local",
  enabled: false,
};

const DONE_JOB: CronJob = {
  id: "a3",
  label: "会议提醒",
  prompt: "提醒我准时参会",
  schedule: "30 14 26 7 *",
  deliver: "webchat",
  oneshot: true,
  enabled: false,
  lastRunAt: new Date(Date.now() - 7_200_000).toISOString(),
};

function renderView(props: Partial<AutomationsWorkspaceViewProps> = {}) {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <AutomationsWorkspaceView auth={auth} {...props} />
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

describe("AutomationsWorkspaceView", () => {
  test("未登录态渲染登录引导并触发 onRequireLogin", () => {
    const onRequireLogin = vi.fn();
    renderView({ auth: null, onRequireLogin });

    expect(screen.getByText("登录后即可创建与管理自动化")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "去登录" }));
    expect(onRequireLogin).toHaveBeenCalledTimes(1);
  });

  test("空态展示 Manus 3 柱可视化引导画廊与快捷模板：点击定时日程预填表单，点击自然语言触发 onAskInChat", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    const onAskInChat = vi.fn();
    const onOpenHelp = vi.fn();
    renderView({ onAskInChat, onOpenHelp });

    expect(await screen.findByText("创建你的第一个自动化")).toBeInTheDocument();
    expect(screen.getByTestId("automation-pillar-schedule")).toBeInTheDocument();
    expect(screen.getByTestId("automation-pillar-monitor")).toBeInTheDocument();
    expect(screen.getByTestId("automation-pillar-smart-flow")).toBeInTheDocument();
    expect(screen.getByTestId("automation-quick-templates").querySelectorAll("button")).toHaveLength(4);

    // 点击「自然语言自动化」直接进入对话编排（不暴露内部工具名 create_reminder）
    fireEvent.click(screen.getByTestId("automation-pillar-smart-flow"));
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("自然语言自动化任务"));
    expect(onAskInChat).toHaveBeenCalledWith(expect.not.stringContaining("create_reminder"));

    // 点击「周期监测与巡检」卡片走可视化频率模式，不默认展开手写 Cron
    fireEvent.click(screen.getByTestId("automation-pillar-monitor"));
    const monitorDialog = await screen.findByRole("dialog", { name: "新建自动化任务" });
    expect(within(monitorDialog).getByDisplayValue("周期变更监测")).toBeInTheDocument();
    expect(within(monitorDialog).getByTestId("cron-every-hours-input")).toBeInTheDocument();
    expect(within(monitorDialog).getByTestId("cron-advanced-details")).not.toHaveAttribute("open");
    fireEvent.click(within(monitorDialog).getByRole("button", { name: "取消" }));

    // 点击「定时日程」卡片打开弹窗并预填周报模板
    fireEvent.click(screen.getByTestId("automation-pillar-schedule"));
    const dialog = await screen.findByRole("dialog", { name: "新建自动化任务" });
    expect(within(dialog).getByDisplayValue("每周进展汇总")).toBeInTheDocument();
    expect(within(dialog).getByText("每周一 10:00")).toBeInTheDocument();

    // 关闭弹窗后触发帮助回调
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    fireEvent.click(screen.getByRole("button", { name: "怎么用" }));
    expect(onOpenHelp).toHaveBeenCalledWith(PRODUCT_CAPABILITIES.schedules.id);
  });

  test("有任务态渲染宽屏卡片（三态徽章/倒计时/送达胶囊），默认展示全部任务且不渲染项目范围选择器，支持筛选、启停开关、编辑、删除与切回场景模板", async () => {
    const listCron = vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE_JOB, PAUSED_JOB, DONE_JOB]);
    const updateCron = vi.spyOn(api, "updateCron").mockResolvedValue({ ok: true });
    const deleteCron = vi.spyOn(api, "deleteCron").mockResolvedValue({ ok: true });
    renderView();

    const grid = await screen.findByTestId("automations-job-grid");
    expect(listCron).toHaveBeenCalledWith(auth);
    expect(document.getElementById("automations-scope-select")).toBeNull();
    expect(screen.queryByText("项目范围")).toBeNull();
    expect(grid.querySelectorAll("[data-automation-card]")).toHaveLength(3);
    expect(screen.getByText("每天 09:00")).toBeInTheDocument();
    expect(screen.getByText("每 30 分钟")).toBeInTheDocument();
    expect(screen.getAllByText("网页对话").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("仅记录")).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();

    // 切换开关乐观更新并调用 updateCron
    fireEvent.click(screen.getByRole("switch", { name: "启用「每日早报」" }));
    await waitFor(() => expect(updateCron).toHaveBeenCalledWith(auth, "a1", { enabled: false }));

    // 点击「场景模板」随时唤起引导画廊
    const desktopTabs = screen.getByRole("tablist", { name: "自动化视图筛选" });
    fireEvent.click(within(desktopTabs).getByRole("tab", { name: "场景模板" }));
    expect(await screen.findByTestId("automations-onboarding-gallery")).toBeInTheDocument();

    // 切回「全部」后测试删除确认
    fireEvent.click(within(desktopTabs).getByRole("tab", { name: "全部" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除「竞品监测」" }));
    const confirmModal = await screen.findByRole("dialog");
    expect(within(confirmModal).getByText("删除自动化「竞品监测」？")).toBeInTheDocument();
    fireEvent.click(within(confirmModal).getByRole("button", { name: "删除" }));

    await waitFor(() => expect(deleteCron).toHaveBeenCalledWith(auth, "a2"));
    await waitFor(() => expect(screen.queryByText("竞品监测")).not.toBeInTheDocument());
  });

  test("通过新建表单创建新自动化任务调用 api.createCron 并更新列表", async () => {
    const createdJob: CronJob = { ...ACTIVE_JOB, id: "created-1", label: "每日早报" };
    vi.spyOn(api, "listCron")
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([createdJob]);
    const createCron = vi.spyOn(api, "createCron").mockResolvedValue({
      ok: true,
      job: createdJob,
    });
    renderView();

    await screen.findByText("创建你的第一个自动化");
    fireEvent.click(screen.getByRole("button", { name: /每日早报 09:00/ }));
    const dialog = await screen.findByRole("dialog", { name: "新建自动化任务" });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建任务" }));

    await waitFor(() =>
      expect(createCron).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          schedule: "0 9 * * *",
          label: "每日早报",
          oneshot: false,
        }),
      ),
    );
    expect(await screen.findByTestId("automations-job-grid")).toBeInTheDocument();
  });

  test("卡片展示上次执行失败状态与原因、静默巡检中文标签，并支持「立即试跑」与展开执行记录（P0-1）", async () => {
    const failedJob: CronJob = {
      ...ACTIVE_JOB,
      id: "fail-1",
      label: "行情监测",
      heartbeat: true,
      lastRunStatus: "failed",
      lastRunError: "上游接口超时",
      lastRunDurationMs: 2400,
    };
    vi.spyOn(api, "listCron").mockResolvedValue([failedJob]);
    const listCronRuns = vi.spyOn(api, "listCronRuns").mockResolvedValue([
      {
        id: "r1",
        jobId: "fail-1",
        status: "failed",
        trigger: "scheduled",
        startedAt: Date.now() - 60_000,
        finishedAt: Date.now() - 57_600,
        durationMs: 2400,
        error: "上游接口超时",
      },
    ]);
    const runCronNow = vi.spyOn(api, "runCronNow").mockResolvedValue({
      ok: true,
      run: {
        id: "r2",
        jobId: "fail-1",
        status: "succeeded",
        trigger: "manual",
        startedAt: Date.now() - 1000,
        finishedAt: Date.now(),
        durationMs: 1000,
        summary: "已推送最新摘要",
      },
    });
    renderView();

    await screen.findByTestId("automations-job-grid");
    expect(screen.getByText("静默巡检（有变化再提醒）")).toBeInTheDocument();
    expect(screen.queryByText("心跳探针")).not.toBeInTheDocument();
    const errBox = document.querySelector('[data-automation-last-error="fail-1"]');
    expect(errBox).not.toBeNull();
    expect(errBox).toHaveTextContent("上次执行失败");

    // 展开执行记录
    fireEvent.click(screen.getByRole("button", { name: "查看「行情监测」执行记录" }));
    await waitFor(() => expect(listCronRuns).toHaveBeenCalledWith(auth, "fail-1"));

    // 立即试跑
    fireEvent.click(screen.getByRole("button", { name: "立即试跑「行情监测」" }));
    await waitFor(() => expect(runCronNow).toHaveBeenCalledWith(auth, "fail-1"));
    expect(await screen.findByText(/试跑「行情监测」完成/)).toBeInTheDocument();
  });
});
