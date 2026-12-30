// The panel owns only Studio controls. Responses use the application MessageList.
import { DEFAULT_CODEX_ENGINE_MODEL } from "@openclaude/protocol/engineModels";
import { ArrowUp, AtSign, Cpu, Crosshair, PanelRightClose, Paperclip, Square, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { MessageList } from "../../hooks/sharedRenderers";
import { createStickToBottomController } from "../../lib/chat/stickToBottom";
import { attachWheelFence, isScrollNavigationKey } from "../../lib/chat/wheelFence";
import type { ChatMessage } from "../../lib/chat/model";
import { ChatInteractionContext } from "../../lib/chat/tool/context";
import { formatCredits } from "../../lib/studio/format";
import { type StudioIuiActions, StudioIuiContext } from "../../lib/studio/iuiContext";
import type { ProvidersView, StudioProjectView } from "../../lib/studio/types";
import {
  type DirectorPreview,
  type DirectorReference,
  type DirectorTurnRecord,
  WORKFLOW_NODE_SPECS,
  type WorkflowNode,
} from "../../lib/studio/workflowTypes";
import { AtelierIcon } from "../ui/AtelierIcons";
import { cacheDraft } from "./directorDraft";
import { DIRECTOR_FILE_HINT, DIRECTOR_FILE_TYPES } from "../../lib/studio/directorFiles";
import { type DirectorFiles, StudioDirectorAttachments } from "./StudioDirectorAttachments";
import { StudioDirectorMessages } from "./StudioDirectorMessages";

export interface StudioDirectorLiveProps {
  view: StudioProjectView;
  providers?: ProvidersView;
  nodes: readonly WorkflowNode[];
  selectedNodeIds: readonly string[];
  turns: readonly DirectorTurnRecord[];
  streaming: boolean;
  streamError?: string;
  preview?: DirectorPreview | null;
  files: DirectorFiles;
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
  onSwitchToContainer?: () => void;
  focusSeq: number;
  draftRef: { current: string; key: string | null; restored: boolean };
}

const QUICK_STARTERS = [
  "先设计 3 个连贯分镜，等我确认再搭建",
  "在现有画布上检查连线和提示词，只给建议",
  "给当前视频增加旁白、配乐和字幕",
];

export function StudioDirectorLive(props: StudioDirectorLiveProps) {
  const {
    view,
    providers,
    nodes,
    selectedNodeIds,
    turns,
    streaming,
    streamError,
    files,
    studioIui,
    onSelectNodes,
    onFocusNode,
    onSend,
    onStop,
    onClose,
    onOpenSettings,
    onSwitchToContainer,
    focusSeq,
    draftRef,
  } = props;

  const { project } = view;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [fileDrag, setFileDrag] = useState(false);
  // Persist across drawer unmounts without rerendering the graph on every keystroke.
  const [draft, showDraft] = useState(() => draftRef.current);
  const setDraft = useCallback((edit: SetStateAction<string>) => {
    const next = typeof edit === "function" ? edit(draftRef.current) : edit;
    draftRef.current = next;
    draftRef.restored = false;
    cacheDraft(draftRef.key, next);
    showDraft(next);
  }, [draftRef]);
  const [showReferences, setShowReferences] = useState(false);
  const [feed, setFeed] = useState<HTMLDivElement | null>(null);
  const sending = useRef(false);
  const stick = useMemo(createStickToBottomController, []);
  const follow = useMemo(() => ({
    get current() { return stick.following.current; },
    set current(value: boolean) { stick.following.current = value; },
    scrollToBottom: stick.scrollToBottom,
    jumpToBottom: stick.jumpToBottom,
    correctTo: stick.correctTo,
    isInteracting: stick.canRestick.isInteracting,
    onInputIdle: stick.canRestick.onInputIdle,
    releaseUserIntent: stick.releaseUserIntent,
  }), [stick]);
  useEffect(() => feed ? attachWheelFence(feed, stick) : undefined, [feed, stick]);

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
    void MessageList.preload();
  }, []);

  useEffect(() => {
    if (focusSeq > 0) {
      showDraft(draftRef.current);
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [draftRef, focusSeq]);

  const edit = useCallback((message: ChatMessage) => {
    setDraft(cur => cur ? cur + "\n" + message.text : message.text);
    inputRef.current?.focus({ preventScroll: true });
  }, [setDraft]);
  const quote = useCallback((message: ChatMessage) => {
    const text = message.text.trim().split("\n").map(line => "> " + line).join("\n");
    setDraft(cur => (cur ? cur + "\n" : "") + text + "\n");
    inputRef.current?.focus({ preventScroll: true });
  }, [setDraft]);

  const modelId =
    typeof project.settings?.directorModel === "string" && project.settings.directorModel
      ? project.settings.directorModel
      : DEFAULT_CODEX_ENGINE_MODEL;
  const directorOption = providers?.directorModels?.find((m) => m.id === modelId);
  const modelName =
    directorOption?.label ?? (modelId === DEFAULT_CODEX_ENGINE_MODEL ? "GPT-6.3 Astra · xhigh" : modelId);

  const closed = project.status === "canceled";

  const dispatchText = useCallback(async (rawText: string, fromComposer = false) => {
    if (fromComposer && files.blocked) return false;
    const attached = fromComposer ? files.refs : [];
    const trimmed = rawText.trim() || (attached.length ? "请先查看附件，概括内容并询问我的创作需求，暂不搭建或生成。" : "");
    if (!trimmed || trimmed.length > 8000 || streaming || closed || studioIui.actionsPending || sending.current) return false;
    sending.current = true;
    const references: DirectorReference[] = selectedNodes.map((n) => ({
      key: `node:${n.id}`,
      kind: n.kind,
      label: n.label,
      nodeId: n.id,
    }));
    references.push(...attached);
    if (fromComposer) setDraft("");
    if (feed) stick.jumpToBottom(feed);
    try {
      await onSend({
        text: trimmed,
        selectedNodeIds: selectedNodes.map((n) => n.id),
        references,
        autoExecute: project.autonomy === "max",
      });
      if (attached.length) files.remove(attached.map(file => file.key));
      return true;
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === "AbortError";
      if (fromComposer && !aborted) setDraft(cur => cur || rawText);
      return false;
    } finally {
      sending.current = false;
    }
  }, [streaming, closed, studioIui.actionsPending, selectedNodes, setDraft, feed, onSend, project.autonomy, stick, files]);

  const reuse = files.reuse;
  const reuseFile = useCallback((file: DirectorReference, sha?: string) => {
    reuse(file, sha);
    inputRef.current?.focus({ preventScroll: true });
  }, [reuse]);

  const chatInteraction = useMemo(() => ({
    sendUserText: (text: string) => dispatchText(text),
    busy: streaming || closed || !!studioIui.actionsPending,
    sessionId: "studio:" + project.id,
  }), [dispatchText, streaming, closed, studioIui.actionsPending, project.id]);

  return (
    <aside
      className="flex flex-col h-full min-h-0 bg-surface text-fg border-l border-border"
      aria-label="导演助手"
      data-testid="studio-director-live"
      onDragOver={e => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = closed || streaming ? "none" : "copy";
        if (!closed && !streaming) setFileDrag(true);
      }}
      onDragLeave={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFileDrag(false);
      }}
      onDrop={e => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        e.stopPropagation();
        setFileDrag(false);
        if (!closed && !streaming) files.add(e.dataTransfer.files);
      }}
    >
      <header className="flex items-center gap-2 px-3 py-2.5 border-b border-border shrink-0 pt-[max(10px,env(safe-area-inset-top,0px))]">
        <AtelierIcon name="sparkles" size={20} className="text-accent shrink-0" />
        <div className="flex flex-col min-w-0 flex-1">
          <strong className="text-body font-semibold leading-tight">导演助手</strong>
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
          title="导演可以调整画布。开拍前确认模式下，生成任务由你点击启动。"
        >
          {project.autonomy === "max" ? "自动执行" : "开拍前确认"}
        </span>
        {onSwitchToContainer && (
          <button
            type="button"
            className="inline-flex items-center justify-center size-7 rounded-md border-0 bg-transparent text-muted cursor-pointer hover:bg-hover hover:text-fg"
            aria-label="切换容器引擎"
            title="切回完整容器 Agent 对话引擎"
            onClick={onSwitchToContainer}
          >
            <Cpu size={15} />
          </button>
        )}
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
        ref={setFeed}
        onScroll={event => stick.onScroll(event.currentTarget)}
        onWheel={() => stick.markUserIntent()}
        onTouchStart={() => stick.beginDirectManipulation()}
        onTouchEnd={() => stick.endDirectManipulation()}
        onTouchCancel={() => stick.endDirectManipulation()}
        onKeyDown={event => { if (isScrollNavigationKey(event)) stick.markUserIntent(); }}
        className="relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [&_[data-testid=timeline-short-list]]:space-y-3 [&_[data-testid=timeline-short-list]]:px-3 [&_[data-testid=timeline-short-list]]:py-3 [&_[data-testid=timeline-footer]]:pb-2"
      >
        {turns.length === 0 ? (
          <section className="flex flex-col gap-2 p-4">
            <h3 className="m-0 text-section font-semibold">想拍什么？</h3>
            <p className="mb-2 text-meta leading-relaxed text-muted">描述你的想法，或在画布上选中要调整的节点。点下方示例可先修改再发送。</p>
            {QUICK_STARTERS.map(prompt => (
              <button
                type="button"
                key={prompt}
                className="text-left px-3 py-2 text-meta leading-relaxed rounded-lg border border-border bg-surface text-fg hover:enabled:border-accent"
                disabled={streaming || closed}
                onClick={() => {
                  setDraft(cur => cur ? cur + " " + prompt : prompt);
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >{prompt}</button>
            ))}
          </section>
        ) : (
          <StudioIuiContext.Provider value={studioIui}>
            <ChatInteractionContext.Provider value={chatInteraction}>
              <StudioDirectorMessages
                turns={turns}
                onReuseFile={closed || streaming ? undefined : reuseFile}
                streaming={streaming}
                scroller={feed}
                follow={follow}
                edit={edit}
                quote={quote}
              />
            </ChatInteractionContext.Provider>
          </StudioIuiContext.Provider>
        )}
      </div>

      <footer className="border-t border-border px-3 pt-2.5 pb-[max(12px,env(safe-area-inset-bottom,0px))] flex flex-col gap-2 shrink-0">
        <div className="flex items-center gap-2 text-caption text-muted tabular-nums">
          <span>已用 {formatCredits(project.spentCredits)} 积分</span>
          {Number(project.reservedCredits) > 0 && (
            <span>预留 {formatCredits(project.reservedCredits)} 积分</span>
          )}
          <span className="flex-1" />
          <span>按实际生成结算</span>
        </div>

        {props.preview && (
          <div className="flex min-w-0 items-center gap-1.5 text-meta text-muted" role="status">
            <span className="shrink-0 text-accent">
              {props.preview.nodes.length ? `编排中 · ${props.preview.nodes.length} 个节点` : "正在编排"}
            </span>
            <span className="truncate">{props.preview.edges.length
              ? `已连接 ${props.preview.edges.length} 条线`
              : props.preview.nodes.at(-1)?.label || "正在规划布局…"}</span>
          </div>
        )}
        {draftRef.restored && !closed && (
          <p role="status" className="text-caption text-muted">已恢复文字草稿，发送前请核对节点引用。</p>
        )}
        {studioIui.actionsPending && !streaming && !closed && (
          <p role="status" className="text-meta text-muted">正在同步导演进度，你可以先写下一条指令。</p>
        )}
        {streamError && turns.at(-1)?.status !== "failed" && (
          <div className="text-meta text-danger px-2 py-1.5 rounded-md oc-callout-danger" role="alert">
            {streamError}
          </div>
        )}

        <div className="flex flex-col gap-1.5 px-2.5 py-2 border border-border rounded-lg bg-bg/60 focus-within:border-accent">
          {fileDrag && <p role="status" className="rounded-md border border-dashed border-accent bg-accent-soft p-3 text-center text-meta text-accent">松开以添加附件</p>}
          {!streaming && <StudioDirectorAttachments files={files} auth={studioIui.auth} />}
          {selectedNodes.length > 3 && (
            <button type="button" className="self-start text-meta text-muted hover:text-fg"
              aria-expanded={showReferences} onClick={() => setShowReferences(open => !open)}>
              已引用 {selectedNodes.length} 个节点 · {showReferences ? "收起" : "查看"}
            </button>
          )}
          {selectedNodes.length > 0 && (showReferences || selectedNodes.length <= 3) && (
            <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
              {selectedNodes.map((n) => (
                <span
                  key={n.id}
                  className="inline-flex min-w-0 max-w-full items-center gap-0.5 px-1.5 py-0.5 rounded-full border border-border bg-surface text-caption"
                >
                  <button
                    type="button"
                    className="inline-flex min-w-0 items-center gap-[3px] border-0 bg-transparent text-fg cursor-pointer p-0 text-caption"
                    onClick={() => onFocusNode(n.id)}
                    title={`${WORKFLOW_NODE_SPECS[n.kind].label} · 点击定位`}
                  >
                    <Crosshair size={11} className="shrink-0" />
                    <span className="truncate">{n.label}</span>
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
            className="w-full border-0 bg-transparent text-fg resize-none outline-none text-body leading-[1.45] font-sans [field-sizing:content] min-h-10 max-h-36 max-md:text-base"
            aria-label="导演指令"
            rows={2}
            maxLength={8000}
            disabled={closed}
            placeholder={
              closed
                ? "项目已取消"
                : selectedNodes.length > 0
                  ? `针对选中的 ${selectedNodes.length} 个节点下达指令…`
                  : "描述创意，粘贴图片或拖入剧本、参考素材…"
            }
            value={draft}
            onPaste={e => {
              if (closed || streaming || !e.clipboardData.files.length) return;
              e.preventDefault();
              files.add(e.clipboardData.files);
            }}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              if (!e.repeat && !streaming) void dispatchText(draft, true);
            }}
          />

          <div className="flex items-center gap-1.5">
            <input type="file" multiple hidden accept={DIRECTOR_FILE_TYPES}
              ref={fileInput} aria-label="导演附件" disabled={streaming || closed}
              onChange={e => {
                if (e.target.files) files.add(e.target.files);
                e.target.value = "";
                inputRef.current?.focus({ preventScroll: true });
              }} />
            <button type="button" aria-label="上传图片和文件" title={DIRECTOR_FILE_HINT}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-surface hover:text-fg disabled:opacity-50 max-sm:size-11"
              disabled={streaming || closed} onClick={() => fileInput.current?.click()}>
              <Paperclip size={16} />
            </button>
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
            {draft.length > 7600 && <span className="text-caption text-muted" role="status">{draft.length} / 8000</span>}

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
                className="inline-flex items-center justify-center size-[30px] max-sm:size-11 rounded-md border-0 bg-accent text-accent-fg cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                disabled={files.blocked || (!draft.trim() && !files.refs.length) || draft.length > 8000 || closed || studioIui.actionsPending}
                onClick={() => void dispatchText(draft, true)}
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
