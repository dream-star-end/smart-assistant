import type { ChatRequest } from './hub.js'
import { hasContext, receiveMedia, type TurnGuard } from './receiveMedia.js'
import { channelPreview, extractArtifacts, sendArtifacts, type RetryDelivery } from './sendMedia.js'
import type { MediaServices } from './mediaStore.js'
import { replyTurn } from './replyTurn.js'
import { hash, labels, type Platform, type Incoming } from './protocol.js'
import { type TaskRecall, taskStatus, type ChatBookmark } from './taskRecall.js'
import type { Row } from './store.js'

export type Health = Partial<
  Record<
    'text' | 'receive' | 'send' | 'stream' | 'push',
    'ok' | 'failed' | 'limited' | 'unsupported'
  >
>
type TimedText = { text: string; until: number }
export interface Conversation {
  retry?: RetryDelivery
  archive?: RetryDelivery
  archivedMessage?: string
  rest?: TimedText
  caption?: TimedText
}
export interface ActiveTurn {
  stop: AbortController
  transfer: AbortController
  task?: ChatBookmark
  finishing?: boolean
  stopping?: boolean
  current: () => Promise<boolean>
}
export interface ChatLine {
  signal: AbortSignal
  health: Health
  current: () => Promise<boolean>
  dispatch: (request: ChatRequest) => Promise<string>
  media?: MediaServices
  row: () => Row
  recall: TaskRecall
  replied: () => Promise<void>
}

interface TurnResult {
  body: string
  notice?: string
  delivery?: RetryDelivery
  messageId?: string
}

interface Work {
  line: ChatLine
  origin: string
  memory: Conversation
  active: ActiveTurn
  message: Incoming
  signal: AbortSignal
}
const windowMs = 15 * 60_000
export function command(m: Incoming) {
  return hasContext(m) ? '' : m.text.trim()
}

async function ask(
  work: Work,
  guard: TurnGuard,
  platform: Platform,
  preview?: (body: string) => void,
) {
  const { line, memory, message: m, active, origin } = work
  const { uid, current, signal } = guard
  const row = line.row()
  const { agent, model, revision } = row
  const caption = memory.caption
  memory.caption = undefined
  const reuse =
    caption &&
    caption.until > Date.now() &&
    !m.text.trim() &&
    m.media?.length &&
    !m.quote &&
    !m.loadQuote &&
    m.media.every(
      (item) => !item.quoted && !item.voiceText && ['file', 'image'].includes(item.kind),
    )
  const prepared = await receiveMedia(reuse ? { ...m, text: caption.text } : m, guard, line.media)
  if (!prepared || !(await current())) return
  if (prepared.receivedCount || prepared.failedCount)
    line.health.receive = prepared.downloadFailed
      ? 'failed'
      : prepared.failedCount
        ? 'limited'
        : 'ok'
  if (!prepared.text) {
    if (prepared.retryCaption) {
      memory.caption = { text: prepared.retryCaption, until: Date.now() + 300000 }
      return { body: `${prepared.notice}。已保留问题，5 分钟内直接补发附件即可。` }
    }
    return { body: prepared.notice }
  }
  if (prepared.media?.length) guard.progress(`已收到${prepared.media.length}个附件，正在处理…`)
  let cards: string[] = []
  const since = Date.now()
  const message = `im-${hash(`${revision}:${m.id}`).slice(0, 32)}`
  const group = Boolean(m.group)
  const answer = await line.dispatch({
    uid,
    peer: origin,
    message,
    agent,
    model,
    text: prepared.text,
    media: prepared.media,
    hasContext: hasContext(m),
    title: labels[platform] + (group ? ' · 群聊' : ' · 私聊'),
    group,
    source: { platform, group },
    signal,
    current,
    stopSignal: active.stop.signal,
    onPeer: (peer) => {
      active.task = { uid, peer, message, group, since, until: since + 86400000 }
    },
    onSubmitted: () => {
      if (active.task && !signal.aborted) line.recall.submitted(origin, active.task)
    },
    onPending: (reason) => {
      if (active.task) active.task.pending = reason
    },
    onFiles: (values) => {
      cards = values
    },
    onPreview: preview ? (value) => preview(channelPreview(value)) : undefined,
  })
  if (!(await current())) return
  const task = active.task
  if (task) line.recall.remember(origin, task)
  if (task?.pending) {
    const result = await line.recall.read(task)
    return { body: taskStatus(result, task.pending), notice: prepared.notice }
  }
  const output = extractArtifacts(answer, cards)
  return {
    body: output.text,
    notice: prepared.notice,
    delivery: output.files.length
      ? { files: output.files, peer: task?.peer ?? '', since, until: Date.now() + windowMs }
      : undefined,
  }
}

async function recallResult(work: Work) {
  const task = await work.line.recall.latest(work.origin, Boolean(work.message.group))
  if (!task) return { body: '暂无可取回的任务，请在从简原会话查看。' }
  const result = await work.line.recall.read(task)
  if (result?.state !== 'completed') return { body: taskStatus(result, task.pending) }
  const output = extractArtifacts(result.text ?? '', result.files ?? [])
  if (!output.text && !output.files.length)
    return {
      body: `任务已结束，请在从简原会话查看完整结果。${result.url ? `\n${result.url}` : ''}`,
    }
  const mayDeliver =
    task.pending && result.completedAt && result.completedAt >= task.since && output.files.length
  const archived = work.memory.archive
  const available =
    archived && archived.until > Date.now() && work.memory.archivedMessage === task.message
  if (task.pending && !mayDeliver && output.files.length) {
    work.memory.retry = work.memory.archive = work.memory.archivedMessage = undefined
  }
  if (task.pending) {
    // Fetching a result acknowledges only this pending task, never the next.
    work.line.recall.collected(work.origin, task)
  }
  // Files from old, already delivered turns are never blindly re-read by
  // filename. A repeat download must match the original content fingerprint.
  return {
    body: output.text,
    messageId: task.message,
    delivery: mayDeliver
      ? {
          files: output.files,
          peer: task.peer,
          since: task.since,
          until: Date.now() + windowMs,
          notAfter: result.completedAt,
        }
      : undefined,
    notice:
      !mayDeliver && output.files.length
        ? `${available ? '需要原件可回复“取回上次文件”，或在从简查看。' : '请在从简原会话查看原件。'}${result.url ? `\n${result.url}` : ''}`
        : '',
  }
}

export async function channelTurn(work: Work) {
  const { message: m, origin, line, active, signal, memory } = work
  const { uid, platform } = line.row()
  const current = active.current
  const cmd = command(m)
  const resend = cmd === '重发附件' || cmd === '取回上次文件'
  const read = cmd === '取结果' || cmd === '查看结果'
  const rest = memory.rest
  const more = (cmd === '继续' && !!rest) || cmd === '继续阅读'
  const delivered = await replyTurn(
    {
      platform,
      signal,
      current,
      onStream: (ok) => {
        line.health.stream = ok ? 'ok' : 'failed'
      },
      onRemaining: resend
        ? undefined
        : (text) => {
            memory.rest = text ? { text, until: Date.now() + windowMs } : undefined
          },
    },
    m,
    async (preview, drain) => {
      const guard = {
        uid,
        signal,
        current,
        progress: (value: string) => {
          if (platform !== 'qq') preview?.(value)
        },
      }
      if (more)
        return rest && rest.until > Date.now()
          ? rest.text
          : '续读时间已过，请回复“取结果”或回到从简查看。'
      let body = ''
      let notice = ''
      let delivery: RetryDelivery | undefined
      let messageId: string | undefined
      if (resend) {
        delivery = cmd === '重发附件' ? memory.retry : memory.archive
        if (!delivery || delivery.until <= Date.now())
          return '没有待重发的附件，或重发时间已过。请在从简原会话查看文件。'
      } else {
        const result: TurnResult | undefined = read
          ? await recallResult(work)
          : await ask(work, guard, platform, preview)
        if (!result || !(await current())) return ''
        body = result.body
        notice = result.notice ?? ''
        delivery = result.delivery
        messageId = result.messageId ?? active.task?.message
      }
      active.finishing = true
      if (delivery) {
        if (!resend) {
          memory.archive = memory.retry = undefined
          memory.archivedMessage = undefined
        }
        await drain()
        const report = await sendArtifacts({
          ...guard,
          platform,
          message: m,
          delivery,
          services: line.media,
        })
        if (!report) return ''
        line.health.send = report.mediaState
        notice = [report.notice, notice].filter(Boolean).join('\n')
        memory.retry = report.retry
        if (!resend) {
          memory.archive = report.archive
          memory.archivedMessage = report.archive ? messageId : undefined
        }
      }
      return { body, notice }
    },
  )
  if (delivered) {
    line.health.text = 'ok'
    await line.replied()
  }
}
