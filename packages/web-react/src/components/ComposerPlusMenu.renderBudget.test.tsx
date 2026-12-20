import "@testing-library/jest-dom/vitest";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ComposerPlusMenu, type ComposerPlusMenuProps } from "./ComposerPlusMenu";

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

afterEach(cleanup);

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
