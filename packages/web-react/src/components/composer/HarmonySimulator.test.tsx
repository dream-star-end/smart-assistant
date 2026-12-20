import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import AppWorkbench from "./AppWorkbench";

const { post, auth } = vi.hoisted(() => ({ post: vi.fn(), auth: { snapshot: () => ({ epoch: 3 }) } }));
vi.mock("../../hooks/useProjectScope", () => ({ useOptionalAuth: () => auth }));
vi.mock("../../lib/api/http", () => ({ fetchAuthenticatedJson: post }));
afterEach(() => { cleanup(); post.mockReset(); vi.unstubAllGlobals(); });

test("工作台先确认安装，再单独授权点击；坐标按设备分辨率换算，离开释放", async () => {
  const events: Array<{id: string; op: string; points?: number[]}> = [];
  post.mockImplementation(async (_auth, path, init) => {
    expect(path).toBe("/api/app-lab/harmony");
    const body = JSON.parse(init.body);
    if (body.op === "availability") return {available: true};
    events.push(body);
    if (body.op === "poll") return { stage: "ready", fresh: true, enabled: events.some(e => e.op === "enable"),
      seq: 1, remaining: 880000, png: body.seq ? undefined : "aQ==" };
    return {};
  });
  render(<AppWorkbench onDraft={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", {name:"鸿蒙模拟器"}));
  const button = screen.getByRole("button", {name:"启动模拟器"});
  expect(button).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox"));
  expect(events).toHaveLength(0);
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  const image = await screen.findByAltText("鸿蒙设备实时画面");
  fireEvent.load(image);
  expect(screen.getByRole("button", {name:"返回"})).toBeDisabled();
  fireEvent.click(screen.getByRole("button", {name:"启用操作"}));
  await waitFor(() => expect(screen.getByRole("button", {name:"返回"})).toBeEnabled());
  Object.assign(image, { setPointerCapture: vi.fn(), getBoundingClientRect: () => ({ width: 360, height: 780, top: 20, left: 30 }) });
  const pointer = (kind: string) => fireEvent(image, Object.assign(new MouseEvent(kind,
    { bubbles: true, clientX: 130, clientY: 320 }), { pointerId: 5, isPrimary: true }));
  pointer("pointerdown"); pointer("pointerup");
  await waitFor(() => expect(events.find(e => e.op === "tap")?.points).toEqual([200, 600]));
  fireEvent.click(screen.getByRole("button", {name:"实时预览"}));
  expect(events.at(-1)?.op).toBe("stop");
  expect(new Set(events.map(e => e.id)).size).toBe(1);
});


test("未配置节点时不把预览冒充运行中的模拟器", async () => {
  post.mockResolvedValue({ available: false });
  render(<AppWorkbench onDraft={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", {name:"鸿蒙模拟器"}));
  expect(await screen.findByText("尚未配置鸿蒙模拟器节点。")).toBeVisible();
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByRole("button", {name:"启动模拟器"})).toBeDisabled();
  expect(post).toHaveBeenCalledTimes(1);
});
