/**
 * Subtitle files for the compose sandbox (OCV5-588).
 *
 * User text only ever reaches ffmpeg inside this generated ASS file — never in
 * the filter graph. Override tags (`{...}`), escapes (`\`) and control
 * characters are neutralised so a line cannot restyle or reposition itself.
 */

import { STUDIO_CAPTION_LIMITS } from '@openclaude/protocol/mediaGeneration'

export interface SubtitleCue {
  /** Script label retained for editing; never burned into dialogue automatically. */
  speaker?: string
  startSec: number
  endSec: number
  text: string
}

export interface SubtitleStyle {
  sizePct?: number
  position?: 'top' | 'bottom'
  outline?: number
}

const { cues: MAX_CUES, chars: MAX_CUE_CHARS } = STUDIO_CAPTION_LIMITS

export class SubtitleError extends Error {
  readonly code = 'COMPOSE_INVALID'
  constructor(message: string) {
    super(message)
    this.name = 'SubtitleError'
  }
}

/** Neutralise ASS override syntax; keep line breaks as \N. */
export function escapeAssText(text: string): string {
  const clipped = [...text].slice(0, MAX_CUE_CHARS).join('')
  return (
    clipped
      .replace(/\r\n?/g, '\n')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
      .replace(/\\/g, '\\\\')
      .replace(/\{/g, '\\{')
      .replace(/\}/g, '\\}')
      .replace(/\n/g, '\\N')
  )
}

function assTime(sec: number): string {
  const cs = Math.max(0, Math.round(sec * 100))
  const h = Math.floor(cs / 360000)
  const m = Math.floor((cs % 360000) / 6000)
  const s = Math.floor((cs % 6000) / 100)
  const c = cs % 100
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`
}

function srtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000))
  const h = Math.floor(ms / 3600000)
  const m = Math.floor((ms % 3600000) / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`
}

function validate(cues: SubtitleCue[]): SubtitleCue[] {
  if (!Array.isArray(cues) || cues.length > MAX_CUES)
    throw new SubtitleError(`subtitles must have <= ${MAX_CUES} cues`)
  return cues.map((c, i) => {
    if (
      !Number.isFinite(c.startSec) ||
      !Number.isFinite(c.endSec) ||
      c.startSec < 0 ||
      c.endSec <= c.startSec ||
      c.endSec > STUDIO_CAPTION_LIMITS.endSec
    ) {
      throw new SubtitleError(`cue ${i} has an invalid time range`)
    }
    if (typeof c.text !== 'string') throw new SubtitleError(`cue ${i} text must be a string`)
    return c
  })
}

/** Default house style: white text, crisp dark outline, soft shadow, bottom centre, Noto Sans CJK SC. */
export function toAss(
  cues: SubtitleCue[],
  width: number,
  height: number,
  polish?: { title?: string; duration: number; startSec?: number },
  style?: SubtitleStyle,
): string {
  const list = validate(cues)
  const fontSize =
    style?.sizePct !== undefined && Number.isFinite(style.sizePct)
      ? Math.round((height * Math.max(3, Math.min(8, style.sizePct))) / 100)
      : Math.round(
          polish
            ? Math.min(height * 0.067, width * 0.062)
            : Math.min(height * 0.045, width * 0.046),
        )
  const marginV = Math.round(height * (polish ? 0.095 : 0.075))
  const outlineColour = polish ? '&H64000000' : '&H14000000'
  const outline =
    typeof style?.outline === 'number' && Number.isFinite(style.outline)
      ? Math.max(0, Math.min(6, style.outline))
      : 3
  const alignment = style?.position === 'top' ? 8 : 2
  const styleMetrics = polish
    ? `-1,0,0,0,100,100,1,0,1,${outline},2`
    : `-1,0,0,0,100,100,0,0,1,${outline},1`
  const head = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,Noto Sans CJK SC,${fontSize},&H00FFFFFF,&H00FFFFFF,${outlineColour},&H80000000,${styleMetrics},${alignment},60,60,${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]
  const events = list.map(
    (c) =>
      `Dialogue: 0,${assTime(c.startSec)},${assTime(c.endSec)},Default,,0,0,0,,${escapeAssText(c.text)}`,
  )
  if (polish?.title) {
    const chars = Array.from(
      polish.title
        .replace(/[{}\\]/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    const count = width < height ? 18 : 26
    const label = chars.length > count ? `${chars.slice(0, count - 1).join('')}…` : chars.join('')
    const size = Math.round(
      Math.min(
        height * 0.106,
        (width * 0.8) / Math.max(7, Math.min(chars.length, width < height ? 10 : 16)),
      ),
    )
    const y = Math.round(height * 0.114)
    const start = polish.startSec ?? 0
    events.unshift(
      `Dialogue: 1,${assTime(start)},${assTime(start + polish.duration)},Default,,0,0,0,,{\\an8\\fs${size}\\fad(200,280)\\move(${width / 2},${y + 16},${width / 2},${y})}${escapeAssText(label)}`,
    )
  }
  return `${[...head, ...events].join('\n')}\n`
}

export function toSrt(cues: SubtitleCue[]): string {
  const list = validate(cues)
  return list
    .map((c, i) => {
      const text = [...c.text]
        .slice(0, MAX_CUE_CHARS)
        .join('')
        // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
        .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
        .replace(/\n{2,}/g, '\n')
      return `${i + 1}\n${srtTime(c.startSec)} --> ${srtTime(c.endSec)}\n${text}\n`
    })
    .join('\n')
}
