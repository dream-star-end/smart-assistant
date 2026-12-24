// OCV5-1392 Shared F1 pure helpers for expanding a storyboard into a Media Studio DAG workflow
// patch and materializing workflow patches into graph upserts. Used identically by the Studio
// canvas shell and normal chat Intelligent UI cards so both surfaces yield the exact same topology.

import type { StudioStoryboardExpandShot, StudioWorkflowPatchPayload } from "./iuiContext";
import type { StudioAspect } from "./types";
import { videoRange } from "./videoOptions";
import { bindProposal, isActiveNode, proposalGroup } from "./workflowProposal";
import type { WorkflowEdge, WorkflowEdgeUpsert, WorkflowGraphPatch, WorkflowNode, WorkflowNodeUpsert } from "./workflowTypes";

// 24 shots = 74 nodes with narration + composition, within the 80-node project limit.
export const STORYBOARD_MAX_SHOTS = 24;
const ROW_SPACING = 620;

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
  proposalKey?: string;
}): StudioWorkflowPatchPayload {
  const aspect = normalizeStudioAspect(input.aspect, input.defaultAspect ?? "16:9");
  const nodes: StudioWorkflowPatchPayload["nodes"] = [];
  const edges: StudioWorkflowPatchPayload["edges"] = [];
  const cutRef = "compose_final";
  const shots = input.shots;

  shots.forEach((sh, i) => {
    const y = 40 + i * ROW_SPACING;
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
          durationSec: videoRange({ id: sh.videoModel ?? "" }).nearest(sh.duration ?? 5),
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
      position: { x: 750, y: 40 + shots.length * ROW_SPACING },
      config: { text: fullLine, channel: "minimax", speed: 1 },
    });
    edges.push({ sourceRef: ttsRef, sourcePort: "audio", targetRef: cutRef, targetPort: "audio" });
  }

  nodes.push({
    refId: cutRef,
    kind: "compose_cut",
    label: input.title ? `${input.title} · 成片合成` : "多轨成片合成",
    position: { x: 1140, y: Math.max(80, ((shots.length - 1) * ROW_SPACING) / 2) },
    config: { resolution: "1080p", subtitles: "burn", ducking: true },
  });

  return {
    replace: false,
    proposalKey: input.proposalKey,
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
  const existing = new Map(existingNodes.map(n => [n.id, n]));
  const groupId = patch.proposalKey ?? proposalGroup(patch);
  const offsetY =
    patch.replace || existingNodes.length === 0
      ? 0
      : Math.max(...existingNodes.map((n) => n.position.y), 0) + ROW_SPACING;

  const upsertNodes: WorkflowNodeUpsert[] = patch.nodes.map((n, idx) => {
    const prev = n.id ? existing.get(n.id) : undefined;
    if (n.id && (!prev || prev.kind !== n.kind || patch.replace)) {
      throw new Error("无法对应原节点，请让导演根据当前画布重新生成方案。");
    }
    const id = prev?.id ?? createId();
    if (n.refId && idByRef.has(n.refId)) throw new Error("方案中节点编号重复，请让导演重新生成。");
    if (n.refId) idByRef.set(n.refId, id);
    const position = prev ? (n.position ?? prev.position)
      : n.position ? { x: n.position.x, y: n.position.y + offsetY }
        : { x: 60 + (idx % 4) * 340, y: 80 + offsetY + Math.floor(idx / 4) * ROW_SPACING };
    return { id, kind: n.kind, label: n.label, position, config: n.config ?? {}, ...(!prev ? { groupId } : {}) };
  });

  const valid = new Set([...(patch.replace ? [] : existing.keys()), ...upsertNodes.map(n => n.id)]);
  const upsertEdges: WorkflowEdgeUpsert[] = [];
  for (const e of patch.edges) {
    const src = e.sourceNodeId ?? (e.sourceRef ? idByRef.get(e.sourceRef) : undefined);
    const dst = e.targetNodeId ?? (e.targetRef ? idByRef.get(e.targetRef) : undefined);
    if (!src || !dst || !valid.has(src) || !valid.has(dst)) {
      throw new Error("连线引用的节点不存在，未更改画布。请让导演检查方案。");
    }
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
    nodeIds: upsertNodes.length ? upsertNodes.map(n => n.id!) : [...new Set(upsertEdges.map(e => e.targetNodeId))],
  };
}

/** One write path for both the normal conversation and the Studio panel.
 * Saving and submitting are separate operations: a failed run must never repeat a save. */
export async function saveWorkflowProposal(
  patch: StudioWorkflowPatchPayload,
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
  write: (patch: WorkflowGraphPatch) => Promise<{ nodes: WorkflowNode[]; edges: WorkflowEdge[] } | void>,
) {
  const existing = bindProposal(patch, nodes, edges);
  if (existing?.navigationOnly) throw new Error("此方案已在画布中调整，请核对现有节点。");
  if (existing) return { nodeIds: existing.ids };
  if (patch.replace && nodes.some(isActiveNode)) throw new Error("画布正在运行，请稍后再替换。");
  const { nodeIds, ...updates } = materializeWorkflowPatch(patch, nodes);
  if (new Set(nodeIds).size !== nodeIds.length) throw new Error("方案引用了重复节点，请核对方案。");
  if (new Set([...(patch.replace ? [] : nodes.map(n => n.id)), ...nodeIds]).size > 80) {
    throw new Error("加入后将超过画布的 80 个节点上限，请精简分镜或在新项目中创建。");
  }
  const result = await write({ ...updates, expectedNodeIds: nodes.map(n => n.id) });
  if (result && !nodeIds.every(id => result.nodes.some(n => n.id === id))) {
    // Some clients receive server-assigned IDs. Only accept a uniquely
    // corresponding set of *new* nodes; never redirect a run to old work.
    const old = new Set(nodes.map(n => n.id));
    const rebound = bindProposal(patch, result.nodes.filter(n => !old.has(n.id)), result.edges);
    if (!rebound || rebound.navigationOnly || rebound.ids.length !== nodeIds.length) {
      throw new Error("无法确认刚保存的节点，请先核对最新画布。没有启动生成。");
    }
    return { nodeIds: rebound.ids };
  }
  return { nodeIds };
}

/** Recover edits made before adding a storyboard. Only read a complete,
 * unambiguous group; a custom director DAG is not a reversible storyboard. */
export function savedStoryboardShots(
  key: string,
  shots: readonly StudioStoryboardExpandShot[],
  nodes: readonly WorkflowNode[],
): StudioStoryboardExpandShot[] | null {
  const group = nodes.filter(n => n.groupId === key);
  if (group.length < shots.length * 3 + 1) return null;
  const voice = group.find(n => n.kind === "gen_tts");
  const lines = typeof voice?.config.text === "string" ? voice.config.text.split("\n") : [];
  const recovered: StudioStoryboardExpandShot[] = [];
  for (const [i, sh] of shots.entries()) {
    const prefix = sh.title ? "镜" + sh.no + " · " + sh.title : "镜头 " + sh.no;
    const find = (kind: WorkflowNode["kind"], suffix: string) => {
      const matches = group.filter(n => n.kind === kind && n.label === (prefix + suffix).slice(0, 120));
      return matches.length === 1 ? matches[0] : null;
    };
    const video = find("gen_video", " 视频");
    const image = find("gen_image", " 首帧");
    if (!video || !image || typeof video.config.prompt !== "string") return null;
    const duration = Number(video.config.durationSec);
    recovered.push({
      ...sh,
      prompt: video.config.prompt,
      line: !voice ? "" : lines.length === shots.length ? lines[i]! : sh.line,
      ...(Number.isFinite(duration) ? { duration } : {}),
      ...(typeof video.config.model === "string" && video.config.model ? { videoModel: video.config.model } : {}),
      ...(typeof image.config.model === "string" && image.config.model ? { imageModel: image.config.model } : {}),
    });
  }
  return recovered;
}
