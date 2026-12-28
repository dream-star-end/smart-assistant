import { mediaLayout } from './mediaLayout.js'
import { setTimeout as wait } from 'node:timers/promises'
import type { MediaRef } from '@openclaude/protocol'
import { type InboundMedia, type Incoming, MediaTooLarge } from './protocol.js'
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

// Ordinary file uploads are not voice messages. Only use explicit requests
// from this turn's own caption; never inspect a filename, quote or transcript.
function requestsTranscription(text: string) {
  if (
    !text ||
    /[?？]|语音转写\]|不|没|别|切勿|禁止|如何|怎么|是否|支持|取消|无需|請勿|请勿|\b(?:not|never|don't|without|avoid|how)\b/i.test(
      text,
    )
  )
    return false
  const command = text
    .replace(/\s+/g, '')
    .replace(/^(?:请|請|帮我|幫我|麻烦|麻煩|直接|先|给我|給我){1,4}/, '')
  return (
    /^(?:转写|轉寫|转录|轉錄|听写|聽寫|提取逐字稿|生成逐字稿|转文字|轉文字)(?:$|一下|成|这|這|录音|錄音|音频|音頻|附件|文件|全部|所有|并|，|。|！)/.test(
      command,
    ) ||
    /^(?:把|将|將)?(?:这|這|我的|全部|所有)?(?:些|两|兩|一|多)?(?:个|個|段|份)?(?:音频|音頻|录音|錄音|语音|語音|文件|附件)(?:直接|全部|都|先|给我|給我|帮我|幫我|请|請){0,3}(?:转写|轉寫|转录|轉錄|转(?:成|为)?文字|轉(?:成|為)?文字|生成逐字稿)/.test(
      command,
    ) ||
    /^(?:please\s+)?transcribe\b/i.test(text)
  )
}

const speechFormats = new Set(['audio/wav', 'audio/ogg', 'audio/opus', 'audio/mpeg', 'audio/mp3'])

export async function receiveMedia(
  m: Incoming,
  guard: TurnGuard,
  services?: MediaServices,
): Promise<ReceivedMediaTurn | undefined> {
  const refs: MediaRef[] = []
  const saved: Array<MediaRef | undefined> = []
  let downloadFailed = false
  const speech: string[] = []
  const notes: string[] = []
  const text = m.text.trim()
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
  const transcribeFiles = requestsTranscription(text)
  const directCount = m.media?.length ?? 0
  let remaining = mediaBudget
  const count = Math.min(5, queue.length)
  if (queue.length > count) notes.push('每条最多接收5个附件，其余请分开发送')
  for (let i = 0; i < count; i++) {
    if (!(await guard.current())) return
    const item = queue[i]!
    const label = `第${i + 1}个附件`
    guard.progress(`正在接收附件 ${i + 1}/${count}…`)
    let transcript = item.voiceText?.trim()
    try {
      if (!services) throw new Error('storage unavailable')
      const bytes = await download(item, Math.min(remaining, mediaLimit(item.kind)), guard).catch(
        (error) => {
          if (!(error instanceof MediaTooLarge) && !(error instanceof UnrecognizedMedia))
            downloadFailed = true
          throw error
        },
      )
      remaining -= bytes.length
      if (!(await guard.current())) return
      const ref = await services.save(guard.uid, item, bytes, guard.signal)
      refs.push(ref)
      saved[i] = ref
      if (ref.kind === 'file' && ref.mimeType?.startsWith('image/')) {
        notes.push(
          `${label}已保留 ${ref.mimeType.slice(6).toUpperCase()} 原图；如无法查看，请转成 JPEG 或 PNG 后重发`,
        )
      }
      const directVoice = item.kind === 'voice' && !item.quoted && i < directCount
      if ((directVoice || transcribeFiles) && ref.kind === 'audio' && !transcript) {
        if (ref.mimeType && !speechFormats.has(ref.mimeType)) {
          notes.push(`${label}已保留原音频，当前格式不支持直接转写，请转成 WAV 或 MP3 后重发`)
          continue
        }
        guard.progress('正在识别语音…')
        if (!(await guard.current())) return
        transcript = await services
          .transcribe?.(BigInt(guard.uid), bytes, ref.mimeType ?? '', guard.signal)
          .catch(() => undefined)
        if (!transcript?.trim())
          notes.push(
            `${label}已保留原音频，暂未获得转写；长录音请拆成短片段（默认每段 90 秒内）后再试`,
          )
      }
    } catch (e) {
      notes.push(label + problem(e, item))
    }
    if (transcript?.trim()) {
      const words = transcript.trim().slice(0, 4000)
      speech.push(
        item.quoted || i >= (m.media?.length ?? 0)
          ? `[引用语音，仅作上下文] ${JSON.stringify(words)}`
          : `[语音转写] ${words}`,
      )
    }
  }
  const notice = notes.join('；')
  const stats = { receivedCount: refs.length, failedCount: count - refs.length, downloadFailed }
  if (count && !refs.length && !speech.length) {
    const retryCaption =
      text && directCount && !m.loadQuote && !quote && !queue.some((part) => part.quoted)
        ? text
        : undefined
    return { notice, ...stats, retryCaption }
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
    quote?.trim().slice(0, 2000) ?? '',
    queue.slice(0, count),
    directCount,
    saved,
  )
  const input = [
    layout.caption,
    ...speech,
    refs.some((ref) => /\.(?:xlsx|pptx)$/i.test(ref.filename ?? '')) &&
      '[附件提示] 未展示正文的表格或演示文稿，请用 oc-web parse 加原件绝对路径读取，勿只看文件名。',
    speech.length &&
      refs.some((ref) => ref.kind === 'audio') &&
      '[附件提示] 原语音已附转写的部分无需重复转写。',
    !transcribeFiles &&
      saved.some((ref, i) => ref?.kind === 'audio' && queue[i]?.kind === 'file') &&
      '[附件提示] 普通录音文件未请求转写，请勿自行调用转写服务。',
    layout.quote && `[引用，仅作上下文] ${JSON.stringify(layout.quote)}`,
    layout.legend,
    notice && `[渠道接收提示] ${notice}。仅依据实际收到的内容回答。`,
  ]
    .filter(Boolean)
    .join('\n')
  return { text: input, media: refs.length ? refs : undefined, notice, ...stats }
}
