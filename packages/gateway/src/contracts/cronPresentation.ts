export const DEFAULT_CRON_LABEL_MAX_CHARS = 50

const REMINDER_BROADCAST_PREFIX_RE =
  /^请直接输出以下提醒内容[,，]\s*不要添加任何额外文字[:：]\s*(?:⏰\s*提醒[:：]\s*)?/

/** Only the create_reminder broadcast wrapper is a reminder. Raw prompts need execution. */
export function cronReminderContent(prompt: string): string | undefined {
  const text = prompt.trim()
  const prefix = REMINDER_BROADCAST_PREFIX_RE.exec(text)
  return prefix ? text.slice(prefix[0].length).trim() : undefined
}

// Delimiters separating spans that may contain a filesystem path or URL.
const PATH_SPAN_STOP_RE = /[\s`'"()（）\[\]【】<>《》,，。；;！!？?：]/
// Matches a URL or filesystem path root inside a non-stop span.
// For bare `/segment`, reject an immediately preceding ASCII path/word char so ratios like `860/860`
// stay a single ASCII token instead of starting a fake root path at `/860`.
const PATH_OR_URL_START_RE =
  /(?:https?:\/\/|~\/|\.\.?\/|[A-Za-z]:\\|(?<![A-Za-z0-9._~-])\/[A-Za-z0-9._\-\u4e00-\u9fff])/
const ASCII_TOKEN_CHAR_RE = /[A-Za-z0-9._/~:@?&=%+#\\-]/
const DANGLING_PREFIX_TAIL_RE = /[\s`'":：(\[（【《\-—–=,，、]+$/

function safeSliceEnd(text: string, maxChars: number): number {
  let end = Math.min(text.length, maxChars)
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return end
}

function summarizePathOrUrlToken(token: string, maxChars: number): string {
  if (/^https?:\/\//i.test(token)) {
    let host = ''
    try {
      host = new URL(token).host
    } catch {
      host = /^https?:\/\/([^/?#]+)/i.exec(token)?.[1] ?? ''
    }
    if (host) return host.slice(0, safeSliceEnd(host, maxChars))
  }
  const segments = token.split(/[/\\]+/).filter(Boolean)
  const last = segments.length > 0 ? segments[segments.length - 1]! : ''
  if (last) {
    const compact = `…/${last}`
    return compact.length <= maxChars ? compact : compact.slice(0, safeSliceEnd(compact, maxChars))
  }
  return ''
}

/**
 * Derive a compact single-line default label from a cron prompt/message without
 * slicing through a filesystem path, URL, ASCII word, or UTF-16 surrogate pair.
 *
 * Prevents persisting truncated half-paths like `/home/agent/.openclaude/wor` in `cron.yaml`.
 */
export function deriveDefaultCronLabel(
  text: string,
  maxChars = DEFAULT_CRON_LABEL_MAX_CHARS,
): string {
  if (maxChars <= 0) return ''
  const unwrapped = cronReminderContent(text) ?? text
  const flat = unwrapped.replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  if (flat.length <= maxChars) return flat

  const end = safeSliceEnd(flat, maxChars)

  // 1) Check if `end` slices through a filesystem path or URL (including paths with CJK segments).
  let spanStart = end
  while (spanStart > 0 && !PATH_SPAN_STOP_RE.test(flat[spanStart - 1]!)) spanStart -= 1
  let spanEnd = end
  while (spanEnd < flat.length && !PATH_SPAN_STOP_RE.test(flat[spanEnd]!)) spanEnd += 1

  if (spanEnd > end) {
    const span = flat.slice(spanStart, spanEnd)
    const pathMatch = PATH_OR_URL_START_RE.exec(span)
    if (pathMatch && spanStart + pathMatch.index < end) {
      const tokStart = spanStart + pathMatch.index
      const prefix = flat.slice(0, tokStart).replace(DANGLING_PREFIX_TAIL_RE, '')
      if (prefix.length >= 6) return prefix

      const fullToken = flat.slice(tokStart, spanEnd)
      const shortToken = summarizePathOrUrlToken(fullToken, maxChars)
      const head = prefix && shortToken ? `${prefix} ${shortToken}` : shortToken || prefix
      if (head) {
        if (head.length >= maxChars) return head.slice(0, safeSliceEnd(head, maxChars))
        const rest = flat
          .slice(spanEnd)
          .replace(/^[\s：:，,、-]+/, '')
          .trim()
        const remaining = maxChars - head.length - 1
        if (rest && remaining >= 2) {
          const tail = deriveDefaultCronLabel(rest, remaining)
          if (tail) return `${head} ${tail}`
        }
        return head
      }
    }
  }

  // 2) Avoid slicing mid-ASCII token (words, relative paths like `packages/gateway/src/...`, IDs).
  if (
    end > 0 &&
    end < flat.length &&
    ASCII_TOKEN_CHAR_RE.test(flat[end - 1]!) &&
    ASCII_TOKEN_CHAR_RE.test(flat[end]!)
  ) {
    let tokStart = end
    while (tokStart > 0 && ASCII_TOKEN_CHAR_RE.test(flat[tokStart - 1]!)) tokStart -= 1
    let tokEnd = end
    while (tokEnd < flat.length && ASCII_TOKEN_CHAR_RE.test(flat[tokEnd]!)) tokEnd += 1
    const prefix = flat.slice(0, tokStart).replace(DANGLING_PREFIX_TAIL_RE, '')
    const fullToken = flat.slice(tokStart, tokEnd)
    if (prefix.length >= 6) return prefix
    if (fullToken.includes('/') || fullToken.includes('\\')) {
      const shortToken = summarizePathOrUrlToken(fullToken, maxChars)
      const head = prefix && shortToken ? `${prefix} ${shortToken}` : shortToken || prefix
      if (head) {
        if (head.length >= maxChars) return head.slice(0, safeSliceEnd(head, maxChars))
        const rest = flat
          .slice(tokEnd)
          .replace(/^[\s：:，,、-]+/, '')
          .trim()
        const remaining = maxChars - head.length - 1
        if (rest && remaining >= 2) {
          const tail = deriveDefaultCronLabel(rest, remaining)
          if (tail) return `${head} ${tail}`
        }
        return head
      }
    }
    if (prefix) return prefix
  }

  return flat.slice(0, end).trimEnd()
}

/**
 * 用户发起的提醒/定时任务 vs 系统自省 job 的判定。
 *
 * 用户 cron 入口(都该可推送到微信):
 *   - `POST /api/cron`  → `remind-<ts>-<rand>`(server.ts)
 *   - CronCreate tool_use bridge → `ccb-<ts>-<rand>`(sessionManager)
 * 系统自省 job(personal DEFAULT_JOBS;commercial OC_SEED_DEFAULT_CRON=0 不 seed,绝不外发到微信):
 *   - heartbeat(job.heartbeat=true)
 *   - daily-reflection / weekly-curation / skill-check 及任何含 reflection/skill 的变体
 *
 * 采用「反向排除系统」而非「白名单用户前缀」:任何新增的用户 cron 入口都自动获得微信投递,
 * 不会像 startsWith('ccb-') 那样漏掉 remind-(本类 bug 的根因)。系统 job 是封闭已知集。
 */
export function isUserInitiatedCronJob(job: { id: string; heartbeat?: boolean }): boolean {
  if (job.heartbeat) return false
  const id = job.id
  if (id === 'daily-reflection' || id === 'weekly-curation' || id === 'skill-check') return false
  if (id.includes('reflection') || id.includes('skill')) return false
  return true
}
