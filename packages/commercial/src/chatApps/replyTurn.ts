import { previewPage, replyPage } from './chatPages.js'
import { ReplyOutcomeUnknown } from './replyOutcome.js'
import type { Incoming, Platform } from './protocol.js'

interface ReplyOptions {
  platform: Platform
  signal: AbortSignal
  current: () => Promise<boolean>
  /** Commit a cursor only after the platform acknowledges the final reply. */
  onRemaining?: (rest: string) => void
  onStream?: (ok: boolean) => void
}

// A diagnostic/cache observer must never turn a successful platform ACK
// into a second message or a retry of the model turn.
function observe<T>(observer: ((value: T) => void) | undefined, value: T) {
  try {
    observer?.(value)
  } catch {
    /* Delivery is already authoritative. */
  }
}

function typingIndicator({ platform, signal, current }: ReplyOptions, message: Incoming) {
  const { typing, progress } = message
  let unavailable = false
  let stopped = false
  let active = false
  let timer: ReturnType<typeof setTimeout>
  async function start() {
    if (!typing || signal.aborted || !(await current()) || stopped) return
    active = true
    if ((await typing(true)) === false) {
      unavailable = true
      return
    }
    // QQ's input indicator has its own TTL and consumes a reply sequence.
    if (!stopped && platform === 'wechat') timer = setTimeout(tick, 5000)
  }
  function tick() {
    void start().catch(() => {}) // A missing typing ticket must not affect the answer.
  }
  // A missing ticket is a known lack of feedback; a lost START ACK isn't.
  // The adapter can decline if a queue receipt already used this context.
  async function acknowledge() {
    if (!unavailable || stopped || signal.aborted) return
    if ((await current()) && !stopped && !signal.aborted) await progress?.()
  }
  const quiet =
    platform === 'wechat' && typing && progress && !message.group && !message.stream
      ? setTimeout(() => void acknowledge().catch(() => {}), 12000)
      : undefined
  if (typing) timer = setTimeout(tick, 700)
  return () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    clearTimeout(quiet)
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
function streamPreviews(opts: ReplyOptions, message: Incoming) {
  const { current, signal, platform } = opts
  const { stream } = message
  const stopTyping = typingIndicator(opts, message)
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

  async function edit(text: string, final: boolean) {
    if (!stream) return
    try {
      await stream(text, final)
    } catch (error) {
      observe(opts.onStream, false)
      throw error
    }
    observe(opts.onStream, true)
  }

  async function flush() {
    if (!stream || signal.aborted || !(await current()) || closed) {
      latest = ''
      return
    }
    const text = previewPage(latest, platform)
    latest = ''
    if (!text || text === displayed) return
    if (platform === 'qq' && displayed.startsWith(text)) return
    await edit(text, false)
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
  async function drain() {
    // Stop edits before giving WeCom's shared request id to native media.
    closed = true
    clearTimeout(idle)
    clearTimeout(timer)
    await flight
  }
  return {
    preview,
    drain,
    close,
    edit,
    get displayed() {
      return displayed
    },
  }
}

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
  const previews = streamPreviews(opts, message)
  const { preview, drain, close, edit } = previews
  signal.addEventListener('abort', close, { once: true })
  let answer: string
  let notice = ''
  try {
    const result = await dispatch(stream ? preview : undefined, drain)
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
  await drain()
  const { displayed } = previews
  if (!(await current()) || signal.aborted) return false
  const page = replyPage(answer, notice, platform, displayed, Boolean(opts.onRemaining))
  let sent = false
  if (stream && displayed) {
    try {
      // Even after a rejected intermediate edit, try to finish the same card.
      await edit(page.text, true)
      sent = true
    } catch (error) {
      if (error instanceof ReplyOutcomeUnknown) throw error
      if (!(await current()) || signal.aborted) return false
    }
  }
  if (!sent) await message.reply(page.text)
  if (!signal.aborted) observe(opts.onRemaining, page.rest)
  return true
}
