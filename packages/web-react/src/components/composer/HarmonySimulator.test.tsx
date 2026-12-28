import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import AppWorkbench from "./AppWorkbench";
import { DeviceSimulator } from "./HarmonySimulator";

const { post, auth, videoFetch } = vi.hoisted(() => ({ videoFetch: vi.fn(), post: vi.fn(), auth: { snapshot: () => ({ epoch: 3 }) } }));
vi.mock("../../hooks/useProjectScope", () => ({ useOptionalAuth: () => auth }));
vi.mock("../../lib/api/http", () => ({ fetchAuthenticatedJson: post, fetchAuthenticated: videoFetch }));
afterEach(() => { cleanup(); post.mockReset(); videoFetch.mockReset(); vi.unstubAllGlobals(); });

test("工作台默认允许安装测试包，手动启动后单独授权点击；坐标按设备分辨率换算，离开释放", async () => {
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
  expect(screen.queryByRole("checkbox")).toBeNull();
  await waitFor(() => expect(button).toBeEnabled());
  expect(events).toHaveLength(0);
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
  expect(screen.queryByRole("checkbox")).toBeNull();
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

test("卸载时清理 tapRipple 与轮询/超时定时器，卸载后延迟响应不再调度或 setState", async () => {
  const realSetTimeout = window.setTimeout.bind(window);
  const realClearTimeout = window.clearTimeout.bind(window);
  const realSetInterval = window.setInterval.bind(window);
  const realClearInterval = window.clearInterval.bind(window);

  const pendingTimeouts = new Map<unknown, number | undefined>();
  const pendingIntervals = new Set<unknown>();
  const rippleTimerIds: unknown[] = [];

  const setTimeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    const holder: { id?: unknown } = {};
    const wrapped =
      typeof handler === "function"
        ? (...cbArgs: unknown[]) => {
            pendingTimeouts.delete(holder.id);
            handler(...cbArgs);
          }
        : handler;
    holder.id = realSetTimeout(wrapped, timeout, ...args);
    pendingTimeouts.set(holder.id, timeout);
    if (timeout === 320) rippleTimerIds.push(holder.id);
    return holder.id as number;
  }) as typeof window.setTimeout);

  const clearTimeoutSpy = vi.spyOn(window, "clearTimeout").mockImplementation(
    (id?: Parameters<typeof window.clearTimeout>[0]) => {
      if (id !== undefined) pendingTimeouts.delete(id);
      realClearTimeout(id);
    },
  );

  const setIntervalSpy = vi.spyOn(window, "setInterval").mockImplementation(((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    const id = realSetInterval(handler, timeout, ...args);
    pendingIntervals.add(id);
    return id;
  }) as typeof window.setInterval);

  const clearIntervalSpy = vi.spyOn(window, "clearInterval").mockImplementation(
    (id?: Parameters<typeof window.clearInterval>[0]) => {
      if (id !== undefined) pendingIntervals.delete(id);
      realClearInterval(id);
    },
  );

  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

  let enabled = false;
  const deferredPoll: { resolve: ((value: unknown) => void) | null } = { resolve: null };
  let pollCount = 0;
  const ops: string[] = [];

  post.mockImplementation((_auth, _path, init) => {
    const body = JSON.parse(init.body) as { op: string; seq?: number };
    ops.push(body.op);
    if (body.op === "availability") return Promise.resolve({ available: true });
    if (body.op === "enable") {
      enabled = true;
      return Promise.resolve({});
    }
    if (body.op === "poll") {
      pollCount += 1;
      if (pollCount === 1) {
        return Promise.resolve({
          stage: "ready",
          fresh: true,
          enabled,
          seq: 1,
          remaining: 880000,
          png: "aQ==",
        });
      }
      return new Promise((resolve) => {
        deferredPoll.resolve = resolve;
      });
    }
    return Promise.resolve({});
  });

  try {
    const { unmount } = render(<DeviceSimulator />);
    const startBtn = screen.getByRole("button", { name: "启动模拟器" });
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);

    const image = await screen.findByAltText("鸿蒙设备实时画面");
    fireEvent.load(image);

    fireEvent.click(screen.getByRole("button", { name: "启用操作" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "返回" })).toBeEnabled());

    Object.assign(image, {
      setPointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ width: 360, height: 780, top: 20, left: 30 }),
    });
    const pointer = (kind: string) =>
      fireEvent(
        image,
        Object.assign(new MouseEvent(kind, { bubbles: true, clientX: 130, clientY: 320 }), {
          pointerId: 5,
          isPrimary: true,
        }),
      );

    pointer("pointerdown");
    pointer("pointerup");

    expect(rippleTimerIds).toHaveLength(1);
    const rippleTimerId = rippleTimerIds[0];
    expect(pendingTimeouts.has(rippleTimerId)).toBe(true);

    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(rippleTimerId);
    expect(pendingTimeouts.size).toBe(0);
    expect(pendingIntervals.size).toBe(0);
    expect(ops.at(-1)).toBe("stop");

    const opsAfterUnmount = ops.length;
    deferredPoll.resolve?.({
      stage: "ready",
      fresh: true,
      enabled: true,
      seq: 2,
      remaining: 870000,
      png: "aQ==",
    });

    await new Promise((resolve) => realSetTimeout(resolve, 400));

    expect(pendingTimeouts.size).toBe(0);
    expect(pendingIntervals.size).toBe(0);
    expect(ops.length).toBe(opsAfterUnmount);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  } finally {
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  }
});

test("嵌入式操控支持长按、滚轮滑动、键盘文本输入与主页/重启控键", async () => {
  const sentOps: Array<{ op: string; points?: number[]; text?: string; key?: string }> = [];
  post.mockImplementation(async (_auth, _path, init) => {
    const body = JSON.parse(init.body);
    if (body.op === "availability") return { available: true, platform: "harmony", app: "com.clarvy.app" };
    sentOps.push(body);
    if (body.op === "enable") return { enabled: true };
    if (body.op === "poll") {
      return {
        stage: "ready",
        fresh: true,
        enabled: true,
        pending: false,
        seq: 1,
        remaining: 600000,
        png: body.seq ? undefined : "aQ==",
      };
    }
    return {};
  });

  render(<DeviceSimulator embedded autoStart autoEnable />);
  const image = await screen.findByAltText("鸿蒙设备实时画面");
  fireEvent.load(image);
  await waitFor(() => expect(screen.getByRole("button", { name: "主页" })).toBeEnabled());

  // Home & Relaunch keys
  fireEvent.click(screen.getByRole("button", { name: "主页" }));
  await waitFor(() => expect(sentOps.some((e) => e.op === "key" && e.key === "home")).toBe(true));

  // Wait for next poll to clear pending
  await waitFor(() => expect(screen.getByRole("button", { name: "重启应用" })).toBeEnabled(), { timeout: 2500 });
  fireEvent.click(screen.getByRole("button", { name: "重启应用" }));
  await waitFor(() => expect(sentOps.some((e) => e.op === "key" && e.key === "relaunch")).toBe(true));

  // Text input bar (Chinese IME safe Enter -> op: "text")
  await waitFor(() => expect(screen.getByRole("button", { name: "输入文字" })).toBeEnabled(), { timeout: 2500 });
  fireEvent.click(screen.getByRole("button", { name: "输入文字" }));
  const input = screen.getByLabelText("向模拟器输入文字");
  fireEvent.change(input, { target: { value: "你好鸿蒙" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(sentOps.some((e) => e.op === "text" && e.text === "你好鸿蒙")).toBe(true));

  // Wheel scroll -> synthesized vertical swipe
  await waitFor(() => expect(screen.getByRole("button", { name: "主页" })).toBeEnabled(), { timeout: 2500 });
  fireEvent.wheel(image, { deltaY: 120 });
  await waitFor(() => expect(sentOps.some((e) => e.op === "swipe")).toBe(true));

  // Long press (>=450ms) -> op: "longpress" and suppresses tap on pointerup
  await waitFor(() => expect(screen.getByRole("button", { name: "主页" })).toBeEnabled(), { timeout: 2500 });
  Object.assign(image, {
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ width: 360, height: 780, top: 0, left: 0 }),
  });
  const tapsBefore = sentOps.filter((e) => e.op === "tap").length;
  fireEvent(
    image,
    Object.assign(new MouseEvent("pointerdown", { bubbles: true, clientX: 180, clientY: 390 }), {
      pointerId: 9,
      isPrimary: true,
    }),
  );
  await new Promise((r) => setTimeout(r, 520));
  fireEvent(
    image,
    Object.assign(new MouseEvent("pointerup", { bubbles: true, clientX: 180, clientY: 390 }), {
      pointerId: 9,
      isPrimary: true,
    }),
  );
  await waitFor(() => expect(sentOps.some((e) => e.op === "longpress")).toBe(true));
  expect(sentOps.filter((e) => e.op === "tap").length).toBe(tapsBefore);
});

test("VP8 视频断流时保留最后一帧画面不黑屏并自动重连；遇 LAB_ENDED 先拉取 diagnostics 再停止", async () => {
  const draw = vi.fn();
  const close = vi.fn();
  let watchCount = 0;
  let ctrl1!: ReadableStreamDefaultController<Uint8Array>;
  let ctrl2!: ReadableStreamDefaultController<Uint8Array>;

  videoFetch.mockImplementation(async (_auth, _path, init) => {
    watchCount += 1;
    if (watchCount === 1) {
      const body1 = new ReadableStream<Uint8Array>({ start(c) { ctrl1 = c; } });
      return new Response(body1, { headers: { "Content-Type": "application/octet-stream" } });
    }
    if (watchCount === 2) {
      const body2 = new ReadableStream<Uint8Array>({ start(c) { ctrl2 = c; } });
      init.signal.addEventListener("abort", () => { try { ctrl2.close(); } catch {} }, { once: true });
      return new Response(body2, { headers: { "Content-Type": "application/octet-stream" } });
    }
    const err = Object.assign(new Error("ended"), { code: "LAB_ENDED" });
    throw err;
  });

  const ops: string[] = [];
  post.mockImplementation(async (_auth, _path, init) => {
    const body = JSON.parse(init.body);
    ops.push(body.op);
    if (body.op === "availability") return { available: true, video: true };
    if (body.op === "diagnostics") {
      return { stage: "ready", active: false, stopReason: "crash", lastError: "App crashed with SIGSEGV", logs: ["FATAL SIGSEGV"] };
    }
    return {};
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

  const enqueueKeyframe = (ctrl: ReadableStreamDefaultController<Uint8Array>) => {
    const a = new Uint8Array(23);
    const v = new DataView(a.buffer);
    v.setUint32(0, 3); v.setUint32(4, 1); v.setUint32(8, 80);
    a[16] = 3; a[17] = 5; v.setUint16(18, 0x4801);
    ctrl.enqueue(a);
  };

  try {
    render(<DeviceSimulator embedded autoStart autoEnable onSendToAiFix={vi.fn()} />);
    await waitFor(() => expect(watchCount).toBe(1));
    enqueueKeyframe(ctrl1);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(1));

    // Simulate transient stream drop -> canvas stays visible (NOT hidden) and shows reconnecting notice
    ctrl1.close();
    await screen.findByText("连接波动，正在重连…");
    expect(screen.getByLabelText("鸿蒙设备实时视频")).not.toHaveAttribute("hidden");
    expect(ops.includes("stop")).toBe(false);

    // Wait for 1s backoff auto-reconnect (watchCount === 2) -> recovers without stopping
    await waitFor(() => expect(watchCount).toBe(2), { timeout: 3000 });
    enqueueKeyframe(ctrl2);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("连接波动，正在重连…")).toBeNull();

    // Next drop hits LAB_ENDED -> fetches diagnostics and shows real crash error + AI fix CTA
    ctrl2.close();
    await screen.findByText("应用异常退出，可发给 AI 排查。", undefined, { timeout: 4000 });
    expect(screen.queryByText("App crashed with SIGSEGV")).toBeNull();
    expect(ops.includes("diagnostics")).toBe(true);
    expect(screen.getByRole("button", { name: /截图\/日志发给 AI 修/ })).toBeVisible();
  } finally {
    ctx.mockRestore();
  }
});

test.each(["harmony", "android"] as const)("%s 项目节点受保护时不误报包过期、不自动启动", async platform => {
  post.mockResolvedValue({ available: false, video: false, reason: "LAB_RESOURCE_PRESSURE" });
  render(<DeviceSimulator platform={platform} projectDigest={"a".repeat(64)} autoStart />);
  expect(await screen.findByText(/节点资源不足/)).toBeVisible();
  expect(screen.queryByText(/重新构建/)).toBeNull();
  expect(screen.getByRole("button", { name: "启动模拟器" })).toBeDisabled();
  expect(post).toHaveBeenCalledTimes(1);
});
