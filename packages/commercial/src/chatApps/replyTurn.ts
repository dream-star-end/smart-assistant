import type { Incoming, Platform } from './protocol.js'

// One message even for very long answers. QQ requires every snapshot to retain
// the entire previously displayed prefix, including at the truncation boundary.
// Budget for 4-byte code points under WeCom's 20 KiB limit and escaped JSON
// under Feishu's 30 KB card limit. Retain the conservative DM budget elsewhere.
const limits: Record<Platform, number> = {
  wecom: 5000,
  feishu: 4000,
  dingtalk: 1000,
  qq: 1000,
  wechat: 1000,
}
function fit(text: string, final: boolean, platform: Platform, reserved = 0) {
  const limit = Math.max(50, limits[platform] - reserved)
  if (text.length <= limit - 30) return text
  const chars = Array.from(text)
  if (!final) return chars.slice(0, limit - 30).join('')
  return chars.length > limit
    ? `${chars.slice(0, limit - 30).join('')}…（完整结果请在从简查看）`
    : text
}

interface ReplyOptions {
  platform: Platform
  signal: AbortSignal
  current: () => Promise<boolean>
}

function typingIndicator({ platform, signal, current }: ReplyOptions, typing: Incoming['typing']) {
  let stopped = false
  let active = false
  let timer: ReturnType<typeof setTimeout>
  async function start() {
    if (!typing || signal.aborted || !(await current()) || stopped) return
    active = true
    await typing(true)
    // QQ's input indicator has its own TTL and consumes a reply sequence.
    if (!stopped && platform === 'wechat') timer = setTimeout(tick, 5000)
  }
  function tick() {
    void start().catch(() => {}) // A missing typing ticket must not affect the answer.
  }
  if (typing) timer = setTimeout(tick, 700)
  return () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    if (typing && active && platform === 'wechat') {
      void current()
        .then(async (valid) => {
          if (valid && !signal.aborted) await typing(false)
        })
        .catch(() => {})
    }
  }
}

/** Per inbound message, never per bot. Only keep the newest snapshot while a
 * request is in flight. No preview or typing request blocks the model stream. */
export async function replyTurn(
  opts: ReplyOptions,
  message: Incoming,
  dispatch: (
    preview: ((text: string) => void) | undefined,
    drain: () => Promise<void>,
  ) => Promise<string | { body: string; notice: string }>,
): Promise<boolean> {
  const { current, signal, platform } = opts
  const { stream } = message
  const stopTyping = typingIndicator(opts, message.typing)
  let latest = ''
  let displayed = ''
  let closed = false
  let failed = false
  let flight: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const replaceable = stream && platform !== 'qq'
  // Leave room for a final ACK within WeCom's per-conversation minute budget.
  const editDelay = platform === 'wecom' ? 2200 : 1200
  const waiting = '正在处理…'
  const idle = replaceable
    ? setTimeout(() => {
        if (!latest && !displayed) preview(waiting)
      }, 3000)
    : undefined

  function schedule() {
    if (!latest || failed || closed || timer || flight || signal.aborted) return
    timer = setTimeout(
      () => {
        timer = undefined
        flight = flush()
          .catch(() => {
            failed = true
          })
          .finally(() => {
            flight = undefined
            schedule()
          })
      },
      displayed ? editDelay : 350,
    )
  }

  async function flush() {
    if (!stream || signal.aborted || !(await current()) || closed) {
      latest = ''
      return
    }
    const text = fit(latest, false, platform)
    latest = ''
    if (!text || text === displayed) return
    await stream(text, false)
    displayed = text
    stopTyping()
  }

  function preview(text: string) {
    if (closed || signal.aborted || failed) return
    // Discard any queued pre-tool sentence. Never send a transient status to
    // append-only platforms or to a channel without in-place updates.
    latest = text || (replaceable && displayed ? waiting : '')
    schedule()
  }

  function close() {
    closed = true
    clearTimeout(idle)
    clearTimeout(timer)
    stopTyping()
  }
  signal.addEventListener('abort', close, { once: true })
  let answer: string
  let notice = ''
  try {
    const result = await dispatch(stream ? preview : undefined, async () => {
      // WeCom's media and stream ACKs use the same request id. Stop edits and
      // drain the last in-flight edit before handing that id to native media.
      closed = true
      clearTimeout(idle)
      clearTimeout(timer)
      await flight
    })
    if (typeof result === 'string') answer = result
    else {
      answer = result.body
      notice = result.notice
    }
  } catch {
    answer = '本次消息未能处理，请在从简查看会话后重试。'
  } finally {
    close()
    signal.removeEventListener('abort', close)
  }
  if ((!answer && !notice) || signal.aborted) return false
  await flight
  if (!(await current())) return false
  const suffix = notice ? (answer ? '\n\n' : '') + notice : ''
  const final = fit(answer, true, platform, Array.from(suffix).length) + suffix
  if (stream && displayed) {
    try {
      // Even after a rejected intermediate edit, try to finish the same card.
      await stream(final, true)
      return true
    } catch {
      if (!(await current())) return false
    }
  }
  await message.reply(final)
  return true
}
