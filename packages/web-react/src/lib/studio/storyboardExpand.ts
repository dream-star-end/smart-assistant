// OCV5-1392 Shared F1 pure helpers for expanding a storyboard into a Media Studio DAG workflow
// patch and materializing workflow patches into graph upserts. Used identically by the Studio
// canvas shell and normal chat Intelligent UI cards so both surfaces yield the exact same topology.

import type { StudioStoryboardExpandShot, StudioWorkflowPatchPayload } from "./iuiContext";
import type { StudioAspect } from "./types";
import type { WorkflowEdgeUpsert, WorkflowNode, WorkflowNodeUpsert } from "./workflowTypes";

const STORYBOARD_SHOT_BATCH = 12;

export function createWorkflowNodeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export function normalizeStudioAspect(raw?: string, fallback: StudioAspect = "16:9"): StudioAspect {
  if (raw === "16:9" || raw === "9:16" || raw === "1:1") return raw;
  return fallback;
}

/** Expand an editable storyboard shot list into a standard multi-shot DAG workflow patch. */
export function buildStoryboardWorkflowPatch(input: {
  title?: string;
  aspect?: string;
  defaultAspect?: StudioAspect;
  shots: StudioStoryboardExpandShot[];
  autoRun?: boolean;
}): StudioWorkflowPatchPayload {
  const aspect = normalizeStudioAspect(input.aspect, input.defaultAspect ?? "16:9");
  const nodes: StudioWorkflowPatchPayload["nodes"] = [];
  const edges: StudioWorkflowPatchPayload["edges"] = [];
  const cutRef = "compose_final";
  const shots = input.shots.slice(0, STORYBOARD_SHOT_BATCH);

  shots.forEach((sh, i) => {
    const y = 40 + i * 260;
    const pRef = `p_${i}`;
    const imgRef = `img_${i}`;
    const vidRef = `vid_${i}`;
    const prefix = sh.title ? `镜${sh.no} · ${sh.title}` : `镜头 ${sh.no}`;

    nodes.push(
      {
        refId: pRef,
        kind: "source_prompt",
        label: `${prefix} 提示词`,
        position: { x: 40, y },
        config: { text: [sh.shotType, sh.prompt].filter(Boolean).join("，") || sh.line, role: "prompt" },
      },
      {
        refId: imgRef,
        kind: "gen_image",
        label: `${prefix} 首帧`,
        position: { x: 390, y },
        config: { prompt: sh.prompt, aspect, model: sh.imageModel ?? "", mode: "t2i" },
      },
      {
        refId: vidRef,
        kind: "gen_video",
        label: `${prefix} 视频`,
        position: { x: 750, y },
        config: {
          prompt: sh.prompt,
          aspect,
          durationSec: Math.max(3, Math.min(10, Math.round(sh.duration ?? 5))),
          model: sh.videoModel ?? "",
          mode: "i2v",
        },
      },
    );
    edges.push(
      { sourceRef: pRef, sourcePort: "text", targetRef: imgRef, targetPort: "text" },
      { sourceRef: imgRef, sourcePort: "image", targetRef: vidRef, targetPort: "image" },
      { sourceRef: vidRef, sourcePort: "video", targetRef: cutRef, targetPort: "video" },
    );
  });

  const fullLine = shots.map((s) => s.line).filter(Boolean).join("\n");
  if (fullLine) {
    const ttsRef = "tts_all";
    nodes.push({
      refId: ttsRef,
      kind: "gen_tts",
      label: "全片口播配音",
      position: { x: 750, y: 40 + shots.length * 260 },
      config: { text: fullLine, channel: "minimax", speed: 1 },
    });
    edges.push({ sourceRef: ttsRef, sourcePort: "audio", targetRef: cutRef, targetPort: "audio" });
  }

  nodes.push({
    refId: cutRef,
    kind: "compose_cut",
    label: input.title ? `${input.title} · 成片合成` : "多轨成片合成",
    position: { x: 1140, y: Math.max(80, ((shots.length - 1) * 260) / 2) },
    config: { resolution: "1080p", subtitles: "burn", ducking: true },
  });

  return {
    replace: false,
    autoRun: input.autoRun,
    nodes,
    edges,
  };
}

/** Materialize a refId-based StudioWorkflowPatchPayload into concrete node/edge upserts. */
export function materializeWorkflowPatch(
  patch: StudioWorkflowPatchPayload,
  existingNodes: readonly WorkflowNode[],
  createId: () => string = createWorkflowNodeId,
): {
  deleteNodeIds: string[];
  upsertNodes: WorkflowNodeUpsert[];
  upsertEdges: WorkflowEdgeUpsert[];
  nodeIds: string[];
} {
  const idByRef = new Map<string, string>();
  const offsetY =
    patch.replace || existingNodes.length === 0
      ? 0
      : Math.max(...existingNodes.map((n) => n.position.y), 0) + 260;

  const upsertNodes: WorkflowNodeUpsert[] = patch.nodes.map((n, idx) => {
    const id = n.id ?? createId();
    if (n.refId) idByRef.set(n.refId, id);
    return {
      id,
      kind: n.kind,
      label: n.label,
      position: n.position
        ? { x: n.position.x, y: n.position.y + (patch.replace ? 0 : offsetY) }
        : { x: 60 + (idx % 4) * 340, y: 80 + offsetY + Math.floor(idx / 4) * 240 },
      config: n.config ?? {},
    };
  });

  const upsertEdges: WorkflowEdgeUpsert[] = [];
  for (const e of patch.edges) {
    const src = e.sourceNodeId ?? (e.sourceRef ? idByRef.get(e.sourceRef) : undefined);
    const dst = e.targetNodeId ?? (e.targetRef ? idByRef.get(e.targetRef) : undefined);
    if (!src || !dst) continue;
    upsertEdges.push({
      sourceNodeId: src,
      sourcePort: e.sourcePort,
      targetNodeId: dst,
      targetPort: e.targetPort,
    });
  }

  return {
    deleteNodeIds: patch.replace ? existingNodes.map((n) => n.id) : [],
    upsertNodes,
    upsertEdges,
    nodeIds: upsertNodes.map((n) => n.id!).filter(Boolean),
  };
}
