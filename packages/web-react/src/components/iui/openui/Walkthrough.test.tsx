import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Walkthrough } from "./Walkthrough";

afterEach(cleanup);

const props = {
  title: "水循环",
  labels: ["蒸发", "凝结", "降水"],
  details: ["水变为水汽。", "水汽形成云滴。", "云滴落下。"],
};

function InteractiveWalkthrough() {
  const [current, change] = useState(1);
  return <Walkthrough {...props} current={current} change={change} />;
}

describe("Walkthrough", () => {
  it("jumps directly to a station, shows its own details, and pages within the endpoints", () => {
    render(<InteractiveWalkthrough />);
    const back = screen.getByRole("button", { name: "上一步" });
    const forward = screen.getByRole("button", { name: "下一步" });
    const last = screen.getByRole("button", { name: /第 3 步.*降水/ });

    expect(back).toBeDisabled();
    expect(screen.getByText("水变为水汽。")).toBeVisible();
    fireEvent.click(last);
    expect(last).toHaveAttribute("aria-current", "step");
    expect(screen.getByText("云滴落下。")).toBeVisible();
    expect(screen.queryByText("水变为水汽。")).not.toBeInTheDocument();
    expect(forward).toBeDisabled();

    fireEvent.click(back);
    expect(screen.getByText("水汽形成云滴。")).toBeVisible();
    expect(forward).toBeEnabled();
    forward.focus();
    fireEvent.click(forward);
    expect(forward).toBeDisabled();
    expect(last).toHaveFocus();
  });

  it("uses arrow keys and Home/End to move focus and selection without wrapping", () => {
    render(<InteractiveWalkthrough />);
    const first = screen.getByRole("button", { name: /第 1 步.*蒸发/ });
    const middle = screen.getByRole("button", { name: /第 2 步.*凝结/ });
    const last = screen.getByRole("button", { name: /第 3 步.*降水/ });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-current", "step");
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(middle).toHaveFocus();
    expect(middle).toHaveAttribute("aria-current", "step");
    expect(screen.getByText("水汽形成云滴。")).toBeVisible();
    fireEvent.keyDown(middle, { key: "End" });
    fireEvent.keyDown(last, { key: "ArrowRight" });
    expect(last).toHaveFocus();
    expect(last).toHaveAttribute("aria-current", "step");
    fireEvent.keyDown(last, { key: "ArrowUp" });
    expect(middle).toHaveFocus();
    fireEvent.keyDown(middle, { key: "Home" });
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute("aria-current", "step");
  });

  it("emits 1-based changes without keeping a private selection", () => {
    const change = vi.fn();
    const { rerender } = render(<Walkthrough {...props} current={1} change={change} />);
    const first = screen.getByRole("button", { name: /第 1 步/ });
    const middle = screen.getByRole("button", { name: /第 2 步/ });
    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    fireEvent.click(first);
    fireEvent.click(middle);
    expect(change.mock.calls).toEqual([[2]]);
    expect(first).toHaveAttribute("aria-current", "step");
    expect(screen.getByText("水变为水汽。")).toBeVisible();
    rerender(<Walkthrough {...props} current={2} change={change} />);
    expect(middle).toHaveAttribute("aria-current", "step");
    expect(screen.getByText("水汽形成云滴。")).toBeVisible();
  });

  it.each([NaN, Infinity, 0, -4, 1.5])("displays the first step for invalid current %s", (current) => {
    const change = vi.fn();
    render(<Walkthrough {...props} current={current} change={change} />);
    expect(screen.getByRole("button", { name: /第 1 步/ })).toHaveAttribute("aria-current", "step");
    expect(screen.getByRole("button", { name: "上一步" })).toBeDisabled();
    expect(change).not.toHaveBeenCalled();
  });

  it("bounds the station count without shifting misaligned labels and descriptions", () => {
    render(<Walkthrough {...props} labels={["甲", "", "丙", "丁", "戊", "己", "庚"]} details={["甲的说明"]} current={99}
      change={vi.fn()} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
    expect(screen.getByRole("button", { name: /第 2 步.*步骤 2/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /第 6 步.*己/ })).toHaveAttribute("aria-current", "step");
    expect(screen.getByRole("button", { name: "下一步" })).toBeDisabled();
    expect(screen.queryByText("庚")).not.toBeInTheDocument();
    expect(screen.queryByText("甲的说明")).not.toBeInTheDocument();
    expect(screen.getByText("暂无此步说明。")).toBeVisible();
  });

  it("omits controls for a single step or missing labels and tolerates malformed details", () => {
    const change = vi.fn();
    const { rerender } = render(<Walkthrough {...props} labels={["蒸发"]} current={8} change={change} />);
    expect(screen.getByText("水变为水汽。")).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    rerender(<Walkthrough {...props} labels={null as unknown as string[]} details={null as unknown as string[]}
      current={8} change={change} />);
    expect(screen.getByText("暂无可展示的步骤。")).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    rerender(<Walkthrough {...props} details={null as unknown as string[]} current={1} change={change} />);
    expect(screen.getByText("暂无此步说明。")).toBeVisible();
    expect(change).not.toHaveBeenCalled();
  });

  it("bounds very long strings and renders markup-like input only as text", () => {
    const long = "🧪".repeat(10_000);
    const literal = '<img src="x" onerror="alert(1)">';
    const { container } = render(
      <Walkthrough title={long} labels={[long, "次步"]} details={[literal + long]} current={1} change={vi.fn()} />,
    );
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("🧪".repeat(79) + "…");
    expect(screen.getByRole("button", { name: /第 1 步/ })).toHaveTextContent("🧪".repeat(63) + "…");
    expect(screen.getByText(/^<img src=/)).toHaveTextContent(literal);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent?.length).toBeLessThan(1200);
  });
});
