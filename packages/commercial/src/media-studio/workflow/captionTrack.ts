import { STUDIO_CAPTION_LIMITS } from '@openclaude/protocol/mediaGeneration'
import { HttpError } from '../../http/util.js'
import type { SubtitleCue, SubtitleStyle } from '../compose/ass.js'

/** An explicit, film-time replacement. Absence means follow the connected STT sources. */
export interface CaptionTrack {
  cues: SubtitleCue[]
  style?: SubtitleStyle
}

function invalid(message: string): never {
  throw new HttpError(400, 'INVALID_PATCH', message)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function readCaptionTrack(value: unknown): CaptionTrack {
  if (
    !record(value) ||
    !Array.isArray(value.cues) ||
    !value.cues.length ||
    value.cues.length > STUDIO_CAPTION_LIMITS.cues
  )
    invalid('手工字幕须含 1–400 条；如需自动字幕，请移除手工字幕轨。')

  // Do not sort, truncate, or silently rewrite an editor's timing. ASS has a 10ms clock.
  let lastEnd = 0
  const cues = value.cues.map((row: unknown, i: number) => {
    if (!record(row)) invalid(`第 ${i + 1} 条字幕格式错误。`)
    const { startSec, endSec, text } = row
    if (
      typeof startSec !== 'number' ||
      typeof endSec !== 'number' ||
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      startSec < lastEnd ||
      endSec > STUDIO_CAPTION_LIMITS.endSec ||
      Math.round(endSec * 100) <= Math.round(startSec * 100)
    )
      invalid(`第 ${i + 1} 条字幕时间无效。请按顺序填写 0–600 秒内不重叠的起止时间。`)
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      [...text].length > STUDIO_CAPTION_LIMITS.chars ||
      text.includes('\0')
    )
      invalid(`第 ${i + 1} 条字幕须为 1–200 个字符。`)
    const speaker = row.speaker
    if (
      speaker !== undefined &&
      (typeof speaker !== 'string' ||
        !speaker.trim() ||
        speaker.length > 40 ||
        /[\0\r\n]/.test(speaker))
    )
      invalid(`第 ${i + 1} 条字幕角色须为 1–40 个字符。`)
    lastEnd = endSec
    return {
      ...(speaker ? { speaker: speaker.trim() } : {}),
      startSec,
      endSec,
      text: text.trim().replace(/\r\n?/g, '\n'),
    }
  })

  if (value.style === undefined) return { cues }
  if (!record(value.style)) invalid('字幕样式格式错误。')
  const { sizePct, position, outline } = value.style
  const style: SubtitleStyle = {}
  if (sizePct !== undefined) {
    if (typeof sizePct !== 'number' || !Number.isFinite(sizePct) || sizePct < 3 || sizePct > 8)
      invalid('字幕字号须为画高的 3%–8%。')
    style.sizePct = sizePct
  }
  if (position !== undefined) {
    if (position !== 'top' && position !== 'bottom') invalid('字幕只能设在顶部或底部。')
    style.position = position
  }
  if (outline !== undefined) {
    if (typeof outline !== 'number' || !Number.isFinite(outline) || outline < 0 || outline > 6)
      invalid('字幕描边须在 0–6 之间。')
    style.outline = outline
  }
  return { cues, style }
}
