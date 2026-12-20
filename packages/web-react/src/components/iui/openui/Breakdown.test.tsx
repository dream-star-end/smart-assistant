import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Breakdown } from "./Breakdown";

afterEach(cleanup);

describe("OpenUI breakdown", () => {
  it("shows the total and exact readings; toggles a numbered segment without moving keyboard focus", () => {
    const { container } = render(
      <Breakdown title="月度支出" labels={["餐饮", "房租", "交通"]} values={[500.125, 1500.375, 0]} unit="¥" />,
    );
    expect(screen.getByRole("figure", { name: "月度支出" })).toBeVisible();
    const center = screen.getByRole("status");
    expect(center).toHaveTextContent("总计¥2,000.5");
    const dining = screen.getByRole("button", { name: "餐饮 ¥500.125" });
    expect(dining).toHaveAttribute("type", "button");
    expect(dining).toHaveAttribute("aria-pressed", "false");
    expect(dining).toHaveAttribute("aria-controls", center.id);
    expect(container.querySelectorAll("svg circle[pathLength]")).toHaveLength(2);
    expect(container.querySelector("svg text")).toHaveTextContent("1");
    expect(within(dining).getByText("1")).toBeVisible();

    dining.focus();
    fireEvent.click(dining);
    expect(dining).toHaveFocus();
    expect(dining).toHaveAttribute("aria-pressed", "true");
    expect(center).toHaveTextContent("餐饮¥500.12525%");
    expect(container.querySelector("svg circle[stroke-width='17']")).not.toBeNull();

    fireEvent.keyDown(dining, { key: "Escape" });
    expect(dining).toHaveFocus();
    expect(center).toHaveTextContent("总计¥2,000.5");

    const transit = screen.getByRole("button", { name: "交通 ¥0" });
    fireEvent.click(transit);
    expect(center).toHaveTextContent("交通¥00%");
    fireEvent.click(transit);
    expect(transit).toHaveAttribute("aria-pressed", "false");
    expect(center).toHaveTextContent("总计¥2,000.5");
  });

  it("keeps selection for value changes but clears it when categories change or become invalid", () => {
    const { rerender } = render(<Breakdown title="用量" labels={["甲", "乙"]} values={[1, 3]} unit="次" />);
    fireEvent.click(screen.getByRole("button", { name: "甲 1次" }));
    rerender(<Breakdown title="用量" labels={["甲", "乙"]} values={[2, 3]} unit="次" />);
    expect(screen.getByRole("status")).toHaveTextContent("甲2次40%");
    expect(screen.getByRole("button", { name: "甲 2次" })).toHaveAttribute("aria-pressed", "true");

    rerender(<Breakdown title="用量" labels={["乙", "甲"]} values={[3, 2]} unit="次" />);
    expect(screen.getByRole("status")).toHaveTextContent("总计5次");
    fireEvent.click(screen.getByRole("button", { name: "甲 2次" }));
    rerender(<Breakdown title="用量" labels={["乙", "甲"]} values={[0, 0]} unit="次" />);
    expect(screen.queryByRole("status")).toBeNull();
    rerender(<Breakdown title="用量" labels={["乙", "甲"]} values={[3, 2]} unit="次" />);
    expect(screen.getByRole("status")).toHaveTextContent("总计5次");
  });

  it("lists every row without a ring for zero, negative, non-finite or mismatched data", () => {
    const { container, rerender } = render(<Breakdown title="样本" labels={["甲", "乙"]} values={[0, 0]} unit="元" />);
    expect(screen.getByText("总计 0元，无占比")).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(container.querySelector("svg")).toBeNull();

    rerender(<Breakdown title="样本" labels={["甲", "乙", "丙"]} values={[-3, NaN, 1234.123456789]} unit="元" />);
    expect(container.querySelector("svg")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("-3元")).toBeVisible();
    expect(screen.getByText("—")).toBeVisible();
    expect(screen.getByText("1,234.123456789元")).toBeVisible();

    rerender(<Breakdown title="样本" labels={["甲", "待补数值"]} values={[2]} unit="元" />);
    expect(screen.getByText("分项与数值数量不一致，无法计算占比")).toBeVisible();
    expect(screen.getAllByRole("listitem")[1]).toHaveTextContent("待补数值—");
    rerender(<Breakdown title="样本" labels={["甲"]} values={[2, 4]} unit="元" />);
    expect(screen.getAllByRole("listitem")[1]).toHaveTextContent("分项 24元");
    expect(container.querySelector("svg")).toBeNull();
  });

  it("rejects a seventh component without losing it, and does not draw a ring for empty data", () => {
    const labels = ["甲", "乙", "丙", "丁", "戊", "己", "庚"];
    const { container, rerender } = render(<Breakdown title="样本" labels={labels} values={[1, 1, 1, 1, 1, 1, 9]} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(7);
    expect(screen.getAllByRole("listitem")[6]).toHaveTextContent("庚9");
    expect(container.querySelector("svg")).toBeNull();
    rerender(<Breakdown title="样本" labels={[]} values={[]} />);
    expect(screen.getByText("暂无分项")).toBeVisible();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("has finite geometry for subnormal shares and does not invent an overflowed total", () => {
    const tiny = Number.MIN_VALUE;
    const huge = Number.MAX_VALUE;
    const { container, rerender } = render(
      <Breakdown title="范围" labels={["极小", "常量"]} values={[tiny, 1]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^极小 / }));
    expect(screen.getByRole("status")).toHaveTextContent("<0.1%");
    fireEvent.click(screen.getByRole("button", { name: "常量 1" }));
    expect(screen.getByRole("status")).toHaveTextContent(">99.9%");
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);

    rerender(<Breakdown title="范围" labels={["单项"]} values={[tiny]} />);
    const fullSegment = container.querySelector("svg circle[pathLength]");
    expect(fullSegment).not.toBeNull();
    expect(fullSegment).not.toHaveAttribute("stroke-dasharray");
    fireEvent.click(screen.getByRole("button", { name: /^单项 / }));
    expect(screen.getByRole("status")).toHaveTextContent("100%");

    rerender(<Breakdown title="范围" labels={["甲", "乙"]} values={[huge, huge]} />);
    expect(screen.getByText("总计超出数值范围，无法计算占比")).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(container.querySelector("svg")).toBeNull();
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
  });
});
