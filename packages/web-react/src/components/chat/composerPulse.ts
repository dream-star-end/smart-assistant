import {
  isRetryingTurnStatus,
  type ChatMessage,
  type ChatSession,
  type SessionContextPressureState,
} from "../../lib/chat/model";
import { formatLiveActivityAction } from "../../lib/chat/liveActivityLabel";
import { MODEL_THINKING_WORKING_DETAIL } from "../../lib/chat/pure";
import { normalizeToolForDisplay, parseCodexTypeName, stripShellWrapperForDisplay } from "../tool/format";
import { resolveToolMeta } from "../tool/meta";
import { isSwarmWaitTool } from "./processWaitStatus";
import { extractLatestTodos } from "./todoExtract";
import { currentTurnStartIndex } from "./turnSegment";
import { deriveActivePlanStep } from "./TurnActivity";

export type ComposerTodoProgress = { done: number; total: number };

export type ComposerContextPressureBadge = {
  pct: number;
  tone: "neutral" | "warning" | "critical";
};

export type ComposerTurnPulse = {
  phaseLabel: string;
  summary: string | null;
  todoProgress: ComposerTodoProgress | null;
  turnStartedAt: number | null;
};

const SHELL_TOOLS = new Set(["bash", "shell", "run_terminal_command", "run_terminal_cmd"]);
const CAT_WRITE_RE = /(?:^|[^0-9&<>])>>?\s*[^\s&|>]/;
const SEARCH_TOOL_TOKENS = new Set([
  "grep",
  "glob",
  "websearch",
  "web_search",
  "webfetch",
  "web_fetch",
  "search_tool",
  "semantic_search",
  "semanticsearch",
  "list_dir",
  "glob_file_search",
  "globfilesearch",
]);
const VERB_LEAD =
  /^(?:读|编|写|搜|查|调|生|创|删|启|进|退|停|委|等|压|抓|识|解|排|导|上|下|发|打|运|执|分|检|更|安|保|提|拉|推|合|比|转|翻|整|浏)/;

function toolStillRunning(message: ChatMessage): boolean {
  return message.role === "tool" && !message._completed && !message.error && !message._isError;
}

function commandText(message: ChatMessage): string {
  const input = message.inputJson;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    if (typeof record.command === "string") return record.command;
    if (typeof record.cmd === "string") return record.cmd;
    if (typeof record.file_path === "string") return record.file_path;
    if (typeof record.path === "string") return record.path;
  }
  if (typeof message.inputPreview === "string") return message.inputPreview;
  return message.text ?? "";
}

function skipHeadSpace(command: string, index: number): number {
  while (index < command.length && /[\t \n]/.test(command[index] ?? "")) index += 1;
  return index;
}

function readHeadWord(command: string, index: number): { word: string; next: number } | null {
  let i = skipHeadSpace(command, index);
  if (i >= command.length) return { word: "", next: i };
  let word = "";
  let started = false;
  while (i < command.length) {
    const ch = command[i] ?? "";
    if (started && /[\t \n]/.test(ch)) break;
    if (!started && /[;&|<>()]/.test(ch)) return null;
    if (started && /[;&|<>()]/.test(ch)) break;
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      word += command.slice(i + 1, end);
      i = end + 1;
      started = true;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\") {
          word += command[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (command[i] === "$" || command[i] === "`") return null;
        word += command[i] ?? "";
        i += 1;
      }
      if (command[i] !== '"') return null;
      i += 1;
      started = true;
      continue;
    }
    if (ch === "$" || ch === "`" || ch === "\\") return null;
    word += ch;
    i += 1;
    started = true;
  }
  return { word, next: i };
}

function reliableHeadCall(command: string): { bin: string; op: string } | null {
  let i = 0;
  for (;;) {
    const word = readHeadWord(command, i);
    if (!word || !word.word) return null;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word.word)) {
      i = word.next;
      continue;
    }
    const bin = word.word.split("/").pop() ?? "";
    const opWord = readHeadWord(command, word.next);
    if (!opWord) return null;
    return { bin, op: opWord.word.toLowerCase() };
  }
}

function toolToken(name: string): string {
  let token = name.trim();
  const lower = token.toLowerCase();
  const mcpAt = lower.indexOf("mcp__");
  if (mcpAt >= 0) {
    const segs = token.slice(mcpAt + 5).split("__");
    token = (segs.length >= 2 ? segs[segs.length - 1] : segs[0]) ?? token;
  } else if (lower.startsWith("codex:")) {
    token = token.slice(token.indexOf(":") + 1);
  }
  return token.replace(/-/g, "_").toLowerCase();
}

function isInspectionTool(name: string): boolean {
  if (parseCodexTypeName(name) === "imageView") return true;
  const head = name.toLowerCase();
  return head === "read" || head === "view" || head.endsWith(":read") || head.endsWith(":view");
}

function fallbackActionPhrase(message: ChatMessage): string {
  try {
    const display = normalizeToolForDisplay(message);
    const token = toolToken(display.name);
    if (SHELL_TOOLS.has(token) || token === "bash" || token === "sh") {
      return "正在运行命令";
    }
    const label = (resolveToolMeta(display.name, null).label.split(/[:：]/)[0] ?? "").trim();
    if (!label || label === display.name || /^[\x00-\x7F]+$/.test(label)) return "工具执行中";
    return VERB_LEAD.test(label) ? `正在${label}` : `正在使用${label}`;
  } catch {
    return "工具执行中";
  }
}

/**
 * 活跃运行工具的语义短语（不暴露原始路径、参数或命令正文，与 ProcessDisclosure 同口径）。
 */
export function runningToolPhrase(message: ChatMessage): string {
  if (isSwarmWaitTool(message)) return "等待蜂群回复";
  const name = message.toolName ?? "";
  if (name === "AskUserQuestion") return "等待你回答";
  if (name === "ExitPlanMode") return "等待你确认计划";
  const command = stripShellWrapperForDisplay(commandText(message));
  const head = reliableHeadCall(command);
  if (head?.bin === "oc-memory") {
    if (head.op === "delegate-wait") return "等待子任务完成";
    if (head.op === "core-search" || head.op === "session-search" || head.op === "archival-search") {
      return "正在搜索资料";
    }
  }
  if (head?.bin === "oc-browser" && head.op === "screenshot") return "工具执行中";
  if (/browser_take_screenshot/i.test(name)) return "工具执行中";

  const codex = parseCodexTypeName(name);
  const input = message.inputJson;
  const inputType =
    input && typeof input === "object" && !Array.isArray(input) && typeof (input as { type?: unknown }).type === "string"
      ? (input as { type: string }).type
      : "";
  const token = toolToken(name);
  if (
    codex === "imageGeneration" ||
    inputType === "imageGeneration" ||
    token === "imagegen" ||
    token === "image_gen" ||
    token === "image_generation" ||
    token === "generate_image"
  ) {
    return "正在生成图片";
  }
  if (codex === "imageView" || token === "view_image") return "正在查看图片";
  if (token === "understand_image") return "正在识别图片";
  if (isInspectionTool(name) || token === "read" || token === "read_file") return "正在读取文件";
  if (SEARCH_TOOL_TOKENS.has(token)) return "正在搜索资料";

  if (SHELL_TOOLS.has(token) || token === "bash" || token === "sh") {
    const bin = (head?.bin ?? "").toLowerCase();
    if (bin === "rg" || bin === "grep" || bin === "find") return "正在搜索资料";
    if (bin === "cat" && CAT_WRITE_RE.test(command)) return "正在写入文件";
    if (bin === "cat" || bin === "view") return "正在读取文件";
  }
  return fallbackActionPhrase(message);
}

export function deriveTurnPhaseLabel(opts: {
  stopping?: boolean;
  compacting?: boolean;
  turnStatus?: ChatSession["_turnStatus"];
  recoveryStatus?: ChatSession["_recoveryStatus"];
  environmentPreparing?: boolean;
}): string {
  if (opts.stopping || opts.recoveryStatus?.kind === "stopping") return "正在中断";
  if (opts.compacting || opts.turnStatus === "compacting") return "正在压缩上下文";
  if (isRetryingTurnStatus(opts.turnStatus) || opts.recoveryStatus?.kind === "retrying") {
    return "自动重试中";
  }
  if (
    opts.environmentPreparing ||
    opts.turnStatus === "engine_starting" ||
    opts.turnStatus === "engine_resuming"
  ) {
    return "启动环境中";
  }
  return "工作中";
}

function formatProgressHintForPulse(hint: string | undefined): string | null {
  const trimmed = hint?.trim();
  if (!trimmed) return null;
  if (trimmed === MODEL_THINKING_WORKING_DETAIL) return "深度思考中";
  const mapped = formatLiveActivityAction(trimmed);
  return mapped || null;
}

export function deriveComposerTurnPulse(opts: {
  activeSess?: Pick<
    ChatSession,
    | "_recoveryStatus"
    | "_turnStatus"
    | "_turnProgressHint"
    | "_turnStartedAt"
    | "_lastFrameAt"
    | "_compactingManual"
  >;
  timelineMessages: readonly ChatMessage[];
  environmentPreparing?: boolean;
}): ComposerTurnPulse {
  const { activeSess, timelineMessages, environmentPreparing } = opts;
  const phaseLabel = deriveTurnPhaseLabel({
    compacting: Boolean(activeSess?._compactingManual),
    turnStatus: activeSess?._turnStatus,
    recoveryStatus: activeSess?._recoveryStatus,
    environmentPreparing,
  });

  const turnStart = currentTurnStartIndex(timelineMessages);
  let activeRunningTool: ChatMessage | undefined;
  for (let i = timelineMessages.length - 1; i >= turnStart; i--) {
    const row = timelineMessages[i];
    if (row && toolStillRunning(row)) {
      activeRunningTool = row;
      break;
    }
  }

  const todos = extractLatestTodos(timelineMessages, turnStart);
  const todoProgress: ComposerTodoProgress | null =
    todos.length > 0
      ? {
          done: todos.filter((t) => t.status === "completed").length,
          total: todos.length,
        }
      : null;

  const rawSummary =
    (activeRunningTool ? runningToolPhrase(activeRunningTool) : null) ??
    formatProgressHintForPulse(activeSess?._turnProgressHint) ??
    deriveActivePlanStep(todos) ??
    (activeSess?._turnStatus === "waiting_for_user" ? "等待你确认" : null);

  const summary = rawSummary && rawSummary !== phaseLabel ? rawSummary : null;

  const turnStartedAt =
    typeof activeSess?._turnStartedAt === "number" && Number.isFinite(activeSess._turnStartedAt)
      ? activeSess._turnStartedAt
      : typeof activeSess?._lastFrameAt === "number" && Number.isFinite(activeSess._lastFrameAt)
        ? activeSess._lastFrameAt
        : null;

  return {
    phaseLabel,
    summary,
    todoProgress,
    turnStartedAt,
  };
}

/** 单行脉搏条耗时格式：小于 1 小时显示 `0:42` / `12:05`，1 小时及以上显示 `1:02:05`。 */
export function formatPulseElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${ss}`;
  return `${m}:${ss}`;
}

/** 仅在水位 ≥ 60% 或 nearLimit（含 critical）时展示克制的上下文水位胶囊。 */
export function resolveContextPressureBadge(
  pressure: (SessionContextPressureState & { nearLimit?: boolean }) | null | undefined,
): ComposerContextPressureBadge | null {
  if (!pressure || !Number.isFinite(pressure.usedRatio)) return null;
  const nearLimit = pressure.nearLimit === true || pressure.level === "critical";
  const pct = Math.max(0, Math.round(pressure.usedRatio * 100));
  if (pct < 60 && !nearLimit) return null;
  const tone: ComposerContextPressureBadge["tone"] =
    pct >= 90 || pressure.level === "critical"
      ? "critical"
      : pct >= 75 || nearLimit
        ? "warning"
        : "neutral";
  return { pct, tone };
}
