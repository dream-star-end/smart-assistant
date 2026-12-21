import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ChatLiveContext, type ChatLiveSource } from "../../hooks/chatLiveContext";
import { AppModePreviewRail } from "./AppModePreviewRail";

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
  vi.unstubAllGlobals();
});

type Row = { id: string; role: string; text: string; ts: number };
function view(rows: Row[] = [], activeId = "session", onDraft?: (brief: string) => void, streaming?: Row) {
  const source = {
    getMessages: () => rows,
    getSession: () => ({ _streamingAssistant: streaming }),
  } as unknown as ChatLiveSource;
  return (
    <ChatLiveContext.Provider value={{ source, activeId, demo: false }}>
      <AppModePreviewRail onDraft={onDraft} />
    </ChatLiveContext.Provider>
  );
}
const button = (name: string) => screen.getByRole("button", { name });
const calls = () => post.mock.calls.map(([, path, init]) => ({ path, ...JSON.parse(init.body) }));
const digest = "a".repeat(64);
const project = "b".repeat(64);

function androidFixture(video = false, platform = "android") {
  post.mockImplementation(async (_, path, init) => {
    const { op, projectDigest } = JSON.parse(init.body);
    if (op === "availability") {
      return {
        available: path.endsWith("/" + platform),
        platform,
        app: "org.test.app",
        digest: projectDigest ?? digest,
        video,
      };
    }
    if (op === "poll") {
      return { stage: "ready", seq: 1, enabled: false, fresh: true, remaining: 600000, png: "aQ==" };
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

test("默认不拉起模拟器面板也不探测路由；仅在 Agent 新回复触发后拉起，关闭即释放", async () => {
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
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText(/可手动启动，或先授权测试包/)).toBeNull();
  expect(button("鸿蒙")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(button("安卓"));
  await screen.findByText("缺少 KVM");
  fireEvent.click(button("iOS"));
  await screen.findByText("需要 Xcode");
  expect(button("启动模拟器")).toBeDisabled();
  expect(document.querySelector("img,video,canvas")).toBeNull();
  expect(calls()).toEqual(
    ["harmony", "android", "ios"].map((p) => ({ path: "/api/app-lab/" + p, op: "availability" })),
  );

  fireEvent.click(button("关闭应用开发预览"));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
});

test.each(["android", "ios"])(
  "%s Agent 新回复按需拉起并默认授权直接按核准摘要启动，读帧后启控，失焦释放",
  async (platform) => {
    let enabled = false;
    post.mockImplementation(async (_, path, init) => {
      const { op, seq } = JSON.parse(init.body);
      if (op === "availability") {
        return { available: path.endsWith(platform), platform, app: "org.test.app", digest };
      }
      if (op === "enable" || op === "disable") enabled = op === "enable";
      if (op === "poll") {
        return { stage: "ready", seq: 1, enabled, fresh: true, remaining: 600000, png: seq ? undefined : "aQ==" };
      }
      return {};
    });
    const label = platform === "ios" ? "iOS" : "Android";
    const ui = render(view());
    expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
    const row = { role: "user", text: "【设备预览：" + label + "】", ts: Date.now() + 5, id: "m1" };
    ui.rerender(view([row]));
    ui.rerender(view([{ ...row, id: "old", role: "assistant", ts: 1 }]));
    expect(calls()).toHaveLength(0);
    ui.rerender(view([{ ...row, id: "m2", role: "assistant", ts: Date.now() + 10 }]));
    const image = await screen.findByAltText(label + "设备实时画面");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/允许在空白模拟器安装/)).toBeNull();
    expect(calls().find((c) => c.op === "start")).toMatchObject({
      path: "/api/app-lab/" + platform,
      approvedDigest: digest,
    });
    expect(button("启用操作")).toBeDisabled();
    fireEvent.load(image);
    fireEvent.click(button("启用操作"));
    await waitFor(() => expect(button("切回只读")).toBeEnabled());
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
    expect(calls().at(-1)).toMatchObject({
      op: "tap",
      points: platform === "ios" ? [195, 422] : [360, 780],
    });
    fireEvent(window, new Event("blur"));
    expect(calls().at(-1)).toMatchObject({ op: "stop", path: "/api/app-lab/" + platform });
    expect(screen.queryByAltText(label + "设备实时画面")).toBeNull();
    expect(calls().filter((c) => c.op === "start")).toHaveLength(1);
  },
);

test.each(["ios", "android", "harmony"])(
  "%s 视频只向所选平台订阅；项目需先确认，切换即释放且新平台不自动启动",
  async (platform) => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("EncodedVideoChunk", class {});
    vi.stubGlobal(
      "VideoDecoder",
      class {
        static isConfigSupported = async () => ({ supported: true });
      },
    );
    if (platform !== "ios") androidFixture(true, platform);
    else {
      post.mockImplementation(async (_, path) => ({
        available: true,
        video: true,
        platform: path.split("/").at(-1),
        app: "org.test.app",
        digest,
      }));
    }
    videoFetch.mockImplementation(
      async (_auth, _path, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("closed")), { once: true });
        }),
    );
    const ui = render(view());
    if (platform !== "ios") {
      const row = suggestion();
      ui.rerender(view([{ ...row, text: platform === "android" ? row.text : row.text.replace("Android", "鸿蒙") }]));
      await screen.findByText(project);
      expect(videoFetch).not.toHaveBeenCalled();
      expect(calls()).toEqual([{ op: "availability", path: "/api/app-lab/" + platform, projectDigest: project }]);
      fireEvent.click(button("确认安装并启动"));
    } else {
      ui.rerender(view([{ id: "m-ios", role: "assistant", text: "【设备预览：iOS】", ts: Date.now() + 10 }]));
    }
    await waitFor(() => expect(videoFetch).toHaveBeenCalledTimes(1));
    const [, path, init] = videoFetch.mock.calls[0];
    expect(path).toBe("/api/app-lab/" + platform);
    if (platform !== "ios") {
      expect(calls().at(-1)).toMatchObject({ op: "video", approvedDigest: project, projectDigest: project });
    }
    expect(JSON.parse(init.body)).toEqual({ op: "watch", id: calls().at(-1).id });
    fireEvent.click(button(platform !== "ios" ? "iOS" : "安卓"));
    expect(init.signal.aborted).toBe(true);
    expect(calls().filter((c) => c.op === "stop").map((c) => c.path)).toEqual(["/api/app-lab/" + platform]);
    expect(screen.queryByRole("checkbox")).toBeNull();
    if (platform === "ios") {
      await screen.findByText(digest);
      expect(videoFetch).toHaveBeenCalledTimes(1);
      expect(button("启动模拟器")).toBeEnabled();
      fireEvent.click(button("启动模拟器"));
      await waitFor(() => expect(videoFetch).toHaveBeenCalledTimes(2));
      expect(videoFetch.mock.calls[1][1]).toBe("/api/app-lab/android");
    } else {
      await screen.findByText("尚未配置iOS模拟器节点。");
    }
  },
);

test("构建只填写指令；挂载已有回复、用户文本、未完成的首行及错误摘要均不能拉起或选包", async () => {
  androidFixture();
  const draft = vi.fn();
  const existing = suggestion(project, Date.now());
  const ui = render(view([existing], "session", draft));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();

  // 先用一条无效格式或未流完首行验证不会拉起
  const row = { ...suggestion(), id: "new" };
  ui.rerender(view([existing, { ...row, role: "user" }], "session", draft));
  for (const text of [
    row.text.slice(0, -2),
    row.text + "x",
    row.text.replace("Android", "iOS"),
    row.text.toUpperCase(),
    row.text.replace(project, project.slice(1)),
    " " + row.text,
  ]) {
    ui.rerender(view([existing, { ...row, text }], "session", draft));
  }
  ui.rerender(view([existing, row], "session", draft, row));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
  expect(calls()).toHaveLength(0);

  // 首行换行完成后按需拉起并绑定当前项目测试包
  ui.rerender(view([existing, { ...row, text: row.text + "\r\n构建完成。" }], "session", draft, row));
  await screen.findByText(project);
  expect(calls().some((c) => c.op === "start")).toBe(false);
  fireEvent.click(button("确认安装并启动"));
  await screen.findByAltText("Android设备实时画面");
  expect(calls().find((c) => c.op === "availability")).toEqual({
    op: "availability",
    path: "/api/app-lab/android",
    projectDigest: project,
  });
  fireEvent.click(button("结束并释放"));
  fireEvent.click(button("构建当前项目"));
  expect(draft).toHaveBeenCalledWith(expect.stringContaining("Android"));
});

test("项目启动绑定双摘要；运行时不抢占，新包等释放后重新确认", async () => {
  androidFixture();
  const ui = render(view());
  ui.rerender(view([suggestion()]));
  await screen.findByText(project);
  expect(calls().some((c) => c.op === "start")).toBe(false);
  fireEvent.click(button("确认安装并启动"));
  await screen.findByAltText("Android设备实时画面");
  expect(calls().find((c) => c.op === "start")).toMatchObject({
    approvedDigest: project,
    projectDigest: project,
  });
  expect(calls().at(-1).op).toBe("poll");
  const next = "c".repeat(64);
  ui.rerender(view([suggestion(), suggestion(next, Date.now() + 20)]));
  await screen.findByText(/有新构建/);
  expect(calls().some((c) => c.op === "stop" || c.projectDigest === next)).toBe(false);
  fireEvent.click(button("结束并释放"));
  await screen.findByText(next);
  expect(calls().slice(-2)).toEqual([
    { op: "stop", path: "/api/app-lab/android", id: calls().find((c) => c.op === "start").id },
    { op: "availability", path: "/api/app-lab/android", projectDigest: next },
  ]);
  expect(calls().filter((c) => c.op === "start")).toHaveLength(1);
  fireEvent.click(button("确认安装并启动"));
  await waitFor(() =>
    expect(calls().filter((c) => c.op === "start").at(-1)).toMatchObject({
      approvedDigest: next,
      projectDigest: next,
    }),
  );
});

test("项目探测返回其他包时拒绝启动，不自动回落到演示包；手动返回演示包后可启动", async () => {
  post.mockResolvedValue({ available: true, platform: "android", app: "org.demo", digest });
  const ui = render(view());
  ui.rerender(view([suggestion()]));
  await screen.findByText(/当前项目测试包未就绪/);
  expect(screen.queryByText(digest)).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(button("启动模拟器")).toBeDisabled();
  expect(calls().some((c) => c.op === "start")).toBe(false);
  fireEvent.click(button("重新检测"));
  await screen.findByText(/当前项目测试包未就绪/);
  expect(calls().at(-1).projectDigest).toBe(project);
  fireEvent.click(button("返回演示包"));
  await screen.findByText(digest);
  expect(calls().at(-1)).toEqual({ op: "availability", path: "/api/app-lab/android" });
  expect(button("启动模拟器")).toBeEnabled();
});

test("伴随工具消息的新预览触发可拉起；关闭运行中面板会释放设备，后续普通回复不误重开", async () => {
  post.mockImplementation(async (_, _path, init) => {
    const { op } = JSON.parse(init.body);
    if (op === "availability") return { available: true };
    if (op === "poll") {
      return { stage: "ready", seq: 1, enabled: false, fresh: true, remaining: 600000, png: "aQ==" };
    }
    return {};
  });
  const base = Date.now() + 10;
  const ui = render(view());
  const previewMsg = { id: "m-hm", role: "assistant", text: "【设备预览：鸿蒙】\n请查看首页", ts: base };
  const toolRow = { id: "t-1", role: "tool", text: "", ts: base + 1 };
  ui.rerender(view([previewMsg, toolRow]));
  await screen.findByAltText("鸿蒙设备实时画面");
  fireEvent.click(button("关闭应用开发预览"));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
  expect(calls().at(-1)).toMatchObject({ op: "stop", path: "/api/app-lab/harmony" });

  ui.rerender(view([previewMsg, toolRow, { id: "u-next", role: "user", text: "改一下配色", ts: base + 2 }]));
  ui.rerender(
    view([
      previewMsg,
      toolRow,
      { id: "u-next", role: "user", text: "改一下配色", ts: base + 2 },
      { id: "a-next", role: "assistant", text: "已调整配色。", ts: base + 3 },
    ]),
  );
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
});

test("同条回复双平台，各自保留构建版本；换会话释放并丢弃审批", async () => {
  post.mockImplementation(async (_, path, init) => {
    const { op, projectDigest } = JSON.parse(init.body);
    const platform = path.split("/").at(-1);
    if (op === "availability") return { available: true, platform, app: "org.demo." + platform, digest: projectDigest };
    if (op === "poll") return { stage: "ready", seq: 1, fresh: true, remaining: 600000, png: "aQ==" };
    return {};
  });
  const draft = vi.fn();
  const ui = render(view());
  const row = { ...suggestion(), text: "两端已构建。\n【设备预览：鸿蒙#" + digest + "】\n" + suggestion().text };
  ui.rerender(view([row], "session", draft));
  await screen.findByText(digest);
  expect(screen.getByText(/org.demo.harmony/)).toBeVisible();
  fireEvent.click(button("构建当前项目"));
  expect(draft).toHaveBeenCalledWith(expect.stringContaining("鸿蒙"));
  fireEvent.click(button("安卓"));
  await screen.findByText(project);
  fireEvent.click(button("鸿蒙"));
  await screen.findByText(digest);
  expect(calls().map((c) => c.projectDigest)).toEqual([digest, project, digest]);
  fireEvent.click(button("确认安装并启动"));
  await screen.findByAltText("鸿蒙设备实时画面");
  expect(calls().find((c) => c.op === "start")).toMatchObject({
    path: "/api/app-lab/harmony", projectDigest: digest, approvedDigest: digest,
  });
  expect(button("启用操作")).toBeDisabled();
  ui.rerender(view([row], "other"));
  expect(calls().at(-1)).toMatchObject({ op: "stop", path: "/api/app-lab/harmony" });
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
});

test("CLI 成功回执即时打开右栏；随后的相同回复不重开已关闭面板", async () => {
  androidFixture(false, "harmony");
  const ui = render(view());
  const row = {
    ...suggestion(), role: "tool", text: "Bash", toolName: "Bash", _completed: true, error: false,
    inputJson: { command: 'python3 -I -B "$K/native_preview.py" --platform harmony --root "$PROJECT"' },
    output: "CLARVY_PREVIEW_V1 harmony " + project,
  };
  ui.rerender(view([row]));
  await screen.findByText(project);
  expect(calls()).toEqual([{ path: "/api/app-lab/harmony", op: "availability", projectDigest: project }]);
  fireEvent.click(button("关闭应用开发预览"));
  ui.rerender(view([row, { ...suggestion(), id: "answer", text: suggestion().text.replace("Android", "鸿蒙") }]));
  expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();
});
