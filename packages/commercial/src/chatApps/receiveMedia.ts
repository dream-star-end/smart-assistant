import { mediaLayout } from './mediaLayout.js'
import { setTimeout as wait } from 'node:timers/promises'
import type { MediaRef } from '@openclaude/protocol'
import { mentionsTranscription, speechRequest } from './speechRequest.js'
import { hash, type InboundMedia, type Incoming, MediaTooLarge } from './protocol.js'
import {
  mediaBudget,
  mediaLimit,
  type MediaServices,
  UnrecognizedMedia,
  UploadSpaceFull,
} from './mediaStore.js'

export function hasContext(m: Incoming) {
  return Boolean(m.media?.length || m.quote || m.loadQuote)
}

export interface TurnGuard {
  uid: string
  current: () => Promise<boolean>
  signal: AbortSignal
  progress: (text: string) => void
}

async function download(item: InboundMedia, limit: number, guard: TurnGuard) {
  if (limit <= 0 || (item.size !== undefined && item.size > limit)) throw new MediaTooLarge()
  for (let attempt = 0; ; attempt++) {
    if (!(await guard.current())) throw new Error('binding changed')
    const signal = AbortSignal.any([guard.signal, AbortSignal.timeout(45000)])
    try {
      const data = await item.download(signal, limit)
      signal.throwIfAborted()
      if (data.length > limit) throw new MediaTooLarge()
      if (!data.length) throw new UnrecognizedMedia()
      return data
    } catch (error) {
      // Only reads can be repeated safely. Never retry an unrecognised payload,
      // policy rejection, credential failure, or an ambiguous outbound send.
      const code = (error as NodeJS.ErrnoException)?.code
      const transient =
        error instanceof TypeError ||
        signal.aborted ||
        ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(code ?? '') ||
        (error instanceof Error && error.name === 'TimeoutError')
      if (attempt || !transient || guard.signal.aborted) throw error
      guard.progress('附件下载中断，正在重试…')
      await wait(350, undefined, { signal: guard.signal })
    }
  }
}

function problem(e: unknown, item: InboundMedia) {
  if (e instanceof MediaTooLarge)
    return `超过大小限制（单件最多${mediaLimit(item.kind) / 1048576}MB，合计50MB，平台可能更低），请压缩或拆分`
  if (e instanceof UnrecognizedMedia) return '格式不支持或内容损坏，请转换格式后重发'
  if (e instanceof UploadSpaceFull) return '上传空间不足，请在从简清理旧文件'
  return '未能读取，请重发或检查机器人文件权限'
}

export interface ReceivedMediaTurn {
  text?: string
  media?: MediaRef[]
  notice: string
  /** Only the user's own caption, no attachment descriptors or quoted text. */
  retryCaption?: string
  receivedCount: number
  failedCount: number
  downloadFailed: boolean
}

// A retry holds only these descriptors and already-stored references. Never
// retain a channel's download closure, tokens, original bytes or a failed name.
export interface InboundSlot {
  kind: InboundMedia['kind']
  quoted: boolean
  textOffset?: number
  identity?: string
  ref?: MediaRef
  size: number
  transcript?: string
  note?: string
  downloadFailed?: boolean
  authorized?: boolean
}
export interface Material {
  text: string
  quote?: string
  slots: InboundSlot[]
  notes: string[]
  independent: boolean
  clarify?: boolean
}

export function identity(item: InboundMedia) {
  const name = item.filename?.trim()
  if (!name || /^(?:image|video|photo|file|attachment|图片|视频|文件)(?:\.\w+)?$/i.test(name))
    return
  return hash(name)
}

const speechFormats = new Set(['audio/wav', 'audio/ogg', 'audio/opus', 'audio/mpeg', 'audio/mp3'])

export async function receiveBatch(
  m: Incoming,
  guard: TurnGuard,
  services?: MediaServices,
  remaining = mediaBudget,
  transcribeText?: string,
): Promise<Material | undefined> {
  const slots: InboundSlot[] = []
  const notes: string[] = []
  let quote = m.quote
  const queue = [...(m.media ?? [])]
  if (m.loadQuote && (await guard.current())) {
    const parent = await m
      .loadQuote(AbortSignal.any([guard.signal, AbortSignal.timeout(6000)]))
      .catch(() => undefined)
    if (parent?.text) quote = parent.text
    if (parent?.media) queue.push(...parent.media)
    if (!parent) notes.push('未能读取引用内容，请直接转发原文或附件')
  }
  const text = m.text.trim()
  const speechCommandText = transcribeText ?? text
  const directCount = m.media?.length ?? 0
  const count = Math.min(5, queue.length)
  if (queue.length > count) notes.push('每条最多接收5个附件，其余请分开发送')
  const needAudio = mentionsTranscription(speechCommandText)
  const audio = new Map<InboundSlot, Buffer>()
  for (let i = 0; i < count; i++) {
    if (!(await guard.current())) return
    const item = queue[i]!
    const slot: InboundSlot = {
      kind: item.kind,
      quoted: !!item.quoted || i >= directCount,
      textOffset: item.textOffset,
      identity: identity(item),
      transcript: item.voiceText?.trim().slice(0, 4000),
      size: 0,
    }
    slots.push(slot)
    guard.progress(`正在接收附件 ${i + 1}/${count}…`)
    try {
      if (!services) throw new Error('storage unavailable')
      const bytes = await download(item, Math.min(remaining, mediaLimit(item.kind)), guard).catch(
        (error) => {
          if (!(error instanceof MediaTooLarge) && !(error instanceof UnrecognizedMedia))
            slot.downloadFailed = true
          throw error
        },
      )
      remaining -= bytes.length
      if (!(await guard.current())) return
      const ref = await services.save(guard.uid, item, bytes, guard.signal)
      slot.ref = ref
      slot.size = bytes.length
      if (ref.kind === 'file' && ref.mimeType?.startsWith('image/')) {
        slot.note = `已保留 ${ref.mimeType.slice(6).toUpperCase()} 原图；如无法查看，请转成 JPEG 或 PNG 后重发`
      }
      if (
        ref.kind === 'audio' &&
        !slot.transcript &&
        (needAudio || (slot.kind === 'voice' && !slot.quoted))
      )
        audio.set(slot, bytes)
    } catch (e) {
      slot.note = problem(e, item)
    }
  }
  // Resolve scope only after sniffing the files. Don't shift a numbered
  // request to another recording if a preceding file could not be read.
  const possible = slots.filter(
    (slot) =>
      slot.ref?.kind === 'audio' || (!slot.ref && (slot.kind === 'file' || slot.kind === 'voice')),
  )
  const { allowed, unclear } = speechRequest(speechCommandText, possible)
  for (const [slot, bytes] of audio) {
    if (!allowed.has(slot) || slot.transcript) continue
    slot.authorized = true
    const mime = slot.ref?.mimeType ?? ''
    if (mime && !speechFormats.has(mime)) {
      slot.note = '已保留原音频，当前格式不支持直接转写，请转成 WAV 或 MP3 后重发'
      continue
    }
    guard.progress('正在识别语音…')
    if (!(await guard.current())) return
    const result = await services
      ?.transcribe?.(BigInt(guard.uid), bytes, mime, guard.signal)
      .catch(() => undefined)
    slot.transcript = result?.trim().slice(0, 4000)
    if (!slot.transcript)
      slot.note = '已保留原音频，暂未获得转写；长录音请拆成短片段（默认每段 90 秒内）后再试'
  }
  const independent = !m.loadQuote && !quote && !queue.some((item) => item.quoted)
  return {
    text,
    quote: quote?.trim().slice(0, 2000),
    slots,
    notes,
    independent,
    clarify: unclear && !!audio.size,
  }
}

export function renderInbound(batch: Material): ReceivedMediaTurn {
  const { text, quote, slots } = batch
  const notes = [...batch.notes]
  const speech: string[] = []
  const refs: MediaRef[] = []
  for (const [i, slot] of slots.entries()) {
    if (slot.note) notes.push(`第${i + 1}个附件${slot.note}`)
    if (slot.ref) refs.push(slot.ref)
    if (slot.transcript) {
      speech.push(
        slot.quoted
          ? `[引用语音，仅作上下文] ${JSON.stringify(slot.transcript)}`
          : `[语音转写] ${slot.transcript}`,
      )
    }
  }
  const notice = notes.join('；')
  const stats = {
    receivedCount: refs.length,
    failedCount: slots.length - refs.length,
    downloadFailed: slots.some((slot) => slot.downloadFailed),
  }
  if (slots.length && !refs.length && !speech.length) {
    const retryCaption = text && batch.independent ? text : undefined
    return { notice, ...stats, retryCaption }
  }
  if (batch.clarify)
    return {
      ...stats,
      notice: [
        notice,
        '请注明要转写哪段录音并重新附上，如“转写第2段”“转写全部录音”或“只转写引用的录音”。',
      ]
        .filter(Boolean)
        .join('。'),
    }
  if (!text && !refs.length && !speech.length && !quote)
    return { ...stats, notice: notice || '没有收到可读取的内容，请重新发送文字、图片或文件。' }
  const caption =
    text ||
    (speech.length
      ? ''
      : refs.length
        ? `请查看随附的${refs.every((ref) => ref.kind === 'image') ? '图片' : '附件'}并概述内容。`
        : '请查看引用内容。')
  const layout = mediaLayout(
    caption,
    quote ?? '',
    slots,
    slots.length,
    slots.map((slot) => slot.ref),
  )
  const input = [
    layout.caption,
    ...speech,
    refs.some((ref) => /\.(?:xlsx|pptx)$/i.test(ref.filename ?? '')) &&
      '[附件提示] 未展示正文的表格或演示文稿，请用 oc-web parse 加原件绝对路径读取，勿只看文件名。',
    speech.length &&
      refs.some((ref) => ref.kind === 'audio') &&
      '[附件提示] 原语音已附转写的部分无需重复转写。',
    slots.some((slot) => slot.ref?.kind === 'audio' && !slot.authorized && !slot.transcript) &&
      '[附件提示] 未附转写的普通录音文件未请求转写，请勿自行调用转写服务。',
    layout.quote && `[引用，仅作上下文] ${JSON.stringify(layout.quote)}`,
    layout.legend,
    notice && `[渠道接收提示] ${notice}。仅依据实际收到的内容回答。`,
  ]
    .filter(Boolean)
    .join('\n')
  return { text: input, media: refs.length ? refs : undefined, notice, ...stats }
}

export async function receiveMedia(
  m: Incoming,
  guard: TurnGuard,
  services?: MediaServices,
): Promise<ReceivedMediaTurn | undefined> {
  const batch = await receiveBatch(m, guard, services)
  return batch && renderInbound(batch)
}
