import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import OpenUiBlock from "./OpenUiBlock";
import { Trend } from "./Visuals";

afterEach(cleanup);

it("counts exact cells, never rounds up fractional results or allocates unbounded grids", () => {
  const code = 'root = Col([x,y])\n$n = 3\nx = Slider($n,"人数",1,6)\ny = UnitGrid("座位",$n,6,"人")';
  const view = render(<OpenUiBlock code={code} />);
  const grid = screen.getByRole("img", { name: "座位：3人 / 6人" });
  expect(grid.children).toHaveLength(6);
  expect(grid.querySelectorAll(".bg-accent")).toHaveLength(3);
  fireEvent.change(screen.getByRole("slider"), { target: { value: "5" } });
  expect(grid.querySelectorAll(".bg-accent")).toHaveLength(5);
  for (const bad of ["3.5,6", "-1,6", "7,6", "0,0", "3,1000000"]) {
    view.rerender(<OpenUiBlock code={code.replace("$n,6", bad)} />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByText(/暂无可按整格/)).toBeVisible();
  }
});

const head = [
  "root = Col([guide, fee, chart, reset])",
  "$i = 1",
  'guide = Walkthrough($i,"三个月",["一月","二月","三月"],["第一笔支出","继续累计","最后一个月"])',
  'fee = Metric("本期差额",$i * 10 - 20,"元")',
  "",
].join("\n");
const graph = 'chart = CompareTrend($i,"支出",["一月","二月","三月"],"甲",[20,40,60],"乙",[30,40,50],"元")';
const full = head + graph + '\nreset = ResetButton("从头开始")';

it("shares a one-based slot across a live walkthrough, chart, metric and reset", () => {
  const view = render(<OpenUiBlock live code={head} />);
  fireEvent.click(screen.getByRole("button", { name: "下一步" }));
  expect(screen.getByText("继续累计")).toBeVisible();
  view.rerender(<OpenUiBlock live code={head + graph.slice(0, -4)} />);
  expect(screen.getByText("继续累计")).toBeVisible();
  view.rerender(<OpenUiBlock code={full} />);
  const plot = screen.getByRole("slider", { name: /支出/ });
  expect(plot).toHaveAttribute("aria-valuenow", "2");
  expect(plot).toHaveAttribute("aria-valuetext", "二月：甲 40元 / 乙 40元");
  expect(screen.getByText("0元")).toBeVisible();
  fireEvent.keyDown(plot, { key: "End" });
  expect(screen.getByText("最后一个月")).toBeVisible();
  expect(screen.getByText("10元")).toBeVisible();
  expect(screen.getByRole("button", { name: "下一步" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "从头开始" }));
  expect(screen.getByText("-10元")).toBeVisible();
  expect(screen.getByRole("slider")).toHaveAttribute("aria-valuenow", "1");
});

it("changes the selected breakdown reading when another control changes", () => {
  const code = 'root = Col([x,y])\n$n = 3\nx = Slider($n,"人数",1,6)\ny = Breakdown("开销",["车","餐"],[120,$n * 30],"元")';
  render(<OpenUiBlock code={code} />);
  const ring = screen.getByRole("figure", { name: "开销" });
  expect(ring).toHaveTextContent("210元");
  fireEvent.click(screen.getByRole("button", { name: /餐/ }));
  expect(ring).toHaveTextContent("42.9%");
  fireEvent.change(screen.getByRole("slider"), { target: { value: "4" } });
  expect(ring).toHaveTextContent("50%");
});

it("inspects each sample with the keyboard, including gaps and negative readings", () => {
  render(<Trend title="温度" labels={["早", "午", "晚"]} values={[-5, NaN, 12]} unit="度" />);
  const point = screen.getByRole("slider");
  expect(point).toHaveAttribute("aria-valuenow", "3");
  fireEvent.keyDown(point, { key: "ArrowLeft" });
  expect(point.getAttribute("aria-valuetext")).toContain("—");
  fireEvent.keyDown(point, { key: "Home" });
  expect(point.getAttribute("aria-valuetext")).toContain("-5度");
  fireEvent.keyDown(point, { key: "ArrowLeft" });
  expect(point).toHaveAttribute("aria-valuenow", "1");
});

it.each([
  'CompareTrend(1,"同轴",["一","二"],"甲",[1,2],"乙",[3,4])',
  'Walkthrough(1,"说明",["甲","乙"],["一","二"])',
  'Walkthrough($n + 1,"说明",["甲","乙"],["一","二"])',
])("refuses computed or literal targets: %s", (child) => {
  render(<OpenUiBlock code={"root = Col([" + child + "])\n$n = 1"} />);
  expect(screen.getByText(/交互视图暂不可用/)).toBeVisible();
});

it("does not fake a selected stage or a missing value in a partial comparison", () => {
  render(<OpenUiBlock code={full.replace("$i = 1", "$i = 4").replace("[30,40,50]", "[30,40]")} />);
  expect(screen.queryByRole("slider")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.queryByText("最后一个月")).toBeNull();
  expect(screen.getByText(/暂无可对比/)).toBeVisible();
});
