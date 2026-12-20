import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import AppWorkbench from "./AppWorkbench";

const { post, auth, videoFetch } = vi.hoisted(() => ({ videoFetch: vi.fn(), post: vi.fn(), auth: { snapshot: () => ({ epoch: 3 }) } }));
vi.mock("../../hooks/useProjectScope", () => ({ useOptionalAuth: () => auth }));
vi.mock("../../lib/api/http", () => ({ fetchAuthenticatedJson: post, fetchAuthenticated: videoFetch }));
afterEach(() => { cleanup(); post.mockReset(); videoFetch.mockReset(); vi.unstubAllGlobals(); });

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


test("视频只在解码绘制后启控，跨帧手势沿用按下序号，失焦释放", async () => {
  const calls: Array<{ op: string; seq?: number }> = [];
  const draw = vi.fn(), close = vi.fn();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { stream = c; } });
  let signal!: AbortSignal;
  videoFetch.mockImplementation(async (_auth, _path, init) => {
    signal = init.signal;
    signal.addEventListener("abort", () => stream.close(), { once: true });
    return new Response(body, { headers: { "Content-Type": "application/octet-stream" } });
  });
  post.mockImplementation(async (_auth, _path, init) => {
    const value = JSON.parse(init.body);
    calls.push(value);
    return value.op === "availability" ? { available: true, video: true } : {};
  });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("EncodedVideoChunk", class { constructor(data: object) { Object.assign(this, data); } });
  vi.stubGlobal("VideoDecoder", class {
    static isConfigSupported = async () => ({ supported: true });
    constructor(private init: { output: (frame: Pick<VideoFrame, "displayWidth" | "displayHeight" | "timestamp" | "close">) => void }) {}
    configure() {}
    decode(chunk: EncodedVideoChunk) {
      this.init.output({ displayWidth: 540, displayHeight: 1170, timestamp: chunk.timestamp, close });
    }
    close() {}
  });
  const ctx = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D);
  const deliver = async (seq: number, flags: number) => {
    const a = new Uint8Array(23);
    const v = new DataView(a.buffer);
    v.setUint32(0, 3); v.setUint32(4, seq); v.setUint32(8, seq * 80);
    a[16] = flags; a[17] = 5; v.setUint16(18, 0x4801);
    stream.enqueue(a);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(seq));
  };
  try {
    render(<AppWorkbench onDraft={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "鸿蒙模拟器" }));
    await screen.findByText(/实时视频 · VP8/);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "启动模拟器" }));
    await waitFor(() => expect(videoFetch).toHaveBeenCalledTimes(1));
    const enable = screen.getByRole("button", { name: "启用操作" });
    expect(enable).toBeDisabled();
    await deliver(1, 1);
    await waitFor(() => expect(enable).toBeEnabled());
    fireEvent.click(enable);
    await waitFor(() => expect(screen.getByRole("button", { name: "返回" })).toBeEnabled());
    await deliver(2, 2);
    const screenEl = screen.getByLabelText("鸿蒙设备实时视频");
    Object.assign(screenEl, { setPointerCapture: vi.fn(), getBoundingClientRect: () => ({ width: 270, height: 585, top: 0, left: 0 }) });
    const point = (kind: string, y: number) => fireEvent(screenEl, Object.assign(new MouseEvent(kind,
      { bubbles: true, clientX: 135, clientY: y }), { pointerId: 5, isPrimary: true }));
    point("pointerdown", 300);
    await deliver(3, 2);
    point("pointerup", 150);
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ op: "swipe", seq: 2, points: [360, 800, 360, 400] }));
    expect(close).toHaveBeenCalledTimes(3);
    expect(calls.some(c => c.op === "poll")).toBe(false);
    fireEvent(window, new Event("blur"));
    expect(signal.aborted).toBe(true);
    expect(calls.at(-1)?.op).toBe("stop");
    expect(screen.queryByLabelText("鸿蒙设备实时视频")).toBeNull();
  } finally { ctx.mockRestore(); }
});
