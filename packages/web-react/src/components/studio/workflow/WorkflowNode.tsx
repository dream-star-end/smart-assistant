// OCV5-1378 Interactive workflow node card (ComfyUI + Flora style):
// typed left/right ports, inline preview & parameter editing, model status dot, take switcher, and error recovery.

import { useConfirm } from "../../ui/ConfirmDialog";
import {
  AlertCircle,
  AudioLines,
  Captions,
  Check,
  Clapperboard,
  Columns2,
  Copy,
  Disc3,
  FastForward,
  FileText,
  Film,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  Maximize2,
  Mic,
  Music2,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useBlobUrl } from "../../../hooks/useBlobUrl";
import { useDeveloperMode } from "../../../lib/developerMode";
import { isImeComposingKeyEvent } from "../../../lib/ime";
import { filmNodePaused, pausedFilmNode } from "../../../lib/studio/filmState";
import { formatModelPricing, workflowFailureText, workflowResultUncertain } from "../../../lib/studio/format";
import { userFacingError } from "../../../lib/userErrorView";
import type {
  ProviderInfo,
  ProviderState,
  ProvidersView,
  StudioAsset,
  StudioTake,
} from "../../../lib/studio/types";
import {
  PORT_COLORS,
  PORT_LABELS,
  WORKFLOW_NODE_SPECS,
  type WorkflowEdge,
  type WorkflowNode as WorkflowNodeModel,
  type WorkflowNodeKind,
  type WorkflowPortType,
} from "../../../lib/studio/workflowTypes";
import type { AuthSession } from "../../../lib/types";
import { isFlowVideo, selectedVideo, videoRange } from "../../../lib/studio/videoOptions";
import { resolveNodeTakes, resolvePreviewTake } from "../../../lib/studio/workflowMedia";
import { WorkflowMusicChoice } from "./WorkflowMusicChoice";
import { StudioCastVoice } from "./StudioCastVoice";
import { NodeThumbnail } from "./WorkflowTakeViewer";
import {
  FALLBACK_VOICES_BY_CHANNEL,
  VoicePicker,
  isVoiceCompatibleWithChannel,
  normalizeVoiceChannel,
  useStudioChannelVoices,
} from "./VoicePicker";
import { MediaThumb } from "../MediaThumb";
import {
  NODE_HEADER_HEIGHT,
  NODE_PORTS_TOP,
  NODE_WIDTH,
  PORT_ROW_GAP,
  PORT_ROW_HEIGHT,
  type Point2D,
} from "./graphLayout";

const WF_THUMB_STAGE =
  "relative h-[132px] w-full rounded-md overflow-hidden bg-sidebar border border-border [&_.st-media-fill]:size-full [&_.st-media-fill]:object-cover";
const WF_THUMB_EMPTY =
  "flex flex-col items-center justify-center gap-1 size-full text-faint text-caption";
const WF_FIELD_COMMON =
  "rounded-sm border border-border-strong bg-bg text-fg text-meta outline-none transition-colors duration-150 focus:border-accent";
const WF_SELECT = `${WF_FIELD_COMMON} h-7 px-[7px]`;
const WF_INPUT = `${WF_FIELD_COMMON} h-7 px-[7px]`;
const WF_TEXTAREA = `${WF_FIELD_COMMON} w-full px-[7px] py-[5px] resize-none leading-[1.45]`;
const WF_ACT_BTN =
  "inline-flex items-center gap-[3px] h-6 px-[7px] rounded-sm text-caption font-medium text-muted cursor-pointer hover:enabled:bg-hover hover:enabled:text-fg disabled:opacity-40 disabled:cursor-default [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-2.5";
const WF_ACT_ICON =
  "inline-flex items-center justify-center size-6 rounded-sm text-faint cursor-pointer hover:bg-hover hover:text-fg [@media(hover:none)]:size-11";
const MEDIA_KIND_LABELS: Record<string, string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
};
const WF_STATUS_TONE: Record<string, string> = {
  running: "bg-accent-soft text-accent",
  queued: "bg-info-soft text-info",
  ok: "bg-success-soft text-success",
  stale: "bg-warning-soft text-warning",
  bad: "border oc-callout-danger text-danger",
};
const WF_PROVIDER_DOT: Record<ProviderState, string> = {
  ready: "bg-success shadow-[0_0_0_2px_var(--success-soft)]",
  offline: "bg-danger",
  unconfigured: "bg-warning",
  disabled: "bg-warning",
};
function wfChipClass(active: boolean): string {
  return active
    ? "px-1.5 py-0.5 rounded-sm text-caption font-medium cursor-pointer border bg-accent-soft text-accent border-accent/35"
    : "px-1.5 py-0.5 rounded-sm text-caption font-medium cursor-pointer border border-transparent bg-hover text-muted hover:text-fg";
}

export interface ConnectingWireState {
  sourceNodeId: string;
  sourcePort: string;
  portType: WorkflowPortType;
}

export interface WorkflowNodeProps {
  auth: AuthSession;
  node: WorkflowNodeModel;
  allNodes: readonly WorkflowNodeModel[];
  allEdges: readonly WorkflowEdge[];
  takes: readonly StudioTake[];
  moreTakesPossible?: boolean;
  assets?: readonly StudioAsset[];
  providers?: ProvidersView;
  projectSettings?: Record<string, unknown>;
  dragOffset?: Point2D;
  selected: boolean;
  directorActive: boolean;
  connectingFrom: ConnectingWireState | null;
  hoveredTargetPort: { nodeId: string; portId: string } | null;
  isPortCompatible?: (targetNodeId: string, targetPortId: string) => boolean;
  onPointerDownNode: (nodeId: string, e: ReactPointerEvent<HTMLDivElement>) => void;
  onStartConnect: (
    nodeId: string,
    portId: string,
    portType: WorkflowPortType,
    e: ReactPointerEvent<HTMLButtonElement>,
  ) => void;
  onHoverTargetPort: (target: { nodeId: string; portId: string } | null) => void;
  onCompleteConnect: (targetNodeId: string, targetPortId: string) => void;
  onUpdateNode: (
    nodeId: string,
    patch: { label?: string; config?: Record<string, unknown> },
  ) => unknown;
  onRunNode: (nodeId: string, mode: "single" | "downstream") => void;
  onOpenPreview: (nodeId: string, takeId?: string) => void;
  onDuplicateNode: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  onAskDirector?: (node: WorkflowNodeModel) => void;
  onOpenTimeline?: (composeNodeId: string) => void;
  onOpenCompare?: (nodeId: string) => void;
  onContinueFromLastFrame?: (videoNodeId: string) => void;
}

const CATEGORY_ACCENT: Record<string, string> = {
  source: "var(--iui-c1, var(--info))",
  generate: "var(--iui-c5, var(--accent))",
  process: "var(--iui-c2, var(--success))",
  branch: "var(--iui-c3, var(--warning))",
  compose: "var(--iui-c4, var(--accent))",
};

const STATE_LABEL: Record<ProviderState, string> = {
  ready: "在线",
  offline: "离线",
  unconfigured: "未配置",
  disabled: "已停用",
};

export const TTS_VOICE_PRESETS: Record<string, ReadonlyArray<{ id: string; label: string }>> = {
  minimax: FALLBACK_VOICES_BY_CHANNEL.minimax.map((v) => ({ id: v.id, label: v.name })),
  gemini: FALLBACK_VOICES_BY_CHANNEL.gemini.map((v) => ({ id: v.id, label: v.name })),
  openai: FALLBACK_VOICES_BY_CHANNEL.openai.map((v) => ({ id: v.id, label: v.name })),
  edge: FALLBACK_VOICES_BY_CHANNEL.edge.map((v) => ({ id: v.id, label: v.name })),
};

function providerUnavailableText(state: ProviderState, reason?: string): string {
  if (reason === "NOT_ALLOWED_FOR_USER") return "无权限";
  return STATE_LABEL[state];
}

export interface ChannelOption {
  value: string;
  label: string;
  state: ProviderState;
  disabled: boolean;
}

export function buildTtsChannelOptions(providers: ProvidersView | undefined): {
  options: ChannelOption[];
  stateByValue: Map<string, ProviderState>;
} {
  if (!providers) {
    const options: ChannelOption[] = [
      { value: "minimax", label: "MiniMax Speech", state: "ready", disabled: false },
      { value: "gemini", label: "Gemini TTS", state: "ready", disabled: false },
      { value: "openai", label: "OpenAI TTS", state: "ready", disabled: false },
      { value: "edge", label: "Edge TTS", state: "ready", disabled: false },
    ];
    return { options, stateByValue: new Map(options.map((o) => [o.value, o.state])) };
  }

  const voiceKind = providers.kinds.find((k) => k.kind === "voice");
  const voiceProviders = voiceKind?.providers ?? [];
  const minimaxProvider =
    voiceProviders.find((p) => p.id.includes("minimax")) ?? voiceProviders[0];
  const minimaxReady = minimaxProvider
    ? minimaxProvider.state === "ready"
    : voiceKind?.state === "ready";
  const minimaxState: ProviderState = minimaxReady
    ? "ready"
    : (minimaxProvider?.state ?? (voiceKind?.state === "offline" ? "offline" : "unconfigured"));
  const minimaxPricing = minimaxProvider?.models.find((m) => m.pricing)?.pricing;
  const minimaxPriceText = minimaxPricing ? ` · ${formatModelPricing(minimaxPricing, "image").replace("/张", "/次")}` : "";

  const c = providers.creative;
  const geminiReady = Boolean(c && ((c.sharedAudio && c.audioReady) || c.engine));
  const openaiReady = Boolean(c?.sharedAudio && c.openaiReady);
  const edgeReady = Boolean(c?.edge);

  const mk = (
    value: string,
    name: string,
    ready: boolean,
    fallbackState: ProviderState,
    reason?: string,
    priceSuffix = "",
  ): ChannelOption => {
    const state: ProviderState = ready ? "ready" : fallbackState;
    const suffix = ready ? priceSuffix : ` (${reason === "NOT_ALLOWED_FOR_USER" ? "无权限" : fallbackState === "offline" ? "离线" : "未开通"})`;
    return {
      value,
      label: `${ready ? "●" : "○"} ${name}${suffix}`,
      state,
      disabled: !ready,
    };
  };

  const options: ChannelOption[] = [
    mk("minimax", "MiniMax Speech", minimaxReady, minimaxState, minimaxProvider?.reason, minimaxPriceText),
    mk("gemini", "Gemini TTS", geminiReady, "disabled"),
    mk("openai", "OpenAI TTS", openaiReady, "disabled"),
    mk("edge", "Edge TTS", edgeReady, "disabled"),
    ...(c?.sound?.voice ? [mk("sound", "OpenAI Sound · 合成旁白", true, "disabled")] : []),
  ];
  return { options, stateByValue: new Map(options.map((o) => [o.value, o.state])) };
}

export function buildMusicChannelOptions(providers: ProvidersView | undefined): {
  options: ChannelOption[];
  stateByValue: Map<string, ProviderState>;
} {
  if (!providers) {
    const options: ChannelOption[] = [
      { value: "flow-music", label: "Flow Music", state: "ready", disabled: false },
      { value: "lyria", label: "Lyria", state: "ready", disabled: false },
    ];
    return { options, stateByValue: new Map(options.map((o) => [o.value, o.state])) };
  }
  const c = providers.creative;
  const flowReady = Boolean(c?.subscriptionMusic && c?.sharedAudio);
  const lyriaReady = Boolean(c && (c.sharedAudio ? (c.apiMusicReady ?? c.audioReady) : c.engine));
  const options: ChannelOption[] = [
    {
      value: "flow-music",
      label: flowReady ? "● Flow Music" : "○ Flow Music (未开通)",
      state: flowReady ? "ready" : "disabled",
      disabled: !flowReady,
    },
    {
      value: "lyria",
      label: lyriaReady ? "● Lyria" : "○ Lyria (未开通)",
      state: lyriaReady ? "ready" : "disabled",
      disabled: !lyriaReady,
    },
  ];
  if (c?.sound) options.push({
    value: "sound", label: "● OpenAI Sound · 纯音乐", state: "ready", disabled: false,
  });
  return { options, stateByValue: new Map(options.map((o) => [o.value, o.state])) };
}

/** Check whether a workflow node kind has at least one enabled backend capability. */
export function getNodeKindAvailability(
  kind: WorkflowNodeKind,
  providers?: ProvidersView,
): { available: boolean; reason?: string; badge?: string } {
  if (!providers) return { available: true };
  if (kind === "proc_upscale") {
    if (!providers.creative) return { available: true };
    if (!providers.creative.upscale) return { available: false, reason: "未开通" };
    if (providers.creative.upscaleMode === "flow") {
      return { available: true, badge: "Flow AI" };
    }
    return providers.creative.upscaleMode === "local"
      ? { available: true, badge: "本地免费" }
      : { available: true };
  }
  if (kind === "gen_sfx") {
    if (!providers.creative) return { available: true };
    if (providers.creative.sfx || providers.creative.sound) return { available: true };
    if (providers.creative.ambient !== false) {
      return { available: true, badge: "环境音免费" };
    }
    return { available: false, reason: "未开通" };
  }
  if (kind === "gen_music") {
    if (!providers.creative) return { available: true };
    const { options } = buildMusicChannelOptions(providers);
    return options.some((o) => !o.disabled)
      ? { available: true }
      : { available: false, reason: "未开通" };
  }
  if (kind === "gen_tts") {
    const { options } = buildTtsChannelOptions(providers);
    return options.some((o) => !o.disabled)
      ? { available: true }
      : { available: false, reason: "未开通" };
  }
  if (kind === "gen_image" || kind === "gen_video") {
    const mediaKind = kind === "gen_image" ? "image" : "video";
    const kv = providers.kinds.find((k) => k.kind === mediaKind);
    if (!kv) return { available: true };
    const hasReady = kv.providers.some((p) => p.state === "ready") || (kv.providers.length === 0 && kv.state === "ready");
    return hasReady
      ? { available: true }
      : { available: false, reason: kv.state === "offline" ? "离线" : "未开通" };
  }
  return { available: true };
}

const ASPECT_OPTIONS = ["16:9", "9:16", "1:1"] as const;
const AMBIENT_PRESETS = [
  { id: "rain", label: "雨声" },
  { id: "wind", label: "微风" },
  { id: "sea", label: "海浪" },
  { id: "chime", label: "铃声转场" },
  { id: "impact", label: "重击转场" },
] as const;
const SFX_DURATION_OPTIONS = [3, 5, 8, 12] as const;
const EXTRACT_POSITIONS = [
  { id: "last", label: "尾帧" },
  { id: "first", label: "首帧" },
  { id: "middle", label: "中间帧" },
  { id: "timestamp", label: "指定秒" },
] as const;
const COMPOSE_GRADES = [
  { id: "none", label: "原色" },
  { id: "film", label: "电影胶片" },
  { id: "warm", label: "暖金" },
  { id: "cool", label: "冷青" },
] as const;

export function nodeKindIcon(kind: WorkflowNodeKind) {
  switch (kind) {
    case "source_prompt":
      return FileText;
    case "source_asset":
      return ImagePlus;
    case "source_music":
      return Disc3;
    case "gen_image":
      return ImageIcon;
    case "gen_video":
      return Film;
    case "gen_tts":
      return Mic;
    case "gen_music":
      return Music2;
    case "gen_sfx":
      return AudioLines;
    case "proc_extract_frame":
      return Scissors;
    case "proc_upscale":
      return Maximize2;
    case "proc_stt":
      return Captions;
    case "qa_inspect":
      return ShieldCheck;
    case "compare_select":
      return Columns2;
    case "compose_cut":
      return Clapperboard;
  }
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNumber(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function InlineAudioStrip(props: {
  auth: AuthSession;
  blobSha: string | null | undefined;
  label: string;
}) {
  const url = useBlobUrl(props.auth, props.blobSha);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);

  const toggle = () => {
    const el = audioRef.current;
    if (!el || !url) return;
    if (playing) {
      el.pause();
      setPlaying(false);
    } else {
      el.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    }
  };

  return (
    <div
      className="flex items-center gap-2 rounded-lg border border-border bg-bg/70 px-2.5 py-1.5"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        disabled={!url}
        onClick={toggle}
        aria-label={playing ? `暂停 ${props.label}` : `试听 ${props.label}`}
        className="inline-flex h-6 w-6 flex-none items-center justify-center rounded-full bg-accent text-accent-fg disabled:opacity-40"
      >
        {playing ? <Pause size={12} /> : <Play size={12} />}
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex items-end gap-[2px] h-3.5" aria-hidden="true">
          {[35, 70, 50, 90, 40, 80, 60, 100, 45, 75, 55, 85, 40, 65].map((h, idx) => (
            <span
              key={idx}
              className="flex-1 rounded-full bg-accent/60"
              style={{ height: `${h}%`, opacity: url ? 0.9 : 0.3 }}
            />
          ))}
        </div>
        <div className="truncate text-micro text-faint mt-0.5">
          {url ? props.label : "运行节点后可试听音频"}
        </div>
      </div>
      {url && (
        <audio
          ref={audioRef}
          src={url}
          preload="metadata"
          onEnded={() => setPlaying(false)}
          onPause={() => setPlaying(false)}
        />
      )}
    </div>
  );
}

function statusPill(node: WorkflowNodeModel): {
  label: string;
  tone: "idle" | "queued" | "running" | "ok" | "stale" | "bad";
} {
  if (node.status === "running") {
    return {
      label: node.progress > 0 ? `${Math.round(node.progress)}%` : "运行中",
      tone: "running",
    };
  }
  if (node.status === "queued") return { label: "排队", tone: "queued" };
  if (node.status === "failed") return { label: "失败", tone: "bad" };
  if (node.status === "canceled") return { label: "已取消", tone: "idle" };
  if (node.stale) return { label: "待更新", tone: "stale" };
  if (node.status === "succeeded") return { label: "完成", tone: "ok" };
  return { label: "就绪", tone: "idle" };
}

function buildModelOptions(
  providers: ProvidersView | undefined,
  mediaKind: "image" | "video",
): {
  options: Array<{
    value: string;
    provider: string;
    model: string;
    label: string;
    state: ProviderState;
    disabled: boolean;
  }>;
  stateByKey: Map<string, ProviderState>;
  defaultState: ProviderState;
} {
  const kindView = providers?.kinds.find((k) => k.kind === mediaKind);
  const list: ProviderInfo[] = kindView?.providers ?? [];
  const options: Array<{
    value: string;
    provider: string;
    model: string;
    label: string;
    state: ProviderState;
    disabled: boolean;
  }> = [];
  const stateByKey = new Map<string, ProviderState>();
  let anyReady = false;

  for (const p of list) {
    const ready = p.state === "ready";
    if (ready) anyReady = true;
    const dot = ready ? "●" : "○";
    const suffix = ready ? "" : ` (${providerUnavailableText(p.state, p.reason)})`;
    if (p.models.length === 0) {
      const value = `${p.id}::`;
      stateByKey.set(value, p.state);
      options.push({
        value,
        provider: p.id,
        model: "",
        label: `${dot} ${p.label}${suffix}`,
        state: p.state,
        disabled: !ready,
      });
      continue;
    }
    for (const m of p.models) {
      const value = `${p.id}::${m.id}`;
      stateByKey.set(value, p.state);
      const priceText = m.pricing ? ` · ${formatModelPricing(m.pricing, mediaKind)}` : "";
      options.push({
        value,
        provider: p.id,
        model: m.id,
        label: `${dot} ${p.label} · ${m.label}${priceText}${suffix}`,
        state: p.state,
        disabled: !ready,
      });
    }
  }

  const defaultState: ProviderState = anyReady
    ? "ready"
    : kindView?.state === "offline"
      ? "offline"
      : "unconfigured";

  return { options, stateByKey, defaultState };
}

export const WorkflowNode = memo(function WorkflowNode(props: WorkflowNodeProps) {
  const [confirm, confirmEl] = useConfirm();
  const {
    auth,
    node,
    allNodes,
    allEdges,
    takes,
    assets,
    providers,
    dragOffset,
    selected,
    directorActive,
    connectingFrom,
    hoveredTargetPort,
    isPortCompatible,
    onPointerDownNode,
    onStartConnect,
    onHoverTargetPort,
    onCompleteConnect,
    onUpdateNode,
    onRunNode,
    onOpenPreview,
    onDuplicateNode,
    onDeleteNode,
    onAskDirector,
    onOpenTimeline,
    onOpenCompare,
    onContinueFromLastFrame,
  } = props;

  const [developerMode] = useDeveloperMode();
  const spec = WORKFLOW_NODE_SPECS[node.kind];
  const Icon = nodeKindIcon(node.kind);
  const accent = CATEGORY_ACCENT[spec.category] ?? "var(--accent)";
  const pill = statusPill(node);

  // Inline rename state
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.label);
  useEffect(() => {
    setTitleDraft(node.label);
  }, [node.label]);

  // Inline text / prompt local drafts (commit on blur so canvas doesn't spam patches per keystroke)
  const textFieldKey =
    node.kind === "source_prompt" || node.kind === "gen_tts"
      ? "text"
      : node.kind === "qa_inspect"
        ? "criteria"
        : "prompt";
  const serverText = asString(node.config[textFieldKey]);
  const [textDraft, setTextDraft] = useState(serverText);
  useEffect(() => {
    setTextDraft(serverText);
  }, [serverText]);

  // Local voiceId & BPM drafts so typing doesn't fire PATCH per keystroke or snap back on clear
  const serverVoice = asString(node.config.voiceId) || asString(node.config.voice);
  const [voiceDraft, setVoiceDraft] = useState(serverVoice);
  useEffect(() => {
    setVoiceDraft(serverVoice);
  }, [serverVoice]);

  const serverBpm = asNumber(node.config.bpm, 110);
  const [bpmDraft, setBpmDraft] = useState(String(serverBpm));
  useEffect(() => {
    setBpmDraft(String(serverBpm));
  }, [serverBpm]);

  const serverExtractTime = asNumber(node.config.timeSec, 0);
  const [extractTimeDraft, setExtractTimeDraft] = useState(String(serverExtractTime));
  useEffect(() => {
    setExtractTimeDraft(String(serverExtractTime));
  }, [serverExtractTime]);

  const soundSelected = node.config.channel === "sound";
  const soundReady = node.kind === "gen_tts" ? !!providers?.creative?.sound?.voice : !!providers?.creative?.sound;
  const sfxAiReady = !providers?.creative || Boolean(providers.creative.sfx);
  const sfxAmbientReady = providers?.creative?.ambient !== false;
  const rawSfxMode = asString(node.config.mode);
  const sfxMode: "ambient" | "sfx" =
    rawSfxMode === "ambient"
      ? "ambient"
      : rawSfxMode === "sfx"
        ? "sfx"
        : soundSelected || sfxAiReady
          ? "sfx"
          : "ambient";

  // Inline local validation error (missing required prompt with no upstream text edge)
  const [validationError, setValidationError] = useState<string | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);

  const hasUpstreamTextEdge = useMemo(
    () => allEdges.some((e) => e.targetNodeId === node.id && e.targetPort === "text"),
    [allEdges, node.id],
  );
  const hasUpstreamMediaEdge = useMemo(
    () =>
      allEdges.some(
        (e) => e.targetNodeId === node.id && ["image", "image_ref", "video"].includes(e.targetPort),
      ),
    [allEdges, node.id],
  );

  useEffect(() => {
    if (validationError && (textDraft.trim() || hasUpstreamTextEdge)) {
      setValidationError(null);
    }
  }, [validationError, textDraft, hasUpstreamTextEdge]);

  // Elapsed wait timer while node is queued or running
  const isBusy = node.status === "running" || node.status === "queued";
  const paused = pausedFilmNode(node, allNodes, allEdges, providers);
  const [elapsedSec, setElapsedSec] = useState(0);
  useEffect(() => {
    if (!isBusy) {
      setElapsedSec(0);
      return;
    }
    const parsed = Date.parse(node.updatedAt);
    const now = Date.now();
    const startMs =
      Number.isFinite(parsed) && parsed <= now && now - parsed < 30 * 60_000 ? parsed : now;
    const update = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [isBusy, node.updatedAt]);

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== node.label) {
      onUpdateNode(node.id, { label: trimmed });
    } else {
      setTitleDraft(node.label);
    }
  };

  const patchConfig = (partial: Record<string, unknown>) => {
    const unbind = node.kind === "gen_tts" && Array.isArray(node.config.castRefs) &&
      node.config.castRefs.length && !partial.castRefs && ("voiceId" in partial || "channel" in partial);
    return onUpdateNode(node.id, { config: { ...node.config, ...(unbind ? { castRefs: [], style: "", emotion: "", speed: 1 } : {}), ...partial } });
  };

  const commitText = () => {
    if (textDraft !== serverText && !(paused && node.kind === "qa_inspect")) {
      void patchConfig({ [textFieldKey]: textDraft });
    }
  };

  const commitVoice = () => {
    const clean = voiceDraft.trim();
    if (clean !== serverVoice) {
      void patchConfig({ voiceId: clean, voice: clean });
    }
  };

  const commitBpm = () => {
    const trimmed = bpmDraft.trim();
    if (!trimmed) {
      setBpmDraft(String(serverBpm));
      return;
    }
    const parsed = Number(trimmed);
    const clamped = Number.isFinite(parsed) ? Math.max(40, Math.min(220, Math.round(parsed))) : 110;
    setBpmDraft(String(clamped));
    if (clamped !== serverBpm) {
      void patchConfig({ bpm: clamped });
    }
  };

  const commitExtractTime = () => {
    const trimmed = extractTimeDraft.trim();
    if (!trimmed) {
      setExtractTimeDraft(String(serverExtractTime));
      return;
    }
    const parsed = Number(trimmed);
    const clamped = Number.isFinite(parsed) ? Math.max(0, Math.round(parsed * 100) / 100) : 0;
    setExtractTimeDraft(String(clamped));
    if (clamped !== serverExtractTime) {
      void patchConfig({ timeSec: clamped });
    }
  };

  const handleRunAction = async (mode: "single" | "downstream") => {
    if (paused || mixedFrames || awaitingChoice) return;
    if (soundSelected && !soundReady) {
      setValidationError("请刷新服务状态，或手动选择其他服务。");
      return;
    }
    if (workflowResultUncertain(node.lastError)) {
      if (mode !== "single") {
        setValidationError("请先核对生成结果，确认后单独重试该节点。");
        return;
      }
      if (!(await confirm({
        title: "确认再次生成？",
        body: "上次生成可能已经提交。请先查看作品和积分记录，再次生成可能再次扣费。",
        confirmText: "再次生成",
        danger: true,
      }))) return;
    }
    // Local pre-run check: prevent empty-prompt 202 round trips when no upstream text wire exists
    const trimmedText = textDraft.trim();
    if (!trimmedText && !hasUpstreamTextEdge) {
      if (node.kind === "gen_image") {
        setValidationError("请先填写生图提示词或连接上游文本节点");
        promptInputRef.current?.focus();
        return;
      }
      if (node.kind === "gen_tts") {
        setValidationError("请先填写配音台词或连接上游文本节点");
        promptInputRef.current?.focus();
        return;
      }
      if (node.kind === "gen_music" && !asString(node.config.trackId)) {
        setValidationError("请先填写配乐风格描述或连接上游文本节点");
        promptInputRef.current?.focus();
        return;
      }
      if (node.kind === "gen_sfx" && sfxMode === "sfx") {
        setValidationError("请先填写音效描述或连接上游文本节点");
        promptInputRef.current?.focus();
        return;
      }
      if (node.kind === "gen_video" && !hasUpstreamMediaEdge) {
        setValidationError("请先填写视频提示词或连接上游画面/文本节点");
        promptInputRef.current?.focus();
        return;
      }
    }

    // Flush any uncommitted inline draft synchronously before triggering node execution
    const pendingConfig: Record<string, unknown> = {};
    let hasConfigChanges = false;
    if (textDraft !== serverText) {
      pendingConfig[textFieldKey] = textDraft;
      hasConfigChanges = true;
    }
    if (node.kind === "gen_sfx" && sfxMode === "ambient" && node.config.mode !== "ambient") {
      pendingConfig.mode = "ambient";
      pendingConfig.sound = asString(node.config.sound, "rain");
      pendingConfig.seconds = asNumber(node.config.seconds, 5);
      hasConfigChanges = true;
    }
    if (node.kind === "proc_extract_frame") {
      const trimmedTime = extractTimeDraft.trim();
      const parsed = trimmedTime ? Number(trimmedTime) : serverExtractTime;
      const clamped = Number.isFinite(parsed)
        ? Math.max(0, Math.round(parsed * 100) / 100)
        : serverExtractTime;
      if (clamped !== serverExtractTime) {
        pendingConfig.timeSec = clamped;
        hasConfigChanges = true;
        setExtractTimeDraft(String(clamped));
      }
    }
    if (node.kind === "gen_tts" && !soundSelected) {
      const cleanVoice = voiceDraft.trim();
      if (cleanVoice !== serverVoice) {
        pendingConfig.voiceId = cleanVoice;
        pendingConfig.voice = cleanVoice;
        if (Array.isArray(node.config.castRefs) && node.config.castRefs.length) {
          Object.assign(pendingConfig, { castRefs: [], style: "", emotion: "", speed: 1 });
        }
        hasConfigChanges = true;
      }
    }
    if (node.kind === "gen_music") {
      const trimmedBpm = bpmDraft.trim();
      const parsed = trimmedBpm ? Number(trimmedBpm) : serverBpm;
      const clamped = Number.isFinite(parsed) ? Math.max(40, Math.min(220, Math.round(parsed))) : serverBpm;
      if (clamped !== serverBpm) {
        pendingConfig.bpm = clamped;
        hasConfigChanges = true;
        setBpmDraft(String(clamped));
      }
    }
    const trimmedTitle = titleDraft.trim();
    const hasTitleChange = Boolean(trimmedTitle && trimmedTitle !== node.label);

    if (hasConfigChanges || hasTitleChange) {
      setEditingTitle(false);
      const res = onUpdateNode(node.id, {
        ...(hasTitleChange ? { label: trimmedTitle } : {}),
        ...(hasConfigChanges ? { config: { ...node.config, ...pendingConfig } } : {}),
      });
      if (res && typeof (res as Promise<unknown>).then === "function") {
        void (res as Promise<unknown>).then((ok) => {
          if (ok !== false) onRunNode(node.id, mode);
        });
        return;
      }
    }
    onRunNode(node.id, mode);
  };

  const nodeTakes = useMemo(() => resolveNodeTakes(node, takes), [node, takes]);
  const previewTake = useMemo(() => resolvePreviewTake(node, nodeTakes), [node, nodeTakes]);
  const archived = props.moreTakesPossible && (node.status !== "idle" || node.activeTakeId || node.outputData);

  // Resolve A/B/C/D inputs for compare_select
  const compareSlots = useMemo(() => {
    if (node.kind !== "compare_select") return [];
    const nodeMap = new Map(allNodes.map((n) => [n.id, n]));
    const slots = ["in_a", "in_b", "in_c", "in_d"] as const;
    const connected = slots.map((slotId, idx) => {
      const edge = allEdges.find((e) => e.targetNodeId === node.id && e.targetPort === slotId);
      const upstream = edge ? nodeMap.get(edge.sourceNodeId) ?? null : null;
      const upTake = upstream ? resolvePreviewTake(upstream, resolveNodeTakes(upstream, takes)) : null;
      return {
        slotId,
        short: String.fromCharCode(65 + idx),
        upstream,
        take: upTake,
      };
    });
    return connected.filter((s, idx) => idx < 2 || s.upstream !== null);
  }, [node.kind, node.id, allNodes, allEdges, takes]);

  const modelCatalog = useMemo(() => {
    if (node.kind === "gen_image") return buildModelOptions(providers, "image");
    if (node.kind === "gen_video") return buildModelOptions(providers, "video");
    return null;
  }, [node.kind, providers]);

  const ttsCatalog = useMemo(
    () => (node.kind === "gen_tts" ? buildTtsChannelOptions(providers) : null),
    [node.kind, providers],
  );
  const musicCatalog = useMemo(
    () => (node.kind === "gen_music" ? buildMusicChannelOptions(providers) : null),
    [node.kind, providers],
  );

  // Storyboards can specify the model without pinning a provider. Display
  // its unique catalog entry rather than marking a working model offline.
  const provider = asString(node.config.provider);
  const model = asString(node.config.model);
  const matches = !provider && model ? modelCatalog?.options.filter(o => o.model === model) : undefined;
  const selectedModelVal = matches?.length === 1
    ? matches[0]!.value
    : provider || model ? `${provider}::${model}` : "auto";
  const video = node.kind === "gen_video";
  const ports = video || node.kind === "gen_image"
    ? allEdges.filter(e => e.targetNodeId === node.id).map(e => e.targetPort) : [];
  const endFrame = ports.includes("image_end");
  const needsOriginal = node.kind === "gen_image"
    ? !ports.includes("image") && (node.config.mode === "edit" || node.config.mode === "i2i")
    : video && !endFrame && !ports.includes("image_ref") &&
      (node.config.mode === "r2v" || (node.config.mode === "i2v" && !ports.includes("image")) ||
        (node.config.mode === "extend" && !ports.includes("video")));
  const videoModel = video ? selectedVideo(providers, props.projectSettings, provider, model) : undefined;
  const mixedFrames = video && isFlowVideo(videoModel, provider) &&
    ports.includes("image_ref") && (endFrame || ports.includes("image"));
  // Only a previously applied legacy choice may be displayed as selected.
  const selectedCompareSlot = node.config.selectedSlot === undefined
    ? asString(node.outputData?.selectedSlot) : asString(node.config.selectedSlot);
  const awaitingChoice = node.kind === "compare_select" &&
    !compareSlots.some(slot => slot.upstream && slot.slotId === selectedCompareSlot);
  const range = videoRange(videoModel, endFrame);
  const duration = asNumber(node.config.durationSec, range.defaultSec);
  const durationOptions = range.seconds.length <= 5 ? range.seconds :
    range.seconds.filter(sec => [5, 8, 10, range.max, duration].includes(sec));
  const chooseModel = (value: string) => {
    const [nextProvider = "", nextModel = ""] = value === "auto" ? [] : value.split("::");
    const patch: Record<string, unknown> = { provider: nextProvider, model: nextModel };
    if (video) {
      const next = selectedVideo(providers, props.projectSettings, nextProvider, nextModel);
      const nextRange = videoRange(next, endFrame);
      if (!nextRange.seconds.includes(duration)) patch.durationSec = nextRange.nearest(duration);
      if (isFlowVideo(next, nextProvider) && node.config.aspect === "1:1") patch.aspect = "16:9";
    }
    patchConfig(patch);
  };
  const selectedModelInCatalog =
    selectedModelVal === "auto" ||
    Boolean(modelCatalog?.options.some((opt) => opt.value === selectedModelVal));
  const selectedModelState: ProviderState =
    selectedModelVal === "auto"
      ? (modelCatalog?.defaultState ?? "unconfigured")
      : (modelCatalog?.stateByKey.get(selectedModelVal) ?? "offline");

  const ttsChannel = asString(node.config.channel, "minimax");
  const normalizedTtsChannel = normalizeVoiceChannel(ttsChannel);
  const ttsChannelState: ProviderState = ttsCatalog?.stateByValue.get(ttsChannel) ?? (soundSelected ? "offline" : "ready");
  const [musicPickerOpen, setMusicPickerOpen] = useState(false);
  const musicChannel = node.config.channel === "api" ? "lyria" : asString(node.config.channel, "flow-music");
  const musicChannelState: ProviderState = musicCatalog?.stateByValue.get(musicChannel) ?? (soundSelected ? "offline" : "ready");

  const [voicePickerOpen, setVoicePickerOpen] = useState(false);
  const channelVoiceCatalog = useStudioChannelVoices(
    auth,
    node.kind === "gen_tts" && !soundSelected ? normalizedTtsChannel : null,
    assets,
  );
  const selectedVoiceItem = useMemo(
    () => channelVoiceCatalog.findVoice(voiceDraft),
    [channelVoiceCatalog, voiceDraft],
  );
  const isCurrentVoiceInvalid = useMemo(
    () => channelVoiceCatalog.isUnavailableVoice(voiceDraft),
    [channelVoiceCatalog, voiceDraft],
  );

  const succeededTakesCount = useMemo(
    () => nodeTakes.filter(t => t.status === "succeeded" && t.blobSha).length,
    [nodeTakes],
  );

  const x = node.position.x + (dragOffset?.x ?? 0);
  const y = node.position.y + (dragOffset?.y ?? 0);
  const progressLabel = userFacingError(node.progressLabel, "");
  const upstreamCanceled = node.status === "canceled" && node.lastError?.startsWith("上游节点失败导致取消");

  const stopProp = (e: ReactPointerEvent) => e.stopPropagation();

  return (
    <div
      className="wf-node absolute top-0 left-0 z-[2] rounded-lg bg-surface text-fg shadow-[0_0_0_1px_var(--border-strong),var(--shadow-soft-val)] cursor-grab transition-shadow duration-150 hover:shadow-[0_0_0_1.5px_color-mix(in_oklch,var(--accent)_45%,var(--border-strong)),var(--shadow-pop-val)] data-[selected=true]:z-[6] data-[selected=true]:shadow-[0_0_0_2px_var(--accent),var(--shadow-float-val)] data-[director-active=true]:z-[7]"
      data-node-id={node.id}
      data-node-kind={node.kind}
      data-selected={selected ? "true" : "false"}
      data-status={node.status}
      data-stale={node.stale ? "true" : "false"}
      data-director-active={directorActive ? "true" : "false"}
      style={{
        width: NODE_WIDTH,
        transform: `translate3d(${x}px, ${y}px, 0)`,
      }}
      onPointerDown={(e) => onPointerDownNode(node.id, e)}
    >
      {workflowResultUncertain(node.lastError) && confirmEl}
      {/* Top category accent bar */}
      <div className="absolute top-0 left-0 right-0 h-[3px] rounded-t-lg" style={{ background: accent }} aria-hidden="true" />

      {/* Director active floating glow pill */}
      {directorActive && (
        <div
          className="absolute -top-6 right-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-caption font-semibold bg-accent text-accent-fg shadow-soft"
          aria-label="导演正在操作此节点"
        >
          <Sparkles size={11} />
          <span>导演操作中</span>
        </div>
      )}

      {/* Fixed-height Header (exact match with NODE_HEADER_HEIGHT = 40px) */}
      <div className="flex items-center gap-1.5 px-2.5 pt-1 border-b border-border" style={{ height: NODE_HEADER_HEIGHT }}>
        <span className="inline-flex flex-none items-center justify-center" style={{ color: accent }}>
          <Icon size={14} />
        </span>

        {editingTitle ? (
          <input
            type="text"
            className="flex-1 min-w-0 h-6 px-1.5 rounded-sm border border-accent bg-bg text-fg text-meta outline-none"
            aria-label="重命名节点"
            value={titleDraft}
            autoFocus
            onPointerDown={stopProp}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (isImeComposingKeyEvent(e)) return;
              if (e.key === "Enter") commitTitle();
              if (e.key === "Escape") {
                setTitleDraft(node.label);
                setEditingTitle(false);
              }
            }}
          />
        ) : (
          <span
            className="flex-1 min-w-0 truncate text-body font-semibold text-fg"
            title={`${node.label}（双击重命名）`}
            onDoubleClick={(e) => {
              e.stopPropagation();
              setEditingTitle(true);
            }}
          >
            {node.label}
          </span>
        )}

        <span
          className={`inline-flex items-center gap-[3px] flex-none px-[7px] py-[1.5px] rounded-full text-caption font-semibold ${WF_STATUS_TONE[pill.tone] ?? "bg-hover text-faint"}`}
          data-tone={pill.tone}
          title={progressLabel || pill.label}
        >
          {node.status === "running" && <Loader2 size={10} className="animate-spin" />}
          {isBusy && elapsedSec > 0 ? `${pill.label} · ${elapsedSec}s` : pill.label}
        </span>
      </div>

      {/* Fixed-pitch Ports Rail (starts exactly at NODE_PORTS_TOP = 44px) */}
      {(spec.inputs.length > 0 || spec.outputs.length > 0) && (
        <div
          className="flex items-start justify-between border-b border-border bg-bg/55"
          style={{
            paddingTop: NODE_PORTS_TOP - NODE_HEADER_HEIGHT,
            paddingBottom: 4,
          }}
        >
          <div className="flex flex-col min-w-0 flex-1" style={{ gap: PORT_ROW_GAP }}>
            {spec.inputs.map((port) => {
              const compatible = connectingFrom
                ? Boolean(isPortCompatible?.(node.id, port.id))
                : false;
              const portState = connectingFrom
                ? compatible
                  ? "compatible"
                  : "incompatible"
                : "idle";
              const isHovered =
                hoveredTargetPort?.nodeId === node.id && hoveredTargetPort?.portId === port.id;

              return (
                <div
                  key={port.id}
                  className="relative flex items-center pl-3.5 justify-start"
                  style={{ height: PORT_ROW_HEIGHT }}
                  onPointerEnter={() => {
                    if (connectingFrom) {
                      onHoverTargetPort({ nodeId: node.id, portId: port.id });
                    }
                  }}
                  onPointerLeave={() => {
                    if (
                      hoveredTargetPort?.nodeId === node.id &&
                      hoveredTargetPort?.portId === port.id
                    ) {
                      onHoverTargetPort(null);
                    }
                  }}
                  onPointerUp={(e) => {
                    if (connectingFrom) {
                      e.stopPropagation();
                      onCompleteConnect(node.id, port.id);
                    }
                  }}
                >
                  <button
                    type="button"
                    className="wf-port-dot group/port absolute top-1/2 -left-2.5 size-5 [@media(hover:none)]:-left-5 [@media(hover:none)]:size-11 inline-flex items-center justify-center rounded-full border-0 bg-transparent p-0 -translate-y-1/2 cursor-crosshair z-[4] data-[port-state=incompatible]:cursor-not-allowed"
                    data-port-dir="in"
                    data-port-id={port.id}
                    data-port-type={port.type}
                    data-port-state={portState}
                    data-hovered={isHovered ? "true" : "false"}
                    style={{ "--wf-port-color": PORT_COLORS[port.type] } as React.CSSProperties}
                    title={`输入：${port.label} (${PORT_LABELS[port.type]})`}
                    aria-label={`输入端口 ${port.label}`}
                    onPointerDown={stopProp}
                    onPointerEnter={() => {
                      if (connectingFrom) {
                        onHoverTargetPort({ nodeId: node.id, portId: port.id });
                      }
                    }}
                    onPointerLeave={() => {
                      if (
                        hoveredTargetPort?.nodeId === node.id &&
                        hoveredTargetPort?.portId === port.id
                      ) {
                        onHoverTargetPort(null);
                      }
                    }}
                    onPointerUp={(e) => {
                      if (connectingFrom) {
                        e.stopPropagation();
                        onCompleteConnect(node.id, port.id);
                      }
                    }}
                  >
                    <span className="wf-port-visual block size-3 rounded-full border-2 border-surface bg-[var(--wf-port-color,var(--accent))] transition-[transform,opacity,box-shadow] duration-150 group-hover/port:scale-[1.32] group-data-[hovered=true]/port:scale-[1.32] group-data-[port-state=compatible]/port:shadow-[0_0_0_4px_color-mix(in_oklch,var(--wf-port-color,var(--accent))_30%,transparent)] group-data-[port-state=incompatible]/port:opacity-25 group-data-[port-state=incompatible]/port:grayscale" />
                  </button>
                  <span className="text-caption text-muted truncate" title={`${port.label} (${PORT_LABELS[port.type]})`}>
                    {port.label}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="flex flex-col min-w-0 flex-1" style={{ gap: PORT_ROW_GAP }}>
            {spec.outputs.map((port) => {
              const isActiveSource =
                connectingFrom?.sourceNodeId === node.id && connectingFrom?.sourcePort === port.id;
              return (
                <div
                  key={port.id}
                  className="relative flex items-center pr-3.5 justify-end"
                  style={{ height: PORT_ROW_HEIGHT }}
                >
                  <span className="text-caption text-muted truncate" title={`${port.label} (${PORT_LABELS[port.type]})`}>
                    {port.label}
                  </span>
                  <button
                    type="button"
                    className="wf-port-dot group/port absolute top-1/2 -right-2.5 size-5 [@media(hover:none)]:-right-5 [@media(hover:none)]:size-11 inline-flex items-center justify-center rounded-full border-0 bg-transparent p-0 -translate-y-1/2 cursor-crosshair z-[4]"
                    data-port-dir="out"
                    data-port-id={port.id}
                    data-port-type={port.type}
                    data-port-state={isActiveSource ? "active" : "idle"}
                    style={{ "--wf-port-color": PORT_COLORS[port.type] } as React.CSSProperties}
                    title={`拖拽连线：${port.label} (${PORT_LABELS[port.type]})`}
                    aria-label={`输出端口 ${port.label}`}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      onStartConnect(node.id, port.id, port.type, e);
                    }}
                  >
                    <span className="wf-port-visual block size-3 rounded-full border-2 border-surface bg-[var(--wf-port-color,var(--accent))] transition-[transform,opacity,box-shadow] duration-150 group-hover/port:scale-[1.32]" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Node Body: rich inline preview + direct parameter controls */}
      <div className="px-2.5 py-2 cursor-default select-text" onPointerDown={stopProp}>
        {/* 1. source_prompt */}
        {node.kind === "source_prompt" && (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1">
              {(
                [
                  ["prompt", "画面提示词"],
                  ["line", "口播台词"],
                ] as const
              ).map(([roleVal, roleLabel]) => {
                const active = asString(node.config.role, "prompt") === roleVal;
                return (
                  <button
                    key={roleVal}
                    type="button"
                    onClick={() => patchConfig({ role: roleVal })}
                    className={`rounded-md px-2 py-0.5 text-caption font-medium transition-colors ${
                      active
                        ? "bg-accent-soft text-accent"
                        : "bg-hover text-muted hover:text-fg"
                    }`}
                  >
                    {roleLabel}
                  </button>
                );
              })}
            </div>
            <textarea
              rows={3}
              className={WF_TEXTAREA}
              placeholder="输入画面描述、运镜要求或口播台词…"
              aria-label="提示词内容"
              value={textDraft}
              onChange={(e) => setTextDraft(e.target.value)}
              onBlur={commitText}
            />
          </div>
        )}

        {/* 2. source_asset */}
        {node.kind === "source_asset" && (
          <div className="space-y-1.5">
            {node.config.mediaKind === "audio" ? (
              <InlineAudioStrip
                auth={auth}
                blobSha={asString(node.config.blobSha) || previewTake?.blobSha}
                label={asString(node.config.name, "音频素材")}
              />
            ) : (
              <div className={WF_THUMB_STAGE}>
                {previewTake ? (
                  <NodeThumbnail auth={auth} take={previewTake} label={node.label} onOpen={() => onOpenPreview(node.id, previewTake.id)} />
                ) : (
                  <div className={WF_THUMB_EMPTY}>
                    <ImagePlus size={18} />
                    <span>从左侧资产栏拖入或点击绑定</span>
                  </div>
                )}
              </div>
            )}
            <div className="flex items-center justify-between text-caption text-muted">
              <span className="truncate font-medium text-fg">
                {asString(node.config.name) || "未绑定素材"}
              </span>
              <span className="rounded bg-hover px-1.5 py-0.5 text-micro">
                {developerMode
                  ? asString(node.config.mediaKind, "image")
                  : (MEDIA_KIND_LABELS[asString(node.config.mediaKind, "image")] ?? "素材")}
              </span>
            </div>
          </div>
        )}

        {/* 3. source_music */}
        {node.kind === "source_music" && (
          <div className="space-y-1">
            {(!node.stale || asString(node.config.blobSha)) && (
              <InlineAudioStrip auth={auth}
                blobSha={asString(node.config.blobSha) || asString(node.outputData?.blobSha) || previewTake?.blobSha}
                label={asString(node.config.title) || "尚未选曲"} />
            )}
            <div className="flex items-center justify-between gap-1 text-caption">
              <span className="truncate text-muted">
                {asString(node.config.title) || (node.config.optional ? "当前无配乐" : "未选择音乐")}
              </span>
              {providers && (
                <button type="button" className="min-h-11 shrink-0 rounded-lg px-2 font-medium text-accent hover:bg-accent-soft"
                  disabled={isBusy} onClick={() => setMusicPickerOpen(true)}>选择音乐</button>
              )}
            </div>
            {asString(node.config.attribution) && (
              <p className="break-words text-caption text-muted">发布时需署名：{asString(node.config.attribution)}</p>
            )}
            {providers && musicPickerOpen && (
              <WorkflowMusicChoice key={auth.snapshot().epoch} auth={auth} providers={providers}
                current={asString(node.config.trackId)} onClose={() => setMusicPickerOpen(false)}
                onPick={(track, providerId) => {
                  setMusicPickerOpen(false);
                  void patchConfig({
                    providerId, optional: true, trackId: track?.id ?? "", title: track?.title ?? "", blobSha: "",
                    attribution: track?.attributionRequired ? track.attributionText : "",
                  });
                }}
              />
            )}
          </div>
        )}

        {/* 4. gen_image / gen_video */}
        {(node.kind === "gen_image" || node.kind === "gen_video") && (
          <div className="space-y-2">
            <div className={WF_THUMB_STAGE}>
              {previewTake ? (
                <NodeThumbnail auth={auth} take={previewTake} label={node.label} onOpen={() => onOpenPreview(node.id, previewTake.id)} />
              ) : (
                <div className={WF_THUMB_EMPTY}>
                  <Icon size={18} />
                  <span>{node.kind === "gen_image" ? "等待生成画面" : "等待生成视频"}</span>
                </div>
              )}
              {isBusy && (
                <>
                  <div className="absolute left-1.5 right-1.5 bottom-2 px-1.5 py-1 rounded bg-surface/92 border border-border text-micro text-fg backdrop-blur-sm space-y-0.5">
                    <div className="font-mono">
                      {progressLabel || (node.status === "queued" ? "排队中" : "生成中")}
                      {elapsedSec > 0 ? ` · 已等待 ${elapsedSec}s` : ""}
                    </div>
                    <div className="text-faint leading-tight">
                      {node.kind === "gen_video"
                        ? "通常需 1–3 分钟，离开页面任务仍会在后台继续"
                        : "通常需 10–30 秒，离开页面任务仍会在后台继续"}
                    </div>
                  </div>
                  {node.status === "running" && (
                    <div className="absolute left-0 right-0 bottom-0 h-1 bg-bg/70">
                      <div
                        className="h-full bg-accent transition-[width] duration-250 ease-out"
                        style={{ width: `${Math.max(8, Math.min(100, node.progress))}%` }}
                      />
                    </div>
                  )}
                </>
              )}
            </div>

            {asString(node.config.castSummary) && (
              <div className="text-meta text-muted truncate" title={asString(node.config.castSummary)}>
                本镜角色 · {asString(node.config.castSummary)}
              </div>
            )}
            {/* Compact Model Picker with Provider Online/Offline Dot */}
            <div className="flex items-center gap-1.5">
              <span
                className={`size-2 rounded-full flex-none ${WF_PROVIDER_DOT[selectedModelState] ?? "bg-faint"}`}
                data-state={selectedModelState}
                title={`通道状态：${STATE_LABEL[selectedModelState]}`}
                aria-label={`模型通道${STATE_LABEL[selectedModelState]}`}
              />
              <select
                aria-label={node.kind === "gen_image" ? "生图模型" : "生视频模型"}
                className={`${WF_SELECT} flex-1 min-w-0`}
                value={selectedModelVal}
                onChange={e => chooseModel(e.target.value)}
              >
                <option value="auto">
                  自动选择推荐模型 ({STATE_LABEL[modelCatalog?.defaultState ?? "unconfigured"]})
                </option>
                {!selectedModelInCatalog && (
                  <option value={selectedModelVal} disabled>
                    ○ {[asString(node.config.provider), asString(node.config.model)].filter(Boolean).join(" · ")} (已离线/不可用)
                  </option>
                )}
                {modelCatalog?.options.map((opt) => (
                  <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Aspect & Duration chips */}
            <div className="flex flex-wrap items-center gap-1">
              {ASPECT_OPTIONS.filter(ar => !video || ar !== "1:1" ||
                !isFlowVideo(videoModel, provider)).map((ar) => {
                const active = asString(node.config.aspect, "16:9") === ar;
                return (
                  <button
                    key={ar}
                    type="button"
                    aria-pressed={active}
                    onClick={() => patchConfig({ aspect: ar })}
                    className={wfChipClass(active)}
                  >
                    {ar}
                  </button>
                );
              })}
              {node.kind === "gen_video" && (
                <>
                  <select
                    aria-label="视频时长"
                    className={`${WF_SELECT} ml-auto max-w-24`}
                    value={duration}
                    onChange={e => patchConfig({ durationSec: Number(e.target.value) })}
                  >
                    {!range.seconds.includes(duration) && <option value={duration} disabled>{duration}s · 请调整</option>}
                    {range.seconds.map(sec => <option key={sec} value={sec}>{sec} 秒</option>)}
                  </select>
                  <div className="flex w-full items-center gap-1">
                  {durationOptions.map((sec) => {
                    const active = duration === sec;
                    return (
                      <button
                        key={sec}
                        type="button"
                        aria-pressed={active}
                        onClick={() => patchConfig({ durationSec: sec })}
                        className={wfChipClass(active)}
                      >
                        {sec}s
                      </button>
                    );
                  })}
                  <span className="ml-auto truncate text-caption text-muted">
                    {needsOriginal ? "缺少输入" : node.config.mode === "extend" ? "延长视频" : endFrame ? "首尾帧" :
                      ports.includes("image_ref") ? "参考图生视频" : ports.includes("image") ? "图生视频" : "文生视频"}
                  </span>
                  </div>
                </>
              )}
              {node.kind === "gen_image" && (ports.includes("image") ? (
                <select aria-label="参考图用法" className={`${WF_SELECT} ml-auto`}
                  value={node.config.mode === "edit" ? "edit" : "i2i"}
                  onChange={e => patchConfig({ mode: e.target.value })}>
                  <option value="i2i">图生图</option>
                  <option value="edit">编辑原图</option>
                </select>
              ) : <span className="ml-auto text-caption text-muted">{needsOriginal ? "缺少原图" : "文生图"}</span>)}
            </div>

            {mixedFrames && (
              <div role="alert" className="text-caption text-warning">
                Flow 不能同时使用首尾帧和参考图。续拍请保留首帧，将角色图用于定妆或质检。
              </div>
            )}
            {needsOriginal && (
              <div className="flex flex-wrap items-center justify-between gap-1 text-caption">
                <span className="text-muted">{node.config.mode === "extend" ? "请连接源视频" :
                  node.config.mode === "r2v" ? "请连接参考图" : video ? "请连接首帧" : "请连接原图"}</span>
                <button type="button" className="rounded px-1.5 py-1 text-accent hover:bg-accent-soft"
                  onClick={() => patchConfig({ mode: "auto" })}>
                  {video ? (ports.includes("image") ? "改用首帧" : "改为文生视频") : "改为文生图"}
                </button>
              </div>
            )}
            {video && endFrame && (
              <p className="text-caption text-muted">{ports.includes("image")
                ? `首尾帧插值最长 ${range.max} 秒` : "使用尾帧还需要连接首帧"}</p>
            )}

            {/* Compact prompt box */}
            <textarea
              ref={promptInputRef}
              rows={2}
              className={`${WF_TEXTAREA} ${validationError ? "ring-1 ring-danger border-[var(--danger)]" : ""}`}
              placeholder={
                node.kind === "gen_image"
                  ? "画面提示词（也可由上游文本节点输入）"
                  : "运镜 / 动作提示词（可配合首尾帧连线）"
              }
              aria-label="节点提示词"
              aria-invalid={Boolean(validationError)}
              value={textDraft}
              onChange={(e) => setTextDraft(e.target.value)}
              onBlur={commitText}
            />
            {validationError && (
              <p role="alert" className="text-micro text-danger leading-snug">
                {validationError}
              </p>
            )}

            {/* Version takes switcher + Compare button */}
            {(nodeTakes.length > 0 || node.activeTakeId || archived) && (
              <div className="flex items-center justify-between gap-1 pt-0.5">
                <div className="flex flex-wrap items-center gap-1">
                  {(archived || nodeTakes.length > 4 || (!previewTake && node.activeTakeId)) && (
                    <button type="button" className="rounded px-1 py-0.5 text-caption text-accent hover:bg-accent-soft"
                      onClick={() => onOpenPreview(node.id, previewTake?.id ?? node.activeTakeId ?? undefined)}>
                      全部版本
                    </button>
                  )}
                  {nodeTakes.slice(nodeTakes.length > 4 ? -3 : -4).map((t) => {
                    const isCurrent = t.id === (node.activeTakeId ?? previewTake?.id);
                    const selectable = t.status === "succeeded" && !!t.blobSha;
                    const waiting = t.status === "queued" || node.status === "queued";
                    const titleText = selectable
                      ? `预览版本 v${t.version}，不会自动采纳`
                      : t.status === "queued" || t.status === "running"
                        ? `v${t.version} ${waiting ? "排队中" : "正在生成中"}，完成后可预览`
                        : `v${t.version} 没有可预览的资源`;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        disabled={!selectable}
                        title={titleText}
                        onClick={() => {
                          if (selectable) onOpenPreview(node.id, t.id);
                        }}
                        className={`rounded px-1.5 py-0.5 text-caption font-mono font-medium transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                          isCurrent
                            ? "bg-accent text-accent-fg"
                            : "bg-hover text-muted hover:enabled:text-fg"
                        }`}
                        aria-pressed={isCurrent}
                      >
                        v{t.version}
                        {t.status === "running" || t.status === "queued" ? "…" : t.status === "failed" ? "!" : ""}
                      </button>
                    );
                  })}
                </div>
                {succeededTakesCount > 1 && onOpenCompare && (
                  <button
                    type="button"
                    onClick={() => onOpenCompare(node.id)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-caption font-medium text-accent hover:bg-accent-soft"
                  >
                    <Columns2 size={11} />
                    对比
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* 5. gen_tts / gen_music / gen_sfx */}
        {(node.kind === "gen_tts" || node.kind === "gen_music" || node.kind === "gen_sfx") && (
          <div className="space-y-2">
            <InlineAudioStrip
              auth={auth}
              blobSha={previewTake?.blobSha}
              label={
                node.kind === "gen_tts"
                  ? "配音试听"
                  : node.kind === "gen_music"
                    ? "原创配乐试听"
                    : "音效试听"
              }
            />

            {node.kind === "gen_tts" && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`size-2 rounded-full flex-none ${WF_PROVIDER_DOT[ttsChannelState] ?? "bg-faint"}`}
                    data-state={ttsChannelState}
                    title={`通道状态：${STATE_LABEL[ttsChannelState]}`}
                  />
                  <select
                    aria-label="配音通道"
                    className={`${WF_SELECT} min-w-[120px] flex-1`}
                    value={ttsChannel}
                    onChange={(e) => {
                      const channel = e.target.value;
                      if (channel === "sound") {
                        setVoiceDraft("");
                        void patchConfig({ channel, voice: "", voiceId: "", speed: 1 });
                        return;
                      }
                      const nextChan = normalizeVoiceChannel(channel);
                      if (voiceDraft.trim() && !isVoiceCompatibleWithChannel(voiceDraft, nextChan)) {
                        setVoiceDraft("");
                        void patchConfig({ channel, voice: "", voiceId: "" });
                      } else {
                        void patchConfig({ channel });
                      }
                    }}
                  >
                    {soundSelected && !soundReady && <option disabled value="sound">OpenAI Sound（不可用）</option>}
                    {(ttsCatalog?.options ?? []).map((opt) => (
                      <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <StudioCastVoice
                    cast={props.projectSettings?.cast}
                    config={node.config}
                    channels={ttsCatalog?.stateByValue}
                    disabled={isBusy}
                    className={`${WF_SELECT} flex-1 min-w-0`}
                    onApply={settings => { void patchConfig(settings); }}
                  />
                </div>
                {soundSelected ? (
                  <select
                    aria-label="Sound 合成音色"
                    className={`${WF_SELECT} w-full`}
                    value={asString(node.config.soundVoice, "auto")}
                    onChange={(e) => patchConfig({ soundVoice: e.target.value })}
                  >
                    <option value="auto">自动匹配</option>
                    <option value="female">女声</option>
                    <option value="male">男声</option>
                  </select>
                ) : (
                  <>
                    <div className="flex items-center gap-1.5">
                      <VoicePicker
                        auth={auth}
                        channel={normalizedTtsChannel}
                        value={voiceDraft}
                        voices={channelVoiceCatalog.voices}
                        selectedItem={selectedVoiceItem}
                        isInvalid={isCurrentVoiceInvalid}
                        open={voicePickerOpen}
                        onOpenChange={setVoicePickerOpen}
                        onSelect={(nextVoice) => {
                          setVoiceDraft(nextVoice);
                          void patchConfig({ voiceId: nextVoice, voice: nextVoice });
                        }}
                        triggerClassName={`inline-flex items-center justify-between gap-1 rounded-sm border h-7 px-[7px] w-[136px] shrink-0 text-meta outline-none transition-colors duration-150 cursor-pointer ${
                          isCurrentVoiceInvalid
                            ? "border-accent/50 bg-accent-soft/40 text-accent"
                            : "border-border-strong bg-bg text-fg hover:bg-hover focus:border-accent"
                        }`}
                      />
                      <input
                        type="text"
                        aria-label="音色"
                        className={`${WF_INPUT} min-w-0 flex-1`}
                        placeholder="自定义音色 ID"
                        value={voiceDraft}
                        onChange={(e) => setVoiceDraft(e.target.value)}
                        onBlur={commitVoice}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.currentTarget.blur();
                          }
                        }}
                      />
                    </div>
                    {isCurrentVoiceInvalid && (
                      <div
                        role="status"
                        className="flex items-center justify-between gap-1.5 rounded-sm border border-border-strong bg-hover/70 px-2 py-1 text-micro text-muted"
                      >
                        <span
                          className="truncate"
                          title={`当前音色「${voiceDraft.trim()}」已失效或不在可用列表`}
                        >
                          音色「{voiceDraft.trim()}」已失效或不可用
                        </span>
                        <button
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={() => setVoicePickerOpen(true)}
                          className="shrink-0 font-medium text-accent hover:underline cursor-pointer"
                        >
                          一键重选
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {node.kind === "gen_music" && (
              <div className="flex items-center gap-1.5">
                <span
                  className={`size-2 rounded-full flex-none ${WF_PROVIDER_DOT[musicChannelState] ?? "bg-faint"}`}
                  data-state={musicChannelState}
                  title={`通道状态：${STATE_LABEL[musicChannelState]}`}
                />
                <select
                  aria-label="音乐通道"
                  className={`${WF_SELECT} min-w-[116px] flex-1`}
                  value={musicChannel}
                  onChange={(e) => patchConfig(e.target.value === "sound"
                    ? { channel: "sound", instrumental: true, trackId: "", lyrics: "", vocal: false, vocals: false }
                    : { channel: e.target.value })}
                >
                  {soundSelected && !soundReady && <option disabled value="sound">OpenAI Sound（不可用）</option>}
                  {(musicCatalog?.options ?? []).map((opt) => (
                    <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <label className="flex shrink-0 items-center gap-1 text-caption text-muted">
                  <span>BPM</span>
                  <input
                    type="number"
                    aria-label="BPM"
                    min={40}
                    max={220}
                    className={`${WF_INPUT} w-[54px] text-center font-mono`}
                    value={bpmDraft}
                    onChange={(e) => setBpmDraft(e.target.value)}
                    onBlur={commitBpm}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.currentTarget.blur();
                      }
                    }}
                  />
                </label>
              </div>
            )}

            {node.kind === "gen_sfx" && (
              <div className="space-y-1.5">
                <select
                  aria-label="音效模式"
                  className={`${WF_SELECT} w-full`}
                  value={soundSelected ? "sound-" + sfxMode : sfxMode}
                  onChange={(e) => {
                    const nextMode = e.target.value;
                    const route = nextMode.startsWith("sound-") ? { channel: "sound" } : soundSelected ? { channel: "" } : {};
                    if (nextMode.endsWith("ambient")) {
                      setValidationError(null);
                      void patchConfig({
                        ...route,
                        mode: "ambient",
                        sound: asString(node.config.sound, "rain"),
                        seconds: asNumber(node.config.seconds, 5),
                      });
                    } else {
                      void patchConfig({ ...route, mode: "sfx" });
                    }
                  }}
                >
                  {(soundReady || soundSelected) && (
                    <>
                      <option value="sound-sfx" disabled={!soundReady}>OpenAI Sound · 拟声音效</option>
                      <option value="sound-ambient" disabled={!soundReady}>OpenAI Sound · 环境音</option>
                    </>
                  )}
                  <option value="ambient" disabled={!sfxAmbientReady}>
                    {sfxAmbientReady ? "● 内置环境音（免费）" : "○ 内置环境音 (未开通)"}
                  </option>
                  <option value="sfx" disabled={!sfxAiReady}>
                    {sfxAiReady
                      ? "● AI 拟声音效"
                      : developerMode
                        ? "○ AI 拟声音效 (需配 ElevenLabs Key)"
                        : "○ AI 拟声音效 (暂未开通)"}
                  </option>
                </select>
                {sfxMode === "ambient" && (
                  <select
                    aria-label="环境音预设"
                    className={`${WF_SELECT} w-full`}
                    value={asString(node.config.sound, "rain")}
                    onChange={(e) => patchConfig({ mode: "ambient", sound: e.target.value })}
                  >
                    {AMBIENT_PRESETS.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.label}
                      </option>
                    ))}
                  </select>
                )}
                {!soundSelected && <div className="flex items-center gap-1">
                  <span className="text-caption text-faint mr-1">时长</span>
                  {SFX_DURATION_OPTIONS.map((sec) => {
                    const active = asNumber(node.config.seconds, 5) === sec;
                    return (
                      <button
                        key={sec}
                        type="button"
                        aria-pressed={active}
                        onClick={() => patchConfig({ seconds: sec })}
                        className={wfChipClass(active)}
                      >
                        {sec}s
                      </button>
                    );
                  })}
                </div>}
              </div>
            )}

            {soundSelected && (
              <label className="flex flex-wrap items-center gap-1.5 text-caption text-muted">
                时长
                <select
                  aria-label="Sound 时长（秒）"
                  className={WF_SELECT}
                  value={asNumber(node.config.seconds, node.kind === "gen_sfx" ? 5 : 0)}
                  onChange={(e) => patchConfig({ seconds: Number(e.target.value) || null })}
                >
                  {node.kind !== "gen_sfx" && (
                    <option value={0}>{node.kind === "gen_tts" ? "按文本估算" : "默认 20 秒"}</option>
                  )}
                  {Array.from({ length: node.kind === "gen_sfx" ? 15 : 60 }, (_, i) => (
                    <option value={i + 1} key={i}>{i + 1} 秒</option>
                  ))}
                </select>
                <span>{soundReady ? "使用本人 OpenAI 订阅" : "服务不可用，不自动切换"}</span>
              </label>
            )}

            {(node.kind !== "gen_sfx" || sfxMode === "sfx") && (
              <>
                <textarea
                  ref={promptInputRef}
                  rows={2}
                  className={`${WF_TEXTAREA} ${validationError ? "ring-1 ring-danger border-[var(--danger)]" : ""}`}
                  placeholder={
                    node.kind === "gen_tts"
                      ? "口播台词（也可连入上游文本节点）"
                      : node.kind === "gen_music"
                        ? "配乐情绪与乐器风格描述…"
                        : "环境音 / 转场音效描述…"
                  }
                  aria-label="音频文案"
                  aria-invalid={Boolean(validationError)}
                  value={textDraft}
                  onChange={(e) => setTextDraft(e.target.value)}
                  onBlur={commitText}
                />
                {validationError && (
                  <p role="alert" className="text-micro text-danger leading-snug">
                    {validationError}
                  </p>
                )}
              </>
            )}
          </div>
        )}

        {/* 5b. proc_extract_frame */}
        {node.kind === "proc_extract_frame" && (
          <div className="space-y-2">
            <div className={WF_THUMB_STAGE}>
              {previewTake ? (
                <NodeThumbnail auth={auth} take={previewTake} label={node.label} onOpen={() => onOpenPreview(node.id, previewTake.id)} />
              ) : (
                <div className={WF_THUMB_EMPTY}>
                  <Scissors size={18} />
                  <span>接入视频后提取关键帧（0 积分）</span>
                </div>
              )}
              {typeof node.outputData?.timeSec === "number" && (
                <span className="absolute right-1.5 bottom-1.5 rounded border border-border bg-surface/90 px-1.5 py-0.5 text-micro font-mono text-fg">
                  {node.outputData.timeSec.toFixed(2)}s
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {EXTRACT_POSITIONS.map((pos) => {
                const active = asString(node.config.position, "last") === pos.id;
                return (
                  <button
                    key={pos.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => patchConfig({ position: pos.id })}
                    className={wfChipClass(active)}
                  >
                    {pos.label}
                  </button>
                );
              })}
            </div>
            {asString(node.config.position, "last") === "last" && (
              <div className="flex items-center gap-1">
                {(
                  [
                    [0.08, "避黑尾 -0.08s"],
                    [0, "精确末帧 0s"],
                  ] as const
                ).map(([offsetVal, label]) => {
                  const curOffset = asNumber(node.config.offsetSec, 0.08);
                  const active = offsetVal === 0 ? curOffset === 0 : curOffset > 0;
                  return (
                    <button
                      key={offsetVal}
                      type="button"
                      aria-pressed={active}
                      onClick={() => patchConfig({ offsetSec: offsetVal })}
                      className={wfChipClass(active)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            )}
            {asString(node.config.position, "last") === "timestamp" && (
              <label className="flex items-center justify-between gap-2 text-caption text-muted">
                <span>抽帧时间点</span>
                <span className="inline-flex items-center gap-1">
                  <input
                    type="number"
                    aria-label="抽帧时间点"
                    min={0}
                    step={0.1}
                    className={`${WF_INPUT} w-[76px] text-center font-mono`}
                    value={extractTimeDraft}
                    onChange={(e) => setExtractTimeDraft(e.target.value)}
                    onBlur={commitExtractTime}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.currentTarget.blur();
                      }
                    }}
                  />
                  <span className="text-micro text-faint">s</span>
                </span>
              </label>
            )}
          </div>
        )}

        {/* 6. proc_upscale */}
        {node.kind === "proc_upscale" && (() => {
          const outputEngine = asString(node.outputData?.engine);
          const fallbackReason = asString(node.outputData?.fallbackReason);
          const isFlowDone = outputEngine === "flow";
          const isFfmpegDone = outputEngine === "ffmpeg";
          const isLocalMode =
            !isFlowDone && (isFfmpegDone || providers?.creative?.upscaleMode === "local");
          const isDisabled =
            !isFlowDone &&
            !isFfmpegDone &&
            Boolean(providers?.creative && !providers.creative.upscale);
          const showFallbackHint =
            !isFlowDone &&
            !isFfmpegDone &&
            providers?.creative?.upscaleMode === "flow" &&
            Boolean(providers.creative.localUpscaleFallback);

          return (
            <div className="space-y-2">
              {previewTake && (
                <div className={`${WF_THUMB_STAGE} h-[96px]`}>
                  <NodeThumbnail auth={auth} take={previewTake} label={node.label} onOpen={() => onOpenPreview(node.id, previewTake.id)} />
                </div>
              )}
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-caption text-muted">超分引擎</span>
                  {isFlowDone ? (
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                      Google Flow AI 超分
                    </span>
                  ) : isLocalMode ? (
                    <span className="rounded bg-success-soft px-1.5 py-0.5 text-micro font-medium text-success">
                      {developerMode ? "本地 FFmpeg 增强 · 0 积分" : "本地高清增强 · 0 积分"}
                    </span>
                  ) : isDisabled ? (
                    <span className="rounded bg-warning-soft px-1.5 py-0.5 text-micro font-medium text-warning">
                      未开通
                    </span>
                  ) : (
                    <span className="rounded bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                      Google Flow AI 超分
                    </span>
                  )}
                </div>
                {isFfmpegDone && fallbackReason && (
                  <p className="text-micro text-muted leading-snug">
                    {fallbackReason === "FLOW_UPSCALE_EXPIRED" ? "Flow 素材已过期" : "本次未使用 Flow"}，已改用本地增强。
                  </p>
                )}
                {showFallbackHint && (
                  <p className="text-micro text-faint leading-snug">
                    {developerMode ? "非 Flow 素材自动兜底本地 FFmpeg" : "非 Flow 素材自动使用本地高清增强"}
                  </p>
                )}
              </div>
              <div className="flex items-center justify-between">
                <span className="text-caption text-muted">目标分辨率</span>
                <div className="flex items-center gap-1">
                  {(
                    [
                      ["1080p", "1080p"],
                      ["4k", "4K"],
                    ] as const
                  ).map(([val, label]) => {
                    const active = asString(node.config.scale, "1080p").toLowerCase() === val;
                    return (
                      <button
                        key={val}
                        type="button"
                        aria-pressed={active}
                        onClick={() => patchConfig({ scale: val })}
                        className={wfChipClass(active)}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          );
        })()}

        {/* 7. proc_stt */}
        {node.kind === "proc_stt" && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-caption text-muted">识别语言</span>
              <div className="flex items-center gap-1">
                {(
                  [
                    ["zh", "中文"],
                    ["en", "英文"],
                  ] as const
                ).map(([lang, label]) => {
                  const active = asString(node.config.language, "zh") === lang;
                  return (
                    <button
                      key={lang}
                      type="button"
                      onClick={() => patchConfig({ language: lang })}
                      className={wfChipClass(active)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="rounded-lg border border-border bg-bg/70 px-2.5 py-2 text-caption text-muted">
              {Array.isArray(node.outputData?.cues) ? (
                <span>已提取 {node.outputData.cues.length} 条字幕时间轴</span>
              ) : typeof node.outputData?.cueCount === "number" ? (
                <span>已提取 {node.outputData.cueCount} 条字幕时间轴</span>
              ) : (
                <span className="text-faint">接入配音或视频后运行自动提取字幕</span>
              )}
            </div>
          </div>
        )}

        {/* 8. qa_inspect */}
        {node.kind === "qa_inspect" && (
          <div className="space-y-1.5">
            <textarea
              rows={2}
              className={WF_TEXTAREA}
              readOnly={paused}
              placeholder="视觉质检标准…"
              aria-label="质检标准"
              value={textDraft}
              onChange={(e) => setTextDraft(e.target.value)}
              onBlur={commitText}
            />
            {node.outputData ? (
              <div className="rounded-lg border border-border bg-bg/70 px-2.5 py-1.5 text-caption">
                <div className="flex items-center justify-between">
                  <span
                    className={
                      node.outputData.passed === false
                        ? "font-semibold text-danger"
                        : "font-semibold text-success"
                    }
                  >
                    {node.outputData.passed === false ? "待修正" : "质检通过"}
                  </span>
                  {typeof node.outputData.score === "number" && (
                    <span className="font-mono font-semibold text-fg">
                      {node.outputData.score} 分
                    </span>
                  )}
                </div>
                {typeof node.outputData.summary === "string" && (
                  <p className="mt-0.5 line-clamp-2 text-muted">{node.outputData.summary}</p>
                )}
              </div>
            ) : (
              <div className="text-caption text-faint">运行后输出评分、问题项并透传画面</div>
            )}
          </div>
        )}

        {/* 9. compare_select */}
        {node.kind === "compare_select" && (
          <div className="space-y-1.5">
            {awaitingChoice && !paused && (
              <p role="status" className="text-caption text-muted">先看候选，采纳一版后再运行下游。</p>
            )}
            <div className="grid grid-cols-2 gap-1.5">
              {compareSlots.map((slot) => {
                const isSelected = !!slot.upstream && selectedCompareSlot === slot.slotId;
                return (
                  <button
                    key={slot.slotId}
                    type="button"
                    disabled={paused || isBusy || !slot.upstream || slot.upstream.stale || (!slot.take &&
                      !slot.upstream.outputData && !slot.upstream.config.text)}
                    aria-pressed={isSelected}
                    aria-label={`采纳方案 ${slot.short}${slot.upstream ? ` ${slot.upstream.label}` : ""}`}
                    onClick={() => patchConfig({ selectedSlot: slot.slotId })}
                    className={`group relative overflow-hidden rounded-lg border text-left transition-all ${
                      isSelected
                        ? "border-accent ring-1 ring-accent bg-accent-soft/40"
                        : "border-border bg-bg/60 hover:border-border-strong"
                    }`}
                  >
                    <div className="relative h-[68px] w-full overflow-hidden bg-sidebar">
                      {slot.take ? (
                        <MediaThumb auth={auth} take={slot.take} className="h-full w-full" />
                      ) : (
                        <div className="flex h-full items-center justify-center text-micro text-faint">
                          {slot.upstream ? "暂无输出" : `连入方案 ${slot.short}`}
                        </div>
                      )}
                      <span
                        className={`absolute top-1 left-1 rounded px-1 py-0.5 text-micro font-bold ${
                          isSelected
                            ? "bg-accent text-accent-fg"
                            : "bg-surface/85 text-fg"
                        }`}
                      >
                        {slot.short}
                      </span>
                      {isSelected && (
                        <span className="absolute top-1 right-1 inline-flex h-4 w-4 items-center justify-center rounded-full bg-accent text-accent-fg">
                          <Check size={10} />
                        </span>
                      )}
                    </div>
                    <div className="truncate px-1.5 py-1 text-micro text-muted">
                      {slot.upstream?.label ?? `方案 ${slot.short}`}
                      {slot.take?.model ? ` · ${slot.take.model}` : ""}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 10. compose_cut */}
        {node.kind === "compose_cut" && (
          <div className="space-y-2">
            <div className={WF_THUMB_STAGE}>
              {previewTake ? (
                <NodeThumbnail auth={auth} take={previewTake} label={node.label} onOpen={() => onOpenPreview(node.id, previewTake.id)} />
              ) : (
                <div className={WF_THUMB_EMPTY}>
                  <Clapperboard size={18} />
                  <span>接入视频与音轨后合成成片</span>
                </div>
              )}
            </div>
            <div className="flex items-center justify-between gap-1">
              <div className="flex items-center gap-1">
                {(["1080p", "720p", "vertical"] as const).map((res) => {
                  const active = asString(node.config.resolution, "1080p") === res;
                  return (
                    <button
                      key={res}
                      type="button"
                      onClick={() => patchConfig({ resolution: res })}
                      className={wfChipClass(active)}
                    >
                      {res === "vertical" ? "9:16" : res}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() =>
                  patchConfig({
                    subtitles: asString(node.config.subtitles, "burn") === "none" ? "burn" : "none",
                  })
                }
                className={wfChipClass(asString(node.config.subtitles, "burn") !== "none")}
              >
                字幕:{asString(node.config.subtitles, "burn") === "none" ? "关" : "开"}
              </button>
            </div>
            <div className="flex items-center justify-between gap-1.5">
              <select
                aria-label="影调统一"
                className={`${WF_SELECT} flex-1 min-w-0`}
                value={asString(node.config.grade, "none")}
                onChange={(e) => patchConfig({ grade: e.target.value })}
              >
                {COMPOSE_GRADES.map((g) => (
                  <option key={g.id} value={g.id}>
                    影调: {g.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-pressed={asNumber(node.config.seamTrimSec, 0) > 0}
                title="自动轻裁接力镜头的 0.08s 重复首帧防卡顿"
                onClick={() =>
                  patchConfig({
                    seamTrimSec: asNumber(node.config.seamTrimSec, 0) > 0 ? 0 : 0.08,
                  })
                }
                className={wfChipClass(asNumber(node.config.seamTrimSec, 0) > 0)}
              >
                接力微裁:{asNumber(node.config.seamTrimSec, 0) > 0 ? "开" : "关"}
              </button>
            </div>
            {onOpenTimeline && (
              <button
                type="button"
                onClick={() => onOpenTimeline(node.id)}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent-soft px-2.5 py-1.5 text-meta font-semibold text-accent transition-colors hover:bg-accent hover:text-accent-fg"
              >
                <Scissors size={13} />
                打开精剪时间轴
              </button>
            )}
          </div>
        )}
      </div>

      {paused && (
        <p className="px-2 py-1 text-caption text-muted">
          {node.kind === "compare_select" ? "候选选择已暂停，已采纳的结果仍可用于下游。" :
            node.kind === "qa_inspect" ? "新审片已暂停，已有报告仍可查看。" :
            node.kind === "compose_cut" ? "自动精剪或审片已暂停，已生成的成片仍可下载。" : "新增候选生成已暂停。"}
        </p>
      )}
      <WorkflowNodeFooter
        node={node}
        paused={paused}
        canDuplicate={!filmNodePaused(node.kind, providers?.filmFeatures)}
        upstreamCanceled={upstreamCanceled}
        hasVideoOutput={Boolean(previewTake?.blobSha || asString(node.outputData?.blobSha))}
        isBusy={paused || isBusy || mixedFrames || awaitingChoice}
        onRunAction={handleRunAction}
        onContinueFromLastFrame={onContinueFromLastFrame}
        onAskDirector={onAskDirector}
        onDuplicateNode={onDuplicateNode}
        onDeleteNode={onDeleteNode}
      />
    </div>
  );
});

function stopWorkflowNodeProp(e: ReactPointerEvent) {
  e.stopPropagation();
}

function WorkflowNodeStatusBanners({
  node,
  upstreamCanceled,
  hasVideoOutput,
  onRunSingle,
  onContinueFromLastFrame,
}: {
  node: WorkflowNodeModel;
  upstreamCanceled?: boolean;
  hasVideoOutput: boolean;
  onRunSingle?: () => void;
  onContinueFromLastFrame?: (nodeId: string) => void;
}) {
  return (
    <>
      {upstreamCanceled && (
        <p className="px-2.5 py-[7px] border-t text-caption text-muted">{workflowFailureText(node.lastError)}</p>
      )}
      {node.status === "failed" && (
        <div
          className="flex items-start gap-1.5 px-2.5 py-[7px] border-t oc-callout-danger"
          role="alert"
          onPointerDown={stopWorkflowNodeProp}
        >
          <AlertCircle size={13} className="flex-none text-danger mt-0.5" />
          <span className="min-w-0 flex-1 break-words text-caption leading-snug text-danger">
            {workflowFailureText(node.lastError)}
          </span>
          <button
            type="button"
            disabled={!onRunSingle}
            onClick={onRunSingle}
            className="inline-flex flex-none items-center gap-1 rounded-md bg-danger px-2 py-1 text-caption font-semibold text-danger-fg hover:opacity-90"
          >
            <RotateCcw size={11} />
            重试
          </button>
        </div>
      )}
      {node.kind === "gen_video" &&
        node.status === "succeeded" &&
        hasVideoOutput &&
        onContinueFromLastFrame && (
          <div className="px-2 py-1.5 border-t border-border bg-bg/55" onPointerDown={stopWorkflowNodeProp}>
            <button
              type="button"
              onClick={() => onContinueFromLastFrame(node.id)}
              title="自动提取当前视频尾帧并创建下一段续拍镜头（同步继承角色/场景锚点）"
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-accent-soft px-2 py-1 text-caption font-semibold text-accent transition-colors hover:bg-accent hover:text-accent-fg"
            >
              <Scissors size={12} />
              <span>尾帧续拍</span>
            </button>
          </div>
        )}
    </>
  );
}

function WorkflowNodeFooter({
  node,
  paused,
  canDuplicate,
  upstreamCanceled,
  hasVideoOutput,
  isBusy,
  onRunAction,
  onContinueFromLastFrame,
  onAskDirector,
  onDuplicateNode,
  onDeleteNode,
}: {
  node: WorkflowNodeModel;
  upstreamCanceled?: boolean;
  hasVideoOutput: boolean;
  paused: boolean;
  canDuplicate: boolean;
  isBusy: boolean;
  onRunAction: (mode: "single" | "downstream") => void;
  onContinueFromLastFrame?: (nodeId: string) => void;
  onAskDirector?: (node: WorkflowNodeModel) => void;
  onDuplicateNode: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
}) {
  return (
    <>
      <WorkflowNodeStatusBanners
        node={node}
        upstreamCanceled={upstreamCanceled}
        hasVideoOutput={hasVideoOutput}
        onRunSingle={paused ? undefined : () => onRunAction("single")}
        onContinueFromLastFrame={onContinueFromLastFrame}
      />
      <div
        className="flex items-center gap-1 px-2 py-[5px] border-t border-border bg-bg/45 rounded-b-lg"
        onPointerDown={stopWorkflowNodeProp}
      >
        <button
          type="button"
          disabled={isBusy}
          onClick={() => onRunAction("single")}
          title="仅运行此节点"
          className={`${WF_ACT_BTN} bg-accent-soft text-accent hover:enabled:bg-accent hover:enabled:text-accent-fg`}
        >
          <Play size={11} />
          <span>运行</span>
        </button>
        <button
          type="button"
          disabled={isBusy}
          onClick={() => onRunAction("downstream")}
          title="运行此节点及其全部下游"
          className={WF_ACT_BTN}
        >
          <FastForward size={11} />
          <span>下游</span>
        </button>
        {onAskDirector && (
          <button
            type="button"
            onClick={() => onAskDirector(node)}
            title="引用此节点并交给导演调整"
            className={`${WF_ACT_BTN} text-accent`}
          >
            <Sparkles size={11} />
            <span>导演</span>
          </button>
        )}
        <div className="flex-1" />
        <button
          type="button"
          disabled={!canDuplicate}
          onClick={() => onDuplicateNode(node.id)}
          title="复制节点"
          aria-label={`复制 ${node.label}`}
          className={WF_ACT_ICON}
        >
          <Copy size={12} />
        </button>
        <button
          type="button"
          onClick={() => onDeleteNode(node.id)}
          title="删除节点"
          aria-label={`删除 ${node.label}`}
          className={`${WF_ACT_ICON} ml-2 hover:bg-hover hover:text-danger`}
        >
          <Trash2 size={12} />
        </button>
      </div>
    </>
  );
}
