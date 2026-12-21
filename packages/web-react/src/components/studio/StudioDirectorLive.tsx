// OCV5-1378 Live Director Copilot panel with real-time ProcessDisclosure timeline,
// canvas focus sync, and interactive Studio Intelligent UI blocks.

import { DEFAULT_CODEX_ENGINE_MODEL } from "@openclaude/protocol/engineModels";
import {
  ArrowUp,
  AtSign,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Crosshair,
  Loader2,
  PanelRightClose,
  Sparkles,
  Square,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ChatInteractionContext } from "../../lib/chat/tool/context";
import { budgetPercent, formatCredits } from "../../lib/studio/format";
import { type StudioIuiActions, StudioIuiContext } from "../../lib/studio/iuiContext";
import type { ProvidersView, StudioProjectView } from "../../lib/studio/types";
import {
  type DirectorReference,
  type DirectorStep,
  type DirectorTurnRecord,
  WORKFLOW_NODE_SPECS,
  type WorkflowNode,
} from "../../lib/studio/workflowTypes";
import { Markdown, prefetchMarkdownImpl } from "../Markdown";
import { AtelierIcon } from "../ui/AtelierIcons";

const NODE_CHIP_CLS =
  "inline-flex items-center gap-1 px-[7px] py-[2px] rounded-full text-caption border border-border bg-surface text-fg cursor-pointer hover:border-accent hover:text-accent";

export interface StudioDirectorLiveProps {
  view: StudioProjectView;
  providers?: ProvidersView;
  nodes: readonly WorkflowNode[];
  selectedNodeIds: readonly string[];
  turns: readonly DirectorTurnRecord[];
  streaming: boolean;
  streamError?: string;
  studioIui: StudioIuiActions;
  onSelectNodes: (ids: string[]) => void;
  onFocusNode: (nodeId: string) => void;
  onSend: (input: {
    text: string;
    selectedNodeIds?: string[];
    references?: DirectorReference[];
    autoExecute?: boolean;
  }) => Promise<void>;
  onStop: () => void;
  onClose: () => void;
  onOpenSettings?: () => void;
  focusSeq: number;
  draftSeed?: { seq: number; text: string } | null;
}

const QUICK_STARTERS = [
  "帮我搭一条 3 镜电影感短视频工作流，并给出分镜卡片",
  "检查当前工作流的连线和提示词，优化参数并标出改进点",
  "给当前画面增加一路双模型 A/B 对比分支，方便挑最好的一版",
  "为已生成的视频配上情绪旁白、原创配乐和自动字幕后合成",
];

function stripIncompleteToolTags(text: string): string {
  return text
    .replace(/<studio_tool>[\s\S]*?<\/studio_tool>/g, "")
    .replace(/<studio_tool>[\s\S]*$/g, "")
    .trimStart();
}

function useElapsedSeconds(active: boolean, startedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !startedAt) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [active, startedAt]);
  if (!startedAt) return 0;
  return Math.max(0, (now - startedAt) / 1000);
}

const ProcessTimeline = memo(function ProcessTimeline({
  steps,
  streaming,
  status,
  costCredits,
  nodesById,
  onFocusNode,
}: {
  steps: readonly DirectorStep[];
  streaming: boolean;
  status: DirectorTurnRecord["status"];
  costCredits: string;
  nodesById: ReadonlyMap<string, WorkflowNode>;
  onFocusNode: (id: string) => void;
}) {
  const [open, setOpen] = useState(streaming);
  const prevStreaming = useRef(streaming);
  useEffect(() => {
    if (streaming && !prevStreaming.current) setOpen(true);
    prevStreaming.current = streaming;
  }, [streaming]);

  const fallbackStartRef = useRef<number | null>(null);
  if (streaming && fallbackStartRef.current === null) {
    fallbackStartRef.current = Date.now();
  } else if (!streaming && fallbackStartRef.current !== null) {
    fallbackStartRef.current = null;
  }
  const firstStart = steps[0]?.startedAt ?? fallbackStartRef.current;
  const lastEnd = steps.reduce((acc, s) => Math.max(acc, s.finishedAt ?? 0), 0);
  const liveSec = useElapsedSeconds(streaming, firstStart);
  const totalSec = streaming
    ? liveSec
    : firstStart && lastEnd > firstStart
      ? (lastEnd - firstStart) / 1000
      : steps.reduce((sum, s) => sum + (s.durationMs ?? 0) / 1000, 0);

  const runningStep = [...steps].reverse().find((s) => s.status === "running");
  const toolCount = steps.filter((s) => s.kind === "tool").length;
  const headerLabel = streaming
    ? runningStep
      ? runningStep.kind === "thinking"
        ? "导演正在思考规划…"
        : runningStep.title
      : "正在连接导演模型…"
    : status === "failed"
      ? "调用未完成"
      : toolCount > 0
        ? `已完成 ${toolCount} 步工具调用`
        : "导演思考过程";

  const creditsNum = Number(costCredits) || 0;

  return (
    <div
      className="border border-border rounded-lg bg-bg/65 overflow-hidden data-[streaming=true]:border-accent/45"
      data-streaming={streaming}
      data-status={status}
    >
      <button
        type="button"
        className="w-full flex items-center gap-[7px] px-2.5 py-2 border-0 bg-transparent text-fg text-meta font-medium cursor-pointer text-left"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="inline-flex items-center text-accent" aria-hidden="true">
          {streaming ? (
            <Loader2 size={14} className="animate-spin motion-reduce:animate-none" />
          ) : status === "failed" ? (
            <XCircle size={14} className="text-danger" />
          ) : (
            <CheckCircle2 size={14} className="text-success" />
          )}
        </span>
        <span className="flex-1 min-w-0 truncate">{headerLabel}</span>
        <span className="text-caption text-muted tabular-nums whitespace-nowrap">
          {totalSec > 0 ? `${totalSec.toFixed(1)}s` : ""}
          {creditsNum > 0 ? ` · ${formatCredits(costCredits)} 积分` : ""}
        </span>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>

      {open && (
        <ol className="list-none m-0 px-2.5 py-2 flex flex-col gap-2 border-t border-border">
          {steps.length === 0 && streaming && (
            <li className="flex items-start gap-2 text-meta">
              <span className="mt-0.5 text-accent shrink-0">
                <Brain size={13} />
              </span>
              <div className="flex-1 min-w-0 flex flex-col gap-1">
                <div className="flex items-center justify-between gap-1.5">
                  <strong className="font-medium text-meta">分析当前画布与需求…</strong>
                </div>
              </div>
            </li>
          )}
          {steps.map((step) => (
            <li key={step.id} className="flex items-start gap-2 text-meta" data-kind={step.kind}>
              <span className={`mt-0.5 shrink-0 ${step.status === "running" ? "text-accent" : "text-muted"}`}>
                {step.status === "running" ? (
                  <Loader2 size={13} className="animate-spin motion-reduce:animate-none" />
                ) : step.status === "failed" ? (
                  <XCircle size={13} className="text-danger" />
                ) : step.kind === "thinking" ? (
                  <Brain size={13} />
                ) : (
                  <Wrench size={13} />
                )}
              </span>
              <div className="flex-1 min-w-0 flex flex-col gap-1">
                <div className="flex items-center justify-between gap-1.5">
                  <strong className="font-medium text-meta">{step.title}</strong>
                  {step.durationMs !== undefined && step.durationMs > 0 && (
                    <span className="text-caption text-muted tabular-nums">{(step.durationMs / 1000).toFixed(1)}s</span>
                  )}
                </div>
                {step.summary && <p className="m-0 text-meta text-muted leading-[1.45]">{step.summary}</p>}
                {step.kind === "thinking" && step.detail && (
                  <p className="m-0 text-caption leading-[1.45] text-muted bg-surface border-l-2 border-border px-2 py-[5px] rounded-sm whitespace-pre-wrap max-h-24 overflow-y-auto">
                    {step.detail.slice(-420)}
                  </p>
                )}
                {step.kind === "tool" && step.status === "failed" && step.detail && (
                  <p className="m-0 text-meta text-danger">{step.detail}</p>
                )}
                {step.targetNodeIds && step.targetNodeIds.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-0.5">
                    {step.targetNodeIds.slice(0, 6).map((nid) => {
                      const n = nodesById.get(nid);
                      return (
                        <button
                          key={nid}
                          type="button"
                          className={NODE_CHIP_CLS}
                          onClick={() => onFocusNode(nid)}
                          title="定位到画布节点"
                        >
                          <Crosshair size={11} />
                          {n ? n.label : nid.slice(0, 8)}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
});

export function StudioDirectorLive(props: StudioDirectorLiveProps) {
  const {
    view,
    providers,
    nodes,
    selectedNodeIds,
    turns,
    streaming,
    streamError,
    studioIui,
    onSelectNodes,
    onFocusNode,
    onSend,
    onStop,
    onClose,
    onOpenSettings,
    focusSeq,
    draftSeed,
  } = props;

  const { project } = view;
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const selectedNodes = useMemo(
    () => selectedNodeIds.map((id) => nodesById.get(id)).filter((n): n is WorkflowNode => Boolean(n)),
    [selectedNodeIds, nodesById],
  );
  const unselectedNodes = useMemo(
    () => nodes.filter((n) => !selectedNodeIds.includes(n.id)),
    [nodes, selectedNodeIds],
  );

  useEffect(() => {
    void prefetchMarkdownImpl();
  }, []);

  useEffect(() => {
    if (focusSeq > 0) inputRef.current?.focus({ preventScroll: true });
  }, [focusSeq]);

  useEffect(() => {
    if (!draftSeed?.seq) return;
    setDraft(draftSeed.text);
    inputRef.current?.focus({ preventScroll: true });
  }, [draftSeed]);

  useEffect(() => {
    const el = feedRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [turns.length, streaming, turns.at(-1)?.text.length, turns.at(-1)?.steps.length]);

  const handleFeedScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distFromBottom <= 48;
  };

  const modelId =
    typeof project.settings?.directorModel === "string" && project.settings.directorModel
      ? project.settings.directorModel
      : DEFAULT_CODEX_ENGINE_MODEL;
  const directorOption = providers?.directorModels?.find((m) => m.id === modelId);
  const modelName =
    directorOption?.label ?? (modelId === DEFAULT_CODEX_ENGINE_MODEL ? "GPT-6.3 Astra · xhigh" : modelId);

  const pct = budgetPercent(project.spentCredits, project.reservedCredits, project.budgetCredits);
  const closed = project.status === "canceled";

  const dispatchText = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || streaming || closed) return;
    const references: DirectorReference[] = selectedNodes.map((n) => ({
      key: `node:${n.id}`,
      kind: n.kind,
      label: n.label,
      nodeId: n.id,
    }));
    stickToBottomRef.current = true;
    setDraft("");
    try {
      await onSend({
        text: trimmed,
        selectedNodeIds: selectedNodes.map((n) => n.id),
        references,
        autoExecute: project.autonomy === "max",
      });
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === "AbortError";
      if (!aborted) {
        setDraft((cur) => (cur ? cur : trimmed));
      }
    }
  };

  const chatInteraction = useMemo(
    () => ({
      sendUserText: (text: string) => void dispatchText(text),
      busy: streaming,
      sessionId: `studio:${project.id}`,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [streaming, project.id, selectedNodes, project.autonomy],
  );

  return (
    <aside
      className="flex flex-col h-full min-h-0 bg-surface text-fg border-l border-border"
      aria-label="AI 导演副驾驶"
      data-testid="studio-director-live"
    >
      <header className="flex items-center gap-2 px-3 py-2.5 border-b border-border shrink-0">
        <AtelierIcon name="sparkles" size={20} className="text-accent shrink-0" />
        <div className="flex flex-col min-w-0 flex-1">
          <strong className="text-body font-semibold leading-tight">导演 Copilot</strong>
          <button
            type="button"
            className="text-left text-caption text-muted bg-transparent border-0 p-0 cursor-pointer truncate hover:enabled:text-fg"
            onClick={onOpenSettings}
            disabled={!onOpenSettings}
            title="点击切换导演模型与项目设置"
          >
            {modelName}
          </button>
        </div>
        <span
          className="text-caption px-[7px] py-[2px] rounded-full bg-hover text-muted whitespace-nowrap"
          title="全自动模式下导演可直接更新并启动节点；确认模式会先给预览卡片"
        >
          {project.autonomy === "max" ? "自动执行" : "先确认"}
        </span>
        <button
          type="button"
          className="inline-flex items-center justify-center size-7 rounded-md border-0 bg-transparent text-muted cursor-pointer hover:bg-hover hover:text-fg"
          aria-label="收起导演面板"
          title="收起导演面板"
          onClick={onClose}
        >
          <PanelRightClose size={16} />
        </button>
      </header>

      <div
        ref={feedRef}
        onScroll={handleFeedScroll}
        className="flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-3.5"
      >
        {turns.length === 0 && (
          <section className="flex flex-col gap-2.5 p-3.5 rounded-xl border border-border bg-bg/65">
            <div className="inline-flex items-center gap-[5px] text-caption font-semibold text-accent">
              <Sparkles size={14} /> 实时联动画布 · 专属交互卡片
            </div>
            <h3 className="m-0 text-section font-semibold leading-[1.4]">
              告诉我你想拍什么，或点选画布节点让我直接改
            </h3>
            <p className="m-0 text-meta leading-[1.55] text-muted">
              导演会实时展示思考与每一步工具调用过程，在画布上同步高亮操作节点，并用交互卡片让你一键调参、对比采纳或展开工作流。
            </p>
            <div className="flex flex-col gap-1.5">
              {QUICK_STARTERS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="text-left px-2.5 py-2 text-meta leading-[1.4] rounded-lg border border-border bg-surface text-fg cursor-pointer transition-colors hover:enabled:border-accent"
                  disabled={streaming || closed}
                  onClick={() => void dispatchText(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </section>
        )}

        <StudioIuiContext.Provider value={studioIui}>
          <ChatInteractionContext.Provider value={chatInteraction}>
            {turns.map((turn) => {
              if (turn.role === "user") {
                return (
                  <article key={turn.id} className="flex flex-col gap-2 items-end">
                    {turn.references.length > 0 && (
                      <div className="flex flex-wrap justify-end gap-1">
                        {turn.references.map((r) => (
                          <button
                            key={r.key}
                            type="button"
                            className={NODE_CHIP_CLS}
                            onClick={() => r.nodeId && onFocusNode(r.nodeId)}
                          >
                            <Crosshair size={11} />
                            {r.label}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="max-w-[92%] px-3 py-[9px] rounded-xl rounded-br-xs bg-accent text-accent-fg text-body leading-[1.5] whitespace-pre-wrap break-words">
                      {turn.text}
                    </div>
                  </article>
                );
              }
              const isTurnStreaming = turn.status === "streaming";
              const cleanText = stripIncompleteToolTags(turn.text);
              return (
                <article key={turn.id} className="flex flex-col gap-2" data-status={turn.status}>
                  {(turn.steps.length > 0 || isTurnStreaming) && (
                    <ProcessTimeline
                      steps={turn.steps}
                      streaming={isTurnStreaming}
                      status={turn.status}
                      costCredits={turn.costCredits}
                      nodesById={nodesById}
                      onFocusNode={onFocusNode}
                    />
                  )}
                  {cleanText && (
                    <div className="text-body leading-[1.55] min-w-0">
                      <Markdown live={isTurnStreaming} caret={isTurnStreaming}>
                        {cleanText}
                      </Markdown>
                    </div>
                  )}
                  {!cleanText && isTurnStreaming && turn.steps.length === 0 && (
                    <div className="text-meta text-muted px-0.5 py-1">正在等待导演响应…</div>
                  )}
                </article>
              );
            })}
          </ChatInteractionContext.Provider>
        </StudioIuiContext.Provider>
      </div>

      <footer className="border-t border-border px-3 pt-2.5 pb-3 flex flex-col gap-2 shrink-0">
        <div className="flex items-center gap-2 text-caption text-muted">
          <span>已用 {formatCredits(project.spentCredits)}</span>
          <span
            className="flex-1 h-[5px] rounded-full bg-hover overflow-hidden"
            title={`含预留 ${formatCredits(project.reservedCredits)} 积分`}
          >
            <span className="block h-full bg-accent rounded-full" style={{ width: `${pct}%` }} />
          </span>
          <span>预算 {formatCredits(project.budgetCredits)}</span>
        </div>

        {streamError && (
          <div className="text-meta text-danger px-2 py-1.5 rounded-md oc-callout-danger" role="alert">
            {streamError}
          </div>
        )}

        <div className="flex flex-col gap-1.5 px-2.5 py-2 border border-border rounded-lg bg-bg/60 focus-within:border-accent">
          {selectedNodes.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {selectedNodes.map((n) => (
                <span
                  key={n.id}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full border border-border bg-surface text-caption"
                >
                  <button
                    type="button"
                    className="inline-flex items-center gap-[3px] border-0 bg-transparent text-fg cursor-pointer p-0 text-caption"
                    onClick={() => onFocusNode(n.id)}
                    title={`${WORKFLOW_NODE_SPECS[n.kind].label} · 点击定位`}
                  >
                    <Crosshair size={11} />
                    {n.label}
                  </button>
                  <button
                    type="button"
                    className="inline-flex items-center border-0 bg-transparent text-muted cursor-pointer p-px"
                    aria-label={`移除节点引用 ${n.label}`}
                    onClick={() => onSelectNodes(selectedNodeIds.filter((id) => id !== n.id))}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={inputRef}
            className="w-full border-0 bg-transparent text-fg resize-none outline-none text-body leading-[1.45] font-sans"
            aria-label="导演指令"
            rows={2}
            maxLength={4000}
            disabled={closed}
            placeholder={
              closed
                ? "项目已取消"
                : selectedNodes.length > 0
                  ? `针对选中的 ${selectedNodes.length} 个节点下达指令…`
                  : "描述创意、让导演搭建工作流，或点选画布节点微调…"
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              if (!e.repeat && !streaming) void dispatchText(draft);
            }}
          />

          <div className="flex items-center gap-1.5">
            <label
              className="relative inline-flex items-center justify-center size-7 rounded-md text-muted cursor-pointer hover:bg-surface hover:text-fg"
              title="引用画布上的节点"
            >
              <AtSign size={15} />
              <select
                className="absolute inset-0 opacity-0 cursor-pointer"
                aria-label="引用画布节点"
                value=""
                disabled={streaming || unselectedNodes.length === 0}
                onChange={(e) => {
                  const val = e.target.value;
                  if (!val) return;
                  if (val === "__all__") onSelectNodes(nodes.map((n) => n.id));
                  else onSelectNodes([...selectedNodeIds, val]);
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >
                <option value="" disabled>
                  引用节点
                </option>
                {unselectedNodes.length > 1 && <option value="__all__">全部节点</option>}
                {unselectedNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label} ({WORKFLOW_NODE_SPECS[n.kind].shortLabel})
                  </option>
                ))}
              </select>
            </label>

            {selectedNodes.length > 0 && (
              <button
                type="button"
                className="border-0 bg-transparent text-muted text-meta cursor-pointer px-1.5 py-[3px] rounded-sm hover:text-fg"
                onClick={() => onSelectNodes([])}
              >
                清空引用
              </button>
            )}

            <div className="flex-1" />

            {streaming ? (
              <button
                type="button"
                className="inline-flex items-center gap-[5px] h-[30px] px-2.5 rounded-md border-0 bg-danger text-danger-fg text-meta font-medium cursor-pointer"
                onClick={onStop}
                aria-label="停止导演响应"
              >
                <Square size={13} /> 停止
              </button>
            ) : (
              <button
                type="button"
                className="inline-flex items-center justify-center size-[30px] rounded-md border-0 bg-accent text-accent-fg cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                disabled={!draft.trim() || closed}
                onClick={() => void dispatchText(draft)}
                aria-label="发送给导演"
                title="Enter 发送，Shift+Enter 换行"
              >
                <ArrowUp size={16} strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>
      </footer>
    </aside>
  );
}
