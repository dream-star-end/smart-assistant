import { prepareInbound, type InboundRetry } from './prepareInbound.js'
import { taskActions } from './taskIndex.js'
import type { ChatRequest } from './hub.js'
import { hasContext, type TurnGuard, type ReceivedMediaTurn } from './receiveMedia.js'
import {
  channelPreview,
  deliveryCommand,
  extractArtifacts,
  sendArtifacts,
  type RetryDelivery,
} from './sendMedia.js'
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
  inbound?: InboundRetry
  routeRetry?: { until: number; prepared: ReceivedMediaTurn }
}
export interface ActiveTurn {
  stop: AbortController
  transfer: AbortController
  submitted?: boolean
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
  resultTask?: ChatBookmark
  collected?: ChatBookmark
  line: ChatLine
  origin: string
  memory: Conversation
  active: ActiveTurn
  message: Incoming
  signal: AbortSignal
}
const windowMs = 2 * 60 * 60_000
const routeRetryWindowMs = 2 * 60 * 60_000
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
  const retry = command(m) === '重试上条'
  if (retry && m.group) return { body: '仅可在原私聊重试，没有发送任何问题。' }
  const saved = memory.routeRetry
  memory.routeRetry = undefined
  if (retry && (!saved || saved.until <= Date.now()))
    return { body: '没有待重试的问题，或已过 2 小时。请重新发送问题和附件。' }
  const prepared = retry ? saved?.prepared : await prepareInbound(m, guard, line.media, memory)
  if (!prepared || !(await current())) return
  if (!retry && (prepared.receivedCount || prepared.failedCount))
    line.health.receive = prepared.downloadFailed
      ? 'failed'
      : prepared.failedCount
        ? 'limited'
        : 'ok'
  if (!prepared.text) return { body: prepared.notice }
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
    hasContext: retry || hasContext(m) || Boolean(prepared.media?.length),
    onRouteUnavailable: () => {
      if (group || signal.aborted) return
      // Only owner-local media references are reusable. Never cache provider
      // callbacks, binary payloads or approval actions for replay.
      const media = prepared.media?.map(({ kind, url, mimeType, filename }) => ({
        kind,
        url,
        mimeType,
        filename,
      }))
      if (media?.some((item) => !/^\/api\/media\/[\w.-]+$/.test(item.url ?? ''))) return
      memory.routeRetry = { until: Date.now() + routeRetryWindowMs, prepared: { ...prepared, media } }
      return true
    },
    title: labels[platform] + (group ? ' · 群聊' : ' · 私聊'),
    group,
    source: { platform, group },
    signal,
    current,
    stopSignal: active.stop.signal,
    onPeer: (peer) => {
      const first = m.media?.[0]?.kind ?? prepared.media?.[0]?.kind
      const kind =
        first === 'image'
          ? '图片'
          : first === 'video'
            ? '视频'
            : first === 'voice' || first === 'audio'
              ? '语音'
              : first
                ? '文件'
                : '文本'
      const action = taskActions.find((verb) => m.text.includes(verb))
      active.task = { uid, peer, message, group, since, kind, action, until: since + 86400000 }
    },
    onSubmitted: () => {
      if (active.task && !signal.aborted && !active.submitted) {
        active.submitted = true
        line.recall.submitted(origin, active.task)
      }
    },
    onPending: (reason) => {
      if (active.submitted && active.task) active.task.pending = reason
    },
    onFiles: (values) => {
      cards = values
    },
    onPreview: preview ? (value) => preview(channelPreview(value)) : undefined,
  })
  if (!(await current())) return
  const task = active.submitted ? active.task : undefined
  // A restart during attachment transfer or while awaiting the final ACK
  // must still restore the pointer written at submission.
  if (task?.pending) {
    line.recall.remember(origin, task)
    const result = await line.recall.read(task)
    if (result?.state === 'completed' && (result.text || result.files?.length)) {
      const delivered = deliverCompletedTask(work, task, result)
      return {
        ...delivered,
        notice: [prepared.notice, delivered.notice].filter(Boolean).join('\n'),
      }
    }
    return { body: taskStatus(result, task.pending, task.number), notice: prepared.notice }
  }
  const output = extractArtifacts(answer, cards, { redactPrivatePaths: group })
  return {
    body: output.text,
    notice: prepared.notice,
    delivery: output.files.length
      ? { files: output.files, peer: active.task?.peer ?? '', since, until: Date.now() + windowMs }
      : undefined,
  }
}

function buildFileDelivery(
  work: Work,
  task: ChatBookmark,
  files: ReturnType<typeof extractArtifacts>['files'],
  completedAt?: number,
  url?: string,
) {
  const archived = work.memory.archive
  const available = Boolean(
    archived && archived.until > Date.now() && work.memory.archivedMessage === task.message,
  )
  const mayDeliver = Boolean(
    task.pending && !available && completedAt && completedAt >= task.since && files.length,
  )
  if (task.pending && files.length && !mayDeliver && !available) {
    work.memory.retry = work.memory.archive = work.memory.archivedMessage = undefined
  }
  const delivery = mayDeliver
    ? { files, peer: task.peer, since: task.since, until: Date.now() + windowMs, notAfter: completedAt }
    : undefined
  const notice =
    !mayDeliver && files.length
      ? `${available ? '需要原件可回复“取回上次文件”，或在从简查看。' : '请在从简原会话查看原件。'}${url ? `\n${url}` : ''}`
      : ''
  return { delivery, notice }
}

function deliverCompletedTask(
  work: Work,
  task: ChatBookmark,
  result: { text?: string; files?: string[]; completedAt?: number; url?: string },
): TurnResult {
  const output = extractArtifacts(result.text ?? '', result.files ?? [], {
    redactPrivatePaths: Boolean(work.message.group),
  })
  if (!output.text && !output.files.length) {
    return {
      body: `任务已结束，请在从简原会话查看完整结果。${result.url ? `\n${result.url}` : ''}`,
    }
  }
  if (task.pending) work.collected = task
  // Files from old, already delivered turns are never blindly re-read by
  // filename. A repeat download must match the original content fingerprint.
  const { delivery, notice } = buildFileDelivery(
    work,
    task,
    output.files,
    result.completedAt,
    result.url,
  )
  return { body: output.text, messageId: task.message, delivery, notice }
}

async function recallResult(work: Work) {
  const task =
    work.resultTask ?? (await work.line.recall.latest(work.origin, Boolean(work.message.group)))
  if (!task) return { body: '暂无可取回的任务，请在从简原会话查看。' }
  const result = await work.line.recall.read(task)
  if (result?.state !== 'completed') return { body: taskStatus(result, task.pending, task.number) }
  return deliverCompletedTask(work, task, result)
}

export async function channelTurn(work: Work) {
  const { message: m, origin, line, active, signal, memory } = work
  const { uid, platform } = line.row()
  const current = active.current
  const cmd = command(m)
  const requested = deliveryCommand(cmd)
  const resend = Boolean(requested)
  const read = cmd === '取结果' || cmd === '查看结果'
  const rest = memory.rest
  const more = (cmd === '继续' && !!rest) || cmd === '继续阅读'
  let delivered = false
  try {
    delivered = await replyTurn(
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
        if (requested) {
          const chosen = requested(memory)
          if (typeof chosen === 'string') return chosen
          delivery = chosen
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
          memory.archive = report.archive
          if (!resend) memory.archivedMessage = report.archive ? messageId : undefined
        }
        return { body, notice }
      },
    )
  } finally {
    if (
      !delivered &&
      active.submitted &&
      active.task &&
      !signal.aborted &&
      (await current().catch(() => false))
    )
      line.recall.undelivered(origin, active.task)
  }
  if (delivered) {
    if (active.submitted && active.task && !active.task.pending && !signal.aborted)
      line.recall.remember(origin, active.task)
    if (work.collected && !signal.aborted) line.recall.collected(origin, work.collected)
    line.health.text = 'ok'
    await line.replied()
  }
}
