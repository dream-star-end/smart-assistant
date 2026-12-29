// OCV5-1378 Editable multi-track Media Studio timeline editor (replaces read-only StudioCut):
// live clip/final preview monitor, video clip reorder/trim/transition/add-remove,
// voice/music/sfx audio mixer (0~200% gain, mute, voice ducking), and export controls.

import { useConfirm } from "../../ui/ConfirmDialog";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  Clapperboard,
  Film,
  Loader2,
  Mic,
  Music2,
  Pause,
  Play,
  Plus,
  Save,
  SkipBack,
  SkipForward,
  Sparkles,
  Trash2,
  Volume2,
  VolumeX,
  Waves,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useBlobUrl } from "../../../hooks/useBlobUrl";
import { studioErrorText } from "../../../lib/studio/api";
import { formatDuration, formatTimecode } from "../../../lib/studio/format";
import type { StudioProjectView, StudioTake } from "../../../lib/studio/types";
import type {
  TimelineAudioTrack,
  TimelineClip,
  WorkflowEdge,
  WorkflowNode,
  WorkflowTimeline,
} from "../../../lib/studio/workflowTypes";
import type { AuthSession } from "../../../lib/types";
import { MediaThumb } from "../MediaThumb";

const TL_ICON_BTN =
  "inline-flex items-center justify-center size-7 rounded-sm text-muted cursor-pointer hover:enabled:bg-hover hover:enabled:text-fg disabled:opacity-35 disabled:cursor-default [@media(hover:none)]:size-11";
const TL_MINI_BTN =
  "inline-flex items-center justify-center size-[22px] rounded-xs text-muted cursor-pointer hover:enabled:bg-hover hover:enabled:text-fg disabled:opacity-30 disabled:cursor-default [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11";
const TL_NUM_INPUT =
  "w-16 h-[26px] px-1.5 rounded-sm border border-border-strong bg-surface text-fg font-mono text-meta outline-none focus:border-accent";
function tlPillClass(state?: "active" | "danger"): string {
  const base =
    "inline-flex items-center gap-1 h-6 px-2 rounded-sm border text-caption font-medium cursor-pointer";
  if (state === "active") return `${base} bg-accent-soft border-accent/40 text-accent`;
  if (state === "danger") return `${base} oc-callout-danger text-danger`;
  return `${base} border-border-strong bg-surface text-muted hover:bg-hover hover:text-fg`;
}

export interface StudioTimelineEditorProps {
  auth: AuthSession;
  view: StudioProjectView;
  nodes: readonly WorkflowNode[];
  edges: readonly WorkflowEdge[];
  timeline: WorkflowTimeline;
  preferredComposeId?: string;
  onSaveTimeline: (timeline: WorkflowTimeline) => unknown;
  onExportCompose: (
    composeNodeId?: string,
    timeline?: WorkflowTimeline,
  ) => unknown;
  onFocusNode?: (nodeId: string) => void;
  onBackToCanvas?: () => void;
  onError?: (err: unknown) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

const TRANSITION_LABELS: Record<"cut" | "fade" | "dissolve", string> = {
  cut: "硬切",
  fade: "淡入淡出",
  dissolve: "叠化",
};

const AUDIO_KIND_META: Record<
  "voice" | "music" | "sfx",
  { label: string; toneClass: string }
> = {
  voice: { label: "配音", toneClass: "bg-info-soft text-info" },
  music: { label: "配乐", toneClass: "bg-success-soft text-success" },
  sfx: { label: "音效", toneClass: "bg-warning-soft text-warning" },
};

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function resolveTakeForNode(
  node: WorkflowNode,
  takes: readonly StudioTake[],
): StudioTake | null {
  if (node.activeTakeId) {
    const found = takes.find((t) => t.id === node.activeTakeId);
    if (found) return found;
  }
  const byOwner = takes
    .filter((t) => t.ownerId === node.id && t.status === "succeeded" && t.blobSha)
    .sort((a, b) => b.version - a.version);
  return byOwner[0] ?? null;
}

function isVideoNode(node: WorkflowNode): boolean {
  if (node.kind === "gen_video") return true;
  if (node.kind === "proc_upscale" && node.outputData?.mediaKind !== "image") return true;
  if (node.kind === "source_asset" && node.config.mediaKind === "video") return true;
  if (node.kind === "compare_select" && node.config.mediaKind === "video") return true;
  return false;
}

function isImageNode(node: WorkflowNode): boolean {
  if (node.kind === "gen_image") return true;
  if (node.kind === "proc_upscale" && node.outputData?.mediaKind === "image") return true;
  if (node.kind === "source_asset" && node.config.mediaKind !== "video" && node.config.mediaKind !== "audio") {
    return true;
  }
  if (node.kind === "compare_select" && node.config.mediaKind !== "video") return true;
  return false;
}

function nodeHasMediaOutput(node: WorkflowNode, takes: readonly StudioTake[]): boolean {
  if (resolveTakeForNode(node, takes)?.blobSha) return true;
  if (typeof node.outputData?.blobSha === "string" && node.outputData.blobSha) return true;
  if (typeof node.config.blobSha === "string" && node.config.blobSha) return true;
  return false;
}

function audioKindOfNode(node: WorkflowNode): "voice" | "music" | "sfx" | null {
  if (node.kind === "gen_tts") return "voice";
  if (node.kind === "gen_music" || node.kind === "source_music") return "music";
  if (node.kind === "gen_sfx") return "sfx";
  if (node.kind === "source_asset" && node.config.mediaKind === "audio") return "sfx";
  return null;
}

function buildClipFromNode(node: WorkflowNode, take: StudioTake | null): TimelineClip {
  const durationSec = round2(
    Math.max(
      1,
      take?.durationMs
        ? take.durationMs / 1000
        : typeof node.config.durationSec === "number" && Number.isFinite(node.config.durationSec)
          ? node.config.durationSec
          : 5,
    ),
  );
  const blobSha =
    take?.blobSha ??
    (typeof node.outputData?.blobSha === "string" ? node.outputData.blobSha : undefined) ??
    (typeof node.config.blobSha === "string" ? node.config.blobSha : undefined);
  return {
    id: `clip-${node.id}`,
    nodeId: node.id,
    ...(take ? { takeId: take.id } : {}),
    ...(blobSha ? { blobSha } : {}),
    label: node.label,
    inSec: 0,
    outSec: durationSec,
    durationSec,
    transition: "cut",
    volume: 1,
  };
}

function buildAudioTrackFromNode(
  node: WorkflowNode,
  kind: "voice" | "music" | "sfx",
  take: StudioTake | null,
): TimelineAudioTrack {
  const durationSec = round2(
    Math.max(
      1,
      take?.durationMs
        ? take.durationMs / 1000
        : typeof node.config.seconds === "number" && Number.isFinite(node.config.seconds)
          ? node.config.seconds
          : kind === "music"
            ? 15
            : 5,
    ),
  );
  return {
    id: `audio-${node.id}`,
    kind,
    nodeId: node.id,
    ...(take ? { takeId: take.id } : {}),
    label: node.label,
    startSec: 0,
    durationSec,
    gain: kind === "music" ? 0.7 : 1,
    ducking: kind === "music",
    muted: false,
    fadeInSec: kind === "music" ? 0.5 : 0,
    fadeOutSec: kind === "music" ? 1 : 0,
  };
}

function syntheticClipTake(
  clip: TimelineClip,
  takes: readonly StudioTake[],
  isImage = false,
): StudioTake | null {
  if (clip.takeId) {
    const hit = takes.find((t) => t.id === clip.takeId);
    if (hit) return hit;
  }
  if (!clip.blobSha) return null;
  return {
    id: clip.takeId ?? clip.id,
    ownerKind: isImage ? "shot_frame" : "shot_video",
    ownerId: clip.nodeId ?? clip.id,
    version: 1,
    provider: "",
    model: "",
    op: isImage ? "image" : "video",
    status: "succeeded",
    errorCode: null,
    costCredits: "0",
    qa: null,
    blobSha: clip.blobSha,
    createdAt: "",
    finishedAt: null,
  };
}

const TrackAudioMonitor = memo(function TrackAudioMonitor(props: {
  auth: AuthSession;
  blobSha: string | null | undefined;
  playing: boolean;
  muted: boolean;
  volume: number;
  startSec: number;
  seekSeq: number;
  playheadRef: MutableRefObject<number>;
}) {
  const { auth, blobSha, playing, muted, volume, startSec, seekSeq, playheadRef } = props;
  const url = useBlobUrl(auth, blobSha);
  const ref = useRef<HTMLAudioElement>(null);

  // Explicit seek sync only (not fired on every rAF frame)
  useEffect(() => {
    const el = ref.current;
    if (!el || !url) return;
    const offset = Math.max(0, playheadRef.current - startSec);
    if (Number.isFinite(offset) && Math.abs(el.currentTime - offset) > 0.15) {
      el.currentTime = offset;
    }
  }, [url, startSec, seekSeq, playheadRef]);

  // Play/pause/volume sync only when playback state or gain changes
  useEffect(() => {
    const el = ref.current;
    if (!el || !url) return;
    el.muted = muted;
    el.volume = Math.max(0, Math.min(1, volume));
    if (playing && !muted) {
      const offset = Math.max(0, playheadRef.current - startSec);
      if (Number.isFinite(offset) && Math.abs(el.currentTime - offset) > 0.4) {
        el.currentTime = offset;
      }
      if (el.paused) {
        el.play().catch(() => {});
      }
    } else if (!el.paused) {
      el.pause();
    }
  }, [url, playing, muted, volume, startSec, playheadRef]);

  if (!url) return null;
  return <audio ref={ref} src={url} preload="metadata" />;
});

export function StudioTimelineEditor(props: StudioTimelineEditorProps) {
  const [confirm, confirmEl] = useConfirm();
  const {
    auth,
    view,
    nodes,
    edges,
    timeline,
    preferredComposeId,
    onSaveTimeline,
    onExportCompose,
    onFocusNode,
    onBackToCanvas,
    onError,
    onDirtyChange,
  } = props;

  // Pin the composition when the editor opens; a push completing another
  // branch must never silently redirect an in-progress edit or export.
  const [composeId] = useState(() => {
    const cuts = nodes.filter(n => n.kind === "compose_cut");
    return (cuts.find(n => n.id === preferredComposeId) ??
      cuts.find(n => n.id === timeline.composeNodeId) ??
      cuts.slice().reverse().find(n => n.status === "succeeded" && !n.stale && n.activeTakeId) ??
      cuts[0])?.id;
  });
  const composeNode = nodes.find(n => n.kind === "compose_cut" && n.id === composeId);
  const differentCut = !!timeline.composeNodeId && timeline.composeNodeId !== composeId;
  const needsOverwrite = differentCut && (timeline.clips.length > 0 || timeline.audioTracks.length > 0);
  const confirmOverwrite = () => confirm({
    title: "替换项目时间轴？",
    body: "项目已保存另一组成片的剪辑。这次保存会替换项目时间轴，但不会删除已生成的成片。",
    confirmText: "替换时间轴",
    danger: true,
  });
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  // Discover video, ready image, and audio source nodes from compose_cut incoming edges first, then graph-wide
  const { candidateVideoNodes, candidateImageNodes, candidateAudioNodes, initialVideos, initialAudio } = useMemo(() => {
    const wiredVideoIds = new Set<string>();
    const wiredAudioIds = new Set<string>();
    const videoList: WorkflowNode[] = [];
    const imageList: WorkflowNode[] = [];
    const audioList: Array<{ node: WorkflowNode; kind: "voice" | "music" | "sfx" }> = [];

    if (composeNode) {
      for (const e of edges) {
        if (e.targetNodeId !== composeNode.id) continue;
        const src = nodeById.get(e.sourceNodeId);
        if (!src) continue;
        if (e.targetPort === "video" && !wiredVideoIds.has(src.id)) {
          wiredVideoIds.add(src.id);
          videoList.push(src);
        }
        if (e.targetPort === "audio" && !wiredAudioIds.has(src.id)) {
          const ak = audioKindOfNode(src) ?? "music";
          wiredAudioIds.add(src.id);
          audioList.push({ node: src, kind: ak });
        }
      }
    }

    // Keep other branches available to add manually, never splice all of
    // them into the default cut. This includes soundtracks and voice-overs.
    const scoped = !!composeNode && (videoList.length > 0 || audioList.length > 0 ||
      nodes.some(n => n.kind === "compose_cut" && n.id !== composeNode.id));
    const initialVideos = scoped ? videoList.slice() : videoList;
    const initialAudio = scoped ? audioList.slice() : audioList;
    const sortedNodes = [...nodes].sort(
      (a, b) => a.position.y - b.position.y || a.position.x - b.position.x,
    );
    for (const n of sortedNodes) {
      if (isVideoNode(n) && !wiredVideoIds.has(n.id)) {
        wiredVideoIds.add(n.id);
        videoList.push(n);
      } else if (isImageNode(n) && !wiredVideoIds.has(n.id) && nodeHasMediaOutput(n, view.takes)) {
        imageList.push(n);
      }
      const ak = audioKindOfNode(n);
      if (ak && !wiredAudioIds.has(n.id)) {
        wiredAudioIds.add(n.id);
        audioList.push({ node: n, kind: ak });
      }
    }

    return {
      candidateVideoNodes: videoList,
      candidateImageNodes: imageList,
      candidateAudioNodes: audioList,
      initialVideos,
      initialAudio,
    };
  }, [composeNode, edges, nodeById, nodes, view.takes]);

  const buildInitialTimeline = useCallback((): WorkflowTimeline => {
    const clips =
      !differentCut && timeline.clips.length > 0
        ? timeline.clips
        : initialVideos.map((n) => buildClipFromNode(n, resolveTakeForNode(n, view.takes)));
    const audioTracks =
      !differentCut && timeline.audioTracks.length > 0
        ? timeline.audioTracks
        : initialAudio.map(({ node, kind }) =>
            buildAudioTrackFromNode(node, kind, resolveTakeForNode(node, view.takes)),
          );
    return {
      clips,
      audioTracks,
      ...(composeId ? { composeNodeId: composeId } : {}),
      resolution: timeline.resolution ?? "1080p",
      subtitles: timeline.subtitles ?? "burn",
    };
  }, [initialAudio, initialVideos, composeId, differentCut, timeline, view.takes]);

  const [draft, setDraft] = useState<WorkflowTimeline>(buildInitialTimeline);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [savedFeedback, setSavedFeedback] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);

  // Notify parent when dirty state changes (reset on unmount)
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  // Sync external timeline updates when user has no unsaved edits
  const externalKey = useMemo(() => JSON.stringify(timeline), [timeline]);
  useEffect(() => {
    if (!dirty) {
      setDraft(buildInitialTimeline());
    }
  }, [externalKey, dirty, buildInitialTimeline]);

  const [selectedClipId, setSelectedClipId] = useState<string | null>(
    () => draft.clips[0]?.id ?? null,
  );
  const [activePlayClipId, setActivePlayClipId] = useState<string | null>(
    () => draft.clips[0]?.id ?? null,
  );
  const [previewMode, setPreviewMode] = useState<"clips" | "final">("clips");
  const [playing, setPlaying] = useState(false);
  const [mutedAll, setMutedAll] = useState(false);
  // Throttled UI readout (~100ms during playback); continuous value lives in playheadRef
  const [playheadSec, setPlayheadSec] = useState(0);
  const [seekSeq, setSeekSeq] = useState(0);
  const playheadRef = useRef(0);
  const scrubberRef = useRef<HTMLDivElement>(null);
  const scrubbingRef = useRef(false);

  const finalTake = useMemo(() => {
    if (composeNode) {
      const t = resolveTakeForNode(composeNode, view.takes);
      if (t?.blobSha) return t;
      if (nodes.some(n => n.kind === "compose_cut" && n.id !== composeNode.id)) return null;
    }
    const finals = view.takes
      .filter((t) => t.ownerKind === "final" && t.status === "succeeded" && t.blobSha)
      .sort((a, b) => b.version - a.version);
    return finals[0] ?? null;
  }, [composeNode, nodes, view.takes]);

  // Compute clip timeline spans and total duration
  const clipSpans = useMemo(() => {
    let cursor = 0;
    return draft.clips.map((clip) => {
      const len = Math.max(0.2, round2(clip.outSec - clip.inSec));
      const span = { clip, startSec: round2(cursor), endSec: round2(cursor + len), len };
      cursor += len;
      return span;
    });
  }, [draft.clips]);

  const totalDurationSec = useMemo(
    () => round2(clipSpans.reduce((sum, s) => sum + s.len, 0)),
    [clipSpans],
  );

  // Ensure selectedClipId stays valid
  useEffect(() => {
    if (draft.clips.length === 0) {
      setSelectedClipId(null);
    } else if (!draft.clips.some((c) => c.id === selectedClipId)) {
      setSelectedClipId(draft.clips[0]!.id);
    }
  }, [draft.clips, selectedClipId]);

  const activeSpan = useMemo(() => {
    if (clipSpans.length === 0) return null;
    if (playing && activePlayClipId) {
      return (
        clipSpans.find((s) => s.clip.id === activePlayClipId) ??
        clipSpans[0]!
      );
    }
    return (
      clipSpans.find((s) => s.clip.id === selectedClipId) ??
      clipSpans[0]!
    );
  }, [clipSpans, playing, activePlayClipId, selectedClipId]);

  const activeSpanId = activeSpan?.clip.id ?? null;
  const activeSpanRef = useRef(activeSpan);
  activeSpanRef.current = activeSpan;
  const clipSpansRef = useRef(clipSpans);
  clipSpansRef.current = clipSpans;

  const selectedClipIndex = useMemo(
    () => draft.clips.findIndex((c) => c.id === selectedClipId),
    [draft.clips, selectedClipId],
  );
  const selectedClip = selectedClipIndex >= 0 ? draft.clips[selectedClipIndex]! : null;

  const activeClipTake = useMemo(() => {
    if (!activeSpan) return null;
    if (activeSpan.clip.takeId) {
      return view.takes.find((t) => t.id === activeSpan.clip.takeId) ?? null;
    }
    return null;
  }, [activeSpan, view.takes]);

  const activeIsImageClip = useMemo(() => {
    if (previewMode === "final") return false;
    if (activeClipTake?.ownerKind === "shot_frame") return true;
    const srcNode = activeSpan?.clip.nodeId ? nodeById.get(activeSpan.clip.nodeId) : null;
    return srcNode ? isImageNode(srcNode) : false;
  }, [previewMode, activeClipTake, activeSpan, nodeById]);

  // Preview video/image source URL
  const activeVideoSha =
    previewMode === "final" && finalTake?.blobSha
      ? finalTake.blobSha
      : activeSpan?.clip.blobSha ??
        activeClipTake?.blobSha ??
        null;
  const activeVideoUrl = useBlobUrl(auth, activeVideoSha);
  const videoRef = useRef<HTMLVideoElement>(null);

  const seekTo = useCallback(
    (nextSec: number) => {
      const clamped = round2(Math.max(0, Math.min(totalDurationSec, nextSec)));
      playheadRef.current = clamped;
      setPlayheadSec(clamped);
      setSeekSeq((s) => s + 1);
      const hit =
        clipSpansRef.current.find((s) => clamped >= s.startSec && clamped < s.endSec) ??
        clipSpansRef.current[clipSpansRef.current.length - 1];
      if (hit) {
        setSelectedClipId(hit.clip.id);
        setActivePlayClipId(hit.clip.id);
      }
    },
    [totalDurationSec],
  );

  // Playback timer for sequential clip preview (throttled ~100ms UI sync; zero 60fps re-renders)
  useEffect(() => {
    if (!playing || previewMode === "final") return;
    if (totalDurationSec <= 0) {
      setPlaying(false);
      return;
    }
    let last = performance.now();
    let lastUiSync = last;
    let raf = 0;

    const findSpanIdAt = (sec: number): string | null => {
      const list = clipSpansRef.current;
      if (list.length === 0) return null;
      return (
        list.find((s) => sec >= s.startSec && sec < s.endSec)?.clip.id ??
        list[list.length - 1]!.clip.id
      );
    };

    let currentClipId = findSpanIdAt(playheadRef.current);
    setActivePlayClipId(currentClipId);

    const step = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      const next = playheadRef.current + dt;
      if (next >= totalDurationSec) {
        playheadRef.current = 0;
        setPlayheadSec(0);
        setActivePlayClipId(clipSpansRef.current[0]?.clip.id ?? null);
        setPlaying(false);
        return;
      }
      playheadRef.current = next;
      const nextClipId = findSpanIdAt(next);
      if (nextClipId !== currentClipId) {
        currentClipId = nextClipId;
        setActivePlayClipId(nextClipId);
        setPlayheadSec(next);
        lastUiSync = now;
      } else if (now - lastUiSync >= 100) {
        lastUiSync = now;
        setPlayheadSec(next);
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, previewMode, totalDurationSec]);

  // Explicit user seek sync for HTMLVideoElement
  useEffect(() => {
    const el = videoRef.current;
    if (seekSeq < 0 || !el || !activeVideoUrl || activeIsImageClip) return;
    if (previewMode === "clips" && activeSpanRef.current) {
      const span = activeSpanRef.current;
      const targetTime = span.clip.inSec + Math.max(0, playheadRef.current - span.startSec);
      if (Number.isFinite(targetTime) && Math.abs(el.currentTime - targetTime) > 0.15) {
        el.currentTime = Math.max(0, targetTime);
      }
    }
  }, [seekSeq, activeVideoUrl, activeIsImageClip, previewMode]);

  // Play/pause/mute/clip-boundary sync for HTMLVideoElement (never triggered per frame!)
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !activeVideoUrl || activeIsImageClip) return;
    el.muted = mutedAll;
    if (previewMode === "clips" && activeSpanRef.current && activeSpanRef.current.clip.id === activeSpanId) {
      const span = activeSpanRef.current;
      const targetTime = span.clip.inSec + Math.max(0, playheadRef.current - span.startSec);
      if (Number.isFinite(targetTime) && Math.abs(el.currentTime - targetTime) > 0.35) {
        el.currentTime = Math.max(0, targetTime);
      }
    }
    if (playing) {
      if (el.paused) el.play().catch(() => {});
    } else if (!el.paused) {
      el.pause();
    }
  }, [activeVideoUrl, activeSpanId, activeIsImageClip, mutedAll, playing, previewMode]);

  const updateDraft = useCallback((updater: (prev: WorkflowTimeline) => WorkflowTimeline) => {
    setDraft((prev) => updater(prev));
    setDirty(true);
    setSavedFeedback(false);
    setErrorMsg(null);
  }, []);

  const selectClipAndSeek = (clipId: string) => {
    setSelectedClipId(clipId);
    setActivePlayClipId(clipId);
    setPreviewMode("clips");
    const span = clipSpans.find((s) => s.clip.id === clipId);
    if (span) {
      playheadRef.current = span.startSec;
      setPlayheadSec(span.startSec);
      setSeekSeq((s) => s + 1);
    }
  };

  const moveClip = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draft.clips.length) return;
    updateDraft((prev) => {
      const next = [...prev.clips];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item!);
      return { ...prev, clips: next };
    });
  };

  const updateClip = (clipId: string, patch: Partial<TimelineClip>) => {
    updateDraft((prev) => ({
      ...prev,
      clips: prev.clips.map((c) => {
        if (c.id !== clipId) return c;
        const merged = { ...c, ...patch };
        const duration = Math.max(0.5, merged.durationSec);
        const inSec = round2(Math.max(0, Math.min(duration - 0.2, merged.inSec)));
        const outSec = round2(Math.max(inSec + 0.2, Math.min(duration, merged.outSec)));
        return { ...merged, inSec, outSec };
      }),
    }));
  };

  const removeClip = (clipId: string) => {
    updateDraft((prev) => ({
      ...prev,
      clips: prev.clips.filter((c) => c.id !== clipId),
    }));
  };

  const addVideoNodeClip = (node: WorkflowNode) => {
    const clip = buildClipFromNode(node, resolveTakeForNode(node, view.takes));
    updateDraft((prev) => ({ ...prev, clips: [...prev.clips, clip] }));
    setSelectedClipId(clip.id);
  };

  const updateAudioTrack = (trackId: string, patch: Partial<TimelineAudioTrack>) => {
    updateDraft((prev) => ({
      ...prev,
      audioTracks: prev.audioTracks.map((t) => (t.id === trackId ? { ...t, ...patch } : t)),
    }));
  };

  const removeAudioTrack = (trackId: string) => {
    updateDraft((prev) => ({
      ...prev,
      audioTracks: prev.audioTracks.filter((t) => t.id !== trackId),
    }));
  };

  const addAudioNodeTrack = (node: WorkflowNode, kind: "voice" | "music" | "sfx") => {
    const track = buildAudioTrackFromNode(node, kind, resolveTakeForNode(node, view.takes));
    updateDraft((prev) => ({ ...prev, audioTracks: [...prev.audioTracks, track] }));
  };

  const unaddedVisualNodes = useMemo(() => {
    const used = new Set(draft.clips.map((c) => c.nodeId).filter(Boolean));
    return [...candidateVideoNodes, ...candidateImageNodes].filter((n) => !used.has(n.id));
  }, [candidateVideoNodes, candidateImageNodes, draft.clips]);

  const unaddedAudioNodes = useMemo(() => {
    const used = new Set(draft.audioTracks.map((t) => t.nodeId).filter(Boolean));
    return candidateAudioNodes.filter(({ node }) => !used.has(node.id));
  }, [candidateAudioNodes, draft.audioTracks]);

  const hasActiveVoiceAtPlayhead = useMemo(
    () =>
      draft.audioTracks.some(
        (t) =>
          t.kind === "voice" &&
          !t.muted &&
          playheadSec >= t.startSec &&
          playheadSec < t.startSec + t.durationSec,
      ),
    [draft.audioTracks, playheadSec],
  );

  const reportError = useCallback(
    (err: unknown) => {
      if (onError) {
        onError(err);
      } else {
        setErrorMsg(studioErrorText(err));
      }
    },
    [onError],
  );

  const handleSave = async (): Promise<boolean> => {
    if (saving) return false;
    if (needsOverwrite && !(await confirmOverwrite())) return false;
    setSaving(true);
    setErrorMsg(null);
    try {
      await onSaveTimeline(draft);
      setDirty(false);
      setSavedFeedback(true);
      setConfirmLeave(false);
      return true;
    } catch (err) {
      reportError(err);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleExport = async () => {
    if (exporting) return;
    if (needsOverwrite && !(await confirmOverwrite())) return;
    setExporting(true);
    setErrorMsg(null);
    try {
      // Pass draft directly to onExportCompose so parent performs a single PATCH + compose run
      await onExportCompose(composeNode?.id, draft);
      setDirty(false);
      setSavedFeedback(true);
      setConfirmLeave(false);
    } catch (err) {
      reportError(err);
    } finally {
      setExporting(false);
    }
  };

  const handleBackClick = () => {
    if (!onBackToCanvas) return;
    if (dirty) {
      setConfirmLeave(true);
      return;
    }
    onBackToCanvas();
  };

  const scrubFromClientX = (clientX: number) => {
    const el = scrubberRef.current;
    if (!el || totalDurationSec <= 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    seekTo(ratio * totalDurationSec);
  };

  const handleScrubPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (totalDurationSec <= 0) return;
    e.preventDefault();
    scrubbingRef.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // jsdom does not implement pointer capture
    }
    setPreviewMode("clips");
    scrubFromClientX(e.clientX);
  };

  const handleScrubPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    scrubFromClientX(e.clientX);
  };

  const handleScrubPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const handleScrubKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (totalDurationSec <= 0) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      seekTo(playheadRef.current - 0.5);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      seekTo(playheadRef.current + 0.5);
    } else if (e.key === "Home") {
      e.preventDefault();
      seekTo(0);
    } else if (e.key === "End") {
      e.preventDefault();
      seekTo(totalDurationSec);
    }
  };

  const playheadPct =
    totalDurationSec > 0 ? Math.max(0, Math.min(100, (playheadSec / totalDurationSec) * 100)) : 0;

  const isComposing =
    exporting || composeNode?.status === "running" || composeNode?.status === "queued";

  return (
    <div
      className="flex flex-col size-full min-h-0 bg-bg text-fg overflow-hidden"
      data-testid="studio-timeline-editor"
    >
      {confirmEl}
      {/* Top Preview Monitor */}
      <div className="flex flex-col flex-[1_1_46%] min-h-[200px] bg-[color-mix(in_oklch,var(--sidebar)_55%,var(--bg))] border-b border-border">
        <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-border bg-surface">
          <div className="flex items-center gap-2">
            {onBackToCanvas && (
              <button
                type="button"
                onClick={handleBackClick}
                className="inline-flex items-center gap-1 rounded-lg border border-border-strong bg-surface px-2.5 py-1 text-meta font-medium text-fg hover:bg-hover"
              >
                <ArrowLeft size={13} />
                返回画布
              </button>
            )}
            <span className="text-body font-semibold text-fg max-md:hidden">多轨精剪时间轴</span>
            {composeNode && nodes.some(n => n.kind === "compose_cut" && n.id !== composeNode.id) && (
              <span className="max-w-[16vw] truncate text-meta text-muted max-lg:hidden" title={composeNode.label}>
                {composeNode.label}
              </span>
            )}
            {dirty && (
              <span className="rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
                未保存
              </span>
            )}
            {savedFeedback && !dirty && (
              <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-caption font-medium text-success">
                <Check size={11} />
                已保存
              </span>
            )}
          </div>

          {/* Monitor mode switch: Clip sequence vs Final rendered cut */}
          <div className="flex items-center gap-1 rounded-lg border border-border bg-surface p-0.5">
            <button
              type="button"
              aria-pressed={previewMode === "clips"}
              onClick={() => {
                setPlaying(false);
                setPreviewMode("clips");
              }}
              className={`rounded-md px-2.5 py-1 text-meta font-medium ${
                previewMode === "clips"
                  ? "bg-accent-soft text-accent"
                  : "text-muted hover:text-fg"
              }`}
            >
              逐段预览
            </button>
            <button
              type="button"
              disabled={!finalTake}
              aria-pressed={previewMode === "final"}
              onClick={() => {
                setPlaying(false);
                setPreviewMode("final");
              }}
              className={`rounded-md px-2.5 py-1 text-meta font-medium disabled:opacity-40 ${
                previewMode === "final"
                  ? "bg-accent-soft text-accent"
                  : "text-muted hover:text-fg"
              }`}
            >
              成片预览
            </button>
          </div>
        </div>

        {/* Unsaved Leave Confirmation / Inline Error Banner */}
        {confirmLeave && onBackToCanvas && (
          <div
            role="alertdialog"
            aria-label="未保存剪辑确认"
            className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-warning/40 bg-warning-soft/50 text-meta"
          >
            <span className="font-medium text-fg">当前时间轴有未保存的剪辑修改，离开将丢失这些更改。</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={saving}
                onClick={async () => {
                  const ok = await handleSave();
                  if (ok) onBackToCanvas();
                }}
                className="rounded-md bg-accent px-2.5 py-1 text-caption font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                保存并返回
              </button>
              <button
                type="button"
                onClick={() => {
                  setDirty(false);
                  setConfirmLeave(false);
                  onBackToCanvas();
                }}
                className="rounded-md border border-border-strong bg-surface px-2.5 py-1 text-caption font-medium text-danger hover:bg-hover"
              >
                放弃修改
              </button>
              <button
                type="button"
                onClick={() => setConfirmLeave(false)}
                className="rounded-md px-2 py-1 text-caption text-muted hover:text-fg"
              >
                继续编辑
              </button>
            </div>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 px-3.5 py-1.5 border-b oc-callout-danger text-caption text-danger"
          >
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <AlertCircle size={13} className="shrink-0" />
              <span className="truncate">{errorMsg}</span>
            </span>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              aria-label="关闭错误提示"
              className="rounded p-0.5 hover:bg-hover"
            >
              <X size={12} />
            </button>
          </div>
        )}

        {/* Stage */}
        <div className="flex-1 min-h-0 grid place-items-center px-4 py-2.5">
          <div
            className="relative grid place-items-center w-[min(100%,560px)] max-h-full aspect-video rounded-lg overflow-hidden border border-border-strong bg-sidebar shadow-soft data-[vertical=true]:w-auto data-[vertical=true]:h-full data-[vertical=true]:aspect-[9/16]"
            data-vertical={draft.resolution === "vertical" ? "true" : "false"}
          >
            {activeVideoUrl ? (
              activeIsImageClip ? (
                <img
                  src={activeVideoUrl}
                  alt={activeSpan?.clip.label ?? "画面预览"}
                  className="h-full w-full object-contain"
                />
              ) : (
                <video
                  ref={videoRef}
                  key={previewMode === "final" ? "final" : (activeSpan?.clip.id ?? "empty")}
                  src={activeVideoUrl}
                  playsInline
                  muted={mutedAll}
                  className="h-full w-full object-contain"
                  onEnded={() => {
                    if (previewMode === "final") setPlaying(false);
                  }}
                />
              )
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 text-faint">
                <Film size={26} />
                <span className="text-meta">
                  {activeSpan
                    ? `「${activeSpan.clip.label}」暂无已生成视频画面`
                    : "在画布生成画面或视频后即可加入时间轴预览"}
                </span>
              </div>
            )}

            {activeSpan && previewMode === "clips" && (
              <div className="absolute left-2.5 bottom-2.5 px-[9px] py-[3px] rounded-sm bg-surface/88 border border-border text-fg text-caption font-mono backdrop-blur-sm">
                {activeSpan.clip.label} · {activeSpan.clip.inSec.toFixed(1)}s ~{" "}
                {activeSpan.clip.outSec.toFixed(1)}s
              </div>
            )}
          </div>
        </div>

        {/* Hidden synced audio monitors for clip preview mode */}
        {previewMode === "clips" &&
          draft.audioTracks.map((track) => {
            const take = track.takeId
              ? view.takes.find((t) => t.id === track.takeId)
              : track.nodeId
                ? view.takes.find((t) => t.ownerId === track.nodeId && t.blobSha)
                : null;
            const inRange =
              playheadSec >= track.startSec &&
              playheadSec < track.startSec + track.durationSec;
            const duckFactor =
              track.ducking && track.kind !== "voice" && hasActiveVoiceAtPlayhead ? 0.35 : 1;
            return (
              <TrackAudioMonitor
                key={track.id}
                auth={auth}
                blobSha={take?.blobSha}
                playing={playing && inRange}
                muted={mutedAll || Boolean(track.muted)}
                volume={track.gain * duckFactor}
                startSec={track.startSec}
                seekSeq={seekSeq}
                playheadRef={playheadRef}
              />
            );
          })}

        {/* Interactive Scrubber + Transport Bar */}
        <div className="flex flex-col border-t border-border bg-surface">
          {totalDurationSec > 0 && (
            <div className="px-3.5 pt-2 pb-0.5">
              <div
                ref={scrubberRef}
                role="slider"
                tabIndex={0}
                aria-label="时间轴播放进度"
                aria-valuemin={0}
                aria-valuemax={totalDurationSec}
                aria-valuenow={round2(playheadSec)}
                aria-valuetext={`${formatTimecode(playheadSec)} / ${formatTimecode(totalDurationSec)}`}
                onPointerDown={handleScrubPointerDown}
                onPointerMove={handleScrubPointerMove}
                onPointerUp={handleScrubPointerUp}
                onKeyDown={handleScrubKeyDown}
                className="relative h-3 flex items-center cursor-pointer select-none touch-none group"
              >
                <div className="relative h-1.5 w-full rounded-full bg-hover overflow-hidden">
                  <div
                    className="h-full bg-accent rounded-full"
                    style={{ width: `${playheadPct}%` }}
                  />
                  {clipSpans.slice(1).map((s) => (
                    <span
                      key={s.clip.id}
                      aria-hidden="true"
                      className="absolute top-0 bottom-0 w-px bg-surface/90"
                      style={{ left: `${(s.startSec / totalDurationSec) * 100}%` }}
                    />
                  ))}
                </div>
                <span
                  aria-hidden="true"
                  className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 size-3 rounded-full bg-accent border-2 border-surface shadow-soft transition-transform group-hover:scale-125"
                  style={{ left: `${playheadPct}%` }}
                />
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-3 px-3.5 py-1.5">
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={selectedClipIndex <= 0}
              onClick={() => {
                if (selectedClipIndex > 0) {
                  selectClipAndSeek(draft.clips[selectedClipIndex - 1]!.id);
                }
              }}
              aria-label="上一段"
              className={TL_ICON_BTN}
            >
              <SkipBack size={14} />
            </button>
            <button
              type="button"
              disabled={draft.clips.length === 0 && !finalTake}
              onClick={() => setPlaying((p) => !p)}
              aria-label={playing ? "暂停预览" : "播放预览"}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-accent text-accent-fg disabled:opacity-40"
            >
              {playing ? <Pause size={15} /> : <Play size={15} />}
            </button>
            <button
              type="button"
              disabled={selectedClipIndex < 0 || selectedClipIndex >= draft.clips.length - 1}
              onClick={() => {
                if (selectedClipIndex >= 0 && selectedClipIndex < draft.clips.length - 1) {
                  selectClipAndSeek(draft.clips[selectedClipIndex + 1]!.id);
                }
              }}
              aria-label="下一段"
              className={TL_ICON_BTN}
            >
              <SkipForward size={14} />
            </button>
            <button
              type="button"
              aria-pressed={mutedAll}
              onClick={() => setMutedAll((m) => !m)}
              aria-label={mutedAll ? "取消静音" : "全部静音"}
              className={TL_ICON_BTN}
            >
              {mutedAll ? <VolumeX size={14} /> : <Volume2 size={14} />}
            </button>
          </div>

          <span className="font-mono text-meta text-fg">
            {formatTimecode(playheadSec)}{" "}
            <span className="text-faint">/ {formatTimecode(totalDurationSec)}</span>
          </span>

          <div className="text-meta text-muted">
            共 {draft.clips.length} 段视频 · {draft.audioTracks.length} 条音轨
          </div>
          </div>
        </div>
      </div>

      {/* Lower Multi-Track Editor */}
      <div className="flex flex-col flex-[1_1_54%] min-h-[240px] overflow-y-auto bg-surface">
        {/* Video Track Section */}
        <section className="flex flex-col gap-2 px-3.5 py-2.5 border-b border-border" aria-label="视频主轨">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-meta font-semibold text-fg">
              <Film size={14} className="text-accent" />
              <span>视频主轨</span>
              <span className="font-mono text-caption font-normal text-faint">
                总计 {formatDuration(totalDurationSec)} ({totalDurationSec.toFixed(1)}s)
              </span>
            </div>

            {unaddedVisualNodes.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-caption text-faint">可加入：</span>
                {unaddedVisualNodes.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => addVideoNodeClip(n)}
                    className="inline-flex items-center gap-1 rounded-md border border-dashed border-border-strong bg-bg px-2 py-0.5 text-caption text-fg hover:border-accent hover:text-accent"
                  >
                    <Plus size={11} />
                    {n.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {draft.clips.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border-strong bg-bg/50 px-4 py-5 text-center text-meta text-faint">
              {unaddedVisualNodes.length > 0
                ? "当前视频轨为空，可点击上方「可加入」按钮加入画布片段。"
                : "当前视频轨为空，请先在画布中生成画面或视频节点后再加入时间轴。"}
            </div>
          ) : (
            <div className="flex items-stretch gap-1.5 overflow-x-auto pb-1" role="list" aria-label="视频片段列表">
              {clipSpans.map(({ clip, len }, idx) => {
                const isSelected = clip.id === selectedClipId;
                const srcNode = clip.nodeId ? nodeById.get(clip.nodeId) : null;
                const take = syntheticClipTake(clip, view.takes, srcNode ? isImageNode(srcNode) : false);
                return (
                  <div
                    key={clip.id}
                    role="listitem"
                    data-clip-id={clip.id}
                    data-selected={isSelected ? "true" : "false"}
                    className="min-w-[142px] basis-0 rounded-lg border-[1.5px] border-border-strong bg-bg cursor-pointer overflow-hidden transition-[border-color,box-shadow] duration-150 hover:border-accent/50 data-[selected=true]:border-accent data-[selected=true]:shadow-[0_0_0_2px_var(--accent-soft)]"
                    style={{ flexGrow: Math.max(1, Math.round(len * 10)) }}
                    onClick={() => selectClipAndSeek(clip.id)}
                  >
                    <div className="relative h-[66px] bg-sidebar overflow-hidden [&_.st-media-fill]:size-full [&_.st-media-fill]:object-cover">
                      {take ? (
                        <MediaThumb auth={auth} take={take} className="h-full w-full" />
                      ) : (
                        <div className="flex h-full items-center justify-center text-micro text-faint">
                          #{idx + 1}
                        </div>
                      )}
                      <span className="absolute right-1 bottom-1 px-[5px] py-px rounded-xs text-micro font-semibold font-mono bg-surface/88 text-fg border border-border">
                        {len.toFixed(1)}s
                      </span>
                      <span className="absolute left-1 bottom-1 px-[5px] py-px rounded-xs text-micro font-semibold bg-surface/88 text-fg border border-border">
                        {TRANSITION_LABELS[clip.transition ?? "cut"]}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-1 px-1.5 py-1">
                      <span className="truncate text-caption font-medium text-fg">
                        {idx + 1}. {clip.label}
                      </span>
                      <div
                        className="flex items-center gap-0.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveClip(idx, -1)}
                          aria-label={`左移 ${clip.label}`}
                          title="左移"
                          className={TL_MINI_BTN}
                        >
                          <ArrowLeft size={11} />
                        </button>
                        <button
                          type="button"
                          disabled={idx === draft.clips.length - 1}
                          onClick={() => moveClip(idx, 1)}
                          aria-label={`右移 ${clip.label}`}
                          title="右移"
                          className={TL_MINI_BTN}
                        >
                          <ArrowRight size={11} />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeClip(clip.id)}
                          aria-label={`移除 ${clip.label}`}
                          title="移除片段"
                          className={`${TL_MINI_BTN} ml-2 border-l border-border/60 pl-1.5 hover:text-danger`}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Selected Clip Trim & Transition Inspector */}
          {selectedClip && (
            <div
              className="flex flex-wrap items-center justify-between gap-2.5 px-2.5 py-2 rounded-lg border border-border bg-bg/75"
              aria-label="选中片段精剪参数"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="truncate text-meta font-semibold text-fg">
                  片段：{selectedClip.label}
                </span>
                {selectedClip.nodeId && onFocusNode && (
                  <button
                    type="button"
                    onClick={() => onFocusNode(selectedClip.nodeId!)}
                    className="text-caption text-accent hover:underline"
                  >
                    定位节点
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-1.5 text-meta text-muted">
                  <span>入点 (s)</span>
                  <input
                    type="number"
                    aria-label="入点"
                    min={0}
                    max={Math.max(0, round2(selectedClip.outSec - 0.2))}
                    step={0.1}
                    value={selectedClip.inSec}
                    onChange={(e) =>
                      updateClip(selectedClip.id, { inSec: Number(e.target.value) || 0 })
                    }
                    className={TL_NUM_INPUT}
                  />
                </label>

                <label className="flex items-center gap-1.5 text-meta text-muted">
                  <span>出点 (s)</span>
                  <input
                    type="number"
                    aria-label="出点"
                    min={round2(selectedClip.inSec + 0.2)}
                    max={selectedClip.durationSec}
                    step={0.1}
                    value={selectedClip.outSec}
                    onChange={(e) =>
                      updateClip(selectedClip.id, {
                        outSec: Number(e.target.value) || selectedClip.durationSec,
                      })
                    }
                    className={TL_NUM_INPUT}
                  />
                </label>

                <div className="flex items-center gap-1 text-meta text-muted">
                  <span>转场</span>
                  {(["cut", "fade", "dissolve"] as const).map((tr) => {
                    const active = (selectedClip.transition ?? "cut") === tr;
                    return (
                      <button
                        key={tr}
                        type="button"
                        aria-pressed={active}
                        onClick={() => updateClip(selectedClip.id, { transition: tr })}
                        className={tlPillClass(active ? "active" : undefined)}
                      >
                        {TRANSITION_LABELS[tr]}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Audio Tracks Section (Voice / Music / SFX) */}
        <section className="flex flex-col gap-2 px-3.5 py-2.5 border-b border-border" aria-label="音轨混音区">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-meta font-semibold text-fg">
              <Music2 size={14} className="text-accent" />
              <span>音轨（配音 / 配乐 / 音效）</span>
            </div>
            {unaddedAudioNodes.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-caption text-faint">可加入音轨：</span>
                {unaddedAudioNodes.map(({ node, kind }) => (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => addAudioNodeTrack(node, kind)}
                    className="inline-flex items-center gap-1 rounded-md border border-dashed border-border-strong bg-bg px-2 py-0.5 text-caption text-fg hover:border-accent hover:text-accent"
                  >
                    <Plus size={11} />
                    {node.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {draft.audioTracks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-bg/40 px-4 py-3 text-center text-meta text-faint">
              暂无音轨，可在画布添加配音、原创配乐或音效节点并接入合成节点
            </div>
          ) : (
            <div className="space-y-1.5">
              {draft.audioTracks.map((track) => {
                const meta = AUDIO_KIND_META[track.kind];
                const gainPct = Math.round(track.gain * 100);
                const TrackIcon =
                  track.kind === "voice" ? Mic : track.kind === "music" ? Music2 : Waves;

                return (
                  <div
                    key={track.id}
                    data-audio-track-id={track.id}
                    className={`flex flex-wrap items-center gap-2 px-2.5 py-[7px] rounded-lg border border-border bg-bg ${track.muted ? "opacity-60" : ""}`}
                  >
                    <span
                      className={`inline-flex items-center gap-1 px-[7px] py-0.5 rounded-full text-caption font-semibold ${meta.toneClass}`}
                    >
                      <TrackIcon size={11} />
                      {meta.label}
                    </span>

                    <span className="min-w-[90px] max-w-[160px] truncate text-meta font-medium text-fg">
                      {track.label}
                    </span>

                    <label className="flex items-center gap-1 text-caption text-muted">
                      <span>起点</span>
                      <input
                        type="number"
                        aria-label={`${track.label} 起始时间`}
                        min={0}
                        step={0.1}
                        value={track.startSec}
                        onChange={(e) =>
                          updateAudioTrack(track.id, {
                            startSec: Math.max(0, round2(Number(e.target.value) || 0)),
                          })
                        }
                        className="w-14 h-6 px-1.5 rounded-sm border border-border-strong bg-surface text-fg font-mono text-caption outline-none focus:border-accent"
                      />
                      <span>s</span>
                    </label>

                    <div className="flex flex-1 items-center gap-2 min-w-[120px]">
                      <input
                        type="range"
                        aria-label={`${track.label} 音量增益`}
                        min={0}
                        max={200}
                        step={5}
                        value={gainPct}
                        onChange={(e) =>
                          updateAudioTrack(track.id, {
                            gain: round2((Number(e.target.value) || 0) / 100),
                          })
                        }
                        className="h-1 accent-accent cursor-pointer flex-1"
                      />
                      <span className="w-[40px] text-right font-mono text-caption text-muted">
                        {gainPct}%
                      </span>
                    </div>

                    <button
                      type="button"
                      aria-pressed={Boolean(track.muted)}
                      aria-label={`静音 ${track.label}`}
                      onClick={() => updateAudioTrack(track.id, { muted: !track.muted })}
                      className={tlPillClass(track.muted ? "danger" : undefined)}
                    >
                      {track.muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                      <span>{track.muted ? "已静音" : "静音"}</span>
                    </button>

                    {track.kind !== "voice" && (
                      <button
                        type="button"
                        aria-pressed={Boolean(track.ducking)}
                        aria-label={`${track.label} 人声自动闪避`}
                        onClick={() => updateAudioTrack(track.id, { ducking: !track.ducking })}
                        className={tlPillClass(track.ducking ? "active" : undefined)}
                        title="有旁白人声时自动压低背景音量"
                      >
                        <Sparkles size={11} />
                        <span>闪避{track.ducking ? "开" : "关"}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => removeAudioTrack(track.id)}
                      aria-label={`移除音轨 ${track.label}`}
                      className={`${TL_MINI_BTN} hover:text-danger`}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Export Control Bar */}
        <footer
          className="mt-auto flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 border-t border-border bg-elevated"
          aria-label="成片导出控制条"
        >
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1">
              <span className="text-meta text-muted mr-1">分辨率</span>
              {(
                [
                  ["1080p", "1080p"],
                  ["720p", "720p"],
                  ["vertical", "竖屏 9:16"],
                ] as const
              ).map(([res, label]) => {
                const active = draft.resolution === res;
                return (
                  <button
                    key={res}
                    type="button"
                    aria-pressed={active}
                    onClick={() => updateDraft((prev) => ({ ...prev, resolution: res }))}
                    className={tlPillClass(active ? "active" : undefined)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1">
              <span className="text-meta text-muted mr-1">字幕</span>
              {(
                [
                  ["burn", "画面内嵌字幕"],
                  ["srt", "独立字幕文件 (.srt)"],
                  ["none", "无字幕"],
                ] as const
              ).map(([sub, label]) => {
                const active = draft.subtitles === sub;
                return (
                  <button
                    key={sub}
                    type="button"
                    aria-pressed={active}
                    onClick={() => updateDraft((prev) => ({ ...prev, subtitles: sub }))}
                    className={tlPillClass(active ? "active" : undefined)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            <span className="font-mono text-meta font-medium text-fg">
              总时长 {formatDuration(totalDurationSec)}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-full border border-border-strong bg-surface px-3.5 py-1.5 text-meta font-semibold text-fg hover:bg-hover disabled:opacity-50"
            >
              <Save size={13} />
              <span>{saving ? "保存中…" : "保存剪辑"}</span>
            </button>

            <button
              type="button"
              disabled={isComposing || draft.clips.length === 0}
              onClick={() => void handleExport()}
              className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-meta font-semibold text-accent-fg shadow-soft hover:opacity-95 disabled:opacity-45"
            >
              {isComposing ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <Clapperboard size={13} />
              )}
              <span>{isComposing ? "合成导出中…" : "合成导出成片"}</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
