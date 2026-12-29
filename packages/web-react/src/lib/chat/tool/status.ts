/**
 * 工具消息的**单一权威状态**(纯函数,无 React)。
 *
 * 此前 ToolCard.tsx(四态 + 受阻 + 取消 + 三条 Bash 启发式)与 InspectorPanel.tsx(只看
 * `tool.error`)各算一遍:同一条消息卡片标「受阻/未成功」、面板却标「完成/已结束」(tools
 * 审计 T-05)。这里收成一处,卡片与面板都只消费 {@link resolveToolStatus} 的结果。
 *
 * 状态语义(F1 口径):
 *   - running   运行中(spinner)
 *   - error     未成功 —— 单次工具异常属于助手内部执行过程,用淡危险色如实标记,不用「失败」恐吓
 *   - blocked   受阻(网页反爬等外因)
 *   - cancelled 已取消(用户/系统中止,中性终态)
 *   - done      完成
 */
import { isDeveloperModeEnabled } from "../../developerMode";
import { userFacingError } from "../../userErrorView";
import type { ToolLike } from "./format";
import { isRecord, parseShellEnvelope, shellOutputReportsNonzeroExit } from "./shellEnvelope";

export type ToolStatusKind = 'running' | 'error' | 'blocked' | 'cancelled' | 'done'
export type ToolStatusTone = 'accent' | 'danger' | 'warning' | 'neutral' | 'success'

export type ToolStatus = {
  kind: ToolStatusKind
  /** 用户可见徽标文案:运行中 / 未成功 / 受阻 / 已取消 / 完成。 */
  label: string
  tone: ToolStatusTone
  completed: boolean
  hasError: boolean
  isBlocked: boolean
  isRunning: boolean
  isCancelled: boolean
  /** 输出里带 confirmation_required(oc-connect / oc-plugin 写操作待确认)。 */
  isConfirmation: boolean
  /** 字符串化的 output(非字符串 → "")。 */
  outputText: string
  /** 表头用的错误摘要(已解 JSON 信封、剥 markdown 标头,≤120 字);非错误态 → ""。 */
  errorFirstLine: string
}

const STATUS_LABEL: Record<ToolStatusKind, string> = {
  running: '运行中',
  error: '未成功',
  blocked: '受阻',
  cancelled: '已取消',
  done: '完成',
}

const STATUS_TONE: Record<ToolStatusKind, ToolStatusTone> = {
  running: 'accent',
  error: 'danger',
  blocked: 'warning',
  cancelled: 'neutral',
  done: 'success',
}

// limit-registered: web.tool.status_error_line_max
const ERROR_LINE_MAX = 120

/** 首个有信息量的行:优先跳过 `### Error` 这类 markdown 标头(标头下一行才是原因),全是标头才退回标头文字。 */
function firstMeaningfulLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const body = lines.find((l) => !/^#{1,6}\s/.test(l))
  const pick = body ?? lines[0] ?? ''
  return pick
    .replace(/^#{1,6}\s*/, '')
    .replace(/^error:\s*/i, '')
    .trim()
}

function clampLine(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > ERROR_LINE_MAX ? `${one.slice(0, ERROR_LINE_MAX)}…` : one
}

/** 常见 JSON 错误信封里取一句人话:{error:"…"} / {error:{message}} / {message}。 */
function structuredErrorMessage(obj: Record<string, unknown>): string {
  const err = obj.error
  if (typeof err === 'string' && err.trim()) return err
  if (isRecord(err) && typeof err.message === 'string' && err.message.trim()) return err.message
  if (typeof obj.message === 'string' && obj.message.trim()) return obj.message
  if (typeof obj.reason === 'string' && obj.reason.trim()) return obj.reason
  return ''
}

const OC_BASH_HEADER_RE =
  /^(?:Encountered error in tool execution:\s*)?(?:status=([a-z_]+)\s+(?:job_id=\S+\s+)?)?(?:exit=(\d+|none)\b)?([^\r\n]*)/i

function friendlyExitReason(exitCode: number | null, signal: string, includeCode: boolean): string {
  const sig = signal.toUpperCase();
  const suffix = (code: number) => (includeCode ? `（退出码 ${code}）` : "");
  if (exitCode === 141 || sig === "SIGPIPE") return `输出管道提前关闭${suffix(141)}`;
  if (exitCode === 130 || sig === "SIGINT") return `命令已中断${suffix(130)}`;
  if (exitCode === 137 || sig === "SIGKILL") return `命令被强行终止${suffix(137)}`;
  if (exitCode === 143 || sig === "SIGTERM") return `命令已终止${suffix(143)}`;
  if (exitCode === 124) return `命令执行超时${suffix(124)}`;
  if (exitCode === 126) return `命令无执行权限${suffix(126)}`;
  if (exitCode === 127) return `未找到目标命令${suffix(127)}`;
  if (exitCode !== null && exitCode !== 0) {
    return includeCode ? `命令返回异常（退出码 ${exitCode}）` : "命令执行未成功";
  }
  return "命令执行未成功";
}

function finalizeErrorLine(raw: string, fallback: string, developerMode: boolean): string {
  const cleaned = clampLine(raw);
  if (!cleaned) return "";
  if (developerMode) return cleaned;
  // 保留简洁可读的真实错误首行（如 "File does not exist."），仅过滤裸退出码/堆栈/内部错误。
  if (/^(?:exit=\d+|status=\w+|at\s+\S+\s*\(|Traceback\b|Error:\s*$)/i.test(cleaned)) {
    return clampLine(userFacingError(cleaned, fallback));
  }
  return cleaned;
}

/** 解析 oc_bash 文本输出（exit=N / status=... / --- stderr ---），避免把裸 `exit=141` 直接甩给用户。 */
function parseOcBashErrorSummary(trimmed: string, developerMode: boolean): string | null {
  const head = OC_BASH_HEADER_RE.exec(trimmed);
  if (!head) return null;
  const status = (head[1] ?? "").toLowerCase();
  const rawExit = head[2] ?? "";
  const restHeader = head[3] ?? "";
  if (!status && !rawExit) return null;
  // 只匹配 oc_bash 协议头（exit=N 或 status=terminated_*/killed），不误伤普通文本。
  if (
    !rawExit &&
    status !== "terminated_idle" &&
    status !== "terminated_max_lifetime" &&
    status !== "terminated_env_migrated" &&
    status !== "killed"
  ) {
    return null;
  }

  const exitCode = rawExit && rawExit !== "none" ? Number(rawExit) : null;
  const signal = /\bsignal=([A-Za-z0-9]+)/i.exec(restHeader)?.[1] ?? "";
  const timeoutMatch = /\btimed out after (\d+)ms\b/i.exec(restHeader);
  const exitFallback = friendlyExitReason(Number.isFinite(exitCode) ? exitCode : null, signal, developerMode);

  // 1. 优先取 --- stderr --- 中的首条真实报错信息
  const stderrIdx = trimmed.indexOf("\n--- stderr ---\n");
  if (stderrIdx >= 0) {
    const stderrBody = trimmed.slice(stderrIdx + "\n--- stderr ---\n".length);
    const stderrLine = stderrBody
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !/^=+\s.*\s=+$/.test(l) && !/^\+\s/.test(l));
    if (stderrLine) {
      return finalizeErrorLine(stderrLine.replace(/^error:\s*/i, ""), exitFallback, developerMode);
    }
  }

  // 2. 次选 [oc_bash] 人类可读说明行（如空闲超时/环境迁移终止提示）
  const ocBashNote = /^\[oc_bash\]\s*(.+)$/m.exec(trimmed)?.[1]?.trim();
  if (ocBashNote) return finalizeErrorLine(ocBashNote, exitFallback, developerMode);

  // 3. 明确的超时/终止态
  if (timeoutMatch?.[1]) {
    const sec = Math.max(1, Math.round(Number(timeoutMatch[1]) / 1000));
    return `命令执行超时（超过 ${sec} 秒）`;
  }
  if (status === "terminated_idle" || /idle timeout/i.test(restHeader)) {
    return "后台命令长时间无人续等，已自动终止";
  }
  if (status === "terminated_max_lifetime" || /max lifetime/i.test(restHeader)) {
    return "后台命令超过最长运行时间，已自动终止";
  }
  if (status === "terminated_env_migrated") {
    return "执行环境已迁移，后台命令已终止";
  }
  if (status === "killed") {
    return "命令已被终止";
  }

  // 4. 映射常见退出码为人话中文
  return exitFallback;
}

/**
 * 表头错误摘要(tools 审计 T-02):
 *   1. 带 confirmation_required(人机确认触发)→ 固定文案「待确认」,不露内部 JSON;
 *   2. Cursor shell 信封 / 裸 shell 结果 → stderr 首行,没有 stderr 则中文退出原因(开发者模式附退出码);
 *   3. oc_bash 文本输出（exit=N / --- stderr ---）→ stderr 首行，无 stderr 则中文退出原因;
 *   4. 其它 JSON 对象 → error / error.message / message / reason;认不出 → ""(宁可空,不露 JSON);
 *   5. 普通文本 → 首个非空行(剥 markdown # 前缀与 `error:` 前缀);
 *   非开发者模式统一经 userFacingError 转为清晰中文人话，避免裸英文异常与 POSIX 退出码泄漏。
 */
export function errorSummaryLine(outputText: string, opts?: { developerMode?: boolean }): string {
  const trimmed = outputText.trim();
  if (!trimmed) return "";
  if (trimmed.includes('"confirmation_required"')) return "待确认";
  const developerMode = opts?.developerMode ?? isDeveloperModeEnabled();
  if (trimmed.startsWith("{")) {
    const env = parseShellEnvelope(trimmed);
    if (env) {
      const fallback = friendlyExitReason(env.exitCode, "", developerMode);
      const line = firstMeaningfulLine(env.stderr) || firstMeaningfulLine(env.stdout);
      if (line) return finalizeErrorLine(line, fallback, developerMode);
      if (env.exitCode !== null && env.exitCode !== 0) {
        return developerMode ? `退出码 ${env.exitCode}` : fallback;
      }
      return "";
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) {
        const msg = structuredErrorMessage(parsed);
        return msg ? finalizeErrorLine(firstMeaningfulLine(msg) || msg, "操作未成功", developerMode) : "";
      }
    } catch {
      /* 半截 JSON:同样不把原始 `{"success":{…` 摆到表头 */
    }
    return "";
  }
  const ocBashErr = parseOcBashErrorSummary(trimmed, developerMode);
  if (ocBashErr !== null) return ocBashErr;
  return finalizeErrorLine(firstMeaningfulLine(trimmed), "操作未成功", developerMode);
}

/** 卡片与面板共用的状态求值。`name` 是归一化后的展示名(Bash 启发式只对终端卡生效)。 */
export function resolveToolStatus(
  display: { name: string; tool: ToolLike },
  opts?: { developerMode?: boolean },
): ToolStatus {
  const { name, tool } = display;
  const completed = !!tool._completed;
  const outputText = typeof tool.output === "string" ? tool.output : "";
  // 部分 CLI 会以 exit 0 返回语义失败(Playwright 的 markdown Error、网页反爬阻断)。
  // 这些明确形状应进入用户可见状态,而不是显示绿色完成。
  // 新会话由 gateway 的 exitCode→isError 负责;历史 tape 只认信封里的非 0 exitCode。
  // 不把 `oc-*: ` 行首前缀当错误:多个 CLI 成功路径也会往 stderr 打这个前缀。
  const isBlocked = name === "Bash" && /(?:^|\n)oc-web:\s*blocked:/i.test(outputText);
  const reportedError =
    name === "Bash" &&
    !isBlocked &&
    (/^#{1,6}\s*Error\b/m.test(outputText) || shellOutputReportsNonzeroExit(outputText));
  const hasError = !!tool.error || reportedError;
  // 历史 tape 是不可变真记录:turn 已中断时,未完成 tool 代表被取消,而不是仍在运行。
  const isInterruptedHistorical =
    !completed && tool._timelineRecord === true && tool._dispatchOutcome === "interrupted";
  // 取消(如 Codex item status 'cancelled')是中性终态:≠ 失败(不红)、≠ 运行中(不转圈)。
  const isCancelled = !hasError && (!!tool.cancelled || isInterruptedHistorical);
  const isRunning = !completed && !hasError && !isBlocked && !isCancelled;
  const kind: ToolStatusKind = isRunning
    ? "running"
    : hasError
      ? "error"
      : isBlocked
        ? "blocked"
        : isCancelled
          ? "cancelled"
          : "done";
  return {
    kind,
    label: STATUS_LABEL[kind],
    tone: STATUS_TONE[kind],
    completed,
    hasError,
    isBlocked,
    isRunning,
    isCancelled,
    isConfirmation:
      outputText.includes('"confirmation_required"') ||
      (!hasError &&
        !isCancelled &&
        /(?:^|__|:)(?:present_task_approval|present_options)$/i.test(name)),
    outputText,
    errorFirstLine: hasError ? errorSummaryLine(outputText, opts) : "",
  };
}
