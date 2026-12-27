import "@testing-library/jest-dom/vitest";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { loadBeforeAll } from "../test/moduleLoad";
import { Composer } from "./Composer";
import { ComposerPlusMenu, type ComposerPlusMenuProps, preloadComposerPlusMenuContent } from "./ComposerPlusMenu";

const budget = vi.hoisted(() => ({ roots: 0 }));
vi.mock("./ui", async (original) => {
  const ui = await original<typeof import("./ui")>();
  return {
    ...ui,
    DropdownMenu: (props: Parameters<typeof ui.DropdownMenu>[0]) => {
      budget.roots++;
      return <ui.DropdownMenu {...props} />;
    },
  };
});

loadBeforeAll(() => preloadComposerPlusMenuContent());
afterEach(cleanup);

test("typing after closing the menu skips its mounted subtree, but reopening shows updated options", async () => {
  const { rerender } = render(<Composer onSend={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: "更多选项" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  fireEvent.keyDown(await screen.findByTestId("composer-plus-menu-content"), { key: "Escape" });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  const input = screen.getByLabelText("消息输入框");
  budget.roots = 0;
  for (let i = 1; i <= 12; i++) fireEvent.change(input, { target: { value: "字".repeat(i) } });
  expect(budget.roots).toBe(0);
  rerender(<Composer onSend={vi.fn()} onSetGoal={vi.fn()} onGoalAction={vi.fn()} />);
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(await screen.findByTestId("composer-menu-goal")).toBeVisible();
  expect(input).toHaveValue("字".repeat(12));
});

test("typing and background frames skip the unused menu, but its next open uses current actions", () => {
  const initial: ComposerPlusMenuProps = {
    open: false, onOpenChange: vi.fn(), canGoal: true, visibleGoal: null, onOpenGoal: vi.fn(),
  };
  const { rerender } = render(<ComposerPlusMenu {...initial} />);
  const trigger = screen.getByRole("button", { name: "更多选项" });
  budget.roots = 0;
  for (let i = 0; i < 24; i++) {
    rerender(
      <ComposerPlusMenu
        {...initial}
        recentSessions={[{ id: String(i), title: "最新" }]}
        onAppDraft={vi.fn()}
      />,
    );
  }
  expect(budget.roots).toBe(0);
  const goal: GoalStateSnapshot = {
    sessionId: "s", goalId: "g", objective: "计划", status: "active",
    tokenBudget: 10, tokensUsed: 2, creditBudget: null, creditsUsed: "0", timeUsedSeconds: 0,
    stateRevision: 1, snapshotRevision: 1, createdAt: "", updatedAt: "", statusChangedAt: "",
  };
  rerender(<ComposerPlusMenu {...initial} disabled visibleGoal={goal} />);
  expect(trigger).toBeDisabled();
  expect(screen.getByTestId("composer-goal-dot")).toHaveClass("bg-accent");
  const nextOpen = vi.fn();
  rerender(<ComposerPlusMenu {...initial} visibleGoal={{ ...goal, tokensUsed: 9 }} onOpenChange={nextOpen} />);
  expect(screen.getByRole("button", { name: "更多选项" })).toBe(trigger);
  expect(trigger).toBeEnabled();
  expect(screen.getByTestId("composer-goal-dot")).toHaveClass("bg-warning");
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(nextOpen).toHaveBeenCalledWith(true);
  expect(initial.onOpenChange).not.toHaveBeenCalled();
});
