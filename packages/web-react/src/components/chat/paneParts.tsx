import { Check, Copy, Circle, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type DisplayTool,
  type ToolLike,
  asStr,
  normalizeToolForDisplay,
  asArr,
  stripShellWrapperForDisplay,
} from "../../lib/chat/tool/format";
import { ToolBodyFullContext, ToolHeaderLabelContext } from "../../lib/chat/tool/context";
import { ToolBody } from "../../hooks/lazyToolBody";
import { resolveToolMeta, toolSummary } from "../../lib/chat/tool/meta";
import { resolveToolStatus } from "../../lib/chat/tool/status";
import { Badge, IconButton, Spinner, useToast, Skeleton } from "../ui";
import type { FileChangeEntry } from "../../lib/chat/workPane";
import {
  PANE_TAB_STORAGE_KEY,
  type PaneRequest,
  type PaneTab,
  type PrimaryPaneTab,
  type TargetOutputRequest,
} from "../../lib/chat/inspectorState";
import { cn } from "../../lib/utils";
import type { TodoItem } from "../../lib/chat/todoExtract";
import { formatStepSummary } from "./workTurns";
import { diffLines } from "../../lib/chat/tool/lineDiff";
import { parseShellEnvelope } from "../../lib/chat/tool/shellEnvelope";
import { toneTileClass } from "../../lib/chat/tool/tone";
/**
 * 详情面板各视图共用的小件(OCV5-372 从 InspectorPanel 拆出):复制按钮、增删行数、整卡工具正文、
 * 文件的一次改动。产出页(OutputsView)与步骤页都用,放在这里免得两边互相 import。
 */

export function CopyIconButton({
  getText,
  label = "复制全文",
  doneText = "已复制全文",
}: {
  getText: () => string;
  label?: string;
  doneText?: string;
}) {
  const toast = useToast();
  const [done, setDone] = useState(false);
  // 「已复制」复位定时器只留一个,卸载时清掉:漏清的定时器会在面板(测试里是整个 jsdom)拆除后回写 state。
  const doneTimer = useRef<number | null>(null);
  const clearDoneTimer = () => {
    if (doneTimer.current !== null) window.clearTimeout(doneTimer.current);
    doneTimer.current = null;
  };
  useEffect(
    () => () => {
      if (doneTimer.current !== null) window.clearTimeout(doneTimer.current);
    },
    [],
  );
  return (
    <IconButton
      aria-label={label}
      title={label}
      size="sm"
      shape="square"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(getText());
          setDone(true);
          toast(doneText, "success");
          clearDoneTimer();
          doneTimer.current = window.setTimeout(() => {
            doneTimer.current = null;
            setDone(false);
          }, 1500);
        } catch {
          // 剪贴板不可用(非安全上下文 / 权限拒绝):不能再静默,给用户一个出口(T-19)。
          toast("复制失败，请手动选中文本复制", "error");
        }
      }}
    >
      {done ? <Check size={15} /> : <Copy size={15} />}
    </IconButton>
  );
}

export function LineCounts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="tabular-nums">
      <span className="text-success">+{added}</span> <span className="text-danger">−{removed}</span>
    </span>
  );
}

export function FullToolBody({ display }: { display: DisplayTool }) {
  const meta = resolveToolMeta(display.name, display.input);
  return (
    <ToolBodyFullContext.Provider value={true}>
      <ToolHeaderLabelContext.Provider value={meta.label}>
        <ToolBody name={display.name} input={display.input} tool={display.tool} />
      </ToolHeaderLabelContext.Provider>
    </ToolBodyFullContext.Provider>
  );
}

const CHANGE_KIND_LABEL: Record<FileChangeEntry["kind"], string> = {
  edit: "编辑",
  write: "写入",
  patch: "补丁",
  shell: "命令写入",
};

/** 再次 Write 同一文件:按与上次写入全文的 diff 展示(合成一条 Edit 交给同一套 diff 渲染)。 */
function entryDisplay(entry: FileChangeEntry): DisplayTool {
  const display = normalizeToolForDisplay(entry.message);
  if (entry.previousContent === undefined) return display;
  const input = {
    file_path: asStr(display.input?.file_path),
    old_string: entry.previousContent,
    new_string: asStr(display.input?.content),
  };
  return { name: "Edit", input, tool: { ...display.tool, toolName: "Edit", inputJson: input } };
}

export function FileChangeEntryView({
  entry,
  n,
  onOpenStep,
}: {
  entry: FileChangeEntry;
  n: number;
  onOpenStep: (message: ToolLike) => void;
}) {
  const status = resolveToolStatus(normalizeToolForDisplay(entry.message));
  const kind =
    entry.previousContent !== undefined ? "覆盖写入（与上次写入对比）" : CHANGE_KIND_LABEL[entry.kind];
  return (
    <section data-testid="pane-file-change" className="min-w-0">
      <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-muted">
        <span className="font-medium text-fg">第 {n} 次</span>
        <span>{kind}</span>
        {entry.added !== null && entry.removed !== null && status.kind !== "error" && (
          <LineCounts added={entry.added} removed={entry.removed} />
        )}
        {status.isRunning ? (
          <Spinner size={12} className="text-accent" />
        ) : status.kind !== "done" ? (
          <Badge tone={status.tone} size="sm">
            {status.label}
          </Badge>
        ) : null}
        <button
          type="button"
          className="ml-auto rounded text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onOpenStep(entry.message)}
        >
          查看这一步
        </button>
      </div>
      <FullToolBody display={entryDisplay(entry)} />
    </section>
  );
}


function codexChangesText(input: Record<string, unknown> | null): string {
  return asArr(input?.changes)
    .map((c) => (c && typeof c === "object" ? asStr((c as Record<string, unknown>).diff) : ""))
    .filter(Boolean)
    .join("\n");
}

function formattedInput(input: Record<string, unknown> | null): string {
  if (!input) return "";
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return "";
  }
}

/**
 * 「复制全文」按工具类型取**面板里实际展示的正文**(T-04):
 *   - Edit → 行级 diff 文本(与面板 DiffView 同源 diffLines);codex apply_patch 形状取 changes[].diff;
 *   - Write → 文件内容;
 *   - Bash → `$ 命令` + 输出(Cursor 信封先解成 stdout/stderr,不复制 JSON 外壳);
 *   - 其余 → output,没有 output 才回退格式化的 input。
 * 之前一律优先复制 output:Edit/Write 完成后 output 是 "The file has been updated." 这类状态串,
 * 面板展示的是 diff,复制到的却是一句废话。
 */
export function inspectorCopyText(display: DisplayTool): string {
  const { name, input, tool } = display;
  const output = typeof tool.output === "string" ? tool.output : "";
  switch (name) {
    case "Edit": {
      const oldStr = asStr(input?.old_string);
      const newStr = asStr(input?.new_string);
      if (oldStr || newStr) {
        return diffLines(oldStr, newStr)
          .map((row) => `${row.sign}${row.text}`)
          .join("\n");
      }
      return codexChangesText(input) || output || formattedInput(input);
    }
    case "Write":
      return asStr(input?.content) || codexChangesText(input) || output || formattedInput(input);
    case "Bash": {
      const command = stripShellWrapperForDisplay(asStr(input?.command));
      const env = parseShellEnvelope(output);
      const streams = env
        ? [env.stdout, env.stderr].filter(Boolean).join(env.stdout && !env.stdout.endsWith("\n") ? "\n" : "")
        : output || asStr(tool.bashTail?.tail);
      return [command ? `$ ${command}` : "", streams].filter(Boolean).join("\n");
    }
    default:
      return output.trim() ? output : formattedInput(input);
  }
}

export function isEditableTarget(node: EventTarget | null): boolean {
  if (!(node instanceof HTMLElement)) return false;
  const tag = node.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    node.isContentEditable ||
    node.getAttribute("role") === "combobox" ||
    node.hasAttribute("data-oc-select-trigger")
  );
}

export function idOf(message: ToolLike | null | undefined): string | undefined {
  const id = (message as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id ? id : undefined;
}

export function sameMessage(a: ToolLike | null | undefined, b: ToolLike | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const ia = idOf(a);
  return ia !== undefined && ia === idOf(b);
}

export function toPrimaryTab(tab: PaneTab | "changes"): PrimaryPaneTab {
  if (tab === "plan" || tab === "browser") return tab;
  return "outputs";
}

export function primaryTabLabel(tab: PrimaryPaneTab): string {
  switch (tab) {
    case "browser":
      return "浏览器";
    case "plan":
      return "计划";
    default:
      return "产出";
  }
}

export function readStoredTabPreference(): PrimaryPaneTab | null {
  try {
    const v = localStorage.getItem(PANE_TAB_STORAGE_KEY);
    if (v === "plan" || v === "outputs" || v === "browser") return v;
    if (v === "steps") {
      // OCV5-844: 旧缓存「过程」Tab 静默迁回「产出」
      localStorage.setItem(PANE_TAB_STORAGE_KEY, "outputs");
      return "outputs";
    }
  } catch {
    /* private mode */
  }
  return null;
}

export function readStoredTab(): PrimaryPaneTab {
  // 没记过 / 旧版「改动」缓存:产出页。
  return readStoredTabPreference() ?? "outputs";
}

export function writeStoredTab(tab: PrimaryPaneTab): void {
  try {
    localStorage.setItem(PANE_TAB_STORAGE_KEY, tab);
  } catch {
    /* private mode / quota */
  }
}

/** 一步的头部:类型图标 + 标签 + 状态 + 摘要 + 复制全文。 */
export function StepHeader({ message }: { message: ToolLike }) {
  const display = normalizeToolForDisplay(message);
  const meta = resolveToolMeta(display.name, display.input);
  const Icon = meta.icon;
  const rawSummary = toolSummary(display.name, display.input);
  const summary = formatStepSummary(display.name, display.input, rawSummary);
  const status = resolveToolStatus(display);
  return (
    <div className="flex shrink-0 items-center gap-3 border-b border-border bg-bg/50 px-4 py-3">
      <span className={cn("oc-icon-badge size-8 shrink-0 rounded-lg", toneTileClass(meta.tone))}>
        <Icon size={15} strokeWidth={1.65} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 truncate text-body font-semibold text-fg">{meta.label}</h3>
          {status.isRunning ? (
            <>
              <span className="sr-only">{status.label}</span>
              <Spinner size={13} className="text-accent" />
            </>
          ) : (
            <Badge tone={status.tone}>{status.label}</Badge>
          )}
        </div>
        {summary && (
          <div className="mt-1 truncate text-caption text-muted" title={rawSummary || summary}>
            {summary}
          </div>
        )}
      </div>
      <CopyIconButton getText={() => inspectorCopyText(normalizeToolForDisplay(message))} />
    </div>
  );
}
export function OutputsFallback() {
  return (
    <div className="space-y-3 px-4 py-4" data-testid="outputs-loading">
      <Skeleton className="h-3 w-24" />
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-48 w-full rounded-xl" />
    </div>
  );
}

export function PlanView({ todos }: { todos: TodoItem[] }) {
  // Repeated text is legal. Track its occurrence, independently of unrelated insertions.
  const occurrences = new Map<string, number>();
  const done = todos.filter((t) => t.status === "completed").length;
  const pct = todos.length > 0 ? Math.round((done / todos.length) * 100) : 0;
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5" data-testid="pane-plan">
      <div className="rounded-2xl border border-border bg-surface p-3.5">
        <div className="mb-2 flex items-center justify-between gap-2 text-meta">
          <span className="font-medium text-fg">已完成 {done} / {todos.length}</span>
          <span className="font-mono text-caption font-semibold tabular-nums text-accent">{pct}%</span>
        </div>
        <div className="oc-surface-recessed h-1.5 overflow-hidden rounded-full">
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-300"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>
      <ol className="divide-y divide-border/60 overflow-hidden rounded-2xl border border-border bg-surface">
        {todos.map((t) => {
          const occurrence = occurrences.get(t.content) ?? 0;
          occurrences.set(t.content, occurrence + 1);
          const isDone = t.status === "completed";
          const active = t.status === "in_progress";
          return (
            <li
              key={`${occurrence}:${t.content}`}
              className={cn(
                "flex items-start gap-2.5 px-3.5 py-2.5 text-body transition-colors",
                active && "bg-accent-soft/45",
              )}
            >
              <span
                className={cn(
                  "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm",
                  isDone
                    ? "oc-icon-badge-success"
                    : active
                      ? "oc-icon-badge-accent"
                      : "oc-icon-badge",
                )}
              >
                {isDone ? (
                  <Check className="size-3" strokeWidth={2.5} />
                ) : active ? (
                  <LoaderCircle className="size-3 animate-spin" />
                ) : (
                  <Circle className="size-3 text-faint" />
                )}
              </span>
              <span className={cn("min-w-0 break-words leading-relaxed", isDone ? "text-faint line-through" : active ? "font-medium text-fg" : "text-muted")}>
                {active && t.activeForm ? t.activeForm : t.content}
                <span className="sr-only">{isDone ? "(已完成)" : active ? "(进行中)" : "(待办)"}</span>
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function filePathFromToolMessage(message: ToolLike | null | undefined): string | undefined {
  if (!message) return undefined;
  const { name, input } = normalizeToolForDisplay(message);
  if (name !== "Write" && name !== "Edit" && name !== "MultiEdit") return undefined;
  const direct = asStr(input?.file_path) || asStr(input?.path);
  if (direct) return direct;
  const firstPatch = asArr(input?.changes).find(
    (c): c is Record<string, unknown> => !!c && typeof c === "object" && !Array.isArray(c),
  );
  return firstPatch ? asStr(firstPatch.path) || undefined : undefined;
}

export function targetOutputFromRequest(req: PaneRequest | null | undefined): TargetOutputRequest | null {
  if (!req) return null;
  const path = req.targetPath || (req.tab === "outputs" || req.tab === "changes" ? filePathFromToolMessage(req.message) : undefined);
  if (!path && !req.manifestSrc && !req.previewUrl) return null;
  return {
    path,
    title: req.targetTitle,
    manifestSrc: req.manifestSrc,
    previewUrl: req.previewUrl,
    nonce: req.nonce,
  };
}

