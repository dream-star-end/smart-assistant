// OCV5-1378 Unified 3-Zone Media Studio Workflow Shell:
// Top minimal bar (Workflow Canvas / Timeline Cut / Provider Health / Run / Export) +
// Center DAG WorkflowCanvas or editable StudioTimelineEditor +
// Right collapsible Live Director Copilot with 6 bidirectional Studio Intelligent UI cards.

import {
  Activity,
  Clapperboard,
  Download,
  Film,
  LayoutGrid,
  MessageSquare,
  Moon,
  PanelRightOpen,
  Play,
  Settings2,
  Sparkles,
  Sun,
  Workflow,
  X,
} from "lucide-react";
import { type CSSProperties, type PointerEvent, useCallback, useMemo, useRef, useState } from "react";
import { useViewportClass } from "../../hooks/useMdViewport";
import { useStudioWorkflow } from "../../hooks/useStudioWorkflow";
import { studioApi, studioErrorText, UPLOAD_AUDIO_TYPES, UPLOAD_IMAGE_TYPES } from "../../lib/studio/api";
import type {
  StudioAssetBindPayload,
  StudioIuiActions,
  StudioStoryboardExpandShot,
  StudioWorkflowPatchPayload,
} from "../../lib/studio/iuiContext";
import type { StudioPage, StudioRoute } from "../../lib/studio/path";
import type { ProvidersView, StudioProject, StudioProjectView } from "../../lib/studio/types";
import type { WorkflowEdgeUpsert, WorkflowNodeUpsert } from "../../lib/studio/workflowTypes";
import type { AuthSession } from "../../lib/types";
import { StudioTakeCompareBlock } from "../iui/StudioWorkflowBlocks";
import { StudioIuiContext } from "../../lib/studio/iuiContext";
import { StudioDirectorLive } from "./StudioDirectorLive";
import { BriefPage } from "./pages/Brief";
import { FinalPage } from "./pages/Final";
import { StudioTimelineEditor } from "./workflow/StudioTimelineEditor";
import { WorkflowCanvas, type WorkflowFocusRequest } from "./workflow/WorkflowCanvas";

const SWS_DOT_TONE: Record<string, string> = {
  ok: "bg-success",
  warn: "bg-warning",
  muted: "bg-muted",
};
const SWS_MODE_BTN =
  "inline-flex items-center gap-[5px] px-2.5 py-[5px] border-0 rounded-md bg-transparent text-muted text-[12.5px] font-medium cursor-pointer whitespace-nowrap aria-[pressed=true]:bg-surface aria-[pressed=true]:text-fg aria-[pressed=true]:shadow-soft";
const SWS_OUTLINE_BTN =
  "inline-flex items-center gap-[5px] h-[30px] px-2.5 rounded-[9px] border border-border bg-surface text-fg text-meta font-medium cursor-pointer whitespace-nowrap hover:bg-hover";
const SWS_ICON_BTN =
  "inline-flex items-center justify-center size-[30px] rounded-md border-0 bg-transparent text-muted cursor-pointer no-underline hover:bg-hover hover:text-fg";

export interface StudioWorkflowShellProps {
  auth: AuthSession;
  projectId: string;
  view: StudioProjectView;
  page: StudioPage;
  providers: ProvidersView;
  dark: boolean;
  onCycleTheme: () => void;
  navigate: (route: StudioRoute, replace?: boolean) => void;
  onEdit: () => void;
  onProject: (project: StudioProject) => void;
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

function ProviderHealthPopover({
  providers,
  open,
  onToggle,
}: {
  providers: ProvidersView;
  open: boolean;
  onToggle: () => void;
}) {
  const readyCount = providers.kinds.filter((k) => k.state === "ready").length;
  const offlineCount = providers.kinds.filter((k) => k.state === "offline").length;
  const tone = offlineCount > 0 ? "warn" : readyCount > 0 ? "ok" : "muted";
  return (
    <div className="relative">
      <button
        type="button"
        className="inline-flex items-center gap-1.5 h-[30px] px-2.5 rounded-[9px] border border-border bg-surface text-fg text-meta cursor-pointer whitespace-nowrap hover:bg-hover"
        data-tone={tone}
        aria-expanded={open}
        onClick={onToggle}
        title="查看各模型服务池实时状态"
      >
        <Activity size={14} />
        <span className={`size-[7px] rounded-full shrink-0 ${SWS_DOT_TONE[tone] ?? "bg-muted"}`} data-tone={tone} />
        <span>
          模型池 {readyCount}/{providers.kinds.length}
        </span>
      </button>
      {open && (
        <div
          className="absolute top-[calc(100%+6px)] right-0 w-80 px-3 py-2.5 rounded-lg border border-border bg-surface shadow-float z-[var(--z-popover-portal)]"
          role="dialog"
          aria-label="模型通道状态"
        >
          <div className="flex items-center justify-between mb-2 text-[12.5px]">
            <strong>底层模型服务池</strong>
            <button
              type="button"
              className="border-0 bg-transparent text-muted cursor-pointer hover:text-fg"
              onClick={onToggle}
              aria-label="关闭模型状态"
            >
              <X size={14} />
            </button>
          </div>
          <ul className="list-none m-0 p-0 flex flex-col gap-[7px] text-meta">
            {providers.kinds.map((k) => {
              const rowTone = k.state === "ready" ? "ok" : k.state === "offline" ? "warn" : "muted";
              return (
                <li key={k.kind} className="flex items-center gap-[7px]">
                  <span className={`size-[7px] rounded-full shrink-0 ${SWS_DOT_TONE[rowTone]}`} data-tone={rowTone} />
                  <b>{KIND_LABELS[k.kind] ?? k.kind}</b>
                  <span className="text-muted text-[11.5px] truncate">
                    {k.providers.length
                      ? k.providers.map((p) => `${p.label}(${p.state === "ready" ? "在线" : p.state === "offline" ? "离线" : "未配"})`).join(" · ")
                      : "未配置"}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

export function StudioWorkflowShell(props: StudioWorkflowShellProps) {
  const { auth, projectId, view, providers, navigate, refresh, reload, onProject, onEdit, dark, onCycleTheme, onSwitchLegacy } = props;
  const { project } = view;
  const size = useViewportClass();
  const compact = size === "compact" || size === "medium";

  const wf = useStudioWorkflow(auth, projectId, view, refresh);

  const [mode, setMode] = useState<"workflow" | "timeline">("workflow");
  const [overlay, setOverlay] = useState<"settings" | "export" | null>(null);
  const [healthOpen, setHealthOpen] = useState(false);
  const [directorOpen, setDirectorOpen] = useState(!compact);
  const [directorWidth, setDirectorWidth] = useState<number>(390);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [focusReq, setFocusReq] = useState<WorkflowFocusRequest | null>(null);
  const [directorFocusSeq, setDirectorFocusSeq] = useState(0);
  const [draftSeed, setDraftSeed] = useState<{ seq: number; text: string } | null>(null);
  const [compareNodeId, setCompareNodeId] = useState<string | null>(null);
  const [toast, setToast] = useState<string>("");
  const directorRef = useRef<HTMLDivElement>(null);

  const allTemplates = useMemo(
    () => [...wf.templates.builtins, ...wf.templates.mine],
    [wf.templates],
  );

  const dirtyCount = useMemo(
    () => wf.nodes.filter((n) => n.stale || n.status === "idle" || n.status === "failed").length,
    [wf.nodes],
  );
  const runningCount = useMemo(
    () => wf.nodes.filter((n) => n.status === "queued" || n.status === "running").length,
    [wf.nodes],
  );

  const focusNode = useCallback((nodeId: string) => {
    setMode("workflow");
    setSelectedNodeIds([nodeId]);
    setFocusReq((prev) => ({ nodeId, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? "" : cur)), 3200);
  }, []);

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
        showToast(`已上传素材并创建节点「${asset.name || file.name}」`);
      } catch (err) {
        showToast(`上传失败：${studioErrorText(err)}`);
      }
    },
    [auth, projectId, refresh, wf, focusNode, showToast],
  );

  const applyWorkflowPatchAction = useCallback(
    async (patch: StudioWorkflowPatchPayload) => {
      const idByRef = new Map<string, string>();
      const offsetY =
        patch.replace || wf.nodes.length === 0
          ? 0
          : Math.max(...wf.nodes.map((n) => n.position.y), 0) + 260;

      const upsertNodes: WorkflowNodeUpsert[] = patch.nodes.map((n, idx) => {
        const id = n.id ?? nextId();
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

      await wf.patchGraph({
        deleteNodeIds: patch.replace ? wf.nodes.map((n) => n.id) : [],
        upsertNodes,
        upsertEdges,
      });

      const nodeIds = upsertNodes.map((n) => n.id!).filter(Boolean);
      if (nodeIds.length > 0) {
        setMode("workflow");
        setSelectedNodeIds(nodeIds);
        setFocusReq((prev) => ({ nodeIds, seq: (prev?.seq ?? 0) + 1 }));
      }
      if (patch.autoRun && nodeIds.length > 0) {
        await wf.runNodes("dirty", nodeIds);
      }
      return { nodeIds };
    },
    [wf],
  );

  const expandStoryboardAction = useCallback(
    async (input: {
      title?: string;
      aspect?: string;
      shots: StudioStoryboardExpandShot[];
      autoRun?: boolean;
    }) => {
      const aspect = input.aspect === "9:16" || input.aspect === "1:1" ? input.aspect : project.aspect;
      const nodesToAdd: StudioWorkflowPatchPayload["nodes"] = [];
      const edgesToAdd: StudioWorkflowPatchPayload["edges"] = [];
      const cutRef = "compose_final";
      const shots = input.shots.slice(0, 12);

      shots.forEach((sh, i) => {
        const y = 40 + i * 260;
        const pRef = `p_${i}`;
        const imgRef = `img_${i}`;
        const vidRef = `vid_${i}`;
        const prefix = sh.title ? `镜${sh.no} · ${sh.title}` : `镜头 ${sh.no}`;

        nodesToAdd.push(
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
        edgesToAdd.push(
          { sourceRef: pRef, sourcePort: "text", targetRef: imgRef, targetPort: "text" },
          { sourceRef: imgRef, sourcePort: "image", targetRef: vidRef, targetPort: "image" },
          { sourceRef: vidRef, sourcePort: "video", targetRef: cutRef, targetPort: "video" },
        );
      });

      const fullLine = shots.map((s) => s.line).filter(Boolean).join("\n");
      if (fullLine) {
        const ttsRef = "tts_all";
        nodesToAdd.push({
          refId: ttsRef,
          kind: "gen_tts",
          label: "全片口播配音",
          position: { x: 750, y: 40 + shots.length * 260 },
          config: { text: fullLine, channel: "minimax", speed: 1 },
        });
        edgesToAdd.push({ sourceRef: ttsRef, sourcePort: "audio", targetRef: cutRef, targetPort: "audio" });
      }

      nodesToAdd.push({
        refId: cutRef,
        kind: "compose_cut",
        label: input.title ? `${input.title} · 成片合成` : "多轨成片合成",
        position: { x: 1140, y: Math.max(80, ((shots.length - 1) * 260) / 2) },
        config: { resolution: "1080p", subtitles: "burn", ducking: true },
      });

      return applyWorkflowPatchAction({
        replace: false,
        autoRun: input.autoRun,
        nodes: nodesToAdd,
        edges: edgesToAdd,
      });
    },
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
      applyWorkflowPatch: applyWorkflowPatchAction,
      updateNodeParams: async (nodeId, configPatch, runAfter) => {
        await wf.patchGraph({ upsertNodes: [{ id: nodeId, config: configPatch }] });
        if (runAfter) await wf.runNodes("single", [nodeId]);
      },
      runNodes: async (runMode, nodeIds) => {
        await wf.runNodes(runMode, nodeIds);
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
      focusNode,
      applyWorkflowPatchAction,
      expandStoryboardAction,
      bindAssetAction,
    ],
  );

  const compareNode = compareNodeId ? wf.nodes.find((n) => n.id === compareNodeId) : null;
  const compareTakes = useMemo(() => {
    if (!compareNode) return [];
    return view.takes
      .filter((t) => t.ownerId === compareNode.id && t.status === "succeeded" && t.blobSha)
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
    if (right) setDirectorWidth(Math.min(560, Math.max(320, right - e.clientX)));
  };

  return (
    <div
      className="flex flex-col h-full w-full min-h-0 bg-bg text-fg"
      data-testid="studio-workspace"
      data-mode={mode}
      style={{ "--sws-director-w": `${directorWidth}px` } as CSSProperties}
    >
      <header className="h-12 px-3 border-b border-border bg-surface flex items-center justify-between gap-3 shrink-0 z-20">
        <div className="flex items-center gap-2 min-w-0">
          <a
            href="/studio"
            className="inline-flex items-center gap-1.5 text-fg no-underline font-semibold text-section whitespace-nowrap"
            aria-label="返回媒体工坊项目列表"
            onClick={(e) => {
              e.preventDefault();
              navigate({ kind: "home" });
            }}
          >
            <Clapperboard size={19} />
            <span>媒体工坊</span>
          </a>
          <span className="text-muted">/</span>
          <button
            type="button"
            className="inline-flex items-center gap-[5px] border-0 bg-transparent text-fg text-body cursor-pointer px-2 py-1 rounded-md max-w-[220px] hover:bg-hover"
            onClick={() => setOverlay(overlay === "settings" ? null : "settings")}
            title="项目需求与默认模型设置"
          >
            <strong className="truncate">{project.title || "未命名工作流"}</strong>
            <Settings2 size={14} className="shrink-0" />
          </button>
        </div>

        <nav className="inline-flex items-center gap-0.5 p-[3px] rounded-[10px] bg-hover" aria-label="工作台视图模式">
          <button
            type="button"
            className={SWS_MODE_BTN}
            aria-pressed={mode === "workflow"}
            onClick={() => setMode("workflow")}
          >
            <Workflow size={15} />
            <span>工作流画布</span>
          </button>
          <button
            type="button"
            className={SWS_MODE_BTN}
            aria-pressed={mode === "timeline"}
            onClick={() => setMode("timeline")}
          >
            <Film size={15} />
            <span>时间轴精剪</span>
          </button>
          <button
            type="button"
            className={`${SWS_MODE_BTN} opacity-80 hover:opacity-100 hover:text-fg max-[900px]:hidden`}
            onClick={onSwitchLegacy}
            title="切换到旧版分镜看板视图"
          >
            <LayoutGrid size={14} />
            <span>分镜看板</span>
          </button>
        </nav>

        <div className="flex items-center gap-2 min-w-0">
          <ProviderHealthPopover
            providers={providers}
            open={healthOpen}
            onToggle={() => setHealthOpen((v) => !v)}
          />
          <button
            type="button"
            className="inline-flex items-center gap-[5px] h-[30px] px-3 rounded-[9px] border-0 bg-accent text-accent-fg text-meta font-semibold cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-default"
            disabled={wf.nodes.length === 0 || runningCount > 0}
            onClick={() => void wf.runNodes("dirty")}
            title="按依赖顺序运行全部待更新或未生成的节点"
          >
            <Play size={14} />
            <span>{runningCount > 0 ? `运行中 (${runningCount})` : dirtyCount > 0 ? `运行待更新 (${dirtyCount})` : "全部就绪"}</span>
          </button>
          <button
            type="button"
            className={SWS_OUTLINE_BTN}
            onClick={() => setOverlay(overlay === "export" ? null : "export")}
            title="查看与导出最终成片"
          >
            <Download size={14} />
            <span>导出</span>
          </button>
          <a href="/" className={SWS_ICON_BTN} title="回到对话" aria-label="回到对话">
            <MessageSquare size={16} />
          </a>
          <button
            type="button"
            className={SWS_ICON_BTN}
            onClick={onCycleTheme}
            title="切换深浅主题"
            aria-label="切换主题"
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
          {!directorOpen && (
            <button
              type="button"
              className={SWS_OUTLINE_BTN}
              onClick={() => setDirectorOpen(true)}
              aria-label="展开导演副驾驶"
            >
              <Sparkles size={14} />
              <span>导演</span>
              <PanelRightOpen size={14} />
            </button>
          )}
        </div>
      </header>

      <div className="flex-1 min-h-0 flex relative">
        <main className="flex-1 min-w-0 min-h-0 relative flex">
          {mode === "workflow" ? (
            <div className="flex-1 min-w-0 min-h-0 flex" data-testid="studio-canvas">
              <WorkflowCanvas
                auth={auth}
                view={view}
                providers={providers}
                nodes={wf.nodes}
                edges={wf.edges}
                templates={allTemplates}
                selectedNodeIds={selectedNodeIds}
                directorFocusNodeIds={wf.directorFocusNodeIds}
                focusRequest={focusReq}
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
                  if (prompt) setDraftSeed((prev) => ({ seq: (prev?.seq ?? 0) + 1, text: prompt }));
                }}
                onOpenTimeline={() => setMode("timeline")}
                onOpenCompare={(nid) => setCompareNodeId(nid)}
              />
            </div>
          ) : (
            <div className="flex-1 min-w-0 min-h-0 flex">
              <StudioTimelineEditor
                auth={auth}
                view={view}
                nodes={wf.nodes}
                edges={wf.edges}
                timeline={wf.timeline}
                onSaveTimeline={async (nextTimeline) => {
                  await wf.patchGraph({ timeline: nextTimeline, autoStale: false });
                  showToast("时间轴剪辑已保存");
                }}
                onExportCompose={async (composeNodeId, nextTimeline) => {
                  if (nextTimeline) await wf.patchGraph({ timeline: nextTimeline, autoStale: false });
                  if (composeNodeId) {
                    await wf.runNodes("single", [composeNodeId]);
                    showToast("已启动多轨成片合成任务");
                  } else {
                    setOverlay("export");
                  }
                }}
                onFocusNode={focusNode}
                onBackToCanvas={() => setMode("workflow")}
              />
            </div>
          )}

          {toast && (
            <output
              className="absolute bottom-4 left-1/2 -translate-x-1/2 px-3.5 py-2 rounded-full bg-fg text-bg text-[12.5px] font-medium shadow-float z-[var(--z-toast)]"
              role="status"
            >
              {toast}
            </output>
          )}

          {overlay && (
            <div
              className="fixed inset-0 bg-black/45 flex items-center justify-center z-[var(--z-modal)] p-5"
              onClick={() => setOverlay(null)}
            >
              <section
                className="w-[min(860px,100%)] max-h-[86vh] rounded-2xl border border-border bg-surface flex flex-col overflow-hidden shadow-float"
                role="dialog"
                aria-label={overlay === "settings" ? "项目设置" : "成片与导出"}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-center justify-between px-4 py-3 border-b border-border text-[14px]">
                  <strong>{overlay === "settings" ? "项目需求与默认模型设置" : "成片与导出"}</strong>
                  <button
                    type="button"
                    className="border-0 bg-transparent text-muted cursor-pointer hover:text-fg"
                    onClick={() => setOverlay(null)}
                    aria-label="关闭弹窗"
                  >
                    <X size={16} />
                  </button>
                </div>
                <div className="p-4 overflow-y-auto min-h-0">
                  {overlay === "settings" ? (
                    <BriefPage
                      auth={auth}
                      view={view}
                      providers={providers}
                      onProject={onProject}
                      onReload={reload}
                      onDeleted={() => navigate({ kind: "home" }, true)}
                      onEdit={onEdit}
                    />
                  ) : (
                    <FinalPage
                      auth={auth}
                      view={view}
                      onOpenBoard={() => setOverlay(null)}
                      onReload={refresh}
                    />
                  )}
                </div>
              </section>
            </div>
          )}

          {compareNode && (
            <div
              className="fixed inset-0 bg-black/45 flex items-center justify-center z-[var(--z-modal)] p-5"
              onClick={() => setCompareNodeId(null)}
            >
              <section
                className="w-[min(860px,100%)] max-h-[86vh] rounded-2xl border border-border bg-surface flex flex-col overflow-hidden shadow-float"
                role="dialog"
                aria-label={`对比候选版本 · ${compareNode.label}`}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-center justify-between px-4 py-3 border-b border-border text-[14px]">
                  <strong>候选版本对比 · {compareNode.label}</strong>
                  <button
                    type="button"
                    className="border-0 bg-transparent text-muted cursor-pointer hover:text-fg"
                    onClick={() => setCompareNodeId(null)}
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
          )}
        </main>

        {directorOpen && (
          <div
            className="w-[var(--sws-director-w,390px)] shrink-0 min-h-0 relative flex [&>aside]:flex-1 [&>aside]:min-w-0 max-[900px]:absolute max-[900px]:inset-0 max-[900px]:w-full max-[900px]:z-40"
            ref={directorRef}
          >
            {!compact && (
              <div
                className="absolute -left-[3px] top-0 bottom-0 w-1.5 cursor-col-resize z-10"
                role="separator"
                aria-orientation="vertical"
                aria-label="调整导演面板宽度"
                onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
                onPointerMove={handleResizePointerMove}
              />
            )}
            <StudioDirectorLive
              view={view}
              providers={providers}
              nodes={wf.nodes}
              selectedNodeIds={selectedNodeIds}
              turns={wf.directorTurns}
              streaming={wf.streaming}
              streamError={wf.streamError}
              studioIui={studioIui}
              onSelectNodes={setSelectedNodeIds}
              onFocusNode={focusNode}
              onSend={wf.sendDirectorStream}
              onStop={wf.stopDirectorStream}
              onClose={() => setDirectorOpen(false)}
              onOpenSettings={() => setOverlay("settings")}
              focusSeq={directorFocusSeq}
              draftSeed={draftSeed}
            />
          </div>
        )}
      </div>
    </div>
  );
}
