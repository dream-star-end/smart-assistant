import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ChatLiveContext, type ChatLiveSource } from "../../hooks/chatLiveContext";
import { AppModePreviewRail } from "./AppModePreviewRail";
import {
  getAppDevicePreviewOpenState,
  openAppDevicePreview,
  resetDevicePreviewStoreForTests,
  toggleAppDevicePreview,
} from "./appDeviceRequests";

const { post, auth, videoFetch } = vi.hoisted(() => ({
  videoFetch: vi.fn(),
  post: vi.fn(),
  auth: { snapshot: () => ({ epoch: 3 }) },
}));
vi.mock("../../hooks/useProjectScope", () => ({ useOptionalAuth: () => auth }));
vi.mock("../../lib/api/http", () => ({ fetchAuthenticatedJson: post, fetchAuthenticated: videoFetch }));

afterEach(() => {
  cleanup();
  post.mockReset();
  videoFetch.mockReset();
  resetDevicePreviewStoreForTests();
  localStorage.clear();
  vi.unstubAllGlobals();
});

type Row = {
  id: string;
  role: string;
  text: string;
  ts: number;
  _timelineRecord?: boolean;
  toolName?: string;
  _completed?: boolean;
  error?: boolean;
  inputJson?: unknown;
  output?: string;
};

function view(
  rows: Row[] = [],
  activeId = "session",
  onDraft?: (brief: string) => void,
  streaming?: Row,
  extra?: {
    paneShown?: boolean;
    onQuickSend?: (brief: string) => void;
    onSendToAiFix?: (payload: { text: string; screenshotFile?: File }) => void;
  },
) {
  const source = {
    getMessages: () => rows,
    getSession: () => ({ _streamingAssistant: streaming }),
  } as unknown as ChatLiveSource;
  return (
    <ChatLiveContext.Provider value={{ source, activeId, demo: false }}>
      <AppModePreviewRail
        onDraft={onDraft}
        paneShown={extra?.paneShown}
        onQuickSend={extra?.onQuickSend}
        onSendToAiFix={extra?.onSendToAiFix}
      />
    </ChatLiveContext.Provider>
  );
}

const button = (name: string) => screen.getByRole("button", { name });
const calls = () => post.mock.calls.map(([, path, init]) => ({ path, ...JSON.parse(init.body) }));
const digest = "a".repeat(64);
const project = "b".repeat(64);

function deviceFixture(video = false, platform = "android") {
  let enabled = false;
  let seq = 1;
  post.mockImplementation(async (_, path, init) => {
    const body = JSON.parse(init.body);
    if (body.op === "availability") {
      return {
        available: path.endsWith("/" + platform),
        platform,
        app: "org.test.app",
        digest: body.projectDigest ?? digest,
        video,
      };
    }
    if (body.op === "enable" || body.op === "disable") {
      enabled = body.op === "enable";
      return { enabled };
    }
    if (body.op === "tap" || body.op === "swipe" || body.op === "back") {
      seq += 1;
      return { pending: true };
    }
    if (body.op === "poll") {
      return {
        stage: "ready",
        seq,
        enabled,
        pending: false,
        fresh: true,
        remaining: 600000,
        png: body.seq !== seq ? "aQ==" : undefined,
      };
    }
    return {};
  });
}

const suggestion = (sha = project, ts = Date.now() + 10) => ({
  id: sha,
  role: "assistant",
  text: "【设备预览：Android#" + sha + "】",
  ts,
});

test("默认不拉起模拟器面板也不探测路由；仅在新回复触发后拉起，关闭即释放", async () => {
  post.mockImplementation(async (_, path) => ({
    available: false,
    setup: path.endsWith("/ios") ? "需要 Xcode" : "缺少 KVM",
  }));
  const ui = render(view());
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
  expect(calls()).toHaveLength(0);

  const row = { role: "user", text: "【设备预览：鸿蒙】", ts: Date.now() + 5, id: "u1" };
  ui.rerender(view([row]));
  ui.rerender(view([{ ...row, id: "old", role: "assistant", ts: 1 }]));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
  expect(calls()).toHaveLength(0);

  ui.rerender(view([{ ...row, id: "a1", role: "assistant", ts: Date.now() + 10 }]));
  expect(await screen.findByRole("complementary", { name: "应用开发右侧预览工作台" })).toBeVisible();
  await screen.findByText("缺少 KVM");
  expect(button("鸿蒙")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByTestId("phone-device-frame")).toHaveAttribute("data-phone-model", "compact");
  // Redundant developer warning wall must NOT clutter the embedded phone view
  expect(screen.queryByText(/仅供离线测试/)).toBeNull();
  expect(screen.queryByText(/在画面上点击或拖动滑动/)).toBeNull();

  fireEvent.click(button("安卓"));
  await screen.findByText("缺少 KVM");
  fireEvent.click(button("iOS"));
  await screen.findByText("需要 Xcode");
  expect(calls()).toEqual(
    ["harmony", "android", "ios"].map((p) => ({ path: "/api/app-lab/" + p, op: "availability" })),
  );

  fireEvent.click(button("关闭应用开发预览"));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
});

test("项目回执到达后自动启动并自动启用触控，点击过程保持旧帧不黑屏闪烁，窗口失焦不销毁实例", async () => {
  let enabled = false;
  let pending = false;
  let fresh = true;
  let seq = 1;
  post.mockImplementation(async (_, path, init) => {
    const body = JSON.parse(init.body);
    if (body.op === "availability") {
      return { available: path.endsWith("/harmony"), platform: "harmony", app: "com.clarvy.ledger", digest: project };
    }
    if (body.op === "enable") {
      enabled = true;
      return { enabled: true };
    }
    if (body.op === "tap") {
      pending = true;
      fresh = false;
      return { pending: true };
    }
    if (body.op === "poll") {
      return {
        stage: "ready",
        seq,
        enabled,
        pending,
        fresh,
        remaining: 600000,
        png: fresh && body.seq !== seq ? "aQ==" : undefined,
      };
    }
    return {};
  });

  const ui = render(view());
  const row = { ...suggestion(), text: "【设备预览：鸿蒙#" + project + "】" };
  ui.rerender(view([row]));

  // Auto-starts immediately without requiring a manual "确认安装并启动" click
  const image = await screen.findByAltText("鸿蒙设备实时画面");
  expect(calls().find((c) => c.op === "start")).toMatchObject({
    path: "/api/app-lab/harmony",
    approvedDigest: project,
    projectDigest: project,
  });

  // Loading first frame triggers auto-enable without needing a manual "启用操作" click
  fireEvent.load(image);
  await waitFor(() => expect(calls().some((c) => c.op === "enable")).toBe(true));
  await waitFor(() => expect(button("返回")).toBeEnabled());

  // Tap sends coordinates and keeps the existing <img> mounted (no black flash!) while pending
  Object.assign(image, {
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ width: 100, height: 200, top: 0, left: 0 }),
  });
  for (const type of ["pointerdown", "pointerup"]) {
    fireEvent(
      image,
      Object.assign(new MouseEvent(type, { bubbles: true, clientX: 50, clientY: 100 }), {
        pointerId: 3,
        isPrimary: true,
      }),
    );
  }
  await waitFor(() =>
    expect(calls().find((c) => c.op === "tap")).toMatchObject({ op: "tap", points: [360, 780] }),
  );
  // Even while pending + fresh=false, the live <img> stays visible on screen (zero flicker)
  expect(screen.getByAltText("鸿蒙设备实时画面")).toBe(image);

  // Brief window blur in embedded mode does NOT kill the booted emulator
  fireEvent(window, new Event("blur"));
  expect(calls().some((c) => c.op === "stop")).toBe(false);
  expect(screen.getByAltText("鸿蒙设备实时画面")).toBe(image);
});

test("支持放大预览且不中断运行中的模拟器，并支持切换不同手机样式", async () => {
  deviceFixture(false, "harmony");
  const ui = render(view());
  ui.rerender(view([{ ...suggestion(), text: "【设备预览：鸿蒙#" + project + "】" }]));

  const image = await screen.findByAltText("鸿蒙设备实时画面");
  fireEvent.load(image);

  const rail = screen.getByTestId("composer-app-preview-rail");
  expect(rail).toHaveAttribute("data-expanded", "false");

  // Click expand -> same <img> remains mounted, zero stop/restart calls
  fireEvent.click(button("放大预览"));
  expect(screen.getByTestId("composer-app-preview-rail")).toHaveAttribute("data-expanded", "true");
  expect(screen.getByAltText("鸿蒙设备实时画面")).toBe(image);
  expect(calls().filter((c) => c.op === "start")).toHaveLength(1);
  expect(calls().some((c) => c.op === "stop")).toBe(false);

  // Esc restores docked rail without stopping emulator
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByTestId("composer-app-preview-rail")).toHaveAttribute("data-expanded", "false");
  expect(calls().some((c) => c.op === "stop")).toBe(false);

  // Switch phone model via header switcher -> updates phone frame attribute without stopping emulator
  fireEvent.pointerDown(button("切换手机样式"), { button: 0, ctrlKey: false });
  const pura = await screen.findByRole("menuitem", { name: /Pura 70 Ultra/ });
  fireEvent.click(pura);
  expect(screen.getByTestId("phone-device-frame")).toHaveAttribute("data-phone-model", "pura70");
  expect(calls().some((c) => c.op === "stop")).toBe(false);
});

test("构建期间切去别的会话再切回来，不会漏弹右栏；关闭后可通过聊天入口一键重新打开", async () => {
  deviceFixture(false, "harmony");
  const before = [{ id: "u0", role: "user", text: "编译鸿蒙", ts: Date.now() - 100 }];
  // 1. User starts on session-a (sets watermark)
  const ui = render(view(before, "session-a"));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();

  // 2. User switches away to session-b while build runs
  ui.rerender(view([{ id: "b1", role: "user", text: "别的事", ts: Date.now() }], "session-b"));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();

  // 3. Build finishes in session-a and syncs from server (_timelineRecord: true), then user switches back
  const finished = [
    ...before,
    {
      id: "a-done",
      role: "assistant",
      text: "【设备预览：鸿蒙#" + project + "】\n构建完成",
      ts: Date.now() + 20,
      _timelineRecord: true,
    },
  ];
  ui.rerender(view(finished, "session-a"));
  await screen.findByAltText("鸿蒙设备实时画面");

  // 4. User closes the rail -> switching away and back should NOT re-pop it automatically
  fireEvent.click(button("关闭应用开发预览"));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
  ui.rerender(view([{ id: "b1", role: "user", text: "别的事", ts: Date.now() }], "session-b"));
  ui.rerender(view(finished, "session-a"));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();

  // 5. Clicking the chat card's reopen button immediately brings the rail back and boots
  openAppDevicePreview({ id: "a-done", platform: "harmony", projectDigest: project });
  await screen.findByAltText("鸿蒙设备实时画面");
});

test("项目探测返回其他包时严格拒绝启动，不自动回落到演示包", async () => {
  post.mockResolvedValue({ available: true, platform: "android", app: "org.demo", digest });
  const ui = render(view());
  ui.rerender(view([suggestion()]));
  await screen.findByText(/当前项目构建尚未就绪/);
  expect(calls().some((c) => c.op === "start")).toBe(false);
  fireEvent.click(button("重新检测"));
  await screen.findByText(/当前项目构建尚未就绪/);
  expect(calls().at(-1).projectDigest).toBe(project);
});

test("CLI 成功回执即时打开右栏；随后的相同回复不重开已关闭面板", async () => {
  deviceFixture(false, "harmony");
  const ui = render(view());
  const row: Row = {
    ...suggestion(),
    role: "tool",
    text: "Bash",
    toolName: "Bash",
    _completed: true,
    error: false,
    inputJson: { command: 'python3 -I -B "$K/native_preview.py" --platform harmony --root "$PROJECT"' },
    output: "CLARVY_PREVIEW_V1 harmony " + project,
  };
  ui.rerender(view([row]));
  await screen.findByAltText("鸿蒙设备实时画面");
  fireEvent.click(button("关闭应用开发预览"));
  ui.rerender(view([row, { ...suggestion(), id: "answer", text: suggestion().text.replace("Android", "鸿蒙") }]));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
});

test("轮询遇到单次瞬态网络波动时自动重连，不误杀正在运行的模拟器", async () => {
  let polls = 0;
  post.mockImplementation(async (_, path, init) => {
    const body = JSON.parse(init.body);
    if (body.op === "availability") {
      return {
        available: path.endsWith("/harmony"),
        platform: "harmony",
        app: "com.clarvy.harmony",
        digest: body.projectDigest ?? project,
        video: false,
      };
    }
    if (body.op === "enable") return { enabled: true };
    if (body.op === "poll") {
      polls += 1;
      if (polls === 2) {
        throw new TypeError("Failed to fetch");
      }
      return {
        stage: "ready",
        seq: 1,
        enabled: true,
        pending: false,
        fresh: true,
        remaining: 600000,
        png: body.seq !== 1 ? "aQ==" : undefined,
      };
    }
    return {};
  });
  const ui = render(view());
  ui.rerender(view([{ ...suggestion(), text: `【设备预览：鸿蒙#${project}】` }]));
  const image = await screen.findByAltText("鸿蒙设备实时画面");
  fireEvent.load(image);
  // Wait for poll #2 (transient failure) and poll #3 (automatic recovery)
  await waitFor(() => expect(polls).toBeGreaterThanOrEqual(3), { timeout: 4000 });
  expect(calls().some((c) => c.op === "stop")).toBe(false);
  expect(screen.getByAltText("鸿蒙设备实时画面")).toBe(image);
});

test("嵌入式 VP8 视频模式切后台标签页不断连，切回后立即补发续期心跳", async () => {
  const draw = vi.fn();
  const close = vi.fn();
  let streamCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const streamBody = new ReadableStream<Uint8Array>({
    start(c) {
      streamCtrl = c;
    },
  });
  let signal!: AbortSignal;
  videoFetch.mockImplementation(async (_auth, _path, init) => {
    signal = init.signal;
    signal.addEventListener("abort", () => streamCtrl.close(), { once: true });
    return new Response(streamBody, { headers: { "Content-Type": "application/octet-stream" } });
  });
  post.mockImplementation(async (_auth, _path, init) => {
    const body = JSON.parse(init.body);
    if (body.op === "availability") return { available: true, video: true };
    return {};
  });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      constructor(data: object) {
        Object.assign(this, data);
      }
    },
  );
  vi.stubGlobal(
    "VideoDecoder",
    class {
      static isConfigSupported = async () => ({ supported: true });
      constructor(
        private init: {
          output: (frame: Pick<VideoFrame, "displayWidth" | "displayHeight" | "timestamp" | "close">) => void;
        },
      ) {}
      configure() {}
      decode(chunk: EncodedVideoChunk) {
        this.init.output({ displayWidth: 540, displayHeight: 1170, timestamp: chunk.timestamp, close });
      }
      close() {}
    },
  );
  const ctx = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D);
  const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState");
  let visState: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visState,
  });
  try {
    const ui = render(view());
    ui.rerender(view([{ ...suggestion(), text: "【设备预览：鸿蒙】" }]));
    await waitFor(() => expect(videoFetch).toHaveBeenCalledTimes(1));
    const pkt = new Uint8Array(23);
    const dv = new DataView(pkt.buffer);
    dv.setUint32(0, 3);
    dv.setUint32(4, 1);
    dv.setUint32(8, 80);
    pkt[16] = 1;
    pkt[17] = 5;
    dv.setUint16(18, 0x4801);
    streamCtrl.enqueue(pkt);
    await waitFor(() => expect(draw).toHaveBeenCalledTimes(1));

    // Switch tab to hidden for >300ms (past playVideo's 250ms timer tick).
    visState = "hidden";
    fireEvent(document, new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 350));
    expect(signal.aborted).toBe(false);
    expect(calls().some((c) => c.op === "stop")).toBe(false);

    // Switch back to visible -> immediately triggers a renew heartbeat.
    visState = "visible";
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(calls().some((c) => c.op === "renew")).toBe(true));
    expect(signal.aborted).toBe(false);
  } finally {
    if (origVis) Object.defineProperty(document, "visibilityState", origVis);
    else Reflect.deleteProperty(document, "visibilityState");
    ctx.mockRestore();
  }
});

test("运行态收起保活秒回、toggle 接口准确同步状态，切换 paneShown 不卸载正在运行的模拟器", async () => {
  deviceFixture(false, "harmony");
  const ui = render(view([], "sess-keep"));
  expect(getAppDevicePreviewOpenState("sess-keep")).toBe(false);

  ui.rerender(view([{ ...suggestion(), text: "【设备预览：鸿蒙#" + project + "】" }], "sess-keep"));
  const image = await screen.findByAltText("鸿蒙设备实时画面");
  fireEvent.load(image);
  expect(getAppDevicePreviewOpenState("sess-keep")).toBe(true);

  // Toggling paneShown switches inline <-> overlay WITHOUT unmounting the running emulator
  ui.rerender(
    view([{ ...suggestion(), text: "【设备预览：鸿蒙#" + project + "】" }], "sess-keep", undefined, undefined, {
      paneShown: true,
    }),
  );
  expect(screen.getByAltText("鸿蒙设备实时画面")).toBe(image);
  expect(calls().some((c) => c.op === "stop")).toBe(false);

  ui.rerender(
    view([{ ...suggestion(), text: "【设备预览：鸿蒙#" + project + "】" }], "sess-keep", undefined, undefined, {
      paneShown: false,
    }),
  );
  expect(screen.getByAltText("鸿蒙设备实时画面")).toBe(image);

  // Clicking close while active folds into keep-alive without stopping the simulator
  fireEvent.click(button("关闭应用开发预览"));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
  expect(getAppDevicePreviewOpenState("sess-keep")).toBe(false);
  expect(calls().some((c) => c.op === "stop")).toBe(false);

  // Calling toggleAppDevicePreview restores the EXACT same mounted <img> instantly!
  toggleAppDevicePreview("sess-keep");
  await waitFor(() => expect(screen.getByTestId("composer-app-preview-rail")).toBeVisible());
  expect(getAppDevicePreviewOpenState("sess-keep")).toBe(true);
  expect(screen.getByAltText("鸿蒙设备实时画面")).toBe(image);
  expect(calls().filter((c) => c.op === "start")).toHaveLength(1);
});

test("新版本就绪展示热更新横幅，点击立即更新带 replace: true 切换新包；拖拽手柄持久化宽度", async () => {
  deviceFixture(false, "harmony");
  const nextSha = "c".repeat(64);
  const firstRow = { ...suggestion(project, Date.now() + 10), text: "【设备预览：鸿蒙#" + project + "】" };
  const secondRow = { ...suggestion(nextSha, Date.now() + 20), text: "【设备预览：鸿蒙#" + nextSha + "】" };

  const ui = render(view([], "sess-hot"));
  ui.rerender(view([firstRow], "sess-hot"));
  const image = await screen.findByAltText("鸿蒙设备实时画面");
  fireEvent.load(image);

  // Drag resize handle left by 60px -> widens rail from 376px to 436px and persists to localStorage
  const handle = screen.getByTestId("app-preview-resize-handle");
  fireEvent.pointerDown(handle, { button: 0, clientX: 500 });
  fireEvent.pointerMove(window, { clientX: 440 });
  fireEvent.pointerUp(window, { clientX: 440 });
  expect(localStorage.getItem("oc:app-preview-width:v1")).toBe("436");

  // Newer build arrives while running old digest -> hot update banner appears
  ui.rerender(view([firstRow, secondRow], "sess-hot"));
  const banner = await screen.findByTestId("app-preview-hot-update-banner");
  expect(banner).toHaveTextContent("新版本已就绪");

  fireEvent.click(button("立即更新"));
  await waitFor(() =>
    expect(
      calls().some(
        (c) => c.op === "start" && c.projectDigest === nextSha && c.replace === true,
      ),
    ).toBe(true),
  );
});

test("演示态展示运行我的项目并优先走 onQuickSend，运行态支持截图附日志发给 AI 修", async () => {
  post.mockImplementation(async (_, path, init) => {
    const body = JSON.parse(init.body);
    if (body.op === "availability") {
      return { available: path.endsWith("/harmony"), platform: "harmony", app: "com.clarvy.demo", digest };
    }
    if (body.op === "enable") return { enabled: true };
    if (body.op === "diagnostics") {
      return { stage: "ready", active: true, logs: ["E/ArkUI: NullPointerException at Index.ets:42"], lastError: "NullPointerException" };
    }
    if (body.op === "poll") {
      return {
        stage: "ready",
        seq: 1,
        enabled: true,
        pending: false,
        fresh: true,
        remaining: 600000,
        png: body.seq !== 1 ? "aQ==" : undefined,
      };
    }
    return {};
  });
  const onQuickSend = vi.fn();
  const onDraft = vi.fn();
  const onSendToAiFix = vi.fn();

  const ui = render(view([], "sess-demo", onDraft, undefined, { onQuickSend, onSendToAiFix }));
  ui.rerender(
    view([{ id: "d1", role: "assistant", text: "【设备预览：鸿蒙】", ts: Date.now() + 10 }], "sess-demo", onDraft, undefined, {
      onQuickSend,
      onSendToAiFix,
    }),
  );
  const image = await screen.findByAltText("鸿蒙设备实时画面");
  fireEvent.load(image);

  expect(screen.getByText("演示体验")).toBeVisible();
  fireEvent.click(button("运行我的项目"));
  expect(onQuickSend).toHaveBeenCalledTimes(1);
  expect(onDraft).not.toHaveBeenCalled();

  fireEvent.click(button("发给 AI 修"));
  await waitFor(() => expect(onSendToAiFix).toHaveBeenCalledTimes(1));
  const payload = onSendToAiFix.mock.calls[0]![0];
  expect(payload.text).toContain("NullPointerException at Index.ets:42");
  expect(payload.screenshotFile).toBeInstanceOf(File);
  expect(payload.screenshotFile?.name).toBe("simulator-screenshot.png");
});
