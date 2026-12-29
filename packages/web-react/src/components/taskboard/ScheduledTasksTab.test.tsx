import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession, CronJob } from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import { ScheduledTasksTab, type ScheduledTasksTabProps } from "./ScheduledTasksTab";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok-sched");

const ACTIVE_JOB: CronJob = {
  id: "s1",
  label: "每日早报",
  prompt: "汇总昨日进展与今日待办",
  schedule: "0 9 * * *",
  deliver: "webchat",
  enabled: true,
  nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
  lastRunAt: new Date(Date.now() - 3_600_000).toISOString(),
};

const PAUSED_JOB: CronJob = {
  id: "s2",
  label: "周五复盘",
  prompt: "整理本周工作复盘",
  schedule: "0 18 * * 5",
  deliver: "local",
  enabled: false,
};

const DONE_JOB: CronJob = {
  id: "s3",
  label: "会前提醒",
  prompt: "提醒我参加评审会",
  schedule: "0 15 10 8 *",
  deliver: "webchat",
  oneshot: true,
  enabled: false,
  lastRunAt: new Date(Date.now() - 7_200_000).toISOString(),
};

function renderTab(props: Partial<ScheduledTasksTabProps> = {}) {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <ScheduledTasksTab auth={auth} {...props} />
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

describe("ScheduledTasksTab", () => {
  test("渲染 2 列定时任务卡片，支持状态筛选（全部/运行中/已暂停/已完成）、搜索、开关启停与删除", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE_JOB, PAUSED_JOB, DONE_JOB]);
    const updateCron = vi.spyOn(api, "updateCron").mockResolvedValue({ ok: true });
    const deleteCron = vi.spyOn(api, "deleteCron").mockResolvedValue({ ok: true });
    const onActiveCountChange = vi.fn();

    renderTab({ onActiveCountChange });

    const grid = await screen.findByTestId("scheduled-job-grid");
    expect(grid.querySelectorAll("[data-scheduled-card]")).toHaveLength(3);
    expect(onActiveCountChange).toHaveBeenCalledWith(1);
    expect(within(grid).getByText("每天 09:00")).toBeInTheDocument();
    // P2-5: 定时任务状态改称「已启用」，不再与看板「运行中」同名异义
    expect(screen.getByTestId("scheduled-filter-active")).toHaveTextContent("已启用");
    expect(within(grid).getByText("已启用")).toBeInTheDocument();
    expect(within(grid).queryByText("运行中")).not.toBeInTheDocument();

    // 状态筛选：仅看已暂停
    fireEvent.click(screen.getByTestId("scheduled-filter-paused"));
    expect(screen.getByTestId("scheduled-job-grid").querySelectorAll("[data-scheduled-card]")).toHaveLength(1);
    expect(screen.getByText("周五复盘")).toBeInTheDocument();

    // 切回全部并测试一键暂停开关
    fireEvent.click(screen.getByTestId("scheduled-filter-all"));
    fireEvent.click(screen.getByRole("switch", { name: "启用「每日早报」" }));
    await waitFor(() => expect(updateCron).toHaveBeenCalledWith(auth, "s1", { enabled: false }));

    // 删除确认
    fireEvent.click(screen.getByRole("button", { name: "删除「周五复盘」" }));
    const confirmModal = await screen.findByRole("dialog");
    fireEvent.click(within(confirmModal).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(deleteCron).toHaveBeenCalledWith(auth, "s2"));
    await waitFor(() => expect(screen.queryByText("周五复盘")).not.toBeInTheDocument());
  });

  test("空态展示快捷模板：点击每日早报预填简化表单并创建，点击自然语言创建回调 onAskInChat", async () => {
    const created: CronJob = { ...ACTIVE_JOB, id: "new-1" };
    vi.spyOn(api, "listCron").mockResolvedValueOnce([]).mockResolvedValueOnce([created]);
    const createCron = vi.spyOn(api, "createCron").mockResolvedValue({ ok: true, job: created });
    const onAskInChat = vi.fn();

    renderTab({ onAskInChat });

    expect(await screen.findByText("还没有定时任务")).toBeInTheDocument();

    // 对话自然语言创建
    fireEvent.click(screen.getByTestId("scheduled-template-chat-create"));
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("定时任务"));

    // 每日早报模板直接预填弹窗
    fireEvent.click(screen.getByTestId("scheduled-template-daily-brief"));
    const dialog = await screen.findByRole("dialog", { name: "新建定时任务" });
    expect(within(dialog).getByDisplayValue("每日早报")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "创建任务" }));

    await waitFor(() =>
      expect(createCron).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({ schedule: "0 9 * * *", label: "每日早报" }),
      ),
    );
    expect(await screen.findByTestId("scheduled-job-grid")).toBeInTheDocument();
  });

  test("P0-5: 选「固定工作项目」默认绑定当前看板项目并支持下拉切换；无可用项目时禁用该项", async () => {
    const created: CronJob = {
      ...ACTIVE_JOB,
      id: "fixed-1",
      projectMode: "fixed",
      boardProjectId: "p-board-2",
    };
    vi.spyOn(api, "listCron").mockResolvedValueOnce([]).mockResolvedValueOnce([created]);
    const createCron = vi.spyOn(api, "createCron").mockResolvedValue({ ok: true, job: created });

    renderTab({
      projects: [
        { id: "p-board-1", key: "P1", name: "市场运营", archivedAt: null },
        { id: "p-board-2", key: "P2", name: "研发主线", archivedAt: null },
      ],
      defaultBoardProjectId: "p-board-1",
    });

    fireEvent.click(await screen.findByTestId("scheduled-template-daily-brief"));
    const dialog = await screen.findByRole("dialog", { name: "新建定时任务" });

    // 展开高级执行选项并切换为固定工作项目
    fireEvent.click(within(dialog).getByText(/高级执行选项/));
    const modeSelect = within(dialog).getByTestId("cron-project-mode-select");
    fireEvent.click(modeSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="fixed"]')!);

    const projectSelect = await within(dialog).findByTestId("cron-fixed-project-select");
    expect(projectSelect).toHaveAttribute("data-value", "p-board-1");

    fireEvent.click(projectSelect);
    fireEvent.click(document.querySelector('[role="option"][data-value="p-board-2"]')!);
    fireEvent.click(within(dialog).getByRole("button", { name: "创建任务" }));

    await waitFor(() =>
      expect(createCron).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          projectMode: "fixed",
          boardProjectId: "p-board-2",
        }),
      ),
    );

    // 无可用项目时禁用固定项目选项
    cleanup();
    vi.spyOn(api, "listCron").mockResolvedValue([]);
    renderTab({ projects: [], defaultBoardProjectId: null });
    fireEvent.click(await screen.findByTestId("scheduled-template-daily-brief"));
    const emptyDialog = await screen.findByRole("dialog", { name: "新建定时任务" });
    fireEvent.click(within(emptyDialog).getByText(/高级执行选项/));
    fireEvent.click(within(emptyDialog).getByTestId("cron-project-mode-select"));
    const disabledOpt = screen.getByRole("option", {
      name: /固定工作项目（暂无可用项目）/,
    });
    expect(disabledOpt).toHaveAttribute("aria-disabled", "true");
  });

  test("P1-4: 立即试跑触发真实执行并展示结果，展开执行记录展示历史时间、状态、耗时与摘要/错误", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE_JOB, PAUSED_JOB]);
    const now = Date.now();
    const runCronNow = vi.spyOn(api, "runCronNow").mockResolvedValue({
      ok: true,
      run: {
        id: "manual-1",
        jobId: "s1",
        trigger: "manual",
        status: "succeeded",
        startedAt: now - 1200,
        finishedAt: now,
        durationMs: 1200,
        summary: "已汇总昨日 3 条进展与今日 2 项待办",
        error: null,
        delivered: true,
      },
    });
    const listCronRuns = vi.spyOn(api, "listCronRuns").mockResolvedValue([
      {
        id: "sched-err-1",
        jobId: "s2",
        trigger: "scheduled",
        status: "failed",
        startedAt: now - 60_000,
        finishedAt: now - 59_550,
        durationMs: 450,
        summary: null,
        error: "所绑定的工作项目已归档",
        code: "FIXED_PROJECT_ARCHIVED",
      },
    ]);

    renderTab();
    const runBtn = await screen.findByTestId("scheduled-run-now-s1");
    fireEvent.click(runBtn);

    await waitFor(() => expect(runCronNow).toHaveBeenCalledWith(auth, "s1"));
    expect(await screen.findByText("试跑「每日早报」完成")).toBeInTheDocument();

    // 试跑后自动展开执行记录，展示状态、试跑标记、耗时与摘要
    const history1 = await screen.findByTestId("scheduled-history-s1");
    expect(within(history1).getByText("成功")).toBeInTheDocument();
    expect(within(history1).getByText("试跑")).toBeInTheDocument();
    expect(within(history1).getByText(/1\.2s/)).toBeInTheDocument();
    expect(within(history1).getByText("已汇总昨日 3 条进展与今日 2 项待办")).toBeInTheDocument();

    // 点击第二张卡的「执行记录」懒加载历史失败记录
    fireEvent.click(screen.getByTestId("scheduled-history-toggle-s2"));
    await waitFor(() => expect(listCronRuns).toHaveBeenCalledWith(auth, "s2"));
    const history2 = await screen.findByTestId("scheduled-history-s2");
    expect(await within(history2).findByText("执行失败")).toBeInTheDocument();
    expect(within(history2).getByText("定时")).toBeInTheDocument();
    expect(within(history2).getByText(/450ms/)).toBeInTheDocument();
    expect(within(history2).getByText("所绑定的工作项目已归档")).toBeInTheDocument();
  });

  test("P2-5: 编辑定时任务弹窗有未保存修改时关闭触发二次确认拦截", async () => {
    vi.spyOn(api, "listCron").mockResolvedValue([ACTIVE_JOB]);
    renderTab();

    fireEvent.click(await screen.findByRole("button", { name: "编辑「每日早报」" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑定时任务" });
    const titleInput = within(dialog).getByDisplayValue("每日早报");
    fireEvent.input(titleInput, { target: { value: "每日早报（改）" } });

    // 点击取消触发未保存确认
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "放弃未保存的定时任务修改？" });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "继续编辑" }));
    expect(screen.getByRole("dialog", { name: "编辑定时任务" })).toBeInTheDocument();

    // 确认放弃后关闭弹窗
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    const confirmDialog2 = await screen.findByRole("dialog", { name: "放弃未保存的定时任务修改？" });
    fireEvent.click(within(confirmDialog2).getByRole("button", { name: "放弃并关闭" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "编辑定时任务" })).not.toBeInTheDocument();
    });
  });
});
