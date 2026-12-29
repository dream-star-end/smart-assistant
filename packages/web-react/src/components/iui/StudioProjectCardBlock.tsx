// OCV5-1392 Lightweight, high-craft Studio Project Summary & Inline Media Card (`studio_project_card`).
// Zero new CSS: relies strictly on Tailwind v4 semantic utilities + existing iui.css classes,
// Frame, Segmented, Media, and StatusPill. Auto-hydrates live project state/outputs in normal chat.

import {
  ArrowUpRight,
  AudioLines,
  CheckCircle2,
  Download,
  Film,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Play,
  RotateCcw,
  Scissors,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { blobTicketUrl } from "../../hooks/useBlobUrl";
import { useSignedSrc } from "../../hooks/useSignedMedia";
import { needsSignedSrc } from "../../lib/chat/media";
import { studioErrorText } from "../../lib/studio/api";
import { workflowNodePercent, workflowResultUncertain } from "../../lib/studio/format";
import { isActiveNode, needsRun, legacyStoryboardCopies } from "../../lib/studio/workflowProposal";
import { finalFilms } from "../../lib/studio/final";
import { takeMediaKind } from "../../lib/studio/model";
import { studioHref } from "../../lib/studio/path";
import { ACTIVE_STATUSES, type StudioStatus, type StudioTake } from "../../lib/studio/types";
import type { SemanticTone } from "../../lib/ui/statusTone";
import { StatusPill } from "../ui/StatusPill";
import { GalleryLightbox } from "./GalleryLightbox";
import { useEffectiveStudioIui } from "./StudioChatBridge";
import { Frame, Media, Segmented } from "./shell";
import { studioWorkflowToMarkdown } from "./studioWorkflowMarkdown";
import type { StudioProjectCardOutput, StudioProjectCardSpec } from "./studioWorkflowSchema";

export type StudioProjectCardBlockProps = {
  spec: StudioProjectCardSpec;
  notes: string[];
  streaming: boolean;
  readOnly?: boolean;
  nested?: boolean;
};

const PROJECT_STATUS_META: Record<string, { label: string; tone: SemanticTone }> = {
  draft: { label: "草稿", tone: "idle" },
  planning: { label: "规划中", tone: "running" },
  running: { label: "生成中", tone: "running" },
  composing: { label: "合成中", tone: "running" },
  awaiting_user: { label: "待确认", tone: "attention" },
  paused: { label: "已暂停", tone: "attention" },
  done: { label: "已完成", tone: "done" },
  failed: { label: "生成失败", tone: "failed" },
  canceled: { label: "已取消", tone: "idle" },
};

function fmtDuration(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
}

function defaultOutputLabel(kind: StudioProjectCardOutput["kind"]): string {
  return kind === "video" ? "视频" : kind === "audio" ? "音频" : "图像";
}

function takeToOutput(take: StudioTake, label?: string): StudioProjectCardOutput {
  const kind = takeMediaKind(take);
  return {
    kind,
    label: label ?? (take.ownerKind === "final" ? "成片" : defaultOutputLabel(kind)),
    blobSha: take.blobSha ?? undefined,
    takeId: take.id,
    model: take.model || undefined,
    durationSec: take.durationMs ? Math.round((take.durationMs / 1000) * 10) / 10 : undefined,
    resolution: take.final?.variant?.resolution,
  };
}

type BlobLoadStatus = "idle" | "loading" | "ready" | "error";

function OutputRetryButton({ onRetry }: { onRetry?: () => void }) {
  if (!onRetry) return null;
  return (
    <button type="button" className="oc-iui-text-btn" onClick={onRetry}>
      <RotateCcw size={13} aria-hidden />
      重试
    </button>
  );
}

function OutputVideoStage({
  title,
  effectiveUrl,
  isLoading,
  isError,
  onMediaError,
  onRetry,
}: {
  title: string;
  effectiveUrl: string | null;
  isLoading: boolean;
  isError: boolean;
  onMediaError: () => void;
  onRetry?: () => void;
}) {
  if (effectiveUrl) {
    return (
      <div className="rounded-xl border border-border bg-bg overflow-hidden">
        <video
          controls
          playsInline
          preload="metadata"
          src={effectiveUrl}
          onError={onMediaError}
          className="block w-full max-h-[360px] object-contain"
          aria-label={title}
        />
      </div>
    );
  }
  return (
    <div className="aspect-video rounded-xl border border-border bg-hover flex flex-col items-center justify-center gap-2 text-muted">
      {isLoading ? <Loader2 size={22} className="animate-spin" aria-hidden /> : <Film size={22} aria-hidden />}
      <span className="text-meta">
        {isLoading ? "正在加载视频预览…" : isError ? "视频预览加载失败" : `${title}（预览暂不可用）`}
      </span>
      {isError && <OutputRetryButton onRetry={onRetry} />}
    </div>
  );
}

function OutputAudioStage({
  title,
  metaParts,
  effectiveUrl,
  isLoading,
  isError,
  onMediaError,
  onRetry,
}: {
  title: string;
  metaParts: (string | undefined)[];
  effectiveUrl: string | null;
  isLoading: boolean;
  isError: boolean;
  onMediaError: () => void;
  onRetry?: () => void;
}) {
  return (
    <div className="p-3 rounded-xl border border-border bg-surface flex flex-col gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <span className="size-8 rounded-lg bg-hover text-muted flex items-center justify-center shrink-0">
          <AudioLines size={16} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-section font-semibold text-fg truncate">{title}</div>
          {metaParts.length > 0 && <div className="text-caption text-faint truncate">{metaParts.join(" · ")}</div>}
        </div>
      </div>
      {effectiveUrl ? (
        <audio
          controls
          preload="metadata"
          src={effectiveUrl}
          onError={onMediaError}
          className="w-full"
          aria-label={title}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-meta text-muted">
          <span>{isLoading ? "正在加载音频…" : isError ? "音频预览加载失败" : "音频预览暂不可用"}</span>
          {isError && <OutputRetryButton onRetry={onRetry} />}
        </div>
      )}
    </div>
  );
}

function OutputImageStage({
  output,
  title,
  effectiveUrl,
  isLoading,
  isError,
  readOnly,
  onOpenLightbox,
  onImageError,
  onRetry,
}: {
  output: StudioProjectCardOutput;
  title: string;
  effectiveUrl: string | null;
  isLoading: boolean;
  isError: boolean;
  readOnly?: boolean;
  onOpenLightbox: () => void;
  onImageError: () => void;
  onRetry?: () => void;
}) {
  return (
    <div className="relative rounded-xl border border-border bg-hover overflow-hidden group">
      {effectiveUrl ? (
        <>
          <button
            type="button"
            className="block w-full p-0 border-0 bg-transparent cursor-zoom-in text-left"
            aria-label={`放大查看 ${title}`}
            onClick={onOpenLightbox}
          >
            <img
              src={effectiveUrl}
              alt={title}
              loading="lazy"
              decoding="async"
              onError={onImageError}
              className="block w-full max-h-[360px] object-contain bg-bg"
            />
          </button>
          <button
            type="button"
            aria-label={`全屏预览 ${title}`}
            onClick={onOpenLightbox}
            className="oc-iui-icon-btn absolute top-2 right-2 bg-surface/90 border border-border"
          >
            <Maximize2 size={14} aria-hidden />
          </button>
        </>
      ) : !isLoading && !isError && output.src && !readOnly ? (
        <Media src={output.src} alt={title} className="w-full aspect-video" fallbackText={title} />
      ) : (
        <div className="aspect-video flex flex-col items-center justify-center gap-2 text-muted">
          {isLoading ? <Loader2 size={22} className="animate-spin" aria-hidden /> : <ImageIcon size={22} aria-hidden />}
          <span className="text-meta">
            {isLoading ? "正在加载图像…" : isError ? "图像预览加载失败" : `${title}（预览暂不可用）`}
          </span>
          {isError && <OutputRetryButton onRetry={onRetry} />}
        </div>
      )}
    </div>
  );
}

function OutputMediaStage({
  output,
  resolvedUrl,
  blobStatus,
  onRetryBlob,
  onSignedError,
  readOnly,
}: {
  output: StudioProjectCardOutput;
  resolvedUrl: string | null;
  blobStatus: BlobLoadStatus;
  onRetryBlob?: () => void;
  onSignedError: () => void;
  readOnly?: boolean;
}) {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [mediaLoadError, setMediaLoadError] = useState(false);
  const mediaKey = `${resolvedUrl ?? ""}:${output.blobSha ?? ""}:${output.src ?? ""}`;
  const prevMediaKeyRef = useRef(mediaKey);
  if (prevMediaKeyRef.current !== mediaKey) {
    prevMediaKeyRef.current = mediaKey;
    if (mediaLoadError) setMediaLoadError(false);
  }

  const title = output.label ?? defaultOutputLabel(output.kind);
  const metaParts = [
    output.resolution,
    output.durationSec !== undefined ? fmtDuration(output.durationSec) : undefined,
    output.model,
  ].filter(Boolean);
  const isLoading = blobStatus === "loading";
  const isError = blobStatus === "error" || mediaLoadError;
  const effectiveUrl = mediaLoadError ? null : resolvedUrl;
  const handleRetry = onRetryBlob
    ? () => {
        setMediaLoadError(false);
        onRetryBlob();
      }
    : undefined;

  return (
    <div className="flex flex-col gap-2 min-w-0">
      {output.kind === "video" ? (
        <OutputVideoStage
          title={title}
          effectiveUrl={effectiveUrl}
          isLoading={isLoading}
          isError={isError}
          onMediaError={() => setMediaLoadError(true)}
          onRetry={handleRetry}
        />
      ) : output.kind === "audio" ? (
        <OutputAudioStage
          title={title}
          metaParts={metaParts}
          effectiveUrl={effectiveUrl}
          isLoading={isLoading}
          isError={isError}
          onMediaError={() => setMediaLoadError(true)}
          onRetry={handleRetry}
        />
      ) : (
        <OutputImageStage
          output={output}
          title={title}
          effectiveUrl={effectiveUrl}
          isLoading={isLoading}
          isError={isError}
          readOnly={readOnly}
          onOpenLightbox={() => setLightboxOpen(true)}
          onImageError={() => {
            onSignedError();
            setMediaLoadError(true);
          }}
          onRetry={handleRetry}
        />
      )}

      {output.kind !== "audio" && metaParts.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-faint px-0.5">
          <span className="truncate font-medium text-muted">{title}</span>
          <span className="truncate tabular-nums">{metaParts.join(" · ")}</span>
        </div>
      )}

      {lightboxOpen && effectiveUrl && (
        <GalleryLightbox
          images={[{ src: effectiveUrl, caption: metaParts.length > 0 ? `${title} · ${metaParts.join(" · ")}` : title }]}
          index={0}
          title={title}
          ariaLabel={title}
          onClose={() => setLightboxOpen(false)}
          onChange={() => {}}
        />
      )}
    </div>
  );
}

function collectProjectCardOutputs(
  liveView: ReturnType<typeof useEffectiveStudioIui>["view"],
  specOutputs: StudioProjectCardOutput[],
): StudioProjectCardOutput[] {
  const merged: StudioProjectCardOutput[] = [];
  const seenSha = new Set<string>();
  const seenTake = new Set<string>();
  const pushUnique = (item: StudioProjectCardOutput) => {
    if (item.blobSha && seenSha.has(item.blobSha)) return;
    if (item.takeId && seenTake.has(item.takeId)) return;
    if (item.blobSha) seenSha.add(item.blobSha);
    if (item.takeId) seenTake.add(item.takeId);
    merged.push(item);
  };

  if (liveView) {
    const films = finalFilms(liveView);
    if (films[0]) pushUnique(takeToOutput(films[0], "成片"));
  }
  for (const out of specOutputs) pushUnique(out);

  if (liveView && merged.length === 0) {
    const takeById = new Map(liveView.takes.map((t) => [t.id, t]));
    for (const node of liveView.workflow?.nodes ?? []) {
      if (!node.activeTakeId) continue;
      const t = takeById.get(node.activeTakeId);
      if (t && t.status === "succeeded" && t.blobSha) pushUnique(takeToOutput(t, node.label));
    }
    if (merged.length === 0) {
      for (const t of liveView.takes) {
        if (t.status === "succeeded" && t.blobSha) pushUnique(takeToOutput(t));
        if (merged.length >= 4) break;
      }
    }
  }
  return merged;
}

type StudioProjectActionBarProps = {
  activeMediaUrl: string | null;
  downloadName: string;
  readOnly?: boolean;
  streaming: boolean;
  showExportBtn: boolean;
  showRunDirtyBtn: boolean;
  canNavigateStudio: boolean;
  effectiveProjectId: string | null | undefined;
  allowOpenCanvas: boolean;
  allowOpenTimeline: boolean;
  busyAction: "export" | "run" | null;
  onExport: () => void;
  onRunDirty: () => void;
};

function StudioProjectActionBar(p: StudioProjectActionBarProps) {
  return (
    <div className="flex flex-wrap items-center gap-2 pt-0.5">
      {p.activeMediaUrl && !p.readOnly && !p.streaming && (
        <a
          href={p.activeMediaUrl}
          download={p.downloadName}
          target="_blank"
          rel="noreferrer"
          className="oc-iui-btn no-underline"
        >
          <Download size={14} aria-hidden />
          下载成品
        </a>
      )}

      {p.showExportBtn && (
        <button type="button" className="oc-iui-btn" disabled={p.busyAction !== null} onClick={p.onExport}>
          {p.busyAction === "export" ? (
            <Loader2 size={14} className="animate-spin" aria-hidden />
          ) : (
            <Film size={14} aria-hidden />
          )}
          {p.busyAction === "export" ? "导出中…" : "导出 1080p 成片"}
        </button>
      )}

      {p.showRunDirtyBtn && (
        <button type="button" className="oc-iui-btn" disabled={p.busyAction !== null} onClick={p.onRunDirty}>
          {p.busyAction === "run" ? (
            <Loader2 size={14} className="animate-spin" aria-hidden />
          ) : (
            <Play size={14} aria-hidden />
          )}
          {p.busyAction === "run" ? "启动中…" : "继续运行待生成节点"}
        </button>
      )}

      {p.canNavigateStudio && p.effectiveProjectId && p.allowOpenCanvas && (
        <a
          href={studioHref({ kind: "project", id: p.effectiveProjectId, page: "board" })}
          target="_blank"
          rel="noreferrer"
          className="oc-iui-btn is-primary no-underline"
        >
          在媒体工坊打开
          <ArrowUpRight size={14} aria-hidden />
        </a>
      )}

      {p.canNavigateStudio && p.effectiveProjectId && p.allowOpenTimeline && (
        <a
          href={studioHref({ kind: "project", id: p.effectiveProjectId, page: "timeline" })}
          target="_blank"
          rel="noreferrer"
          className="oc-iui-btn no-underline"
        >
          <Scissors size={14} aria-hidden />
          时间轴精剪
          <ArrowUpRight size={13} aria-hidden />
        </a>
      )}
    </div>
  );
}

export function StudioProjectCardBlock({
  spec,
  notes,
  streaming,
  readOnly,
  nested,
}: StudioProjectCardBlockProps) {
  const bridge = useEffectiveStudioIui(spec.projectId, { readOnly, streaming });
  const liveView = bridge.view;
  const liveProject = liveView?.project;
  const effectiveProjectId = bridge.projectId;

  const [activeIdx, setActiveIdx] = useState(0);
  const [blobState, setBlobState] = useState<{ sha: string; status: BlobLoadStatus; url: string | null }>({
    sha: "",
    status: "idle",
    url: null,
  });
  const [blobRetryTick, setBlobRetryTick] = useState(0);
  const [busyAction, setBusyAction] = useState<"export" | "run" | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const outputs = useMemo(
    () => collectProjectCardOutputs(liveView, spec.outputs),
    [liveView, spec.outputs],
  );

  const safeIdx = outputs.length > 0 ? Math.min(activeIdx, outputs.length - 1) : 0;
  const activeOutput = outputs[safeIdx] ?? null;

  const canUseBlob = Boolean(!readOnly && !streaming && bridge.auth && activeOutput?.blobSha);
  const signInput =
    !canUseBlob && activeOutput?.src && (!readOnly || !needsSignedSrc(activeOutput.src))
      ? activeOutput.src
      : undefined;
  const signed = useSignedSrc(signInput);
  const activeSha = activeOutput?.blobSha ?? "";

  useEffect(() => {
    if (!canUseBlob || !bridge.auth || !activeSha) {
      setBlobState({ sha: "", status: "idle", url: null });
      return;
    }
    let alive = true;
    setBlobState({ sha: activeSha, status: "loading", url: null });
    blobTicketUrl(bridge.auth, activeSha)
      .then((url) => {
        if (alive) setBlobState({ sha: activeSha, status: "ready", url });
      })
      .catch(() => {
        if (alive) setBlobState({ sha: activeSha, status: "error", url: null });
      });
    return () => {
      alive = false;
    };
  }, [canUseBlob, bridge.auth, activeSha, blobRetryTick]);

  const effectiveBlobStatus: BlobLoadStatus = !canUseBlob
    ? "idle"
    : blobState.sha === activeSha
      ? blobState.status
      : "loading";
  const activeMediaUrl = canUseBlob
    ? blobState.sha === activeSha
      ? blobState.url
      : null
    : signed.url;

  const tabLabels = useMemo(() => {
    const counts = new Map<string, number>();
    return outputs.map((o) => {
      const base = o.label ?? defaultOutputLabel(o.kind);
      const n = (counts.get(base) ?? 0) + 1;
      counts.set(base, n);
      return n > 1 ? `${base} ${n}` : base;
    });
  }, [outputs]);

  const nodes = useMemo(() => {
    if (!liveView?.workflow) return [];
    const { nodes, edges } = liveView.workflow;
    const { hidden: copies } = legacyStoryboardCopies(nodes, edges, liveView.takes);
    return copies.size ? nodes.filter(n => !copies.has(n.id)) : nodes;
  }, [liveView]);
  const doneNodes = nodes.filter(n => n.status === "succeeded" && !n.stale).length;
  const activeNode = nodes.find(n => n.status === "running") ?? nodes.find(isActiveNode);
  const dirtyNodes = nodes.filter(needsRun);
  const overallPct =
    nodes.length > 0
      ? Math.round(nodes.reduce((sum, n) => sum + workflowNodePercent(n), 0) / nodes.length)
      : 0;

  const rawStatus = (liveProject?.status ?? spec.status ?? (outputs.length > 0 ? "done" : "draft")).toLowerCase();
  const statusInfo = PROJECT_STATUS_META[rawStatus] ?? { label: spec.status ?? "进行中", tone: "idle" as SemanticTone };
  const statusLabel = activeNode && (rawStatus === "draft" || rawStatus === "running")
    ? activeNode.status === "queued" ? "排队中" : "运行中"
    : statusInfo.label;
  const isRunning = ACTIVE_STATUSES.has(rawStatus as StudioStatus) || !!activeNode;

  const title = spec.title ?? (liveProject?.title || "媒体工坊作品");
  const aspect = liveProject?.aspect ?? spec.aspect;
  const durationSec = spec.durationSec ?? (liveProject?.targetSec || undefined);
  const shotCount = spec.shotCount ?? (liveView && liveView.shots.length > 0 ? liveView.shots.length : undefined);
  const nodeCount = nodes.length > 0 ? nodes.length : spec.nodeCount;
  const creditsUsed =
    liveProject && Number(liveProject.spentCredits) > 0
      ? Number(liveProject.spentCredits)
      : spec.creditsUsed;

  const hasExplicitActions = Array.isArray(spec.actions) && spec.actions.length > 0;
  const allowAction = (name: "open_canvas" | "open_timeline" | "export" | "run_dirty") =>
    !hasExplicitActions || spec.actions!.includes(name);

  const canWrite = !readOnly && !streaming && Boolean(effectiveProjectId) && !bridge.unavailableNote && !bridge.actions?.actionsPending;
  const canNavigateStudio = !readOnly && !streaming && Boolean(effectiveProjectId) && (bridge.inStudio || Boolean(bridge.auth));

  const showExportBtn =
    canWrite &&
    Boolean(bridge.requestExport) &&
    allowAction("export") &&
    (hasExplicitActions || rawStatus === "done" || outputs.some((o) => o.kind === "video"));

  const showRunDirtyBtn =
    canWrite &&
    Boolean(bridge.actions) &&
    allowAction("run_dirty") &&
    !isRunning && rawStatus !== "paused" && rawStatus !== "canceled" &&
    dirtyNodes.length > 0 && !dirtyNodes.some(n => workflowResultUncertain(n.lastError));

  const handleExport = async () => {
    if (!bridge.requestExport || busyAction) return;
    setBusyAction("export");
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await bridge.requestExport({ resolution: "1080p", subtitles: "burn" });
      setActionNotice("reused" in res ? "已有最新 1080p 成片可直接下载" : "已加入 1080p 成片导出队列");
    } catch (err) {
      setActionError(studioErrorText(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunDirty = async () => {
    if (!bridge.actions || busyAction || !showRunDirtyBtn) return;
    setBusyAction("run");
    setActionError(null);
    setActionNotice(null);
    try {
      await bridge.actions.runNodes("dirty", dirtyNodes.map(n => n.id));
      setActionNotice("已启动待生成节点");
    } catch (err) {
      setActionError(studioErrorText(err));
    } finally {
      setBusyAction(null);
    }
  };

  const downloadName = activeOutput
    ? `${title.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 48) || "studio-output"}.${
        activeOutput.kind === "video" ? "mp4" : activeOutput.kind === "audio" ? "mp3" : "png"
      }`
    : "studio-output";

  return (
    <Frame
      kind="studio_project_card"
      title={title}
      subtitle={spec.subtitle}
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() => studioWorkflowToMarkdown(spec)}
      actions={
        <StatusPill
          variant="pill"
          tone={isRunning ? "running" : statusInfo.tone}
          mark={isRunning ? "ring" : "dot"}
          label={statusLabel}
        />
      }
    >
      <div className="px-3.5 pt-1.5 pb-3.5 flex flex-col gap-3 min-w-0">
        {(aspect || durationSec !== undefined || shotCount !== undefined || nodeCount !== undefined || creditsUsed !== undefined) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {aspect && <span className="oc-iui-chip tabular-nums">{aspect}</span>}
            {durationSec !== undefined && <span className="oc-iui-chip tabular-nums">{fmtDuration(durationSec)}</span>}
            {shotCount !== undefined && <span className="oc-iui-chip tabular-nums">{shotCount} 镜</span>}
            {nodeCount !== undefined && <span className="oc-iui-chip tabular-nums">{nodeCount} 节点</span>}
            {creditsUsed !== undefined && <span className="oc-iui-chip tabular-nums">已用 {creditsUsed} 积分</span>}
          </div>
        )}

        {spec.summary && <p className="text-body text-muted">{spec.summary}</p>}

        {isRunning && (
          <div className="p-2.5 rounded-xl border border-border bg-hover flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-meta">
              <span className="text-muted truncate">
                {activeNode
                  ? `${activeNode.status === "queued" ? "等待执行" : "正在处理"}：${activeNode.label}${activeNode.progressLabel ? ` · ${activeNode.progressLabel}` : ""}`
                  : "媒体工坊正在制作中，完成后自动展示成品"}
              </span>
              {nodes.length > 0 && (
                <span className="font-semibold text-fg tabular-nums shrink-0">
                  {doneNodes}/{nodes.length} · {overallPct}%
                </span>
              )}
            </div>
            {nodes.length > 0 && (
              <div
                className="h-1.5 rounded-full bg-[var(--iui-track)] overflow-hidden"
                role="progressbar"
                aria-label="项目制作进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={overallPct}
              >
                <span
                  className="block h-full rounded-full bg-accent transition-[width] duration-200 ease-out motion-reduce:transition-none"
                  style={{ width: `${overallPct}%` }}
                />
              </div>
            )}
          </div>
        )}

        {outputs.length > 1 && (
          <div className="overflow-x-auto">
            <Segmented
              items={tabLabels}
              value={safeIdx}
              onChange={setActiveIdx}
              label="切换作品产物"
              className="is-compact"
            />
          </div>
        )}

        {activeOutput ? (
          <OutputMediaStage
            output={activeOutput}
            resolvedUrl={activeMediaUrl}
            blobStatus={effectiveBlobStatus}
            onRetryBlob={canUseBlob ? () => setBlobRetryTick((n) => n + 1) : signed.onError}
            onSignedError={signed.onError}
            readOnly={readOnly}
          />
        ) : !isRunning ? (
          <div className="p-4 rounded-xl border border-border bg-hover text-center text-meta text-muted">
            {bridge.loading ? "正在同步项目状态与产物…" : "暂无已生成的媒体产物，可在媒体工坊继续制作。"}
          </div>
        ) : null}

        {bridge.unavailableNote && (
          <div className="text-meta text-muted">{bridge.unavailableNote}</div>
        )}

        {actionError && (
          <div className="px-2.5 py-[7px] rounded-md border oc-callout-danger text-danger text-meta" role="alert">
            {actionError}
          </div>
        )}

        {actionNotice && (
          <div className="flex items-center gap-1.5 text-meta text-success">
            <CheckCircle2 size={14} aria-hidden />
            <span>{actionNotice}</span>
          </div>
        )}

        {(activeMediaUrl || showExportBtn || showRunDirtyBtn || canNavigateStudio) && (
          <StudioProjectActionBar
            activeMediaUrl={activeMediaUrl}
            downloadName={downloadName}
            readOnly={readOnly}
            streaming={streaming}
            showExportBtn={showExportBtn}
            showRunDirtyBtn={showRunDirtyBtn}
            canNavigateStudio={canNavigateStudio}
            effectiveProjectId={effectiveProjectId}
            allowOpenCanvas={allowAction("open_canvas")}
            allowOpenTimeline={allowAction("open_timeline")}
            busyAction={busyAction}
            onExport={() => void handleExport()}
            onRunDirty={() => void handleRunDirty()}
          />
        )}
      </div>
    </Frame>
  );
}
