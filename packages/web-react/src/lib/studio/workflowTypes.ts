// OCV5-1378 Frontend mirror of Media Studio DAG workflow graph, timeline cut, and live director SSE types.

export type WorkflowPortType = "text" | "image" | "video" | "audio" | "cues" | "any";

export const WORKFLOW_NODE_KINDS = [
  "source_prompt",
  "source_asset",
  "source_music",
  "gen_image",
  "gen_video",
  "gen_tts",
  "gen_music",
  "gen_sfx",
  "proc_extract_frame",
  "proc_upscale",
  "proc_stt",
  "qa_inspect",
  "compare_select",
  "compose_cut",
] as const;

export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number];
export type WorkflowNodeStatus = "idle" | "queued" | "running" | "succeeded" | "failed" | "canceled";

export interface WorkflowPortSpec {
  id: string;
  label: string;
  type: WorkflowPortType;
  multiple?: boolean;
  required?: boolean;
}

export interface WorkflowNodeSpec {
  kind: WorkflowNodeKind;
  label: string;
  shortLabel: string;
  category: "source" | "generate" | "process" | "branch" | "compose";
  description: string;
  inputs: readonly WorkflowPortSpec[];
  outputs: readonly WorkflowPortSpec[];
  defaultConfig: Record<string, unknown>;
}

export const PORT_COLORS: Record<WorkflowPortType, string> = {
  text: "var(--iui-c1, var(--info))",
  image: "var(--iui-c5, var(--accent))",
  video: "var(--iui-c4, var(--accent))",
  audio: "var(--iui-c3, var(--warning))",
  cues: "var(--iui-c2, var(--success))",
  any: "var(--faint)",
};

export const PORT_LABELS: Record<WorkflowPortType, string> = {
  text: "文本",
  image: "画面",
  video: "视频",
  audio: "音频",
  cues: "字幕/质检",
  any: "通用",
};

export const WORKFLOW_NODE_SPECS: Record<WorkflowNodeKind, WorkflowNodeSpec> = {
  source_prompt: {
    kind: "source_prompt",
    label: "提示词 / 剧本",
    shortLabel: "提示词",
    category: "source",
    description: "编写画面描述、运镜指令或口播台词",
    inputs: [],
    outputs: [{ id: "text", label: "文本", type: "text", multiple: true }],
    defaultConfig: { text: "", role: "prompt" },
  },
  source_asset: {
    kind: "source_asset",
    label: "素材 / 角色设定",
    shortLabel: "素材",
    category: "source",
    description: "引用上传图片、音频、角色定妆照",
    inputs: [],
    outputs: [
      { id: "image", label: "图像", type: "image", multiple: true },
      { id: "audio", label: "音频", type: "audio", multiple: true },
      { id: "video", label: "视频", type: "video", multiple: true },
    ],
    defaultConfig: { assetId: "", blobSha: "", mediaKind: "image", name: "" },
  },
  source_music: {
    kind: "source_music",
    label: "曲库 / 原曲",
    shortLabel: "曲库",
    category: "source",
    description: "选用平台曲库或我的音乐作为配乐",
    inputs: [],
    outputs: [{ id: "audio", label: "音乐", type: "audio", multiple: true }],
    defaultConfig: { providerId: "music-catalog", trackId: "", title: "", blobSha: "" },
  },
  gen_image: {
    kind: "gen_image",
    label: "图像生成",
    shortLabel: "生图",
    category: "generate",
    description: "文生图、参考图生图与图片编辑（GPT Image / Nano Banana 3）",
    inputs: [
      { id: "text", label: "提示词", type: "text" },
      { id: "image", label: "参考图", type: "image", multiple: true },
    ],
    outputs: [{ id: "image", label: "成图", type: "image", multiple: true }],
    defaultConfig: { prompt: "", provider: "", model: "", aspect: "16:9", mode: "t2i" },
  },
  gen_video: {
    kind: "gen_video",
    label: "视频生成",
    shortLabel: "生视频",
    category: "generate",
    description: "文生视频、首尾帧、参考图生视频或延长（Omni / Veo / Muse）",
    inputs: [
      { id: "text", label: "动作提示词", type: "text" },
      { id: "image", label: "首帧", type: "image" },
      { id: "image_end", label: "尾帧", type: "image" },
      { id: "image_ref", label: "角色/场景锚点", type: "image", multiple: true },
      { id: "video", label: "延长源视频", type: "video" },
    ],
    outputs: [{ id: "video", label: "视频", type: "video", multiple: true }],
    defaultConfig: { prompt: "", provider: "", model: "", aspect: "16:9", durationSec: 5, mode: "auto" },
  },
  gen_tts: {
    kind: "gen_tts",
    label: "AI 配音",
    shortLabel: "配音",
    category: "generate",
    description: "口播旁白与角色配音（MiniMax / Gemini / OpenAI）",
    inputs: [{ id: "text", label: "台词", type: "text" }],
    outputs: [{ id: "audio", label: "配音", type: "audio", multiple: true }],
    defaultConfig: { text: "", channel: "minimax", voiceId: "", voice: "", speed: 1, emotion: "" },
  },
  gen_music: {
    kind: "gen_music",
    label: "AI 原创配乐",
    shortLabel: "配乐",
    category: "generate",
    description: "按风格与节拍创作原创音乐（Lyria / Flow Music）",
    inputs: [{ id: "text", label: "风格", type: "text" }],
    outputs: [{ id: "audio", label: "配乐", type: "audio", multiple: true }],
    defaultConfig: { prompt: "", style: "", instrumental: true, bpm: 110, channel: "flow-music" },
  },
  gen_sfx: {
    kind: "gen_sfx",
    label: "AI 音效 / 环境音",
    shortLabel: "音效",
    category: "generate",
    description: "内置免费环境音与 AI 拟声转场音效",
    inputs: [{ id: "text", label: "描述", type: "text" }],
    outputs: [{ id: "audio", label: "音效", type: "audio", multiple: true }],
    defaultConfig: { prompt: "", seconds: 5, mode: "sfx" },
  },
  proc_extract_frame: {
    kind: "proc_extract_frame",
    label: "视频抽帧",
    shortLabel: "抽帧",
    category: "process",
    description: "从视频提取尾帧、首帧或指定时间点画面，直连下段视频首帧或改图（0 积分）",
    inputs: [{ id: "video", label: "输入视频", type: "video" }],
    outputs: [{ id: "image", label: "提取帧", type: "image", multiple: true }],
    defaultConfig: { position: "last", offsetSec: 0.08, timeSec: 0 },
  },
  proc_upscale: {
    kind: "proc_upscale",
    label: "画质超分",
    shortLabel: "超分",
    category: "process",
    description: "1080p / 4K 画面与视频超分增强",
    inputs: [
      { id: "image", label: "图片", type: "image" },
      { id: "video", label: "视频", type: "video" },
    ],
    outputs: [
      { id: "image", label: "高清图", type: "image", multiple: true },
      { id: "video", label: "高清视频", type: "video", multiple: true },
    ],
    defaultConfig: { scale: "1080p" },
  },
  proc_stt: {
    kind: "proc_stt",
    label: "自动字幕识别",
    shortLabel: "字幕",
    category: "process",
    description: "识别口播时间轴并生成精准字幕轨",
    inputs: [
      { id: "audio", label: "音频", type: "audio" },
      { id: "video", label: "视频", type: "video" },
    ],
    outputs: [
      { id: "cues", label: "字幕轨", type: "cues", multiple: true },
      { id: "text", label: "文稿", type: "text", multiple: true },
    ],
    defaultConfig: { language: "zh" },
  },
  qa_inspect: {
    kind: "qa_inspect",
    label: "视觉质检",
    shortLabel: "质检",
    category: "process",
    description: "导演视觉打分并检查一致性、畸变与文字错误",
    inputs: [
      { id: "image", label: "图片", type: "image" },
      { id: "video", label: "视频", type: "video" },
      { id: "image_ref", label: "一致性锚点", type: "image", multiple: true },
      { id: "text", label: "标准", type: "text" },
    ],
    outputs: [
      { id: "cues", label: "报告", type: "cues", multiple: true },
      { id: "image", label: "图片", type: "image", multiple: true },
      { id: "video", label: "视频", type: "video", multiple: true },
    ],
    defaultConfig: { criteria: "检查画面一致性、畸变与文字错误" },
  },
  compare_select: {
    kind: "compare_select",
    label: "分支 A/B 对比",
    shortLabel: "对比",
    category: "branch",
    description: "同屏对比多模型输出，采纳最佳版本流向下游",
    inputs: [
      { id: "in_a", label: "方案 A", type: "any" },
      { id: "in_b", label: "方案 B", type: "any" },
      { id: "in_c", label: "方案 C", type: "any" },
      { id: "in_d", label: "方案 D", type: "any" },
    ],
    outputs: [{ id: "out", label: "采纳结果", type: "any", multiple: true }],
    defaultConfig: { selectedSlot: "", mediaKind: "image" },
  },
  compose_cut: {
    kind: "compose_cut",
    label: "多轨合成导出",
    shortLabel: "合成",
    category: "compose",
    description: "拼接视频、混音配乐与字幕并导出成片",
    inputs: [
      { id: "video", label: "视频轨", type: "video", multiple: true },
      { id: "audio", label: "音轨", type: "audio", multiple: true },
      { id: "cues", label: "字幕", type: "cues" },
    ],
    outputs: [{ id: "video", label: "成片", type: "video", multiple: true }],
    defaultConfig: { resolution: "1080p", subtitles: "burn", ducking: true, grade: "none", seamTrimSec: 0 },
  },
};

export interface WorkflowNode {
  id: string;
  projectId: string;
  kind: WorkflowNodeKind;
  label: string;
  position: { x: number; y: number };
  config: Record<string, unknown>;
  status: WorkflowNodeStatus;
  stale: boolean;
  activeTakeId: string | null;
  outputData: Record<string, unknown> | null;
  lastError: string | null;
  progress: number;
  progressLabel: string;
  groupId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowEdge {
  id: string;
  projectId: string;
  sourceNodeId: string;
  sourcePort: string;
  targetNodeId: string;
  targetPort: string;
  createdAt?: string;
}

export interface TimelineClip {
  id: string;
  nodeId?: string;
  takeId?: string;
  blobSha?: string;
  label: string;
  inSec: number;
  outSec: number;
  durationSec: number;
  transition?: "cut" | "fade" | "dissolve";
  volume?: number;
}

export interface TimelineAudioTrack {
  clipId?: string;
  clipOffsetSec?: number;
  id: string;
  kind: "voice" | "music" | "sfx";
  nodeId?: string;
  takeId?: string;
  label: string;
  startSec: number;
  durationSec: number;
  inSec?: number;
  outSec?: number;
  gain: number;
  ducking?: boolean;
  gainKeyframes?: Array<{ atSec: number; gainDb: number }>;
  effects?: Array<
    | { type: "highpass" | "lowpass"; hz: number }
    | { type: "compressor"; thresholdDb: number; ratio: number }
  >;
  duckDb?: number;
  duck?: { attackMs?: number; releaseMs?: number };
  muted?: boolean;
  fadeInSec?: number;
  fadeOutSec?: number;
}

export interface TimelineCaptionCue {
  speaker?: string;
  startSec: number;
  endSec: number;
  text: string;
}

export interface TimelineCaptionTrack {
  cues: TimelineCaptionCue[];
  style?: { sizePct?: number; position?: "top" | "bottom"; outline?: number };
}

export interface WorkflowTimeline {
  editedBy?: "user" | "agent" | "editor_agent";
  /** Absolute seconds in the final cut. Omit to follow automatic captions. */
  captionTrack?: TimelineCaptionTrack;
  revisionId?: string;
  /** Absent on legacy projects; manual empty tracks are intentional deletions. */
  audioMode?: "auto" | "manual";
  clipMode?: "auto" | "manual";
  keepVideoAudio?: boolean;
  clipAudioGainDb?: number;
  exportMode?: "timeline";
  composeNodeId?: string;
  clips: TimelineClip[];
  audioTracks: TimelineAudioTrack[];
  subtitles: "burn" | "srt" | "none";
  resolution: "1080p" | "720p" | "vertical";
}

export interface WorkflowTemplateNode {
  refId: string;
  kind: WorkflowNodeKind;
  label: string;
  position: { x: number; y: number };
  config: Record<string, unknown>;
  groupId?: string | null;
}

export interface WorkflowTemplateEdge {
  sourceRef: string;
  sourcePort: string;
  targetRef: string;
  targetPort: string;
}

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  builtin: boolean;
  graph: {
    nodes: WorkflowTemplateNode[];
    edges: WorkflowTemplateEdge[];
  };
  createdAt?: string;
}

export interface DirectorStep {
  id: string;
  kind: "thinking" | "tool" | "node";
  textOffset?: number;
  title: string;
  tool?: string;
  status: "running" | "done" | "failed";
  summary?: string;
  detail?: string;
  targetNodeIds?: string[];
  durationMs?: number;
  startedAt: number;
  finishedAt?: number;
}

export interface DirectorReference {
  key: string;
  kind: string;
  label: string;
  nodeId?: string;
  assetId?: string;
  documentText?: string;
}

export interface DirectorTurnRecord {
  id: string;
  projectId: string;
  role: "user" | "assistant";
  text: string;
  references: DirectorReference[];
  steps: DirectorStep[];
  status: "streaming" | "done" | "failed" | "canceled";
  model: string;
  costCredits: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowGraphView {
  branchTimelines?: Record<string, WorkflowTimeline>;
  cutHistory?: { revisionId: string; composeNodeId?: string; createdAt: string; label: string }[];
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  timeline: WorkflowTimeline;
  directorTurns: DirectorTurnRecord[];
}

export interface WorkflowNodeUpsert {
  id?: string;
  kind?: WorkflowNodeKind;
  label?: string;
  position?: { x: number; y: number };
  config?: Record<string, unknown>;
  groupId?: string | null;
  activeTakeId?: string | null;
}

export interface WorkflowEdgeUpsert {
  id?: string;
  sourceNodeId: string;
  sourcePort: string;
  targetNodeId: string;
  targetPort: string;
}

export interface WorkflowGraphPatch {
  finalDelivery?: { composeNodeId: string; takeId: string; revisionId: string; previousTakeId: string | null };
  restoreRevisionId?: string;
  expectedRevisionId?: string | null;
  upsertNodes?: WorkflowNodeUpsert[];
  deleteNodeIds?: string[];
  upsertEdges?: WorkflowEdgeUpsert[];
  deleteEdgeIds?: string[];
  timeline?: WorkflowTimeline;
  autoStale?: boolean;
  expectedNodeIds?: string[];
}

/** Read-only drafts are never graph nodes: no config, handles, run or persistence. */
export interface DirectorPreviewNode {
  id: string;
  refId?: string;
  label: string;
  kind: WorkflowNodeKind;
  position: { x: number; y: number };
  detail?: string;
}
export interface DirectorPreview {
  previewId: string;
  nodes: DirectorPreviewNode[];
  edges: Array<{ sourceRef: string; targetRef: string }>;
}

export type DirectorSseEvent =
  | { type: "graph_preview"; previewId: string; stage: "begin" | "end" }
  | { type: "graph_preview"; previewId: string; stage: "node"; node: DirectorPreviewNode }
  | { type: "graph_preview"; previewId: string; stage: "edge"; edge: DirectorPreview["edges"][number] }
  | { type: "turn_start"; userTurnId: string; assistantTurnId: string; model: string }
  | { type: "thinking_delta"; stepId: string; delta: string; textOffset?: number; startedAt?: number }
  | { type: "tool_start"; stepId: string; textOffset?: number; startedAt?: number; tool: string; title: string; targetNodeIds?: string[]; summary?: string }
  | {
      type: "tool_result";
      stepId: string;
      tool: string;
      ok?: boolean;
      status?: "done" | "failed";
      title?: string;
      textOffset?: number;
      finishedAt?: number;
      detail?: string;
      summary: string;
      targetNodeIds?: string[];
      durationMs?: number;
      queuedNodeIds?: string[];
      error?: string;
    }
  | { type: "graph_updated"; nodes: WorkflowNode[]; edges: WorkflowEdge[]; timeline?: WorkflowTimeline; focusNodeIds?: string[]; staleNodeIds?: string[] }
  | { type: "text_delta"; delta: string }
  | {
      type: "turn_done";
      turnId?: string;
      assistantTurnId?: string;
      error?: string;
      status: "done" | "failed" | "canceled";
      costCredits: string;
      steps: DirectorStep[];
      text: string;
    };

export function portsCompatible(sourceType: WorkflowPortType, targetType: WorkflowPortType): boolean {
  if (sourceType === "any" || targetType === "any") return true;
  return sourceType === targetType;
}
