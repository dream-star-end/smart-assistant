/**
 * ToolCard —— 工具消息卡（Aurora 全新设计，功能 parity 现网 `_buildToolCard`）。
 *
 * 数据契约（props 约定，与 Core MessageRenderer/toolCardSlot 单一权威对齐）：接收
 * **单个 tool 消息对象** `message`，形态为 {@link ToolLike}
 * （toolName / inputJson / partialJson / inputPreview / _partial / _completed /
 * output / error / bashTail）。`ChatMessage`（role==='tool'）与 agent-group 的
 * `ChildBlock`（kind==='tool_use'）都结构兼容此类型 —— 因此本组件同时服务主流 tool 行
 * 与 agent-group 子块 tool。ToolLike 是 `ChatMessage | ChildBlock` 的结构超集（更宽容），
 * 故 Core 的 `ToolCardProps = { message: ChatMessage | ChildBlock }` 可直接赋值本组件
 * （其 toolCardSlot 的 `as unknown as` cast 落地后可安全删除）。
 * 调用：`<ToolCard message={msg} />` / `<ToolCard message={childBlock} />`。
 *
 * 重要：调用方必须以**稳定 key（消息 id）**挂载本组件，使展开/折叠的 useState 跨流式
 * 重渲存活（运行中默认展开、完成后保留用户选择的语义依赖于此）。
 *
 * 二级分派：按 toolName 走 {@link ToolBody}（builtin / MCP / Codex / generic）。
 * 流式：input 经 normalizeToolForDisplay/resolveToolInput 优先 inputJson、其次容错解析 partialJson —— Edit/Write
 * 的 diff/内容据此边流边渲；_completed 后切完整 inputJson。
 * 状态：四态 + 受阻 + 取消全部来自 {@link resolveToolStatus}（与详情面板同一权威，T-05）。
 */
import { AlertTriangle, Check, ChevronRight, PanelRight } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useDeveloperMode } from "../lib/developerMode";
import { cn } from "../lib/utils";
import { ProcessStepContext, useProcessStep } from "./chat/processStep";
import { StepMetaBadge } from "./chat/stepDuration";
import type { DisplayTokenUsage } from "./chat/tokenUsage";
import { ToolBody } from "./tool/lazyToolBody";
import {
  ToolHeaderLabelContext,
  ToolInspectOpenContext,
  useArtifactInspect,
  useArtifactInspectActive,
} from "./tool/context";
import {
  type ToolLike,
  asStr,
  normalizeToolForDisplay,
  stripShellWrapperForDisplay,
} from "./tool/format";
import { detectOcCli, resolveToolMeta, toolSummary } from "./tool/meta";
import { resolveToolStatus } from "./tool/status";
import { toneTileClass } from "./tool/tone";
import { Badge, IconButton, Spinner } from "./ui";

export type { ToolLike } from "./tool/format";

/** 底层技术型工具：非开发者模式下运行中默认折叠，只保留一行人话摘要与进度，按需点开。 */
const LOW_LEVEL_TOOL_NAMES = new Set([
  "Bash",
  "oc_bash",
  "mcp__openclaude-memory__oc_bash",
  "mcp_openclaude-memory_oc_bash",
  "Read",
  "Grep",
  "Glob",
  "oc_grep",
  "oc_glob",
  "mcp__openclaude-memory__oc_grep",
  "mcp__openclaude-memory__oc_glob",
]);

export function ToolCard({
  message,
  tokenUsage,
}: {
  message: ToolLike;
  tokenUsage?: DisplayTokenUsage;
}) {
  const step = useProcessStep();
  const [developerMode] = useDeveloperMode();
  const stepId = (message as { id?: string }).id;
  const display = normalizeToolForDisplay(message);
  const name = display.name;
  const input = display.input;
  const renderTool = display.tool;
  const meta = resolveToolMeta(name, input);
  const Icon = meta.icon;
  const summary =
    (typeof input?.toolSummary === "string" && input.toolSummary.trim()) ||
    toolSummary(name, input);
  const rawBashCmd =
    name === "Bash" || name === "oc_bash" || name === "mcp__openclaude-memory__oc_bash"
      ? stripShellWrapperForDisplay(asStr(input?.command))
      : "";
  const isLowLevelTool = LOW_LEVEL_TOOL_NAMES.has(name) && !(rawBashCmd && detectOcCli(rawBashCmd));
  // 表头各段的 id:按钮可及名走 aria-labelledby 拼「标签 + 摘要 + 错误首行 + 状态」(T-22),
  // 不再用 aria-label 把按钮内的可见文本全部覆盖掉。
  const uid = useId();
  const labelId = `${uid}-label`;
  const summaryId = `${uid}-summary`;
  const errorId = `${uid}-error`;
  const statusId = `${uid}-status`;

  // 产物详情列(Codex 式第三列):App 提供 open 才渲染入口;点击把本条 tool 消息
  // 引用交给面板全文渲染。回调同时经 ToolInspectOpenContext 下发给体内截断点。
  const inspect = useArtifactInspect();
  const inspectOpen = inspect.open;
  const openInspect = useCallback(() => {
    inspectOpen?.({ kind: "tool", message });
  }, [inspectOpen, message]);
  const canInspect = !!inspectOpen;
  // 面板正在看的就是本条 → 选中态描边(T-18),多卡同列时知道面板对应哪一条。
  const activeMessage = useArtifactInspectActive();
  const isActive = canInspect && activeMessage !== null && activeMessage === message;

  const status = resolveToolStatus(display, { developerMode });
  const { hasError, isBlocked, isRunning, isCancelled, errorFirstLine } = status;

  const hasInput = !!input && Object.keys(input).length > 0;
  const hasOutput = !!renderTool.output || !!renderTool.bashTail;
  const hasBody = hasInput || hasOutput || hasError || isBlocked;

  // 运行中（流式）在开发者模式或非底层工具默认展开以便边流边看 diff/富卡；
  // 非开发者模式下底层技术型工具（Bash/Read/Grep/Glob 等）运行中默认折叠，保留清晰一行进度，按需点开。
  // 未成功的卡与待确认/受阻卡仍默认展开；过程时间轴行(step)挂载即默认展开消除双重折叠。
  const autoOpenWhenRunning = isRunning && (developerMode || !isLowLevelTool);
  const [open, setOpen] = useState(
    () => step || autoOpenWhenRunning || isBlocked || status.isConfirmation || hasError,
  );
  const userToggled = useRef(false);
  // 挂载时还是「完成/折叠」、随后归并成 error:true 的历史消息,同样按 F1 展开(T-07);
  // 用户已手动折叠过则尊重用户,不再跳动。
  useEffect(() => {
    if (hasError && !userToggled.current) setOpen(true);
  }, [hasError]);

  // 无 body 的卡表头不渲染成 button(L5):没有可展开的内容,不该有可点语义。
  const HeaderTag = hasBody ? ("button" as const) : ("div" as const);
  const labelledBy = [labelId, summary ? summaryId : "", errorFirstLine ? errorId : "", statusId]
    .filter(Boolean)
    .join(" ");
  const toggle = hasBody
    ? {
        type: "button" as const,
        onClick: () => {
          userToggled.current = true;
          setOpen((o) => !o);
        },
        "aria-expanded": open,
        "aria-labelledby": labelledBy,
      }
    : {};
  const body = open && hasBody ? (
    <ToolInspectOpenContext.Provider value={canInspect ? openInspect : null}>
      <ToolHeaderLabelContext.Provider value={meta.label}>
        <ToolBody name={name} input={input} tool={renderTool} />
      </ToolHeaderLabelContext.Provider>
    </ToolInspectOpenContext.Provider>
  ) : null;

  if (step) {
    // 命令行:节点已是终端图标,「终端」二字只留给读屏,命令本身就是这一步的标题。
    const commandRow = meta.label === "终端" && !!summary;
    // 过程行文字取 --faint,让回复正文更突出;运行中这一行用 --muted 作静态强调(无动效时的唯一线索)。
    // OCV5-310 过程时间轴里的一行:图标节点与状态色由时间轴画,这里只留「动作 + 一行摘要」,
    // 成功不再挂对勾;未成功 / 受阻 / 已取消用一个安静的小字标出。展开体是一块轻底圆角面板。
    return (
      <div data-testid="tool-step" data-tool-status={status.kind} className="min-w-0">
        <div className="group/step flex items-stretch">
          <HeaderTag
            {...toggle}
            className={cn(
              "-mx-2 flex min-h-9 min-w-0 flex-1 items-center gap-2 overflow-hidden text-ellipsis rounded-md px-2 py-1.5 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-11",
              hasBody && "cursor-pointer hover:bg-hover/70 active:bg-active/60",
            )}
          >
            <span
              id={labelId}
              className={cn(
                "max-w-[45%] shrink-0 truncate text-body font-medium",
                commandRow ? "sr-only" : isRunning ? "text-muted" : "text-faint",
              )}
            >
              {meta.label}
            </span>
            {summary && (
              <span
                id={summaryId}
                className={cn(
                  "min-w-0 truncate font-mono text-meta",
                  commandRow ? (isRunning ? "text-muted" : "text-faint") : "text-faint",
                )}
                title={summary}
              >
                {summary}
              </span>
            )}
            <ToolStepStatusMeta
              stepId={stepId}
              tokenUsage={tokenUsage}
              statusId={statusId}
              statusLabel={status.label}
              showVisibleLabel={hasError || isBlocked || isCancelled}
              hasBody={hasBody}
              open={open}
            />
          </HeaderTag>
          {canInspect && hasBody && (
            <div className="flex shrink-0 items-center pl-1 opacity-0 transition-opacity group-hover/step:opacity-100 group-focus-within/step:opacity-100 [@media(hover:none)]:opacity-100">
              <IconButton
                size="sm"
                shape="square"
                aria-label="在详情面板查看"
                aria-pressed={isActive || undefined}
                title="在详情面板查看"
                onClick={(e) => {
                  e.stopPropagation();
                  openInspect();
                }}
              >
                <PanelRight size={14} strokeWidth={1.75} />
              </IconButton>
            </div>
          )}
        </div>
        {errorFirstLine && (
          <div id={errorId} className="-mt-0.5 flex items-center gap-1 truncate pb-1 text-meta text-muted" title={errorFirstLine}>
            <AlertTriangle size={12} strokeWidth={1.75} className="shrink-0 text-danger/80" aria-hidden="true" />
            <span className="min-w-0 truncate">{errorFirstLine}</span>
          </div>
        )}
        {body && (
          <div
            className={cn(
              "oc-reveal oc-surface-recessed mb-1.5 mt-1 overflow-hidden rounded-md px-3 py-2 [&>*:first-child]:mt-0",
              isActive && "ring-1 ring-accent/45",
            )}
          >
            {/* 体内若再挂工具卡(扇出/子任务明细)用完整卡,不继承时间轴行样式。 */}
            <ProcessStepContext.Provider value={false}>{body}</ProcessStepContext.Provider>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={cn(
        // 不带外边距——间距交由容器（MessageList 的 gap / AgentGroupCard 的 space-y）统一控制，
        // 避免 margin 与父级 gap 叠加导致卡片间距过大（boss 反馈"卡片间距好大"的根因之一）。
        "oc-surface-card overflow-hidden rounded-md transition-[border-color,box-shadow] duration-150",
        hasError
          ? "oc-card-danger-subtle"
          : isBlocked
            ? "border-warning/35"
            : isRunning
              ? "border-accent/35"
              : "hover:border-border-strong",
        isActive && "ring-1 ring-accent/45",
      )}
    >
      <div className="flex items-stretch">
      <HeaderTag
        {...toggle}
        className={cn(
          "flex min-h-11 min-w-0 flex-1 items-center gap-2.5 overflow-hidden text-ellipsis px-3 py-2 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-11",
          hasBody && "cursor-pointer hover:bg-hover/55 active:bg-active/55",
        )}
      >
        <span
          className={cn(
            "size-6 shrink-0 rounded-sm",
            toneTileClass(meta.tone),
          )}
        >
          <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
        </span>
        {/* 窄屏(L7):标题限宽、摘要优先截断,右侧徽章区 shrink-0 保持完整可见。 */}
        <span id={labelId} className="min-w-0 max-w-[45%] shrink-0 truncate text-body font-medium tracking-[-0.005em] text-fg">
          {meta.label}
        </span>
        {summary && (
          <span
            id={summaryId}
            // 有错误首行时,窄屏把整行让给错误(T-11):摘要藏起来,错误首行单独占表头下一行。
            className={cn(
              "min-w-0 truncate font-mono text-meta text-muted",
              errorFirstLine && "hidden sm:inline",
            )}
            title={summary}
          >
            {summary}
          </span>
        )}
        {errorFirstLine && (
          <span
            id={errorId}
            className="hidden min-w-0 truncate text-meta text-danger sm:inline"
            title={errorFirstLine}
          >
            {errorFirstLine}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 tabular-nums">
          <StepMetaBadge ids={[stepId]} tokenUsage={tokenUsage} />
          <ToolCardStatusBadge
            statusId={statusId}
            label={status.label}
            isRunning={isRunning}
            hasError={hasError}
            isBlocked={isBlocked}
            isCancelled={isCancelled}
          />
          {hasBody && (
            <ChevronRight
              size={15}
              strokeWidth={1.75}
              aria-hidden="true"
              className={cn("text-faint transition-transform duration-200 ease-[var(--ease-spring)]", open && "rotate-90")}
            />
          )}
        </span>
      </HeaderTag>
      {canInspect && hasBody && (
        <div className="flex shrink-0 items-center pr-2">
          <IconButton
            size="sm"
            shape="square"
            aria-label="在详情面板查看"
            aria-pressed={isActive || undefined}
            title="在详情面板查看"
            onClick={(e) => {
              e.stopPropagation();
              openInspect();
            }}
          >
            <PanelRight size={14} strokeWidth={1.75} />
          </IconButton>
        </div>
      )}
      </div>
      {/* 窄屏专用:错误首行独立成行(桌面在表头同行,见上;此处 aria-hidden 防读屏重复)。 */}
      {errorFirstLine && (
        <div
          aria-hidden="true"
          className="truncate px-3 pb-1.5 text-meta text-danger sm:hidden"
          title={errorFirstLine}
        >
          {errorFirstLine}
        </div>
      )}
      {body && (
        <div className="oc-surface-recessed rounded-none border-0 border-t border-border/75 px-3 py-2 [&>*:first-child]:mt-0">
          {body}
        </div>
      )}
    </div>
  );
}

function ToolStepStatusMeta({
  stepId,
  tokenUsage,
  statusId,
  statusLabel,
  showVisibleLabel,
  hasBody,
  open,
}: {
  stepId?: string;
  tokenUsage?: DisplayTokenUsage;
  statusId: string;
  statusLabel: string;
  showVisibleLabel: boolean;
  hasBody: boolean;
  open: boolean;
}) {
  return (
    <span className="ml-auto flex shrink-0 items-center gap-2 pl-1 tabular-nums">
      <StepMetaBadge ids={[stepId]} tokenUsage={tokenUsage} />
      <span id={statusId} aria-live="polite" className="flex items-center text-meta">
        {/* 过程行里的未成功/受阻/取消是中途常态:如实标注,但与其他过程文字同为安静灰字。 */}
        {showVisibleLabel ? (
          <span className="text-faint">{statusLabel}</span>
        ) : (
          <span className="sr-only">{statusLabel}</span>
        )}
      </span>
      {hasBody && (
        <ChevronRight
          size={14}
          strokeWidth={1.75}
          aria-hidden="true"
          className={cn(
            "text-faint transition-[transform,opacity] duration-200 ease-[var(--ease-spring)]",
            open ? "rotate-90 opacity-100" : "opacity-0 group-hover/step:opacity-100 group-focus-within/step:opacity-100 [@media(hover:none)]:opacity-100",
          )}
        />
      )}
    </span>
  );
}

function ToolCardStatusBadge({
  statusId,
  label,
  isRunning,
  hasError,
  isBlocked,
  isCancelled,
}: {
  statusId: string;
  label: string;
  isRunning: boolean;
  hasError: boolean;
  isBlocked: boolean;
  isCancelled: boolean;
}) {
  return (
    <span id={statusId} aria-live="polite" className="flex items-center">
      {isRunning && <span className="sr-only">{label}</span>}
      {isRunning ? (
        <Spinner size={13} className="text-accent" />
      ) : hasError ? (
        <Badge tone="danger">{label}</Badge>
      ) : isBlocked ? (
        <Badge tone="warning">{label}</Badge>
      ) : isCancelled ? (
        <Badge tone="neutral">{label}</Badge>
      ) : (
        <span
          className="flex size-5 items-center justify-center rounded-full bg-success-soft/65 text-success"
          title={label}
        >
          <Check size={12} strokeWidth={2.25} aria-hidden="true" />
          <span className="sr-only">{label}</span>
        </span>
      )}
    </span>
  );
}
