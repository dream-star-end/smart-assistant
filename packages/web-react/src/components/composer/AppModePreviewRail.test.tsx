import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ChatLiveContext, type ChatLiveSource } from "../../hooks/chatLiveContext";
import { AppModePreviewRail } from "./AppModePreviewRail";

const { post, auth, videoFetch } = vi.hoisted(() => ({
  videoFetch: vi.fn(), post: vi.fn(), auth: { snapshot: () => ({ epoch: 3 }) },
}));
vi.mock("../../hooks/useProjectScope", () => ({ useOptionalAuth: () => auth }));
vi.mock("../../lib/api/http", () => ({ fetchAuthenticatedJson: post, fetchAuthenticated: videoFetch }));
afterEach(() => { cleanup(); post.mockReset(); videoFetch.mockReset(); vi.unstubAllGlobals(); });

type Row = { id: string; role: string; text: string; ts: number };
function view(rows: Row[] = [], activeId = "session") {
  const source = { getMessages: () => rows } as unknown as ChatLiveSource;
  return <ChatLiveContext.Provider value={{ source, activeId, demo: false }}><AppModePreviewRail /></ChatLiveContext.Provider>;
}
const button = (name: string) => screen.getByRole("button", { name });
const calls = () => post.mock.calls.map(([, path, init]) => ({ path, ...JSON.parse(init.body) }));
const digest = "a".repeat(64);

test("切换按真实路由检测，未接入时显示节点要求，不能启动或伪造预览", async () => {
  post.mockImplementation(async (_, path) => ({ available: false, setup: path.endsWith("/ios") ? "需要 Xcode" : "缺少 KVM" }));
  render(view());
  expect(screen.getByRole("complementary", { name: "应用开发右侧预览工作台" })).toBeVisible();
  expect(button("鸿蒙")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(button("安卓"));
  await screen.findByText("缺少 KVM");
  fireEvent.click(button("iOS"));
  await screen.findByText("需要 Xcode");
  expect(button("启动模拟器")).toBeDisabled();
  expect(document.querySelector("img,video,canvas")).toBeNull();
  expect(calls()).toEqual(["harmony", "android", "ios"].map(p => ({ path: "/api/app-lab/" + p, op: "availability" })));
});

test.each(["android", "ios"])("%s 新回复建议平台，只用核准摘要启动，读帧后启控，失焦释放", async platform => {
  post.mockImplementation(async (_, path, init) => {
    const { op } = JSON.parse(init.body);
    if (op === "availability") return { available: path.endsWith(platform), platform, app: "org.test.app", digest };
    if (op === "poll") return { stage: "ready", seq: 1, enabled: false, fresh: true, remaining: 600000, png: "aQ==" };
    return {};
  });
  const label = platform === "ios" ? "iOS" : "Android";
  const ui = render(view());
  const row = { role: "user", text: "【设备预览：" + label + "】", ts: Date.now(), id: "m1" };
  ui.rerender(view([row]));
  ui.rerender(view([{ ...row, id: "old", role: "assistant", ts: 1 }]));
  expect(calls()).toHaveLength(1);
  ui.rerender(view([{ ...row, id: "m2", role: "assistant" }]));
  await screen.findByText(digest);
  expect(calls().every(c => c.op === "availability")).toBe(true);
  fireEvent.click(screen.getByRole("checkbox"));
  const image = await screen.findByAltText(label + "设备实时画面");
  expect(calls().find(c => c.op === "start")).toMatchObject({ path: "/api/app-lab/" + platform, approvedDigest: digest });
  expect(button("启用操作")).toBeDisabled();
  fireEvent.load(image);
  fireEvent.click(button("启用操作"));
  await waitFor(() => expect(button("切回只读")).toBeEnabled());
  Object.assign(image, { setPointerCapture: vi.fn(), getBoundingClientRect: () => ({ width: 100, height: 200, top: 0, left: 0 }) });
  for (const type of ["pointerdown", "pointerup"]) fireEvent(image, Object.assign(
    new MouseEvent(type, { bubbles: true, clientX: 50, clientY: 100 }), { pointerId: 3, isPrimary: true }));
  expect(calls().at(-1)).toMatchObject({ op: "tap", points: platform === "ios" ? [195, 422] : [360, 780] });
  fireEvent(window, new Event("blur"));
  expect(calls().at(-1)).toMatchObject({ op: "stop", path: "/api/app-lab/" + platform });
  expect(screen.queryByAltText(label + "设备实时画面")).toBeNull();
});

test("视频只向所选平台订阅；切换释放并清空授权", async () => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("EncodedVideoChunk", class {});
  vi.stubGlobal("VideoDecoder", class {
    static isConfigSupported = async () => ({ supported: true });
  });
  post.mockImplementation(async (_, path) => ({ available: true, video: true, platform: path.split("/").at(-1), app: "org.test.app", digest }));
  videoFetch.mockImplementation(async (_auth, _path, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("closed")), { once: true });
  }));
  render(view());
  fireEvent.click(button("iOS"));
  await screen.findByText(digest);
  fireEvent.click(screen.getByRole("checkbox"));
  expect(calls().every(c => c.op === "availability")).toBe(true);
  fireEvent.click(button("启动模拟器"));
  await waitFor(() => expect(videoFetch).toHaveBeenCalledTimes(1));
  const [, path, init] = videoFetch.mock.calls[0];
  expect(path).toBe("/api/app-lab/ios");
  expect(JSON.parse(init.body)).toEqual({ op: "watch", id: calls().at(-1).id });
  fireEvent.click(button("安卓"));
  expect(init.signal.aborted).toBe(true);
  expect(calls().filter(c => c.op === "stop").map(c => c.path)).toEqual(["/api/app-lab/ios"]);
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  await screen.findByText(digest);
});
