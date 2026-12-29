import "@testing-library/jest-dom/vitest";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import {
  ComposerGoalCard,
  type ComposerGoalCardMode,
  type ComposerGoalCardProps,
} from "./ComposerGoalCard";

afterEach(() => {
  cleanup();
  setDeveloperModeEnabled(false);
  vi.useRealTimers();
});

const baseGoal: GoalStateSnapshot = {
  sessionId: "web-goal-1",
  goalId: "11111111-1111-4111-8111-111111111111",
  objective: "发布 GoalState",
  status: "active",
  tokenBudget: 1000,
  creditBudget: "500",
  tokensUsed: 120,
  creditsUsed: "12",
  timeUsedSeconds: 65,
  stateRevision: 3,
  snapshotRevision: 4,
  createdAt: "2026-07-16T00:00:00.000Z",
  updatedAt: "2026-07-16T00:00:00.000Z",
  statusChangedAt: "2026-07-16T00:00:00.000Z",
};

const nearBudgetGoal: GoalStateSnapshot = {
  ...baseGoal,
  tokenBudget: 100,
  creditBudget: "50",
  tokensUsed: 80,
  creditsUsed: "12",
};

const noBudgetGoal: GoalStateSnapshot = {
  ...baseGoal,
  tokenBudget: null,
  creditBudget: null,
};

function StatefulCard({
  initialMode = "collapsed",
  goal = baseGoal,
  onSet = vi.fn().mockResolvedValue(undefined),
  onAction = vi.fn().mockResolvedValue(undefined),
  onModeChangeSpy,
  editFocusNonce,
  disabled,
}: {
  initialMode?: ComposerGoalCardMode;
  goal?: GoalStateSnapshot;
  onSet?: ComposerGoalCardProps["onSet"];
  onAction?: ComposerGoalCardProps["onAction"];
  onModeChangeSpy?: (mode: ComposerGoalCardMode) => void;
  editFocusNonce?: number;
  disabled?: boolean;
}) {
  const [mode, setMode] = useState<ComposerGoalCardMode>(initialMode);
  return (
    <ComposerGoalCard
      goal={goal}
      mode={mode}
      onModeChange={(next) => {
        onModeChangeSpy?.(next);
        setMode(next);
      }}
      editFocusNonce={editFocusNonce}
      disabled={disabled}
      onSet={onSet}
      onAction={onAction}
    />
  );
}

describe("ComposerGoalCard 折叠态", () => {
  it("正常 active 且未接近预算时隐藏多余「已启用」标签，使用 accent 微点", () => {
    render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="collapsed"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    const root = screen.getByTestId("composer-goal-card");
    expect(root).toHaveAttribute("data-goal-mode", "collapsed");
    expect(root).toHaveAttribute("data-goal-status", "active");

    const toggle = screen.getByTestId("composer-goal-card-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-label", "会话目标：发布 GoalState");
    expect(toggle).toHaveAttribute("title", "发布 GoalState");

    const dot = screen.getByTestId("composer-goal-status-dot");
    expect(dot.className).toContain("bg-accent");
    expect(screen.queryByText("已启用")).toBeNull();
    expect(screen.queryByText("接近预算")).toBeNull();
  });

  it("paused / blocked / completed / active+nearBudget 展示对应语义微标签与状态微点", () => {
    const { rerender } = render(
      <ComposerGoalCard
        goal={{ ...baseGoal, status: "paused" }}
        mode="collapsed"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(screen.getByText("已暂停")).toBeInTheDocument();
    expect(screen.getByTestId("composer-goal-status-dot").className).toContain("bg-muted");

    rerender(
      <ComposerGoalCard
        goal={{ ...baseGoal, status: "blocked" }}
        mode="collapsed"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    const blockedTag = screen.getByText("受阻");
    expect(blockedTag.className).toMatch(/warning/);
    expect(screen.getByTestId("composer-goal-status-dot").className).toContain("bg-warning");

    rerender(
      <ComposerGoalCard
        goal={{ ...baseGoal, status: "completed" }}
        mode="collapsed"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    const completedTag = screen.getByText("已完成");
    expect(completedTag.className).toMatch(/success/);
    expect(screen.getByTestId("composer-goal-status-dot").className).toContain("bg-success");

    rerender(
      <ComposerGoalCard
        goal={nearBudgetGoal}
        mode="collapsed"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    const nearTag = screen.getByText("接近预算");
    expect(nearTag.className).toMatch(/warning/);
    expect(screen.getByTestId("composer-goal-status-dot").className).toContain("bg-warning");
  });

  it("点击主体展开、点编辑切 edit、点删除切 confirm-delete", () => {
    const onModeChange = vi.fn();
    render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="collapsed"
        onModeChange={onModeChange}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-goal-card-toggle"));
    expect(onModeChange).toHaveBeenCalledWith("expanded");

    fireEvent.click(screen.getByTestId("composer-goal-edit-btn"));
    expect(onModeChange).toHaveBeenCalledWith("edit");

    fireEvent.click(screen.getByTestId("composer-goal-delete-btn"));
    expect(onModeChange).toHaveBeenCalledWith("confirm-delete");
  });
});

describe("ComposerGoalCard 展开态", () => {
  it("展示完整多行正文、用量指标、细进度条与预算软告警，并触发暂停/标记完成", async () => {
    const onAction = vi.fn().mockResolvedValue(undefined);
    const multilineGoal: GoalStateSnapshot = {
      ...nearBudgetGoal,
      objective: "第一行目标\n第二行补充说明",
    };
    const { rerender } = render(
      <ComposerGoalCard
        goal={multilineGoal}
        mode="expanded"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={onAction}
      />,
    );
    expect(screen.getByTestId("composer-goal-full-text")).toHaveTextContent(
      /第一行目标\s+第二行补充说明/,
    );
    expect(screen.getByText("累计运行：1分 5秒")).toBeInTheDocument();
    // 非开发者模式人话化展示，不直接裸露 Token 术语
    expect(screen.getByText("容量消耗：80%")).toBeInTheDocument();
    expect(screen.queryByText(/Token：/)).toBeNull();
    expect(screen.getByText("积分：12 / 50")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "80");
    expect(screen.getByText(/预算已接近或达到；这是软提醒/)).toBeInTheDocument();

    // 开启开发者模式后显示精确 Token 用量
    act(() => setDeveloperModeEnabled(true));
    rerender(
      <ComposerGoalCard
        goal={multilineGoal}
        mode="expanded"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={onAction}
      />,
    );
    expect(screen.getByText("Token：80 / 100")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /暂停/ }));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith("pause"));

    fireEvent.click(screen.getByRole("button", { name: /标记完成/ }));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith("complete"));
  });

  it("未设置预算时不渲染进度条，点击「预算」进入编辑态并自动展开预算输入区（普通模式仅显示积分预算）", () => {
    render(<StatefulCard initialMode="expanded" goal={noBudgetGoal} />);
    expect(screen.queryByRole("progressbar")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /预算/ }));
    expect(screen.getByTestId("composer-goal-card")).toHaveAttribute("data-goal-mode", "edit");
    expect(screen.getByTestId("composer-goal-budget-toggle")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getAllByPlaceholderText("可选")).toHaveLength(1);
    expect(screen.getByText("仅更新目标，不重复发消息")).not.toHaveClass("hidden");
  });

  it("受阻状态使用 warning 徽记且可点击「继续」恢复；已完成隐藏状态流转按钮", async () => {
    const onAction = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <ComposerGoalCard
        goal={{ ...noBudgetGoal, status: "blocked" }}
        mode="expanded"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={onAction}
      />,
    );
    const badge = screen.getByText("受阻");
    expect(badge.className).toMatch(/warning/);
    fireEvent.click(screen.getByRole("button", { name: /继续/ }));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith("resume"));

    rerender(
      <ComposerGoalCard
        goal={{ ...noBudgetGoal, status: "completed" }}
        mode="expanded"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={onAction}
      />,
    );
    expect(screen.getByText("已完成").className).toMatch(/success/);
    expect(screen.queryByRole("button", { name: /暂停/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /继续/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /标记完成/ })).toBeNull();
  });

  it("计时器仅在展开活跃态每秒递增，折叠态零定时器开销", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T00:00:00.000Z"));
    const setIntervalSpy = vi.spyOn(window, "setInterval");

    const { rerender } = render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="collapsed"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(setIntervalSpy).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // 切换到展开态且更新基准时间
    vi.setSystemTime(new Date("2026-07-16T00:00:00.000Z"));
    rerender(
      <ComposerGoalCard
        goal={{ ...baseGoal, snapshotRevision: 5 }}
        mode="expanded"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("累计运行：1分 5秒")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(screen.getByText("累计运行：1分 7秒")).toBeInTheDocument();

    setIntervalSpy.mockRestore();
  });

  it("展开态操作失败时内联显示错误提示，点收起切回 collapsed", async () => {
    const onModeChange = vi.fn();
    const onAction = vi.fn().mockRejectedValueOnce(new Error("目标状态已变更"));
    render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="expanded"
        onModeChange={onModeChange}
        onSet={vi.fn()}
        onAction={onAction}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /暂停/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("目标状态已变更");

    fireEvent.click(screen.getByTestId("composer-goal-collapse-btn"));
    expect(onModeChange).toHaveBeenCalledWith("collapsed");
  });
});

describe("ComposerGoalCard 行内编辑态", () => {
  it("无预算时预算区默认收起，有预算时默认展开；开发者模式支持展开并保存目标与双预算", async () => {
    setDeveloperModeEnabled(true);
    const onSet = vi.fn().mockResolvedValue(undefined);
    const onModeChange = vi.fn();
    const { rerender } = render(
      <ComposerGoalCard
        goal={noBudgetGoal}
        mode="edit"
        onModeChange={onModeChange}
        onSet={onSet}
        onAction={vi.fn()}
      />,
    );
    expect(screen.getByTestId("composer-goal-budget-toggle")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByPlaceholderText("可选")).toBeNull();

    // 展开预算并填写保存
    fireEvent.click(screen.getByTestId("composer-goal-budget-toggle"));
    const input = screen.getByTestId("composer-goal-edit-input");
    fireEvent.change(input, { target: { value: "  完成行内轻卡迁移  " } });
    const optional = screen.getAllByPlaceholderText("可选");
    fireEvent.change(optional[0]!, { target: { value: "1200" } });
    fireEvent.change(optional[1]!, { target: { value: "500" } });
    fireEvent.click(screen.getByTestId("composer-goal-save-btn"));

    await waitFor(() =>
      expect(onSet).toHaveBeenCalledWith({
        objective: "完成行内轻卡迁移",
        tokenBudget: 1200,
        creditBudget: "500",
        expectedStateRevision: 3,
      }),
    );
    expect(onModeChange).toHaveBeenCalledWith("collapsed");

    // 已有预算的目标进入编辑态默认展开预算区
    rerender(
      <ComposerGoalCard
        goal={baseGoal}
        mode="collapsed"
        onModeChange={onModeChange}
        onSet={onSet}
        onAction={vi.fn()}
      />,
    );
    rerender(
      <ComposerGoalCard
        goal={baseGoal}
        mode="edit"
        onModeChange={onModeChange}
        onSet={onSet}
        onAction={vi.fn()}
      />,
    );
    expect(screen.getByTestId("composer-goal-budget-toggle")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getAllByPlaceholderText("可选")[0]).toHaveValue("1000");
    expect(screen.getAllByPlaceholderText("可选")[1]).toHaveValue("500");
  });

  it("支持 ⌘/Ctrl+Enter 保存与 Esc 取消（并阻止冒泡）", async () => {
    const onSet = vi.fn().mockResolvedValue(undefined);
    const onModeChange = vi.fn();
    const outerKeyDown = vi.fn();
    render(
      <div onKeyDown={outerKeyDown}>
        <ComposerGoalCard
          goal={noBudgetGoal}
          mode="edit"
          onModeChange={onModeChange}
          onSet={onSet}
          onAction={vi.fn()}
        />
      </div>,
    );
    const textarea = screen.getByTestId("composer-goal-edit-input");
    expect(textarea).toHaveFocus();

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onModeChange).toHaveBeenCalledWith("collapsed");
    expect(outerKeyDown).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: "快捷键保存目标" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(onSet).toHaveBeenCalledWith({
        objective: "快捷键保存目标",
        tokenBudget: null,
        creditBudget: null,
        expectedStateRevision: 3,
      }),
    );
  });

  it("editFocusNonce 递增时重新聚焦编辑框并将光标移至末尾", () => {
    const { rerender } = render(
      <ComposerGoalCard
        goal={noBudgetGoal}
        mode="edit"
        editFocusNonce={1}
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    const textarea = screen.getByTestId("composer-goal-edit-input") as HTMLTextAreaElement;
    textarea.setSelectionRange(1, 1);
    textarea.blur();
    expect(textarea).not.toHaveFocus();

    rerender(
      <ComposerGoalCard
        goal={noBudgetGoal}
        mode="edit"
        editFocusNonce={2}
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(textarea).toHaveFocus();
    expect(textarea.selectionStart).toBe(noBudgetGoal.objective.length);
    expect(textarea.selectionEnd).toBe(noBudgetGoal.objective.length);
  });

  it("校验空目标、非法 Token 预算与非法积分预算", async () => {
    setDeveloperModeEnabled(true);
    const onSet = vi.fn();
    render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="edit"
        onModeChange={vi.fn()}
        onSet={onSet}
        onAction={vi.fn()}
      />,
    );
    const textarea = screen.getByTestId("composer-goal-edit-input");
    fireEvent.change(textarea, { target: { value: "   " } });
    fireEvent.click(screen.getByTestId("composer-goal-save-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent("请输入目标");
    expect(onSet).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: "有效目标" } });
    const [tokenInput, creditInput] = screen.getAllByPlaceholderText("可选");
    fireEvent.change(tokenInput!, { target: { value: "0" } });
    fireEvent.click(screen.getByTestId("composer-goal-save-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Token 预算必须是正整数");

    fireEvent.change(tokenInput!, { target: { value: "500" } });
    fireEvent.change(creditInput!, { target: { value: "01" } });
    fireEvent.click(screen.getByTestId("composer-goal-save-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent("积分预算必须是正整数");
    expect(onSet).not.toHaveBeenCalled();
  });

  it("保存失败保持编辑态并展示错误，重试成功后切回 collapsed", async () => {
    const onSet = vi
      .fn()
      .mockRejectedValueOnce(new Error("目标已保存，但未能启动"))
      .mockResolvedValue(undefined);
    const onModeChange = vi.fn();
    render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="edit"
        onModeChange={onModeChange}
        onSet={onSet}
        onAction={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-goal-save-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent("目标已保存，但未能启动");
    expect(onModeChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("composer-goal-save-btn"));
    await waitFor(() => expect(onModeChange).toHaveBeenCalledWith("collapsed"));
    expect(onSet).toHaveBeenCalledTimes(2);
  });

  it("编辑期间服务端变更：有未保存修改时不覆盖并显示 goal-stale-hint，点重新载入才同步", () => {
    const { rerender } = render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="edit"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    const textarea = screen.getByTestId("composer-goal-edit-input");
    expect(textarea).toHaveValue("发布 GoalState");
    fireEvent.change(textarea, { target: { value: "我正在改的目标" } });

    rerender(
      <ComposerGoalCard
        goal={{ ...baseGoal, objective: "别处改成的目标", stateRevision: 4 }}
        mode="edit"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(textarea).toHaveValue("我正在改的目标");
    expect(screen.getByTestId("goal-stale-hint")).toHaveTextContent("目标已在别处更新");

    fireEvent.click(screen.getByRole("button", { name: "重新载入" }));
    expect(textarea).toHaveValue("别处改成的目标");
    expect(screen.queryByTestId("goal-stale-hint")).toBeNull();
  });

  it("编辑期间无修改时服务端更新自动同步且不提示", () => {
    const { rerender } = render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="edit"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    rerender(
      <ComposerGoalCard
        goal={{ ...baseGoal, objective: "服务端新目标", tokenBudget: 999, stateRevision: 4 }}
        mode="edit"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(screen.getByTestId("composer-goal-edit-input")).toHaveValue("服务端新目标");
    expect(screen.getAllByPlaceholderText("可选")[0]).toHaveValue("999");
    expect(screen.queryByTestId("goal-stale-hint")).toBeNull();
  });

  it("自己发起保存推高 stateRevision 不算「别处更新」", async () => {
    const onSet = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="edit"
        onModeChange={vi.fn()}
        onSet={onSet}
        onAction={vi.fn()}
      />,
    );
    const textarea = screen.getByTestId("composer-goal-edit-input");
    fireEvent.change(textarea, { target: { value: "自己保存的目标" } });
    fireEvent.click(screen.getByTestId("composer-goal-save-btn"));
    await waitFor(() => expect(onSet).toHaveBeenCalledTimes(1));

    rerender(
      <ComposerGoalCard
        goal={{ ...baseGoal, objective: "自己保存的目标", stateRevision: 4 }}
        mode="edit"
        onModeChange={vi.fn()}
        onSet={onSet}
        onAction={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("goal-stale-hint")).toBeNull();
    expect(textarea).toHaveValue("自己保存的目标");
  });

  it("退出编辑态后重进按服务端最新值装载（丢弃上次未保存修改）", () => {
    const { rerender } = render(
      <ComposerGoalCard
        goal={baseGoal}
        mode="edit"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId("composer-goal-edit-input"), {
      target: { value: "未保存草稿" },
    });
    rerender(
      <ComposerGoalCard
        goal={baseGoal}
        mode="collapsed"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    rerender(
      <ComposerGoalCard
        goal={{ ...baseGoal, objective: "重进看到的最新目标", stateRevision: 5 }}
        mode="edit"
        onModeChange={vi.fn()}
        onSet={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(screen.getByTestId("composer-goal-edit-input")).toHaveValue("重进看到的最新目标");
    expect(screen.queryByTestId("goal-stale-hint")).toBeNull();
  });
});

describe("ComposerGoalCard 原地删除确认态", () => {
  it("无全屏弹窗，从折叠态取消返回 collapsed，确认才调 onAction('clear')", async () => {
    const onAction = vi.fn().mockResolvedValue(undefined);
    render(<StatefulCard initialMode="collapsed" onAction={onAction} />);

    fireEvent.click(screen.getByTestId("composer-goal-delete-btn"));
    expect(screen.getByTestId("composer-goal-delete-confirm")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("移除此会话目标？")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("composer-goal-delete-cancel-btn"));
    expect(screen.getByTestId("composer-goal-card")).toHaveAttribute("data-goal-mode", "collapsed");
    expect(onAction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("composer-goal-delete-btn"));
    fireEvent.click(screen.getByTestId("composer-goal-delete-confirm-btn"));
    await waitFor(() => expect(onAction).toHaveBeenCalledWith("clear"));
  });

  it("从展开态进入删除确认后，点取消或按 Esc 返回 expanded，失败时内联报错", async () => {
    const onAction = vi.fn().mockRejectedValueOnce(new Error("移除目标失败"));
    render(<StatefulCard initialMode="expanded" onAction={onAction} />);

    fireEvent.click(screen.getByRole("button", { name: /删除/ }));
    expect(screen.getByTestId("composer-goal-delete-confirm")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId("composer-goal-delete-confirm"), { key: "Escape" });
    expect(screen.getByTestId("composer-goal-card")).toHaveAttribute("data-goal-mode", "expanded");
    expect(onAction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /删除/ }));
    fireEvent.click(screen.getByTestId("composer-goal-delete-confirm-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent("移除目标失败");
    expect(screen.getByTestId("composer-goal-card")).toHaveAttribute(
      "data-goal-mode",
      "confirm-delete",
    );
  });
});
