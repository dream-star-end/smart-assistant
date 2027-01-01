// OCV5-1378 Unit tests for workflow DAG layout, interactive WorkflowCanvas, and StudioTimelineEditor.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { __resetBlobTickets } from "../../../hooks/useBlobUrl";
import { pausedFilmNode } from "../../../lib/studio/filmState";
import { createMemoryAuthSession } from "../../../lib/authSession";
import { studioWorkflowApi } from "../../../lib/studio/workflowApi";
import { __resetStudioVoicesCache, studioApi } from "../../../lib/studio/api";
import type { ProvidersView, StudioProjectView, StudioVoicesResponse } from "../../../lib/studio/types";
import type {
  WorkflowEdge,
  WorkflowNode,
  WorkflowTemplate,
  WorkflowTimeline,
} from "../../../lib/studio/workflowTypes";
import {
  NODE_WIDTH,
  autoLayoutNodes,
  bezierEdgeMidpoint,
  bezierEdgePath,
  canConnectPorts,
  estimateNodeHeight,
  getPortAnchor,
  recommendedNodesForPort,
  resolveVerticalOverlaps,
} from "./graphLayout";
import { StudioTimelineEditor } from "./StudioTimelineEditor";
import { WorkflowCanvas } from "./WorkflowCanvas";
import { directorCamera, layoutDraft } from "./WorkflowDraft";
import { TTS_VOICE_PRESETS, buildTtsChannelOptions } from "./WorkflowNode";

const TEST_TOKEN = `header.${btoa(JSON.stringify({ sub: "42" }))}.sig`;

function makeAuth() {
  return createMemoryAuthSession(() => {}, TEST_TOKEN);
}

function makeView(overrides: Partial<StudioProjectView> = {}): StudioProjectView {
  return {
    project: {
      id: "proj-wf-1",
      title: "霓虹短片",
      brief: "赛博雨夜短片",
      status: "draft",
      autonomy: "max",
      aspect: "16:9",
      fps: 24,
      targetSec: 15,
      budgetCredits: "1000",
      spentCredits: "0",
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
    ...overrides,
  };
}

function makeNode(
  id: string,
  kind: WorkflowNode["kind"],
  overrides: Partial<WorkflowNode> = {},
): WorkflowNode {
  return {
    id,
    projectId: "proj-wf-1",
    kind,
    label: overrides.label ?? kind,
    position: overrides.position ?? { x: 40, y: 40 },
    config: overrides.config ?? {},
    status: overrides.status ?? "idle",
    stale: overrides.stale ?? false,
    activeTakeId: overrides.activeTakeId ?? null,
    outputData: overrides.outputData ?? null,
    lastError: overrides.lastError ?? null,
    progress: overrides.progress ?? 0,
    progressLabel: overrides.progressLabel ?? "",
    groupId: overrides.groupId ?? null,
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
  };
}

test("project cast applies the chosen stage to one line without generating or adopting a take", () => {
  const view = makeView();
  view.project.settings.cast = [{
    id: "dad", name: "父亲", voice: { channel: "gemini", id: "Achird", style: "轻声" },
    stages: [{ id: "then", age: 38 }, { id: "now", age: 58, voice: { channel: "gemini", id: "Charon", style: "缓慢" } }],
  }];
  const onPatchGraph = vi.fn();
  const onRunNodes = vi.fn();
  render(<WorkflowCanvas auth={makeAuth()} view={view} edges={[]} selectedNodeIds={[]}
    onSelectNodes={vi.fn()} onPatchGraph={onPatchGraph} onRunNodes={onRunNodes}
    nodes={[
      makeNode("line", "gen_tts", { config: { channel: "gemini", text: "哎！" } }),
      makeNode("shot", "gen_video", { config: { castSummary: "父亲，58岁，花白" } }),
    ]} />);
  expect(screen.getByText("本镜角色 · 父亲，58岁，花白")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("角色声线"), { target: { value: "dad:now" } });
  expect(onPatchGraph).toHaveBeenCalledWith(expect.objectContaining({
    upsertNodes: [expect.objectContaining({ id: "line", config: expect.objectContaining({
      channel: "gemini", text: "哎！", castRefs: ["dad:now"], voice: "Charon", voiceId: "Charon", emotion: "缓慢",
    }) })],
  }));
  expect(onRunNodes).not.toHaveBeenCalled();
});

test("Sound has independent voice, music and ambience paths; losing capability does not switch providers", () => {
  const onPatchGraph = vi.fn();
  const props = {
    auth: makeAuth(), view: makeView(), edges: [], selectedNodeIds: [],
    onSelectNodes: vi.fn(), onPatchGraph, onRunNodes: vi.fn(),
    nodes: [
      makeNode("tts", "gen_tts", { config: { channel: "sound", text: "你好" } }),
      makeNode("music", "gen_music", { position: { x: 390, y: 40 }, config: { channel: "sound" } }),
      makeNode("fx", "gen_sfx", { position: { x: 730, y: 40 }, config: { channel: "sound", mode: "ambient" } }),
    ],
  };
  const base = { sfx: false, engine: false, edge: false, upscale: false };
  const providers = { kinds: [], creative: { ...base, sound: { voice: true } } };
  const { rerender } = render(<WorkflowCanvas {...props} providers={providers} />);
  expect(screen.getByLabelText("配音通道")).toHaveValue("sound");
  expect(screen.getByLabelText("音乐通道")).toHaveValue("sound");
  expect(screen.getByLabelText("音效模式")).toHaveValue("sound-ambient");
  expect(screen.queryByLabelText("音色")).toBeNull();
  fireEvent.change(screen.getByLabelText("Sound 合成音色"), { target: { value: "male" } });
  expect(onPatchGraph).toHaveBeenCalledWith(expect.objectContaining({
    upsertNodes: [expect.objectContaining({ config: expect.objectContaining({ channel: "sound", soundVoice: "male" }) })],
  }));
  fireEvent.change(screen.getByLabelText("音效模式"), { target: { value: "ambient" } });
  expect(onPatchGraph).toHaveBeenCalledWith(expect.objectContaining({
    upsertNodes: [expect.objectContaining({ config: expect.objectContaining({ channel: "", mode: "ambient" }) })],
  }));
  rerender(<WorkflowCanvas {...props} providers={{ kinds: [], creative: base }} />);
  expect(screen.getByLabelText("配音通道")).toHaveValue("sound");
  expect(screen.getAllByText("服务不可用，不自动切换")).toHaveLength(3);
});

function makeEdge(
  id: string,
  sourceNodeId: string,
  sourcePort: string,
  targetNodeId: string,
  targetPort: string,
): WorkflowEdge {
  return {
    id,
    projectId: "proj-wf-1",
    sourceNodeId,
    sourcePort,
    targetNodeId,
    targetPort,
  };
}

const SAMPLE_PROVIDERS: ProvidersView = {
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
        {
          id: "muse-image",
          label: "Muse Image",
          state: "offline",
          models: [{ id: "muse-v1", label: "Muse v1", ops: ["image.generate"] }],
        },
      ],
    },
    {
      kind: "video",
      state: "ready",
      providers: [
        {
          id: "flow-video",
          label: "Flow Veo",
          state: "ready",
          models: [{ id: "veo-3", label: "Veo 3", ops: ["video.from_image"], isDefault: true }],
        },
      ],
    },
  ],
};

const SAMPLE_TEMPLATES: WorkflowTemplate[] = [
  {
    id: "builtin-short-film",
    name: "短视频全流程",
    description: "提示词 → 生图 → 图生视频 → 多轨合成",
    category: "video",
    builtin: true,
    graph: {
      nodes: [
        { refId: "p1", kind: "source_prompt", label: "剧本", position: { x: 40, y: 40 }, config: {} },
        { refId: "img1", kind: "gen_image", label: "首帧", position: { x: 380, y: 40 }, config: {} },
      ],
      edges: [{ sourceRef: "p1", sourcePort: "text", targetRef: "img1", targetPort: "text" }],
    },
  },
];

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1200, 720),
  );
  vi.spyOn(studioApi, "blobTicket").mockImplementation(async (_auth, sha) => ({
    url: `/media/${sha.slice(0, 8)}`,
    expiresInSeconds: 900,
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  __resetBlobTickets();
  __resetStudioVoicesCache();
});

describe("graphLayout", () => {
  test("canConnectPorts validates type compatibility, self-loops, duplicates, replacement, and cycles", () => {
    const p = makeNode("p", "source_prompt");
    const img = makeNode("img", "gen_image");
    const vid = makeNode("vid", "gen_video");
    const cmp = makeNode("cmp", "compare_select");
    const nodes = [p, img, vid, cmp];

    // Compatible text -> text
    expect(canConnectPorts(nodes, [], "p", "text", "img", "text")).toEqual({ ok: true });

    // Incompatible text -> image
    const mismatch = canConnectPorts(nodes, [], "p", "text", "img", "image");
    expect(mismatch.ok).toBe(false);

    // Self-loop blocked
    expect(canConnectPorts(nodes, [], "img", "image", "img", "image").ok).toBe(false);

    // Wildcard 'any' input accepts image
    expect(canConnectPorts(nodes, [], "img", "image", "cmp", "in_a")).toEqual({ ok: true });

    // Duplicate edge blocked
    const e1 = makeEdge("e1", "p", "text", "img", "text");
    expect(canConnectPorts(nodes, [e1], "p", "text", "img", "text").ok).toBe(false);

    // Non-multiple target port reports replaceEdgeIds when another source wires into it
    const p2 = makeNode("p2", "source_prompt");
    const replaceCheck = canConnectPorts([...nodes, p2], [e1], "p2", "text", "img", "text");
    expect(replaceCheck).toEqual({ ok: true, replaceEdgeIds: ["e1"] });

    // Multi-hop cycle blocked: img -> cmp -> img
    const eImgCmp = makeEdge("e2", "img", "image", "cmp", "in_a");
    const cycleCheck = canConnectPorts(nodes, [eImgCmp], "cmp", "out", "img", "image");
    expect(cycleCheck.ok).toBe(false);
    if (!cycleCheck.ok) {
      expect(cycleCheck.reason).toContain("循环");
    }
  });

  test("autoLayoutNodes layers DAG left-to-right and avoids sibling overlap", () => {
    const p = makeNode("p", "source_prompt", { position: { x: 500, y: 200 } });
    const imgA = makeNode("imgA", "gen_image", { position: { x: 10, y: 50 } });
    const imgB = makeNode("imgB", "gen_image", { position: { x: 10, y: 400 } });
    const cmp = makeNode("cmp", "compare_select", { position: { x: 20, y: 10 } });

    const edges = [
      makeEdge("e1", "p", "text", "imgA", "text"),
      makeEdge("e2", "p", "text", "imgB", "text"),
      makeEdge("e3", "imgA", "image", "cmp", "in_a"),
      makeEdge("e4", "imgB", "image", "cmp", "in_b"),
    ];

    const layout = autoLayoutNodes([p, imgA, imgB, cmp], edges);
    expect(layout.p.x).toBeLessThan(layout.imgA.x);
    expect(layout.imgA.x).toBe(layout.imgB.x);
    expect(layout.imgA.x).toBeLessThan(layout.cmp.x);
    // No vertical overlap between imgA and imgB (gap >= 48px)
    expect(layout.imgB.y - (layout.imgA.y + estimateNodeHeight(imgA))).toBeGreaterThanOrEqual(48);
  });

  test("autoLayoutNodes places isolated nodes in a multi-column grid and resolveVerticalOverlaps separates colliding cards", () => {
    const isolated = [
      makeNode("i1", "source_prompt", { position: { x: 0, y: 0 } }),
      makeNode("i2", "gen_image", { position: { x: 0, y: 100 } }),
      makeNode("i3", "gen_tts", { position: { x: 0, y: 200 } }),
      makeNode("i4", "compose_cut", { position: { x: 0, y: 300 } }),
    ];
    const grid = autoLayoutNodes(isolated, []);
    const uniqueXs = new Set(Object.values(grid).map((p) => p.x));
    expect(uniqueXs.size).toBeGreaterThanOrEqual(2);

    // Compact official A/B template coordinates (380,40) & (380,320) overlap vertically
    const imgA = makeNode("imgA", "gen_image", {
      position: { x: 380, y: 40 },
      status: "failed",
      lastError: "缺少生图提示词",
    });
    const imgB = makeNode("imgB", "gen_image", { position: { x: 380, y: 320 } });
    const offsets = resolveVerticalOverlaps([imgA, imgB], 48);
    expect(offsets.imgA).toBeUndefined();
    expect(offsets.imgB?.y).toBeGreaterThan(0);
    const resolvedImgBY = imgB.position.y + (offsets.imgB?.y ?? 0);
    expect(resolvedImgBY - (imgA.position.y + estimateNodeHeight(imgA))).toBeGreaterThanOrEqual(48);
  });

  test("bezierEdgePath, bezierEdgeMidpoint, getPortAnchor, and recommendedNodesForPort", () => {
    const dForward = bezierEdgePath(100, 50, 420, 190);
    expect(dForward).toMatch(/^M 100 50 C [\d.-]+ 50, [\d.-]+ 190, 420 190$/);

    const dBackward = bezierEdgePath(420, 190, 100, 50);
    expect(dBackward).toMatch(/^M 420 190 C /);

    const mid = bezierEdgeMidpoint(100, 50, 420, 190);
    expect(mid.x).toBeCloseTo(260, 0);
    expect(mid.y).toBeCloseTo(120, 0);

    const node = makeNode("n1", "gen_image", { position: { x: 200, y: 100 } });
    const inText = getPortAnchor(node, "in", "text");
    const outImg = getPortAnchor(node, "out", "image");
    expect(inText?.x).toBe(200);
    expect(outImg?.x).toBe(200 + NODE_WIDTH);

    const fromImage = recommendedNodesForPort("image");
    expect(fromImage[0]?.kind).toBe("gen_video");
    expect(fromImage.some((r) => r.kind === "proc_upscale")).toBe(true);
    expect(fromImage.some((r) => r.kind === "source_prompt")).toBe(false);
  });
});

describe("WorkflowCanvas", () => {
  test("empty canvas shows onboarding templates and director CTA", () => {
    const onApplyTemplate = vi.fn();
    const onAskDirector = vi.fn();
    const onPatchGraph = vi.fn();

    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={makeView()}
        providers={SAMPLE_PROVIDERS}
        nodes={[]}
        edges={[]}
        templates={SAMPLE_TEMPLATES}
        selectedNodeIds={[]}
        onSelectNodes={vi.fn()}
        onPatchGraph={onPatchGraph}
        onRunNodes={vi.fn()}
        onApplyTemplate={onApplyTemplate}
        onAskDirector={onAskDirector}
      />,
    );

    expect(screen.getByText("开始搭建你的 AI 创作工作流")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /短视频全流程/ }));
    expect(onApplyTemplate).toHaveBeenCalledWith("builtin-short-film", true);

    fireEvent.click(screen.getByRole("button", { name: /让导演生成工作流/ }));
    expect(onAskDirector).toHaveBeenCalledTimes(1);
  });

  test("OCV5-1581: a long board follows the newest draft, with the real positions unchanged", () => {
    const viewport = { width: 810, height: 884 };
    const nodes = Array.from({ length: 21 }, (_, i) => makeNode("shot" + i, "gen_video", {
      position: { x: 40 + (i % 3) * 370, y: 70 + Math.floor(i / 3) * 620 },
    }));
    const preview = layoutDraft({ nodes, edges: [], previewId: "batch" }, []);
    const latest = preview.nodes.at(-1)!.position;
    const frame = directorCamera(preview.nodes, viewport);
    expect(frame.k).toBeGreaterThan(0.7);
    expect(frame.x + (latest.x + NODE_WIDTH) * frame.k).toBeLessThan(viewport.width);
    expect(frame.y + (latest.y + 160) * frame.k).toBeLessThan(viewport.height);
    expect(nodes.at(-1)!.position.y).toBe(70 + 6 * 620);
    expect(latest.y).toBeLessThan(nodes.at(-1)!.position.y);
    expect(directorCamera(nodes, viewport, {}).k).toBeGreaterThan(0.7);
  });

  test("OCV5-1581: an old image-only mode can be changed to text without running or inventing a reference", () => {
    const patch = vi.fn();
    const run = vi.fn();
    render(<WorkflowCanvas auth={makeAuth()} view={makeView()} selectedNodeIds={[]}
      nodes={[makeNode("v", "gen_video", { config: { mode: "i2v" } }),
        makeNode("i", "gen_image", { config: { mode: "edit" } })]}
      edges={[]} onSelectNodes={vi.fn()} onPatchGraph={patch} onRunNodes={run} />);
    fireEvent.click(screen.getByRole("button", { name: "改为文生视频" }));
    fireEvent.click(screen.getByRole("button", { name: "改为文生图" }));
    expect(patch.mock.calls.map(([p]) => p.upsertNodes[0].config.mode)).toEqual(["auto", "auto"]);
    expect(run).not.toHaveBeenCalled();
  });

  test("OCV5-1581: Omni 15s and exact seconds are selectable, Veo and end frames have their own limits", () => {
    const patch = vi.fn();
    const providers: ProvidersView = { kinds: [{ kind: "video", state: "ready", providers: [{
      id: "flow-video", label: "Flow", state: "ready", models: [
        { id: "omni-1.2-flash", label: "Omni", ops: ["video.from_text"], isDefault: true, maxEndFrameSec: 10 },
        { id: "veo-lite", label: "Veo", ops: ["video.from_text"], durationStep: 2 },
      ],
    }] }] };
    const auth = makeAuth();
    const view = makeView();
    const canvas = (model: string, end = false) => (
      <WorkflowCanvas auth={auth} view={view} providers={providers} selectedNodeIds={[]}
        nodes={[makeNode("video", "gen_video", { config: { model, durationSec: model === "veo-lite" ? 6 : 5 } })]}
        edges={end ? [makeEdge("tail", "img", "image", "video", "image_end")] : []}
        onSelectNodes={vi.fn()} onPatchGraph={patch} onRunNodes={vi.fn()} />
    );
    const { rerender } = render(canvas("omni-1.2-flash"));
    const seconds = () => Array.from((screen.getByLabelText("视频时长") as HTMLSelectElement).options).map(o => +o.value);
    expect(seconds()).toHaveLength(13);
    fireEvent.click(screen.getByRole("button", { name: "15s" }));
    expect(patch.mock.calls[0]?.[0].upsertNodes[0].config.durationSec).toBe(15);
    rerender(canvas("veo-lite"));
    expect(seconds()).toEqual([4, 6, 8]);
    rerender(canvas("omni-1.2-flash", true));
    expect(seconds().at(-1)).toBe(10);
  });

  test("OCV5-1581: large preview, video playback, old versions and explicit adoption remain separate", async () => {
    const onSelectTake = vi.fn();
    const shotId = "old-shot";
    const t = (v: number) => ({
      ownerKind: "shot_video" as const, ownerId: shotId, id: "take" + v, version: v,
      model: "omni-1.2-flash", op: "video.from_text", provider: "flow-video", status: "succeeded" as const,
      costCredits: "90", createdAt: "2026-12-01", finishedAt: null, qa: null, errorCode: null, blobSha: "video-" + v,
    });
    const archive = vi.spyOn(studioWorkflowApi, "nodeTakes").mockResolvedValue({ takes: [t(1), t(2)], next: null });
    const view = makeView({ moreTakesPossible: true, takes: [
      ...[3, 4, 5, 6].map(t), { ...t(7), status: "failed", blobSha: null },
      { ...t(8), ownerKind: "shot_frame", blobSha: "not-video" },
    ] });
    render(<WorkflowCanvas auth={makeAuth()} view={view}
      nodes={[makeNode("v", "gen_video", { label: "视频预览", activeTakeId: "take2", config: { shotId },
        outputData: { blobSha: "video-2" } })]}
      selectedNodeIds={[]} edges={[]} onSelectNodes={vi.fn()} onPatchGraph={vi.fn()} onRunNodes={vi.fn()}
      onSelectTake={onSelectTake} />);
    fireEvent.click(screen.getByRole("button", { name: "放大预览 视频预览" }));
    const dialog = screen.getByRole("dialog", { name: "视频预览 · 版本预览" });
    expect(archive).toHaveBeenCalledTimes(1);
    const versions = await screen.findByLabelText("浏览全部版本") as HTMLSelectElement;
    expect(versions.options).toHaveLength(6);
    expect(versions.value).toBe("take2");
    expect(dialog.querySelector("video")).toHaveAttribute("controls");
    fireEvent.change(versions, { target: { value: "take1" } });
    await waitFor(() => expect(dialog.querySelector("video")).toHaveAttribute("src", "/media/video-1"));
    fireEvent.click(screen.getByRole("button", { name: "下一版本" }));
    await waitFor(() => expect(dialog.querySelector("video")).toHaveAttribute("src", "/media/video-2"));
    expect(onSelectTake).not.toHaveBeenCalled();
    expect(screen.getByText("已采纳")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "下一版本" }));
    fireEvent.click(screen.getByRole("button", { name: "采纳 v3" }));
    await waitFor(() => expect(onSelectTake).toHaveBeenCalledWith("v", "take3"));
    fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("OCV5-1581: generated image opens a zoomable preview, no Run or Patch on browse", async () => {
    const patch = vi.fn();
    const run = vi.fn();
    render(<WorkflowCanvas auth={makeAuth()} view={makeView()} selectedNodeIds={[]}
      nodes={[makeNode("img", "gen_image", { label: "主视觉", outputData: { blobSha: "picture" } })]}
      edges={[]} onSelectNodes={vi.fn()} onPatchGraph={patch} onRunNodes={run} />);
    fireEvent.click(screen.getByRole("button", { name: "放大预览 主视觉" }));
    const image = await screen.findByAltText("主视觉 · v1");
    fireEvent.click(screen.getByRole("button", { name: "放大图片" }));
    expect(image.style.transform).toContain("scale(1.5)");
    fireEvent.click(screen.getByRole("button", { name: "适应窗口" }));
    expect(image.style.transform).toContain("scale(1)");
    expect(patch).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  test("OCV5-1572: renders model-only storyboard defaults and the actual duration without writing the node", () => {
    const patch = vi.fn();
    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={makeView()}
        providers={SAMPLE_PROVIDERS}
        nodes={[makeNode("video", "gen_video", { config: { model: "veo-3", durationSec: 4 } })]}
        edges={[]}
        selectedNodeIds={[]}
        onSelectNodes={vi.fn()}
        onPatchGraph={patch}
        onRunNodes={vi.fn()}
      />,
    );
    expect(screen.getByLabelText("生视频模型")).toHaveValue("flow-video::veo-3");
    expect(screen.getByRole("button", { name: "4s" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(/已离线/)).toBeNull();
    expect(patch).not.toHaveBeenCalled();
  });

  test("a downstream cancellation explains the upstream issue without a second error or retry", () => {
    render(
      <WorkflowCanvas
        auth={makeAuth()} view={makeView()} providers={SAMPLE_PROVIDERS}
        nodes={[makeNode("cancel", "gen_image", {
          status: "canceled", lastError: "上游节点失败导致取消（FLOW_BUSY）", progressLabel: "FLOW_BUSY",
        })]}
        edges={[]} selectedNodeIds={[]} onSelectNodes={vi.fn()} onPatchGraph={vi.fn()} onRunNodes={vi.fn()}
      />,
    );
    expect(screen.getByText("上游步骤未完成，请先处理失败的节点。")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByTitle("FLOW_BUSY")).toBeNull();
    expect(document.body).not.toHaveTextContent("FLOW_BUSY");
  });

  test("renders nodes, director highlight, run triggers, error banner, and compare slot switch", () => {
    const onRunNodes = vi.fn();
    const onPatchGraph = vi.fn();
    const p = makeNode("n-prompt", "source_prompt", {
      label: "镜头剧本",
      position: { x: 40, y: 60 },
      config: { text: "雨夜霓虹街角", role: "prompt" },
    });
    const img = makeNode("n-img", "gen_image", {
      label: "主视觉生图",
      position: { x: 400, y: 60 },
      status: "failed",
      lastError: "通道配额不足",
      config: { provider: "gpt-image", model: "gpt-image-2", aspect: "16:9", prompt: "" },
    });
    const cmp = makeNode("n-cmp", "compare_select", {
      label: "方案对比",
      position: { x: 760, y: 60 },
      config: { selectedSlot: "in_a", mediaKind: "image" },
    });
    const edges = [
      makeEdge("e1", "n-prompt", "text", "n-img", "text"),
      makeEdge("e2", "n-img", "image", "n-cmp", "in_a"),
      makeEdge("e3", "n-alt", "image", "n-cmp", "in_b"),
    ];

    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={makeView()}
        providers={SAMPLE_PROVIDERS}
        nodes={[p, img, cmp, makeNode("n-alt", "source_asset", { config: { mediaKind: "image", blobSha: "a".repeat(64) } })]}
        edges={edges}
        selectedNodeIds={["n-img"]}
        directorFocusNodeIds={["n-img"]}
        onSelectNodes={vi.fn()}
        onPatchGraph={onPatchGraph}
        onRunNodes={onRunNodes}
      />,
    );

    // Director focus state
    const imgCard = document.querySelector('[data-node-id="n-img"]')!;
    expect(imgCard).toHaveAttribute("data-director-active", "true");
    expect(screen.getByText("导演操作中")).toBeInTheDocument();

    // Error banner is visible and Retry triggers single run
    expect(screen.getByText("通道配额不足")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRunNodes).toHaveBeenCalledWith("single", ["n-img"]);

    // Run button on first node
    const promptCard = document.querySelector('[data-node-id="n-prompt"]')!;
    const runBtn = promptCard.querySelector<HTMLButtonElement>('button[title="仅运行此节点"]')!;
    fireEvent.click(runBtn);
    expect(onRunNodes).toHaveBeenCalledWith("single", ["n-prompt"]);

    // Downstream run button
    const downstreamBtn = Array.from(promptCard.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("下游"),
    )!;
    fireEvent.click(downstreamBtn);
    expect(onRunNodes).toHaveBeenCalledWith("downstream", ["n-prompt"]);

    // Inline prompt edit commits on blur
    const textarea = screen.getByLabelText("提示词内容");
    fireEvent.change(textarea, { target: { value: "晨雾雪山木屋" } });
    fireEvent.blur(textarea);
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            id: "n-prompt",
            config: expect.objectContaining({ text: "晨雾雪山木屋" }),
          }),
        ],
      }),
    );

    // Compare select switches selectedSlot
    fireEvent.click(screen.getByRole("button", { name: /采纳方案 B/ }));
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            id: "n-cmp",
            config: expect.objectContaining({ selectedSlot: "in_b" }),
          }),
        ],
      }),
    );
  });

  test("drag wire connects compatible ports, blocks incompatible ports, and opens quick-add on blank drop", async () => {
    const onPatchGraph = vi.fn();
    const p = makeNode("n-p", "source_prompt", { label: "剧本", position: { x: 40, y: 60 } });
    const img = makeNode("n-img", "gen_image", { label: "生图", position: { x: 400, y: 60 } });

    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={makeView()}
        providers={SAMPLE_PROVIDERS}
        nodes={[p, img]}
        edges={[]}
        selectedNodeIds={[]}
        onSelectNodes={vi.fn()}
        onPatchGraph={onPatchGraph}
        onRunNodes={vi.fn()}
      />,
    );

    const pOut = document.querySelector<HTMLButtonElement>(
      '[data-node-id="n-p"] [data-port-dir="out"][data-port-id="text"]',
    )!;
    const imgInText = document.querySelector<HTMLButtonElement>(
      '[data-node-id="n-img"] [data-port-dir="in"][data-port-id="text"]',
    )!;
    const imgInImage = document.querySelector<HTMLButtonElement>(
      '[data-node-id="n-img"] [data-port-dir="in"][data-port-id="image"]',
    )!;

    // 1. Incompatible connection rejected with toast
    fireEvent.pointerDown(pOut, { clientX: 316, clientY: 110, button: 0 });
    expect(imgInText).toHaveAttribute("data-port-state", "compatible");
    expect(imgInImage).toHaveAttribute("data-port-state", "incompatible");
    fireEvent.pointerUp(imgInImage, { clientX: 400, clientY: 140 });
    expect(onPatchGraph).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("端口类型不兼容");

    // 2. Compatible connection creates edge
    fireEvent.pointerDown(pOut, { clientX: 316, clientY: 110, button: 0 });
    fireEvent.pointerUp(imgInText, { clientX: 400, clientY: 110 });
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertEdges: [
          expect.objectContaining({
            sourceNodeId: "n-p",
            sourcePort: "text",
            targetNodeId: "n-img",
            targetPort: "text",
          }),
        ],
      }),
    );

    onPatchGraph.mockClear();

    // 3. Drop wire on blank canvas opens WorkflowPortDropMenu and creates node + edge
    fireEvent.pointerDown(pOut, { clientX: 316, clientY: 110, button: 0 });
    fireEvent.pointerMove(window, { clientX: 620, clientY: 260 });
    fireEvent.pointerUp(window, { clientX: 620, clientY: 260 });

    const menu = await waitFor(() => screen.getByRole("menu", { name: "添加兼容下游节点" }));
    expect(menu).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: /AI 配音/ }));
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [expect.objectContaining({ kind: "gen_tts" })],
        upsertEdges: [
          expect.objectContaining({
            sourceNodeId: "n-p",
            sourcePort: "text",
            targetPort: "text",
          }),
        ],
      }),
    );
  });

  test("disables offline/disallowed models with pricing, guards non-succeeded takes, validates empty prompt, and flushes draft before run", async () => {
    const callOrder: string[] = [];
    const onPatchGraph = vi.fn(async () => {
      callOrder.push("patch");
    });
    const onRunNodes = vi.fn(() => {
      callOrder.push("run");
    });
    const onSelectTake = vi.fn();

    const providersWithCaps: ProvidersView = {
      creative: {
        audioReady: false,
        openaiReady: false,
        apiMusicReady: false,
        subscriptionMusic: false,
        sfx: false,
        engine: false,
        edge: false,
        upscale: false,
      },
      kinds: [
        {
          kind: "image",
          state: "ready",
          providers: [
            {
              id: "flow-image",
              label: "Flow",
              state: "ready",
              models: [
                {
                  id: "nano-banana-3",
                  label: "Nano Banana 3",
                  ops: ["image.generate"],
                  isDefault: true,
                  pricing: { mode: "fixed", credits: 10 },
                },
              ],
            },
            {
              id: "muse-image",
              label: "Muse",
              state: "disabled",
              reason: "NOT_ALLOWED_FOR_USER",
              models: [{ id: "muse-v1", label: "Muse v1", ops: ["image.generate"] }],
            },
          ],
        },
        {
          kind: "voice",
          state: "ready",
          providers: [
            {
              id: "minimax-speech",
              label: "MiniMax",
              state: "ready",
              models: [{ id: "speech-2.8", label: "Speech 2.8", ops: ["voice.tts"] }],
            },
          ],
        },
      ],
    };

    const img = makeNode("n-img", "gen_image", {
      label: "生图",
      position: { x: 40, y: 40 },
      config: { provider: "legacy-offline", model: "old-model", aspect: "16:9", prompt: "" },
      activeTakeId: "t1",
    });
    const tts = makeNode("n-tts", "gen_tts", {
      label: "配音",
      position: { x: 420, y: 40 },
      config: { channel: "minimax", voiceId: "", text: "" },
    });
    const music = makeNode("n-bgm", "gen_music", {
      label: "配乐",
      position: { x: 800, y: 40 },
      config: { channel: "flow-music", bpm: 110, prompt: "" },
    });

    const view = makeView({
      takes: [
        {
          id: "t1",
          ownerKind: "shot_frame",
          ownerId: "n-img",
          version: 1,
          provider: "flow-image",
          model: "nano-banana-3",
          op: "image.generate",
          status: "succeeded",
          errorCode: null,
          costCredits: "10",
          qa: null,
          blobSha: "sha-t1",
          createdAt: "2026-12-18T00:00:00Z",
          finishedAt: "2026-12-18T00:00:10Z",
        },
        {
          id: "t2",
          ownerKind: "shot_frame",
          ownerId: "n-img",
          version: 2,
          provider: "flow-image",
          model: "nano-banana-3",
          op: "image.generate",
          status: "running",
          errorCode: null,
          costCredits: "0",
          qa: null,
          blobSha: null,
          createdAt: "2026-12-18T00:01:00Z",
          finishedAt: null,
        },
      ],
    });

    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={view}
        providers={providersWithCaps}
        nodes={[img, tts, music]}
        edges={[]}
        selectedNodeIds={[]}
        onSelectNodes={vi.fn()}
        onPatchGraph={onPatchGraph}
        onRunNodes={onRunNodes}
        onSelectTake={onSelectTake}
      />,
    );

    // 1. Model select shows pricing, disables Muse, and keeps missing saved model as disabled placeholder
    const imgSelect = screen.getByLabelText("生图模型") as HTMLSelectElement;
    expect(imgSelect.value).toBe("legacy-offline::old-model");
    const opts = Array.from(imgSelect.options);
    expect(opts.find((o) => o.value === "flow-image::nano-banana-3")?.textContent).toContain("10 积分/张");
    expect(opts.find((o) => o.value === "muse-image::muse-v1")?.disabled).toBe(true);
    expect(opts.find((o) => o.value === "legacy-offline::old-model")?.disabled).toBe(true);

    // 2. TTS Edge option is disabled when creative.edge === false; voiceId commits on blur only
    const ttsSelect = screen.getByLabelText("配音通道") as HTMLSelectElement;
    expect(Array.from(ttsSelect.options).find((o) => o.value === "edge")?.disabled).toBe(true);
    const voiceInput = screen.getByLabelText("音色");
    fireEvent.change(voiceInput, { target: { value: "female-shaonv" } });
    expect(onPatchGraph).not.toHaveBeenCalled();
    fireEvent.blur(voiceInput);
    expect(onPatchGraph).toHaveBeenCalledTimes(1);

    // 3. Clearing BPM input does not snap back until blur
    onPatchGraph.mockClear();
    const bpmInput = screen.getByLabelText("BPM") as HTMLInputElement;
    fireEvent.change(bpmInput, { target: { value: "" } });
    expect(bpmInput.value).toBe("");
    expect(onPatchGraph).not.toHaveBeenCalled();
    fireEvent.change(bpmInput, { target: { value: "96" } });
    fireEvent.blur(bpmInput);
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [expect.objectContaining({ id: "n-bgm", config: expect.objectContaining({ bpm: 96 }) })],
      }),
    );

    // 4. Non-succeeded take v2 is disabled; succeeded v1 is clickable
    const v2Btn = screen.getByRole("button", { name: /^v2/ });
    expect(v2Btn).toBeDisabled();
    fireEvent.click(v2Btn);
    expect(onSelectTake).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "v1" }));
    // OCV5-1581: browsing an output no longer adopts it or invalidates downstream work.
    expect(screen.getByRole("dialog", { name: "生图 · 版本预览" })).toBeVisible();
    expect(onSelectTake).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));

    // 5. Empty prompt without upstream text wire is blocked locally
    const imgCard = document.querySelector('[data-node-id="n-img"]')!;
    const imgRunBtn = imgCard.querySelector<HTMLButtonElement>('button[title="仅运行此节点"]')!;
    fireEvent.click(imgRunBtn);
    expect(onRunNodes).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("请先填写生图提示词");

    // 6. Typing prompt WITHOUT blurring then clicking Run flushes PATCH first, then runs
    callOrder.length = 0;
    const promptInput = imgCard.querySelector<HTMLTextAreaElement>('textarea[aria-label="节点提示词"]')!;
    fireEvent.change(promptInput, { target: { value: "赛博霓虹夜景" } });
    fireEvent.click(imgRunBtn);
    await waitFor(() => expect(callOrder).toEqual(["patch", "run"]));

    // 7. Palette marks disabled upscale/sfx as 未开通
    expect(screen.getAllByText("未开通").length).toBeGreaterThanOrEqual(2);
  });

  test("supports Cmd+A select-all, undoable node edits, template apply confirmation, error reporting, and upload accept/drop", async () => {
    const onSelectNodes = vi.fn();
    const onApplyTemplate = vi.fn();
    const onUploadAsset = vi.fn();
    const onError = vi.fn();
    const onPatchGraph = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);

    const p = makeNode("n-p", "source_prompt", { label: "剧本", position: { x: 40, y: 40 }, config: { text: "旧词" } });
    const img = makeNode("n-i", "gen_image", { label: "生图", position: { x: 400, y: 40 } });

    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={makeView()}
        nodes={[p, img]}
        edges={[]}
        templates={SAMPLE_TEMPLATES}
        selectedNodeIds={[]}
        onSelectNodes={onSelectNodes}
        onPatchGraph={onPatchGraph}
        onRunNodes={vi.fn()}
        onApplyTemplate={onApplyTemplate}
        onUploadAsset={onUploadAsset}
        onError={onError}
      />,
    );

    // Cmd/Ctrl+A selects all nodes
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    expect(onSelectNodes).toHaveBeenCalledWith(["n-p", "n-i"]);

    // Edit prompt -> fails once -> reported to onError without unhandled rejection
    const textarea = screen.getByLabelText("提示词内容");
    fireEvent.change(textarea, { target: { value: "新词" } });
    fireEvent.blur(textarea);
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));

    // Ctrl+Z undoes the node config edit
    onPatchGraph.mockClear();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [expect.objectContaining({ id: "n-p", config: expect.objectContaining({ text: "旧词" }) })],
      }),
    );

    // Optimistic node drag holds dropped coordinates before server nodes prop updates
    const pCard = document.querySelector<HTMLDivElement>('[data-node-id="n-p"]')!;
    fireEvent.pointerDown(pCard, { clientX: 100, clientY: 100, button: 0 });
    fireEvent.pointerMove(window, { clientX: 192, clientY: 146 });
    fireEvent.pointerUp(window, { clientX: 192, clientY: 146 });
    expect(pCard.style.transform).not.toBe("translate3d(40px, 40px, 0)");

    // Assets tab upload input restricts to image/png,jpeg,webp + audio/mpeg,wav (no video/*)
    fireEvent.click(screen.getByRole("tab", { name: "资产" }));
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(fileInput.accept).not.toContain("video");
    expect(fileInput.accept).toContain("image/png");
    expect(fileInput.accept).toContain("audio/mpeg");

    // Templates tab requires confirmation when canvas already has nodes
    fireEvent.click(screen.getByRole("tab", { name: "模板" }));
    fireEvent.click(screen.getByRole("button", { name: "一键套用" }));
    expect(onApplyTemplate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "追加到画布" }));
    expect(onApplyTemplate).toHaveBeenCalledWith("builtin-short-film", false);

    // OS file drag-and-drop onto canvas uploads supported image
    const canvasViewport = screen.getByTestId("workflow-canvas").children[1]!;
    const pngFile = new File(["png"], "ref.png", { type: "image/png" });
    fireEvent.drop(canvasViewport, {
      dataTransfer: {
        getData: () => "",
        files: [pngFile],
        types: ["Files"],
      },
    });
    expect(onUploadAsset).toHaveBeenCalledWith(pngFile);
  });

  test("unlocks free ambient gen_sfx & local FFmpeg proc_upscale, renders proc_extract_frame & compose_cut continuity controls, and runs Flow last-frame continuation without mixing in image_ref", async () => {
    const onPatchGraph = vi.fn();
    const onRunNodes = vi.fn();
    const onSelectNodes = vi.fn();

    const localProviders: ProvidersView = {
      creative: {
        audioReady: false,
        openaiReady: false,
        apiMusicReady: false,
        subscriptionMusic: false,
        sfx: false,
        ambient: true,
        engine: false,
        edge: false,
        upscale: true,
        upscaleMode: "local",
      },
      kinds: SAMPLE_PROVIDERS.kinds,
    };

    const anchorNode = makeNode("n-anchor", "source_asset", {
      label: "主角定妆",
      position: { x: 40, y: 40 },
      config: { mediaKind: "image", name: "主角定妆.png", blobSha: "sha-anchor" },
    });
    const vidNode = makeNode("n-vid", "gen_video", {
      label: "镜头 01",
      position: { x: 420, y: 40 },
      status: "succeeded",
      outputData: { blobSha: "sha-vid-1" },
      config: {
        provider: "flow-video",
        model: "veo-3",
        aspect: "9:16",
        durationSec: 8,
        prompt: "镜头缓缓推进",
      },
    });
    const extractNode = makeNode("n-ext", "proc_extract_frame", {
      label: "提取尾帧",
      position: { x: 800, y: 40 },
      status: "succeeded",
      outputData: { blobSha: "sha-frame-1", timeSec: 4.92 },
      config: { position: "last", offsetSec: 0.08, timeSec: 0 },
    });
    const sfxNode = makeNode("n-sfx", "gen_sfx", {
      label: "环境音",
      position: { x: 40, y: 440 },
      config: { mode: "ambient", sound: "rain", seconds: 5, prompt: "" },
    });
    const upscaleNode = makeNode("n-up", "proc_upscale", {
      label: "画质超分",
      position: { x: 420, y: 440 },
      config: { scale: "1080p" },
    });
    const cutNode = makeNode("n-cut", "compose_cut", {
      label: "成片合成",
      position: { x: 800, y: 440 },
      config: { resolution: "1080p", subtitles: "burn", grade: "none", seamTrimSec: 0 },
    });

    const edges = [
      makeEdge("e-ref", "n-anchor", "image", "n-vid", "image_ref"),
    ];

    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={makeView()}
        providers={localProviders}
        nodes={[anchorNode, vidNode, extractNode, sfxNode, upscaleNode, cutNode]}
        edges={edges}
        selectedNodeIds={[]}
        onSelectNodes={onSelectNodes}
        onPatchGraph={onPatchGraph}
        onRunNodes={onRunNodes}
      />,
    );

    // 1. Palette unlocks gen_sfx ("环境音免费") & proc_upscale ("本地免费") and includes proc_extract_frame ("视频抽帧")
    const palette = screen.getByLabelText("工作流积木与模板面板");
    expect(palette).toHaveTextContent("环境音免费");
    expect(palette).toHaveTextContent("本地免费");
    expect(palette).toHaveTextContent("视频抽帧");

    // Clicking gen_sfx in palette when creative.sfx === false initializes ambient mode
    const addSfxBtn = Array.from(palette.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("AI 音效 / 环境音"),
    )!;
    fireEvent.click(addSfxBtn);
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            kind: "gen_sfx",
            config: expect.objectContaining({ mode: "ambient", sound: "rain", seconds: 5 }),
          }),
        ],
      }),
    );

    // 2. gen_sfx node runs in ambient mode without prompt, disables AI SFX with hint, and switches preset
    onPatchGraph.mockClear();
    const sfxModeSelect = screen.getByLabelText("音效模式") as HTMLSelectElement;
    const sfxOption = Array.from(sfxModeSelect.options).find((o) => o.value === "sfx");
    expect(sfxOption?.disabled).toBe(true);
    expect(sfxOption?.textContent).toContain("暂未开通");

    fireEvent.change(screen.getByLabelText("环境音预设"), { target: { value: "sea" } });
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            id: "n-sfx",
            config: expect.objectContaining({ mode: "ambient", sound: "sea" }),
          }),
        ],
      }),
    );

    const sfxCard = document.querySelector('[data-node-id="n-sfx"]')!;
    fireEvent.click(sfxCard.querySelector<HTMLButtonElement>('button[title="仅运行此节点"]')!);
    expect(onRunNodes).toHaveBeenCalledWith("single", ["n-sfx"]);

    // 3. proc_upscale displays local enhancement engine label and patches lowercase "4k"
    onPatchGraph.mockClear();
    const upCard = document.querySelector('[data-node-id="n-up"]')!;
    expect(upCard).toHaveTextContent("本地高清增强 · 0 积分");
    fireEvent.click(
      Array.from(upCard.querySelectorAll("button")).find((b) => b.textContent === "4K")!,
    );
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            id: "n-up",
            config: expect.objectContaining({ scale: "4k" }),
          }),
        ],
      }),
    );

    // 4. proc_extract_frame renders timecode, switches offset & position
    onPatchGraph.mockClear();
    const extCard = document.querySelector('[data-node-id="n-ext"]')!;
    expect(extCard).toHaveTextContent("4.92s");
    fireEvent.click(
      Array.from(extCard.querySelectorAll("button")).find((b) => b.textContent === "精确末帧 0s")!,
    );
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            id: "n-ext",
            config: expect.objectContaining({ offsetSec: 0 }),
          }),
        ],
      }),
    );
    fireEvent.click(
      Array.from(extCard.querySelectorAll("button")).find((b) => b.textContent === "首帧")!,
    );
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            id: "n-ext",
            config: expect.objectContaining({ position: "first" }),
          }),
        ],
      }),
    );

    // 5. compose_cut switches grade & toggles seamTrimSec
    onPatchGraph.mockClear();
    fireEvent.change(screen.getByLabelText("影调统一"), { target: { value: "film" } });
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            id: "n-cut",
            config: expect.objectContaining({ grade: "film" }),
          }),
        ],
      }),
    );
    onPatchGraph.mockClear();
    const cutCard = document.querySelector('[data-node-id="n-cut"]')!;
    fireEvent.click(
      Array.from(cutCard.querySelectorAll("button")).find((b) => b.textContent?.includes("接力微裁"))!,
    );
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            id: "n-cut",
            config: expect.objectContaining({ seamTrimSec: 0.08 }),
          }),
        ],
      }),
    );

    // 6. One-click "尾帧续拍" creates proc_extract_frame + gen_video, wires video->extract->nextVideo, keeps references on the parent, and supports single-step Ctrl+Z undo
    onPatchGraph.mockClear();
    onSelectNodes.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "尾帧续拍" }));
    expect(onPatchGraph).toHaveBeenCalledTimes(1);
    const patch = onPatchGraph.mock.calls[0]![0];
    expect(patch.upsertNodes).toHaveLength(2);
    const createdExtract = patch.upsertNodes.find((n: { kind: string }) => n.kind === "proc_extract_frame");
    const createdNextVid = patch.upsertNodes.find((n: { kind: string }) => n.kind === "gen_video");
    expect(createdExtract).toMatchObject({
      kind: "proc_extract_frame",
      label: "提取尾帧",
      config: expect.objectContaining({ position: "last", offsetSec: 0.08 }),
    });
    expect(createdNextVid).toMatchObject({
      kind: "gen_video",
      label: "续拍镜头",
      config: expect.objectContaining({
        aspect: "9:16",
        provider: "flow-video",
        model: "veo-3",
        durationSec: 8,
      }),
    });
    expect(patch.upsertEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceNodeId: "n-vid",
          sourcePort: "video",
          targetNodeId: createdExtract.id,
          targetPort: "video",
        }),
        expect.objectContaining({
          sourceNodeId: createdExtract.id,
          sourcePort: "image",
          targetNodeId: createdNextVid.id,
          targetPort: "image",
        }),
      ]),
    );
    expect(patch.upsertEdges).toHaveLength(2);
    expect(patch.upsertEdges).not.toContainEqual(expect.objectContaining({ targetPort: "image_ref" }));
    expect(onSelectNodes).toHaveBeenCalledWith([createdNextVid.id]);

    // Ctrl+Z undoes the entire continuation chain in one step
    onPatchGraph.mockClear();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        deleteNodeIds: [createdExtract.id, createdNextVid.id],
        deleteEdgeIds: expect.arrayContaining(patch.upsertEdges.map((e: { id: string }) => e.id)),
      }),
    );
  });

  test("OCV5-1546: proc_upscale renders Flow AI badge, fallback hint, completed flow engine, and ffmpeg fallback reason", () => {
    const flowProviders: ProvidersView = {
      creative: {
        audioReady: false,
        openaiReady: false,
        apiMusicReady: false,
        subscriptionMusic: false,
        sharedUpscale: true,
        sfx: false,
        ambient: true,
        engine: false,
        edge: true,
        upscale: true,
        upscaleMode: "flow",
        localUpscaleFallback: true,
      },
      kinds: SAMPLE_PROVIDERS.kinds,
    };

    const upIdle = makeNode("n-up-idle", "proc_upscale", {
      label: "待执行超分",
      position: { x: 40, y: 40 },
      config: { scale: "1080p" },
    });
    const upFlowDone = makeNode("n-up-flow", "proc_upscale", {
      label: "Flow 已完成",
      position: { x: 420, y: 40 },
      status: "succeeded",
      config: { scale: "4k" },
      outputData: { engine: "flow", scale: "4k", mediaKind: "video", blobSha: "sha-up-flow" },
    });
    const upFallbackDone = makeNode("n-up-fb", "proc_upscale", {
      label: "回退本地超分",
      position: { x: 800, y: 40 },
      status: "succeeded",
      config: { scale: "4k" },
      outputData: {
        engine: "ffmpeg",
        scale: "4k",
        mediaKind: "image",
        blobSha: "sha-up-fb",
        fallbackReason: "FLOW_UPSCALE_EXPIRED",
      },
    });

    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={makeView()}
        providers={flowProviders}
        nodes={[upIdle, upFlowDone, upFallbackDone]}
        edges={[]}
        selectedNodeIds={[]}
        onSelectNodes={vi.fn()}
        onPatchGraph={vi.fn()}
        onRunNodes={vi.fn()}
      />,
    );

    const palette = screen.getByLabelText("工作流积木与模板面板");
    expect(palette).toHaveTextContent("Flow AI");

    const idleCard = document.querySelector('[data-node-id="n-up-idle"]')!;
    expect(idleCard).toHaveTextContent("Google Flow AI 超分");
    expect(idleCard).toHaveTextContent("非 Flow 素材自动使用本地高清增强");

    const flowCard = document.querySelector('[data-node-id="n-up-flow"]')!;
    expect(flowCard).toHaveTextContent("Google Flow AI 超分");
    expect(flowCard).not.toHaveTextContent("非 Flow 素材自动使用本地高清增强");

    const fbCard = document.querySelector('[data-node-id="n-up-fb"]')!;
    expect(fbCard).toHaveTextContent("本地高清增强 · 0 积分");
    expect(fbCard).toHaveTextContent("Flow 素材已过期，已改用本地增强。");
    expect(fbCard).not.toHaveTextContent("FLOW_UPSCALE_EXPIRED");
    expect(screen.queryByTitle("FLOW_UPSCALE_EXPIRED")).toBeNull();
  });
});

describe("StudioTimelineEditor", () => {
  test("Sound takes map to narration, instrumental and effect tracks without replacing unrelated clips", async () => {
    const onExportCompose = vi.fn();
    const channels = ["gen_tts", "gen_music", "gen_sfx"] as const;
    render(<StudioTimelineEditor
      auth={makeAuth()}
      view={makeView()}
      nodes={[
        makeNode("video", "gen_video", { config: { durationSec: 10 } }),
        ...channels.map(kind => makeNode(kind, kind, { config: { channel: "sound", seconds: 4 } })),
        makeNode("cut", "compose_cut"),
      ]}
      edges={[
        makeEdge("v", "video", "video", "cut", "video"),
        ...channels.map(kind => makeEdge(kind, kind, "audio", "cut", "audio")),
      ]}
      preferredComposeId="cut"
      timeline={{ clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" }}
      onSaveTimeline={vi.fn()}
      onExportCompose={onExportCompose}
    />);
    fireEvent.click(screen.getByText("合成导出成片"));
    await waitFor(() => expect(onExportCompose).toHaveBeenCalledTimes(1));
    const [, cut] = onExportCompose.mock.calls[0] as [string, WorkflowTimeline];
    expect(cut.audioTracks).toEqual(expect.arrayContaining(["voice", "music", "sfx"].map(kind =>
      expect.objectContaining({ kind, durationSec: 4 }))));
    expect(cut.clips.map(c => c.nodeId)).toEqual(["video"]);
  });
  test("OCV5-1572: initial track contains only this cut's inputs; other versions remain opt-in", async () => {
    const renderCut = (preferredComposeId?: string, saved?: WorkflowTimeline) => {
      const onExportCompose = vi.fn();
      const ui = render(
        <StudioTimelineEditor
          auth={makeAuth()}
          view={makeView()}
          nodes={[
            makeNode("other", "gen_video", { label: "另一版", config: { durationSec: 8 } }),
            makeNode("a", "gen_video", { label: "穿云", config: { durationSec: 5 } }),
            makeNode("b", "gen_video", { label: "天宫", config: { durationSec: 5 } }),
            makeNode("other-voice", "gen_tts", { label: "另一段旁白" }),
            makeNode("draft", "compose_cut", { label: "草稿合成" }),
            makeNode("done", "compose_cut", { label: "本片合成", activeTakeId: "movie", status: "succeeded" }),
          ]}
          edges={[
            makeEdge("e1", "other", "video", "draft", "video"),
            makeEdge("e2", "a", "video", "done", "video"),
            makeEdge("e3", "b", "video", "done", "video"),
            makeEdge("e4", "other-voice", "audio", "draft", "audio"),
          ]}
          preferredComposeId={preferredComposeId}
          timeline={saved ?? { clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" }}
          onSaveTimeline={vi.fn()}
          onExportCompose={onExportCompose}
        />,
      );
      return { ui, onExportCompose };
    };
    const film = renderCut();
    expect(screen.getByText(/总时长 0:10/)).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "另一版" })).toBeVisible();
    fireEvent.click(screen.getByText("合成导出成片"));
    await waitFor(() => expect(film.onExportCompose).toHaveBeenCalledTimes(1));
    const [id, cut] = film.onExportCompose.mock.calls[0] as [string, WorkflowTimeline];
    expect(id).toBe("done");
    expect(cut.composeNodeId).toBe("done");
    expect(cut.clips.map(c => c.nodeId)).toEqual(["a", "b"]);
    expect(cut.audioTracks).toHaveLength(0);
    film.ui.unmount();
    const draft = renderCut("draft", cut);
    expect(screen.getByText(/总时长 0:08/)).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(screen.getByText("合成导出成片"));
    expect(screen.getByRole("dialog", { name: "替换项目时间轴？" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(draft.onExportCompose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("合成导出成片"));
    fireEvent.click(screen.getByRole("button", { name: "替换时间轴" }));
    await waitFor(() => expect(draft.onExportCompose).toHaveBeenCalledTimes(1));
  });

  test("supports clip reordering, in/out trimming, transition change, audio gain/ducking, and save/export", async () => {
    const onSaveTimeline = vi.fn();
    const onExportCompose = vi.fn();

    const vid1 = makeNode("v1", "gen_video", { label: "镜头 01", config: { durationSec: 6 } });
    const vid2 = makeNode("v2", "gen_video", { label: "镜头 02", config: { durationSec: 5 } });
    const bgm = makeNode("m1", "gen_music", { label: "雨夜钢琴" });
    const cut = makeNode("cut1", "compose_cut", { label: "成片合成" });

    const initialTimeline: WorkflowTimeline = {
      clips: [
        { id: "c1", nodeId: "v1", label: "镜头 01", inSec: 0, outSec: 6, durationSec: 6, transition: "cut" },
        { id: "c2", nodeId: "v2", label: "镜头 02", inSec: 0, outSec: 5, durationSec: 5, transition: "cut" },
      ],
      audioTracks: [
        {
          id: "a1",
          kind: "music",
          nodeId: "m1",
          label: "雨夜钢琴",
          startSec: 0,
          durationSec: 11,
          gain: 0.8,
          ducking: false,
          muted: false,
        },
      ],
      resolution: "1080p",
      subtitles: "burn",
    };

    render(
      <StudioTimelineEditor
        auth={makeAuth()}
        view={makeView()}
        nodes={[vid1, vid2, bgm, cut]}
        edges={[
          makeEdge("e1", "v1", "video", "cut1", "video"),
          makeEdge("e2", "v2", "video", "cut1", "video"),
          makeEdge("e3", "m1", "audio", "cut1", "audio"),
        ]}
        timeline={initialTimeline}
        onSaveTimeline={onSaveTimeline}
        onExportCompose={onExportCompose}
      />,
    );

    // Total initial duration is 11s (0:11)
    expect(screen.getByText(/总时长 0:11/)).toBeInTheDocument();

    // Trim first clip: inSec = 1, outSec = 4 -> clip length becomes 3s, total = 8s
    fireEvent.change(screen.getByLabelText("入点"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("出点"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "淡入淡出" }));
    expect(screen.getByText(/总时长 0:08/)).toBeInTheDocument();

    // Move first clip right -> order becomes [c2, c1]
    fireEvent.click(screen.getByRole("button", { name: "右移 镜头 01" }));
    const clipItems = screen.getAllByRole("listitem");
    expect(clipItems[0]).toHaveAttribute("data-clip-id", "c2");
    expect(clipItems[1]).toHaveAttribute("data-clip-id", "c1");

    // Adjust audio gain to 150%, enable ducking, toggle mute on/off
    const gainSlider = screen.getByLabelText("雨夜钢琴 音量增益");
    fireEvent.change(gainSlider, { target: { value: "150" } });
    expect(screen.getByText("150%")).toBeInTheDocument();

    const duckBtn = screen.getByRole("button", { name: "雨夜钢琴 人声自动闪避" });
    fireEvent.click(duckBtn);
    expect(duckBtn).toHaveAttribute("aria-pressed", "true");

    const muteBtn = screen.getByRole("button", { name: "静音 雨夜钢琴" });
    fireEvent.click(muteBtn);
    expect(muteBtn).toHaveAttribute("aria-pressed", "true");

    // Save timeline
    fireEvent.click(screen.getByRole("button", { name: "保存剪辑" }));
    await waitFor(() => expect(onSaveTimeline).toHaveBeenCalledTimes(1));

    const savedArg = onSaveTimeline.mock.calls[0]![0] as WorkflowTimeline;
    expect(savedArg.clips.map((c) => c.id)).toEqual(["c2", "c1"]);
    expect(savedArg.clips[1]).toMatchObject({ inSec: 1, outSec: 4, transition: "fade" });
    expect(savedArg.audioTracks[0]).toMatchObject({ gain: 1.5, ducking: true, muted: true });

    // Export compose triggers compose_cut node run
    fireEvent.click(screen.getByRole("button", { name: "合成导出成片" }));
    await waitFor(() =>
      expect(onExportCompose).toHaveBeenCalledWith("cut1", expect.objectContaining({ resolution: "1080p" })),
    );

    // An unversioned callback must not rehydrate the old input between save and export.
    const exported = onExportCompose.mock.calls[0]![1] as WorkflowTimeline;
    expect(exported.clips).toEqual(savedArg.clips);
    expect(exported.audioTracks).toEqual(savedArg.audioTracks);

    // Removing a clip allows re-adding it from canvas video nodes
    fireEvent.click(screen.getByRole("button", { name: "移除 镜头 02" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "镜头 02" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  test("avoids double PATCH on export, confirms dirty leave, supports scrubbing, audio startSec, hides voice ducking, and handles empty/image candidates", async () => {
    const onSaveTimeline = vi.fn();
    const onExportCompose = vi.fn().mockResolvedValue(undefined);
    const onBackToCanvas = vi.fn();
    const onDirtyChange = vi.fn();

    const img1 = makeNode("img1", "gen_image", { label: "海报成图", activeTakeId: "t-img" });
    const tts1 = makeNode("tts1", "gen_tts", { label: "主讲配音" });
    const cut = makeNode("cut1", "compose_cut", { label: "成片合成" });

    const view = makeView({
      takes: [
        {
          id: "t-img",
          ownerKind: "shot_frame",
          ownerId: "img1",
          version: 1,
          provider: "flow-image",
          model: "nano-banana-3",
          op: "image.generate",
          status: "succeeded",
          errorCode: null,
          costCredits: "10",
          qa: null,
          blobSha: "sha-img1",
          createdAt: "2026-12-18T00:00:00Z",
          finishedAt: "2026-12-18T00:00:05Z",
        },
      ],
    });

    const emptyTimeline: WorkflowTimeline = {
      clips: [],
      audioTracks: [
        {
          id: "a-voice",
          kind: "voice",
          nodeId: "tts1",
          label: "主讲配音",
          startSec: 0,
          durationSec: 4,
          gain: 1,
          ducking: false,
          muted: false,
        },
      ],
      resolution: "1080p",
      subtitles: "burn",
    };

    render(
      <StudioTimelineEditor
        auth={makeAuth()}
        view={view}
        nodes={[img1, tts1, cut]}
        edges={[]}
        timeline={emptyTimeline}
        onSaveTimeline={onSaveTimeline}
        onExportCompose={onExportCompose}
        onBackToCanvas={onBackToCanvas}
        onDirtyChange={onDirtyChange}
      />,
    );

    // Voice track hides meaningless ducking toggle and supports startSec editing
    expect(screen.queryByRole("button", { name: /人声自动闪避/ })).not.toBeInTheDocument();
    const startInput = screen.getByLabelText("主讲配音 起始时间");
    fireEvent.change(startInput, { target: { value: "1.5" } });
    expect(onDirtyChange).toHaveBeenCalledWith(true);

    // Ready image node appears as one-click addable visual candidate
    fireEvent.click(screen.getByRole("button", { name: "海报成图" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);

    // Scrubber slider seeks playhead via keyboard
    const slider = screen.getByRole("slider", { name: "时间轴播放进度" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuenow", "0.5");

    // Clicking Back while dirty prompts confirmation instead of leaving immediately
    fireEvent.click(screen.getByRole("button", { name: "返回画布" }));
    expect(onBackToCanvas).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog", { name: "未保存剪辑确认" })).toBeInTheDocument();

    // Export calls onExportCompose directly without duplicating onSaveTimeline
    fireEvent.click(screen.getByRole("button", { name: "合成导出成片" }));
    await waitFor(() => expect(onExportCompose).toHaveBeenCalledTimes(1));
    expect(onSaveTimeline).not.toHaveBeenCalled();
    expect(onExportCompose).toHaveBeenCalledWith(
      "cut1",
      expect.objectContaining({
        audioTracks: [expect.objectContaining({ startSec: 1.5 })],
      }),
    );
  });
});

test("结果不确定时，单节点重试须确认可能重复扣费", async () => {
  const onRunNodes = vi.fn();
  const node = makeNode("uncertain", "source_prompt", {
    status: "failed", lastError: "SOUND_UNCERTAIN: timeout", config: { text: "测试" },
  });
  render(<WorkflowCanvas auth={makeAuth()} view={makeView()} providers={SAMPLE_PROVIDERS}
    nodes={[node]} edges={[]} selectedNodeIds={[]} onSelectNodes={vi.fn()}
    onPatchGraph={vi.fn()} onRunNodes={onRunNodes} />);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("再次扣费");
  expect(onRunNodes).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "再次生成" }));
  await waitFor(() => expect(onRunNodes).toHaveBeenCalledWith("single", ["uncertain"]));
});

describe("OCV5-1711 gen_tts voice catalog, semantic search, and legacy voice warning", () => {
  test("TTS_VOICE_PRESETS removes retired presenter_* IDs and exposes full 30 Gemini & 13 OpenAI voices", () => {
    const minimaxIds = TTS_VOICE_PRESETS.minimax!.map((v) => v.id);
    expect(minimaxIds).not.toContain("presenter_male");
    expect(minimaxIds).not.toContain("presenter_female");
    expect(minimaxIds).toEqual(
      expect.arrayContaining([
        "Chinese (Mandarin)_News_Anchor",
        "Chinese (Mandarin)_Radio_Host",
        "Chinese (Mandarin)_Warm_Bestie",
        "female-yujie",
        "female-tianmei",
        "female-shaonv",
        "male-qn-jingying",
        "male-qn-qingse",
      ]),
    );
    expect(TTS_VOICE_PRESETS.gemini).toHaveLength(30);
    expect(TTS_VOICE_PRESETS.openai).toHaveLength(13);

    const hybridCaps = buildTtsChannelOptions({
      kinds: [],
      creative: {
        sharedAudio: true,
        audioReady: false,
        openaiReady: true,
        sfx: false,
        engine: false,
        edge: false,
        upscale: false,
      },
    });
    expect(hybridCaps.options.find((o) => o.value === "gemini")?.disabled).toBe(true);
    expect(hybridCaps.options.find((o) => o.value === "openai")?.disabled).toBe(false);
  });

  test("studioApi.listVoices caches session catalog lists while keeping q semantic queries live and abortable", async () => {
    const auth = makeAuth();
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      calls.push(String(url));
      const parsed = new URL(String(url), "http://localhost");
      const q = parsed.searchParams.get("q");
      const body: StudioVoicesResponse = {
        voices: [
          {
            id: q ? "Chinese (Mandarin)_Radio_Host" : "Chinese (Mandarin)_News_Anchor",
            name: q ? "电台男主播" : "新闻女声",
            channel: "minimax",
            source: "system",
            description: ["专业播报声线"],
            ready: true,
          },
        ],
        total: 1,
        mode: q ? "semantic" : "list",
        channels: {
          minimax: { ready: true, count: 327 },
          gemini: { ready: true, count: 30 },
          openai: { ready: true, count: 13 },
          edge: { ready: false, count: 3 },
        },
      };
      return Response.json(body, { status: 200 });
    });

    const [first, second] = await Promise.all([
      studioApi.listVoices(auth, { channel: "all", includeUnavailable: true }),
      studioApi.listVoices(auth, { channel: "all", includeUnavailable: true }),
    ]);
    expect(first.voices[0]?.id).toBe("Chinese (Mandarin)_News_Anchor");
    expect(second.voices[0]?.id).toBe("Chinese (Mandarin)_News_Anchor");
    expect(calls).toHaveLength(1);

    const searchRes = await studioApi.listVoices(auth, { channel: "minimax", q: "磁性男主播" });
    expect(searchRes.mode).toBe("semantic");
    expect(calls).toHaveLength(2);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      studioApi.listVoices(auth, { channel: "minimax", q: "温婉女声" }, aborted.signal),
    ).rejects.toThrow();
    expect(calls).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  test("browses grouped owned + 327+ system voices, runs bilingual semantic search, and flags legacy presenter_female non-destructively", async () => {
    const onPatchGraph = vi.fn();
    const listSpy = vi.spyOn(studioApi, "listVoices").mockImplementation(async (_auth, params) => {
      if (params?.q) {
        return {
          voices: [
            {
              id: "Chinese (Mandarin)_Gentle_Documentary",
              name: "温婉纪录片女声",
              channel: "minimax",
              source: "system",
              description: ["温柔克制的人文纪录片女旁白，适合历史与自然解说"],
              language: "zh-CN",
              gender: "female",
              ready: true,
              score: 0.94,
            },
          ],
          total: 1,
          mode: "semantic",
          channels: {
            minimax: { ready: true, count: 328 },
            gemini: { ready: true, count: 30 },
            openai: { ready: true, count: 13 },
            edge: { ready: false, count: 3 },
          },
        };
      }
      return {
        voices: [
          {
            id: "oc42xownedvoice1",
            name: "品牌定制女声",
            channel: "minimax",
            source: "owned",
            description: ["用户复刻音色"],
            ready: true,
          },
          {
            id: "Chinese (Mandarin)_News_Anchor",
            name: "新闻女声",
            channel: "minimax",
            source: "system",
            description: ["标准知性女主播声线"],
            ready: true,
          },
          {
            id: "Chinese (Mandarin)_Radio_Host",
            name: "电台男主播",
            channel: "minimax",
            source: "system",
            description: ["沉稳磁性男主播声线"],
            ready: true,
          },
        ],
        total: 3,
        mode: "list",
        channels: {
          minimax: { ready: true, count: 3 },
          gemini: { ready: true, count: 30 },
          openai: { ready: true, count: 13 },
          edge: { ready: false, count: 3 },
        },
      };
    });

    const legacyNode = makeNode("tts-legacy", "gen_tts", {
      label: "主旁白",
      config: { channel: "minimax", voiceId: "presenter_female", text: "开场旁白" },
    });
    const view = makeView({
      assets: [
        {
          id: "asset-v1",
          kind: "voice",
          name: "导演试音复刻",
          locked: false,
          descriptor: "沉静电影感旁白",
          blobSha: "sha-voice",
          voiceId: "oc42xprojvoice02",
          meta: {},
          createdAt: "2026-12-20T00:00:00Z",
        },
      ],
    });

    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={view}
        providers={SAMPLE_PROVIDERS}
        nodes={[legacyNode]}
        edges={[]}
        selectedNodeIds={[]}
        onSelectNodes={vi.fn()}
        onPatchGraph={onPatchGraph}
        onRunNodes={vi.fn()}
      />,
    );

    // Non-destructive warning for retired presenter_female: never mutates node config automatically
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1));
    expect(onPatchGraph).not.toHaveBeenCalled();
    expect(screen.getByLabelText("音色")).toHaveValue("presenter_female");
    expect(screen.getByText(/presenter_female.*已失效或不可用/)).toBeInTheDocument();

    // One-click reselect opens grouped voice picker Popover
    fireEvent.click(screen.getByRole("button", { name: "一键重选" }));
    expect(await screen.findByText(/我的音色 \/ 项目音色/)).toBeInTheDocument();
    expect(screen.getByText("品牌定制女声")).toBeInTheDocument();
    expect(screen.getByText("导演试音复刻")).toBeInTheDocument();
    expect(screen.getByText(/MiniMax 系统音色/)).toBeInTheDocument();

    // Semantic search debounces q= call and displays matched voice + description
    const searchInput = screen.getByLabelText("搜索音色");
    fireEvent.change(searchInput, { target: { value: "温婉纪录片女声" } });
    expect(await screen.findByText("温婉纪录片女声")).toBeInTheDocument();
    expect(screen.getByText(/语义匹配/)).toBeInTheDocument();
    expect(listSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ channel: "minimax", q: "温婉纪录片女声" }),
      expect.any(AbortSignal),
    );

    // Selecting the matched voice updates config cleanly
    fireEvent.click(screen.getByRole("option", { name: /温婉纪录片女声/ }));
    expect(onPatchGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        upsertNodes: [
          expect.objectContaining({
            id: "tts-legacy",
            config: expect.objectContaining({
              voiceId: "Chinese (Mandarin)_Gentle_Documentary",
              voice: "Chinese (Mandarin)_Gentle_Documentary",
            }),
          }),
        ],
      }),
    );
  });
});



test("A/B starts unselected, rejects empty ports, and marks an explicit adoption", () => {
  const onPatchGraph = vi.fn();
  const graph = {
    auth: makeAuth(), view: makeView(), providers: SAMPLE_PROVIDERS,
    nodes: [
      makeNode("cmp", "compare_select", { config: { selectedSlot: "" } }),
      makeNode("img", "source_asset", { config: { mediaKind: "image", blobSha: "b".repeat(64) } }),
    ],
    edges: [makeEdge("cmp-ref", "img", "image", "cmp", "in_b")],
    selectedNodeIds: [], onSelectNodes: vi.fn(), onPatchGraph, onRunNodes: vi.fn(),
  };
  render(<WorkflowCanvas {...graph} />);
  expect(screen.getByText(/先看候选/)).toBeInTheDocument();
  const a = screen.getByRole("button", { name: /采纳方案 A/ });
  expect(a).toBeDisabled();
  expect(a).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(screen.getByRole("button", { name: /采纳方案 B/ }));
  expect(onPatchGraph).toHaveBeenCalledWith(expect.objectContaining({
    upsertNodes: [expect.objectContaining({ id: "cmp", config: { selectedSlot: "in_b" } })],
  }));
});

test("batch and individual guards pause new candidate or AI work but permit direct renders", () => {
  const source = makeNode("source", "gen_video");
  const compare = makeNode("compare", "compare_select");
  const render = makeNode("render", "compose_cut");
  const auto = makeNode("auto", "compose_cut", { config: { editMode: "ai_first_cut" } });
  const nodes = [source, compare, render, auto];
  const edges = [
    makeEdge("choice", "source", "video", "compare", "in_a"),
    makeEdge("accepted", "compare", "out", "render", "video"),
  ];
  const paused = (node: WorkflowNode, filmFeatures: ProvidersView["filmFeatures"]) =>
    pausedFilmNode(node, nodes, edges, { ...SAMPLE_PROVIDERS, filmFeatures });
  expect(paused(source, { candidates: false })).toBe(true);
  expect(paused(render, { candidates: false, revisions: false, review: false })).toBe(false);
  expect(paused(auto, { revisions: false })).toBe(true);
  expect(paused(auto, { review: false })).toBe(true);
  expect(paused({ ...auto, config: { ...auto.config, verifyFinalCut: false } }, { review: false })).toBe(false);
  expect(paused(auto, undefined)).toBe(false);
});

test("paused film features keep applied selections and QA reports visible without starting new work", () => {
  const onRunNodes = vi.fn();
  const onPatchGraph = vi.fn();
  const graph = {
    auth: makeAuth(), view: makeView(), selectedNodeIds: [], onSelectNodes: vi.fn(), onRunNodes, onPatchGraph,
    nodes: [
      makeNode("cmp", "compare_select", { label: "旧版对比", config: { selectedSlot: "in_b" } }),
      makeNode("qa", "qa_inspect", { label: "已审镜头", status: "succeeded",
        outputData: { passed: true, summary: "接缝平顺" } }),
      makeNode("img", "source_asset", { config: { mediaKind: "image", blobSha: "b".repeat(64) } }),
    ],
    edges: [makeEdge("cmp-ref", "img", "image", "cmp", "in_b")],
  };
  const { rerender } = render(<WorkflowCanvas {...graph} providers={{
    ...SAMPLE_PROVIDERS, filmFeatures: { candidates: false, review: false },
  }} />);
  const b = screen.getByRole("button", { name: /采纳方案 B/ });
  const run = (id: string) => document.querySelector<HTMLButtonElement>(
    `[data-node-id="${id}"] button[title="仅运行此节点"]`,
  )!;
  expect(b).toBeDisabled();
  expect(b).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText("质检通过")).toBeInTheDocument();
  expect(screen.getByLabelText("复制 旧版对比")).toBeDisabled();
  expect(run("cmp")).toBeDisabled();
  expect(run("qa")).toBeDisabled();
  expect(run("img")).toBeEnabled();
  fireEvent.click(run("cmp"));
  fireEvent.click(run("qa"));
  fireEvent.click(b);
  expect(onPatchGraph).not.toHaveBeenCalled();
  expect(onRunNodes).not.toHaveBeenCalled();
  rerender(<WorkflowCanvas {...graph} providers={{ ...SAMPLE_PROVIDERS, filmFeatures: { review: false } }} />);
  expect(run("cmp")).toBeEnabled();
  expect(run("qa")).toBeDisabled();
  expect(screen.getByRole("button", { name: /采纳方案 B/ })).toBeEnabled();
  rerender(<WorkflowCanvas {...graph} providers={SAMPLE_PROVIDERS} />);
  expect(run("qa")).toBeEnabled();
});

test("Flow source conflicts are explained before running an old graph", () => {
  const onRunNodes = vi.fn();
  render(<WorkflowCanvas
    auth={makeAuth()} view={makeView()} providers={SAMPLE_PROVIDERS}
    nodes={[makeNode("v", "gen_video"), makeNode("head", "source_asset"), makeNode("ref", "source_asset")]}
    edges={[makeEdge("e1", "head", "image", "v", "image"), makeEdge("e2", "ref", "image", "v", "image_ref")]}
    selectedNodeIds={[]} onSelectNodes={vi.fn()} onPatchGraph={vi.fn()} onRunNodes={onRunNodes}
  />);
  expect(screen.getByText(/Flow 不能同时使用/)).toBeInTheDocument();
  expect(document.querySelector('[data-node-id="v"] button[title="仅运行此节点"]')).toBeDisabled();
  expect(onRunNodes).not.toHaveBeenCalled();
});

test("optional background music is not fetched on mount; an owned choice binds to just this node", async () => {
  const onPatchGraph = vi.fn();
  const onRunNodes = vi.fn();
  const search = vi.spyOn(studioApi, "musicSearch").mockResolvedValue({
    tracks: [{
      id: "track-1", title: "我的曲目", origin: "user-generated", artist: "", genres: [], moods: [],
      license: "AI-GENERATED", durationMs: 5000, previewSha: "a".repeat(64), licenseUrl: null, bpm: null,
      vocals: false, attributionRequired: false, attributionText: "", landingUrl: null,
      metadata: { bpm: "unknown", moods: "unknown" },
    }],
    next: null,
  });
  render(<WorkflowCanvas auth={makeAuth()} view={makeView()} providers={{ kinds: [{
    kind: "music", state: "ready", providers: [{ id: "music-mine", label: "我的音乐", state: "ready", models: [] }],
  }] }}
    nodes={[makeNode("bgm", "source_music", { config: { optional: true } })]} edges={[]}
    selectedNodeIds={[]} onSelectNodes={vi.fn()} onPatchGraph={onPatchGraph} onRunNodes={onRunNodes}
  />);
  expect(screen.getByText("当前无配乐")).toBeInTheDocument();
  expect(search).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "选择音乐" }));
  fireEvent.click(await screen.findByRole("button", { name: "选择 我的曲目" }));
  expect(onPatchGraph).toHaveBeenCalledWith(expect.objectContaining({
    upsertNodes: [expect.objectContaining({ id: "bgm", config: expect.objectContaining({
      providerId: "music-mine", trackId: "track-1", title: "我的曲目", blobSha: "",
    }) })],
  }));
  expect(onRunNodes).not.toHaveBeenCalled();
});
