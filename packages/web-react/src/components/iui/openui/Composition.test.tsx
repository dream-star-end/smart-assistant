import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createOpenUiSession, OpenUiSession } from "../../../lib/chat/openUiSession";
import { compose } from "./AdaptiveLayout";
import OpenUiBlock from "./OpenUiBlock";
import { library } from "./library";
import { localProgram } from "./program";

afterEach(cleanup);
it("chooses actual components by data semantics, falls back without fabricating shares", () => {
  const source = 'root = Col([AdaptiveLayout([a,b,c])])\na = DataView("样本",["甲"],[5],"人","compare")\nb = DataView("趋势",["甲","乙"],[3,4],"人","time")\nc = DataView("净额",["甲","乙"],[3,-4],"元","share")';
  const { container } = render(<OpenUiBlock code={source} />);
  expect(screen.getByText("5人")).toBeVisible();
  expect(screen.getByRole("img", { name: "趋势" })).toBeVisible();
  expect(container.querySelectorAll(".oc-oui-v-bar")).toHaveLength(2);
  expect(screen.getByText("-4元")).toBeVisible();
  expect(container.querySelector("[data-oui-adaptive-grid]")).toHaveAttribute("data-columns", "1");
});

it("chooses a denser metric rail, honours one column, downgrades high complexity", () => {
  const metrics = Array(3).fill({ typeName: "Metric" });
  expect(compose(metrics, "auto")).toMatchObject({ size: 3, plan: { intent: "explore", density: "compact" } });
  expect(compose(metrics, "auto", 1)?.size).toBe(1);
  expect(compose(Array(26).fill(metrics[0]), "compare")).toMatchObject({ size: 1, report: { score: 90 } });
  const { container } = render(<OpenUiBlock code={'root = Col([AdaptiveLayout([Metric("A",1),Metric("B",2)])])'} />);
  expect(container.querySelector("[data-oui-adaptive-grid]")).toHaveAttribute("data-columns", "2");
  expect(container.querySelector("[data-quality]")).toHaveAttribute("data-intent", "explore");
});

it("links scenario, chart, result and manual playback by keyboard; stores only the edit", () => {
  const code = [
    "root = Col([panel,plot,play,metric,other])", "$i = 1", "$n = 5",
    'panel = Scenario($i,"时段",["早上","傍晚"],[Text("日出"),Text("日落")])',
    'plot = CompareTrend($i,"电量",["早上","傍晚"],"甲",[3,8],"乙",[5,6],"度")',
    'play = Playback($i,"讲解",["早上","傍晚"],["低谷","高峰"])',
    'metric = Metric("差额",$i == 1 ? -2 : 2,"度")',
    'other = NumberInput($n,"份数",1,8)',
  ].join("\n");
  const session = createOpenUiSession();
  const panel = <OpenUiSession.Provider value={session}><OpenUiBlock code={code} blockId="test" /></OpenUiSession.Provider>;
  const view = render(panel);
  fireEvent.keyDown(screen.getByRole("tab", { name: "早上" }), { key: "ArrowRight" });
  expect(screen.getByRole("tab", { name: "傍晚" })).toHaveFocus();
  expect(screen.getByText("日落")).toBeVisible();
  expect(screen.getByText("高峰")).toBeVisible();
  expect(screen.getByRole("slider", { name: /查看数据点/ })).toHaveAttribute("aria-valuenow", "2");
  expect(session.read("test", code)).toEqual({ $i: 2 });
  view.unmount();
  render(panel);
  expect(screen.getByText("日落")).toBeVisible();
  expect(screen.getByRole("spinbutton")).toHaveValue(5);
  fireEvent.keyDown(screen.getByRole("slider", { name: /查看数据点/ }), { key: "Home" });
  expect(screen.getByText("日出")).toBeVisible();
  expect(session.read("test", code)).toBeUndefined();
});

it("rejects too many bindings, expanded clocks and oversized layout lists before rendering", () => {
  for (const source of [
    'root = Col([Text("x")])\n' + Array.from({ length: 65 }, (_, i) => "$v" + i + " = 1").join("\n"),
    'root = Col([p,p,p,p,p])\np = Playback($i,"进度",["1","2"],["甲","乙"])\n$i = 1',
    'root = Col([AdaptiveLayout([' + Array(33).fill('Text("a")').join(",") + '])])',
  ]) expect(localProgram(source, false, library.components).kind).toBe("invalid");
});
