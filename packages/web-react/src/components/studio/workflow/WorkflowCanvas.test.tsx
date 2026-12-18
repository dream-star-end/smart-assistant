// OCV5-1378 Unit tests for workflow DAG layout, interactive WorkflowCanvas, and StudioTimelineEditor.

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { __resetBlobTickets } from "../../../hooks/useBlobUrl";
import { createMemoryAuthSession } from "../../../lib/authSession";
import { studioApi } from "../../../lib/studio/api";
import type { ProvidersView, StudioProjectView } from "../../../lib/studio/types";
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
} from "./graphLayout";
import { StudioTimelineEditor } from "./StudioTimelineEditor";
import { WorkflowCanvas } from "./WorkflowCanvas";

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
    // No vertical overlap between imgA and imgB
    expect(layout.imgA.y + estimateNodeHeight(imgA)).toBeLessThan(layout.imgB.y);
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
    ];

    render(
      <WorkflowCanvas
        auth={makeAuth()}
        view={makeView()}
        providers={SAMPLE_PROVIDERS}
        nodes={[p, img, cmp]}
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
});

describe("StudioTimelineEditor", () => {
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

    // Removing a clip allows re-adding it from canvas video nodes
    fireEvent.click(screen.getByRole("button", { name: "移除 镜头 02" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "镜头 02" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });
});
