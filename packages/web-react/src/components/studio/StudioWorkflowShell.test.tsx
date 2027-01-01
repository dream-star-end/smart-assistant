// OCV5-1378 Integration test for StudioWorkflowShell + StudioDirectorLive SSE + Studio IUI action bridge.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";

vi.mock("../../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api")>();
  return {
    ...actual,
    callWithRefresh: async (_auth: unknown, call: (token: string) => Promise<Response>) => call("token"),
    bearerHeaders: (_token: string, json?: boolean) => ({
      Authorization: "Bearer token",
      ...(json ? { "content-type": "application/json" } : {}),
    }),
    assertAuthResponseCurrent: () => {},
  };
});

import "../../appLazyViews";
import { loadBeforeAll } from "../../test/moduleLoad";
import { MessageList } from "../../hooks/sharedRenderers";
import { prefetchMarkdownImpl } from "../Markdown";
import type { ProvidersView, StudioProjectView } from "../../lib/studio/types";
import { StudioWorkspace } from "./StudioWorkspace";

loadBeforeAll(prefetchMarkdownImpl);
loadBeforeAll(MessageList.preload);
loadBeforeAll(() => import("../iui/IuiBlock"));
loadBeforeAll(async () => (await import("../chat/lazyProcessStages")).preloadProcessStages());

const PROJ_ID = "11111111-2222-4333-8444-555555555555";
const NODE_P = "aaaaaaaa-1111-4111-8111-111111111111";
const NODE_IMG = "bbbbbbbb-2222-4222-8222-222222222222";

const PROVIDERS: ProvidersView = {
  kinds: [
    {
      kind: "image",
      state: "ready",
      providers: [
        {
          id: "gpt-image",
          label: "GPT Image",
          state: "ready",
          models: [{ id: "gpt-image-2", label: "GPT Image 2", ops: ["image.generate"], isDefault: true }],
        },
      ],
    },
    { kind: "video", state: "offline", providers: [{ id: "muse-video", label: "Muse", state: "offline", models: [] }] },
    { kind: "voice", state: "ready", providers: [] },
    { kind: "music", state: "ready", providers: [] },
  ],
};

function makeWorkflowView(): StudioProjectView {
  return {
    project: {
      id: PROJ_ID,
      title: "赛博霓虹广告",
      brief: "30 秒赛博朋克短片",
      status: "draft",
      autonomy: "confirm",
      aspect: "16:9",
      fps: 24,
      targetSec: 30,
      budgetCredits: "2000",
      spentCredits: "120",
      reservedCredits: "0",
      settings: {},
      rev: 1,
      createdAt: "2026-12-18T00:00:00Z",
      updatedAt: "2026-12-18T00:00:00Z",
    },
    shots: [],
    lines: [],
    assets: [],
    takes: [],
    events: [],
    workflow: {
      nodes: [
        {
          id: NODE_P,
          projectId: PROJ_ID,
          kind: "source_prompt",
          label: "主视觉提示词",
          position: { x: 40, y: 80 },
          config: { text: "雨夜赛博街角霓虹倒影" },
          status: "succeeded",
          stale: false,
          activeTakeId: null,
          outputData: { text: "雨夜赛博街角霓虹倒影" },
          lastError: null,
          progress: 100,
          progressLabel: "",
          groupId: null,
          createdAt: "2026-12-18T00:00:00Z",
          updatedAt: "2026-12-18T00:00:00Z",
        },
        {
          id: NODE_IMG,
          projectId: PROJ_ID,
          kind: "gen_image",
          label: "首帧画面",
          position: { x: 420, y: 80 },
          config: { prompt: "", aspect: "16:9", provider: "gpt-image", model: "gpt-image-2" },
          status: "idle",
          stale: false,
          activeTakeId: null,
          outputData: null,
          lastError: null,
          progress: 0,
          progressLabel: "",
          groupId: null,
          createdAt: "2026-12-18T00:00:00Z",
          updatedAt: "2026-12-18T00:00:00Z",
        },
      ],
      edges: [
        {
          id: "eeeeeeee-3333-4333-8333-333333333333",
          projectId: PROJ_ID,
          sourceNodeId: NODE_P,
          sourcePort: "text",
          targetNodeId: NODE_IMG,
          targetPort: "text",
        },
      ],
      timeline: { clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" },
      directorTurns: [],
    },
    workflowTemplates: { builtins: [], mine: [] },
  };
}

function sseResponse(events: Array<{ type: string; [k: string]: unknown }>): Response {
  const encoder = new TextEncoder();
  const payload = events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

describe("StudioWorkflowShell + StudioDirectorLive (OCV5-1378)", () => {
  const auth = createMemoryAuthSession(() => {}, "token");
  let patchCalls: unknown[];

  beforeEach(async () => {
    patchCalls = [];
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 1280, 760),
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("works surface shows the pending plan and price without running draft nodes", async () => {
    const view = makeWorkflowView();
    view.project.status = "awaiting_user";
    view.project.settings = { awaitingReason: "approve_plan", estimateCredits: "456" };
    view.shots = [{ id: "shot", ordinal: 0, spec: { title: "看向窗外", durationSec: 4 }, status: "planned", activeTakeId: null }];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(view)));
    render(<StudioWorkspace auth={auth} projectId={PROJ_ID} view={view} page="board" film providers={PROVIDERS}
      navigate={vi.fn()} onEdit={vi.fn()} onProject={vi.fn()} onCycleTheme={vi.fn()} dark={false}
      reload={async () => {}} refresh={vi.fn()} />);
    expect(screen.getByRole("region", { name: "作品预览" })).toBeVisible();
    expect(screen.queryByTestId("studio-canvas")).toBeNull();
    expect(screen.queryByText(/运行待更新/)).toBeNull();
    expect(screen.getByText("预估 456 积分")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "看分镜与预估" }));
    const dialog = screen.getByRole("dialog", { name: "分镜与预估" });
    const approve = within(dialog).getByRole("button", { name: "确认方案，继续生成" });
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/approve"))).toBe(false);
    fireEvent.click(approve);
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/approve"))).toHaveLength(1));
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/workflow/run"))).toBe(false);
  });

  test("OCV5-1764: progress distinguishes queued work, settled cost and reservations; preview follows only the selected version", async () => {
    const view = makeWorkflowView();
    const graph = view.workflow!;
    const [prompt, image] = graph.nodes;
    view.project.reservedCredits = "35";
    graph.nodes = [
      prompt,
      { ...image, status: "succeeded", activeTakeId: "picked" },
      { ...image, id: "wait", label: "第二帧", status: "queued", progress: 80, progressLabel: "等待服务窗口", activeTakeId: "old" },
      { ...image, id: "run", label: "第三帧", status: "running", progress: 45, progressLabel: "正在生成图像" },
      { ...image, id: "outdated", label: "旧构图", status: "succeeded", stale: true, activeTakeId: "stale" },
    ];
    const take = {
      id: "picked", ownerKind: "bible" as const, ownerId: image.id, version: 2, provider: "gpt-image",
      model: "gpt-image-2", op: "image.generate", status: "succeeded" as const, costCredits: "15",
      blobSha: "picked-sha", qa: null, errorCode: null,
      createdAt: "2026-12-18T00:00:00Z", finishedAt: "2026-12-18T00:01:14Z",
    };
    view.takes = [
      { ...take, id: "newer", version: 3, blobSha: "newer-sha" },
      { ...take, id: "old", ownerId: "wait", blobSha: "old-sha" },
      { ...take, id: "stale", ownerId: "outdated", blobSha: "stale-sha" },
      { ...take, id: "busy", ownerId: "run", status: "running", blobSha: null, costCredits: "90",
        createdAt: new Date(Date.now() - 10000).toISOString(), finishedAt: null },
      take,
    ];
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") calls.push(url);
      if (url.endsWith("/ticket")) return Response.json({ url: "/preview/selected", expiresInSeconds: 900 });
      return Response.json(view);
    }));
    const workspace = (v: StudioProjectView) => (
      <StudioWorkspace auth={auth} projectId={PROJ_ID} view={v} page="board" film providers={PROVIDERS}
        navigate={vi.fn()} onEdit={vi.fn()} onProject={vi.fn()} onCycleTheme={vi.fn()} dark={false}
        reload={async () => {}} refresh={vi.fn()} />
    );
    const { rerender } = render(workspace(view));
    const bar = screen.getByRole("progressbar", { name: "已完成制作步骤" });
    expect(bar).toHaveAttribute("aria-valuemax", "4");
    expect(bar).toHaveAttribute("aria-valuenow", "1");
    fireEvent.click(screen.getByRole("button", { name: "进度与预览" }));
    const details = within(screen.getByRole("dialog", { name: "制作进度与预览" }));
    expect(details.getByText("项目已用 120 积分")).toBeVisible();
    expect(details.getByText("预留 35 积分")).toBeVisible();
    expect(details.getByText("15 积分")).toBeVisible();
    expect(details.queryByText("90 积分")).toBeNull();
    expect(details.getByText("耗时 1:14")).toBeVisible();
    expect(details.getByText(/^已等 0:1/)).toBeVisible();
    expect(details.getByText("进行中 45%")).toBeVisible();
    expect(details.getByText("等待服务窗口")).toBeVisible();
    expect(details.queryByText(/80%/)).toBeNull();
    expect(details.getAllByRole("button", { name: /^预览/ })).toHaveLength(1);
    expect(calls).toEqual([]);
    fireEvent.click(details.getByRole("button", { name: "预览 首帧画面 v2" }));
    expect(await details.findByRole("img", { name: "首帧画面" })).toHaveAttribute("src", "/preview/selected");
    expect(calls).toEqual(["/api/studio/blobs/picked-sha/ticket"]);
    rerender(workspace({ ...view, project: { ...view.project, reservedCredits: "0", spentCredits: "135" },
      workflow: { ...graph, nodes: graph.nodes.map(n => n.id === image.id ? { ...n, status: "running" } : n) } }));
    await waitFor(() => expect(details.queryByRole("img")).toBeNull());
    expect(details.queryByText(/预留/)).toBeNull();
    expect(details.getByText("项目已用 135 积分")).toBeVisible();
    expect(calls).toHaveLength(1);
  });

  test("OCV5-1764: opens only playable outputs; switching to audio releases the video", async () => {
    const view = makeWorkflowView();
    const graph = view.workflow!;
    const source = graph.nodes[1];
    graph.nodes = [
      { ...source, kind: "gen_video", id: "scene", label: "海面", status: "succeeded", activeTakeId: "video" },
      { ...source, kind: "gen_tts", id: "voice", label: "旁白", status: "succeeded", activeTakeId: "audio" },
      { ...source, id: "missing", label: "缺文件", status: "succeeded", activeTakeId: "empty" },
      { ...source, kind: "compose_cut", id: "cut", label: "合成", status: "succeeded", activeTakeId: "archive" },
    ];
    graph.edges = [];
    const take = {
      id: "video", ownerKind: "bible" as const, ownerId: "scene", version: 1, provider: "flow",
      model: "video", op: "video.from_image", status: "succeeded" as const, costCredits: "0",
      blobSha: "video-result", qa: null, errorCode: null, createdAt: "", finishedAt: null,
    };
    view.takes = [
      take,
      { ...take, id: "audio", ownerId: "voice", op: "voice.tts", blobSha: "voice-result" },
      { ...take, id: "empty", ownerId: "missing", blobSha: null },
      { ...take, id: "archive", ownerKind: "final", ownerId: "cut", blobSha: "archived-result",
        final: { detached: true, variant: null, variantKey: null, credits: null, srtSha: null } },
    ];
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      Response.json(url.endsWith("/ticket") ? { url: `/ticket${url}`, expiresInSeconds: 900 } : view)));
    render(<StudioWorkspace auth={auth} projectId={PROJ_ID} view={view} page="board" film providers={PROVIDERS}
      navigate={vi.fn()} onEdit={vi.fn()} onProject={vi.fn()} onCycleTheme={vi.fn()} dark={false}
      reload={async () => {}} refresh={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "进度与预览" }));
    const dialog = screen.getByRole("dialog", { name: "制作进度与预览" });
    const details = within(dialog);
    expect(details.getAllByRole("button", { name: /^预览/ })).toHaveLength(2);
    expect(details.queryByText(/^耗时 \d/)).toBeNull();
    fireEvent.click(details.getByRole("button", { name: "预览 海面 v1" }));
    expect(await details.findByLabelText("海面")).toHaveAttribute("playsinline");
    fireEvent.click(details.getByRole("button", { name: "预览 旁白 v1" }));
    expect(await details.findByLabelText("旁白")).toHaveAttribute("controls");
    expect(dialog.querySelector("video")).toBeNull();
    expect(dialog.querySelector("audio")).toHaveAttribute("src", "/ticket/api/studio/blobs/voice-result/ticket");
    fireEvent.click(details.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog", { name: "制作进度与预览" })).toBeNull();
  });

  test("T25: closing the works entry keeps the project on its canvas; reopening never starts a job", () => {
    const view = makeWorkflowView();
    const props = {
      auth, projectId: PROJ_ID, view, page: "board" as const, film: true,
      navigate: vi.fn(), onEdit: vi.fn(), onProject: vi.fn(), onCycleTheme: vi.fn(), dark: false,
      reload: async () => {}, refresh: vi.fn(),
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(view)));
    const { rerender } = render(<StudioWorkspace {...props} providers={PROVIDERS} />);
    expect(screen.getByRole("region", { name: "作品预览" })).toBeVisible();
    rerender(<StudioWorkspace {...props} providers={{ ...PROVIDERS, filmFeatures: { works: false } }} />);
    expect(screen.getByTestId("studio-canvas")).toBeVisible();
    expect(screen.queryByRole("button", { name: "作品" })).toBeNull();
    rerender(<StudioWorkspace {...props} providers={PROVIDERS} />);
    expect(screen.getByRole("region", { name: "作品预览" })).toBeVisible();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/workflow/run"))).toBe(false);
  });

  test("T05: first direct render of an unedited branch never receives the other branch's revision", async () => {
    const view = makeWorkflowView();
    const graph = view.workflow!;
    const other = "dddddddd-1111-4111-8111-111111111111";
    graph.nodes = [
      { ...graph.nodes[0]!, kind: "gen_video", config: { durationSec: 5 } },
      { ...graph.nodes[1]!, kind: "compose_cut", config: {} },
      { ...graph.nodes[1]!, id: other, kind: "compose_cut", config: {} },
    ];
    graph.edges = [{ ...graph.edges[0]!, sourcePort: "video", targetPort: "video" }];
    graph.timeline = { ...graph.timeline, composeNodeId: other, revisionId: "cccccccc-1111-4111-8111-111111111111" };
    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "PATCH" || url.endsWith("/workflow/run")) {
        calls.push(JSON.parse(String(init?.body)));
        return Response.json(init?.method === "PATCH" ? { ...graph, staleNodeIds: [] } :
          { runId: "first", queuedNodeIds: [NODE_IMG], immediateNodeIds: [] });
      }
      return Response.json(view);
    }));
    render(<StudioWorkspace auth={auth} projectId={PROJ_ID} view={view} page="final" providers={PROVIDERS}
      navigate={vi.fn()} onEdit={vi.fn()} onProject={vi.fn()} onCycleTheme={vi.fn()} dark={false}
      reload={async () => {}} refresh={vi.fn()} />);
    fireEvent.change(screen.getByRole("combobox", { name: "成片分支" }), { target: { value: NODE_IMG } });
    fireEvent.click(await screen.findByTestId("final-export"));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]).not.toHaveProperty("timeline");
    expect(calls[0]).toHaveProperty("expectedRevisionId", graph.timeline.revisionId);
    expect(calls[1]).toMatchObject({ nodeId: NODE_IMG, expectedRevisionId: null });
  });

  test("精剪按保存回执中的新版本导出，断线后查回执不重提", async () => {
    const view = makeWorkflowView();
    const graph = view.workflow!;
    const previous = "10101010-1111-4111-8111-111111111111";
    const next = "20202020-2222-4222-8222-222222222222";
    graph.nodes = [
      { ...graph.nodes[0]!, kind: "gen_video", config: { durationSec: 5 } },
      { ...graph.nodes[1]!, kind: "compose_cut", config: { resolution: "1080p" } },
    ];
    graph.edges = [{ ...graph.edges[0]!, targetPort: "video", sourcePort: "video" }];
    graph.timeline = { ...graph.timeline, composeNodeId: NODE_IMG, revisionId: previous };
    const runs: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/workflow") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        patchCalls.push(body);
        return Response.json({ ...graph, timeline: { ...body.timeline, revisionId: next }, staleNodeIds: [] });
      }
      if (url.endsWith("/workflow/run") || url.endsWith("/workflow/receipt")) {
        const body = JSON.parse(String(init?.body));
        runs.push(body);
        if (url.endsWith("/workflow/run")) throw new TypeError("connection lost");
        expect(body.receiptOnly).toBe(true);
        return Response.json({ runId: "accepted", queuedNodeIds: [NODE_IMG], immediateNodeIds: [] });
      }
      return Response.json(view);
    }));
    render(<StudioWorkspace auth={auth} projectId={PROJ_ID} view={view} page="timeline" providers={PROVIDERS}
      navigate={vi.fn()} onEdit={vi.fn()} onProject={vi.fn()} onCycleTheme={vi.fn()} dark={false}
      reload={async () => {}} refresh={vi.fn()} />);
    fireEvent.click(screen.getByText("合成导出成片"));
    const check = await screen.findByRole("button", { name: "查回执" });
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]).toMatchObject({ expectedRevisionId: previous });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ nodeId: NODE_IMG, expectedRevisionId: next, operationId: expect.any(String) });
    fireEvent.click(check);
    await waitFor(() => expect(screen.queryByRole("button", { name: "查回执" })).toBeNull());
    expect(runs).toEqual([runs[0], { ...runs[0], receiptOnly: true }]);
    expect(patchCalls).toHaveLength(1);
  });

  test("leaving a dirty cut for the legacy storyboard or ordinary film view requires consent", () => {
    const view = makeWorkflowView();
    view.shots = [{ id: "shot", ordinal: 0, spec: { title: "看向窗外" }, status: "planned", activeTakeId: null }];
    render(<StudioWorkspace auth={auth} projectId={PROJ_ID} view={view} page="timeline" providers={PROVIDERS}
      navigate={vi.fn()} onEdit={vi.fn()} onProject={vi.fn()} onCycleTheme={vi.fn()} dark={false}
      reload={async () => {}} refresh={vi.fn()} />);
    fireEvent.click(within(screen.getByTestId("studio-timeline-editor")).getByRole("button", { name: "720p" }));
    fireEvent.click(screen.getByTitle("切换到旧版分镜看板视图"));
    const modal = screen.getByRole("dialog", { name: "放弃未保存的剪辑？" });
    fireEvent.click(within(modal).getByRole("button", { name: "继续编辑" }));
    expect(screen.getByRole("button", { name: "720p" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "作品" }));
    expect(screen.getByRole("dialog", { name: "放弃未保存的剪辑？" })).toBeVisible();
  });

  test("OCV5-1581: attach an image and a script, remove a failed file, preview nodes before graph commit", async () => {
    const view = makeWorkflowView();
    view.workflow!.nodes = [];
    view.workflow!.edges = [];
    const payloads: Array<{ text: string; references: Array<Record<string, unknown>> }> = [];
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const feed = (type: string, data: object) => stream.enqueue(
      new TextEncoder().encode("event: " + type + "\ndata: " + JSON.stringify(data) + "\n\n"),
    );
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/uploads")) return Response.json({ asset: { id: "img1", name: "海岸.png", blobSha: "photo" } });
      if (path.endsWith("/ticket")) return Response.json({ url: "/photo", expiresInSeconds: 900 });
      if (path.endsWith("/director/stream")) {
        payloads.push(JSON.parse(String(init?.body)));
        return new Response(new ReadableStream({ start(c) { stream = c; } }));
      }
      return Response.json({ ok: true });
    }));
    render(<StudioWorkspace auth={auth} projectId={PROJ_ID} view={view} page="board" providers={PROVIDERS}
      navigate={vi.fn()} onEdit={vi.fn()} onProject={vi.fn()} onCycleTheme={vi.fn()} dark={false}
      reload={async () => {}} refresh={vi.fn()} />);
    const composer = screen.getByLabelText("导演指令");
    const send = screen.getByLabelText("发送给导演");
    const script = new File(["海浪缓缓涌来"], "镜头.md", { type: "text/markdown" });
    const pic = new File(["PNG"], "海岸.png", { type: "image/png" });
    fireEvent.change(composer, { target: { value: "参考图片和剧本" } });
    fireEvent.paste(composer, { clipboardData: { files: [pic] } });
    fireEvent.change(screen.getByLabelText("导演附件"), { target: { files: [script] } });
    fireEvent.drop(screen.getByTestId("studio-director-live"), {
      dataTransfer: { files: [new File(["?"], "错误.zip", { type: "application/zip" })] },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("不支持该格式");
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByLabelText("移除附件 错误.zip"));
    await waitFor(() => expect(send).toBeEnabled());
    expect(screen.getByText("镜头.md")).toBeVisible();
    fireEvent.click(send);
    await waitFor(() => expect(payloads).toHaveLength(1));
    expect(payloads[0]?.references).toMatchObject([
      { kind: "image", label: "海岸.png", assetId: "img1" },
      { kind: "document", label: "镜头.md", documentText: "海浪缓缓涌来" },
    ]);
    expect(JSON.stringify(payloads[0])).not.toContain("blobSha");
    feed("turn_start", { userTurnId: "user", assistantTurnId: "bot", model: "director" });
    feed("graph_preview", { previewId: "p1", stage: "begin" });
    const draft = { kind: "source_prompt", label: "远景", id: "draft1", position: { x: 40, y: 60 } };
    feed("graph_preview", { previewId: "p1", stage: "node", node: draft });
    expect(await screen.findByTestId("workflow-draft-node")).toHaveTextContent("远景");
    expect(document.querySelectorAll(".wf-node")).toHaveLength(0);
    expect(screen.queryByText("开始搭建你的 AI 创作工作流")).toBeNull();
    feed("graph_preview", { previewId: "p1", stage: "node", node: { ...draft, id: "draft2", label: "特写" } });
    await waitFor(() => expect(screen.getAllByTestId("workflow-draft-node")).toHaveLength(2));
    feed("graph_updated", { nodes: makeWorkflowView().workflow!.nodes, edges: makeWorkflowView().workflow!.edges });
    feed("graph_preview", { previewId: "p1", stage: "end" });
    feed("turn_done", { status: "done", steps: [], text: "完成", costCredits: "0" });
    stream.close();
    await waitFor(() => expect(document.querySelectorAll(".wf-node")).toHaveLength(2));
    expect(screen.queryByTestId("workflow-draft-node")).toBeNull();
    expect(screen.queryByLabelText("待发送附件")).toBeNull();
    const reuse = await screen.findByRole("button", { name: "再次引用 海岸.png" });
    fireEvent.click(reuse);
    fireEvent.click(reuse);
    fireEvent.click(screen.getByRole("button", { name: "再次引用 镜头.md" }));
    expect(screen.getAllByLabelText("移除附件 海岸.png")).toHaveLength(1);
    expect(screen.getByLabelText("移除附件 镜头.md")).toBeVisible();
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/uploads"))).toHaveLength(1);
    expect(screen.getByLabelText("发送给导演")).toBeEnabled();
  });

  test("renders WorkflowCanvas + Live Director Copilot, streams tool steps and applies Studio IUI patch card", async () => {
    const view = makeWorkflowView();
    const uiCardJson = JSON.stringify({
      type: "studio_workflow_patch",
      title: "追加图生视频节点",
      summary: "把首帧画面接到图生视频节点",
      estimatedCredits: 25,
      nodes: [{ refId: "v1", kind: "gen_video", label: "动态镜头 01", config: { durationSec: 5 } }],
      edges: [{ sourceNodeId: NODE_IMG, sourcePort: "image", targetRef: "v1", targetPort: "image" }],
    });
    const finalReply = `已为你准备好下游视频节点方案：\n\n\`\`\`ui\n${uiCardJson}\n\`\`\``;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST" && url.endsWith("/director/stream")) {
          return sseResponse([
            { type: "turn_start", userTurnId: "u1", assistantTurnId: "a1", model: "gpt-6.3-astra" },
            { type: "thinking_delta", stepId: "t1", delta: "先检查画布上的首帧节点状态…" },
            {
              type: "tool_start",
              stepId: "s1",
              tool: "inspect_workspace",
              title: "读取工作流画布",
              targetNodeIds: [NODE_IMG],
              summary: "查看当前 2 个节点",
            },
            {
              type: "tool_result",
              stepId: "s1",
              tool: "inspect_workspace",
              ok: true,
              summary: "已读取 2 个节点与 1 条连线",
              targetNodeIds: [NODE_IMG],
              durationMs: 120,
            },
            { type: "text_delta", delta: finalReply },
            {
              type: "turn_done",
              assistantTurnId: "a1",
              status: "done",
              costCredits: "8",
              steps: [
                {
                  id: "s1",
                  kind: "tool",
                  tool: "inspect_workspace",
                  title: "读取工作流画布",
                  status: "done",
                  summary: "已读取 2 个节点与 1 条连线",
                  targetNodeIds: [NODE_IMG],
                  durationMs: 120,
                  startedAt: 1000,
                  finishedAt: 1120,
                },
              ],
              text: finalReply,
            },
          ]);
        }
        if (method === "PATCH" && url.endsWith("/workflow")) {
          const body = JSON.parse(String(init?.body ?? "{}"));
          patchCalls.push(body);
          return new Response(
            JSON.stringify({
              nodes: [...view.workflow!.nodes, ...body.upsertNodes.map((n: object) => ({ ...view.workflow!.nodes[1]!, ...n }))],
              edges: [...view.workflow!.edges, ...body.upsertEdges.map((edge: object, i: number) => ({
                id: `edge-${i}`, projectId: PROJ_ID, ...edge,
              }))],
              timeline: view.workflow!.timeline,
              staleNodeIds: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "GET" && url.endsWith("/workflow")) {
          return new Response(
            JSON.stringify({
              ...view.workflow!,
              directorTurns: [
                {
                  id: "u1",
                  projectId: PROJ_ID,
                  role: "user",
                  text: "帮我加一个图生视频节点",
                  references: [],
                  steps: [],
                  status: "done",
                  model: "",
                  costCredits: "0",
                  createdAt: "2026-12-18T00:00:01Z",
                  updatedAt: "2026-12-18T00:00:01Z",
                },
                {
                  id: "a1",
                  projectId: PROJ_ID,
                  role: "assistant",
                  text: finalReply,
                  references: [],
                  steps: [
                    {
                      id: "s1",
                      kind: "tool",
                      tool: "inspect_workspace",
                      title: "读取工作流画布",
                      status: "done",
                      summary: "已读取 2 个节点与 1 条连线",
                      targetNodeIds: [NODE_IMG],
                      durationMs: 120,
                      startedAt: 1000,
                      finishedAt: 1120,
                    },
                  ],
                  status: "done",
                  model: "gpt-6.3-astra",
                  costCredits: "8",
                  createdAt: "2026-12-18T00:00:02Z",
                  updatedAt: "2026-12-18T00:00:02Z",
                },
              ],
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    render(
      <StudioWorkspace
        auth={auth}
        projectId={PROJ_ID}
        view={view}
        page="board"
        providers={PROVIDERS}
        navigate={() => {}}
        onEdit={() => {}}
        onProject={() => {}}
        onCycleTheme={() => {}}
        dark={false}
        reload={async () => {}}
        refresh={() => {}}
      />,
    );

    // Lands directly on the unified Workflow Canvas + Live Director
    expect(screen.getByTestId("studio-canvas")).toBeInTheDocument();
    const director = within(screen.getByTestId("studio-director-live"));
    const modes = within(screen.getByRole("navigation", { name: "工作台视图模式" }));
    expect(screen.getByText("导演助手")).toBeInTheDocument();
    expect(screen.getByText("服务通道 3/4")).toBeInTheDocument();
    expect(within(screen.getByText("服务通道 3/4").closest("header")!).getByRole("button", { name: /服务通道/ })).toHaveAttribute("title", expect.stringContaining("可用媒体类别 3/4"));

    // Send a prompt to the live director
    const textarea = screen.getByLabelText("导演指令");
    fireEvent.change(textarea, { target: { value: "帮我加一个图生视频节点" } });
    fireEvent.click(director.getByRole("button", { name: "发送给导演" }));

    // Verifies real-time tool process disclosure + interactive Studio IUI card rendered
    await waitFor(
      () => {
        expect(screen.getByTestId("user-row")).toHaveTextContent("帮我加一个图生视频节点");
        expect(screen.getByTestId("process-disclosure")).toHaveAttribute("data-process-active", "false");
        expect(screen.getByTestId("process-round-credits")).toHaveTextContent("8 积分");
        expect(screen.getByTestId("process-toggle")).toHaveAttribute("aria-expanded", "false");
        expect(screen.getByText("追加图生视频节点")).toBeInTheDocument();
      },
      { timeout: 10000 },
    );

    fireEvent.click(screen.getByTestId("process-toggle"));
    expect(await screen.findByText("读取工作流画布", {}, { timeout: 5000 })).toBeVisible();
    fireEvent.click(screen.getByTestId("process-toggle"));

    // Click "一键落画布" directly inside the Director's Intelligent UI card (after lazy IuiBlock mounts)
    const applyBtn = await director.findByRole("button", { name: /一键落画布/ }, { timeout: 10000 });
    fireEvent.click(applyBtn);
    await waitFor(() => {
      expect(patchCalls).toHaveLength(1);
      expect(screen.getByText("已应用到画布")).toBeVisible();
    });

    // Switch to editable Timeline Cut mode cleanly
    fireEvent.click(modes.getByRole("button", { name: /时间轴精剪/ }));
    expect(screen.getByText("保存剪辑")).toBeInTheDocument();
    expect(screen.getByText("合成导出成片")).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId("studio-timeline-editor")).getByRole("button", { name: "720p" }));
    fireEvent.click(modes.getByRole("button", { name: /工作流画布/ }));
    const discard = () => screen.getByRole("dialog", { name: "放弃未保存的剪辑？" });
    expect(discard()).toBeVisible();
    fireEvent.click(within(discard()).getByRole("button", { name: "取消" }));
    expect(screen.getByTestId("studio-workspace")).toHaveAttribute("data-mode", "timeline");
    fireEvent.click(modes.getByRole("button", { name: /工作流画布/ }));
    fireEvent.click(within(discard()).getByRole("button", { name: "放弃并返回" }));
    await waitFor(() => expect(screen.getByTestId("studio-workspace")).toHaveAttribute("data-mode", "workflow"));
  });

  test.each([
    ["proc_extract_frame", {}, false],
    ["gen_sfx", { mode: "ambient" }, false],
    ["gen_tts", { channel: "edge" }, false],
    ["gen_image", {}, true],
    ["gen_sfx", {}, true],
    ["gen_tts", {}, true],
    ["proc_upscale", {}, true],
    ["qa_inspect", {}, true],
  ] as const)("批量运行 %s %j：只对可能扣费的操作确认", async (kind, config, needsConfirm) => {
    const view = makeWorkflowView();
    const [source, node] = view.workflow!.nodes;
    view.workflow!.nodes = [
      { ...source, status: "idle" },
      { ...node, kind, config },
    ];
    const runs: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/voices?")) return Response.json({ voices: [], total: 0 });
      if (url.endsWith("/workflow/run")) runs.push(JSON.parse(String(init?.body)));
      return Response.json({ runId: "batch", queuedNodeIds: [], immediateNodeIds: [] });
    }));
    render(<StudioWorkspace auth={auth} projectId={PROJ_ID} view={view} page="board" providers={PROVIDERS}
      navigate={vi.fn()} onEdit={vi.fn()} onProject={vi.fn()} onCycleTheme={vi.fn()} dark={false}
      reload={async () => {}} refresh={vi.fn()} />);
    fireEvent.click(screen.getByTitle("按依赖顺序运行全部待更新或未生成的节点"));
    if (needsConfirm) {
      const confirm = await screen.findByRole("button", { name: "确认运行" });
      expect(runs).toHaveLength(0);
      fireEvent.click(confirm);
    } else {
      expect(screen.queryByRole("dialog", { name: /确认运行/ })).toBeNull();
    }
    await waitFor(() => expect(runs).toEqual([{
      mode: "dirty",
      nodeIds: [NODE_P, NODE_IMG],
      restrictToNodeIds: true,
      operationId: expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i),
    }]));
  });

  test("OCV5-1590: batch action stays disabled while distinguishing waiting nodes from running ones", () => {
    const view = makeWorkflowView();
    const image = view.workflow!.nodes[1];
    const queued = { ...image, status: "queued" as const, progress: 45, progressLabel: "等待生图名额" };
    view.workflow!.nodes = [view.workflow!.nodes[0], queued];
    view.takes = [{
      id: "pending", ownerKind: "bible", ownerId: image.id, version: 1, provider: "gpt-image",
      model: "gpt-image-2", op: "image.generate", status: "running", costCredits: "0",
      blobSha: null, qa: null, errorCode: null, createdAt: image.createdAt, finishedAt: null,
    }];
    const workspace = (v: StudioProjectView) => (
      <StudioWorkspace
        auth={auth} projectId={PROJ_ID} view={v} page="board" providers={PROVIDERS}
        navigate={() => {}} onEdit={() => {}} onProject={() => {}} onCycleTheme={() => {}}
        dark={false} reload={async () => {}} refresh={() => {}}
      />
    );
    const { rerender } = render(workspace(view));
    expect(screen.getByTitle("等待中 (1)")).toBeDisabled();
    expect(screen.getByTitle("v1 排队中，完成后可预览")).toBeDisabled();
    expect(screen.queryByText("45%")).toBeNull();
    const active = { ...image, id: "dddddddd-4444-4444-8444-444444444444", status: "running" as const };
    rerender(workspace({ ...view, workflow: { ...view.workflow!, nodes: [...view.workflow!.nodes, active] } }));
    expect(screen.getByTitle("运行 1 · 等待 1")).toBeDisabled();
  });

  test("OCV5-1520: deep-link page routing, Escape modal close, degraded banner, empty run label, and provider status labels", () => {
    const navigate = vi.fn();
    const onRetryPoll = vi.fn();
    const emptyView = makeWorkflowView();
    emptyView.workflow!.nodes = [];
    emptyView.workflow!.edges = [];

    const detailedProviders: ProvidersView = {
      creative: { sfx: false, engine: true, edge: false, upscale: false },
      kinds: [
        {
          kind: "image",
          state: "ready",
          providers: [
            { id: "gpt-image", label: "GPT Image", state: "ready", models: [] },
            { id: "muse", label: "Muse", state: "disabled", reason: "NOT_ALLOWED_FOR_USER", models: [] },
          ],
        },
        {
          kind: "video",
          state: "offline",
          providers: [
            { id: "flow-video", label: "Google Flow", state: "offline", reason: "BRIDGE_OFFLINE", models: [] },
          ],
        },
      ],
    };

    const { rerender } = render(
      <StudioWorkspace
        auth={auth}
        projectId={PROJ_ID}
        view={emptyView}
        page="timeline"
        providers={detailedProviders}
        navigate={navigate}
        onEdit={() => {}}
        onProject={() => {}}
        pollDegraded
        pollError={new Error("502")}
        onRetryPoll={onRetryPoll}
        onCycleTheme={() => {}}
        dark={false}
        reload={async () => {}}
        refresh={() => {}}
      />,
    );

    // Deep link to timeline opens timeline editor directly
    expect(screen.getByTestId("studio-workspace")).toHaveAttribute("data-mode", "timeline");
    expect(screen.getByText("保存剪辑")).toBeInTheDocument();
    // Empty canvas shows accurate label
    expect(screen.getByText("暂无可运行节点")).toBeInTheDocument();
    // Degraded polling banner + retry
    expect(screen.getByTestId("studio-poll-degraded")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /立即重连/ }));
    expect(onRetryPoll).toHaveBeenCalledTimes(1);

    // Provider health popover translates NOT_ALLOWED_FOR_USER & BRIDGE_OFFLINE
    fireEvent.click(screen.getByRole("button", { name: /服务通道/ }));
    const healthDialog = screen.getByRole("dialog", { name: "模型通道状态" });
    expect(healthDialog).toHaveTextContent("可用媒体类别 1/2");
    expect(healthDialog).toHaveTextContent("最多同时生图 3 张、生成视频 3 条");
    expect(healthDialog).toHaveTextContent("在线不代表窗口空闲");
    expect(healthDialog).toHaveTextContent("Muse(未开通/无权限)");
    expect(healthDialog).toHaveTextContent("Google Flow(服务暂时离线)");
    expect(healthDialog).toHaveTextContent("画质超分(未开通)");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "模型通道状态" })).toBeNull();

    // Deep link to brief opens settings modal with title rename & closes on Escape
    rerender(
      <StudioWorkspace
        auth={auth}
        projectId={PROJ_ID}
        view={emptyView}
        page="brief"
        providers={detailedProviders}
        navigate={navigate}
        onEdit={() => {}}
        onProject={() => {}}
        onCycleTheme={() => {}}
        dark={false}
        reload={async () => {}}
        refresh={() => {}}
      />,
    );
    expect(screen.getByRole("dialog", { name: "项目设置" })).toBeInTheDocument();
    expect(screen.getByLabelText("项目名称")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "项目设置" })).toBeNull();
  });

  test("dual-engine director: renders StudioContainerDirector when user + container ready, switches to StudioDirectorLive and back", async () => {
    const view = makeWorkflowView();
    const user = { id: "u-studio-1", displayName: "导演测试", roles: ["user"] };
    class StubWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = StubWebSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = StubWebSocket.CLOSED;
      });
    }
    vi.stubGlobal("WebSocket", StubWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.includes("/api/agent/status")) {
          return Response.json({ ondemand: true, runtime_ready: true });
        }
        if (url.includes("/api/sessions/")) {
          return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
        }
        if (url.includes("/models")) {
          return Response.json({ models: [] });
        }
        if (url.includes("/agents")) {
          return Response.json({ agents: [] });
        }
        return Response.json({ ok: true });
      }),
    );

    render(
      <StudioWorkspace
        auth={auth}
        user={user}
        laneReady
        projectId={PROJ_ID}
        view={view}
        page="board"
        providers={PROVIDERS}
        navigate={() => {}}
        onEdit={() => {}}
        onProject={() => {}}
        onCycleTheme={() => {}}
        dark={false}
        reload={async () => {}}
        refresh={() => {}}
      />,
    );

    expect(await screen.findByTestId("studio-container-director")).toBeInTheDocument();
    expect(screen.queryByTestId("studio-director-live")).toBeNull();

    fireEvent.change(screen.getByLabelText("对话输入框"), { target: { value: "第 2 镜推近一点" } });
    fireEvent.click(screen.getByRole("button", { name: "切换轻量画布导演" }));
    expect(await screen.findByTestId("studio-director-live")).toBeInTheDocument();
    expect(screen.getByLabelText("导演指令")).toHaveValue("第 2 镜推近一点");
    expect(screen.queryByTestId("studio-container-director")).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: "切换容器引擎" }));
    expect(await screen.findByTestId("studio-container-director")).toBeInTheDocument();
    expect(screen.queryByTestId("studio-director-live")).toBeNull();
    expect(screen.getByLabelText("对话输入框")).toHaveValue("第 2 镜推近一点");
  });

  test("dual-engine director: silently degrades to StudioDirectorLive when runtime_ready is false", async () => {
    const view = makeWorkflowView();
    const user = { id: "u-studio-2", displayName: "降级测试", roles: ["user"] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.includes("/api/agent/status")) {
          return Response.json({ ondemand: true, runtime_ready: false });
        }
        if (url.includes("/api/sessions/")) {
          return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
        }
        if (url.includes("/models")) {
          return Response.json({ models: [] });
        }
        if (url.includes("/agents")) {
          return Response.json({ agents: [] });
        }
        return Response.json({ ok: true });
      }),
    );

    render(
      <StudioWorkspace
        auth={auth}
        user={user}
        laneReady
        projectId={PROJ_ID}
        view={view}
        page="board"
        providers={PROVIDERS}
        navigate={() => {}}
        onEdit={() => {}}
        onProject={() => {}}
        onCycleTheme={() => {}}
        dark={false}
        reload={async () => {}}
        refresh={() => {}}
      />,
    );

    expect(await screen.findByTestId("studio-director-live")).toBeInTheDocument();
    expect(screen.queryByTestId("studio-container-director")).toBeNull();
    expect(screen.queryByRole("button", { name: "切换容器引擎" })).toBeNull();
  });
});
