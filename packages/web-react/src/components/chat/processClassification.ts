import { type ChatMessage, isRetryingTurnStatus } from "../../lib/chat/model";
import {
  TRAILING_PATH_JUNK,
  artifactEvidenceKeys,
  assistantCarriesDeliverable,
  generatedFileKey,
  isFoldableWorkRole,
} from "../../lib/chat/deliverableEvidence";
import {
  isAnsweredPermissionPrompt,
  selectFollowingTurnOutcome,
} from "@openclaude/client-core/chat/turnAggregate";
import { isSyntheticEmptyTurnNotice } from "../../lib/chat/sanitizeChatMessages";
import { agentDisplayName } from "./agentNames";
import { detectShellFileWrites, normalizeToolForDisplay, parseCodexTypeName, stripShellWrapperForDisplay, type ToolInput } from "../tool/format";
import { detectOcCli, humanStepTitle, resolveToolMeta } from "../tool/meta";
import { resolveToolStatus } from "../tool/status";
import type { TurnActivityInfo } from "./TurnActivity";
import { safeArtifactSrc } from "../tool/artifactSrc";
/** View-only fold for the main chat; never invents duration when elapsed time is untrustworthy. */

const INTERACTIVE_TOOL_RE =
  /ask_user|request_user_input|present_options|present_task_approval|exit_plan_mode|exitplanmode|^swarmboard$/i;

export { artifactEvidenceKeys, assistantCarriesDeliverable, isFoldableWorkRole };

function goalStatusValue(message: ChatMessage): string {
  return (message.goalStatus ?? "").trim().toLowerCase();
}

/** A real goal row whose normalized status is cleared (errored rows stay visible). */
export function isClearedGoalRecord(message: ChatMessage): boolean {
  if (message.role !== "goal") return false;
  if (message.error || message._isError || message._errorCode) return false;
  if (message.cleared === true) return true;
  return goalStatusValue(message) === "cleared";
}

/** Completed/cleared goal rows are historical diagnostics; active/paused/blocked goals stay top-level. */
export function isHistoricalGoalRecord(message: ChatMessage): boolean {
  if (message.role !== "goal") return false;
  if (message.error || message._isError || message._errorCode) return false;
  if (isClearedGoalRecord(message)) return true;
  return goalStatusValue(message) === "completed";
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

const SHELL_TOOLS = new Set(["bash", "shell", "run_terminal_command", "run_terminal_cmd"]);
/** `cat > f <<'EOF'`、`cat a >> b`:首词是 cat,其实是写文件(`2>`、`>&2` 不算)。 */
const CAT_WRITE_RE = /(?:^|[^0-9&<>])>>?\s*[^\s&|>]/;

const ARTIFACT_CLIS = new Set(["oc-report", "oc-slides", "oc-poster"]);

function dedupe(keys: string[]): string[] {
  return [...new Set(keys)];
}

function toolSucceeded(message: ChatMessage): boolean {
  return message.role === "tool" && message._completed === true && !message.error && !message._isError;
}

function commandOf(input: ToolInput): string {
  if (!input) return "";
  if (typeof input.command === "string") return input.command;
  if (typeof input.cmd === "string") return input.cmd;
  return "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A path the existing card will actually sign and render, not a mention in a log line. */
function renderedLocatorKey(raw: string): string | null {
  const generated = generatedFileKey(raw);
  if (generated) return generated;
  const cleaned = raw.trim().replace(TRAILING_PATH_JUNK, "");
  if (!cleaned || !safeArtifactSrc(cleaned)) return null;
  if (/\.(?:png|jpe?g|gif|webp|mp3|wav|m4a|flac|mp4|mov|webm)$/i.test(cleaned)) return `img:${cleaned}`;
  return `file:${cleaned}`;
}

function isInspectionTool(name: string): boolean {
  if (parseCodexTypeName(name) === "imageView") return true;
  const head = name.toLowerCase();
  return head === "read" || head === "view" || head.endsWith(":read") || head.endsWith(":view");
}

function artifactRecord(output: string, outputJson: unknown): Record<string, unknown> | null {
  const fromJson = asRecord(outputJson);
  if (typeof fromJson?.output === "string" || typeof fromJson?.qmd === "string") return fromJson;
  return asRecord(output);
}

function artifactOutputKeys(command: string, output: string, outputJson: unknown): string[] {
  const cli = detectOcCli(command);
  if (!cli || !ARTIFACT_CLIS.has(cli)) return [];
  const data = artifactRecord(output, outputJson);
  if (!data) return [];
  const keys: string[] = [];
  for (const field of ["output", "qmd"]) {
    const value = data[field];
    if (typeof value !== "string") continue;
    const key = renderedLocatorKey(value);
    if (key) keys.push(key);
  }
  return keys;
}

/** Only oc-report/slides/poster stay up when returning a viewable file; browser and media generation steps fold into 处理过程. */
function renderedToolMediaKeys(message: ChatMessage): string[] {
  if (!toolSucceeded(message)) return [];
  let name = message.toolName ?? "";
  let input: ToolInput = null;
  let output = typeof message.output === "string" ? message.output : "";
  let outputJson = message.outputJson;
  try {
    const display = normalizeToolForDisplay(message);
    name = display.name || name;
    input = display.input;
    if (typeof display.tool.output === "string") output = display.tool.output;
    if (display.tool.outputJson !== undefined) outputJson = display.tool.outputJson;
  } catch {
    /* fall back to the raw tool row */
  }
  if (isInspectionTool(name)) return [];
  const command = commandOf(input);
  return dedupe(artifactOutputKeys(command, output, outputJson));
}

/**
 * A successful tool stays on the result layer only when its card renders media
 * the assistant does not already show.
 */
export function toolShowsUniqueArtifact(
  message: ChatMessage,
  assistantArtifactKeys?: ReadonlySet<string>,
): boolean {
  const keys = renderedToolMediaKeys(message);
  if (keys.length === 0) return false;
  const owned = assistantArtifactKeys ?? new Set<string>();
  return keys.some((key) => !owned.has(key));
}

/** CCB tools whose prompt card (role=permission) fully replaces the tool row. */
const PROMPT_CARD_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

/** A tool row the user acts on (excluding AskUserQuestion / ExitPlanMode, which are owned by their permission prompt card). */
export function isInteractiveToolMessage(message: ChatMessage): boolean {
  if (message.role !== "tool") return false;
  const rawName = message.toolName ?? "";
  let name = rawName;
  try {
    name = normalizeToolForDisplay(message).name || rawName;
  } catch {
    name = rawName;
  }
  if (PROMPT_CARD_TOOLS.has(rawName) || PROMPT_CARD_TOOLS.has(name)) return false;
  return INTERACTIVE_TOOL_RE.test(rawName) || INTERACTIVE_TOOL_RE.test(name);
}

function interactiveTool(message: ChatMessage): boolean {
  return isInteractiveToolMessage(message);
}

/** Drop duplicate AskUserQuestion / ExitPlanMode tool rows that have an exact matching permission prompt card (`toolName` + `toolUseId`). */
export function promptShadowedToolIds(messages: readonly ChatMessage[]): Set<string> {
  const promptKeys = new Set<string>();
  for (const message of messages) {
    const toolName = message.toolName ?? "";
    if (message.role === "permission" && PROMPT_CARD_TOOLS.has(toolName) && message.toolUseId) {
      promptKeys.add(`${toolName}\u0000${message.toolUseId}`);
    }
  }
  const ids = new Set<string>();
  if (promptKeys.size === 0) return ids;
  for (const message of messages) {
    const toolName = message.toolName ?? "";
    if (message.role !== "tool" || !PROMPT_CARD_TOOLS.has(toolName)) continue;
    const toolUseId = message.toolUseId ?? message.blockId;
    if (toolUseId && promptKeys.has(`${toolName}\u0000${toolUseId}`)) ids.add(message.id);
  }
  return ids;
}

/** OCV5-307: already-answered permission prompts fold into the process rail; pending/unanswered prompts stay top-level. */
export function isAnsweredPrompt(message: ChatMessage): boolean {
  return isAnsweredPermissionPrompt(message);
}

export function hasErrorMark(message: ChatMessage): boolean {
  return Boolean(message.error || message._isError || message._errorCode);
}

/** An assistant row that carries a turn error (model unavailable, engine error…). */
export function isErroredAssistant(message: ChatMessage): boolean {
  return message.role === "assistant" && hasErrorMark(message);
}

/** OCV5-307: full cards on the process rail (answered prompts and recovered errored assistants). */
export function isProcessCardMessage(message: ChatMessage): boolean {
  return isAnsweredPrompt(message) || isErroredAssistant(message);
}

/** A delegated child row (including failed/timed-out subtasks folded inside the process). */
function finishedSubtask(message: ChatMessage): boolean {
  return message.role === "agent-group" || message.role === "delegate-progress";
}

/** A background child that has not reached a terminal status must stay on the top level. */
function liveBackgroundSubtask(message: ChatMessage): boolean {
  if (message.role !== "agent-group" && message.role !== "delegate-progress") return false;
  if (message._source === "server") return false;
  if (message._completed === true || message._delegateStatus === "ok") return false;
  if (message._isError || message.error) return false;
  if (message._delegateStatus === "failed" || message._delegateStatus === "timeout") return false;
  return message._background === true;
}

/** Ordinary tool/thinking/plan miss stays folded inside the disclosure. */
function ordinaryToolMiss(message: ChatMessage): boolean {
  if (message.role !== "tool" && message.role !== "thinking" && message.role !== "plan") return false;
  return Boolean(message.error || message._isError || message._errorCode);
}

/** Fold quiet process rows; keep interactive prompts, live background subtasks, and turn-level failures outside. */
export function isProcessMessage(
  message: ChatMessage,
  final: boolean,
  assistantArtifactKeys?: ReadonlySet<string>,
  /** The turn did more work after this row (caller-computed). Only used for errored assistants. */
  continued = false,
): boolean {
  if (
    message._turnStatusRecord ||
    message._genPlaceholder ||
    message._turnTapeProcess ||
    isSyntheticEmptyTurnNotice(message) || (message.role === "assistant" && !!message._userError)
  ) {
    return false;
  }
  // OCV5-307: an error only keeps a row on the top level when it is the turn's
  // outcome. Tool/thought/plan misses, finished (incl. failed) subtasks and an
  // assistant error the turn continued past are steps — they fold like the rest.
  if (
    hasErrorMark(message) &&
    !ordinaryToolMiss(message) &&
    !finishedSubtask(message) &&
    !(continued && message.role === "assistant")
  ) {
    return false;
  }
  if ((message._delegateStatus === "failed" || message._delegateStatus === "timeout") && !finishedSubtask(message)) {
    return false;
  }
  if (liveBackgroundSubtask(message)) return false;
  if (isAnsweredPrompt(message)) return true;
  if (interactiveTool(message)) return false;
  if (toolShowsUniqueArtifact(message, assistantArtifactKeys)) return false;
  if (isHistoricalGoalRecord(message)) return true;
  if (message.role === "assistant") {
    if (message.cronPush) return false;
    if (assistantCarriesDeliverable(message)) return false;
    return !final;
  }
  return isFoldableWorkRole(message);
}

function commandHead(message: ChatMessage): string {
  const command = commandText(message).trim();
  const token = command.split(/\s+/)[0] ?? "";
  const base = token.split("/").pop() ?? token;
  return base.replace(/^['"]|['"]$/g, "");
}

export function countLabel(message: ChatMessage): string {
  if (message.role === "tool") {
    const tool = (message.toolName ?? "").toLowerCase();
    const head = commandHead(message).toLowerCase();
    const verb = SHELL_TOOLS.has(tool) ? head : tool || head;
    if (verb === "cat" && CAT_WRITE_RE.test(commandText(message))) return "编辑";
    if (verb === "read" || verb === "view" || verb === "cat") return "读取";
    if (verb === "edit" || verb === "write" || verb === "patch" || verb === "multiedit") return "编辑";
    if (verb === "grep" || verb === "rg" || verb === "glob" || verb === "find" || verb === "search") return "搜索";
    if (SEARCH_TOOL_TOKENS.has(toolToken(message.toolName ?? ""))) return "搜索";
    if (SHELL_TOOLS.has(tool) || verb === "bash" || verb === "sh" || verb === "exec") return "命令";
    if (tool === "askuserquestion") return "问答";
    if (tool === "exitplanmode") return "计划确认";
    return "工具";
  }
  if (message.role === "thinking") return "思考";
  if (message.role === "plan") return "计划";
  if (message.role === "goal") return "目标";
  if (message.role === "agent-group" || message.role === "delegate-progress") return "子任务";
  if (message.role === "permission") {
    if (message.toolName === "AskUserQuestion") return "问答";
    return /^exitplanmode$|exit_plan_mode/i.test(message.toolName ?? "") ? "计划确认" : "授权";
  }
  return "";
}

// ── UI-3 人话摘要 ────────────────────────────────────────────────────────────
// 摘要只说用户关心的几类事(读 / 写 / 命令 / 搜索 / 子任务 / 附件),按次数取前三类;思考、问答和
// 「准备工作」(查技能、查工具、记忆、任务列表、平台自检、--help、读技能说明)不进摘要。

const PREP_LABELS = new Set([
  "查看技能", "技能列表", "技能检索", "启用技能", "查找工具", "任务列表", "记忆", "核心记忆", "记忆检索", "记忆更新",
  "历史检索", "归档检索", "MCP 资源列表", "MCP 资源模板",
]);

const COUNT_KIND: Record<string, string> = { 读取: "read", 编辑: "write", 搜索: "search", 命令: "cmd", 工具: "other" };

const KIND_PHRASE: Record<string, (n: number) => string> = {
  read: (n) => `读了 ${n} 个文件`,
  attach: (n) => `读了 ${n} 个附件`,
  write: (n) => `写了 ${n} 个文件`,
  cmd: (n) => `运行了 ${n} 条命令`,
  search: (n) => `搜索了 ${n} 次`,
  sub: (n) => `派出 ${n} 个子任务`,
  other: (n) => `调用了 ${n} 次工具`,
};

export function workKind(message: ChatMessage): string {
  if (message.role === "agent-group" || message.role === "delegate-progress") return "sub";
  if (message.role === "thinking") return "think";
  if (message.role !== "tool" || PROMPT_CARD_TOOLS.has(message.toolName ?? "")) return "";
  try {
    const display = normalizeToolForDisplay(message);
    if (PROMPT_CARD_TOOLS.has(display.name)) return "";
    const label = resolveToolMeta(display.name, display.input).label;
    const head = reliableHeadCall(stripShellWrapperForDisplay(commandOf(display.input)));
    // 读工具给 file_path,shell 的 `cat …` 只有命令文本:两处都看。
    const target = String(display.input?.file_path ?? "") || commandOf(display.input);
    if (PREP_LABELS.has(label) || head?.bin === "oc-system" || /^(?:-h|--help|help)$/.test(head?.op ?? "") || /\/skills\/[^\s'"]*SKILL\.md\b/i.test(target)) {
      return "prep";
    }
    // 等子任务是委派的一部分,不是又一条命令;不进摘要。
    if (label === "等待委派") return "wait";
    if (/^(?:委[派托]|并行委派|子任务$)/.test(label)) return "call";
    if (label === "写入文件") return "write";
    // 其余按工具名或命令首词归类(cat 是读、cat > f 是写、rg 是搜),不扫参数。
    const kind = COUNT_KIND[countLabel(message)] ?? "";
    // 用户上传的附件单独说:没发附件时,「读了 1 个文件」不能被读成读了附件。
    return kind === "read" && target.includes("/.openclaude/uploads/") ? "attach" : kind;
  } catch {
    return "other";
  }
}

function delegateCallCount(message: ChatMessage): number {
  try {
    const tasks = normalizeToolForDisplay(message).input?.tasks;
    if (Array.isArray(tasks) && tasks.length > 0) return tasks.length;
  } catch {
    // malformed inputJson falls back to output header or 1
  }
  const hit = /并行委派\s*(\d+)\s*个子任务/.exec(String(message.output ?? ""));
  const parsed = hit ? Number(hit[1]) : 0;
  return parsed > 0 ? parsed : 1;
}

/** 「读了 6 个文件、派出 1 个子任务、写了 1 个文件」。没有可说的事返回空串。 */
export function workSummary(messages: readonly ChatMessage[]): string {
  const counts = new Map<string, number>();
  for (const message of messages) {
    const kind = workKind(message);
    if (!kind) continue;
    const step = kind === "call" ? delegateCallCount(message) : 1;
    counts.set(kind, (counts.get(kind) ?? 0) + step);
  }
  // 委派调用和子任务卡常是同一件事:取两者较大的那个,不重复数。
  const calls = counts.get("call") ?? 0;
  if (calls > (counts.get("sub") ?? 0)) counts.set("sub", calls);
  return [...counts]
    .filter(([kind]) => KIND_PHRASE[kind])
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([kind, n]) => KIND_PHRASE[kind]!(n))
    .join("、");
}


/**
 * 重试、停止、引擎启动、压缩、等你确认、队长步骤:这些阶段由 TurnActivity 说(B4-SPEC §3.4 唯一的
 * 阶段来源),时间线底部单独一行。那时过程外壳不再挂自己的「正在…」,同一时刻只有一行运行状态。
 */
export function keepDistinctActivity(info: TurnActivityInfo | null | undefined): boolean {
  if (!info) return false;
  if (info.recoveryStatus?.kind === "stopping") return true;
  if (isRetryingTurnStatus(info.turnStatus)) return true;
  const status = info.turnStatus;
  if (status === "compacting" || status === "engine_starting" || status === "engine_resuming" || status === "waiting_for_user") {
    return true;
  }
  return !!info.leaderStep;
}

/**
 * 本轮怎么收的尾（委托 TurnAggregate 纯函数只读投影统一判定终态，覆盖早段工具后的尾部崩溃/状态终态帧
 * 与无后续 assistant 的崩溃/中断分页段，同时保持连续 `ccb-tn-*` 后台回调之间的严格轮次隔离）。
 */
export function turnOutcome(
  following: readonly ChatMessage[] | undefined,
  ownerId?: string,
  sectionMessages?: readonly ChatMessage[],
): "done" | "stopped" | "failed" {
  return selectFollowingTurnOutcome(following, ownerId, sectionMessages);
}

export type ProcessSection<T> = {
  key: string;
  narrative: boolean;
  goal: boolean;
  /** Full cards on the rail (answered prompts, recovered errors): always visible, never behind a count toggle. */
  card?: boolean;
  items: T[];
  messages: ChatMessage[];
};

export function processSections<T>(
  items: readonly T[],
  messagesOf: (item: T) => ChatMessage[],
  keyOf: (item: T) => string,
): ProcessSection<T>[] {
  const sections: ProcessSection<T>[] = [];
  for (const item of items) {
    const messages = messagesOf(item);
    const card = messages.length > 0 && messages.every(isProcessCardMessage);
    const narrative = !card && messages.length > 0 && messages.every((message) => message.role === "assistant");
    const goal = !narrative && !card && messages.length > 0 && messages.every((message) => isHistoricalGoalRecord(message));
    const previous = sections.at(-1);
    if (!narrative && !goal && !card && previous && !previous.narrative && !previous.goal && !previous.card) {
      previous.items.push(item);
      previous.messages.push(...messages);
    } else {
      sections.push({ key: keyOf(item), narrative, goal, card, items: [item], messages: [...messages] });
    }
  }
  return sections;
}

export function toolStillRunning(message: ChatMessage): boolean {
  return message.role === "tool" && !message._completed && !message.error && !message._isError;
}

function toolCompletedEnd(message: ChatMessage): number | null {
  if (message.role !== "tool" || !message._completed) return null;
  const ts = typeof message.ts === "number" && Number.isFinite(message.ts) && message.ts > 0 ? message.ts : null;
  if (typeof message.completedAt === "number" && Number.isFinite(message.completedAt) && message.completedAt > 0) {
    if (ts !== null && message.completedAt < ts) return null;
    return message.completedAt;
  }
  if (
    ts !== null &&
    typeof message.durationMs === "number" &&
    Number.isFinite(message.durationMs) &&
    message.durationMs >= 0
  ) {
    return ts + message.durationMs;
  }
  return null;
}

/**
 * 界定当前活跃执行波次的起始下标：
 * 1. 出现在更晚的 thinking / plan / assistant 之前的工具已被后续模型步骤取代；
 * 2. 同一连续工具段内，若某工具在更早已完成工具的结束时刻之后才启动，说明已跨入新一轮串行工具波次；
 *    缺失 completedAt/durationMs 时保守不切分，绝不误伤同批并发里「快工具先完、慢工具仍在跑」的场景。
 */
export function activeToolWaveStart(messages: readonly ChatMessage[]): number {
  let waveStart = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]!.role;
    if (role === "thinking" || role === "plan" || role === "assistant") {
      waveStart = i + 1;
      break;
    }
  }
  let latestCompletedEnd: number | null = null;
  for (let i = waveStart; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role !== "tool") continue;
    const ts = message.ts;
    if (
      latestCompletedEnd !== null &&
      typeof ts === "number" &&
      Number.isFinite(ts) &&
      ts > latestCompletedEnd
    ) {
      waveStart = i;
      latestCompletedEnd = null;
    }
    const end = toolCompletedEnd(message);
    if (end !== null) {
      latestCompletedEnd = latestCompletedEnd === null ? end : Math.max(latestCompletedEnd, end);
    }
  }
  return waveStart;
}

/** 仅返回当前活跃执行波次内真正在运行的工具，避免历史悬空幽灵工具劫持标题或计时器。 */
export function activeRunningTools(messages: readonly ChatMessage[]): ChatMessage[] {
  const start = activeToolWaveStart(messages);
  const running: ChatMessage[] = [];
  for (let i = start; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (toolStillRunning(message)) running.push(message);
  }
  return running;
}

function skipHeadSpace(command: string, index: number): number {
  while (index < command.length && /[\t \n]/.test(command[index] ?? "")) index += 1;
  return index;
}

/**
 * One shell word at the head. Quoted text stays inside the word, so a semicolon
 * in an argument is not a new command. `$`, backticks, or an unfinished quote
 * make the head unreliable and return null.
 */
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
        if (command[i] === "\\" ) {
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

/** First command only. Later statements and quoted lookalikes are ignored. */
function reliableHeadCall(command: string): { bin: string; op: string } | null {
  let i = 0;
  for (;;) {
    const word = readHeadWord(command, i);
    if (!word) return null;
    if (!word.word) return null;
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

/**
 * Default live status. Tool metadata and command-position CLI verbs only —
 * never a substring of the arguments, and never the raw command, path, or job id.
 */
export function runningToolPhrase(message: ChatMessage): string {
  const name = message.toolName ?? "";
  // A question / plan review still open is waiting on the user, not running a tool.
  if (name === "AskUserQuestion") return "等待你回答";
  if (name === "ExitPlanMode") return "等待你确认计划";
  const command = stripShellWrapperForDisplay(commandText(message));
  const head = reliableHeadCall(command);
  if (head?.bin === "oc-memory") {
    if (head.op === "delegate-wait") return "等待子任务完成";
    if (head.op === "core-search" || head.op === "session-search" || head.op === "archival-search") return "正在搜索资料";
  }
  if (head?.bin === "oc-browser" && head.op === "screenshot") return "工具执行中";
  if (head?.bin === "oc-minimax" || head?.bin === "mmx") {
    if (head.op === "image") return "正在生成图片";
    if (head.op === "video") return "正在生成视频";
    if (head.op === "music") return "正在生成音乐";
    if (head.op === "speech") return "正在语音合成";
    if (head.op === "lyrics" || head.op === "lyric") return "正在生成歌词";
    return "正在生成媒体";
  }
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
  return actionPhrase(message);
}

const VERB_LEAD = /^(?:读|编|写|搜|查|调|生|创|删|启|进|退|停|委|等|压|抓|识|解|排|导|上|下|发|打|运|执|分|检|更|安|保|提|拉|推|合|比|转|翻|整|浏)/;

/** OCV5-310: generic live phrase from reliable shell head or registered Chinese tool label. */
function actionPhrase(message: ChatMessage): string {
  try {
    const display = normalizeToolForDisplay(message);
    if (SHELL_TOOLS.has(toolToken(display.name)) || toolToken(display.name) === "bash" || toolToken(display.name) === "sh") {
      return "正在运行命令";
    }
    const label = (resolveToolMeta(display.name, null).label.split(/[:：]/)[0] ?? "").trim();
    if (!label || label === display.name || /^[\x00-\x7F]+$/.test(label)) return "工具执行中";
    return VERB_LEAD.test(label) ? `正在${label}` : `正在使用${label}`;
  } catch {
    return "工具执行中";
  }
}

/** 「委派给 质量审查员：检查报告格式」;并行委派列出各自接手的子代理与子任务数。 */
export function delegateTitle(rows: readonly ChatMessage[]): string {
  const names = [...new Set(rows.map((message) => agentDisplayName(message._delegateAgentId) || "子代理"))];
  if (rows.length > 1) return `委派给 ${names.join("、")}（${rows.length} 个子任务）`;
  const goal = (rows[0]?._delegateGoal || rows[0]?.text || "").replace(/\s+/g, " ").trim();
  return goal ? `委派给 ${names[0]}：${goal}` : `委派给 ${names[0]}`;
}
