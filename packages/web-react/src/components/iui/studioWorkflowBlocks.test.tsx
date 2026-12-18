import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import { type StudioIuiActions, StudioIuiContext } from "../../lib/studio/iuiContext";
import type { StudioProjectView } from "../../lib/studio/types";
import type { WorkflowNode } from "../../lib/studio/workflowTypes";
import { __resetBlobTickets } from "../../hooks/useBlobUrl";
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
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("studioWorkflowSchema validation & aliases", () => {
  it("validates all 6 component specs and resolves aliases", () => {
    expect(Object.keys(STUDIO_WORKFLOW_VALIDATORS)).toHaveLength(6);
    expect(STUDIO_WORKFLOW_ALIASES.workflow_patch).toBe("studio_workflow_patch");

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
  it("StudioWorkflowPatchBlock renders topology and triggers applyWorkflowPatch(autoRun=false/true)", async () => {
    const ctx = makeStudioIui();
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
      autoRun: false,
      nodes: spec.nodes,
      edges: spec.edges,
    });
    expect(screen.getByText("已应用到画布")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /落画布并运行/ }));
    });
    expect(ctx.applyWorkflowPatch).toHaveBeenLastCalledWith({
      replace: undefined,
      autoRun: true,
      nodes: spec.nodes,
      edges: spec.edges,
    });
    expect(screen.getByText("已落画布并启动运行")).toBeInTheDocument();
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

    fireEvent.click(screen.getByRole("radio", { name: "沉稳 4字/s" }));
    expect(screen.getByText(/预计 5 秒/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("镜 01 画面 Prompt"), { target: { value: "Neon skyline drone shot" } });
    fireEvent.change(screen.getByLabelText("镜 01 口播台词"), { target: { value: "全新一代智能工作台正式登场。" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /展开并直接开拍/ }));
    });
    expect(ctx.expandStoryboardToWorkflow).toHaveBeenCalledWith({
      title: "产品发布片",
      aspect: "16:9",
      autoRun: true,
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
      expect(ro.queryByRole("button", { name: /一键落画布|保存并重跑|采纳并通往下游|展开为工作流画布|绑定到目标节点/ })).toBeNull();
      ro.unmount();
    }
  });

  it("exports readable Markdown for all 6 types", () => {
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
  });
});
