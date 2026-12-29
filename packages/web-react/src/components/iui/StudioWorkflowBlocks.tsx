/**
 * 媒体工坊工作流专属 Intelligent UI（OCV5-1378）交互组件。
 *
 * 通过 useStudioIui() 直接操作工作流画布、节点参数、候选 Take、分镜展开与资产绑定；
 * 当无 StudioIuiContext 或 readOnly=true 时优雅降级为纯预览与 Markdown 复制。
 */

import { useDeveloperMode } from "../../lib/developerMode";
import { userFacingError } from "../../lib/userErrorView";
import {
  ArrowRight,
  ArrowUpRight,
  AudioLines,
  Check,
  CheckCircle2,
  Crosshair,
  Film,
  Image as ImageIcon,
  Loader2,
  Mic,
  Music,
  Play,
  RotateCcw,
  Sparkles,
  User,
  Volume2,
  Workflow,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { workflowFailureText, workflowNodePercent, workflowResultUncertain } from "../../lib/studio/format";
import { buildStoryboardWorkflowPatch, savedStoryboardShots } from "../../lib/studio/storyboardExpand";
import { isFlowVideo, selectedVideo, videoRange } from "../../lib/studio/videoOptions";
import { proposalGroup } from "../../lib/studio/workflowProposal";
import { useBlobUrl } from "../../hooks/useBlobUrl";
import { studioHref } from "../../lib/studio/path";
import "./iui.css";
import type { MediaKind, StudioTake } from "../../lib/studio/types";
import { WORKFLOW_NODE_SPECS, type WorkflowNode, type WorkflowNodeKind } from "../../lib/studio/workflowTypes";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { MediaThumb } from "../../hooks/sharedRenderers";
import { Select } from "../ui/Select";
import { useEffectiveStudioIui } from "./StudioChatBridge";
import { StudioProposalControls, useProposalBinding } from "./StudioProposalControls";
export { StudioProposalControls } from "./StudioProposalControls";
import { StudioProjectCardBlock } from "./StudioProjectCardBlock";
import { Frame, Segmented } from "./shell";
import { studioWorkflowToMarkdown } from "./studioWorkflowMarkdown";
import type {
  StudioAssetPickerKind,
  StudioAssetPickerSpec,
  StudioInspectorField,
  StudioNodeInspectorSpec,
  StudioRunConsoleSpec,
  StudioStoryboardProSpec,
  StudioTakeCompareItem,
  StudioTakeCompareSpec,
  StudioWorkflowIuiSpec,
  StudioWorkflowIuiType,
  StudioWorkflowPatchSpec,
} from "./studioWorkflowSchema";

const SWI_BODY = "px-3.5 pt-1.5 pb-3.5 flex flex-col gap-2.5 @container";
const SWI_CARD =
  "p-2.5 rounded-xl border border-border bg-surface flex flex-col gap-1.5 min-w-0 transition-colors duration-150 motion-reduce:transition-none";
const SWI_CARD_REC = "border-[color-mix(in_srgb,var(--accent)_55%,transparent)] shadow-[inset_0_2px_0_var(--accent)]";
const SWI_CARD_ADOPTED = "border-[color-mix(in_srgb,var(--success)_55%,transparent)] shadow-[inset_0_2px_0_var(--success)]";
const SWI_ERROR = "px-2.5 py-[7px] rounded-md border oc-callout-danger text-danger text-meta [overflow-wrap:anywhere]";
const SWI_NODE_CLS = "inline-flex items-center gap-[5px] px-[9px] py-[3px] rounded-full text-meta font-medium text-fg border";
const SWI_CAT_COLOR: Record<string, string> = {
  source: "var(--iui-c1)",
  generate: "var(--iui-c5)",
  process: "var(--iui-c2)",
  branch: "var(--iui-c3)",
  compose: "var(--iui-c4)",
};
function swiNodeStyle(cat: string): CSSProperties {
  const c = SWI_CAT_COLOR[cat] ?? "var(--accent)";
  return {
    borderColor: `color-mix(in srgb, ${c} 32%, transparent)`,
    backgroundColor: `color-mix(in srgb, ${c} 10%, var(--surface))`,
  };
}
const SWI_PILL_TONE: Record<string, string> = {
  ok: "bg-success-soft text-success",
  run: "bg-accent-soft text-accent",
  bad: "border oc-callout-danger text-danger",
  warn: "bg-warning-soft text-warning",
};
function swiPillClass(tone?: string, extra?: string): string {
  return cn(
    "inline-flex items-center gap-1 px-[7px] py-px rounded-full text-caption font-semibold whitespace-nowrap",
    (tone && SWI_PILL_TONE[tone]) || "bg-[var(--iui-sunken)] text-muted",
    extra,
  );
}
function swiBarFillClass(tone: "ok" | "bad" | "run"): string {
  return cn(
    "block h-full rounded-full transition-[width] duration-250 ease-out motion-reduce:transition-none",
    tone === "ok" ? "bg-success" : tone === "bad" ? "bg-danger" : "bg-accent",
  );
}

export type StudioWorkflowBlockProps<S> = {
  spec: S;
  notes: string[];
  streaming: boolean;
  readOnly?: boolean;
  nested?: boolean;
};

export const STUDIO_WORKFLOW_WAIT_FOR_COMPLETE: ReadonlySet<StudioWorkflowIuiType> = new Set([
  "studio_node_inspector",
  "studio_take_compare",
  "studio_storyboard_pro",
  "studio_asset_picker",
  "studio_project_card",
]);

function OpenInStudioLink({
  projectId,
  inStudio,
  canOpen,
}: {
  projectId: string | null;
  inStudio: boolean;
  canOpen: boolean;
}) {
  if (inStudio || !canOpen || !projectId) return null;
  return (
    <a
      href={studioHref({ kind: "project", id: projectId, page: "board" })}
      target="_blank"
      rel="noreferrer"
      className="oc-iui-text-btn no-underline"
      aria-label="在工坊打开"
    >
      在工坊打开
      <ArrowUpRight size={13} aria-hidden />
    </a>
  );
}

function fmtClock(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function syntheticTake(
  takes: readonly StudioTake[] | undefined,
  params: { takeId: string; ownerId: string; version: number; model?: string; blobSha: string; mediaKind: "image" | "video" | "audio" },
): StudioTake {
  const existing = takes?.find((t) => t.id === params.takeId && t.blobSha);
  if (existing) return existing;
  return {
    id: params.takeId,
    ownerKind: params.mediaKind === "video" ? "shot_video" : params.mediaKind === "audio" ? "line" : "shot_frame",
    ownerId: params.ownerId,
    version: params.version,
    provider: "",
    model: params.model ?? "",
    op: "",
    status: "succeeded",
    errorCode: null,
    costCredits: "0",
    qa: null,
    blobSha: params.blobSha,
    createdAt: "",
    finishedAt: null,
  };
}

const WORKFLOW_PORT_LABELS: Record<string, string> = {
  text: "文本",
  prompt: "提示词",
  image: "图像",
  frame: "画面",
  video: "视频",
  clip: "片段",
  audio: "音频",
  voice: "配音",
  music: "配乐",
  script: "脚本",
  storyboard: "分镜",
  out: "输出",
  in: "输入",
};

function workflowPortLabel(port: string | undefined, developerMode: boolean): string {
  if (!port) return "";
  if (developerMode) return port;
  return WORKFLOW_PORT_LABELS[port.toLowerCase()] ?? "数据";
}

// ── 1. StudioWorkflowPatchBlock ───────────────────────────────────────────

function WorkflowPatchTopologyPreview({
  spec,
  nodeLabelMap,
  developerMode,
}: {
  spec: StudioWorkflowPatchSpec;
  nodeLabelMap: Map<string, string>;
  developerMode: boolean;
}) {
  return (
    <div className="p-2.5 rounded-xl border border-border bg-hover flex flex-col gap-2.5" aria-label="拓扑预览">
      <div className="flex flex-wrap items-center gap-1.5">
        {spec.nodes.map((node, idx) => {
          const info = WORKFLOW_NODE_SPECS[node.kind];
          const nextTarget = spec.nodes[idx + 1];
          const directChain =
            !!nextTarget &&
            spec.edges.some(
              (e) =>
                ((e.sourceRef && e.sourceRef === node.refId) ||
                  (e.sourceNodeId && e.sourceNodeId === node.id)) &&
                ((e.targetRef && e.targetRef === nextTarget.refId) ||
                  (e.targetNodeId && e.targetNodeId === nextTarget.id)),
            );
          return (
            <span key={`${node.refId ?? node.id ?? node.label}:${idx}`} className="inline-flex items-center gap-1.5">
              <span className={SWI_NODE_CLS} style={swiNodeStyle(info.category)} data-cat={info.category} title={info.label}>
                <span className="text-caption text-muted">{info.shortLabel}</span>
                <span>{node.label}</span>
              </span>
              {directChain && <ArrowRight size={13} className="text-faint shrink-0" aria-hidden />}
            </span>
          );
        })}
      </div>

      {spec.edges.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-border">
          {spec.edges.map((e, i) => {
            const fromKey = e.sourceRef ?? e.sourceNodeId ?? "?";
            const toKey = e.targetRef ?? e.targetNodeId ?? "?";
            const fromLabel = nodeLabelMap.get(fromKey) ?? fromKey;
            const toLabel = nodeLabelMap.get(toKey) ?? toKey;
            const srcPort = workflowPortLabel(e.sourcePort, developerMode);
            const dstPort = workflowPortLabel(e.targetPort, developerMode);
            return (
              <span key={`${fromKey}:${e.sourcePort}:${toKey}:${e.targetPort}:${i}`} className={swiPillClass()}>
                {developerMode
                  ? `${fromLabel}.${e.sourcePort} → ${toLabel}.${e.targetPort}`
                  : `${fromLabel}（${srcPort}） → ${toLabel}（${dstPort}）`}
              </span>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-caption text-faint tabular-nums">
        <span>节点 {spec.nodes.length}</span>
        <span>连线 {spec.edges.length}</span>
        <span>{spec.replace ? "模式：替换当前画布" : "模式：增量合并"}</span>
      </div>
    </div>
  );
}

export function StudioWorkflowPatchBlock({
  spec,
  notes,
  streaming,
  readOnly,
  nested,
}: StudioWorkflowBlockProps<StudioWorkflowPatchSpec>) {
  const [developerMode] = useDeveloperMode();
  const bridge = useEffectiveStudioIui(spec.projectId, { readOnly, streaming, allowAutoCreate: true });
  const studioIui = bridge.actions;
  const canAct = !readOnly && !streaming && !!studioIui && !studioIui.actionsPending;
  const canOpenStudio = !readOnly && !streaming && Boolean(bridge.auth);
  const binding = useProposalBinding(studioIui, spec);

  const nodeLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of spec.nodes) {
      if (n.refId) map.set(n.refId, n.label);
      if (n.id) map.set(n.id, n.label);
    }
    return map;
  }, [spec.nodes]);

  const subtitle =
    spec.subtitle ??
    [
      spec.replace ? "替换画布" : "增量更新",
      `${spec.nodes.length} 个节点`,
      `${spec.edges.length} 条连线`,
      ...(spec.estimatedCredits !== undefined ? [`预估 ${spec.estimatedCredits} 积分`] : []),
    ].join(" · ");

  return (
    <Frame
      kind="studio_workflow_patch"
      title={spec.title ?? "工作流编排方案"}
      subtitle={subtitle}
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() => studioWorkflowToMarkdown(spec)}
      actions={
        spec.estimatedCredits !== undefined || (!bridge.inStudio && canOpenStudio && bridge.projectId) ? (
          <>
            {spec.estimatedCredits !== undefined && (
              <span className="oc-iui-chip tabular-nums">预估 {spec.estimatedCredits} 积分</span>
            )}
            <OpenInStudioLink projectId={bridge.projectId} inStudio={bridge.inStudio} canOpen={canOpenStudio} />
          </>
        ) : undefined
      }
    >
      <div className={SWI_BODY}>
        {spec.summary && <p className="text-body text-muted">{spec.summary}</p>}
        {bridge.unavailableNote && <p className="text-meta text-muted">{bridge.unavailableNote}</p>}

        <WorkflowPatchTopologyPreview
          spec={spec}
          nodeLabelMap={nodeLabelMap}
          developerMode={developerMode}
        />

        {canAct && studioIui && (
          <StudioProposalControls
            key={studioIui.directorTurn?.id ?? spec.projectId}
            studio={studioIui}
            binding={binding}
            disabled={bridge.loading || !!notes.length}
            replace={spec.replace}
            runAllowed={spec.nodes.length > 0}
            save={() => studioIui.applyWorkflowPatch({ replace: spec.replace, nodes: spec.nodes, edges: spec.edges })}
          />
        )}
      </div>
    </Frame>
  );
}

// ── 2. StudioNodeInspectorBlock ───────────────────────────────────────────

const ASPECT_PRESETS = ["16:9", "9:16", "1:1", "4:3"] as const;

const KIND_TO_MEDIA: Partial<Record<WorkflowNodeKind, MediaKind>> = {
  gen_image: "image",
  gen_video: "video",
  gen_tts: "voice",
  gen_music: "music",
};

function InspectorModelField({
  id,
  model,
  modelOptions,
  locked,
  onChange,
}: {
  id: string;
  model: string;
  modelOptions: { value: string; label: string; disabled: boolean }[];
  locked: boolean;
  onChange: (next: string) => void;
}) {
  return (
    <div className="oc-iui-field">
      <label htmlFor={id} className="oc-iui-field-label">
        模型
      </label>
      {modelOptions.length > 0 ? (
        <Select
          id={id}
          aria-label="模型"
          selectClassName="oc-iui-select"
          value={model}
          disabled={locked}
          options={modelOptions}
          onValueChange={onChange}
        />
      ) : (
        <div className="oc-iui-input-wrap">
          <input
            id={id}
            type="text"
            aria-label="模型"
            className="oc-iui-input"
            value={model}
            disabled={locked}
            onChange={(e) => onChange(e.target.value)}
          />
        </div>
      )}
    </div>
  );
}

function InspectorSaveFooter({
  error,
  savedMode,
  canAct,
  saving,
  onSave,
}: {
  error: string | null;
  savedMode: "sync" | "rerun" | null;
  canAct: boolean;
  saving: "sync" | "rerun" | null;
  onSave: (runAfter: boolean) => void;
}) {
  return (
    <>
      {error && (
        <div className={SWI_ERROR} role="alert">
          {error}
        </div>
      )}

      {savedMode && (
        <div className="flex items-center gap-2 text-meta">
          <span className={swiPillClass("ok")} data-tone="ok">
            <CheckCircle2 size={12} aria-hidden />
            {savedMode === "rerun" ? "已保存参数并重跑节点" : "已同步到画布"}
          </span>
        </div>
      )}

      {canAct && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="oc-iui-btn"
            disabled={saving !== null}
            onClick={() => onSave(false)}
          >
            {saving === "sync" ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Check size={14} aria-hidden />}
            {saving === "sync" ? "同步中…" : "同步到画布"}
          </button>
          <button
            type="button"
            className="oc-iui-btn is-primary"
            disabled={saving !== null}
            onClick={() => onSave(true)}
          >
            {saving === "rerun" ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Play size={14} aria-hidden />}
            {saving === "rerun" ? "重跑中…" : "保存并重跑"}
          </button>
        </div>
      )}
    </>
  );
}

export function StudioNodeInspectorBlock({
  spec,
  notes,
  streaming,
  readOnly,
  nested,
}: StudioWorkflowBlockProps<StudioNodeInspectorSpec>) {
  const bridge = useEffectiveStudioIui(spec.projectId, { readOnly, streaming });
  const studioIui = bridge.actions;
  const baseId = useId();
  const canAct = !readOnly && !streaming && !!studioIui && !studioIui.actionsPending;
  const canOpenStudio = !readOnly && !streaming && Boolean(bridge.auth);
  const locked = !!readOnly || streaming || !!studioIui?.actionsPending;

  const liveNode = studioIui?.nodes.find((n) => n.id === spec.nodeId);
  const nodeKind = spec.nodeKind ?? liveNode?.kind;
  const nodeLabel = spec.nodeLabel ?? liveNode?.label;

  const initialModel =
    spec.model ?? (typeof liveNode?.config?.model === "string" ? liveNode.config.model : undefined);
  const initialAspect =
    spec.aspect ?? (typeof liveNode?.config?.aspect === "string" ? liveNode.config.aspect : undefined);
  const initialDuration =
    spec.durationSec ??
    (typeof liveNode?.config?.durationSec === "number" ? liveNode.config.durationSec : undefined);
  const initialPrompt =
    spec.prompt ??
    (typeof liveNode?.config?.prompt === "string"
      ? liveNode.config.prompt
      : typeof liveNode?.config?.text === "string"
        ? liveNode.config.text
        : undefined);

  const showModel = initialModel !== undefined;
  const showAspect = initialAspect !== undefined;
  const showDuration = initialDuration !== undefined;
  const showPrompt = initialPrompt !== undefined;

  const [model, setModel] = useState<string>(initialModel ?? "");
  const [aspect, setAspect] = useState<string>(initialAspect ?? "16:9");
  const [durationText, setDurationText] = useState<string>(
    initialDuration !== undefined ? String(initialDuration) : "5",
  );
  const [prompt, setPrompt] = useState<string>(initialPrompt ?? "");
  const [fieldValues, setFieldValues] = useState<Record<string, string | number | boolean>>(() =>
    Object.fromEntries(spec.fields.map((f) => [f.id, f.value])),
  );

  const dirtyRef = useRef(false);
  const lastNodeIdRef = useRef(spec.nodeId);
  useEffect(() => {
    const nodeChanged = lastNodeIdRef.current !== spec.nodeId;
    if (nodeChanged) {
      lastNodeIdRef.current = spec.nodeId;
      dirtyRef.current = false;
    }
    if (!dirtyRef.current || nodeChanged) {
      if (initialModel !== undefined) setModel(initialModel);
      if (initialAspect !== undefined) setAspect(initialAspect);
      if (initialDuration !== undefined) setDurationText(String(initialDuration));
      if (initialPrompt !== undefined) setPrompt(initialPrompt);
      setFieldValues(Object.fromEntries(spec.fields.map((f) => [f.id, f.value])));
    }
  }, [spec.nodeId, spec.fields, initialModel, initialAspect, initialDuration, initialPrompt]);

  const [saving, setSaving] = useState<"sync" | "rerun" | null>(null);
  const [savedMode, setSavedMode] = useState<"sync" | "rerun" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const modelOptions = useMemo(() => {
    const mediaKind = nodeKind ? KIND_TO_MEDIA[nodeKind] : undefined;
    if (!mediaKind || !studioIui?.providers) return [];
    const kindView = studioIui.providers.kinds.find((k) => k.kind === mediaKind);
    if (!kindView) return [];
    const opts = kindView.providers.flatMap((p) =>
      p.models.map((m) => ({
        value: m.id,
        label: `${p.label} · ${m.label}`,
        disabled: p.state !== "ready",
      })),
    );
    if (model && !opts.some((o) => o.value === model)) {
      opts.unshift({ value: model, label: model + "（不可用）", disabled: true });
    }
    return opts;
  }, [nodeKind, studioIui?.providers, model]);

  const videoModel = nodeKind === "gen_video"
    ? selectedVideo(studioIui?.providers, studioIui?.view.project.settings, "", model)
    : undefined;
  const aspectChoices: readonly string[] = nodeKind === "gen_video" && isFlowVideo(videoModel)
    ? ["16:9", "9:16"]
    : nodeKind === "gen_video" || nodeKind === "gen_image" ? ["16:9", "9:16", "1:1"] : ASPECT_PRESETS;

  const setField = (id: string, val: string | number | boolean) => {
    dirtyRef.current = true;
    setFieldValues((prev) => ({ ...prev, [id]: val }));
    setSavedMode(null);
  };

  const clipRange = nodeKind === "gen_video" ? videoRange(
    videoModel,
    studioIui?.edges.some(edge => edge.targetNodeId === spec.nodeId && edge.targetPort === "image_end"),
  ) : null;

  const buildPatch = (): Record<string, unknown> => {
    const patch: Record<string, unknown> = { ...fieldValues };
    if (showModel) {
      patch.model = model;
      const owner = studioIui?.providers?.kinds.find(k => k.kind === (nodeKind && KIND_TO_MEDIA[nodeKind]))
        ?.providers.find(p => p.models.some(m => m.id === model));
      if (owner && model !== liveNode?.config.model) patch.provider = owner.id;
    }
    if (showAspect) patch.aspect = aspect;
    if (showDuration) {
      const n = Number(durationText);
      if (Number.isFinite(n) && n > 0) patch.durationSec = n;
    }
    if (showPrompt) {
      patch.prompt = prompt;
      if (nodeKind === "source_prompt" || nodeKind === "gen_tts") {
        patch.text = prompt;
      }
    }
    return patch;
  };

  const handleSave = async (runAfter: boolean) => {
    if (!canAct || !studioIui || saving) return;
    if (showAspect && !aspectChoices.includes(aspect)) {
      setError("请选择支持的画幅：" + aspectChoices.join("、"));
      return;
    }
    if (showDuration && clipRange && !clipRange.seconds.includes(Number(durationText))) {
      setError("请选择支持的秒数：" + clipRange.seconds.join("、"));
      return;
    }
    const mode = runAfter ? "rerun" : "sync";
    setSaving(mode);
    setError(null);
    try {
      await studioIui.updateNodeParams(spec.nodeId, buildPatch(), runAfter);
      setSavedMode(mode);
    } catch (err) {
      setError(userFacingError(err, "更新节点参数失败"));
    } finally {
      setSaving(null);
    }
  };

  const currentSpecForMd: StudioNodeInspectorSpec = {
    ...spec,
    ...(showModel ? { model } : {}),
    ...(showAspect ? { aspect } : {}),
    ...(showDuration && Number.isFinite(Number(durationText)) ? { durationSec: Number(durationText) } : {}),
    ...(showPrompt ? { prompt } : {}),
    fields: spec.fields.map((f) => ({ ...f, value: fieldValues[f.id] ?? f.value })),
  };

  const [developerMode] = useDeveloperMode();
  const kindMeta = nodeKind ? WORKFLOW_NODE_SPECS[nodeKind] : undefined;

  return (
    <Frame
      kind="studio_node_inspector"
      title={spec.title ?? nodeLabel ?? "节点参数检查"}
      subtitle={
        spec.subtitle ??
        (developerMode
          ? kindMeta
            ? `${kindMeta.label} · ${spec.nodeId}`
            : `节点 ${spec.nodeId}`
          : kindMeta
            ? kindMeta.label
            : "调整该步骤的生成参数")
      }
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() => studioWorkflowToMarkdown(currentSpecForMd)}
      actions={
        canAct || (!bridge.inStudio && canOpenStudio && bridge.projectId) ? (
          <>
            {canAct && (
              <button
                type="button"
                className="oc-iui-text-btn"
                aria-label="定位节点"
                onClick={() => studioIui?.focusNode(spec.nodeId)}
              >
                <Crosshair size={13} aria-hidden />
                定位
              </button>
            )}
            <OpenInStudioLink projectId={bridge.projectId} inStudio={bridge.inStudio} canOpen={canOpenStudio} />
          </>
        ) : undefined
      }
    >
      <div className={SWI_BODY}>
        {bridge.unavailableNote && <p className="text-meta text-muted">{bridge.unavailableNote}</p>}
        {kindMeta && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={SWI_NODE_CLS} style={swiNodeStyle(kindMeta.category)} data-cat={kindMeta.category}>
              {kindMeta.shortLabel}
            </span>
            {nodeLabel && <span className="text-meta font-medium text-fg">{nodeLabel}</span>}
          </div>
        )}

        <div className="flex flex-col gap-3">
          {showModel && (
            <InspectorModelField
              id={`${baseId}-model`}
              model={model}
              modelOptions={modelOptions}
              locked={locked}
              onChange={(next) => {
                dirtyRef.current = true;
                setModel(next);
                setSavedMode(null);
              }}
            />
          )}

          {showAspect && (
            <div className="oc-iui-field">
              <span className="oc-iui-field-label">画幅</span>
              {/* biome-ignore lint/a11y/useSemanticElements: 胶囊单选组 */}
              <div role="group" aria-label="画幅" className="oc-iui-chips">
                {aspectChoices.map((ratio) => (
                  <button
                    key={ratio}
                    type="button"
                    disabled={locked}
                    className={cn("oc-iui-chip-btn", aspect === ratio && "is-on")}
                    aria-pressed={aspect === ratio}
                    onClick={() => {
                      dirtyRef.current = true;
                      setAspect(ratio);
                      setSavedMode(null);
                    }}
                  >
                    {ratio}
                  </button>
                ))}
              </div>
            </div>
          )}

          {showDuration && (
            <div className="oc-iui-field">
              <label htmlFor={`${baseId}-dur`} className="oc-iui-field-label">
                时长
              </label>
              <div className="oc-iui-input-wrap">
                <input
                  id={`${baseId}-dur`}
                  type="number"
                  inputMode="decimal"
                  aria-label="时长"
                  min={clipRange?.min ?? 1}
                  max={clipRange?.max ?? 120}
                  step={clipRange?.step ?? 1}
                  className="oc-iui-input"
                  value={durationText}
                  disabled={locked}
                  onChange={(e) => {
                    dirtyRef.current = true;
                    setDurationText(e.target.value);
                    setSavedMode(null);
                  }}
                />
                <span className="oc-iui-field-unit">秒</span>
              </div>
            </div>
          )}

          {showPrompt && (
            <div className="oc-iui-field">
              <label htmlFor={`${baseId}-prompt`} className="oc-iui-field-label">
                提示词
              </label>
              <textarea
                id={`${baseId}-prompt`}
                aria-label="提示词"
                className="oc-iui-textarea"
                rows={3}
                value={prompt}
                disabled={locked}
                onChange={(e) => {
                  dirtyRef.current = true;
                  setPrompt(e.target.value);
                  setSavedMode(null);
                }}
              />
            </div>
          )}

          {spec.fields.map((f) => (
            <InspectorFieldControl
              key={f.id}
              id={`${baseId}-f-${f.id}`}
              field={f}
              value={fieldValues[f.id] ?? f.value}
              disabled={locked}
              onChange={(val) => setField(f.id, val)}
            />
          ))}
        </div>

        <InspectorSaveFooter
          error={error}
          savedMode={savedMode}
          canAct={canAct}
          saving={saving}
          onSave={(runAfter) => void handleSave(runAfter)}
        />
      </div>
    </Frame>
  );
}

function InspectorFieldControl({
  id,
  field,
  value,
  disabled,
  onChange,
}: {
  id: string;
  field: StudioInspectorField;
  value: string | number | boolean;
  disabled: boolean;
  onChange: (val: string | number | boolean) => void;
}) {
  if (field.kind === "toggle") {
    const checked = Boolean(value);
    return (
      <div className="oc-iui-field oc-iui-field-row">
        <label htmlFor={id} className="oc-iui-field-label">
          {field.label}
        </label>
        <button
          id={id}
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={field.label}
          className="oc-iui-switch"
          disabled={disabled}
          onClick={() => onChange(!checked)}
        >
          <span />
        </button>
      </div>
    );
  }

  if (field.kind === "slider") {
    const lo = field.min ?? 0;
    const hi = field.max ?? 100;
    const numVal = typeof value === "number" ? value : Number(value) || lo;
    const pct = hi > lo ? Math.max(0, Math.min(100, ((numVal - lo) / (hi - lo)) * 100)) : 0;
    return (
      <div className="oc-iui-field">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={id} className="oc-iui-field-label">
            {field.label}
          </label>
          <span className="oc-iui-field-value">
            {numVal}
            {field.unit ? ` ${field.unit}` : ""}
          </span>
        </div>
        <input
          id={id}
          type="range"
          aria-label={field.label}
          className="oc-iui-range"
          style={{ "--pct": `${pct}%` } as CSSProperties}
          min={lo}
          max={hi}
          step={field.step ?? "any"}
          value={numVal}
          disabled={disabled}
          onChange={(e) => onChange(Number(e.target.value))}
        />
      </div>
    );
  }

  if (field.kind === "select") {
    const options = (field.options ?? []).map((o) => ({ value: String(o.value), label: o.label }));
    return (
      <div className="oc-iui-field">
        <label htmlFor={id} className="oc-iui-field-label">
          {field.label}
        </label>
        <Select
          id={id}
          aria-label={field.label}
          selectClassName="oc-iui-select"
          value={String(value)}
          disabled={disabled}
          options={options}
          onValueChange={(next) => {
            const matched = field.options?.find((o) => String(o.value) === next);
            onChange(matched ? matched.value : next);
          }}
        />
      </div>
    );
  }

  if (field.kind === "textarea") {
    return (
      <div className="oc-iui-field">
        <label htmlFor={id} className="oc-iui-field-label">
          {field.label}
        </label>
        <textarea
          id={id}
          aria-label={field.label}
          className="oc-iui-textarea"
          rows={2}
          value={String(value)}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    );
  }

  if (field.kind === "number") {
    return (
      <div className="oc-iui-field">
        <label htmlFor={id} className="oc-iui-field-label">
          {field.label}
        </label>
        <div className="oc-iui-input-wrap">
          <input
            id={id}
            type="number"
            inputMode="decimal"
            aria-label={field.label}
            className="oc-iui-input"
            min={field.min}
            max={field.max}
            step={field.step}
            value={String(value)}
            disabled={disabled}
            onChange={(e) => {
              const n = Number(e.target.value);
              onChange(e.target.value.trim() !== "" && Number.isFinite(n) ? n : e.target.value);
            }}
          />
          {field.unit && <span className="oc-iui-field-unit">{field.unit}</span>}
        </div>
      </div>
    );
  }

  return (
    <div className="oc-iui-field">
      <label htmlFor={id} className="oc-iui-field-label">
        {field.label}
      </label>
      <div className="oc-iui-input-wrap">
        <input
          id={id}
          type="text"
          aria-label={field.label}
          className="oc-iui-input"
          value={String(value)}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    </div>
  );
}

// ── 3. StudioTakeCompareBlock ─────────────────────────────────────────────

function qaTone(score: number): "ok" | "warn" | "bad" {
  const norm = score <= 10 ? score * 10 : score;
  if (norm >= 80) return "ok";
  if (norm >= 60) return "warn";
  return "bad";
}

function TakeAudioPreview({ auth, blobSha, version }: { auth: AuthSession; blobSha: string; version: number }) {
  const url = useBlobUrl(auth, blobSha);
  return (
    <div className="aspect-video rounded-lg bg-hover flex flex-col items-center justify-center gap-2 px-3 text-muted">
      <AudioLines size={20} aria-hidden />
      {url ? (
        <audio controls preload="metadata" src={url} className="w-full h-8" aria-label={`音频候选 v${version}`}>
          <track kind="captions" />
        </audio>
      ) : (
        <span className="text-caption">音频候选 · v{version}</span>
      )}
    </div>
  );
}

function TakeMediaPreview({
  take,
  nodeId,
  auth,
  takes,
}: {
  take: StudioTakeCompareItem;
  nodeId: string;
  auth: AuthSession | null;
  takes?: readonly StudioTake[];
}) {
  if (auth && take.blobSha && take.mediaKind === "audio") {
    return <TakeAudioPreview auth={auth} blobSha={take.blobSha} version={take.version} />;
  }
  if (auth && take.blobSha && take.mediaKind !== "audio") {
    const t = syntheticTake(takes, {
      takeId: take.takeId,
      ownerId: nodeId,
      version: take.version,
      model: take.model,
      blobSha: take.blobSha,
      mediaKind: take.mediaKind,
    });
    return (
      <div className="aspect-video [&_.st-media]:size-full rounded-lg bg-hover flex items-center justify-center overflow-hidden">
        <MediaThumb auth={auth} take={t} />
      </div>
    );
  }
  const IconComp = take.mediaKind === "video" ? Film : take.mediaKind === "audio" ? AudioLines : ImageIcon;
  const kindText = take.mediaKind === "video" ? "视频候选" : take.mediaKind === "audio" ? "音频候选" : "图像候选";
  return (
    <div className="aspect-video [&_.st-media]:size-full rounded-lg bg-hover flex flex-col items-center justify-center gap-1 text-muted" aria-label={kindText}>
      <IconComp size={20} aria-hidden />
      <span className="text-caption">
        {kindText} · v{take.version}
      </span>
    </div>
  );
}

export function StudioTakeCompareBlock({
  spec,
  notes,
  streaming,
  readOnly,
  nested,
}: StudioWorkflowBlockProps<StudioTakeCompareSpec>) {
  const bridge = useEffectiveStudioIui(spec.projectId, { readOnly, streaming });
  const studioIui = bridge.actions;
  const canAct = !readOnly && !streaming && !!studioIui && !studioIui.actionsPending;
  const canOpenStudio = !readOnly && !streaming && Boolean(bridge.auth);
  const liveNode = studioIui?.nodes.find((n) => n.id === spec.nodeId);

  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [adoptedId, setAdoptedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const currentAdopted = adoptedId ?? liveNode?.activeTakeId ?? null;

  const handleSelect = async (takeId: string) => {
    if (!canAct || !studioIui || selectingId) return;
    setSelectingId(takeId);
    setError(null);
    try {
      await studioIui.selectTake(spec.nodeId, takeId);
      setAdoptedId(takeId);
    } catch (err) {
      setError(userFacingError(err, "采纳候选版本失败"));
    } finally {
      setSelectingId(null);
    }
  };

  const cols = Math.min(4, Math.max(2, spec.takes.length));

  return (
    <Frame
      kind="studio_take_compare"
      title={spec.title ?? (spec.nodeLabel ? `${spec.nodeLabel} · 候选对比` : "候选结果对比")}
      subtitle={spec.subtitle ?? `共 ${spec.takes.length} 个候选版本`}
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() => studioWorkflowToMarkdown(spec)}
      actions={
        canAct || (!bridge.inStudio && canOpenStudio && bridge.projectId) ? (
          <>
            {canAct && (
              <button
                type="button"
                className="oc-iui-text-btn"
                aria-label="定位节点"
                onClick={() => studioIui?.focusNode(spec.nodeId)}
              >
                <Crosshair size={13} aria-hidden />
                定位
              </button>
            )}
            <OpenInStudioLink projectId={bridge.projectId} inStudio={bridge.inStudio} canOpen={canOpenStudio} />
          </>
        ) : undefined
      }
    >
      <div className={SWI_BODY}>
        {bridge.unavailableNote && <p className="text-meta text-muted">{bridge.unavailableNote}</p>}
        <div
          className={cn(
            "grid grid-cols-1 @[321px]:grid-cols-2 gap-2",
            cols === 3 && "@[440px]:grid-cols-3",
            cols === 4 && "@[440px]:grid-cols-4",
          )}
          data-cols={cols}
        >
          {spec.takes.map((take) => {
            const isAdopted = currentAdopted === take.takeId;
            return (
              <div
                key={take.takeId}
                className={cn(
                  SWI_CARD,
                  take.recommended && SWI_CARD_REC,
                  isAdopted && SWI_CARD_ADOPTED,
                )}
              >
                <TakeMediaPreview take={take} nodeId={spec.nodeId} auth={bridge.auth} takes={bridge.view?.takes} />

                <div className="flex flex-wrap items-center gap-1">
                  <span className={swiPillClass(undefined, "tabular-nums")}>v{take.version}</span>
                  {take.recommended && (
                    <span className={swiPillClass("run")} data-tone="run">
                      <Sparkles size={11} aria-hidden />
                      推荐
                    </span>
                  )}
                  {isAdopted && (
                    <span className={swiPillClass("ok")} data-tone="ok">
                      <Check size={11} aria-hidden />
                      已采纳
                    </span>
                  )}
                  {take.qaScore !== undefined && (
                    <span className={swiPillClass(qaTone(take.qaScore), "tabular-nums")} data-tone={qaTone(take.qaScore)}>
                      QA {take.qaScore}
                    </span>
                  )}
                </div>

                <div className="min-w-0 flex flex-col gap-0.5">
                  <div className="text-section font-semibold text-fg truncate">
                    {take.label ?? `候选 v${take.version}`}
                  </div>
                  {take.model && <div className="text-caption text-faint truncate">{take.model}</div>}
                  {take.qaNote && <p className="text-meta text-muted">{take.qaNote}</p>}
                </div>

                {canAct && (
                  <button
                    type="button"
                    className={cn(
                      "oc-iui-btn mt-auto w-full inline-flex items-center justify-center gap-1.5",
                      (take.recommended || !currentAdopted) && !isAdopted && "is-primary",
                    )}
                    disabled={selectingId !== null}
                    onClick={() => void handleSelect(take.takeId)}
                  >
                    {selectingId === take.takeId ? (
                      <Loader2 size={14} className="animate-spin shrink-0" aria-hidden />
                    ) : isAdopted ? (
                      <Check size={14} className="shrink-0" aria-hidden />
                    ) : null}
                    <span>{selectingId === take.takeId ? "采纳中…" : isAdopted ? "已采纳" : "采纳并通往下游"}</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {error && (
          <div className={SWI_ERROR} role="alert">
            {error}
          </div>
        )}
      </div>
    </Frame>
  );
}

// ── 4. StudioStoryboardProBlock ───────────────────────────────────────────

const SPEEDS = [4.0, 4.5, 5.2] as const;
const SPEED_LABELS = ["沉稳 4字/s", "标准 4.5字/s", "轻快 5.2字/s"];

export function StudioStoryboardProBlock({
  spec,
  notes,
  streaming,
  readOnly,
  nested,
}: StudioWorkflowBlockProps<StudioStoryboardProSpec>) {
  const bridge = useEffectiveStudioIui(spec.projectId, { readOnly, streaming, allowAutoCreate: true });
  const studioIui = bridge.actions;
  const canAct = !readOnly && !streaming && !!studioIui && !studioIui.actionsPending;
  const canOpenStudio = !readOnly && !streaming && Boolean(bridge.auth);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const initialSpeed = SPEEDS.reduce<number>((best, speed, i) =>
    Math.abs(speed - spec.cps) < Math.abs(SPEEDS[best]! - spec.cps) ? i : best, 0);
  const [speedIdx, setSpeedIdx] = useState(initialSpeed);
  const [speedDirty, setSpeedDirty] = useState(false);
  const [editedLines, setEditedLines] = useState<Record<number, string>>({});
  const [editedPrompts, setEditedPrompts] = useState<Record<number, string>>({});
  const cps = SPEEDS[speedIdx]!;
  const proposalKey = useMemo(() => proposalGroup(buildStoryboardWorkflowPatch({
    title: spec.title, aspect: spec.aspect, defaultAspect: studioIui?.view.project.aspect,
    shots: spec.shots.map(sh => ({
      ...sh, duration: sh.duration ?? Math.round(sh.line.replace(/\s+/g, "").length / SPEEDS[initialSpeed]!),
    })),
  })), [spec, studioIui?.view.project.aspect, initialSpeed]);
  const baseShots = useMemo(() => savedStoryboardShots(proposalKey, spec.shots, studioIui?.nodes ?? []) ?? spec.shots,
    [proposalKey, spec.shots, studioIui?.nodes]);
  const lines = baseShots.map((sh, i) => editedLines[i] ?? sh.line);
  const prompts = baseShots.map((sh, i) => editedPrompts[i] ?? sh.prompt);
  const estimates = baseShots.map((sh, i) => {
    const text = lines[i] ?? sh.line;
    const charCount = text.replace(/\s+/g, "").length;
    if ((!speedDirty && editedLines[i] === undefined && sh.duration !== undefined) || (charCount === 0 && sh.duration !== undefined)) {
      return sh.duration ?? 2;
    }
    return Math.max(2, Math.round((charCount || 1) / cps));
  });

  const ranges = baseShots.map(sh => videoRange(selectedVideo(
    studioIui?.providers, studioIui?.view.project.settings, "", sh.videoModel ?? "",
  )));
  const durations = estimates.map((sec, i) => ranges[i]!.nearest(sec));
  const totalChars = lines.reduce((sum, l) => sum + l.replace(/\s+/g, "").length, 0);
  const totalSec = durations.reduce((sum, d) => sum + d, 0);

  const currentShots = baseShots.map((sh, i) => ({
    no: sh.no,
    ...(sh.title ? { title: sh.title } : {}),
    ...(sh.shotType ? { shotType: sh.shotType } : {}),
    line: lines[i] ?? sh.line,
    prompt: prompts[i] ?? sh.prompt,
    duration: durations[i]!,
    ...(sh.imageModel ? { imageModel: sh.imageModel } : {}),
    ...(sh.videoModel ? { videoModel: sh.videoModel } : {}),
  }));

  const patch = buildStoryboardWorkflowPatch({
    title: spec.title, aspect: spec.aspect, defaultAspect: studioIui?.view.project.aspect,
    shots: currentShots, proposalKey,
  });
  const binding = useProposalBinding(studioIui, patch);
  const editable = canAct && (!binding || saving) && !saved && !bridge.loading;
  const inEditor = editing && editable;
  const invalid = currentShots.some(sh => !sh.prompt.trim() && !sh.line.trim());

  const subtitle =
    spec.subtitle ??
    [
      `共 ${spec.shots.length} 镜`,
      ...(totalChars ? [`口播 ${totalChars} 字`] : []),
      `预计总长 ${fmtClock(totalSec)}`,
      ...(spec.aspect ? [spec.aspect] : []),
    ].join(" · ");

  return (
    <Frame
      kind="studio_storyboard_pro"
      title={spec.title ?? "专业分镜脚本"}
      subtitle={subtitle}
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() =>
        studioWorkflowToMarkdown({
          ...spec,
          cps,
          shots: currentShots,
        })
      }
      actions={
        <>
          {editable && (
            <button type="button" className="oc-iui-text-btn" disabled={saving}
              onClick={() => setEditing(v => !v)}>{inEditor ? "预览分镜" : "编辑分镜"}</button>
          )}
          <OpenInStudioLink projectId={bridge.projectId} inStudio={bridge.inStudio} canOpen={canOpenStudio} />
        </>
      }
    >
      <div className="oc-iui-shot-list oc-iui-studio-shots">
        {bridge.unavailableNote && <p className="text-meta text-muted">{bridge.unavailableNote}</p>}
        {inEditor && (
          <div className="flex flex-wrap items-center justify-between gap-1 text-caption text-muted">
            按语速估算镜头时长
            <Segmented
              role="radiogroup"
              items={SPEED_LABELS}
              value={speedIdx}
              onChange={i => {
                setSpeedIdx(i);
                setSpeedDirty(true);
              }}
              label="语速"
              className="is-compact"
            />
          </div>
        )}
        {currentShots.slice(0, inEditor || showAll ? undefined : 3).map((sh, i) => {
          const chars = sh.line.replace(/\s+/g, "").length;
          const sec = durations[i]!;
          return (
            <section key={sh.no + ":" + i} className="oc-iui-studio-shot">
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="shrink-0 text-caption font-medium text-accent">镜 {sh.no}</span>
                <strong className="min-w-0 flex-1 text-body font-semibold text-fg">{sh.title || sh.shotType || "镜头"}</strong>
                <span className="shrink-0 text-caption text-muted tabular-nums">{sec} 秒</span>
              </div>
              {sh.title && sh.shotType && <div className="text-caption text-muted">{sh.shotType}</div>}
              {inEditor ? (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-caption text-muted">画面提示词</span>
                    <textarea className="oc-iui-textarea" aria-label={'镜 ' + sh.no + ' 画面 Prompt'}
                      rows={3} value={sh.prompt} disabled={saving} maxLength={1500}
                      onChange={e => setEditedPrompts(prev => ({ ...prev, [i]: e.target.value }))} />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-caption text-muted">口播台词 · {chars} 字 · 预计 {sec} 秒</span>
                    <textarea className="oc-iui-textarea oc-iui-shot-line" aria-label={'镜 ' + sh.no + ' 口播台词'}
                      rows={2} value={sh.line} disabled={saving} maxLength={1000} placeholder="不需要口播可留空"
                      onChange={e => setEditedLines(prev => ({ ...prev, [i]: e.target.value }))} />
                  </label>
                  {estimates[i] !== sec && <span className="text-caption text-muted">单镜支持 {ranges[i]!.step > 1 ? ranges[i]!.seconds.join("、") : `${ranges[i]!.min}–${ranges[i]!.max}`} 秒，已调整时长。</span>}
                </>
              ) : (
                <>
                  {sh.prompt && sh.prompt !== sh.line && <p className="m-0 text-body leading-relaxed">{sh.prompt}</p>}
                  {sh.line && <p className="m-0 border-l-2 border-border pl-2 text-meta leading-relaxed text-muted">旁白 · {sh.line}</p>}
                </>
              )}
              {(sh.imageModel || sh.videoModel) && (
                <div className="text-caption text-muted">{[sh.imageModel, sh.videoModel].filter(Boolean).join(" · ")}</div>
              )}
            </section>
          );
        })}
        {!inEditor && currentShots.length > 3 && (
          <button type="button" className="oc-iui-text-btn" onClick={() => setShowAll(prev => !prev)}>
            {showAll ? "收起分镜" : "查看其余 " + (currentShots.length - 3) + " 镜"}
          </button>
        )}
        {!binding && !saved && totalChars / cps > totalSec + 1 && (
          <span className="text-caption text-muted">旁白约需 {Math.ceil(totalChars / cps)} 秒，比画面长。可精简台词或按语速调整时长。</span>
        )}
        {invalid && <span role="alert" className="text-meta text-danger">请为每个镜头填写画面或口播。</span>}
        {canAct && studioIui && (
          <StudioProposalControls
            key={studioIui.directorTurn?.id ?? spec.projectId}
            studio={studioIui}
            binding={binding}
            disabled={invalid || bridge.loading || !!notes.length}
            storyboard
            onBusy={setSaving}
            onSaved={() => setSaved(true)}
            save={() => studioIui.expandStoryboardToWorkflow({
              title: spec.title, aspect: spec.aspect, shots: currentShots, proposalKey,
            })}
          />
        )}
      </div>
    </Frame>
  );
}

// ── 5. StudioRunConsoleBlock ──────────────────────────────────────────────

const STATUS_META: Record<WorkflowNode["status"], { label: string; tone: "ok" | "run" | "bad" | "warn" | "idle" }> = {
  idle: { label: "待运行", tone: "idle" },
  queued: { label: "排队中", tone: "warn" },
  running: { label: "运行中", tone: "run" },
  succeeded: { label: "已完成", tone: "ok" },
  failed: { label: "失败", tone: "bad" },
  canceled: { label: "已取消", tone: "idle" },
};

export function StudioRunConsoleBlock({
  spec,
  notes,
  streaming,
  readOnly,
  nested,
}: StudioWorkflowBlockProps<StudioRunConsoleSpec>) {
  const bridge = useEffectiveStudioIui(spec.projectId, { readOnly, streaming });
  const studioIui = bridge.actions;
  const canAct = !readOnly && !streaming && !!studioIui && !studioIui.actionsPending;
  const canOpenStudio = !readOnly && !streaming && Boolean(bridge.auth);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const targetNodes = useMemo(() => {
    if (!studioIui) return [];
    if (spec.nodeIds.length > 0) {
      const byId = new Map(studioIui.nodes.map((n) => [n.id, n]));
      return spec.nodeIds.map((id) => byId.get(id)).filter((n): n is WorkflowNode => Boolean(n));
    }
    return studioIui.nodes.filter((n) => n.status !== "idle");
  }, [studioIui, spec.nodeIds]);

  const doneCount = targetNodes.filter((n) => n.status === "succeeded" && !n.stale).length;
  const failedCount = targetNodes.filter((n) => n.status === "failed").length;
  const overallPct =
    targetNodes.length > 0
      ? Math.round(targetNodes.reduce((sum, n) => sum + workflowNodePercent(n), 0) / targetNodes.length)
      : 0;

  const handleRetry = async (nodeId: string) => {
    if (!canAct || !studioIui || retryingId) return;
    setRetryingId(nodeId);
    setError(null);
    try {
      await studioIui.runNodes("single", [nodeId]);
    } catch (err) {
      setError(userFacingError(err, "重试节点失败"));
    } finally {
      setRetryingId(null);
    }
  };

  return (
    <Frame
      kind="studio_run_console"
      title={spec.title ?? "工作流运行控制台"}
      subtitle={
        spec.subtitle ??
        (studioIui
          ? `${doneCount} / ${targetNodes.length} 已完成${failedCount > 0 ? ` · ${failedCount} 失败` : ""}`
          : spec.nodeIds.length > 0
            ? `监控 ${spec.nodeIds.length} 个节点`
            : "工作流执行状态")
      }
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() => studioWorkflowToMarkdown(spec)}
      actions={
        !bridge.inStudio && canOpenStudio && bridge.projectId ? (
          <OpenInStudioLink projectId={bridge.projectId} inStudio={bridge.inStudio} canOpen={canOpenStudio} />
        ) : undefined
      }
    >
      <div className={SWI_BODY}>
        {spec.summary && <p className="text-body text-muted">{spec.summary}</p>}
        {bridge.unavailableNote && <p className="text-meta text-muted">{bridge.unavailableNote}</p>}
        {!studioIui ? (
          <div className="p-2.5 rounded-xl border border-border bg-hover flex flex-col gap-1.5 text-meta text-muted">
            {bridge.loading ? (
              <span>正在同步项目实时进度…</span>
            ) : spec.nodeIds.length > 0 ? (
              <span>共 {spec.nodeIds.length} 个生成步骤，请在媒体工坊画布中查看实时进度。</span>
            ) : (
              <span>请在媒体工坊画布中查看各节点实时运行状态。</span>
            )}
          </div>
        ) : targetNodes.length === 0 ? (
          <div className="p-2.5 rounded-xl border border-border bg-hover text-meta text-muted">
            {bridge.loading ? "正在同步项目实时进度…" : "当前暂无运行中的节点。"}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {targetNodes.map((n) => {
              const st = STATUS_META[n.status];
              const pct = workflowNodePercent(n);
              const kindInfo = WORKFLOW_NODE_SPECS[n.kind];
              const canRetry = (n.status === "failed" || n.status === "canceled") &&
                !workflowResultUncertain(n.lastError) && studioIui.view.project.status !== "paused";
              const barTone = n.status === "succeeded" ? "ok" : n.status === "failed" ? "bad" : "run";
              return (
                <div key={n.id} className={SWI_CARD}>
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={SWI_NODE_CLS} style={swiNodeStyle(kindInfo.category)} data-cat={kindInfo.category}>
                      {kindInfo.shortLabel}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-section font-semibold text-fg">{n.label}</span>
                    <span className={swiPillClass(st.tone)} data-tone={st.tone}>
                      {n.status === "running" && <Loader2 size={11} className="animate-spin" aria-hidden />}
                      {n.stale && n.status === "succeeded" ? "待更新" : n.progressLabel || st.label}
                    </span>
                    <span className="text-caption text-faint tabular-nums">{pct}%</span>
                  </div>

                  <div
                    className="h-1.5 rounded-full bg-[var(--iui-track)] overflow-hidden"
                    data-tone={barTone}
                  >
                    <span className={swiBarFillClass(barTone)} style={{ width: `${pct}%` }} />
                  </div>

                  {n.lastError && <div className={SWI_ERROR}>{workflowFailureText(n.lastError)}</div>}

                  {canAct && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="oc-iui-text-btn"
                        aria-label={`定位 ${n.label}`}
                        onClick={() => studioIui.focusNode(n.id)}
                      >
                        <Crosshair size={13} aria-hidden />
                        定位
                      </button>
                      {canRetry && (
                        <button
                          type="button"
                          className="oc-iui-text-btn"
                          aria-label={`重试 ${n.label}`}
                          disabled={retryingId === n.id}
                          onClick={() => void handleRetry(n.id)}
                        >
                          {retryingId === n.id ? (
                            <Loader2 size={13} className="animate-spin" aria-hidden />
                          ) : (
                            <RotateCcw size={13} aria-hidden />
                          )}
                          重试
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {error && (
          <div className={SWI_ERROR} role="alert">
            {error}
          </div>
        )}

        {canAct && studioIui && spec.nodeIds.length > 0 && targetNodes.some(n => n.status === "idle" || n.stale || n.status === "failed" || n.status === "canceled") && (
          <StudioProposalControls studio={studioIui} binding={{ ids: spec.nodeIds, director: true }} />
        )}
        {studioIui && targetNodes.length > 0 && (
          <div className="p-2.5 rounded-xl border border-border bg-hover flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-meta tabular-nums">
              <span className="text-muted">总体进度 · {doneCount}/{targetNodes.length} 完成</span>
              <span className="font-semibold text-fg">{overallPct}%</span>
            </div>
            <div
              className="h-1.5 rounded-full bg-[var(--iui-track)] overflow-hidden"
              role="progressbar"
              aria-label="总运行进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={overallPct}
              data-tone={failedCount > 0 ? "bad" : doneCount === targetNodes.length ? "ok" : "run"}
            >
              <span
                className={swiBarFillClass(failedCount > 0 ? "bad" : doneCount === targetNodes.length ? "ok" : "run")}
                style={{ width: `${overallPct}%` }}
              />
            </div>
          </div>
        )}
      </div>
    </Frame>
  );
}

// ── 6. StudioAssetPickerBlock ─────────────────────────────────────────────

const PICKER_TITLES: Record<StudioAssetPickerKind, string> = {
  image: "素材图片选择",
  audio: "音频素材选择",
  voice: "配音音色选择",
  music: "背景配乐选择",
  character: "角色设定选择",
};

const PICKER_KIND_LABELS: Record<StudioAssetPickerKind, string> = {
  image: "图片",
  audio: "音频",
  voice: "音色",
  music: "配乐",
  character: "角色",
};

function assetKindIcon(kind: StudioAssetPickerKind): ReactNode {
  switch (kind) {
    case "voice":
      return <Mic size={18} aria-hidden />;
    case "music":
      return <Music size={18} aria-hidden />;
    case "audio":
      return <Volume2 size={18} aria-hidden />;
    case "character":
      return <User size={18} aria-hidden />;
    case "image":
      return <ImageIcon size={18} aria-hidden />;
  }
}

function StudioAssetPickerItemCard({
  item,
  isBound,
  bindingId,
  auth,
  takes,
  developerMode,
  canAct,
  doneLabel,
  actionLabel,
  onBind,
}: {
  item: StudioAssetPickerSpec["items"][number];
  isBound: boolean;
  bindingId: string | null;
  auth: ReturnType<typeof useEffectiveStudioIui>["auth"];
  takes: NonNullable<ReturnType<typeof useEffectiveStudioIui>["view"]>["takes"] | undefined;
  developerMode: boolean;
  canAct: boolean;
  doneLabel: string;
  actionLabel: string;
  onBind: () => void;
}) {
  const isImgThumb = !!auth && !!item.blobSha && (item.kind === "image" || item.kind === "character");
  return (
    <div className={cn(SWI_CARD, isBound && SWI_CARD_ADOPTED)}>
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="[&_.st-media]:size-full w-10 h-10 rounded-lg bg-hover flex items-center justify-center shrink-0 overflow-hidden text-muted">
          {isImgThumb && auth && item.blobSha ? (
            <MediaThumb
              auth={auth}
              take={syntheticTake(takes, {
                takeId: item.id,
                ownerId: item.id,
                version: 1,
                blobSha: item.blobSha,
                mediaKind: "image",
              })}
            />
          ) : (
            assetKindIcon(item.kind)
          )}
        </div>

        <div className="min-w-0 flex-1 flex flex-col gap-0.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-section font-semibold text-fg truncate">{item.name}</span>
            <span className={swiPillClass()}>{PICKER_KIND_LABELS[item.kind]}</span>
            {item.durationSec !== undefined && (
              <span className={swiPillClass(undefined, "tabular-nums")}>{fmtClock(item.durationSec)}</span>
            )}
          </div>
          {(item.subtitle || (developerMode && item.providerId)) && (
            <div className="text-meta text-muted truncate">
              {[item.subtitle, developerMode ? item.providerId : undefined].filter(Boolean).join(" · ")}
            </div>
          )}
        </div>

        {canAct && (
          <button
            type="button"
            className={cn("oc-iui-btn shrink-0", !isBound && "is-primary")}
            disabled={bindingId !== null}
            onClick={onBind}
          >
            {bindingId === item.id ? (
              <Loader2 size={13} className="animate-spin" aria-hidden />
            ) : isBound ? (
              <Check size={13} aria-hidden />
            ) : null}
            {bindingId === item.id ? "处理中…" : isBound ? doneLabel : actionLabel}
          </button>
        )}
      </div>
    </div>
  );
}

export function StudioAssetPickerBlock({
  spec,
  notes,
  streaming,
  readOnly,
  nested,
}: StudioWorkflowBlockProps<StudioAssetPickerSpec>) {
  const bridge = useEffectiveStudioIui(spec.projectId, {
    readOnly,
    streaming,
    allowAutoCreate: !spec.targetNodeId,
  });
  const studioIui = bridge.actions;
  const canAct = !readOnly && !streaming && !!studioIui && !studioIui.actionsPending;
  const canOpenStudio = !readOnly && !streaming && Boolean(bridge.auth);
  const targetNode = spec.targetNodeId
    ? studioIui?.nodes.find((n) => n.id === spec.targetNodeId)
    : undefined;

  const [bindingId, setBindingId] = useState<string | null>(null);
  const [boundIds, setBoundIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  const handleBind = async (item: StudioAssetPickerSpec["items"][number]) => {
    if (!canAct || !studioIui || bindingId) return;
    setBindingId(item.id);
    setError(null);
    try {
      await studioIui.bindAsset({
        ...(spec.targetNodeId ? { targetNodeId: spec.targetNodeId } : {}),
        ...(spec.targetPort ? { targetPort: spec.targetPort } : {}),
        kind: item.kind,
        id: item.id,
        name: item.name,
        ...(item.blobSha ? { blobSha: item.blobSha } : {}),
        ...(item.voiceId ? { voiceId: item.voiceId } : {}),
        ...(item.providerId ? { providerId: item.providerId } : {}),
        ...(item.trackId ? { trackId: item.trackId } : {}),
      });
      setBoundIds((prev) => new Set(prev).add(item.id));
    } catch (err) {
      setError(userFacingError(err, "绑定媒体资产失败"));
    } finally {
      setBindingId(null);
    }
  };

  const [developerMode] = useDeveloperMode();
  const actionLabel = spec.targetNodeId ? "绑定到目标节点" : "添加到画布";
  const doneLabel = spec.targetNodeId ? "已绑定" : "已添加";
  const targetPortLabel = workflowPortLabel(spec.targetPort, developerMode);

  return (
    <Frame
      kind="studio_asset_picker"
      title={spec.title ?? PICKER_TITLES[spec.kind]}
      subtitle={
        spec.subtitle ??
        (targetNode
          ? `目标节点：${targetNode.label}${targetPortLabel ? ` · ${targetPortLabel}` : ""}`
          : spec.targetNodeId
            ? developerMode
              ? `目标节点：${spec.targetNodeId}`
              : "绑定到选定节点"
            : `共 ${spec.items.length} 项可选`)
      }
      notes={notes}
      streaming={streaming}
      nested={nested}
      copyText={() => studioWorkflowToMarkdown(spec)}
      actions={
        !bridge.inStudio && canOpenStudio && bridge.projectId ? (
          <OpenInStudioLink projectId={bridge.projectId} inStudio={bridge.inStudio} canOpen={canOpenStudio} />
        ) : undefined
      }
    >
      <div className={SWI_BODY}>
        {bridge.unavailableNote && <p className="text-meta text-muted">{bridge.unavailableNote}</p>}
        <div className="flex flex-col gap-2">
          {spec.items.map((item) => (
            <StudioAssetPickerItemCard
              key={item.id}
              item={item}
              isBound={boundIds.has(item.id)}
              bindingId={bindingId}
              auth={bridge.auth}
              takes={bridge.view?.takes}
              developerMode={developerMode}
              canAct={canAct}
              doneLabel={doneLabel}
              actionLabel={actionLabel}
              onBind={() => void handleBind(item)}
            />
          ))}
        </div>

        {error && (
          <div className={SWI_ERROR} role="alert">
            {error}
          </div>
        )}
      </div>
    </Frame>
  );
}

// ── 统一分发器 ────────────────────────────────────────────────────────────

export function renderStudioWorkflowSpec(
  spec: StudioWorkflowIuiSpec,
  p: { notes: string[]; streaming: boolean; nested?: boolean },
  readOnly?: boolean,
): ReactNode {
  switch (spec.type) {
    case "studio_workflow_patch":
      return <StudioWorkflowPatchBlock spec={spec} {...p} readOnly={readOnly} />;
    case "studio_node_inspector":
      return <StudioNodeInspectorBlock spec={spec} {...p} readOnly={readOnly} />;
    case "studio_take_compare":
      return <StudioTakeCompareBlock spec={spec} {...p} readOnly={readOnly} />;
    case "studio_storyboard_pro":
      return <StudioStoryboardProBlock spec={spec} {...p} readOnly={readOnly} />;
    case "studio_run_console":
      return <StudioRunConsoleBlock spec={spec} {...p} readOnly={readOnly} />;
    case "studio_asset_picker":
      return <StudioAssetPickerBlock spec={spec} {...p} readOnly={readOnly} />;
    case "studio_project_card":
      return <StudioProjectCardBlock spec={spec} {...p} readOnly={readOnly} />;
  }
}

export function hasStudioWorkflowContent(spec: StudioWorkflowIuiSpec): boolean {
  switch (spec.type) {
    case "studio_workflow_patch":
      return spec.nodes.length > 0 || spec.edges.length > 0;
    case "studio_node_inspector":
      return spec.nodeId.length > 0;
    case "studio_take_compare":
      return spec.takes.length > 0;
    case "studio_storyboard_pro":
      return spec.shots.length > 0;
    case "studio_run_console":
      return true;
    case "studio_asset_picker":
      return spec.items.length > 0;
    case "studio_project_card":
      return Boolean(spec.projectId || spec.title || spec.summary || spec.outputs.length > 0);
  }
}
