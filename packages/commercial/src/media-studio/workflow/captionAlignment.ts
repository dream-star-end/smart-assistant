import { STUDIO_CAPTION_LIMITS } from '@openclaude/protocol/mediaGeneration'
import { HttpError } from '../../http/util.js'
import type { AudioEnvelopeAnalysis } from '../compose/analyze.js'
import type { SubtitleCue } from '../compose/ass.js'
import { readCaptionTrack } from './captionTrack.js'

// The script supplies speaker identities, not a biometric inference. STT supplies
// lexical anchors; the waveform can refine those boundaries but cannot verify words.
type Phrase = { speaker: string; text: string; letters: string[] }
type Target = Phrase & { startSec: number; endSec: number; changed: boolean }
type Boundary = { end: number; start: number; estimated: boolean }
type Input = { phrases: Phrase[]; transcript: SubtitleCue[]; offsetSec: number }
const limits = STUDIO_CAPTION_LIMITS
const round = (sec: number) => Math.round(sec * 1000) / 1000

function invalid(message: string): never {
  throw new HttpError(400, 'STUDIO_CAPTION_ALIGNMENT', message)
}

function letters(text: string) {
  // STT often prints a two-digit age/year count in Arabic numerals.
  const digits = '零一二三四五六七八九'
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\d+/g, (value) => {
      if (!/^[1-9]\d?$/.test(value)) return value
      const n = Number(value)
      return n < 10
        ? digits[n]!
        : `${n < 20 ? '' : digits[Math.floor(n / 10)]}十${n % 10 ? digits[n % 10] : ''}`
    })
  return [...normalized.replace(/[^\p{L}\p{N}]/gu, '')]
}

export function readCaptionAlignment(raw: unknown): Input {
  if (!raw || typeof raw !== 'object') invalid('请提供剧本和识别字幕。')
  const { script, cues, offsetSec = 0 } = raw as Record<string, unknown>
  if (
    typeof script !== 'string' ||
    !script.trim() ||
    script.length > 32000 ||
    script.includes('\0')
  )
    invalid('剧本须为非空文本，最多 32000 字符。')
  if (
    typeof offsetSec !== 'number' ||
    !Number.isFinite(offsetSec) ||
    offsetSec < 0 ||
    offsetSec >= limits.endSec
  )
    invalid('请填写原声在成片中的开始时间（0–600 秒）。')
  const phrases: Phrase[] = []
  for (const [index, row] of script.split(/\r?\n/).entries()) {
    if (!row.trim()) continue
    const match = /^([^:：]{1,40})[:：](.+)$/u.exec(row.trim())
    const speaker = match?.[1]?.trim()
    if (!speaker || !match?.[2]?.trim()) invalid(`剧本第 ${index + 1} 行请用「角色：台词」。`)
    const before = phrases.length
    for (const part of match[2].split(/(?<=[，,。；;！!？?…])(?=[^，,。；;！!？?…])/u)) {
      const text = part.trim()
      if (!text) continue
      if (phrases.length > before && /^[”’」』"')）]+$/u.test(text)) {
        phrases.at(-1)!.text += text
        continue
      }
      const tokens = letters(text)
      if (!tokens.length || [...text].length > limits.chars)
        invalid(`剧本第 ${index + 1} 行存在纯标点或过长的分句，请调整后重试。`)
      phrases.push({ speaker, text, letters: tokens })
    }
    if (before === phrases.length || phrases.length > limits.cues)
      invalid('请提供 1–400 个有效分句。')
  }
  const transcript = readCaptionTrack({ cues }).cues
  // Bound the traceback matrix, even on hostile input.
  if (
    phrases.flatMap((p) => p.letters).length > 3200 ||
    transcript.flatMap((c) => letters(c.text)).length > 3200
  )
    invalid('单次最多对齐 3200 个有效字，请按场次拆开。')
  return { phrases, transcript, offsetSec }
}

// Monotone minimum-edit pairing. Retain the source clock for substitutions;
// omitted words must never shift all later scenes or borrow another speaker's cue.
function targetsFor({ phrases, transcript }: Input): Target[] {
  const script = phrases.flatMap((p) => p.letters)
  const anchors = transcript.flatMap((cue) => {
    const tokens = letters(cue.text)
    if (!tokens.length) return []
    const step = (cue.endSec - cue.startSec) / tokens.length
    return tokens.map((token, i) => ({
      token,
      startSec: cue.startSec + i * step,
      endSec: cue.startSec + (i + 1) * step,
    }))
  })
  const width = anchors.length + 1
  const trace = new Uint8Array((script.length + 1) * width)
  const cost = Uint16Array.from({ length: width }, (_, i) => i)
  for (let i = 1; i <= script.length; i++) {
    let diagonal = cost[0]!
    cost[0] = i
    for (let j = 1; j < width; j++) {
      const pair = diagonal + Number(script[i - 1] !== anchors[j - 1]!.token)
      diagonal = cost[j]!
      const best = Math.min(pair, diagonal + 1, cost[j - 1]! + 1)
      cost[j] = best
      trace[i * width + j] = pair === best ? 0 : diagonal + 1 === best ? 1 : 2
    }
  }
  if (!anchors.length || cost[width - 1]! > Math.max(script.length, anchors.length) * 0.2)
    invalid('剧本和识别字幕差异过大，请核对版本；不会补写未识别的对白。')

  const paired = new Map<number, number>()
  const edits = new Set<number>()
  let i = script.length
  let j = anchors.length
  while (i || j) {
    const path = !i ? 2 : !j ? 1 : trace[i * width + j]
    if (path === 2) {
      edits.add(Math.max(0, i - 1))
      j--
      continue
    }
    i--
    if (path === 1) {
      edits.add(i)
      continue
    }
    paired.set(i, --j)
    if (script[i] !== anchors[j]!.token) edits.add(i)
  }
  let pos = 0
  return phrases.map((phrase, index) => {
    const indices = phrase.letters.map(() => pos++)
    const matches = indices.flatMap((key) => (paired.has(key) ? [anchors[paired.get(key)!]!] : []))
    if (!indices.some((k) => paired.has(k) && anchors[paired.get(k)!]!.token === script[k]))
      invalid(`第 ${index + 1} 句缺少文字锚点，先核对剧本或识别轨。`)
    return {
      ...phrase,
      startSec: matches[0]!.startSec,
      endSec: matches.at(-1)!.endSec,
      changed: indices.some((k) => edits.has(k)),
    }
  })
}

// A pause has two edges. The earlier caption should end *before* the next
// caption appears, rather than displaying one character through the silence.
function alignPauses(targets: Target[], audio: AudioEnvelopeAnalysis): Boundary[] {
  const segments = audio.speechSegments
  const first = segments.find((s) => s.endSec >= targets[0]!.startSec - 1)
  const last = [...segments].reverse().find((s) => s.startSec <= targets.at(-1)!.endSec + 1)
  if (
    !first ||
    !last ||
    first.startSec > targets[0]!.endSec + 1 ||
    last.endSec < targets.at(-1)!.startSec - 1
  )
    invalid('未找到对应对白的发声区间，请使用清晰人声轨。')
  const init = Math.max(first.startSec, targets[0]!.startSec - 1)
  const finish = Math.min(last.endSec, targets.at(-1)!.endSec + 1)
  const layers: Array<Array<Boundary & { score: number; from: number }>> = [
    [{ end: init, start: init, estimated: init > first.startSec, score: 0, from: -1 }],
  ]
  const gaps = segments
    .slice(1)
    .map((s, i) => ({ end: segments[i]!.endSec, start: s.startSec, estimated: false }))
  for (const [index, line] of targets.entries()) {
    const next = targets[index + 1]
    const mid = next ? (line.endSec + next.startSec) / 2 : finish
    const candidates = next
      ? gaps.filter(
          (gap) =>
            Math.abs(gap.end - line.endSec) < 1.6 && Math.abs(gap.start - next.startSec) < 1.6,
        )
      : [{ end: finish, start: finish, estimated: finish < last.endSec }]
    // Never interpolate inside a silence. Contiguous dialogue with no audible
    // break gets an explicitly flagged STT estimate instead of a fictitious pause.
    if (next && segments.some((s) => s.startSec < mid && mid < s.endSec))
      candidates.push({ start: mid, end: mid, estimated: true })
    const previous = layers.at(-1)!
    const layer = candidates
      .map((b) => {
        let score = Number.POSITIVE_INFINITY
        let from = -1
        for (const [k, a] of previous.entries()) {
          const duration = b.end - a.start
          if (duration < 0.08 || !segments.some((s) => s.startSec < b.end && s.endSec > a.start))
            continue
          const expected = line.endSec - line.startSec
          const skew = (a.start - line.startSec) ** 2 + (b.end - line.endSec) ** 2
          const length = Math.abs(Math.log((duration + 0.25) / (expected + 0.25)))
          const cost =
            a.score +
            skew +
            0.65 * length +
            (b.estimated ? (next?.speaker !== line.speaker ? 6 : 3.5) : 0)
          if (cost < score) {
            score = cost
            from = k
          }
        }
        return { ...b, score, from }
      })
      .filter((item) => item.from !== -1)
    if (!layer.length)
      invalid(`第 ${index + 1} 句无法定位到连续人声，未改动字幕。请检查素材与识别版本。`)
    layers.push(layer)
  }
  const path: Boundary[] = []
  let pos = 0
  for (const layer of layers.reverse()) {
    const row = layer[pos]!
    path.push(row)
    pos = row.from
  }
  return path.reverse()
}

export function alignCaptionTrack(input: Input, audio: AudioEnvelopeAnalysis | null) {
  if (!audio || !audio.speechSegments.length) invalid('无可用发声区间，请提供含对白的原声。')
  if (
    input.transcript.at(-1)!.endSec > audio.durationSec + 0.1 ||
    audio.durationSec > limits.endSec
  )
    invalid('音频时长与识别字幕不符，或音频超过 600 秒。')
  const targets = targetsFor(input)
  const cuts = alignPauses(targets, audio)
  const review: Array<{
    index: number
    reasons: string[]
    sourceStartSec: number
    sourceEndSec: number
  }> = []
  const cues = targets.map((line, index) => {
    const a = cuts[index]!
    const b = cuts[index + 1]!
    const reasons = []
    if (line.changed) reasons.push('剧本与转写有差异')
    if (a.estimated || b.estimated) reasons.push('无明确停顿，时间为估计')
    if (Math.max(Math.abs(a.start - line.startSec), Math.abs(b.end - line.endSec)) > 0.4)
      reasons.push('时间偏移超过 0.4 秒')
    if (reasons.length)
      review.push({
        index,
        reasons,
        sourceStartSec: round(line.startSec),
        sourceEndSec: round(line.endSec),
      })
    return {
      speaker: line.speaker,
      text: line.text,
      startSec: round(a.start + input.offsetSec),
      endSec: round(b.end + input.offsetSec),
    }
  })
  return {
    captionTrack: readCaptionTrack({ cues }),
    review,
    method: 'script_stt_waveform' as const,
  }
}
