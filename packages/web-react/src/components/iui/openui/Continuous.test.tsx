import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import OpenUiBlock from "./OpenUiBlock";
import { createOpenUiSession, OpenUiSession } from "../../../lib/chat/openUiSession";
import { localProgram } from "./program";
import { library } from "./library";
import { appUpdate } from "../../../lib/appUpdate";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function clock() {
  const queue = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { queue.set(++id, cb); return id; });
  vi.stubGlobal("cancelAnimationFrame", vi.fn((n: number) => { queue.delete(n); }));
  return (ms: number) => act(() => {
    const pending = [...queue.values()];
    queue.clear();
    pending.forEach(cb => cb(ms));
  });
}

const code = [
  'root = Col([s,m,reset])', '$t = 0',
  's = Timeline($t,"时间",0,10,2000,"秒")', 'm = Metric("高度",$t * 3,"米")',
  'reset = ResetButton("重置")',
].join("\n");
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

it("derives a fractional position from elapsed time, pauses, resumes, ends and replays once", () => {
  const frame = clock();
  render(<OpenUiBlock code={code} />);
  expect(screen.getByText("0米")).toBeVisible();
  click("播放");
  frame(0);
  frame(150);
  expect(screen.getByText("2.25米")).toBeVisible();
  click("暂停");
  frame(350);
  expect(screen.getByText("2.25米")).toBeVisible();
  click("播放");
  frame(1000);
  frame(2850);
  expect(screen.getByText("30米")).toBeVisible();
  frame(3000);
  click("重播");
  expect(screen.getByText("0米")).toBeVisible();
  frame(4500);
  click("重置");
  frame(5600);
  expect(screen.getByText("0米")).toBeVisible();
  expect(screen.getByRole("button", { name: "播放" })).toBeEnabled();
});

it("never starts from streaming content or reduced motion and always offers scrubbing", () => {
  clock();
  const view = render(<OpenUiBlock code={code} live />);
  expect(screen.getByRole("button", { name: "播放" })).toBeDisabled();
  view.unmount();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  render(<OpenUiBlock code={code} />);
  expect(screen.getByRole("button", { name: "播放" })).toBeDisabled();
  fireEvent.change(screen.getByRole("slider"), { target: { value: "500" } });
  expect(screen.getByText("15米")).toBeVisible();
  click("回到起点");
  expect(screen.getByText("0米")).toBeVisible();
});

it("cancels a running timeline on motion preference changes, pagehide and unmount", () => {
  const frame = clock();
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => media);
  const view = render(<OpenUiBlock code={code} />);
  click("播放");
  frame(5);
  frame(205);
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  frame(405);
  expect(screen.getByText("3米")).toBeVisible();
  click("播放");
  act(() => { media.matches = true; media.dispatchEvent(new Event("change")); });
  expect(screen.getByRole("button", { name: "播放" })).toBeDisabled();
  act(() => { media.matches = false; media.dispatchEvent(new Event("change")); });
  click("播放");
  view.unmount();
  expect(cancelAnimationFrame).toHaveBeenCalled();
  frame(1200);
  expect(screen.queryByText("高度")).toBeNull();
});

it("keeps the real point and formulas linked to two distinct hydrated slots", () => {
  const source = [
    'root = Col([diagram,m])', '$x = 100', '$y = 90',
    'diagram = DragDiagram($x,$y,"坐标",[["line",50,40,$x,$y]])',
    'm = Metric("合计",$x+$y,"格")',
  ].join("\n");
  const session = createOpenUiSession();
  const element = <OpenUiSession.Provider value={session}><OpenUiBlock code={source} blockId="answer:2" /></OpenUiSession.Provider>;
  const first = render(element);
  const handle = screen.getByRole("button", { name: /移动控制点/ });
  fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyDown(handle, { key: "ArrowUp" });
  expect(session.read("answer:2", source)).toEqual({ $x: 110, $y: 89 });
  first.unmount();
  render(element);
  expect(screen.getByText("199格")).toBeVisible();
  expect(document.querySelector("svg line")).toHaveAttribute("y2", "89");
  click("恢复默认值");
  expect(screen.getByText("190格")).toBeVisible();
});

it("orbits a real 3D model, resets zoom, and lets direct control interrupt the clock", () => {
  const frame = clock();
  const source = "root = Col([model,orbit,metric,reset])\n$yaw = 32\n$p = 24\nmodel = Scene3D($yaw,$p,\"立体搭建 · 旋转查看\",[[\"box\",-2,-3,0,3,4,3,\"accent\"],[\"pyramid\",-2,0,0,3.6,2,3.6,\"amber\"],[\"box\",1.8,-4,0,2.8,2,2.8,\"muted\"],[\"ball\",1.8,-1.7,0,1.3,\"green\"]])\norbit = Timeline($yaw,\"环绕\",0,360,6000,\"°\")\nmetric = Metric(\"当前方位\",@Round($yaw,1),\"°\")\nreset = ResetButton(\"还原视角\")";
  render(<OpenUiBlock code={source} />);
  const camera = screen.getByRole("group", { name: /查看视角/ });
  const polygon = () => document.querySelector("[data-oui-viewport] polygon")?.getAttribute("points");
  const before = polygon();
  expect(before).toBeTruthy();
  click("播放");
  frame(0);
  frame(500);
  expect(screen.getAllByText("62°")).toHaveLength(2);
  expect(document.querySelector("[data-oui-camera]")).toHaveAttribute("data-yaw", "62");
  fireEvent.keyDown(camera, { key: "ArrowRight" });
  frame(1000);
  expect(screen.getAllByText("67°")).toHaveLength(2);
  expect(document.querySelector("[data-oui-camera]")).toHaveAttribute("data-yaw", "67");
  expect(polygon()).not.toEqual(before);
  click("放大");
  expect(screen.getByText("110%")).toBeVisible();
  click("侧视");
  expect(screen.getAllByText("90°")).toHaveLength(2);
  expect(document.querySelector("[data-oui-camera]")).toHaveAttribute("data-yaw", "90");
  click("还原视角");
  expect(screen.getByText("100%")).toBeVisible();
  expect(polygon()).toEqual(before);
});

it("offers an update hint for old tabs without reloading or showing the DSL", () => {
  vi.spyOn(appUpdate, "getPillVisible").mockReturnValue(true);
  render(<OpenUiBlock code={'root = Col([NewComponent("x")])'} />);
  expect(screen.getByText(/刷新页面查看交互/)).toBeVisible();
  expect(screen.queryByText(/NewComponent/)).toBeNull();
});

it.each([
  'root = Col([Timeline(0,"进度",0,1)])',
  'root = Col([Timeline($n,"进度",0,0)])',
  'root = Col([Timeline($n,"进度",0,$n)])',
  'root = Col([Timeline($n,"进度",0,1,20001)])',
  'root = Col([Timeline($n,"进度",0,1,500)])',
  'root = Col([a,a])\na = Timeline($n,"进度",0,1)',
  'root = Col([DragDiagram($n,$n,"重复",[["dot",10,10,1]])])',
  'root = Col([Scene3D($n,0,"无绑定",[["ball",0,0,0,1]])])',
  'root = Col([a,a,a,a])\na = Scene3D($n,$m,"过量",[["ball",0,0,0,1]])',
  'root = Col([Scene3D($n,$m,"超量",[' + Array(17).fill('["ball",0,0,0,1]').join(",") + '])])',
])("rejects unsafe shape and clock declarations before mounting (%#)", source => {
  expect(localProgram(source + "\n$n = 0\n$m = 0", false, library.components).kind).toBe("invalid");
});
