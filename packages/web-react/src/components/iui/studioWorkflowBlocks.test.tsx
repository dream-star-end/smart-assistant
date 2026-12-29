import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import { ToolCardActionsContext } from "../../lib/chat/tool/context";
import { extractShellStepIntent } from "../../lib/chat/tool/shellSummary";
import { type StudioIuiActions, StudioIuiContext } from "../../lib/studio/iuiContext";
import { emitStudioPush } from "../../lib/studio/push";
import { buildStoryboardWorkflowPatch, materializeWorkflowPatch } from "../../lib/studio/storyboardExpand";
import type { StudioProjectView } from "../../lib/studio/types";
import type { DirectorTurnRecord, WorkflowNode } from "../../lib/studio/workflowTypes";
import { __resetBlobTickets } from "../../hooks/useBlobUrl";
import { __resetStudioChatBridgeCache } from "./StudioChatBridge";
import { StudioProjectCardBlock } from "./StudioProjectCardBlock";
import {
  hasStudioWorkflowContent,
  renderStudioWorkflowSpec,
  StudioAssetPickerBlock,
  StudioNodeInspectorBlock,
  StudioRunConsoleBlock,
  StudioStoryboardProBlock,
  StudioTakeCompareBlock,
  StudioWorkflowPatchBlock,
} from "./StudioWorkflowBlocks";
import { studioWorkflowToMarkdown } from "./studioWorkflowMarkdown";
import {
  STUDIO_WORKFLOW_ALIASES,
  STUDIO_WORKFLOW_VALIDATORS,
  type StudioWorkflowIuiSpec,
  validateStudioWorkflowSpec,
} from "./studioWorkflowSchema";

function makeNode(over: Partial<WorkflowNode> & Pick<WorkflowNode, "id" | "kind" | "label">): WorkflowNode {
  return {
    projectId: "proj-1",
    position: { x: 0, y: 0 },
    config: {},
    status: "idle",
    stale: false,
    activeTakeId: null,
    outputData: null,
    lastError: null,
    progress: 0,
    progressLabel: "",
    groupId: null,
    createdAt: "",
    updatedAt: "",
    ...over,
  };
}

function makeStudioIui(over: Partial<StudioIuiActions> = {}): StudioIuiActions {
  const view: StudioProjectView = {
    project: {
      id: "proj-1",
      title: "赛博霓虹短片",
      brief: "雨夜霓虹街景",
      status: "running",
      autonomy: "confirm",
      aspect: "16:9",
      fps: 24,
      targetSec: 15,
      budgetCredits: "500",
      spentCredits: "20",
      reservedCredits: "0",
      settings: {},
      rev: 1,
      createdAt: "",
      updatedAt: "",
    },
    shots: [],
    lines: [],
    assets: [],
    takes: [],
    events: [],
  };

  return {
    auth: createMemoryAuthSession(vi.fn(), "test-token"),
    projectId: "proj-1",
    view,
    nodes: [
      makeNode({ id: "n-img", kind: "gen_image", label: "主视觉生图", config: { model: "gpt-image-1", aspect: "16:9" } }),
      makeNode({ id: "n-vid", kind: "gen_video", label: "图生视频", status: "running", progress: 60, progressLabel: "渲染中" }),
      makeNode({ id: "n-tts", kind: "gen_tts", label: "旁白配音", status: "failed", progress: 0, lastError: "音色额度不足" }),
      makeNode({ id: "n-idle", kind: "compose_cut", label: "最终合成", status: "idle" }),
    ],
    edges: [],
    focusNode: vi.fn(),
    applyWorkflowPatch: vi.fn(async () => ({ nodeIds: ["n-new-1", "n-new-2"] })),
    updateNodeParams: vi.fn(async () => undefined),
    runNodes: vi.fn(async () => undefined),
    selectTake: vi.fn(async () => undefined),
    expandStoryboardToWorkflow: vi.fn(async () => ({ nodeIds: ["s1", "s2", "s3"] })),
    bindAsset: vi.fn(async () => undefined),
    ...over,
  };
}

function wrapStudio(node: ReactNode, ctx: StudioIuiActions | null) {
  return ctx ? <StudioIuiContext.Provider value={ctx}>{node}</StudioIuiContext.Provider> : <>{node}</>;
}

beforeEach(() => {
  __resetBlobTickets();
  __resetStudioChatBridgeCache();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("studioWorkflowSchema validation & aliases", () => {
  it("validates all 7 component specs and resolves aliases", () => {
    expect(Object.keys(STUDIO_WORKFLOW_VALIDATORS)).toHaveLength(7);
    expect(STUDIO_WORKFLOW_ALIASES.workflow_patch).toBe("studio_workflow_patch");
    expect(STUDIO_WORKFLOW_ALIASES.studio_media_card).toBe("studio_project_card");
    expect(STUDIO_WORKFLOW_ALIASES.studio_result).toBe("studio_project_card");

    const patch = validateStudioWorkflowSpec(
      {
        type: "workflow_patch",
        title: "3步生视频",
        estimated_credits: "42",
        auto_run: false,
        nodes: [
          { ref_id: "p1", kind: "prompt", label: "提示词" },
          { ref_id: "i1", kind: "image", label: "首帧生图" },
          { ref_id: "bad", kind: "unknown_kind", label: "会被跳过" },
        ],
        connections: [{ fromRef: "p1", fromPort: "text", toRef: "i1", toPort: "text" }],
      },
      false,
    );
    expect(patch.ok).toBe(true);
    if (patch.ok && patch.spec.type === "studio_workflow_patch") {
      expect(patch.spec.estimatedCredits).toBe(42);
      expect(patch.spec.nodes.map((n) => n.kind)).toEqual(["source_prompt", "gen_image"]);
      expect(patch.spec.edges).toEqual([{ sourceRef: "p1", sourcePort: "text", targetRef: "i1", targetPort: "text" }]);
      expect(patch.notes.length).toBeGreaterThan(0);
    }

    const inspector = validateStudioWorkflowSpec(
      {
        type: "node_inspector",
        node_id: "n-img",
        aspect_ratio: "9:16",
        duration_sec: "8",
        prompt: "雨夜赛博街景",
        fields: [
          { id: "cfg", label: "引导强度", kind: "range", value: "7.5", min: 1, max: 15, step: 0.5 },
          { id: "hd", label: "高清增强", kind: "boolean", value: "true" },
          { id: "style", label: "风格", kind: "select", value: "写实", options: ["写实", "二次元"] },
        ],
      },
      false,
    );
    expect(inspector.ok).toBe(true);
    if (inspector.ok && inspector.spec.type === "studio_node_inspector") {
      expect(inspector.spec.aspect).toBe("9:16");
      expect(inspector.spec.durationSec).toBe(8);
      expect(inspector.spec.fields[0]).toMatchObject({ id: "cfg", kind: "slider", value: 7.5 });
      expect(inspector.spec.fields[1]).toMatchObject({ id: "hd", kind: "toggle", value: true });
      expect(inspector.spec.fields[2]?.options).toHaveLength(2);
    }

    const compare = validateStudioWorkflowSpec(
      {
        type: "take_compare",
        node_id: "n-vid",
        candidates: [
          { take_id: "t1", ver: "1", media_kind: "shot_video", qa_score: "92", recommended: true },
          { id: "t2", media_kind: "video", qa_score: 74, qa_note: "构图略偏" },
        ],
      },
      false,
    );
    expect(compare.ok).toBe(true);
    if (compare.ok && compare.spec.type === "studio_take_compare") {
      expect(compare.spec.takes[0]).toMatchObject({ takeId: "t1", version: 1, mediaKind: "video", qaScore: 92, recommended: true });
      expect(compare.spec.takes[1]).toMatchObject({ takeId: "t2", version: 2, qaNote: "构图略偏" });
    }

    const sb = validateStudioWorkflowSpec(
      {
        type: "storyboard_pro",
        cps: 99,
        aspect_ratio: "9:16",
        shots: [
          { no: "01", shot_type: "特写", voiceover: "雨水落进霓虹倒影", visual_prompt: "rain neon close-up", image_model: "gpt-image-1" },
        ],
      },
      false,
    );
    expect(sb.ok).toBe(true);
    if (sb.ok && sb.spec.type === "studio_storyboard_pro") {
      expect(sb.spec.cps).toBe(8);
      expect(sb.spec.aspect).toBe("9:16");
      expect(sb.spec.shots[0]?.imageModel).toBe("gpt-image-1");
    }

    const consoleSpec = validateStudioWorkflowSpec(
      { type: "run_console", node_ids: ["n1", "n1", "n2"], summary: "两步并行" },
      false,
    );
    expect(consoleSpec.ok).toBe(true);
    if (consoleSpec.ok && consoleSpec.spec.type === "studio_run_console") {
      expect(consoleSpec.spec.nodeIds).toEqual(["n1", "n2"]);
    }

    const picker = validateStudioWorkflowSpec(
      {
        type: "asset_picker",
        kind: "bgm",
        target_node_id: "n-compose",
        target_port: "audio",
        tracks: [{ track_id: "m1", name: "Synth Pulse", duration_ms: 15000, provider: "flow-music" }],
      },
      false,
    );
    expect(picker.ok).toBe(true);
    if (picker.ok && picker.spec.type === "studio_asset_picker") {
      expect(picker.spec.kind).toBe("music");
      expect(picker.spec.items[0]).toMatchObject({ id: "m1", kind: "music", durationSec: 15, providerId: "flow-music" });
    }
  });

  it("rejects invalid non-partial payloads and accepts partial streaming payloads", () => {
    expect(validateStudioWorkflowSpec({ type: "studio_workflow_patch", nodes: [], edges: [] }, false).ok).toBe(false);
    expect(validateStudioWorkflowSpec({ type: "studio_node_inspector", fields: [] }, false).ok).toBe(false);
    expect(validateStudioWorkflowSpec({ type: "studio_take_compare", nodeId: "n1", takes: [] }, false).ok).toBe(false);
    expect(validateStudioWorkflowSpec({ type: "studio_storyboard_pro", shots: [] }, false).ok).toBe(false);
    expect(validateStudioWorkflowSpec({ type: "studio_asset_picker", kind: "voice", items: [] }, false).ok).toBe(false);

    const partialPatch = validateStudioWorkflowSpec({ type: "studio_workflow_patch", nodes: [] }, true);
    expect(partialPatch.ok).toBe(true);
    if (partialPatch.ok) expect(hasStudioWorkflowContent(partialPatch.spec)).toBe(false);

    const partialInspector = validateStudioWorkflowSpec({ type: "studio_node_inspector" }, true);
    expect(partialInspector.ok).toBe(true);
    if (partialInspector.ok) expect(hasStudioWorkflowContent(partialInspector.spec)).toBe(false);
  });
});

describe("StudioWorkflowBlocks interactive callbacks", () => {
  it("StudioWorkflowPatchBlock applies once and runs those same nodes, not a new copy", async () => {
    const ctx = makeStudioIui();
    ctx.applyWorkflowPatch = vi.fn(async () => {
      const nodes = [makeNode({ id: "n-new-1", kind: "source_prompt", label: "开场文案" }),
        makeNode({ id: "n-new-2", kind: "gen_image", label: "关键帧" })];
      ctx.nodes = nodes;
      return { nodeIds: nodes.map(n => n.id) };
    });
    const spec: StudioWorkflowIuiSpec = {
      type: "studio_workflow_patch",
      title: "扩建图生视频链",
      estimatedCredits: 18,
      nodes: [
        { refId: "a", kind: "source_prompt", label: "开场文案" },
        { refId: "b", kind: "gen_image", label: "关键帧" },
      ],
      edges: [{ sourceRef: "a", sourcePort: "text", targetRef: "b", targetPort: "text" }],
    };

    render(wrapStudio(<StudioWorkflowPatchBlock spec={spec} notes={[]} streaming={false} />, ctx));
    expect(screen.getByText("开场文案")).toBeInTheDocument();
    expect(screen.getByText("关键帧")).toBeInTheDocument();
    expect(screen.getByText("预估 18 积分")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /一键落画布/ }));
    });
    expect(ctx.applyWorkflowPatch).toHaveBeenCalledWith({
      replace: undefined,
      nodes: spec.nodes,
      edges: spec.edges,
    });
    expect(screen.getByText("已应用到画布")).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: /一键落画布|落画布并运行/ })).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /运行已添加节点/ }));
    });
    expect(ctx.applyWorkflowPatch).toHaveBeenCalledTimes(1);
    expect(ctx.runNodes).toHaveBeenCalledWith("dirty", ["n-new-1", "n-new-2"]);
    expect(screen.queryByRole("button", { name: /运行已添加节点/ })).not.toBeInTheDocument();
  });

  it("StudioNodeInspectorBlock edits prompt & dynamic fields, focuses, and saves with rerun", async () => {
    const ctx = makeStudioIui();
    const spec: StudioWorkflowIuiSpec = {
      type: "studio_node_inspector",
      nodeId: "n-img",
      nodeKind: "gen_image",
      model: "gpt-image-1",
      aspect: "16:9",
      durationSec: 5,
      prompt: "初始提示词",
      fields: [
        { id: "guidance", label: "引导系数", kind: "slider", value: 7, min: 1, max: 15, step: 0.5 },
        { id: "enhance", label: "自动锐化", kind: "toggle", value: false },
        { id: "style", label: "风格预设", kind: "select", value: "写实", options: [{ label: "写实", value: "写实" }, { label: "胶片", value: "胶片" }] },
      ],
    };

    render(wrapStudio(<StudioNodeInspectorBlock spec={spec} notes={[]} streaming={false} />, ctx));

    fireEvent.click(screen.getByRole("button", { name: "定位节点" }));
    expect(ctx.focusNode).toHaveBeenCalledWith("n-img");

    fireEvent.change(screen.getByLabelText("提示词"), { target: { value: "雨夜电影感特写" } });
    fireEvent.change(screen.getByLabelText("引导系数"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("switch", { name: "自动锐化" }));
    fireEvent.click(screen.getByRole("button", { name: "9:16" }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /保存并重跑/ }));
    });
    expect(ctx.updateNodeParams).toHaveBeenCalledWith(
      "n-img",
      expect.objectContaining({
        model: "gpt-image-1",
        aspect: "9:16",
        durationSec: 5,
        prompt: "雨夜电影感特写",
        guidance: 10,
        enhance: true,
        style: "写实",
      }),
      true,
    );
    expect(screen.getByText("已保存参数并重跑节点")).toBeInTheDocument();
  });

  it("StudioTakeCompareBlock renders MediaThumb when auth & blobSha exist and calls selectTake", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ url: "/signed-take.png", expiresInSeconds: 900 })));
    const ctx = makeStudioIui();
    const spec: StudioWorkflowIuiSpec = {
      type: "studio_take_compare",
      nodeId: "n-img",
      nodeLabel: "主视觉生图",
      takes: [
        { takeId: "t1", version: 1, label: "方案A", model: "gpt-image-1", blobSha: "sha_take_1", mediaKind: "image", qaScore: 88, recommended: true },
        { takeId: "t2", version: 2, label: "方案B", model: "muse-image", mediaKind: "image", qaScore: 72 },
      ],
    };

    const { container } = render(wrapStudio(<StudioTakeCompareBlock spec={spec} notes={[]} streaming={false} />, ctx));
    await waitFor(() => expect(container.querySelector('img[src="/signed-take.png"]')).not.toBeNull());
    expect(screen.getByText("推荐")).toBeInTheDocument();
    expect(screen.getByText("QA 88")).toBeInTheDocument();

    const adoptButtons = screen.getAllByRole("button", { name: /采纳并通往下游/ });
    await act(async () => {
      fireEvent.click(adoptButtons[0]!);
    });
    expect(ctx.selectTake).toHaveBeenCalledWith("n-img", "t1");
    expect(screen.getAllByText("已采纳").length).toBeGreaterThan(0);
  });

  it("StudioStoryboardProBlock recalculates duration on speed change, edits prompt/line, and expands", async () => {
    const ctx = makeStudioIui();
    const spec: StudioWorkflowIuiSpec = {
      type: "studio_storyboard_pro",
      title: "产品发布片",
      cps: 4.5,
      aspect: "16:9",
      shots: [
        { no: "01", shotType: "远景", line: "二十个字的开场旁白用来测试语速重算效果", prompt: "City skyline dusk", duration: 4 },
      ],
    };

    render(wrapStudio(<StudioStoryboardProBlock spec={spec} notes={[]} streaming={false} />, ctx));
    expect(screen.getByText(/预计总长 00:04/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "编辑分镜" }));
    fireEvent.click(screen.getByRole("radio", { name: "沉稳 4字/s" }));
    expect(screen.getByText(/预计 5 秒/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("镜 01 画面 Prompt"), { target: { value: "Neon skyline drone shot" } });
    fireEvent.change(screen.getByLabelText("镜 01 口播台词"), { target: { value: "全新一代智能工作台正式登场。" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /加入并开拍/ }));
    });
    expect(ctx.runNodes).toHaveBeenCalledWith("dirty", ["s1", "s2", "s3"]);
    expect(ctx.expandStoryboardToWorkflow).toHaveBeenCalledWith({
      title: "产品发布片",
      aspect: "16:9",
      proposalKey: expect.stringMatching(/^iui:/),
      shots: [
        expect.objectContaining({
          no: "01",
          shotType: "远景",
          prompt: "Neon skyline drone shot",
          line: "全新一代智能工作台正式登场。",
        }),
      ],
    });
  });

  it("OCV5-1572: edited storyboard survives remount, retries only the run after an unconfirmed launch", async () => {
    const ctx = makeStudioIui({ nodes: [] });
    const spec: StudioWorkflowIuiSpec = {
      type: "studio_storyboard_pro", title: "黎明", cps: 4.5,
      shots: [{ no: "01", line: "早安", prompt: "山", duration: 5 }],
    };
    const card = () => wrapStudio(<StudioStoryboardProBlock spec={spec} notes={[]} streaming={false} />, { ...ctx });
    ctx.expandStoryboardToWorkflow = vi.fn(async input => {
      const { upsertNodes, upsertEdges, nodeIds } = materializeWorkflowPatch(buildStoryboardWorkflowPatch(input), []);
      ctx.nodes = upsertNodes.map(n => makeNode({
        ...n, id: n.id!, kind: n.kind!, label: n.label!, createdAt: "draft", updatedAt: "draft",
      }));
      ctx.edges = upsertEdges.map((e, i) => ({ ...e, id: "edge-" + i, projectId: ctx.projectId }));
      return { nodeIds };
    });
    const run = vi.fn<StudioIuiActions["runNodes"]>()
      .mockRejectedValueOnce(new Error("暂时离线")).mockResolvedValue(undefined);
    ctx.runNodes = run;
    const rendered = render(card());
    fireEvent.click(screen.getByRole("button", { name: "编辑分镜" }));
    fireEvent.change(screen.getByLabelText("镜 01 画面 Prompt"), { target: { value: "蓝色的山" } });
    fireEvent.change(screen.getByLabelText("镜 01 口播台词"), { target: { value: "风吹过山谷" } });
    const add = screen.getByRole("button", { name: "加入并开拍" });
    await act(async () => { add.click(); add.click(); });
    rendered.rerender(card());
    expect(screen.getByRole("alert")).toHaveTextContent("暂时离线");
    expect(screen.queryByRole("button", { name: /加入/ })).toBeNull();
    const ids = ctx.nodes.map(n => n.id);
    expect(ids).toHaveLength(5);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "运行已添加节点" })); });
    expect(ctx.expandStoryboardToWorkflow).toHaveBeenCalledTimes(1);
    expect(run.mock.calls).toEqual([["dirty", ids], ["dirty", ids]]);
    expect(screen.queryByRole("button", { name: "运行已添加节点" })).toBeNull();
    // No intermediate queued frame: the next push already contains a failure.
    ctx.nodes = ctx.nodes.map(n => n.kind === "gen_image" ? {
      ...n, status: "failed" as const, lastError: "FLOW_POOL_PREFLIGHT: provider debug",
    } : n);
    rendered.rerender(card());
    expect(await screen.findByRole("button", { name: "继续未完成节点" })).toBeEnabled();
    expect(screen.getByText(/未提交生成/)).toBeInTheDocument();
    rendered.unmount();
    ctx.nodes = ctx.nodes.map(n => ({
      ...n, status: "succeeded" as const, lastError: null, activeTakeId: n.kind === "compose_cut" ? "film" : null,
    }));
    render(card());
    expect(screen.getByText("蓝色的山")).toBeInTheDocument();
    expect(screen.getByText(/风吹过山谷/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /加入|运行|继续未完成/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "定位成片" }));
    expect(ctx.focusNode).toHaveBeenCalledWith(ctx.nodes.at(-1)?.id);
    expect(ctx.expandStoryboardToWorkflow).toHaveBeenCalledTimes(1);
  });

  it("OCV5-1572: direct tool changes attach to the original canvas, not a second graph or a foreign project", async () => {
    const directorTurn = {
      id: "turn", role: "assistant", status: "done", steps: [
        { id: "step", kind: "tool", tool: "update_node_params", status: "done", targetNodeIds: ["n-img"] },
      ],
    } as DirectorTurnRecord;
    const ctx = makeStudioIui({ directorTurn });
    const spec: StudioWorkflowIuiSpec = {
      type: "studio_storyboard_pro", title: "天门", cps: 4.5,
      shots: [{ no: "1", line: "云海翻涌", prompt: "日出", duration: 4 }],
    };
    const card = (projectId: string) => wrapStudio(
      <StudioStoryboardProBlock spec={{ ...spec, projectId }} notes={[]} streaming={false} />, ctx,
    );
    const r = render(card("proj-1"));
    expect(screen.getByText("导演已更新画布")).toBeVisible();
    expect(screen.queryByRole("button", { name: /加入|另建|编辑分镜/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "定位节点" }));
    expect(ctx.focusNode).toHaveBeenCalledWith("n-img");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "运行本组待更新节点" })); });
    expect(ctx.runNodes).toHaveBeenCalledWith("dirty", ["n-img"]);
    r.rerender(card("foreign"));
    expect(screen.getByText(/另一个项目/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /加入|另建|运行|定位节点/ })).toBeNull();
    expect(ctx.expandStoryboardToWorkflow).not.toHaveBeenCalled();
  });

  it("OCV5-1572: project cards do not offer another paid run for a completed or uncertain result", async () => {
    const ctx = makeStudioIui();
    ctx.view.project.status = "done";
    const spec: StudioWorkflowIuiSpec = { type: "studio_project_card", title: "结果", projectId: ctx.projectId,
      actions: ["run_dirty"], outputs: [] };
    const card = (node: WorkflowNode) => {
      const view = { ...ctx.view, workflow: { nodes: [node], edges: [], directorTurns: [],
        timeline: { clips: [], audioTracks: [], resolution: "1080p" as const, subtitles: "burn" as const } } };
      return wrapStudio(<StudioProjectCardBlock spec={spec} notes={[]} streaming={false} />, { ...ctx, view });
    };
    const node = makeNode({ id: "v", kind: "gen_video", label: "日落", status: "succeeded" });
    const r = render(card(node));
    expect(screen.queryByRole("button", { name: /继续运行/ })).toBeNull();
    r.rerender(card({ ...node, status: "failed", lastError: "FLOW_POOL_UNCERTAIN: check result" }));
    expect(screen.queryByRole("button", { name: /继续运行/ })).toBeNull();
    r.rerender(card({ ...node, stale: true }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /继续运行/ })); });
    expect(ctx.runNodes).toHaveBeenCalledWith("dirty", ["v"]);
  });

  it("OCV5-1590: queued retries do not inflate either progress bar or look like active generation", () => {
    const queued = makeNode({ id: "q", kind: "gen_video", label: "收尾", status: "queued", progress: 45, progressLabel: "等待视频名额" });
    const running = makeNode({ id: "r", kind: "gen_image", label: "主图", status: "running", progress: 60 });
    const ctx = makeStudioIui();
    const cards = (nodes: WorkflowNode[]) => {
      const view = { ...ctx.view, workflow: { nodes, edges: [], directorTurns: [],
        timeline: { clips: [], audioTracks: [], resolution: "1080p" as const, subtitles: "burn" as const } } };
      return wrapStudio(<>
        <StudioRunConsoleBlock spec={{ type: "studio_run_console", nodeIds: [] }} notes={[]} streaming={false} />
        <StudioProjectCardBlock spec={{ type: "studio_project_card", projectId: ctx.projectId, outputs: [] }} notes={[]} streaming={false} />
      </>, { ...ctx, nodes, view });
    };
    const { rerender } = render(cards([queued]));
    expect(screen.queryByText("45%")).toBeNull();
    expect(screen.getByText(/等待执行：收尾/)).toBeInTheDocument();
    expect(screen.queryByText("生成中")).toBeNull();
    for (const name of ["总运行进度", "项目制作进度"]) {
      expect(screen.getByRole("progressbar", { name })).toHaveAttribute("aria-valuenow", "0");
    }
    rerender(cards([queued, running]));
    expect(screen.getByText(/正在处理：主图/)).toBeInTheDocument();
    for (const name of ["总运行进度", "项目制作进度"]) {
      expect(screen.getByRole("progressbar", { name })).toHaveAttribute("aria-valuenow", "30");
    }
  });

  it("StudioRunConsoleBlock filters active nodes, displays errors, focuses, and retries failed nodes", async () => {
    const ctx = makeStudioIui();
    const spec: StudioWorkflowIuiSpec = {
      type: "studio_run_console",
      nodeIds: [],
      summary: "监控全图活跃任务",
    };

    render(wrapStudio(<StudioRunConsoleBlock spec={spec} notes={[]} streaming={false} />, ctx));
    expect(screen.getByText("图生视频")).toBeInTheDocument();
    expect(screen.getByText("旁白配音")).toBeInTheDocument();
    expect(screen.queryByText("最终合成")).toBeNull();
    expect(screen.getByText("音色额度不足")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "定位 图生视频" }));
    expect(ctx.focusNode).toHaveBeenCalledWith("n-vid");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试 旁白配音" }));
    });
    expect(ctx.runNodes).toHaveBeenCalledWith("single", ["n-tts"]);
  });

  it("StudioAssetPickerBlock binds item to target node or adds to canvas", async () => {
    const ctx = makeStudioIui();
    const spec: StudioWorkflowIuiSpec = {
      type: "studio_asset_picker",
      kind: "voice",
      targetNodeId: "n-tts",
      targetPort: "voice",
      items: [
        { id: "v-1", name: "沉稳男声", kind: "voice", subtitle: "磁性播音", voiceId: "male-calm-01", providerId: "minimax", durationSec: 12 },
      ],
    };

    render(wrapStudio(<StudioAssetPickerBlock spec={spec} notes={[]} streaming={false} />, ctx));
    expect(screen.getByText("沉稳男声")).toBeInTheDocument();
    expect(screen.getByText("00:12")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "绑定到目标节点" }));
    });
    expect(ctx.bindAsset).toHaveBeenCalledWith({
      targetNodeId: "n-tts",
      targetPort: "voice",
      kind: "voice",
      id: "v-1",
      name: "沉稳男声",
      voiceId: "male-calm-01",
      providerId: "minimax",
    });
    expect(screen.getByText("已绑定")).toBeInTheDocument();
  });
});

describe("graceful degradation (no context / readOnly) & Markdown export", () => {
  const allSpecs: StudioWorkflowIuiSpec[] = [
    {
      type: "studio_workflow_patch",
      title: "拓扑方案",
      nodes: [{ refId: "a", kind: "source_prompt", label: "脚本" }],
      edges: [],
    },
    {
      type: "studio_node_inspector",
      nodeId: "n1",
      nodeLabel: "生图节点",
      prompt: "雪山晨光",
      fields: [{ id: "steps", label: "步数", kind: "number", value: 30 }],
    },
    {
      type: "studio_take_compare",
      nodeId: "n1",
      takes: [{ takeId: "t1", version: 1, label: "版本一", mediaKind: "image", qaScore: 90 }],
    },
    {
      type: "studio_storyboard_pro",
      cps: 4.5,
      shots: [{ no: "01", line: "晨光照亮山谷", prompt: "Sunrise over alpine valley" }],
    },
    {
      type: "studio_run_console",
      nodeIds: ["n1"],
      summary: "运行中",
    },
    {
      type: "studio_asset_picker",
      kind: "music",
      items: [{ id: "m1", name: "晨曲", kind: "music", durationSec: 30 }],
    },
    {
      type: "studio_project_card",
      projectId: "proj-1",
      title: "赛博霓虹短片",
      status: "done",
      aspect: "16:9",
      durationSec: 15,
      shotCount: 3,
      nodeCount: 6,
      creditsUsed: 48,
      summary: "含配音与原创配乐的 1080p 成片",
      outputs: [{ kind: "video", label: "成片", blobSha: "sha_final_001", model: "veo-lite", durationSec: 15, resolution: "1080p" }],
    },
  ];

  it("renders pure preview without crashing or showing error alerts outside Studio or in readOnly mode", () => {
    const ctx = makeStudioIui();
    for (const spec of allSpecs) {
      const noCtx = render(
        <>{renderStudioWorkflowSpec(spec, { notes: [], streaming: false }, false)}</>,
      );
      expect(noCtx.queryByRole("alert")).toBeNull();
      noCtx.unmount();

      const ro = render(
        wrapStudio(<>{renderStudioWorkflowSpec(spec, { notes: [], streaming: false }, true)}</>, ctx),
      );
      expect(ro.queryByRole("alert")).toBeNull();
      expect(ro.queryByRole("button", { name: /一键落画布|保存并重跑|采纳并通往下游|展开为工作流画布|绑定到目标节点|导出 1080p 成片|继续运行待生成节点/ })).toBeNull();
      ro.unmount();
    }
  });

  it("exports readable Markdown for all 7 types", () => {
    for (const spec of allSpecs) {
      const md = studioWorkflowToMarkdown(spec);
      expect(md.trim().length).toBeGreaterThan(10);
    }
    expect(studioWorkflowToMarkdown(allSpecs[0]!)).toContain("脚本");
    expect(studioWorkflowToMarkdown(allSpecs[1]!)).toContain("雪山晨光");
    expect(studioWorkflowToMarkdown(allSpecs[2]!)).toContain("QA 90");
    expect(studioWorkflowToMarkdown(allSpecs[3]!)).toContain("Sunrise over alpine valley");
    expect(studioWorkflowToMarkdown(allSpecs[4]!)).toContain("`n1`");
    expect(studioWorkflowToMarkdown(allSpecs[5]!)).toContain("晨曲");
    expect(studioWorkflowToMarkdown(allSpecs[6]!)).toContain("赛博霓虹短片");
    expect(studioWorkflowToMarkdown(allSpecs[6]!)).toContain("/studio/p/proj-1");
  });
});

describe("OCV5-1392 studio_project_card, storyboardExpand, chat bridge & oc-studio summary", () => {
  it("validates project_id aliases on existing specs and studio_project_card outputs/actions", () => {
    const patch = validateStudioWorkflowSpec(
      {
        type: "studio_workflow_patch",
        project_id: "11111111-2222-4333-8444-555555555555",
        nodes: [{ refId: "a", kind: "prompt", label: "脚本" }],
      },
      false,
    );
    expect(patch.ok).toBe(true);
    if (patch.ok && patch.spec.type === "studio_workflow_patch") {
      expect(patch.spec.projectId).toBe("11111111-2222-4333-8444-555555555555");
    }

    const card = validateStudioWorkflowSpec(
      {
        type: "studio_media_card",
        project_id: "proj-42",
        title: "新品发布短片",
        status: "done",
        aspect_ratio: "9:16",
        duration_sec: "20",
        shot_count: "4",
        node_count: "9",
        credits_used: "65",
        summary: "含口播和配乐",
        outputs: [
          { kind: "video", label: "主成片", blob_sha: "sha_video_01", duration_ms: 20000, resolution: "1080p" },
          { kind: "image", label: "恶意链接", src: "javascript:alert(1)" },
          { kind: "image", label: "海报帧", src: "/home/agent/.openclaude/generated/poster.png" },
        ],
        actions: ["open_canvas", "open_timeline", "export", "invalid_action"],
      },
      false,
    );
    expect(card.ok).toBe(true);
    if (card.ok && card.spec.type === "studio_project_card") {
      expect(card.spec.projectId).toBe("proj-42");
      expect(card.spec.aspect).toBe("9:16");
      expect(card.spec.durationSec).toBe(20);
      expect(card.spec.shotCount).toBe(4);
      expect(card.spec.nodeCount).toBe(9);
      expect(card.spec.creditsUsed).toBe(65);
      expect(card.spec.outputs).toHaveLength(3);
      expect(card.spec.outputs[0]?.durationSec).toBe(20);
      expect(card.spec.outputs[1]?.src).toBeUndefined();
      expect(card.spec.outputs[2]?.src).toBe("/home/agent/.openclaude/generated/poster.png");
      expect(card.spec.actions).toEqual(["open_canvas", "open_timeline", "export"]);
      expect(hasStudioWorkflowContent(card.spec)).toBe(true);
    }
  });

  it("expands storyboard shots into deterministic DAG patch and materializes refs", () => {
    const patch = buildStoryboardWorkflowPatch({
      title: "晨曦咖啡",
      aspect: "9:16",
      shots: [
        { no: "01", title: "特写", shotType: "特写", line: "清晨第一杯", prompt: "Warm latte art pour", duration: 4 },
        { no: "02", title: "拉远", line: "唤醒一整天", prompt: "Sunny cafe table", duration: 6 },
      ],
    });
    // 2 shots * 3 nodes (prompt+image+video) + 1 tts + 1 compose = 8 nodes
    expect(patch.nodes).toHaveLength(8);
    expect(patch.nodes.find((n) => n.kind === "gen_tts")?.config?.text).toBe("清晨第一杯\n唤醒一整天");
    expect(patch.nodes.find((n) => n.kind === "gen_image")?.config?.aspect).toBe("9:16");
    let seq = 0;
    const mat = materializeWorkflowPatch(patch, [], () => `id-${++seq}`);
    expect(mat.nodeIds).toHaveLength(8);
    expect(mat.upsertEdges).toHaveLength(7);
  });

  it("auto-creates project in normal chat from StudioWorkflowPatchBlock and exposes Open in Studio link", async () => {
    const auth = createMemoryAuthSession(vi.fn(), "chat-token");
    const createdId = "11111111-2222-4333-8444-555555555555";
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push(`${method} ${url}`);
        if (method === "POST" && url === "/api/studio/projects") {
          return new Response(
            JSON.stringify({
              project: {
                id: createdId,
                title: "脚本节点",
                brief: "",
                status: "draft",
                autonomy: "confirm",
                aspect: "16:9",
                fps: 24,
                targetSec: 15,
                budgetCredits: "500",
                spentCredits: "0",
                reservedCredits: "0",
                settings: {},
                rev: 1,
                createdAt: "",
                updatedAt: "",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "PATCH" && url === `/api/studio/projects/${createdId}/workflow`) {
          return new Response(
            JSON.stringify({
              nodes: [makeNode({ id: "n-created", kind: "source_prompt", label: "脚本节点" })],
              edges: [],
              timeline: { clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" },
              staleNodeIds: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "GET" && url === `/api/studio/projects/${createdId}`) {
          return new Response(
            JSON.stringify({
              project: {
                id: createdId,
                title: "脚本节点",
                brief: "",
                status: "draft",
                autonomy: "confirm",
                aspect: "16:9",
                fps: 24,
                targetSec: 15,
                budgetCredits: "500",
                spentCredits: "0",
                reservedCredits: "0",
                settings: {},
                rev: 1,
                createdAt: "",
                updatedAt: "",
              },
              shots: [],
              lines: [],
              assets: [],
              takes: [],
              events: [],
              workflow: {
                nodes: [makeNode({ id: "n-created", kind: "source_prompt", label: "脚本节点" })],
                edges: [],
                timeline: { clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" },
                directorTurns: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "GET" && url === "/api/studio/providers") {
          return new Response(JSON.stringify({ kinds: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    const spec: StudioWorkflowIuiSpec = {
      type: "studio_workflow_patch",
      title: "一键开拍草案",
      nodes: [{ refId: "p", kind: "source_prompt", label: "脚本节点" }],
      edges: [],
    };

    render(
      <ToolCardActionsContext.Provider value={{ studio: { getAuth: () => auth } }}>
        <StudioWorkflowPatchBlock spec={spec} notes={[]} streaming={false} />
      </ToolCardActionsContext.Provider>,
    );

    // No projectId yet -> 0 fetches on mount
    expect(calls).toHaveLength(0);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "一键落画布" }));
    });

    await waitFor(() => {
      expect(screen.getByText("已应用到画布")).toBeInTheDocument();
    });
    expect(calls).toContain("POST /api/studio/projects");
    expect(calls).toContain(`PATCH /api/studio/projects/${createdId}/workflow`);
    const openLink = screen.getByRole("link", { name: "在工坊打开" });
    expect(openLink).toHaveAttribute("href", `/studio/p/${createdId}`);
  });

  it("hydrates StudioRunConsoleBlock in normal chat, live-updates on sys.studio_event push, and retries failed node", async () => {
    const auth = createMemoryAuthSession(vi.fn(), "chat-token");
    const pid = "22222222-2222-4333-8444-555555555555";
    let fetchCount = 0;
    const runCalls: unknown[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url === `/api/studio/projects/${pid}`) {
          fetchCount += 1;
          const pct = fetchCount >= 2 ? 100 : 40;
          const status = fetchCount >= 2 ? "succeeded" : "running";
          return new Response(
            JSON.stringify({
              project: {
                id: pid,
                title: "实时监控项目",
                brief: "",
                status: fetchCount >= 2 ? "done" : "running",
                autonomy: "confirm",
                aspect: "16:9",
                fps: 24,
                targetSec: 15,
                budgetCredits: "500",
                spentCredits: "20",
                reservedCredits: "0",
                settings: {},
                rev: fetchCount,
                createdAt: "",
                updatedAt: "",
              },
              shots: [],
              lines: [],
              assets: [],
              takes: [],
              events: [],
              workflow: {
                nodes: [
                  makeNode({ id: "n-vid", kind: "gen_video", label: "视频镜头", status, progress: pct }),
                  makeNode({ id: "n-tts", kind: "gen_tts", label: "口播配音", status: "failed", lastError: "配音超时" }),
                ],
                edges: [],
                timeline: { clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" },
                directorTurns: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "GET" && url === "/api/studio/providers") {
          return new Response(JSON.stringify({ kinds: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (method === "POST" && url === `/api/studio/projects/${pid}/workflow/run`) {
          runCalls.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(JSON.stringify({ runId: "r-1", queuedNodeIds: ["n-tts"], immediateNodeIds: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    render(
      <ToolCardActionsContext.Provider value={{ studio: { getAuth: () => auth } }}>
        <StudioRunConsoleBlock
          spec={{ type: "studio_run_console", projectId: pid, nodeIds: [] }}
          notes={[]}
          streaming={false}
        />
      </ToolCardActionsContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText("视频镜头")).toBeInTheDocument();
      expect(screen.getByText("40%")).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: "在工坊打开" })).toHaveAttribute("href", `/studio/p/${pid}`);

    // Push event refreshes progress to 100%
    act(() => {
      emitStudioPush(pid);
    });
    await waitFor(() => {
      expect(screen.getByText("100%")).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试 口播配音" }));
    });
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]).toMatchObject({ mode: "single", nodeIds: ["n-tts"] });
  });

  it("renders StudioProjectCardBlock with multi-output switcher, inline playback, export, run_dirty, and Studio links", async () => {
    const auth = createMemoryAuthSession(vi.fn(), "chat-token");
    const pid = "33333333-2222-4333-8444-555555555555";
    const exportCalls: unknown[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url === `/api/studio/projects/${pid}`) {
          return new Response(
            JSON.stringify({
              project: {
                id: pid,
                title: "星际预告片",
                brief: "",
                status: "done",
                autonomy: "confirm",
                aspect: "16:9",
                fps: 24,
                targetSec: 20,
                budgetCredits: "500",
                spentCredits: "88",
                reservedCredits: "0",
                settings: {},
                rev: 2,
                createdAt: "",
                updatedAt: "",
              },
              shots: [],
              lines: [],
              assets: [],
              takes: [
                {
                  id: "t-final",
                  ownerKind: "final",
                  ownerId: pid,
                  version: 1,
                  provider: "compose",
                  model: "ffmpeg",
                  op: "compose",
                  status: "succeeded",
                  errorCode: null,
                  costCredits: "0",
                  qa: null,
                  blobSha: "sha_final_video_01",
                  createdAt: "",
                  finishedAt: "",
                  durationMs: 20000,
                  final: { variant: { resolution: "1080p", subtitles: "burn" }, variantKey: "1080p-burn", credits: null, srtSha: null },
                },
              ],
              events: [],
              workflow: {
                nodes: [makeNode({ id: "n-1", kind: "gen_image", label: "主图", status: "succeeded" })],
                edges: [],
                timeline: { clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" },
                directorTurns: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "GET" && url === "/api/studio/providers") {
          return new Response(JSON.stringify({ kinds: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (method === "POST" && url.startsWith("/api/studio/blobs/") && url.endsWith("/ticket")) {
          const sha = url.split("/")[4];
          return new Response(JSON.stringify({ url: `https://cdn.example.test/${sha}`, expiresInSeconds: 900 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (method === "POST" && url === `/api/studio/projects/${pid}/export`) {
          exportCalls.push(JSON.parse(String(init?.body ?? "{}")));
          return new Response(JSON.stringify({ queued: true }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    render(
      <ToolCardActionsContext.Provider value={{ studio: { getAuth: () => auth } }}>
        <StudioProjectCardBlock
          spec={{
            type: "studio_project_card",
            projectId: pid,
            title: "星际预告片",
            summary: "20 秒科幻主题短片",
            outputs: [
              { kind: "image", label: "关键帧", blobSha: "sha_keyframe_01", model: "nano-pro" },
              { kind: "audio", label: "配音", blobSha: "sha_voice_01", model: "minimax" },
            ],
          }}
          notes={[]}
          streaming={false}
        />
      </ToolCardActionsContext.Provider>,
    );

    // Final film from live project auto-prepends as tab 0 ("成片")
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "成片" })).toBeInTheDocument();
      expect(screen.getByLabelText("成片").tagName).toBe("VIDEO");
    });

    expect(screen.getByText("已用 88 积分")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /下载成品/ })).toHaveAttribute("href", "https://cdn.example.test/sha_final_video_01");
    expect(screen.getByRole("link", { name: /在媒体工坊打开/ })).toHaveAttribute("href", `/studio/p/${pid}`);
    expect(screen.getByRole("link", { name: /时间轴精剪/ })).toHaveAttribute("href", `/studio/p/${pid}/timeline`);

    // Switch to image output & open lightbox
    fireEvent.click(screen.getByRole("tab", { name: "关键帧" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "放大查看 关键帧" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "放大查看 关键帧" }));
    expect(screen.getByRole("dialog", { name: "关键帧" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭预览" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // Switch to audio output
    fireEvent.click(screen.getByRole("tab", { name: "配音" }));
    await waitFor(() => {
      expect(screen.getByLabelText("配音").tagName).toBe("AUDIO");
    });

    // Trigger 1080p export
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "导出 1080p 成片" }));
    });
    expect(exportCalls).toEqual([{ resolution: "1080p", subtitles: "burn" }]);
    expect(screen.getByText("已加入 1080p 成片导出队列")).toBeInTheDocument();
  });

  it("guarantees 0 network requests and 0 write actions when readOnly, streaming, or unauthenticated", async () => {
    const auth = createMemoryAuthSession(vi.fn(), "chat-token");
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);

    const spec: StudioWorkflowIuiSpec = {
      type: "studio_project_card",
      projectId: "44444444-2222-4333-8444-555555555555",
      title: "只读隔离测试",
      status: "done",
      outputs: [{ kind: "video", label: "成片", blobSha: "sha_iso_01" }],
      actions: ["open_canvas", "open_timeline", "export", "run_dirty"],
    };

    const cases = [
      { label: "readOnly", authVal: auth, readOnly: true, streaming: false },
      { label: "streaming", authVal: auth, readOnly: false, streaming: true },
      { label: "unauthenticated", authVal: null, readOnly: false, streaming: false },
    ] as const;

    for (const c of cases) {
      const r = render(
        <ToolCardActionsContext.Provider value={c.authVal ? { studio: { getAuth: () => c.authVal } } : {}}>
          <StudioProjectCardBlock spec={spec} notes={[]} streaming={c.streaming} readOnly={c.readOnly} />
        </ToolCardActionsContext.Provider>,
      );
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      expect(fetcher, c.label).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: /导出 1080p 成片|继续运行待生成节点/ }), c.label).toBeNull();
      expect(screen.queryByRole("link", { name: /在媒体工坊打开|时间轴精剪/ }), c.label).toBeNull();
      r.unmount();
    }
  });

  it("summarizes oc-studio CLI commands into natural Chinese step labels", () => {
    expect(extractShellStepIntent("oc-studio status")).toBe("查询媒体工坊状态");
    expect(extractShellStepIntent("oc-studio image --prompt 'cyberpunk rain' --wait")).toBe("生成工坊图像");
    expect(extractShellStepIntent("oc-studio video -p proj-1 --image a.png")).toBe("生成工坊视频");
    expect(extractShellStepIntent("oc-studio tts --text '你好'")).toBe("生成 AI 配音");
    expect(extractShellStepIntent("oc-studio dialogue --script s.txt")).toBe("生成双人对话配音");
    expect(extractShellStepIntent("oc-studio music --prompt 'ambient'")).toBe("创作 AI 原创配乐");
    expect(extractShellStepIntent("oc-studio music-search --mood calm")).toBe("检索配乐曲库");
    expect(extractShellStepIntent("oc-studio workflow run --project p1 --wait")).toBe("运行媒体工作流");
    expect(extractShellStepIntent("oc-studio export -p p1 --download")).toBe("导出合成成片");
    expect(extractShellStepIntent("oc-studio upscale --take t1")).toBe("超分增强视频");
  });

  it("OCV5-1520: deduplicates project fetches and push reloads across multiple Studio cards in the same chat", async () => {
    const auth = createMemoryAuthSession(vi.fn(), "chat-shared-token");
    const pid = "55555555-2222-4333-8444-555555555555";
    let projectFetchCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `/api/studio/projects/${pid}`) {
          projectFetchCount += 1;
          return new Response(
            JSON.stringify({
              project: {
                id: pid,
                title: "多卡共享测试",
                brief: "",
                status: "done",
                autonomy: "confirm",
                aspect: "16:9",
                fps: 24,
                targetSec: 15,
                budgetCredits: "500",
                spentCredits: "10",
                reservedCredits: "0",
                settings: {},
                rev: projectFetchCount,
                createdAt: "",
                updatedAt: "",
              },
              shots: [],
              lines: [],
              assets: [],
              takes: [],
              events: [],
              workflow: {
                nodes: [makeNode({ id: "n-shared", kind: "gen_image", label: "共享镜头", status: "succeeded" })],
                edges: [],
                timeline: { clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" },
                directorTurns: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ kinds: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    render(
      <ToolCardActionsContext.Provider value={{ studio: { getAuth: () => auth } }}>
        <div>
          <StudioRunConsoleBlock spec={{ type: "studio_run_console", projectId: pid, nodeIds: [] }} notes={[]} streaming={false} />
          <StudioProjectCardBlock spec={{ type: "studio_project_card", projectId: pid, title: "多卡共享测试", outputs: [] }} notes={[]} streaming={false} />
        </div>
      </ToolCardActionsContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText("共享镜头")).toBeInTheDocument();
    });
    expect(projectFetchCount).toBe(1);

    act(() => {
      emitStudioPush(pid);
    });
    await waitFor(() => {
      expect(projectFetchCount).toBe(2);
    });
  });

  it("StudioProjectCardBlock transitions blob failure to error state with retry button and recovers", async () => {
    const auth = createMemoryAuthSession(vi.fn(), "chat-token");
    const pid = "55555555-2222-4333-8444-555555555555";
    let ticketAttempts = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url === `/api/studio/projects/${pid}`) {
          return new Response(
            JSON.stringify({
              project: {
                id: pid,
                title: "预览失败重试项目",
                brief: "",
                status: "done",
                autonomy: "confirm",
                aspect: "16:9",
                fps: 24,
                targetSec: 10,
                budgetCredits: "500",
                spentCredits: "10",
                reservedCredits: "0",
                settings: {},
                rev: 1,
                createdAt: "",
                updatedAt: "",
              },
              shots: [],
              lines: [],
              assets: [],
              takes: [],
              events: [],
              workflow: { nodes: [], edges: [], timeline: { clips: [], audioTracks: [], subtitles: "burn", resolution: "1080p" }, directorTurns: [] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "GET" && url === "/api/studio/providers") {
          return new Response(JSON.stringify({ kinds: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (method === "POST" && url.startsWith("/api/studio/blobs/") && url.endsWith("/ticket")) {
          ticketAttempts += 1;
          if (ticketAttempts === 1) return new Response("err", { status: 502 });
          return new Response(JSON.stringify({ url: "https://cdn.example.test/recovered.mp4", expiresInSeconds: 900 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );

    render(
      <ToolCardActionsContext.Provider value={{ studio: { getAuth: () => auth } }}>
        <StudioProjectCardBlock
          spec={{
            type: "studio_project_card",
            projectId: pid,
            title: "预览失败重试项目",
            outputs: [{ kind: "video", label: "主成片", blobSha: "sha_retry_video_01" }],
          }}
          notes={[]}
          streaming={false}
        />
      </ToolCardActionsContext.Provider>,
    );

    expect(await screen.findByText("视频预览加载失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(screen.getByLabelText("主成片").tagName).toBe("VIDEO");
    });
    expect(ticketAttempts).toBe(2);
  });
});
