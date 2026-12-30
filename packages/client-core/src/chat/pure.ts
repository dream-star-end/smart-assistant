/**
 * v5 WS 消费侧**纯函数 + 常量**——零 DOM、零 React、零 timer。
 *
 * 这些全部从现网 vanilla 权威蓝本逐条复刻（行号默认指
 * packages/web/public/modules/websocket.js，emptyTurn.js / partialJson.js /
 * state.js 已单独标注）。它们是 parity 验收的天然测试锚点：现网每个都有对应单测，
 * 漏掉/改坏任一个 = 重现一类历史已修 bug。
 */
import { isSystemCallbackClientMessageId, PROMPT_PRIVACY_MESSAGE, SESSION_COMPACT_MESSAGE } from "@openclaude/protocol/idleRecoveryError";
import { EXPECTED_TURN_ERROR_CODES, isDisplayableServerMessage, isKnownTurnErrorCode, normalizeTurnErrorCode, REPORT_EXEMPT_TURN_ERROR_CODES, type TurnErrorCode, turnErrorSemantics } from "@openclaude/protocol/turnErrorTaxonomy";
import { formatLiveActivityAction } from "./liveActivityLabel";
import type {
  OutboundContentBlock,
  OutboundMessageWire,
} from "./frames";

// ═══════════════ 常量 ═══════════════

/** safeWsSend 背压上限（websocket.js:122）。2MB ≈ 128 条已排队 prompt。*/
export const SAFE_WS_BUFFER_BYTES = 2 * 1024 * 1024;
/** app-level close code：背压/发送失败主动断开自愈（websocket.js:123）。*/
export const WS_CLOSE_CODE_STALLED = 4000;
/** keepalive 探活超时主动断（websocket.js:184）。*/
export const WS_CLOSE_CODE_KEEPALIVE = 4001;

/** offline 事件迟到确认窗口（websocket.js:66）。*/
export const OFFLINE_LATCH_GRACE_MS = 60_000;
/** visibility 触发立即重连的去抖（websocket.js:70）。*/
export const VISIBILITY_RECONNECT_COOLDOWN_MS = 2000;
/** ping 探活超时（websocket.js:87-88）。切回前台的探活收紧到 1.5s：移动端锁屏后 WS 常
 *  变"看似 OPEN 实则死链",5s 才发现太慢、超时定时器可能抢先误报；1.5s 内无 pong 即 close
 *  自愈重连（健康连接 pong 立刻返回、无副作用），是比"每次切回都强制重连"风险更低的选择。*/
export const PROBE_TIMEOUT_VISIBILITY_MS = 1500;
/** 刚 OPEN 的连接跳过 visibility 1.5s ping 探活。微信 WebView / 慢网首连 pong
 *  往往来不及在 1.5s 内回来，探活会 close(4000) 把刚活的链路掐掉，横幅闪「已断线」。*/
export const VISIBILITY_PROBE_GRACE_AFTER_OPEN_MS = 10_000;
export const PROBE_TIMEOUT_KEEPALIVE_MS = 10000;
/** REST 对账去抖：同一会话 5s 内至多触发一次 syncSession（切回前台/重连成功都会打）。*/
export const SYNC_DEBOUNCE_MS = 5000;
/** keepalive 心跳间隔（websocket.js:2113）。*/
export const KEEPALIVE_INTERVAL_MS = 30_000;
/** OCV5-1157: persisting 阶段（费用预估 / 本地 IDB 独占认领）外层防卡死超时；
 *  须大于 IDB 事务超时（4s）与费用预估接口超时（5s），仅在底层 Promise 静默永不 settle 时兜底解套。 */
export const DISPATCH_PERSIST_TIMEOUT_MS = 6_000;
/** OCV5-1157: awaiting_admission 客户端 ACK 看门狗首轮等待时长；超时先发短 ping 探活，
 *  死链立刻关断重连，活链则幂等重发并触发快照对账，防止弱网半开或丢帧导致永久停在「正在发送…」。 */
export const DISPATCH_ADMISSION_ACK_TIMEOUT_MS = 10_000;
/** OCV5-1157: admission ACK 超时后发起短 ping 探活的等待上限。 */
export const DISPATCH_ADMISSION_PROBE_TIMEOUT_MS = 2_000;
/** OCV5-1157: 活链幂等重发 + 快照对账后若仍无 ACK，二轮等待上限后强制断连换桥自愈。 */
export const DISPATCH_ADMISSION_SECOND_WAIT_MS = 15_000;
/** reconnect 后延迟启动 drain，让 hello/resume isFinal 先到（websocket.js:2104）。*/
/** drain 单条 isFinal 安全网（不再当失败判定，只提示，websocket.js:1411）。*/
export const DRAIN_ISFINAL_SAFETY_MS = 120_000;

/** offlineQueue 软上限（state.js:145）。*/
export const MAX_OFFLINE_QUEUE = 200;

/** cost_charged 晚到归因 TTL（websocket.js:3700）。*/
export const COST_CHARGED_LAST_FINAL_TTL_MS = 60_000;

// stale 状态机阈值（typing-indicator 升级文案用）。
export const STALE_GENERATING_MS = 12_000;
export const STALE_WARN_MS = 30_000;
export const STALE_DANGER_MS = 90_000;
/** 首字未出但帧仍在跳(keepalive)时,按已耗时升级「深度思考中」预期管理文案的阈值。 */
export const LONG_THINKING_HINT_SECS = 20;
/** outbound.turn_status `working` detail = 模型正在思考(gateway sessionManager
 *  `MODEL_THINKING_WORKING_DETAIL` 镜像)。思考内容为空(Box Opus 最高档)时也会发,
 *  并按 10s keepalive 续命,所以静默升级文案只在流真的断了时才出现。 */
export const MODEL_THINKING_WORKING_DETAIL = "thinking";

// ═══════════════ partialJson offset 累加器（websocket.js:654-666）═══════════════

export type PartialJsonDeltaResult =
  | { action: "set"; value: string }
  | { action: "drop" }
  | { action: "keep" };

/**
 * append-only delta 协议（frames.ts:166-229，v1.0.167+）：校验
 * `offset === 当前累加器长度`。命中→append；不命中（dup/乱序/ring replay 重叠/
 * late-join）→ drop 整个 buffer，让渲染回退 inputPreview，等 final inputJson 重绘
 * 真相（无数据丢失）。recovery 无状态：drop 后一个 offset===0 帧会重新 seed。
 */
export function applyPartialJsonDelta(
  current: string | null | undefined,
  block: { partialJsonDelta?: unknown; partialJsonOffset?: unknown },
): PartialJsonDeltaResult {
  if (
    typeof block.partialJsonDelta !== "string" ||
    typeof block.partialJsonOffset !== "number"
  ) {
    return { action: "keep" };
  }
  const cur = current || "";
  if (block.partialJsonOffset === cur.length) {
    return { action: "set", value: cur + block.partialJsonDelta };
  }
  return { action: "drop" };
}

// ═══════════════ 容错 partial JSON 解析（partialJson.js）═══════════════

const WS_RE = /\s/;

type ScanString = { value: string; end: number; partial: boolean } | null;

function scanString(s: string, i: number): ScanString {
  if (s[i] !== '"') return null;
  let j = i + 1;
  let out = "";
  while (j < s.length) {
    const c = s[j];
    if (c === '"') return { value: out, end: j + 1, partial: false };
    if (c === "\\") {
      if (j + 1 >= s.length) return { value: out, end: s.length, partial: true };
      const esc = s[j + 1];
      if (esc === '"') { out += '"'; j += 2; }
      else if (esc === "\\") { out += "\\"; j += 2; }
      else if (esc === "/") { out += "/"; j += 2; }
      else if (esc === "b") { out += "\b"; j += 2; }
      else if (esc === "f") { out += "\f"; j += 2; }
      else if (esc === "n") { out += "\n"; j += 2; }
      else if (esc === "r") { out += "\r"; j += 2; }
      else if (esc === "t") { out += "\t"; j += 2; }
      else if (esc === "u") {
        if (j + 6 > s.length) return { value: out, end: s.length, partial: true };
        const hex = s.slice(j + 2, j + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { value: out, end: s.length, partial: true };
        out += String.fromCharCode(parseInt(hex, 16));
        j += 6;
      } else {
        out += c + esc;
        j += 2;
      }
    } else {
      out += c;
      j++;
    }
  }
  return { value: out, end: s.length, partial: true };
}

function scanBalanced(s: string, i: number): number {
  const open = s[i];
  const close = open === "{" ? "}" : open === "[" ? "]" : null;
  if (!close) return -1;
  let depth = 0;
  let j = i;
  while (j < s.length) {
    const c = s[j];
    if (c === '"') {
      const sr = scanString(s, j);
      if (!sr) return -1;
      if (sr.partial) return -1;
      j = sr.end;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return -1;
}

/**
 * 容错解析半截 tool_use input JSON（Edit/Write 逐字流式驱动）。顶层非 object→{}；
 * 只提取已完整字段 + 当前正在打的字符串尾；**永不抛**（partialJson.js）。
 */
export function parsePartialJson(s: unknown): Record<string, unknown> {
  if (typeof s !== "string" || s.length === 0) return {};
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return {};
  } catch {
    /* fall through */
  }
  let i = 0;
  while (i < s.length && WS_RE.test(s[i])) i++;
  if (s[i] !== "{") return {};
  i++;
  const out: Record<string, unknown> = {};
  while (i < s.length) {
    while (i < s.length && (WS_RE.test(s[i]) || s[i] === ",")) i++;
    if (i >= s.length) break;
    if (s[i] === "}") break;
    if (s[i] !== '"') break;
    const keyResult = scanString(s, i);
    if (!keyResult || keyResult.partial) break;
    const key = keyResult.value;
    i = keyResult.end;
    while (i < s.length && WS_RE.test(s[i])) i++;
    if (s[i] !== ":") break;
    i++;
    while (i < s.length && WS_RE.test(s[i])) i++;
    if (i >= s.length) break;
    const ch = s[i];
    if (ch === '"') {
      const v = scanString(s, i);
      if (!v) break;
      out[key] = v.value;
      i = v.end;
      if (v.partial) break;
    } else if (ch === "{" || ch === "[") {
      const end = scanBalanced(s, i);
      if (end === -1) break;
      try {
        out[key] = JSON.parse(s.slice(i, end));
      } catch {
        /* skip field */
      }
      i = end;
    } else {
      const start = i;
      while (i < s.length && s[i] !== "," && s[i] !== "}" && !WS_RE.test(s[i])) i++;
      if (i >= s.length) break;
      const token = s.slice(start, i);
      if (token === "true") out[key] = true;
      else if (token === "false") out[key] = false;
      else if (token === "null") out[key] = null;
      else if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) {
        const n = Number(token);
        if (Number.isFinite(n)) out[key] = n;
      }
    }
  }
  return out;
}

// ═══════════════ frameSeq 去重（per-sessionKey 游标，websocket.js:2510-2557）═══════════════

/** 帧的 frameSeq 游标 key：优先 sessionKey，否则回退 `peer:<sessId>`。*/
export function frameSeqKey(frame: { sessionKey?: string }, sessId: string | undefined): string {
  return typeof frame?.sessionKey === "string" && frame.sessionKey
    ? frame.sessionKey
    : `peer:${sessId || ""}`;
}

/** agent-scoped sessionKey 构造（hello peer + 去重一致）。*/
export function safeSessionKeyForAgent(sessId: string | undefined, agentId: string): string {
  const safeId = String(sessId || "").replace(/[^a-zA-Z0-9_-]/g, "_");
  return `agent:${agentId}:webchat:dm:${safeId}`;
}

/**
 * 读游标：byKey 命中即用；未命中时**只有 `peer:` 前缀才回退 legacy 单游标**，
 * agent-scoped key 一律从 0 起（严禁全局单游标污染多容器并行流，websocket.js:2522）。
 */
export function getFrameSeqCursor(
  byKey: Record<string, number> | undefined,
  legacyLast: number | undefined,
  key: string,
): number {
  if (byKey && typeof byKey === "object" && Number.isFinite(byKey[key])) return byKey[key];
  return key && key.startsWith("peer:") ? legacyLast || 0 : 0;
}

// ═══════════════ 空轮分类（emptyTurn.js）═══════════════

export const EMPTY_TURN_ANSWER_ROLES = new Set([
  "assistant", "tool", "agent-group", "delegate-progress", "plan", "goal", "permission",
]);

/** isFinal 前的快速 lookahead 白名单：thinking 不算 answer（GLM “想了没说” bug）。*/
export const ANSWER_BLOCK_KINDS = new Set(["text", "tool_use", "plan", "goal"]);

export function countAnswerBlocks(blocks: unknown): number {
  if (!Array.isArray(blocks)) return 0;
  let n = 0;
  for (const b of blocks) if (b && ANSWER_BLOCK_KINDS.has((b as { kind?: string }).kind ?? "")) n++;
  return n;
}

export function emptyTurnNoticeText(
  stopReason: string | undefined | null,
  priorTurnHadContent: boolean,
): string {
  switch (stopReason) {
    case "end_turn":
      return "模型本轮主动结束(通常表示它判断不需要再回复或上下文已表达完整)。可继续追问。";
    case "pause_turn":
      return "模型暂停了本轮(通常因长任务超时),可在当前会话继续。";
    case "max_tokens":
      return '本轮输出达到 token 上限,内容可能不完整。可让它"继续"。';
    case "refusal":
      return "模型拒绝回复本轮内容。";
    case "tool_use":
      return "工具调用流意外中断,请重试。";
    case "stop_sequence":
      return "模型命中停止序列结束本轮。";
    default:
      if (stopReason) return `模型本轮无内容输出 (stop_reason=${stopReason})。可重试或继续追问。`;
      if (priorTurnHadContent) return "模型本轮未输出新内容,可继续追问或重新提问。";
      return "未收到回复 — 服务端标记已完成,但没有生成任何内容。请重试。";
  }
}

export type EmptyTurnMsg = { id?: string; role?: string };

export type EmptyTurnDecision =
  | { insert: false }
  | { insert: true; text: string; soft: boolean; stopReason: string | null };

/**
 * isFinal 且无 answer-bearing 消息（thinking 不算）→ 插一条非告警 notice。
 * **必须在 block 渲染后才分类**（消费侧 deferred 到 isFinal block 之后）。
 */
export function classifyEmptyTurn(p: {
  messages: EmptyTurnMsg[];
  targetMsgId: string;
  hasAnswerOutput: boolean;
  stopReason?: string | null;
}): EmptyTurnDecision {
  const { messages, targetMsgId, hasAnswerOutput, stopReason } = p;
  if (hasAnswerOutput) return { insert: false };
  if (!Array.isArray(messages)) return { insert: false };
  const targetIdx = messages.findIndex((m) => m && m.id === targetMsgId);
  if (targetIdx < 0) return { insert: false };
  for (let i = targetIdx + 1; i < messages.length; i++) {
    if (EMPTY_TURN_ANSWER_ROLES.has(messages[i]?.role ?? "")) return { insert: false };
  }
  let priorTurnHadContent = false;
  for (let i = targetIdx - 1; i >= 0; i--) {
    const r = messages[i]?.role;
    if (r === "user") break;
    if (r === "thinking" || EMPTY_TURN_ANSWER_ROLES.has(r ?? "")) {
      priorTurnHadContent = true;
      break;
    }
  }
  return {
    insert: true,
    text: emptyTurnNoticeText(stopReason, priorTurnHadContent),
    soft: priorTurnHadContent || !!stopReason,
    stopReason: stopReason ?? null,
  };
}

export const AUTO_CONTINUE_PROMPT = "请基于刚才的思考,继续输出完整的正文回答。";
export const AUTO_CONTINUE_DISPLAY = "↻ 自动续写";
export const INTERRUPTED_CONTINUE_PROMPT =
  "继续完成刚才因临时异常中断的任务。以本会话中已经生成并持久化的思考、工具结果和部分回答为依据，从断点继续。这是一条断点续接指令，不是重放原始请求：不要重新执行已经完成的步骤，不要重复已经输出的内容。若中断前有外部写操作或部署操作，先查询其当前可观察状态（如 release 指针、进程、日志、健康检查或目标资源）并据此继续。只有在无法通过查询区分成功或失败、且重复执行可能造成不可逆后果时，才明确说明具体无法确认的操作和风险，并仅询问完成任务所必需的决定；不要泛泛要求用户再说“继续”。";
export const INTERRUPTED_CONTINUE_DISPLAY = "↻ 从断点继续";
export const AUTOMATIC_RECOVERY_CHECKPOINT_DISPLAY = "↻ 自动从断点继续";
export const AUTOMATIC_RECOVERY_REPLAY_DISPLAY = "↻ 自动重试";

export function isAutoContinueMsg(m: {
  _isAutoRetry?: boolean;
  _modelText?: string;
  text?: string;
} | null | undefined): boolean {
  return !!(
    m &&
    (m._isAutoRetry === true ||
      m._modelText === AUTO_CONTINUE_PROMPT ||
      m.text === AUTO_CONTINUE_DISPLAY)
  );
}

/** Fields that identify a recovery/auto-retry child user turn. Distinct from
 * `isAutoContinueMsg`, which also matches empty-turn continuations by prompt
 * text for the empty-turn cap. */
export type RecoveryControlUserTurn = {
  id?: string;
  role?: string;
  text?: string;
  _isAutoRetry?: boolean;
  _automaticRecovery?: boolean;
  _recoveryOfClientMessageId?: string;
  _recoveryMode?: string;
};

function isNonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Recovery child user turns are transport controls, not utterances.
 * Prefer persisted lineage (`_recoveryOfClientMessageId` / `_recoveryMode`);
 * `_isAutoRetry` remains a sufficient in-memory signal, including the older
 * `_isAutoRetry && _automaticRecovery` pair, but is not required. */
export function isRecoveryControlUserTurn(
  message: RecoveryControlUserTurn | null | undefined,
): boolean {
  if (!message || message.role !== "user") return false;
  if (isNonEmptyId(message._recoveryOfClientMessageId)) return true;
  if (message._recoveryMode === "checkpoint" || message._recoveryMode === "replay") return true;
  return message._isAutoRetry === true;
}

/** Master-authored recovery turns carry the deterministic `m-recover-<hash>`
 * client message id minted by `turnRecoveryAttemptIdentity` (protocol
 * turnErrorTaxonomy). The browser never authors these ids, so a row owned by
 * one belongs to a turn this tab may not have adopted as `_sendingInFlight`. */
export function isRecoveryTurnClientMessageId(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("m-recover-");
}

/** Server-authored callback turns (`lsc-*` lease callbacks, `dlgcb-*` async
 * delegate callbacks, `cron-origin-*` origin-session cron injections). */
export { isSystemCallbackClientMessageId, isUnstartedSystemCallback } from "@openclaude/protocol/idleRecoveryError";

export type SystemCallbackUserTurnLike = {
  id?: string;
  role?: string;
  text?: string;
  _systemCallback?: boolean;
};

/** Identify server-injected callback user turns (both live `_systemCallback`
 * rows and historical persisted rows with deterministic callback IDs or
 * `[系统通知 ·` headers). */
export function isSystemCallbackUserTurn(
  message: SystemCallbackUserTurnLike | null | undefined,
): boolean {
  if (!message || message.role !== "user") return false;
  if (message._systemCallback === true) return true;
  if (isSystemCallbackClientMessageId(message.id)) return true;
  if (typeof message.text === "string" && /^\[系统通知\s*·/.test(message.text.trim())) {
    return true;
  }
  return false;
}

/** Concise single-line explanation for a server-injected callback turn. */
export function summarizeSystemCallbackUserTurn(
  message: SystemCallbackUserTurnLike | null | undefined,
): string {
  const id = typeof message?.id === "string" ? message.id : "";
  const text = typeof message?.text === "string" ? message.text.trim() : "";
  if (id.startsWith("rt-exec-")) return "圆桌决议已交给主模型执行";
  if (id.startsWith("rt-review-")) return "主模型发现关键分歧，提请圆桌复议";
  if (id.startsWith("lsc-") || text.includes("自进化租约列车结果")) {
    // Only read the worker's fixed header, never a quoted log or a PR URL.
    const failedCheck = /^(?:❌\s*)?\[PR CI 终态失败\] 预登记 PR #([1-9]\d{0,9})（锁定 SHA /.exec(text);
    if (failedCheck) return `PR #${failedCheck[1]} 代码检查未通过`;
    if (
      /终态:\s*committed\b/.test(text) ||
      text.includes("已上线") ||
      /\bsurvivor committed\b/.test(text) ||
      (text.includes("已满足") && text.includes("已在线"))
    ) {
      return "发布已上线";
    }
    if (/终态:\s*failed\b/.test(text) || text.includes("未通过") || text.includes("失败")) {
      return "发布未通过";
    }
    return "发布状态已更新";
  }
  if (id.startsWith("dlgcb-") || text.includes("子任务已完成") || text.includes("后台子任务")) {
    return "后台任务已完成";
  }
  if (id.startsWith("cron-origin-") || text.startsWith("⏰")) {
    return "定时任务已触发";
  }
  return "系统通知已送达";
}

/** Walk newest-first to the last user utterance that is not a recovery control row. */
export function lastRealUserTurn<T extends RecoveryControlUserTurn>(
  messages: readonly T[],
): T | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" && !isRecoveryControlUserTurn(message)) return message;
  }
  return undefined;
}

/**
 * 是否对空轮自动续写（vs 仅提示）。仅 `end_turn`；每原始 turn 至多一次
 * （target 本身是 auto-continue / 已跟随一条 auto-continue user 都拒）。
 */
export function shouldAutoContinueEmptyTurn(p: {
  messages: Array<{ id?: string; role?: string; _isAutoRetry?: boolean; _modelText?: string; text?: string }>;
  targetMsgId: string;
  stopReason?: string | null;
}): boolean {
  const { messages, targetMsgId, stopReason } = p;
  if (stopReason !== "end_turn") return false;
  if (!Array.isArray(messages)) return false;
  const idx = messages.findIndex((m) => m && m.id === targetMsgId);
  if (idx < 0) return false;
  if (isAutoContinueMsg(messages[idx])) return false;
  for (let i = idx + 1; i < messages.length; i++) {
    if (messages[i]?.role === "user" && isAutoContinueMsg(messages[i])) return false;
  }
  return true;
}

// ═══════════════ 归档 / 上下文重建文案（SESSION_ARCHIVE_DESIGN §5,统一权威）═══════════════

/**
 * 上下文重建 system 提示行文案(引擎无法原生续接、走兜底注入历史时)。`n` = 注入的对话条数。
 * 文案严格取自设计合同 §5,四个 agent 共用同一源,勿各写各的。
 */
export function contextRebuiltNotice(n: number, reason?: "engine-switch" | "native-resume-loss"): string {
  // W3:新服务说明原因(换了引擎 / 原会话没能续上);旧服务不带 reason,沿用原文案。
  if (reason === "engine-switch") {
    return `换了模型引擎，已用最近 ${n} 条对话重建上下文。更早的细节助手可能记不全，如需引用旧内容可直接粘贴。`;
  }
  if (reason === "native-resume-loss") {
    return `原会话没能直接续上，已用最近 ${n} 条对话重建上下文。更早的细节助手可能记不全，如需引用旧内容可直接粘贴。`;
  }
  return `已重新加载会话上下文(最近 ${n} 条对话摘要)。更早的细节助手可能记不全,如需引用旧内容可直接粘贴。`;
}

/** "从云端加载更早的历史"按钮文案。`remaining` = 归档中尚未拉取的条数。设计合同 §5。 */
export function loadOlderHistoryLabel(remaining: number): string {
  return `从云端加载更早的历史(还有 ${remaining} 条)`;
}

// ═══════════════ 状态文案（onopen / typing）═══════════════

/** onopen 初始 status pill：队列非空显 “补发离线消息…(N)”，不能直接显 “已连接”。*/
export function onopenSetInitialStatus(offlineQueueLen: number): [string, ChatStatusClass] {
  if (offlineQueueLen > 0) return [`补发离线消息… (${offlineQueueLen})`, "connecting"];
  return ["已连接", "connected"];
}

export type ChatStatusClass = "connected" | "connecting" | "disconnected";

/** Kitchen (thinking/tool) can be on screen without being the user-facing reply. */
export function messageHasDisplayBody(message: {
  text?: string;
  blocks?: unknown[];
}): boolean {
  if (typeof message.text === "string" && message.text.trim().length > 0) return true;
  return Array.isArray(message.blocks) && message.blocks.length > 0;
}

/** Plated reply: assistant text/blocks only. thinking/tool are kitchen. */
export function isPlatedAssistantMessage(message: {
  role?: string;
  text?: string;
  blocks?: unknown[];
}): boolean {
  return message.role === "assistant" && messageHasDisplayBody(message);
}

/** 「已发送 N」计时:一分钟内按秒,之后按分钟。 */
function formatSentElapsed(secs: number): string {
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)} 分钟`;
}

export function computeTypingLabel(p: {
  name: string;
  secs: number;
  silenceMs: number;
  turnStatus?: string | null;
  hint?: string;
  progressHint?: string;
  /** Last kitchen action this turn; used when the live hint dropped between tools. */
  kitchenStickyHint?: string;
  /** True once this turn has plated assistant text. Never fall back to 「思考中」. */
  hasPlated?: boolean;
  /** Chat transport state; anything but "connected" means no frame can arrive. */
  transport?: ChatStatusClass;
  /** Hello snapshot: frames may have been missed while no browser was attached. */
  detached?: boolean;
}): { text: string; cls: string } {
  const {
    name,
    secs,
    silenceMs,
    turnStatus,
    hint = "",
    progressHint = "",
    kitchenStickyHint = "",
    hasPlated = false,
    transport = "connected",
    detached = false,
  } = p;
  if (turnStatus === "compacting") {
    return { text: `${name} 正在整理对话 (${secs}s)`, cls: "compacting" };
  }
  // 引擎冷启动阶段(gateway 权威发射):模型尚未开始推理,如实告知在启动/恢复,
  // 避免 20-40s 冷启动被误标成「思考中/深度思考中」。
  // 启动态只在帧仍在流动时可信:断线/切后台期间收不到 gateway 的清态帧,超过 STALE_WARN_MS
  // 无新数据就落到下方诚实文案,不再宣称「正在启动引擎 (1184s)」(INC-20261028-STALE-ENGINE-STARTING)。
  const startupFresh = silenceMs < STALE_WARN_MS && !detached;
  if ((turnStatus === "engine_starting" || turnStatus === "engine_resuming") && startupFresh) {
    return { text: `${name} 正在准备中${secs >= 3 ? ` (${secs}s)` : ""}…`, cls: "engine-starting" };
  }
  if (transport !== "connected" && silenceMs >= STALE_WARN_MS) {
    return {
      text: `${name} 正在后台处理中 (已发送 ${formatSentElapsed(secs)})`,
      cls: "stale-danger",
    };
  }
  if (detached) {
    return {
      text: `${name} 正在后台处理中 (已发送 ${formatSentElapsed(secs)})`,
      cls: "stale-warn",
    };
  }
  if (silenceMs >= STALE_DANGER_MS) {
    return { text: `${name} 处理时间较长，仍在思考中 (${secs}s)`, cls: "stale-danger" };
  }
  if (silenceMs >= STALE_WARN_MS) {
    return { text: `${name} 深度思考中 (${secs}s)`, cls: "stale-warn" };
  }
  // 模型已开始应答、思考块进行中(gateway 权威):明确告诉用户在深度思考,不是在启动。
  if (progressHint === MODEL_THINKING_WORKING_DETAIL) {
    if (secs >= LONG_THINKING_HINT_SECS) {
      return {
        text: `${name} 深度思考中 (${secs}s) · 复杂问题可能需要一两分钟,可随时停止${hint}`,
        cls: "long-thinking",
      };
    }
    return { text: `${name} 深度思考中${secs >= 3 ? ` (${secs}s)` : ""}${hint}`, cls: "" };
  }
  const progress =
    formatLiveActivityAction(progressHint) || formatLiveActivityAction(kitchenStickyHint);
  if (progress) {
    const cls = silenceMs >= STALE_GENERATING_MS ? "generating" : "";
    if (secs >= 5) return { text: `${name} ${progress} (${secs}s)${hint}`, cls };
    return { text: `${name} ${progress}${hint}`, cls };
  }
  if (hasPlated || silenceMs >= STALE_GENERATING_MS) {
    return { text: `${name} 正在生成内容,请稍候 (${secs}s)`, cls: "generating" };
  }
  // 按「已耗时」升级(与静默升级正交):思考型模型的推理期常有 keepalive 帧不断刷新
  // lastFrameAt,silence 永远到不了 warn 阈值,标签会无限停在「思考中 (Xs)」——用户
  // 无从判断是卡死还是正常深思。首字未出且已耗时较长时,给出诚实的预期管理文案。
  if (secs >= LONG_THINKING_HINT_SECS) {
    return {
      text: `${name} 深度思考中 (${secs}s) · 复杂问题可能需要一两分钟,可随时停止${hint}`,
      cls: "long-thinking",
    };
  }
  if (secs >= 5) return { text: `${name} 思考中 (${secs}s)${hint}`, cls: "" };
  return { text: `${name} 思考中${hint}`, cls: "" };
}

// ═══════════════ close code 语义（websocket.js:190-217, 2253-2316）═══════════════

export type ParsedCloseReason = { raw: string; reason?: string; retryAfterSec?: number };

export function parseWsCloseReason(reason: unknown): ParsedCloseReason {
  if (typeof reason !== "string" || !reason) return { raw: "" };
  try {
    const parsed = JSON.parse(reason);
    if (parsed && typeof parsed === "object") {
      return {
        raw: reason,
        reason: String(parsed.reason || ""),
        retryAfterSec: Number(parsed.retryAfterSec) || 0,
      };
    }
  } catch {
    /* not JSON */
  }
  return { raw: reason, reason };
}

export type SubscribeIntent = "lite" | "pack";

export type InsufficientCreditsCopy = {
  title: string;
  message: string;
  cta: string;
  intent: SubscribeIntent;
};

/**
 * 耗尽文案分层：免费用户引导开通订阅（任意一档都够，CTA 落在最低档 Lite），付费用户引导加量包。
 * 价格 / 积分数**不写进文案**：套餐真值在后端（listSubscriptionPlans），这里是模块级常量、拿不到
 * 真值，手抄「¥38/月、4000 积分」改价即漂移（settings 审计 SET-15）；口径与
 * lib/cursorModelPicker 的 lockedModelUnlockNotice「开通任意订阅套餐即可解锁」一致。标点全角。
 */
export function insufficientCreditsCopy(paid: boolean): InsufficientCreditsCopy {
  if (paid) {
    return {
      title: "本期积分已用完",
      message: "本期积分已用完，可购买加量包或升级套餐",
      cta: "购买加量包",
      intent: "pack",
    };
  }
  return {
    title: "免费额度已用完",
    message: "免费额度已用完，开通任意订阅套餐（Lite 及以上任一档）即可继续",
    cta: "开通 Lite",
    intent: "lite",
  };
}

export type NonAuthPolicyInfo = {
  status: string;
  toast: string;
  /** 余额不足：toast 用 warning + 触发 refreshBalance。*/
  billing?: boolean;
};

/** 非鉴权策略类 close（4505/4506/4507/4508）→ 文案 + 排程重连（websocket.js:201）。*/
export function nonAuthPolicyCloseInfo(code: number, reason: unknown): NonAuthPolicyInfo | null {
  const parsed = parseWsCloseReason(reason);
  const r = parsed.reason || parsed.raw || "";
  if (code === 4505 || r === "kicked" || r === "too_many_connections") {
    return { status: "连接数超限", toast: "连接数已达上限，请关闭其他标签页或设备后再试。" };
  }
  if (code === 4506 || r === "insufficient_credits") {
    const copy = insufficientCreditsCopy(false);
    return { status: copy.title, toast: copy.message, billing: true };
  }
  if (code === 4507 || r === "unauthorized_model") {
    return { status: "模型未开通", toast: "当前账号尚未开通该模型，请切换模型或联系管理员。" };
  }
  // 4508 codex_container_recycled v5 已删 codex；保留兜底不会出错。
  if (code === 4508 || r === "codex_container_recycled") {
    return { status: "环境已重建", toast: "环境已重建，请刷新页面后重发。" };
  }
  return null;
}

const PROVISIONING_REASONS = new Set(["provisioning", "starting"]);
const CLOSE_REASON_LABELS: Record<string, string> = {
  // provisioning/starting 也进表:4503 时 `provisioning` 布尔已置(App 三态优先命中「环境启动中」),
  // 但 4504 携同 reason 不置 provisioning 布尔(见下方 code===4503 门控),补此二项保证 4504
  // 供给类 close 的 status.label 也有可读文案,不落裸倒计时。
  provisioning: "环境启动中，正在为你准备工作区",
  starting: "环境启动中，正在为你准备工作区",
  // 4509 服务重启/发版(CLOSE_BRIDGE.SERVER_RESTART):瞬态,自动重连+resume 续传,
  // 只在连接横幅露出,不进会话正文。
  server_restart: "服务更新中，正在自动重连…",
  host_full: "资源繁忙，正在排队重试",
  migration_in_progress: "环境迁移中，稍后自动重试",
  image_missing: "运行环境维护中，请稍候",
  image_outdated: "运行环境更新中，稍后自动重试",
  baseline_missing: "基础环境准备中，请稍候",
  data_host_unavailable: "存储服务暂不可用，正在保护你的工作区",
  supervisor_error: "环境启动异常，稍后自动重试",
  desktop_offline: "桌面端未在线",
  desktop_owned_elsewhere: "会话已在其他设备打开，请重连",
};

export type CloseDecision = {
  /** 'auth_1008' | 'policy' | 'offline_wait' | 'reconnect'。*/
  action: "auth_1008" | "policy" | "reconnect";
  policy?: NonAuthPolicyInfo;
  /** reconnect 专用：server hint 延迟（>0 时不增 attempts）。*/
  serverHintedDelay: number;
  /** 4503 provisioning → 显 banner。*/
  provisioning: boolean;
  /** CLOSE_REASON_LABELS 命中文案（4503/4504 错误类 reason）。*/
  closeReasonLabel: string;
  /** 4509 服务重启首次重连允许走短抖动 [250, 600)ms（双槽秒级切流零闪烁）。*/
  fastFirstReconnect?: boolean;
};

/**
 * onclose 分类（**12 分钟死循环 bug 根治**：4503/4504 必须读 retryAfterSec 并
 * clamp [1s,60s]，不能走纯指数退避，websocket.js:2253）。1008 走续期；4505-4508
 * 走 policy；其余走标准退避。这里只做**决策**，不碰 ws / timer（service 据此驱动）。
 */
export function classifyClose(code: number, reason: unknown): CloseDecision {
  const policy = nonAuthPolicyCloseInfo(code, reason);
  if (policy) return { action: "policy", policy, serverHintedDelay: 0, provisioning: false, closeReasonLabel: "" };
  if (code === 1008) return { action: "auth_1008", serverHintedDelay: 0, provisioning: false, closeReasonLabel: "" };
  // 4509 服务重启/发版(服务端 CLOSE_BRIDGE.SERVER_RESTART,两端语义务必同改):瞬态,
  // 首次走短抖动自动重连(蓝绿切流 <2s 零闪烁),后续失败回落标准退避;绝不弹错/不进正文。
  if (code === 4509) {
    return {
      action: "reconnect",
      serverHintedDelay: 0,
      provisioning: false,
      closeReasonLabel: CLOSE_REASON_LABELS.server_restart,
      fastFirstReconnect: true,
    };
  }
  // 4000 visibility ping timeout(移动端后台挂起后切回前台探活发现旧 TCP 已假死):
  // 属于客户端切回恢复而非服务端过载,首次走短抖动快恢复,后续失败回落标准指数退避防风暴。
  if (code === WS_CLOSE_CODE_STALLED && reason === "visibility ping timeout") {
    return {
      action: "reconnect",
      serverHintedDelay: 0,
      provisioning: false,
      closeReasonLabel: "",
      fastFirstReconnect: true,
    };
  }

  let serverHintedDelay = 0;
  let provisioning = false;
  let closeReasonLabel = "";
  if ((code === 4503 || code === 4504) && typeof reason === "string" && reason.length > 0) {
    try {
      const parsed = JSON.parse(reason);
      const sec = parsed?.retryAfterSec;
      if (Number.isFinite(sec) && sec > 0) {
        const clamped = Math.min(Math.max(sec * 1000, 1000), 60_000);
        serverHintedDelay = clamped + Math.random() * 500;
      }
      if (code === 4503 && PROVISIONING_REASONS.has(parsed?.reason)) provisioning = true;
      if (typeof parsed?.reason === "string" && CLOSE_REASON_LABELS[parsed.reason]) {
        closeReasonLabel = CLOSE_REASON_LABELS[parsed.reason];
      }
    } catch {
      /* fallback backoff */
    }
  }
  return { action: "reconnect", serverHintedDelay, provisioning, closeReasonLabel };
}

/** 弱网/重连状态条的三态文案（单一权威，抽纯函数便于单测锁定）。优先级：
 *   1. `!browserOnline` → 「网络已断开」：明确归因用户侧断网（非服务端故障），不显倒计时（联网即自动重连）；
 *   2. `provisioning`（4503 provisioning/starting）→ 「环境启动中」：首次开机 / 唤醒等待，非故障；
 *   3. 其余未连接 → 直接呈现 `label`（socket 已把 closeReasonLabel + 倒计时组装进 status.label）。
 *  `cls === "connected"` 返回 null（不显条）。tone 贴 Alert：disconnected=warning，connecting=info。*/
export type ConnBanner = { tone: "info" | "warning"; text: string } | null;
const FRIENDLY_CONN_BANNER_LABELS: Record<string, string> = {
  "会话续期中…": "正在重新连接…",
  "正在恢复上一轮…": "正在同步最新进展…",
};
const OFFLINE_REPLAY_BANNER_PREFIX = "补发离线消息…";

export function deriveConnBanner(input: {
  cls: ChatStatusClass;
  label: string;
  browserOnline: boolean;
  provisioning: boolean;
  activeSessionId?: string | null;
  restoreBannerSessionIds?: ReadonlySet<string> | null;
  transportPendingSessionIds?: ReadonlySet<string> | null;
}): ConnBanner {
  if (input.cls === "connected") return null;
  if (!input.browserOnline) return { tone: "warning", text: "网络已断开，恢复后自动重连" };
  if (input.provisioning) return { tone: "info", text: "环境启动中，正在为你准备工作区…" };
  if (input.label === "正在恢复上一轮…" && input.restoreBannerSessionIds !== undefined) {
    if (
      !input.activeSessionId ||
      !input.restoreBannerSessionIds ||
      !input.restoreBannerSessionIds.has(input.activeSessionId)
    ) {
      return null;
    }
  }
  if (
    input.label.startsWith(OFFLINE_REPLAY_BANNER_PREFIX) &&
    input.transportPendingSessionIds !== undefined
  ) {
    if (
      !input.activeSessionId ||
      !input.transportPendingSessionIds ||
      !input.transportPendingSessionIds.has(input.activeSessionId)
    ) {
      return null;
    }
  }
  const text = FRIENDLY_CONN_BANNER_LABELS[input.label] ?? input.label;
  return { tone: input.cls === "disconnected" ? "warning" : "info", text };
}

/** 降级 live-journal 后台静默补拉退避阶梯（有限次，不在 onopen 重置）。 */
export const DEGRADED_JOURNAL_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000];

/** 400/401/403/404/410 视为永久错误，后台静默补拉不再重试，避免断连风暴。 */
export function isPermanentJournalError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 410;
}

/** 标准指数退避 + jitter（websocket.js:2313）：2/4/8/16/30s 上限 + 0–1000ms。*/
export function backoffDelay(attempts: number): number {
  return Math.min(2000 * 2 ** attempts, 30000) + Math.random() * 1000;
}

/** 连接收到 sys.relay_ready 并持续存活达到本阈值后，才重置重连退避计数（防 accept-then-close 风暴）。*/
export const RECONNECT_BACKOFF_RESET_MS = 10_000;

/** 4509 服务重启首次重连短抖动：[250, 600) ms，远低于 2s 横幅显示延迟。*/
export function serverRestartFirstDelay(rand: () => number = Math.random): number {
  return 250 + rand() * 350;
}

/** 计算 onclose 的重连延迟与下一轮 attempts（serverHintedDelay 不递增；4509 仅首连短抖动）。*/
export function nextReconnectDelay(
  decision: Pick<CloseDecision, "serverHintedDelay" | "fastFirstReconnect">,
  attempts: number,
  rand: () => number = Math.random,
): { delay: number; nextAttempts: number } {
  if (decision.serverHintedDelay > 0) {
    return { delay: decision.serverHintedDelay, nextAttempts: attempts };
  }
  const delay =
    decision.fastFirstReconnect && attempts === 0
      ? serverRestartFirstDelay(rand)
      : backoffDelay(attempts);
  return { delay, nextAttempts: attempts + 1 };
}

// ═══════════════ bridge error 归一化（websocket.js:3906-3935）═══════════════

/**
 * 归一化任意来源错误码 → 语义码。**薄包装 protocol normalizeTurnErrorCode**(单一权威:
 * 大写 legacy 控制码走 LEGACY_CODE_ALIASES、其余转小写)。只保留一条前端 only 特判:裸
 * `BACKPRESSURE`(无 ERR_ 前缀)——protocol 只认 `ERR_BACKPRESSURE`,而现网旧 master 曾裸发
 * 该码,归连接态兜旧回滚窗残帧。空值 → 'unknown'(与 protocol 一致)。
 */
export function normalizeBridgeErrorCode(code: unknown): string {
  if (String(code ?? "").trim().toUpperCase() === "BACKPRESSURE") return "conn_kicked";
  return normalizeTurnErrorCode(code);
}

export function isBridgeAuthControlError(code: unknown): boolean {
  return normalizeBridgeErrorCode(code) === "unauthorized";
}

import { isRemoteCapacityExhaustedCode, REMOTE_CAPACITY_EXHAUSTED_MESSAGE } from "./remoteCapacityErrors";
const CUTOVER_FENCING_BRIDGE_ERROR_CODES: ReadonlySet<string> = new Set([
  "cutover_fencing_retry_later",
  "cutover_fencing",
  "server_restart",
]);

/**
 * 切流围栏（cutover-fence）瞬态拒帧判定：旧槽进入 cutover-fence 后拒绝新回合并紧随
 * close(4509, "server_restart") 引导客户端静默重连到新槽幂等重发。
 * - 新线缆契约码：`CUTOVER_FENCING_RETRY_LATER`（及同语义 `cutover_fencing` / `server_restart`）；
 * - 滚动升级兼容：旧槽曾用 `SESSION_PERSIST_UNAVAILABLE` + 含 `"cutover fencing"` 的 message；
 * - 严格不误杀真实存储故障：普通 `SESSION_PERSIST_UNAVAILABLE` 必须返回 false。
 */
export function isCutoverFencingBridgeError(code?: string, message?: string): boolean {
  const normalized = normalizeBridgeErrorCode(code);
  if (CUTOVER_FENCING_BRIDGE_ERROR_CODES.has(normalized)) return true;
  return (
    normalized === "session_persist_unavailable" &&
    typeof message === "string" &&
    /cutover\s+fencing/i.test(message)
  );
}

/**
 * 用户向错误正文表 —— **key 集合与 protocol TURN_ERROR_TAXONOMY 对齐**(契约测试 turnErrorTaxonomy
 * .contract 锁死每码有正文,防漂移)。标题在 render.ts ERROR_LABELS(同表另一权威,同源同 key)。
 * 语义(retryable/cta/allowPublicServerMessage)只在 protocol,这里只落中文文案。
 * 合并语义相同的码用同一串(如 authority/catalog 不可用;两 codex_unavailable 别名)。
 */
export const BRIDGE_ERROR_MESSAGES: Record<TurnErrorCode, string> = {
  // ── 计费/配额 ──
  insufficient_credits: insufficientCreditsCopy(false).message,
  rate_limited: "请求暂时较多，请稍后直接重试本条消息。",
  // ── 上游模型服务 ──
  model_capacity: "当前模型访问量较大，请稍后重试，或在上方切换到其他模型立即继续。",
  remote_node_profile_capacity_exhausted: REMOTE_CAPACITY_EXHAUSTED_MESSAGE,
  remote_lane_capacity_exhausted: REMOTE_CAPACITY_EXHAUSTED_MESSAGE,
  upstream_failed: "任务执行暂时中断，你的消息已保留，可直接重试。",
  upstream_timeout: "模型响应超时，你的消息已保留，可以在当前会话继续。",
  network_error: "网络波动导致本轮中断，请重试。",
  context_too_long:
    "本会话内容已超过模型的上下文上限。可以精简这条消息，或在上方切换支持更长上下文的模型后继续。",
  request_too_large: "本轮资料未能完整处理，文件和对话均已保留。",
  bad_request: "这条请求无法被处理，请调整内容后重试。",
  // ── 引擎/平台执行 ──
  engine_error: "任务执行时遇到内部错误，你的消息已保留，可以在当前会话继续。",
  internal_error: "服务遇到内部错误，你的消息已保留，可以在当前会话继续。",
  auth_error: "认证状态异常，本轮未正常完成，可以继续。",
  box_capacity_held: "前一步执行仍在收尾，已有进度已保留，请稍后继续。",
  antigravity_start_observation_failed: "执行进度同步失败，本轮可能已有操作完成，已停止自动重试。请先核对执行结果，再决定是否继续。",
  platform_credential_expired: "平台为本轮签发的模型临时凭证已过期，本轮已停止，不会自动重试，也不是你的账号或登录问题。请直接再发一条消息继续。",
  service_restart: "服务正在更新，本轮已中断，可以继续。",
  admission_restart_unexecuted: "本轮尚未开始，消息已保留。自动恢复未完成时，可以在当前会话继续。",
  session_persist_unavailable: "消息已保留在本机，但暂时未能安全送达。可以在当前会话继续。",
  session_deleted: "这个会话已被删除。请先从回收站恢复，再在原会话继续。",
  new_session_required: "这个对话的历史没法接到当前模型上继续。这一轮还没有开始，也不会计费。请新开一个对话再发送，或换回原来的模型。",
  durable_dispatch_unavailable: "本轮派发未能接入执行通道，已中断。请点击继续。",
  // 未开始的任务也通过原会话继续，不重放其它任务。
  prompt_privacy_unavailable: PROMPT_PRIVACY_MESSAGE,
  session_compact_in_progress: SESSION_COMPACT_MESSAGE,
  project_context_unavailable: "这个会话所在项目的指令和文件暂时没有加载出来，本轮还没有开始，也不会计费。请稍后在原会话继续。",
  stopped: "本轮生成已停止。",
  user_cancelled: "本轮已取消。",
  system_interrupt: "本轮因系统调度中断。你可以发送新消息继续。",
  runner_crashed: "执行环境意外中断，你的消息已保留，可以在当前会话继续。",
  remote_lease_expired: "远端执行凭证已过期。请先核对最后一步的结果，再从现有进度继续。",
  remote_lease_revoked: "远程执行凭证已失效，可能与模型复验或权限调整有关。请先核对已有结果，确认模型可用后再继续。",
  remote_billing_pending: "远端回执或结算尚未确认。请勿重复执行，稍后刷新查看结果。",
  remote_receipt_conflict: "远端回执不一致，已暂停处理。请保留请求 ID 并联系管理员，不要重复执行。",
  remote_disallowed_item: "模型尝试调用受限工具，本轮已安全拦截并停止。请先核对已有结果，再在当前会话继续。",
  remote_catalog_drift_on_lane: "工具配置已更新，正在切换到新的执行通道继续；如未自动恢复，请在当前会话继续。",
  // ── 免单类(waivable;errorPresentation 走 waiver 分支,此处仅供契约完备 + 兜底展示)──
  model_authority_expired: "任务暂时中断，已有进度已保留，可以从断点继续。",
  liveness_timeout: "任务长时间没有新输出，系统已中断，本轮不收费。",
  idle_timeout: "任务长时间没有新输出，系统已中断，本轮不收费。",
  no_response: "任务未能产生有效回复，本轮未扣费。",
  phantom_turn: "任务未能产生有效回复，本轮未扣费。",
  turn_limit: "任务暂时中断，已有进度已保留，可以从断点继续。",
  // ── 模型权威 gate 拒帧(方案 §4 R3-m12)──
  // 拒帧可能发生在回合中途(egress 每请求 fence):停止前已完成的调用已经照常计费,只有被拒的
  // 这一次不计费 —— 文案不能说整轮不计费(2026-10-06 一轮 22 次调用 275 积分后被拒,卡片却写
  // 「不计费」)。接续保留原内容，不把原任务从头重发。
  model_config_changed_retry_turn:
    "平台的模型配置刚刚更新，本轮在这里停止。停止前已完成的调用照常计费，被拒的这一次不计费。你的消息和已有进度已保留，可以在当前会话继续。",
  antigravity_unavailable:
    "Antigravity 模型暂时不可用，请在上方切换其他模型后继续；如果其他模型也无法使用，请联系管理员。",
  // 同一码覆盖：上游满载且明说换模型、grok 路由过期、provider 未配置、catalog 下架（errorClassify OCV5-252）。
  // 文案不能只说「已下架/未开通」——满载是最常见来源，那样写会误导用户以为模型被撤了。
  model_not_available: "这个模型暂时接不了这条请求（可能是上游满载，也可能已下架或未对你的账号开通），请在上方切换一个模型后重发。",
  unresolved_agent_model: "没能确定本轮要用的模型，请在上方选择模型后重发。",
  model_authority_unavailable: "模型配置正在同步，请稍后在当前会话继续。",
  model_catalog_unavailable: "模型配置正在同步，请稍后在当前会话继续。",
  unauthorized_model: "当前账号尚未开通这个模型，请切换模型或联系管理员。",
  // ── 连接/环境 ──
  unauthorized: "登录状态已失效，请重新登录后继续。",
  maintenance: "服务正在维护中，请稍后再试。",
  conn_kicked: "连接曾短暂中断，系统会自动重连并续传，已生成的内容不受影响。",
  // 运行环境已重建:必须**刷新页面**,重试无效(allowPublicServerMessage:服务端 message 指路)。
  container_outdated: "运行环境已更新，请刷新页面后在当前会话继续。",
  err_container: "运行环境出现异常，你的消息已保留，可以在当前会话继续。",
  err_container_timeout: "运行环境响应超时，请重试。",
  err_internal: "服务遇到内部错误，请重试。",
  forbidden: "该操作被拒绝，请检查后重试。",
  err_frame_too_big: "本轮内容过大无法处理，请精简后重试。",
  bad_json: "收到的数据格式异常，请重试。",
  bad_sequence: "消息时序出现异常，请重试。",
  unknown_control: "收到无法识别的指令，请重试。",
  // ── 媒体/子系统(image_* 白名单可展示服务端 message)──
  image_upstream_rejected: "图片生成/编辑被上游拒绝（可能触发了内容审核），请调整描述或更换图片后重试。",
  image_server_busy: "图片服务当前繁忙，请稍后重试。",
  voice_upstream_error: "语音识别服务暂时不可用，请重试",
  voice_timeout: "语音识别超时，请重试",
  // ── 遗留兼容(新 bridge 不再发射,归一化仍认)──
  codex_turn_busy: "上一轮任务仍在运行，请等它结束后再发送。",
  codex_pool_busy: "账号池繁忙，请稍后重试。",
  codex_route_unavailable: "模型服务暂时不可用，你的消息已保留，请稍后重试。",
  codex_container_recycled: "环境已重建，请刷新页面后重发。",
  codex_billing: "计费服务暂时不可用，本轮未开始，请稍后重试。",
  upstream_error: "模型服务暂时不可用，你的消息已保留，可以在当前会话继续。",
};

/** 未知码的通用兜底正文(契约测试据此判定「某码是否漏配正文」)。 */
export const BRIDGE_ERROR_FALLBACK = "系统暂时不可用，请稍后重试。";

export function friendlyBridgeErrorMessage(code: unknown, message?: string): string {
  const n = normalizeBridgeErrorCode(code);
  if (isCutoverFencingBridgeError(n, message)) return CLOSE_REASON_LABELS.server_restart;
  // 服务端 message 白名单透传(任务①):仅当该码 allowPublicServerMessage===true 且 message 过
  // 展示守卫(≤200 字符、非 JSON/堆栈形态)→ 直显服务端原因(如 container_outdated 的具体指路、
  // image_upstream_rejected 的审核说明);否则一律回按码文案,绝不把裸技术串抛给用户。
  if (typeof message === "string" && isKnownTurnErrorCode(n)) {
    if (turnErrorSemantics(n).allowPublicServerMessage && isDisplayableServerMessage(message)) {
      return message;
    }
  }
  if (isKnownTurnErrorCode(n)) return BRIDGE_ERROR_MESSAGES[n];
  if (isRemoteCapacityExhaustedCode(n)) return REMOTE_CAPACITY_EXHAUSTED_MESSAGE;
  // codex_unavailable 是历史别名(非 taxonomy 码),与 route_unavailable 同义。
  if (n === "codex_unavailable") return BRIDGE_ERROR_MESSAGES.codex_route_unavailable;
  return BRIDGE_ERROR_FALLBACK;
}

/**
 * 「查看详情」只保留 trace id。上游/路由/账号池原文仍进入错误遥测，不能持久化进会话后
 * 直接展示给用户；无 trace 时不生成与正文重复的详情。
 */
export function safeBridgeErrorDetail(_code: unknown, traceId?: unknown): string {
  const trace = typeof traceId === "string" ? traceId.trim() : "";
  return trace ? `请求 ID：${trace}` : "";
}

/**
 * 预期业务态错误码(**展示语义**:对单用户是正常业务分支,非故障)。**从 protocol 单一权威派生**
 * (TURN_ERROR_TAXONOMY 中 expected===true,见 EXPECTED_TURN_ERROR_CODES)。含
 * rate_limited/model_capacity/service_restart/image_server_busy 等"对用户预期、但对平台是运营
 * 信号"的码 —— 它们仍**要进遥测**,故上报口径**不用本集合**,改用下方 REPORT_EXEMPT。
 * ⚠️ 遥测抑制请勿用本集合(那是历史误用,Codex 审计 R5c 已拆分);本集合供展示/交互语义消费。
 */
export const EXPECTED_TURN_ERR_CODES: ReadonlySet<string> = EXPECTED_TURN_ERROR_CODES;

/**
 * **遥测豁免**错误码:reducer 上报 turn_error 时抑制这些码(reportTurnError 不发)。**从 protocol
 * 单一权威派生**(TURN_ERROR_TAXONOMY 中 reportable===false,见 REPORT_EXEMPT_TURN_ERROR_CODES)。
 * **与 expected 解耦**(Codex 审计 R5c 裁定):只有用户主动行为(stopped/user_cancelled)与纯业务
 * 规则拒绝(insufficient_credits/未开通/配置变更/维护/连接踢出/codex_* 遗留)才豁免;
 * rate_limited/model_capacity/service_restart/image_server_busy 恢复上报(平台运营故障信号)。
 */
export const REPORT_EXEMPT_TURN_ERR_CODES: ReadonlySet<string> = REPORT_EXEMPT_TURN_ERROR_CODES;

/**
 * 问题卡呈现色：与 cards.tsx errorTone 同源。
 * waived 或 taxonomy.expected===true → yellow（warning 卡）；否则 red（danger 卡）。
 */
export function problemCardPresentation(code: string, waived: boolean): "red" | "yellow" {
  const normalized = normalizeTurnErrorCode(code);
  if (
    waived ||
    turnErrorSemantics(normalized).expected === true ||
    CUTOVER_FENCING_BRIDGE_ERROR_CODES.has(normalized) ||
    isRemoteCapacityExhaustedCode(normalized)
  ) {
    return "yellow";
  }
  return "red";
}

/**
 * 这些终态不是故障卡。点停、计划内重启、容器回收、切流围栏一律不出错误卡。
 * 已恢复成功和旧错误重放由调用方丢弃，不在这里画第二张。
 */
export const SILENT_TURN_ERROR_CODES: ReadonlySet<string> = new Set([
  "stopped",
  "user_cancelled",
  "service_restart",
  "codex_container_recycled",
  "cutover_fencing_retry_later",
  "cutover_fencing",
  "server_restart",
]);

export function isSilentTurnErrorCode(code: unknown): boolean {
  return SILENT_TURN_ERROR_CODES.has(normalizeTurnErrorCode(code));
}

// ═══════════════ 流式行身份（server canonical id upsert，websocket.js:606）═══════════════

/**
 * 有 messageId 且已存在同 id+role 行→返回它（rebind 流式指针，支持 turn 内
 * text→tool→text 多段同 id）；否则 create 时把 canonical id 盖上（conditionally
 * spread，避免 id:undefined 覆盖默认 mint）。消灭本地 mint 与 server canonical 双权威（§9）。
 */
export function findOrCreateStreamingRow<
  T extends { id?: string; role?: string },
>(
  messages: T[],
  role: string,
  messageId: string | undefined,
  create: (idOverride: { id?: string }) => T,
): T {
  if (messageId) {
    const existing = messages.find((m) => m && m.id === messageId && m.role === role);
    if (existing) return existing;
  }
  return create(messageId ? { id: messageId } : {});
}

// ═══════════════ 展示层小工具（消息卡片文案） ═══════════════

/** CJK 统一表意文字 + 日文假名 + 谚文 + 全角标点。 */
const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

/**
 * 朗读语音的语言标签(SpeechSynthesisUtterance.lang)。粗判规则:数 CJK 字符与拉丁**单词**
 * (一个汉字 ≈ 一个词的信息量,按字母数比会被 `stickToBottom` 这类长标识符带偏):
 * 汉字数 ≥ 拉丁词数 → `zh-CN`;否则 `en-US`(英文回答用中文语音朗读会逐字母拼读)。
 * 无汉字也无拉丁词(空文本 / 纯数字标点)回退 zh-CN。
 */
export function speechLangFor(text: string): "zh-CN" | "en-US" {
  const raw = typeof text === "string" ? text : "";
  const cjk = raw.match(CJK_RE)?.length ?? 0;
  const latinWords = raw.match(/[A-Za-z][A-Za-z'-]*/g)?.length ?? 0;
  if (cjk === 0 && latinWords === 0) return "zh-CN";
  return cjk >= latinWords ? "zh-CN" : "en-US";
}

/**
 * 秒数 → 人类可读时长(目标卡「用时」等):<60s → `Ns`;<60min → `N 分钟`(不足 1 分钟部分
 * 四舍五入,≥30s 进位);≥60min → `H 小时 M 分`(M 为 0 时省略)。非法/负数 → 空串。
 */
export function formatDurationSeconds(seconds: unknown): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const totalMinutes = Math.round(s / 60);
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分`;
}

// 仅供类型引用（确保 block 类型在本模块内被使用，避免 unused import）。
export type _BlockRef = OutboundContentBlock;
export type _MsgRef = OutboundMessageWire;
