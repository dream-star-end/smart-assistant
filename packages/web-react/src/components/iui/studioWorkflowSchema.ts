/**
 * 媒体工坊工作流专属 Intelligent UI（OCV5-1378）schema 与容错校验。
 *
 * 严格沿用 v2Schema.ts 的无 zod 手写校验与 notes 机制：
 * - 能修就修（字段别名归一化、超限截断、数字字符串转数字、丢弃非法条目），修过的记进 notes；
 * - 必填骨架字段缺失且非流式半截时返回 null 降级；
 * - `partial = true` 允许流式半截先渲染已有部分。
 */

import { STORYBOARD_MAX_SHOTS } from "../../lib/studio/storyboardExpand";
import { WORKFLOW_NODE_KINDS, WORKFLOW_NODE_SPECS, type WorkflowNodeKind } from "../../lib/studio/workflowTypes";
import {
  type StudioProjectCardAction,
  type StudioProjectCardOutput,
  type StudioProjectCardSpec,
  type StudioProjectOutputKind,
  validateStudioProjectCard,
} from "./studioProjectCardSchema";

export type { StudioProjectCardAction, StudioProjectCardOutput, StudioProjectCardSpec, StudioProjectOutputKind };

type Sub = { subtitle?: string };
type ProjectScoped = { projectId?: string };
type Ctx = { notes: string[]; partial: boolean };

export type StudioWorkflowPatchNode = {
  refId?: string;
  id?: string;
  kind: WorkflowNodeKind;
  label: string;
  position?: { x: number; y: number };
  config?: Record<string, unknown>;
};

export type StudioWorkflowPatchEdge = {
  sourceRef?: string;
  sourceNodeId?: string;
  sourcePort: string;
  targetRef?: string;
  targetNodeId?: string;
  targetPort: string;
};

export type StudioWorkflowPatchSpec = Sub & ProjectScoped & {
  type: "studio_workflow_patch";
  title?: string;
  summary?: string;
  estimatedCredits?: number;
  replace?: boolean;
  autoRun?: boolean;
  nodes: StudioWorkflowPatchNode[];
  edges: StudioWorkflowPatchEdge[];
};

export type StudioInspectorFieldKind = "text" | "textarea" | "number" | "slider" | "select" | "toggle";

export type StudioInspectorFieldOption = {
  label: string;
  value: string | number;
};

export type StudioInspectorField = {
  id: string;
  label: string;
  kind: StudioInspectorFieldKind;
  value: string | number | boolean;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: StudioInspectorFieldOption[];
};

export type StudioNodeInspectorSpec = Sub & ProjectScoped & {
  type: "studio_node_inspector";
  title?: string;
  nodeId: string;
  nodeLabel?: string;
  nodeKind?: WorkflowNodeKind;
  model?: string;
  aspect?: string;
  durationSec?: number;
  prompt?: string;
  fields: StudioInspectorField[];
};

export type StudioTakeCompareMediaKind = "image" | "video" | "audio";

export type StudioTakeCompareItem = {
  takeId: string;
  version: number;
  label?: string;
  model?: string;
  blobSha?: string;
  mediaKind: StudioTakeCompareMediaKind;
  qaScore?: number;
  qaNote?: string;
  recommended?: boolean;
};

export type StudioTakeCompareSpec = Sub & ProjectScoped & {
  type: "studio_take_compare";
  title?: string;
  nodeId: string;
  nodeLabel?: string;
  takes: StudioTakeCompareItem[];
};

export type StudioStoryboardProShot = {
  no: string;
  shotType?: string;
  title?: string;
  line: string;
  prompt: string;
  duration?: number;
  imageModel?: string;
  videoModel?: string;
};

export type StudioStoryboardProSpec = Sub & ProjectScoped & {
  type: "studio_storyboard_pro";
  title?: string;
  cps: number;
  aspect?: string;
  shots: StudioStoryboardProShot[];
};

export type StudioRunConsoleSpec = Sub & ProjectScoped & {
  type: "studio_run_console";
  title?: string;
  nodeIds: string[];
  summary?: string;
};

export type StudioAssetPickerKind = "image" | "audio" | "voice" | "music" | "character";

export type StudioAssetPickerItem = {
  id: string;
  name: string;
  kind: StudioAssetPickerKind;
  subtitle?: string;
  blobSha?: string;
  voiceId?: string;
  providerId?: string;
  trackId?: string;
  durationSec?: number;
};

export type StudioAssetPickerSpec = Sub & ProjectScoped & {
  type: "studio_asset_picker";
  title?: string;
  targetNodeId?: string;
  targetPort?: string;
  kind: StudioAssetPickerKind;
  items: StudioAssetPickerItem[];
};

export type StudioWorkflowIuiSpec =
  | StudioWorkflowPatchSpec
  | StudioNodeInspectorSpec
  | StudioTakeCompareSpec
  | StudioStoryboardProSpec
  | StudioRunConsoleSpec
  | StudioAssetPickerSpec
  | StudioProjectCardSpec;

export type StudioWorkflowIuiType = StudioWorkflowIuiSpec["type"];

export const STUDIO_WORKFLOW_CANVAS_TYPES = [
  "studio_workflow_patch",
  "studio_node_inspector",
  "studio_take_compare",
  "studio_storyboard_pro",
  "studio_run_console",
  "studio_asset_picker",
] as const;

export const STUDIO_WORKFLOW_TYPES: readonly StudioWorkflowIuiType[] = [
  ...STUDIO_WORKFLOW_CANVAS_TYPES,
  "studio_project_card",
] as const;

const STUDIO_WORKFLOW_LIMITS = {
  patchNodes: 24,
  patchEdges: 48,
  inspectorFields: 16,
  takes: 8,
  shots: STORYBOARD_MAX_SHOTS,
  runNodeIds: 80,
  assets: 24,
  short: 300,
  prompt: 4000,
} as const;

const SAFE_SHA_RE = /^[A-Za-z0-9_-]{6,128}$/;
const SAFE_PROJECT_ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

const NODE_KIND_ALIASES: Record<string, WorkflowNodeKind> = {
  prompt: "source_prompt",
  script: "source_prompt",
  asset: "source_asset",
  upload: "source_asset",
  character: "source_asset",
  library_music: "source_music",
  bgm: "source_music",
  image: "gen_image",
  t2i: "gen_image",
  i2i: "gen_image",
  video: "gen_video",
  i2v: "gen_video",
  t2v: "gen_video",
  tts: "gen_tts",
  voice: "gen_tts",
  narration: "gen_tts",
  music: "gen_music",
  sfx: "gen_sfx",
  sound: "gen_sfx",
  upscale: "proc_upscale",
  stt: "proc_stt",
  subtitle: "proc_stt",
  subtitles: "proc_stt",
  qa: "qa_inspect",
  inspect: "qa_inspect",
  compare: "compare_select",
  ab: "compare_select",
  compose: "compose_cut",
  cut: "compose_cut",
  export: "compose_cut",
};

const FIELD_KIND_ALIASES: Record<string, StudioInspectorFieldKind> = {
  text: "text",
  string: "text",
  input: "text",
  textarea: "textarea",
  multiline: "textarea",
  number: "number",
  int: "number",
  float: "number",
  slider: "slider",
  range: "slider",
  select: "select",
  enum: "select",
  toggle: "toggle",
  boolean: "toggle",
  bool: "toggle",
  switch: "toggle",
};

const TAKE_MEDIA_ALIASES: Record<string, StudioTakeCompareMediaKind> = {
  image: "image",
  img: "image",
  frame: "image",
  shot_frame: "image",
  video: "video",
  vid: "video",
  shot_video: "video",
  final: "video",
  audio: "audio",
  sound: "audio",
  voice: "audio",
  tts: "audio",
  music: "audio",
  sfx: "audio",
  line: "audio",
};

const ASSET_KIND_ALIASES: Record<string, StudioAssetPickerKind> = {
  image: "image",
  img: "image",
  upload: "image",
  reference: "image",
  scene: "image",
  style: "image",
  audio: "audio",
  sfx: "audio",
  sound: "audio",
  voice: "voice",
  tts: "voice",
  speaker: "voice",
  music: "music",
  bgm: "music",
  track: "music",
  character: "character",
  role: "character",
  persona: "character",
  avatar: "character",
};

function str(v: unknown, max: number = STUDIO_WORKFLOW_LIMITS.short): string | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function boolOpt(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function cap<T>(items: T[], max: number, ctx: Ctx, what: string): T[] {
  if (items.length <= max) return items;
  ctx.notes.push(`${what}超过 ${max} 项,已省略其余`);
  return items.slice(0, max);
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function safeSha(v: unknown): string | undefined {
  const s = str(v, 128);
  return s && SAFE_SHA_RE.test(s) ? s : undefined;
}

function safeProjectId(raw: Record<string, unknown>): string | undefined {
  const s = str(raw.projectId ?? raw.project_id, 80);
  return s && SAFE_PROJECT_ID_RE.test(s) ? s : undefined;
}

function resolveNodeKind(v: unknown): WorkflowNodeKind | undefined {
  if (typeof v !== "string") return undefined;
  const norm = v.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((WORKFLOW_NODE_KINDS as readonly string[]).includes(norm)) return norm as WorkflowNodeKind;
  return NODE_KIND_ALIASES[norm];
}

function resolveAssetKind(v: unknown, fallback: StudioAssetPickerKind = "image"): StudioAssetPickerKind {
  if (typeof v !== "string") return fallback;
  const norm = v.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return ASSET_KIND_ALIASES[norm] ?? fallback;
}

function resolveTakeMediaKind(v: unknown): StudioTakeCompareMediaKind {
  if (typeof v !== "string") return "image";
  const norm = v.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return TAKE_MEDIA_ALIASES[norm] ?? "image";
}

function parsePosition(v: unknown): { x: number; y: number } | undefined {
  if (!isPlainObject(v)) return undefined;
  const x = num(v.x);
  const y = num(v.y);
  return x !== undefined && y !== undefined ? { x, y } : undefined;
}

function workflowPatch(raw: Record<string, unknown>, ctx: Ctx): StudioWorkflowPatchSpec | null {
  const nodes: StudioWorkflowPatchNode[] = [];
  const rawNodes = arr(raw.nodes);
  for (const it of rawNodes) {
    if (!isPlainObject(it)) continue;
    const kind = resolveNodeKind(it.kind ?? it.nodeKind ?? it.node_kind ?? it.type);
    if (!kind) {
      ctx.notes.push("已忽略未知类型的工作流节点");
      continue;
    }
    const label = str(it.label ?? it.title ?? it.name, 80) ?? WORKFLOW_NODE_SPECS[kind].label;
    const refId = str(it.refId ?? it.ref_id ?? it.ref, 64);
    const id = str(it.id ?? it.nodeId ?? it.node_id, 64);
    const position = parsePosition(it.position ?? it.pos);
    const cfgRaw = isPlainObject(it.config) ? it.config : isPlainObject(it.params) ? it.params : undefined;
    nodes.push({
      ...optional("refId", refId),
      ...optional("id", id),
      kind,
      label,
      ...optional("position", position),
      ...optional("config", cfgRaw ? { ...cfgRaw } : undefined),
    });
  }

  const edges: StudioWorkflowPatchEdge[] = [];
  for (const it of arr(raw.edges ?? raw.connections)) {
    if (!isPlainObject(it)) continue;
    const sourceRef = str(it.sourceRef ?? it.source_ref ?? it.fromRef ?? it.from_ref, 64);
    const sourceNodeId = str(it.sourceNodeId ?? it.source_node_id ?? it.source ?? it.from, 64);
    const targetRef = str(it.targetRef ?? it.target_ref ?? it.toRef ?? it.to_ref, 64);
    const targetNodeId = str(it.targetNodeId ?? it.target_node_id ?? it.target ?? it.to, 64);
    const sourcePort = str(it.sourcePort ?? it.source_port ?? it.fromPort ?? it.from_port, 40);
    const targetPort = str(it.targetPort ?? it.target_port ?? it.toPort ?? it.to_port, 40);
    if ((!sourceRef && !sourceNodeId) || (!targetRef && !targetNodeId) || !sourcePort || !targetPort) {
      continue;
    }
    edges.push({
      ...optional("sourceRef", sourceRef),
      ...optional("sourceNodeId", sourceNodeId),
      sourcePort,
      ...optional("targetRef", targetRef),
      ...optional("targetNodeId", targetNodeId),
      targetPort,
    });
  }

  if (nodes.length === 0 && edges.length === 0 && !ctx.partial) return null;

  const credits = num(raw.estimatedCredits ?? raw.estimated_credits ?? raw.credits ?? raw.cost);
  return {
    type: "studio_workflow_patch",
    ...optional("projectId", safeProjectId(raw)),
    ...optional("title", str(raw.title)),
    ...optional("summary", str(raw.summary ?? raw.description ?? raw.note, 600)),
    ...optional("estimatedCredits", credits !== undefined && credits >= 0 ? credits : undefined),
    ...optional("replace", boolOpt(raw.replace)),
    ...optional("autoRun", boolOpt(raw.autoRun ?? raw.auto_run)),
    nodes: cap(nodes, STUDIO_WORKFLOW_LIMITS.patchNodes, ctx, "工作流节点"),
    edges: cap(edges, STUDIO_WORKFLOW_LIMITS.patchEdges, ctx, "工作流连线"),
  };
}

function parseFieldOptions(v: unknown): StudioInspectorFieldOption[] {
  const out: StudioInspectorFieldOption[] = [];
  for (const item of arr(v)) {
    if (typeof item === "string" || typeof item === "number") {
      const label = str(item, 80);
      if (label !== undefined) out.push({ label, value: item });
    } else if (isPlainObject(item)) {
      const label = str(item.label ?? item.name ?? item.title ?? item.value, 80);
      const rawVal = item.value ?? item.id ?? label;
      const val = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : str(rawVal, 120);
      if (label && val !== undefined) out.push({ label, value: val });
    }
    if (out.length >= 24) break;
  }
  return out;
}

function nodeInspector(raw: Record<string, unknown>, ctx: Ctx): StudioNodeInspectorSpec | null {
  const nodeId = str(raw.nodeId ?? raw.node_id ?? raw.id, 64);
  if (!nodeId && !ctx.partial) return null;

  const fields: StudioInspectorField[] = [];
  const seen = new Set<string>();
  for (const it of arr(raw.fields ?? raw.params ?? raw.inputs)) {
    if (!isPlainObject(it)) continue;
    const id = str(it.id ?? it.key ?? it.name, 64);
    if (!id || seen.has(id)) continue;
    const label = str(it.label ?? it.title, 80) ?? id;
    const options = parseFieldOptions(it.options ?? it.presets);
    const kindRaw = typeof (it.kind ?? it.type) === "string" ? String(it.kind ?? it.type).trim().toLowerCase() : "";
    let kind: StudioInspectorFieldKind =
      FIELD_KIND_ALIASES[kindRaw] ??
      (options.length > 0
        ? "select"
        : typeof it.value === "boolean"
          ? "toggle"
          : typeof it.value === "number"
            ? "number"
            : "text");
    if (kind === "select" && options.length === 0) kind = "text";

    const rawVal = it.value ?? it.default;
    const min = num(it.min);
    const max = num(it.max);
    const step = num(it.step);
    let value: string | number | boolean;
    if (kind === "toggle") {
      value = rawVal === true || rawVal === "true" || rawVal === 1;
    } else if (kind === "number" || kind === "slider") {
      value = num(rawVal) ?? min ?? 0;
    } else if (kind === "select") {
      value =
        typeof rawVal === "number" && Number.isFinite(rawVal)
          ? rawVal
          : (str(rawVal, 200) ?? options[0]?.value ?? "");
    } else {
      value =
        typeof rawVal === "string"
          ? rawVal.slice(0, 2000)
          : num(rawVal) !== undefined
            ? String(num(rawVal))
            : "";
    }

    seen.add(id);
    fields.push({
      id,
      label,
      kind,
      value,
      ...optional("min", min),
      ...optional("max", max),
      ...optional("step", step !== undefined && step > 0 ? step : undefined),
      ...optional("unit", str(it.unit, 24)),
      ...(options.length > 0 ? { options } : {}),
    });
  }

  const dur = num(raw.durationSec ?? raw.duration_sec ?? raw.duration);
  const rawPrompt =
    typeof raw.prompt === "string"
      ? raw.prompt.trim()
      : typeof raw.text === "string"
        ? raw.text.trim()
        : undefined;

  return {
    type: "studio_node_inspector",
    ...optional("projectId", safeProjectId(raw)),
    ...optional("title", str(raw.title)),
    nodeId: nodeId ?? "",
    ...optional("nodeLabel", str(raw.nodeLabel ?? raw.node_label ?? raw.label, 80)),
    ...optional("nodeKind", resolveNodeKind(raw.nodeKind ?? raw.node_kind ?? raw.kind)),
    ...optional("model", str(raw.model, 120)),
    ...optional("aspect", str(raw.aspect ?? raw.aspectRatio ?? raw.aspect_ratio, 24)),
    ...optional("durationSec", dur !== undefined && dur > 0 ? dur : undefined),
    ...optional("prompt", rawPrompt !== undefined ? rawPrompt.slice(0, STUDIO_WORKFLOW_LIMITS.prompt) : undefined),
    fields: cap(fields, STUDIO_WORKFLOW_LIMITS.inspectorFields, ctx, "节点参数"),
  };
}

function takeCompare(raw: Record<string, unknown>, ctx: Ctx): StudioTakeCompareSpec | null {
  const nodeId = str(raw.nodeId ?? raw.node_id, 64);
  if (!nodeId && !ctx.partial) return null;

  const takes: StudioTakeCompareItem[] = [];
  for (const it of arr(raw.takes ?? raw.candidates ?? raw.items)) {
    if (!isPlainObject(it)) continue;
    const takeId = str(it.takeId ?? it.take_id ?? it.id, 64);
    if (!takeId) continue;
    const verRaw = num(it.version ?? it.ver);
    const version = verRaw !== undefined && verRaw >= 1 ? Math.trunc(verRaw) : takes.length + 1;
    const qaScore = num(it.qaScore ?? it.qa_score ?? it.score);
    takes.push({
      takeId,
      version,
      ...optional("label", str(it.label ?? it.name, 80)),
      ...optional("model", str(it.model ?? it.provider, 100)),
      ...optional("blobSha", safeSha(it.blobSha ?? it.blob_sha ?? it.sha256)),
      mediaKind: resolveTakeMediaKind(it.mediaKind ?? it.media_kind ?? it.ownerKind ?? it.kind),
      ...optional("qaScore", qaScore),
      ...optional("qaNote", str(it.qaNote ?? it.qa_note ?? it.note ?? it.reason, 400)),
      ...optional("recommended", boolOpt(it.recommended ?? it.isRecommended)),
    });
  }

  if (takes.length === 0 && !ctx.partial) return null;

  return {
    type: "studio_take_compare",
    ...optional("projectId", safeProjectId(raw)),
    ...optional("title", str(raw.title)),
    nodeId: nodeId ?? "",
    ...optional("nodeLabel", str(raw.nodeLabel ?? raw.node_label, 80)),
    takes: cap(takes, STUDIO_WORKFLOW_LIMITS.takes, ctx, "候选版本"),
  };
}

function storyboardPro(raw: Record<string, unknown>, ctx: Ctx): StudioStoryboardProSpec | null {
  const shots: StudioStoryboardProShot[] = [];
  for (const it of arr(raw.shots ?? raw.items)) {
    if (!isPlainObject(it)) continue;
    const line = str(it.line ?? it.text ?? it.voiceover ?? it.narration, 1000);
    const prompt = str(it.prompt ?? it.visual_prompt ?? it.image_prompt, 1500);
    if (!line && !prompt) continue;
    const dur = num(it.duration ?? it.durationSec ?? it.duration_sec);
    shots.push({
      no: str(it.no, 12) ?? String(shots.length + 1).padStart(2, "0"),
      ...optional("shotType", str(it.shotType ?? it.shot_type ?? it.camera ?? it.type, 40)),
      ...optional("title", str(it.title ?? it.name, 100)),
      line: line ?? "",
      prompt: prompt ?? line ?? "",
      ...optional("duration", dur !== undefined && dur > 0 ? dur : undefined),
      ...optional("imageModel", str(it.imageModel ?? it.image_model, 100)),
      ...optional("videoModel", str(it.videoModel ?? it.video_model, 100)),
    });
  }

  if (shots.length === 0 && !ctx.partial) return null;

  const rawCps = num(raw.cps);
  return {
    type: "studio_storyboard_pro",
    ...optional("projectId", safeProjectId(raw)),
    ...optional("title", str(raw.title)),
    cps: rawCps !== undefined ? Math.max(2, Math.min(8, rawCps)) : 4.5,
    ...optional("aspect", str(raw.aspect ?? raw.aspectRatio ?? raw.aspect_ratio, 24)),
    shots: cap(shots, STUDIO_WORKFLOW_LIMITS.shots, ctx, "分镜"),
  };
}

function runConsole(raw: Record<string, unknown>, ctx: Ctx): StudioRunConsoleSpec {
  const nodeIds: string[] = [];
  const seen = new Set<string>();
  for (const it of arr(raw.nodeIds ?? raw.node_ids)) {
    const id = str(it, 64);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    nodeIds.push(id);
  }
  return {
    type: "studio_run_console",
    ...optional("projectId", safeProjectId(raw)),
    ...optional("title", str(raw.title)),
    nodeIds: cap(nodeIds, STUDIO_WORKFLOW_LIMITS.runNodeIds, ctx, "监控节点"),
    ...optional("summary", str(raw.summary ?? raw.note, 600)),
  };
}

function assetPicker(raw: Record<string, unknown>, ctx: Ctx): StudioAssetPickerSpec | null {
  const kind = resolveAssetKind(raw.kind ?? raw.assetKind ?? raw.asset_kind, "image");
  const items: StudioAssetPickerItem[] = [];
  for (const it of arr(raw.items ?? raw.assets ?? raw.voices ?? raw.tracks)) {
    if (!isPlainObject(it)) continue;
    const id = str(it.id ?? it.assetId ?? it.asset_id ?? it.voiceId ?? it.voice_id ?? it.trackId ?? it.track_id, 80);
    const name = str(it.name ?? it.title ?? it.label, 120);
    if (!id || !name) continue;
    const durSec = num(it.durationSec ?? it.duration_sec ?? it.duration);
    const durMs = num(it.durationMs ?? it.duration_ms);
    const durationSec =
      durSec !== undefined && durSec > 0
        ? durSec
        : durMs !== undefined && durMs > 0
          ? Math.round((durMs / 1000) * 10) / 10
          : undefined;
    items.push({
      id,
      name,
      kind: resolveAssetKind(it.kind, kind),
      ...optional("subtitle", str(it.subtitle ?? it.description ?? it.tags ?? it.artist, 200)),
      ...optional("blobSha", safeSha(it.blobSha ?? it.blob_sha ?? it.sha256)),
      ...optional("voiceId", str(it.voiceId ?? it.voice_id, 100)),
      ...optional("providerId", str(it.providerId ?? it.provider_id ?? it.provider, 80)),
      ...optional("trackId", str(it.trackId ?? it.track_id, 100)),
      ...optional("durationSec", durationSec),
    });
  }

  if (items.length === 0 && !ctx.partial) return null;

  return {
    type: "studio_asset_picker",
    ...optional("projectId", safeProjectId(raw)),
    ...optional("title", str(raw.title)),
    ...optional("targetNodeId", str(raw.targetNodeId ?? raw.target_node_id ?? raw.nodeId, 64)),
    ...optional("targetPort", str(raw.targetPort ?? raw.target_port ?? raw.port, 40)),
    kind,
    items: cap(items, STUDIO_WORKFLOW_LIMITS.assets, ctx, "资产条目"),
  };
}

function projectCard(raw: Record<string, unknown>, ctx: Ctx): StudioProjectCardSpec | null {
  return validateStudioProjectCard(raw, ctx, {
    str,
    num,
    arr,
    cap,
    optional,
    isPlainObject,
    safeSha,
    safeProjectId,
    resolveMediaKind: resolveTakeMediaKind,
  });
}

export const STUDIO_WORKFLOW_VALIDATORS: Record<
  StudioWorkflowIuiType,
  (raw: Record<string, unknown>, ctx: Ctx) => StudioWorkflowIuiSpec | null
> = {
  studio_workflow_patch: workflowPatch,
  studio_node_inspector: nodeInspector,
  studio_take_compare: takeCompare,
  studio_storyboard_pro: storyboardPro,
  studio_run_console: runConsole,
  studio_asset_picker: assetPicker,
  studio_project_card: projectCard,
};

export const STUDIO_WORKFLOW_ALIASES: Record<string, StudioWorkflowIuiType> = {
  workflow_patch: "studio_workflow_patch",
  studio_patch: "studio_workflow_patch",
  workflow_graph: "studio_workflow_patch",
  node_inspector: "studio_node_inspector",
  studio_inspector: "studio_node_inspector",
  take_compare: "studio_take_compare",
  studio_compare: "studio_take_compare",
  storyboard_pro: "studio_storyboard_pro",
  studio_storyboard: "studio_storyboard_pro",
  run_console: "studio_run_console",
  studio_console: "studio_run_console",
  asset_picker: "studio_asset_picker",
  studio_assets: "studio_asset_picker",
  studio_media_card: "studio_project_card",
  studio_result: "studio_project_card",
};

export function resolveStudioWorkflowType(raw: unknown): StudioWorkflowIuiType | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim().toLowerCase();
  if ((STUDIO_WORKFLOW_TYPES as readonly string[]).includes(t)) return t as StudioWorkflowIuiType;
  return STUDIO_WORKFLOW_ALIASES[t] ?? null;
}

export function validateStudioWorkflowSpec(
  raw: Record<string, unknown>,
  partial: boolean,
): { ok: true; spec: StudioWorkflowIuiSpec; notes: string[] } | { ok: false; reason: string } {
  const type = resolveStudioWorkflowType(raw.type);
  if (!type) {
    return {
      ok: false,
      reason: typeof raw.type === "string" ? `unknown_type:${raw.type.slice(0, 40)}` : "missing_type",
    };
  }
  const ctx: Ctx = { notes: [], partial };
  try {
    const spec = STUDIO_WORKFLOW_VALIDATORS[type](raw, ctx);
    if (!spec) return { ok: false, reason: `invalid_${type}` };
    const sub = str(raw.subtitle, 300);
    return { ok: true, spec: sub ? { ...spec, subtitle: sub } : spec, notes: ctx.notes };
  } catch {
    return { ok: false, reason: `invalid_${type}` };
  }
}
