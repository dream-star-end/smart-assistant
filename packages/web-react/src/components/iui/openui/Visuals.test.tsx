import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Bars, Meter, Metric, Trend } from "./Visuals";

afterEach(cleanup);

describe("OpenUI visuals", () => {
  it("rerenders metric text, units and notes without leaking an invalid reading", () => {
    const { rerender } = render(<Metric label="余额" value={1234.5} unit="¥" note="月末" />);
    expect(screen.getByText("¥1,234.5")).toBeVisible();
    expect(screen.getByText("月末")).toBeVisible();
    rerender(<Metric label="余额" value="待核对" />);
    expect(screen.getByText("待核对")).toBeVisible();
    expect(screen.queryByText("月末")).toBeNull();
    rerender(<Metric label="余额" value={Number.NaN} unit="元" />);
    expect(screen.getByText("—")).toBeVisible();
  });

  it("clamps the meter but reports the actual value and never invents a denominator", () => {
    const { rerender } = render(<Meter label="用量" value={130} max={100} unit="次" />);
    const meter = screen.getByRole("meter", { name: "用量" });
    expect(meter).toHaveAttribute("aria-valuetext", "130次 / 100次");
    expect(meter).toHaveAttribute("value", "100");
    rerender(<Meter label="用量" value={-2} max={100} />);
    expect(meter).toHaveAttribute("value", "0");
    rerender(<Meter label="用量" value={2} max={0} />);
    expect(screen.queryByRole("meter")).toBeNull();
    expect(screen.getByText("2")).toBeVisible();
  });

  it("uses the same zero baseline for signed bars and preserves positions of missing values", () => {
    const { container } = render(<Bars title="变化" labels={["甲", "乙", "丙"]} values={[-1, NaN, 3]} unit="%" />);
    const fills = container.querySelectorAll(".oc-oui-v-rail > span");
    expect(fills[0]).toHaveStyle({ left: "0%", width: "25%" });
    expect(fills[1]).toHaveStyle({ width: "0%" });
    expect(fills[2]).toHaveStyle({ left: "25%", width: "75%" });
    expect(screen.getByText("丙").parentElement).toHaveTextContent("3%");
  });

  it("exposes every sample on demand and keeps an actual gap in a broken series", () => {
    const { container } = render(<Trend title="趋势" labels={["甲", "乙", "丙", "丁"]} values={[0, NaN, 2, 1]} unit="元" />);
    const plot = screen.getByRole("img", { name: "趋势" });
    expect(plot.querySelectorAll("circle")).toHaveLength(3);
    expect(plot.querySelector("path:last-of-type")?.getAttribute("d")).toMatch(/^M[^M]+M.+L/);
    const details = container.querySelector("details");
    expect(details).toHaveTextContent("乙—");
    expect(details).toHaveTextContent("丙2元");
    expect(screen.getByText("数据明细")).toBeVisible();
  });

  it("bounds rendering work and avoids non-finite geometry, including the full float range", () => {
    const high = Number.MAX_VALUE;
    const values = [-high, 0, high, ...Array(1000).fill(1)];
    const { container, rerender } = render(<Trend title="数值" labels={[]} values={values} />);
    expect(container.querySelectorAll("circle")).toHaveLength(64);
    expect(screen.getByText("仅显示前 64 项")).toBeVisible();
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
    rerender(<Trend title="数值" labels={["单点"]} values={[0]} />);
    expect(container.querySelector("circle")).toHaveAttribute("cx", "50%");
    expect(container.querySelector("circle")).toHaveAttribute("cy", "50%");
    rerender(<Bars title="数值" labels={[]} values={values} />);
    expect(screen.getByText("仅显示前 16 项")).toBeVisible();
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
    rerender(<Trend title="数值" labels={[]} values={null as unknown as number[]} />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(container).toHaveTextContent("数值");
  });
});
