// OCV5-1378 Unified 3-Zone Media Studio Workflow Shell:
// Top minimal bar (Workflow Canvas / Timeline Cut / Provider Health / Run / Export) +
// Center DAG WorkflowCanvas or editable StudioTimelineEditor +
// Right collapsible Live Director Copilot with 6 bidirectional Studio Intelligent UI cards.

import { useConfirm } from "../ui/ConfirmDialog";
import {
  Activity,
  AlertCircle,
  Clapperboard,
  Download,
  Film,
  LayoutGrid,
  MessageSquare,
  Moon,
  MoreHorizontal,
  PanelRightOpen,
  Play,
  RefreshCw,
  Settings2,
  Sparkles,
  Sun,
  WifiOff,
  Workflow,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useViewportClass } from "../../hooks/useMdViewport";
import { type StudioContainerChatHandle, useStudioContainerChat } from "../../hooks/useStudioContainerChat";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import { useStudioWorkflow } from "../../hooks/useStudioWorkflow";
import { useDeveloperMode } from "../../lib/developerMode";
import {
  StudioApiError,
  studioApi,
  studioErrorText,
  UPLOAD_AUDIO_TYPES,
  UPLOAD_IMAGE_TYPES,
} from "../../lib/studio/api";
import {
  type DirectorEngineMode,
  type DirectorEnginePreference,
  resolveDirectorEngineMode,
} from "../../lib/studio/containerContext";
import { directorInProgress } from "../../lib/studio/directorMessages";
import { buildStoryboardWorkflowPatch, saveWorkflowProposal } from "../../lib/studio/storyboardExpand";
import type {
  StudioAssetBindPayload,
  StudioIuiActions,
  StudioStoryboardExpandShot,
  StudioWorkflowPatchPayload,
} from "../../lib/studio/iuiContext";
import type { StudioPage, StudioRoute } from "../../lib/studio/path";
import type {
  ExportResolution,
  ExportSubtitles,
  ProviderInfo,
  ProvidersView,
  StudioProject,
  StudioProjectView,
} from "../../lib/studio/types";
import { isActiveNode, legacyStoryboardCopies, needsRun } from "../../lib/studio/workflowProposal";
import type { WorkflowGraphView, WorkflowNode as StudioWorkflowNode } from "../../lib/studio/workflowTypes";
import type { AuthSession, User } from "../../lib/types";
import { domainViews, viewSlot } from "../../hooks/domainViews";
import { StudioIuiContext } from "../../lib/studio/iuiContext";
import { cacheDraft, readDraft } from "./directorDraft";
import { resolveNodeTakes } from "../../lib/studio/workflowMedia";
import { layoutKey } from "./StudioCanvasLayout";
import { StudioContainerDirector } from "./StudioContainerDirector";
import { useDirectorFiles } from "./StudioDirectorAttachments";
import { StudioDirectorLive, type StudioDirectorLiveProps } from "./StudioDirectorLive";
import { BriefPage } from "./pages/Brief";
import { FinalPage } from "./pages/Final";
import { StudioTimelineEditor } from "./workflow/StudioTimelineEditor";
import { WorkflowCanvas, type WorkflowFocusRequest } from "./workflow/WorkflowCanvas";

const StudioTakeCompareBlock = viewSlot(async () => (await domainViews().studioCards()).StudioTakeCompareBlock);

const SWS_DOT_TONE: Record<string, string> = {
  ok: "bg-success",
  warn: "bg-warning",
  muted: "bg-muted",
};
const SWS_MODE_BTN =
  "inline-flex items-center gap-[5px] px-2.5 py-[5px] border-0 rounded-md bg-transparent text-muted text-body font-medium cursor-pointer whitespace-nowrap aria-[pressed=true]:bg-surface aria-[pressed=true]:text-fg aria-[pressed=true]:shadow-soft";
const SWS_OUTLINE_BTN =
  "inline-flex items-center gap-[5px] h-[30px] px-2.5 rounded-md border border-border bg-surface text-fg text-meta font-medium cursor-pointer whitespace-nowrap hover:bg-hover";
const SWS_ICON_BTN =
  "inline-flex items-center justify-center size-[30px] rounded-md border-0 bg-transparent text-muted cursor-pointer no-underline hover:bg-hover hover:text-fg";

export interface StudioWorkflowShellProps {
  auth: AuthSession;
  user?: User | null;
  laneReady?: boolean;
  onRefreshBalance?: () => void;
  onOpenChatSession?: (sessionId: string) => void;
  projectId: string;
  view: StudioProjectView;
  page: StudioPage;
  providers: ProvidersView;
  dark: boolean;
  onCycleTheme: () => void;
  navigate: (route: StudioRoute, replace?: boolean) => void;
  onBackToChat?: (event?: ReactMouseEvent<HTMLAnchorElement>) => void;
  onEdit: () => void;
  onProject: (project: StudioProject) => void;
  onWorkflowSync?: (patch: Partial<WorkflowGraphView>) => void;
  pollDegraded?: boolean;
  pollError?: unknown;
  onRetryPoll?: () => void;
  reload: () => Promise<void>;
  refresh: () => void;
  onSwitchLegacy: () => void;
}

function nextId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

const KIND_LABELS: Record<string, string> = {
  image: "生图",
  video: "生视频",
  voice: "配音",
  music: "配乐",
};

const NODE_KIND_BATCH_LABEL: Record<string, string> = {
  gen_image: "生图",
  gen_video: "生视频",
  gen_tts: "配音",
  gen_music: "配乐",
  gen_sfx: "音效",
  proc_upscale: "画质增强",
  proc_extract_frame: "抽帧",
  proc_stt: "字幕识别",
  qa_inspect: "视觉质检",
  compose_cut: "成片合成",
};

// 只跳过确定免费的节点。AI 超分、视觉质检和未识别的节点可能扣费。
function mayCharge(node: StudioWorkflowNode): boolean {
  switch (node.kind) {
    case "source_prompt":
    case "source_asset":
    case "source_music":
    case "compare_select":
    case "proc_extract_frame":
    case "proc_stt":
    case "compose_cut":
      return false;
    case "gen_tts":
      return node.config.channel !== "edge";
    case "gen_sfx":
      return node.config.mode !== "ambient";
    default:
      return true;
  }
}

function providerStatusLabel(p: ProviderInfo, developerMode: boolean): string {
  if (p.state === "ready") return "在线";
  if (p.reason === "NOT_ALLOWED_FOR_USER" || p.reason === "FLOW_NOT_ENABLED") return "未开通/无权限";
  if (p.reason === "BRIDGE_OFFLINE" || p.reason === "FLOW_BRIDGE_OFFLINE" || p.reason === "FLOW_BRIDGE_LOST") {
    return developerMode ? "桥接离线" : "服务暂时离线";
  }
  if (p.state === "offline") return "离线";
  if (p.state === "disabled") return "已停用";
  return "未配置";
}

function ProviderHealthPopover({
  providers,
  open,
  developerMode,
  onToggle,
  onClose,
}: {
  providers: ProvidersView;
  open: boolean;
  developerMode: boolean;
  onToggle: () => void;
  onClose: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  const readyKindsCount = providers.kinds.filter((k) => k.state === "ready").length;
  const kindsSummary = `可用媒体类别 ${readyKindsCount}/${providers.kinds.length}`;
  const allProviders = providers.kinds.flatMap((k) => k.providers);
  const readyProvidersCount = allProviders.filter((p) => p.state === "ready").length;
  const offlineCount =
    providers.kinds.filter((k) => k.state === "offline").length +
    allProviders.filter((p) => p.state === "offline").length;
  const hasLimited =
    allProviders.some((p) => p.state !== "ready") ||
    providers.creative?.upscale === false ||
    (providers.creative?.sfx === false && !providers.creative.sound);
  const tone = offlineCount > 0 ? "warn" : readyKindsCount > 0 ? "ok" : "muted";
  const creativeItems = providers.creative
    ? [
        { label: "画质超分", ready: Boolean(providers.creative.upscale) },
        { label: "AI 音效", ready: Boolean(providers.creative.sfx || providers.creative.sound) },
        ...(providers.creative.sound ? [{ label: "OpenAI Sound", ready: true }] : []),
        {
          label: "原创配乐",
          ready: Boolean(providers.creative.apiMusicReady || providers.creative.subscriptionMusic || providers.creative.sound),
        },
      ]
    : [];

  return (
    <div className="relative" ref={wrapRef}>
      <button
        type="button"
        className="max-[900px]:hidden inline-flex items-center gap-1.5 h-[30px] px-2.5 rounded-md border border-border bg-surface text-fg text-meta cursor-pointer whitespace-nowrap hover:bg-hover"
        data-tone={tone}
        aria-expanded={open}
        onClick={onToggle}
        title={
          allProviders.length > 0
            ? `${kindsSummary} · 通道在线 ${readyProvidersCount}/${allProviders.length}${hasLimited ? "（含未开通/受限项）" : ""}，不代表空闲窗口数`
            : `${kindsSummary}，不代表空闲窗口数`
        }
      >
        <Activity size={14} />
        <span className={`size-[7px] rounded-full shrink-0 ${SWS_DOT_TONE[tone] ?? "bg-muted"}`} data-tone={tone} />
        <span>
          {developerMode ? "模型池" : "服务通道"} {readyKindsCount}/{providers.kinds.length}
        </span>
      </button>
      {open && (
        <ProviderHealthDialog
          providers={providers}
          kindsSummary={kindsSummary}
          readyProvidersCount={readyProvidersCount}
          totalProvidersCount={allProviders.length}
          developerMode={developerMode}
          creativeItems={creativeItems}
          onClose={onClose}
        />
      )}
    </div>
  );
}

function ProviderHealthDialog({
  providers,
  kindsSummary,
  readyProvidersCount,
  totalProvidersCount,
  developerMode,
  creativeItems,
  onClose,
}: {
  providers: ProvidersView;
  kindsSummary: string;
  readyProvidersCount: number;
  totalProvidersCount: number;
  developerMode: boolean;
  creativeItems: Array<{ label: string; ready: boolean }>;
  onClose: () => void;
}) {
  return (
    <div
      className="absolute top-[calc(100%+6px)] right-0 w-[min(420px,calc(100vw-24px))] px-3.5 py-3 rounded-lg border border-border bg-surface shadow-float z-[var(--z-popover-portal)]"
      role="dialog"
      aria-label="模型通道状态"
    >
      <div className="flex items-center justify-between gap-2 mb-2.5 text-body">
        <div className="flex items-center gap-2 min-w-0">
          <strong>{kindsSummary}</strong>
          {totalProvidersCount > 0 && (
            <span className="text-caption text-muted whitespace-nowrap tabular-nums">
              {readyProvidersCount}/{totalProvidersCount} 通道在线
            </span>
          )}
        </div>
        <button
          type="button"
          className="border-0 bg-transparent text-muted cursor-pointer hover:text-fg shrink-0"
          onClick={onClose}
          aria-label="关闭模型状态"
        >
          <X size={14} />
        </button>
      </div>
      <p className="mb-2.5 text-caption text-muted">
        每人最多同时生图 3 张、生成视频 3 条。在线不代表窗口空闲，通道忙时任务会排队。
      </p>
      <ul className="list-none m-0 p-0 flex flex-col gap-2 text-meta">
        {providers.kinds.map((k) => {
          const rowTone = k.state === "ready" ? "ok" : k.state === "offline" ? "warn" : "muted";
          return (
            <li key={k.kind} className="flex items-start gap-2">
              <span
                className={`size-[7px] rounded-full shrink-0 mt-[6px] ${SWS_DOT_TONE[rowTone]}`}
                data-tone={rowTone}
              />
              <b className="whitespace-nowrap shrink-0 min-w-[44px]">{KIND_LABELS[k.kind] ?? k.kind}</b>
              <span className="text-muted text-meta leading-[1.45] break-words min-w-0 flex-1">
                {k.providers.length
                  ? k.providers.map((p) => `${p.label}(${providerStatusLabel(p, developerMode)})`).join(" · ")
                  : "未配置"}
              </span>
            </li>
          );
        })}
      </ul>
      {creativeItems.length > 0 && (
        <div className="mt-2.5 pt-2 border-t border-border flex flex-wrap items-center gap-1.5 text-caption text-muted">
          <span className="whitespace-nowrap font-medium text-fg">扩展能力：</span>
          {creativeItems.map((item) => (
            <span
              key={item.label}
              className={`px-1.5 py-0.5 rounded-sm whitespace-nowrap ${
                item.ready ? "bg-success-soft text-success" : "bg-hover text-muted"
              }`}
            >
              {item.label}({item.ready ? "可用" : "未开通"})
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function ProjectTitleRenameRow({
  auth,
  project,
  onProject,
  onReload,
  onToast,
}: {
  auth: AuthSession;
  project: StudioProject;
  onProject: (p: StudioProject) => void;
  onReload: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const [titleDraft, setTitleDraft] = useState(project.title);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setTitleDraft(project.title);
  }, [project.title]);

  const trimmed = titleDraft.trim();
  const dirty = trimmed !== (project.title || "").trim();

  const submit = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      const updated = await studioApi.updateProject(auth, project.id, project.rev, {
        title: trimmed,
      });
      onProject(updated);
      onToast("项目名称已更新");
    } catch (err) {
      onToast(studioErrorText(err));
      if (err instanceof StudioApiError && err.code === "STUDIO_REV_CONFLICT") {
        await onReload();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="flex items-center gap-2 mb-4 pb-3 border-b border-border"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label htmlFor="sws-project-title" className="text-meta font-medium text-muted whitespace-nowrap">
        项目名称
      </label>
      <input
        id="sws-project-title"
        type="text"
        maxLength={120}
        className="flex-1 min-w-0 h-8 px-2.5 rounded-md border border-border-strong bg-bg text-fg text-body outline-none focus:border-accent"
        placeholder="未命名工作流"
        value={titleDraft}
        onChange={(e) => setTitleDraft(e.target.value)}
      />
      <button
        type="submit"
        className={SWS_OUTLINE_BTN}
        disabled={!dirty || saving}
      >
        {saving ? "保存中…" : "重命名"}
      </button>
    </form>
  );
}

export function StudioWorkflowShell(props: StudioWorkflowShellProps) {
  if (!props.user) {
    return <StudioWorkflowShellBody {...props} containerChat={null} />;
  }
  return <StudioWorkflowShellWithContainer {...props} user={props.user} />;
}

function StudioWorkflowShellWithContainer(
  props: StudioWorkflowShellProps & { user: User },
) {
  const containerChat = useStudioContainerChat({
    auth: props.auth,
    user: props.user,
    laneReady: props.laneReady ?? true,
    enabled: true,
    project: props.view.project,
    onProject: props.onProject,
    onRefreshBalance: props.onRefreshBalance,
  });
  return <StudioWorkflowShellBody {...props} containerChat={containerChat} />;
}

function StudioWorkflowShellBody(
  props: StudioWorkflowShellProps & { containerChat: StudioContainerChatHandle | null },
) {
  const [confirm, confirmEl] = useConfirm();
  const [developerMode] = useDeveloperMode();
  const {
    auth,
    containerChat,
    onOpenChatSession,
    projectId,
    view,
    page,
    providers,
    navigate,
    onBackToChat,
    refresh,
    reload,
    onProject,
    onWorkflowSync,
    pollDegraded,
    pollError,
    onRetryPoll,
    onEdit,
    dark,
    onCycleTheme,
    onSwitchLegacy,
  } = props;
  const { project } = view;
  const size = useViewportClass();
  const compact = size === "compact" || size === "medium";

  const wf = useStudioWorkflow(auth, projectId, view, refresh, onWorkflowSync);
  const directorFiles = useDirectorFiles(auth, projectId, refresh);
  const containerEnabled = Boolean(containerChat);
  const [preferredDirectorMode, setPreferredDirectorMode] =
    useState<DirectorEnginePreference>("auto");
  const activeDirectorMode = containerChat
    ? resolveDirectorEngineMode({
        preferredMode: preferredDirectorMode,
        containerEnabled: true,
        gateKind: containerChat.gate.phase.kind,
      })
    : "master";

  const [mode, setMode] = useState<"workflow" | "timeline">(() =>
    page === "timeline" ? "timeline" : "workflow",
  );
  const [overlay, setOverlay] = useState<"settings" | "export" | null>(() =>
    page === "brief" ? "settings" : page === "final" ? "export" : null,
  );
  const [healthOpen, setHealthOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [showDraftCopies, setShowDraftCopies] = useState(false);
  const [startingBatch, setStartingBatch] = useState(false);
  const [directorOpen, setDirectorOpen] = useState(!compact);
  const [directorWidth, setDirectorWidth] = useState<number>(() =>
    typeof window !== "undefined" && window.innerWidth <= 1200 ? 340 : 390,
  );
  const [timelineDirty, setTimelineDirty] = useState(false);
  const [timelineTarget, setTimelineTarget] = useState<string>();
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [focusReq, setFocusReq] = useState<WorkflowFocusRequest | null>(null);
  const [directorFocusSeq, setDirectorFocusSeq] = useState(0);
  const draftStore = useRef<StudioDirectorLiveProps["draftRef"] | null>(null);
  if (!draftStore.current) {
    const scope = layoutKey(auth.snapshot().token, projectId);
    const key = scope ? scope + ":workflow-director-text" : null;
    const current = readDraft(key, 8000);
    draftStore.current = { key, current, restored: !!current };
  }
  const directorDraft = draftStore.current;
  const [compareNodeId, setCompareNodeId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: "info" | "success" | "error" } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const directorRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const prevCompactRef = useRef(compact);

  const guardTimelineLeave = useUnsavedChangesGuard(mode === "timeline" && timelineDirty, confirm, {
    title: "放弃未保存的剪辑？",
    body: "当前时间轴剪辑尚未保存，离开后将丢失本次修改。",
    confirmText: "放弃并离开",
    cancelText: "继续编辑",
  });

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    },
    [],
  );

  // Sync mode/overlay whenever route `page` changes (deep-links, back/forward navigation).
  useEffect(() => {
    if (page === "timeline") {
      setMode("timeline");
      setOverlay(null);
    } else if (page === "brief") {
      setOverlay("settings");
    } else if (page === "final") {
      setOverlay("export");
    } else if (page === "board") {
      setMode("workflow");
      setOverlay(null);
    }
  }, [page]);

  // Collapse director drawer automatically when entering compact/mobile viewport.
  useEffect(() => {
    if (compact && !prevCompactRef.current) {
      setDirectorOpen(false);
    }
    prevCompactRef.current = compact;
  }, [compact]);

  // Escape closes any open modal, popover, or narrow-screen menu.
  useEffect(() => {
    if (!overlay && !compareNodeId && !moreMenuOpen && !(compact && directorOpen)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (compareNodeId) {
        setCompareNodeId(null);
      } else if (overlay) {
        setOverlay(null);
        navigate(
          { kind: "project", id: projectId, page: mode === "timeline" ? "timeline" : "board" },
          true,
        );
      } else if (moreMenuOpen) {
        setMoreMenuOpen(false);
      } else if (compact) {
        setDirectorOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [overlay, compareNodeId, moreMenuOpen, mode, navigate, projectId, compact, directorOpen]);

  // Outside click closes narrow-screen "更多" dropdown.
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [moreMenuOpen]);

  const switchMode = useCallback(
    async (nextMode: "workflow" | "timeline", leaveConfirmed = false) => {
      if (nextMode === mode) return true;
      if (mode === "timeline" && timelineDirty && !leaveConfirmed && !(await confirm({
        title: "放弃未保存的剪辑？",
        body: "返回工作流画布会丢失本次未保存的时间轴修改。",
        confirmText: "放弃并返回",
        danger: true,
      }))) return false;
      setMode(nextMode);
      if (nextMode === "workflow") setTimelineDirty(false);
      navigate(
        { kind: "project", id: projectId, page: nextMode === "timeline" ? "timeline" : "board" },
        true,
      );
      return true;
    },
    [mode, timelineDirty, navigate, projectId, confirm],
  );

  const toggleOverlay = useCallback(
    (next: "settings" | "export" | null) => {
      setOverlay(next);
      const targetPage: StudioPage =
        next === "settings"
          ? "brief"
          : next === "export"
            ? "final"
            : mode === "timeline"
              ? "timeline"
              : "board";
      navigate({ kind: "project", id: projectId, page: targetPage }, true);
    },
    [mode, navigate, projectId],
  );

  const showToast = useCallback((msg: string, tone: "info" | "success" | "error" = "info") => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    setToast({ msg, tone });
    const ms = tone === "error" ? 6500 : 3500;
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, ms);
  }, []);

  const handleActionError = useCallback(
    (err: unknown) => {
      showToast(studioErrorText(err), "error");
    },
    [showToast],
  );

  const allTemplates = useMemo(
    () => [...wf.templates.builtins, ...wf.templates.mine],
    [wf.templates],
  );

  const { hidden: copies, results } = useMemo(
    () => legacyStoryboardCopies(wf.nodes, wf.edges, view.takes),
    [wf.nodes, wf.edges, view.takes],
  );
  const hideCopies = !showDraftCopies && copies.size > 0;
  const canvasNodes = useMemo(() => hideCopies ? wf.nodes.filter(n => !copies.has(n.id)) : wf.nodes,
    [copies, hideCopies, wf.nodes]);
  const canvasEdges = useMemo(() => hideCopies
    ? wf.edges.filter(e => !copies.has(e.sourceNodeId) && !copies.has(e.targetNodeId)) : wf.edges,
    [copies, hideCopies, wf.edges]);
  const directing =
    activeDirectorMode === "container" && containerChat
      ? containerChat.sending
      : wf.streaming || directorInProgress(wf.directorTurns);
  const dirtyNodes = wf.nodes.filter(n => needsRun(n) && !copies.has(n.id));
  const dirtyIds = dirtyNodes.map(n => n.id);
  const dirtyCount = dirtyIds.length;
  const activeCount = wf.nodes.filter(isActiveNode).length;
  const queuedCount = wf.nodes.filter(n => n.status === "queued").length;
  const runningCount = activeCount - queuedCount;
  const activeLabel = runningCount && queuedCount
    ? `运行 ${runningCount} · 等待 ${queuedCount}`
    : queuedCount ? `等待中 (${queuedCount})` : `运行中 (${runningCount})`;
  const runPending = async () => {
    if (startingBatch || activeCount || !dirtyCount || directing) return;
    const paidCount = dirtyNodes.filter(mayCharge).length;
    if (paidCount > 0) {
      const counts = new Map<string, number>();
      for (const n of dirtyNodes) {
        const label = NODE_KIND_BATCH_LABEL[n.kind] ?? "处理";
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
      const breakdown = [...counts.entries()].map(([k, v]) => `${k} ${v} 个`).join("、");
      const ok = await confirm({
        title: copies.size
          ? `运行其他 ${dirtyCount} 个待更新节点？`
          : `确认运行 ${dirtyCount} 个待更新节点？`,
        body: `本次将按顺序运行：${breakdown}。其中 ${paidCount} 个节点可能消耗积分，按实际调用计费。已完成节点不会重做${copies.size ? "，重复草稿也会跳过" : ""}。`,
        confirmText: "确认运行",
        cancelText: "取消",
      });
      if (ok !== true) return;
    }
    setStartingBatch(true);
    try {
      // Never pass an empty scope; it means the whole project on the server.
      await wf.runNodes("dirty", dirtyIds, true);
    } catch (err) {
      handleActionError(err);
    } finally {
      setStartingBatch(false);
    }
  };

  const focusNodes = useCallback(
    async (nodeIds: string[], reveal = true) => {
      if (!nodeIds.length) return;
      if (mode !== "workflow" && !(await switchMode("workflow"))) return;
      if (nodeIds.some(id => copies.has(id))) setShowDraftCopies(true);
      setSelectedNodeIds(nodeIds);
      setFocusReq(prev => ({ nodeIds, seq: (prev?.seq ?? 0) + 1 }));
      if (compact && reveal) setDirectorOpen(false);
    },
    [mode, switchMode, compact, copies],
  );
  const focusNode = useCallback((id: string) => focusNodes([id]), [focusNodes]);

  const handleUploadAsset = useCallback(
    async (file: File) => {
      try {
        const asset = await studioApi.uploadAsset(auth, projectId, file, [
          ...UPLOAD_IMAGE_TYPES,
          ...UPLOAD_AUDIO_TYPES,
        ]);
        refresh();
        const isAudio = file.type.startsWith("audio/");
        const nodeId = nextId();
        await wf.patchGraph({
          upsertNodes: [
            {
              id: nodeId,
              kind: "source_asset",
              label: asset.name || file.name,
              position: { x: 80, y: 120 + wf.nodes.length * 44 },
              config: {
                assetId: asset.id,
                blobSha: asset.blobSha ?? "",
                mediaKind: isAudio ? "audio" : "image",
                name: asset.name || file.name,
              },
            },
          ],
        });
        focusNode(nodeId);
        showToast(`已上传素材并创建节点「${asset.name || file.name}」`, "success");
      } catch (err) {
        showToast(`上传失败：${studioErrorText(err)}`, "error");
      }
    },
    [auth, projectId, refresh, wf, focusNode, showToast],
  );

  const applyWorkflowPatchAction = useCallback(
    async (patch: StudioWorkflowPatchPayload) => {
      try {
        const saved = await saveWorkflowProposal(patch, wf.nodes, wf.edges, wf.patchGraph);
        focusNodes(saved.nodeIds, false);
        return saved;
      } catch (err) {
        // Includes a lost PATCH acknowledgement. Reconcile before offering another write.
        refresh();
        throw err;
      }
    },
    [wf, focusNodes, refresh],
  );

  const expandStoryboardAction = useCallback(
    async (input: {
      title?: string;
      aspect?: string;
      shots: StudioStoryboardExpandShot[];
      proposalKey?: string;
    }) =>
      applyWorkflowPatchAction(
        buildStoryboardWorkflowPatch({
          title: input.title,
          aspect: input.aspect,
          defaultAspect: project.aspect,
          shots: input.shots,
          proposalKey: input.proposalKey,
        }),
      ),
    [project.aspect, applyWorkflowPatchAction],
  );

  const bindAssetAction = useCallback(
    async (payload: StudioAssetBindPayload) => {
      if (payload.kind === "voice" && payload.targetNodeId) {
        await wf.patchGraph({
          upsertNodes: [
            {
              id: payload.targetNodeId,
              config: { voiceId: payload.voiceId ?? payload.id, voice: payload.name },
            },
          ],
        });
        focusNode(payload.targetNodeId);
        return;
      }
      const newId = nextId();
      const target = payload.targetNodeId
        ? wf.nodes.find((n) => n.id === payload.targetNodeId)
        : undefined;
      const isMusic = payload.kind === "music";
      const outPort = isMusic || payload.kind === "audio" ? "audio" : "image";
      const targetPort = payload.targetPort ?? outPort;
      await wf.patchGraph({
        upsertNodes: [
          {
            id: newId,
            kind: isMusic ? "source_music" : "source_asset",
            label: payload.name,
            position: target
              ? { x: Math.max(20, target.position.x - 340), y: target.position.y }
              : { x: 60, y: 100 + wf.nodes.length * 40 },
            config: isMusic
              ? {
                  providerId: payload.providerId ?? "music-catalog",
                  trackId: payload.trackId ?? payload.id,
                  title: payload.name,
                  blobSha: payload.blobSha ?? "",
                }
              : {
                  assetId: payload.id,
                  blobSha: payload.blobSha ?? "",
                  mediaKind: payload.kind === "audio" ? "audio" : "image",
                  name: payload.name,
                },
          },
        ],
        ...(target
          ? {
              upsertEdges: [
                {
                  sourceNodeId: newId,
                  sourcePort: outPort,
                  targetNodeId: target.id,
                  targetPort,
                },
              ],
            }
          : {}),
      });
      focusNode(newId);
    },
    [wf, focusNode],
  );

  const studioIui = useMemo<StudioIuiActions>(
    () => ({
      auth,
      projectId,
      view,
      providers,
      nodes: wf.nodes,
      edges: wf.edges,
      focusNode,
      focusNodes,
      actionsPending: directing || project.status === "canceled",
      applyWorkflowPatch: applyWorkflowPatchAction,
      updateNodeParams: async (nodeId, configPatch, runAfter) => {
        await wf.patchGraph({ upsertNodes: [{ id: nodeId, config: configPatch }] });
        if (runAfter) await wf.runNodes("single", [nodeId]);
      },
      runNodes: async (runMode, nodeIds) => {
        try {
          await wf.runNodes(runMode, nodeIds, runMode === "dirty" && !!nodeIds?.length);
        } catch (err) {
          refresh();
          throw err;
        }
      },
      selectTake: async (nodeId, takeId) => {
        await wf.selectTake(nodeId, takeId);
      },
      expandStoryboardToWorkflow: expandStoryboardAction,
      bindAsset: bindAssetAction,
    }),
    [
      auth,
      projectId,
      view,
      providers,
      wf,
      directing,
      project.status,
      refresh,
      focusNode,
      focusNodes,
      applyWorkflowPatchAction,
      expandStoryboardAction,
      bindAssetAction,
    ],
  );

  const compareNode = compareNodeId ? wf.nodes.find((n) => n.id === compareNodeId) : null;
  const compareTakes = useMemo(() => {
    if (!compareNode) return [];
    return resolveNodeTakes(compareNode, view.takes)
      .filter(t => t.status === "succeeded" && t.blobSha)
      .sort((a, b) => b.version - a.version)
      .slice(0, 4)
      .map((t) => ({
        takeId: t.id,
        version: t.version,
        label: `v${t.version} · ${t.model || t.provider}`,
        model: t.model || t.provider,
        blobSha: t.blobSha ?? undefined,
        mediaKind: (compareNode.kind === "gen_video" || compareNode.kind === "compose_cut"
          ? "video"
          : compareNode.kind === "gen_tts" || compareNode.kind === "gen_music" || compareNode.kind === "gen_sfx"
            ? "audio"
            : "image") as "image" | "video" | "audio",
        recommended: t.id === compareNode.activeTakeId,
      }));
  }, [compareNode, view.takes]);

  const handleResizePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const right = directorRef.current?.getBoundingClientRect().right;
    if (right) setDirectorWidth(Math.min(560, Math.max(320, Math.round(right - e.clientX))));
  };

  return (
    <div
      className="flex flex-col h-full w-full min-h-0 bg-bg text-fg"
      data-testid="studio-workspace"
      data-mode={mode}
      style={{ "--sws-director-w": `${directorWidth}px` } as CSSProperties}
    >
      {confirmEl}
      <header className="min-h-12 pt-[env(safe-area-inset-top,0px)] px-3 max-[900px]:px-2 border-b border-border bg-surface flex items-center justify-between gap-2 max-[900px]:gap-1.5 shrink-0 z-20 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 shrink">
          <a
            href="/studio"
            className="inline-flex items-center gap-1.5 text-fg no-underline font-semibold text-section whitespace-nowrap shrink-0"
            aria-label="返回媒体工坊项目列表"
            onClick={(e) => {
              e.preventDefault();
              void guardTimelineLeave(() => {
                setTimelineDirty(false);
                navigate({ kind: "home" });
              });
            }}
          >
            <Clapperboard size={19} />
            <span className="max-[640px]:hidden">媒体工坊</span>
          </a>
          <span className="text-muted max-[640px]:hidden">/</span>
          <button
            type="button"
            className="inline-flex items-center gap-[5px] border-0 bg-transparent text-fg text-body cursor-pointer px-1.5 py-1 rounded-md min-w-0 max-w-[220px] max-[900px]:max-w-[120px] max-[480px]:max-w-[84px] hover:bg-hover"
            onClick={() => toggleOverlay(overlay === "settings" ? null : "settings")}
            title="项目名称、需求与默认模型设置"
          >
            <strong className="truncate">{project.title || "未命名工作流"}</strong>
            <Settings2 size={14} className="shrink-0 max-[480px]:hidden" />
          </button>
        </div>

        <nav className="inline-flex items-center gap-0.5 p-[3px] rounded-lg bg-hover shrink-0" aria-label="工作台视图模式">
          <button
            type="button"
            className={`${SWS_MODE_BTN} max-[640px]:px-2 max-[640px]:text-meta`}
            aria-pressed={mode === "workflow"}
            onClick={() => switchMode("workflow")}
          >
            <Workflow size={15} className="shrink-0" />
            <span className="max-[520px]:hidden">工作流画布</span>
            <span className="hidden max-[520px]:inline">画布</span>
          </button>
          <button
            type="button"
            className={`${SWS_MODE_BTN} max-[640px]:px-2 max-[640px]:text-meta`}
            aria-pressed={mode === "timeline"}
            onClick={() => {
              setTimelineTarget(selectedNodeIds.length === 1 ? selectedNodeIds[0] : undefined);
              switchMode("timeline");
            }}
          >
            <Film size={15} className="shrink-0" />
            <span className="max-[520px]:hidden">时间轴精剪</span>
            <span className="hidden max-[520px]:inline">时间轴</span>
          </button>
          {view.shots.length > 0 && (
            <button
              type="button"
              className={`${SWS_MODE_BTN} opacity-80 hover:opacity-100 hover:text-fg max-[900px]:hidden`}
              onClick={onSwitchLegacy}
              title="切换到旧版分镜看板视图"
            >
              <LayoutGrid size={14} />
              <span>分镜看板</span>
            </button>
          )}
        </nav>

        <div className="flex items-center gap-1.5 min-w-0 shrink-0">
          <div className="flex items-center gap-2">
            <ProviderHealthPopover
              providers={providers}
              open={healthOpen}
              developerMode={developerMode}
              onToggle={() => setHealthOpen((v) => !v)}
              onClose={() => setHealthOpen(false)}
            />
          </div>
          <button
            type="button"
            className="inline-flex items-center gap-[5px] h-[30px] px-3 max-[640px]:px-2 rounded-md border-0 bg-accent text-accent-fg text-meta font-semibold cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-default shrink-0"
            disabled={!dirtyCount || activeCount > 0 || startingBatch || directing || project.status === "canceled" || project.status === "paused"}
            onClick={() => void runPending()}
            title={activeCount > 0 ? activeLabel : copies.size ? "按依赖顺序运行待更新节点，跳过已完成分镜的重复草稿" : "按依赖顺序运行全部待更新或未生成的节点"}
          >
            <Play size={14} className="shrink-0" />
            <span className="max-[520px]:hidden">
              {wf.nodes.length === 0
                ? "暂无可运行节点"
                : activeCount > 0
                  ? activeLabel
                  : dirtyCount > 0
                    ? `运行待更新 (${dirtyCount})`
                    : "全部就绪"}
            </span>
            <span className="hidden max-[520px]:inline">
              {wf.nodes.length === 0
                ? "空"
                : activeCount > 0
                  ? runningCount ? `运行${runningCount}` : `等待${queuedCount}`
                  : dirtyCount > 0
                    ? `运行(${dirtyCount})`
                    : "就绪"}
            </span>
          </button>
          <button
            type="button"
            className={`${SWS_OUTLINE_BTN} max-[900px]:hidden`}
            onClick={() => toggleOverlay(overlay === "export" ? null : "export")}
            title="查看与导出最终成片"
          >
            <Download size={14} />
            <span>导出</span>
          </button>
          <a
            href="/"
            onClick={(e) => {
              if (mode === "timeline" && timelineDirty) {
                e.preventDefault();
                void guardTimelineLeave(() => {
                  setTimelineDirty(false);
                  if (onBackToChat) onBackToChat();
                  else window.location.assign("/");
                });
                return;
              }
              onBackToChat?.(e);
            }}
            className={`${SWS_ICON_BTN} max-[900px]:hidden`}
            title="返回对话"
            aria-label="返回对话"
          >
            <MessageSquare size={16} />
          </a>
          <button
            type="button"
            className={`${SWS_ICON_BTN} max-[900px]:hidden`}
            onClick={onCycleTheme}
            title={dark ? "切换至浅色主题" : "切换至深色主题"}
            aria-label="切换主题"
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          {!directorOpen && (
            <button
              type="button"
              className={`${SWS_OUTLINE_BTN} max-[640px]:px-2`}
              onClick={() => setDirectorOpen(true)}
              aria-label="展开导演副驾驶"
            >
              <Sparkles size={14} className="shrink-0" />
              <span className="max-[420px]:hidden">导演助手</span>
              <PanelRightOpen size={14} className="max-[640px]:hidden" />
            </button>
          )}
          <div className="relative hidden max-[900px]:block" ref={moreMenuRef}>
            <button
              type="button"
              className={SWS_ICON_BTN}
              aria-label="更多操作"
              aria-expanded={moreMenuOpen}
              onClick={() => setMoreMenuOpen((v) => !v)}
            >
              <MoreHorizontal size={16} />
            </button>
            {moreMenuOpen && (
              <div
                className="absolute right-0 top-[calc(100%+6px)] w-48 py-1.5 rounded-lg border border-border bg-surface shadow-float z-[var(--z-popover-portal)] flex flex-col"
                role="menu"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="flex items-center gap-2 px-3 py-2 text-left text-meta text-fg bg-transparent border-0 cursor-pointer hover:bg-hover"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setHealthOpen(true);
                  }}
                >
                  <Activity size={14} /> {developerMode ? "模型池状态" : "服务通道状态"}（
                  {providers.kinds.filter((k) => k.state === "ready").length}/{providers.kinds.length}）
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="flex items-center gap-2 px-3 py-2 text-left text-meta text-fg bg-transparent border-0 cursor-pointer hover:bg-hover"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    toggleOverlay("settings");
                  }}
                >
                  <Settings2 size={14} /> 项目设置与重命名
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="flex items-center gap-2 px-3 py-2 text-left text-meta text-fg bg-transparent border-0 cursor-pointer hover:bg-hover"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    toggleOverlay("export");
                  }}
                >
                  <Download size={14} /> 导出成片与费用
                </button>
                {view.shots.length > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    className="flex items-center gap-2 px-3 py-2 text-left text-meta text-fg bg-transparent border-0 cursor-pointer hover:bg-hover"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onSwitchLegacy();
                    }}
                  >
                    <LayoutGrid size={14} /> 旧版分镜看板
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="flex items-center gap-2 px-3 py-2 text-left text-meta text-fg bg-transparent border-0 cursor-pointer hover:bg-hover"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onCycleTheme();
                  }}
                >
                  {dark ? <Sun size={14} /> : <Moon size={14} />}
                  {dark ? "切换浅色主题" : "切换深色主题"}
                </button>
                <a
                  href="/"
                  role="menuitem"
                  onClick={(e) => {
                    setMoreMenuOpen(false);
                    if (mode === "timeline" && timelineDirty) {
                      e.preventDefault();
                      void guardTimelineLeave(() => {
                        setTimelineDirty(false);
                        if (onBackToChat) onBackToChat();
                        else window.location.assign("/");
                      });
                      return;
                    }
                    onBackToChat?.(e);
                  }}
                  className="flex items-center gap-2 px-3 py-2 text-left text-meta text-fg no-underline hover:bg-hover"
                >
                  <MessageSquare size={14} /> 返回对话
                </a>
              </div>
            )}
          </div>
        </div>
      </header>

      {copies.size > 0 && mode === "workflow" && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1.5 text-meta text-muted">
          <span>{hideCopies ? "已收起" : "已显示"} {copies.size} 个重复草稿节点，批量运行会跳过。</span>
          <div className="flex shrink-0 flex-wrap justify-end gap-3 max-md:flex-col max-md:gap-1">
            {dirtyCount > 0 && (
              <button type="button" className="text-accent hover:underline" onClick={() => focusNodes(dirtyIds)}>
                查看待更新 ({dirtyCount})
              </button>
            )}
            <button type="button" className="text-accent hover:underline" onClick={() => focusNodes(results)}>
              定位成片组
            </button>
            <button type="button" className="text-accent hover:underline" aria-expanded={!hideCopies}
              onClick={() => {
                if (hideCopies) focusNodes([...copies]);
                else {
                  setShowDraftCopies(false);
                  setSelectedNodeIds(prev => prev.filter(id => !copies.has(id)));
                  setFocusReq(prev => ({ nodeIds: results, seq: (prev?.seq ?? 0) + 1 }));
                }
              }}>
              {hideCopies ? "查看草稿" : "收起草稿"}
            </button>
          </div>
        </div>
      )}

      {pollDegraded && (
        <div
          className="px-3 py-1.5 border-b border-warning/30 bg-warning-soft text-warning text-meta flex items-center justify-between gap-2 shrink-0"
          role="alert"
          data-testid="studio-poll-degraded"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
            <WifiOff size={14} className="shrink-0" />
            <span className="truncate">
              状态同步连续失败（{studioErrorText(pollError)}），已降低轮询频率等待恢复
            </span>
          </span>
          {onRetryPoll && (
            <button
              type="button"
              className="inline-flex items-center gap-1 h-6 px-2.5 rounded-md border border-warning/40 bg-surface text-fg text-caption font-medium cursor-pointer whitespace-nowrap hover:bg-hover shrink-0"
              onClick={onRetryPoll}
            >
              <RefreshCw size={12} /> 立即重连
            </button>
          )}
        </div>
      )}

      <div className="flex-1 min-h-0 flex relative">
        <main className="flex-1 min-w-0 min-h-0 relative flex">
          {mode === "workflow" ? (
            <div className="flex-1 min-w-0 min-h-0 flex" data-testid="studio-canvas">
              <WorkflowCanvas
                auth={auth}
                view={view}
                providers={providers}
                nodes={canvasNodes}
                edges={canvasEdges}
                templates={allTemplates}
                selectedNodeIds={selectedNodeIds}
                directorFocusNodeIds={wf.directorFocusNodeIds}
                directorPreview={wf.directorPreview}
                focusRequest={focusReq}
                initialFocusIds={hideCopies ? results : undefined}
                onSelectNodes={setSelectedNodeIds}
                onPatchGraph={wf.patchGraph}
                onRunNodes={wf.runNodes}
                onSelectTake={wf.selectTake}
                onApplyTemplate={wf.applyTemplate}
                onSaveTemplate={wf.saveTemplate}
                onDeleteTemplate={wf.deleteTemplate}
                onUploadAsset={handleUploadAsset}
                onAskDirector={({ nodeId, prompt }) => {
                  if (nodeId) setSelectedNodeIds([nodeId]);
                  setDirectorOpen(true);
                  setDirectorFocusSeq((s) => s + 1);
                  if (prompt) {
                    directorDraft.current += (directorDraft.current ? "\n" : "") + prompt;
                    cacheDraft(directorDraft.key, directorDraft.current);
                  }
                }}
                onOpenTimeline={id => {
                  setTimelineTarget(id);
                  switchMode("timeline");
                }}
                onOpenCompare={(nid) => setCompareNodeId(nid)}
                onError={handleActionError}
              />
            </div>
          ) : (
            <div className="flex-1 min-w-0 min-h-0 flex">
              <StudioTimelineEditor
                auth={auth}
                view={view}
                nodes={canvasNodes}
                edges={canvasEdges}
                preferredComposeId={timelineTarget}
                timeline={wf.timeline}
                onSaveTimeline={async (nextTimeline) => {
                  try {
                    await wf.patchGraph({ timeline: nextTimeline, autoStale: false });
                    setTimelineDirty(false);
                    showToast("时间轴剪辑已保存", "success");
                  } catch (err) {
                    handleActionError(err);
                    throw err;
                  }
                }}
                onExportCompose={async (composeNodeId, nextTimeline) => {
                  try {
                    if (nextTimeline) {
                      await wf.patchGraph({ timeline: nextTimeline, autoStale: false });
                      setTimelineDirty(false);
                    }
                    if (composeNodeId) {
                      await wf.runNodes("single", [composeNodeId]);
                      showToast("已启动多轨成片合成任务，离开页面仍会在后台继续", "success");
                    } else {
                      toggleOverlay("export");
                    }
                  } catch (err) {
                    handleActionError(err);
                    throw err;
                  }
                }}
                onFocusNode={focusNode}
                onBackToCanvas={() => switchMode("workflow", true)}
                onError={handleActionError}
                onDirtyChange={setTimelineDirty}
              />
            </div>
          )}

          {toast && <StudioShellToast toast={toast} onClose={() => setToast(null)} />}

          {overlay && (
            <StudioShellOverlayDialog
              overlay={overlay}
              auth={auth}
              project={project}
              view={view}
              providers={providers}
              wf={wf}
              onProject={onProject}
              onReload={reload}
              onRefresh={refresh}
              onToast={showToast}
              onDeleted={() => navigate({ kind: "home" }, true)}
              onEdit={onEdit}
              onClose={() => toggleOverlay(null)}
              onOpenTimeline={() => {
                toggleOverlay(null);
                void switchMode("timeline");
              }}
            />
          )}

          {compareNode && (
            <StudioCompareNodeDialog
              compareNode={compareNode}
              compareTakes={compareTakes}
              studioIui={studioIui}
              onClose={() => setCompareNodeId(null)}
            />
          )}
        </main>

        {directorOpen && (
          <StudioDirectorDrawer
            compact={compact}
            directorWidth={directorWidth}
            directorRef={directorRef}
            onAdjustWidth={(delta) => setDirectorWidth((w) => Math.min(560, Math.max(320, w + delta)))}
            onResizePointerMove={handleResizePointerMove}
            activeDirectorMode={activeDirectorMode}
            containerChat={containerChat}
            onSwitchToMaster={() => setPreferredDirectorMode("master")}
            onSwitchToContainer={
              containerEnabled && containerChat?.gate.access
                ? () => setPreferredDirectorMode("container")
                : undefined
            }
            legacyTurnCount={wf.directorTurns.length}
            onOpenChatSession={onOpenChatSession}
            view={view}
            providers={providers}
            nodes={canvasNodes}
            selectedNodeIds={selectedNodeIds}
            turns={wf.directorTurns}
            streaming={wf.streaming}
            streamError={wf.streamError}
            studioIui={studioIui}
            onSelectNodes={setSelectedNodeIds}
            onFocusNode={focusNode}
            preview={wf.directorPreview}
            files={directorFiles}
            onSend={wf.sendDirectorStream}
            onStop={wf.stopDirectorStream}
            onClose={() => setDirectorOpen(false)}
            onOpenSettings={() => toggleOverlay("settings")}
            focusSeq={directorFocusSeq}
            draftRef={directorDraft}
          />
        )}
      </div>
    </div>
  );
}

type StudioDirectorDrawerProps = StudioDirectorLiveProps & {
  compact: boolean;
  directorWidth: number;
  directorRef: React.RefObject<HTMLDivElement | null>;
  onAdjustWidth: (delta: number) => void;
  onResizePointerMove: React.PointerEventHandler<HTMLDivElement>;
  activeDirectorMode: DirectorEngineMode;
  containerChat: StudioContainerChatHandle | null;
  onSwitchToMaster: () => void;
  legacyTurnCount: number;
  onOpenChatSession?: (sessionId: string) => void;
};

function StudioDirectorDrawer({
  compact,
  directorWidth,
  directorRef,
  onAdjustWidth,
  onResizePointerMove,
  activeDirectorMode,
  containerChat,
  onSwitchToMaster,
  onSwitchToContainer,
  legacyTurnCount,
  onOpenChatSession,
  onClose,
  ...liveProps
}: StudioDirectorDrawerProps) {
  return (
    <>
      <div
        className="hidden max-lg:block fixed inset-0 bg-black/40 z-30"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        className="w-[var(--sws-director-w,390px)] lg:max-w-[min(42vw,560px)] shrink-0 min-h-0 relative flex [&>aside]:flex-1 [&>aside]:min-w-0 max-lg:fixed max-lg:inset-y-0 max-lg:right-0 max-lg:w-[min(420px,calc(100vw-24px))] max-lg:z-40 max-lg:shadow-float"
        ref={directorRef}
      >
        {!compact && (
          <div
            className="absolute -left-[3px] top-0 bottom-0 w-1.5 cursor-col-resize z-10"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整导演面板宽度"
            tabIndex={0}
            aria-valuemin={320}
            aria-valuemax={560}
            aria-valuenow={directorWidth}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              onAdjustWidth(event.key === "ArrowLeft" ? 20 : -20);
            }}
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={onResizePointerMove}
          />
        )}
        {activeDirectorMode === "container" && containerChat ? (
          <StudioContainerDirector
            view={liveProps.view}
            nodes={liveProps.nodes}
            selectedNodeIds={liveProps.selectedNodeIds}
            containerChat={containerChat}
            studioIui={liveProps.studioIui}
            onSelectNodes={liveProps.onSelectNodes}
            onFocusNode={liveProps.onFocusNode}
            onClose={onClose}
            onSwitchToMaster={onSwitchToMaster}
            legacyTurnCount={legacyTurnCount}
            onOpenChatSession={onOpenChatSession}
            focusSeq={liveProps.focusSeq}
          />
        ) : (
          <StudioDirectorLive
            {...liveProps}
            onClose={onClose}
            onSwitchToContainer={onSwitchToContainer}
          />
        )}
      </div>
    </>
  );
}

function StudioShellToast({
  toast,
  onClose,
}: {
  toast: { msg: string; tone: "info" | "success" | "error" };
  onClose: () => void;
}) {
  return (
    <div
      role={toast.tone === "error" ? "alert" : "status"}
      aria-live={toast.tone === "error" ? "assertive" : "polite"}
      data-testid="studio-shell-toast"
      data-tone={toast.tone}
      className={`absolute bottom-4 left-1/2 -translate-x-1/2 max-w-[min(520px,calc(100%-24px))] px-3.5 py-2 rounded-xl text-body font-medium shadow-float z-[var(--z-toast)] inline-flex items-center gap-2 ${
        toast.tone === "error"
          ? "oc-callout oc-callout-danger bg-elevated text-danger"
          : toast.tone === "success"
            ? "oc-callout oc-callout-success bg-elevated text-success"
            : "bg-fg text-bg"
      }`}
    >
      {toast.tone === "error" && <AlertCircle size={15} className="shrink-0" aria-hidden="true" />}
      <span className="min-w-0 break-words">{toast.msg}</span>
      <button
        type="button"
        aria-label="关闭提示"
        onClick={onClose}
        className="ml-1 inline-flex size-5 shrink-0 items-center justify-center rounded opacity-70 hover:opacity-100"
      >
        <X size={13} />
      </button>
    </div>
  );
}

async function recomposeWorkflowCut(
  wf: ReturnType<typeof useStudioWorkflow>,
  opts: { resolution: ExportResolution; subtitles: ExportSubtitles },
  onFallbackTimeline: () => void,
) {
  const composeNode = wf.nodes.find((n) => n.kind === "compose_cut");
  if (!composeNode) {
    onFallbackTimeline();
    return;
  }
  await wf.patchGraph({
    upsertNodes: [
      {
        id: composeNode.id,
        kind: composeNode.kind,
        label: composeNode.label,
        position: composeNode.position,
        config: { ...composeNode.config, resolution: opts.resolution, subtitles: opts.subtitles },
        groupId: composeNode.groupId,
      },
    ],
    timeline: { ...wf.timeline, resolution: opts.resolution, subtitles: opts.subtitles },
    autoStale: false,
  });
  await wf.runNodes("single", [composeNode.id]);
}

function StudioShellOverlayDialog({
  overlay,
  auth,
  project,
  view,
  providers,
  wf,
  onProject,
  onReload,
  onRefresh,
  onToast,
  onDeleted,
  onEdit,
  onClose,
  onOpenTimeline,
}: {
  overlay: "settings" | "export";
  auth: AuthSession;
  project: StudioProject;
  view: StudioProjectView;
  providers: ProvidersView;
  wf: ReturnType<typeof useStudioWorkflow>;
  onProject: (p: StudioProject) => void;
  onReload: () => Promise<void>;
  onRefresh: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
  onDeleted: () => void;
  onEdit: () => void;
  onClose: () => void;
  onOpenTimeline: () => void;
}) {
  return (
    <div
      className="fixed inset-0 bg-black/45 flex items-center justify-center z-[var(--z-modal)] p-5 max-[640px]:p-2.5"
      onClick={onClose}
    >
      <section
        className="w-[min(860px,100%)] max-h-[86vh] rounded-2xl border border-border bg-surface flex flex-col overflow-hidden shadow-float"
        role="dialog"
        aria-label={overlay === "settings" ? "项目设置" : "成片与导出"}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-border text-section shrink-0">
          <strong>{overlay === "settings" ? "项目需求与默认模型设置" : "成片与导出"}</strong>
          <button
            type="button"
            className="border-0 bg-transparent text-muted cursor-pointer hover:text-fg"
            onClick={onClose}
            aria-label="关闭弹窗"
          >
            <X size={16} />
          </button>
        </div>
        <div className="sw-main p-4 overflow-y-auto min-h-0 flex-1 [&_.st-brief-main]:p-4 [&_.st-brief-side]:border-l-0 [&_.st-brief-side]:border-t [&_.st-brief-side]:border-border [&_.st-final]:flex-col [&_.st-final]:overflow-y-auto [&_.st-final-main]:flex-none [&_.st-final-main]:overflow-visible [&_.st-final-main]:p-3.5 [&_.st-final-side]:w-auto [&_.st-final-side]:flex-none [&_.st-final-side]:border-l-0 [&_.st-final-side]:border-t [&_.st-final-side]:border-border [&_.st-final-side-body]:overflow-visible [&_.st-final-side-body]:p-3.5">
          {overlay === "settings" ? (
            <>
              <ProjectTitleRenameRow
                auth={auth}
                project={project}
                onProject={onProject}
                onReload={onReload}
                onToast={onToast}
              />
              <BriefPage
                auth={auth}
                view={view}
                providers={providers}
                onProject={onProject}
                onReload={onReload}
                onDeleted={onDeleted}
                onEdit={onEdit}
              />
            </>
          ) : (
            <FinalPage
              auth={auth}
              view={view}
              onOpenBoard={onClose}
              onReload={onRefresh}
              onRecomposeWorkflow={(opts) => recomposeWorkflowCut(wf, opts, onOpenTimeline)}
            />
          )}
        </div>
      </section>
    </div>
  );
}

function StudioCompareNodeDialog({
  compareNode,
  compareTakes,
  studioIui,
  onClose,
}: {
  compareNode: { id: string; label: string };
  compareTakes: Parameters<typeof StudioTakeCompareBlock>[0]["spec"]["takes"];
  studioIui: React.ContextType<typeof StudioIuiContext>;
  onClose: () => void;
}) {
  return (
    <div
      className="fixed inset-0 bg-black/45 flex items-center justify-center z-[var(--z-modal)] p-5"
      onClick={onClose}
    >
      <section
        className="w-[min(860px,100%)] max-h-[86vh] rounded-2xl border border-border bg-surface flex flex-col overflow-hidden shadow-float"
        role="dialog"
        aria-label={`对比候选版本 · ${compareNode.label}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-border text-section">
          <strong>候选版本对比 · {compareNode.label}</strong>
          <button
            type="button"
            className="border-0 bg-transparent text-muted cursor-pointer hover:text-fg"
            onClick={onClose}
            aria-label="关闭版本对比"
          >
            <X size={16} />
          </button>
        </div>
        <div className="p-4 overflow-y-auto min-h-0">
          <StudioIuiContext.Provider value={studioIui}>
            <StudioTakeCompareBlock
              spec={{
                type: "studio_take_compare",
                title: compareNode.label,
                nodeId: compareNode.id,
                nodeLabel: compareNode.label,
                takes: compareTakes,
              }}
              notes={[]}
              streaming={false}
            />
          </StudioIuiContext.Provider>
        </div>
      </section>
    </div>
  );
}
