import { setImmediate as yieldTurn } from 'node:timers/promises'
import { readFilmPlan } from '../orchestrator/filmPlan.js'
import type { SubtitleCue } from './ass.js'

export type Score = 'warm' | 'bright' | 'night'
export type Finish = {
  title?: string
  plain?: boolean
  score?: Score
  endingSec?: number
  strictTargetSec?: number
  silent?: boolean
  ambientRequested?: boolean
  noMusic?: boolean
  noVoice?: boolean
}

// Only opt-in projects. Never turn a creative tool/API quota into an implicit background job.
export function finishFor(settings: Record<string, unknown>, brief = ''): Finish | undefined {
  const plan = readFilmPlan(settings)
  const polish = settings.finishMode === 'auto' || settings.finishMode === 'titles'
  if (!polish && !plan) return undefined
  const raw = typeof settings.filmTitle === 'string' ? settings.filmTitle.trim() : ''
  const title =
    raw &&
    !/(?:无|不要|不加|禁用|去掉|不需要|不显示)(?:任何)?(?:标题|片头|文字|字幕)|no (?:titles?|text)/i.test(
      brief,
    )
      ? raw
      : undefined
  const lockedEnd = plan?.titlePlacement === 'end'
  const finish: Finish = {
    title: lockedEnd ? raw : !polish || plan?.titlePlacement === 'none' ? undefined : title,
    ...(!polish ? { plain: true } : {}),
    ...(lockedEnd ? { endingSec: plan.titleDurationSec } : {}),
    ...(plan?.strictDuration ? { strictTargetSec: plan.targetSec } : {}),
    ...(plan?.silent ? { silent: true } : {}),
    ...(plan?.noVoice ? { noVoice: true } : {}),
    ...(plan?.noMusic ? { noMusic: true } : {}),
    ...(plan?.ambientRequested ? { ambientRequested: true } : {}),
  }
  const music = settings.music as { mood?: unknown } | null
  const mood = typeof music?.mood === 'string' ? music.mood.trim() : ''
  const mute =
    /(?:无|禁用|不要|不加|去掉|不用|不需要|关闭|禁止|不配)(?:任何|背景|自动|加|使用)*(?:配乐|音乐|BGM|乐)|静音|仅旁白|纯旁白|no (?:background )?music|without music/i
  if (
    settings.finishMode !== 'auto' ||
    plan?.noMusic ||
    !mood ||
    settings.musicTakeId ||
    mute.test(brief) ||
    mute.test(mood)
  )
    return finish
  const score = /轻快|欢|明快|活泼|bright|happy|playful/i.test(mood)
    ? 'bright'
    : /夜|忧|悬|深沉|伤感|dark|night|sad/i.test(mood)
      ? 'night'
      : 'warm'
  return { ...finish, score }
}

// Split narration at clause boundaries, not arbitrary UTF-16 offsets. Preserve source
// text (including punctuation) and keep manually timed caption layers untouched.
function splitClauses(text: string): string[] {
  const boundary = /(?:[，。！？；、!?;]+|(?:(?<!\d)[.,]|(?<=\d)[.,](?!\d))+)[”’」』）》"']*\s*/gu
  const parts: string[] = []
  let start = 0
  for (const m of text.matchAll(boundary)) {
    const end = m.index! + m[0].length
    if (parts.length === 0 && start === m.index!) continue
    parts.push(text.slice(start, end))
    start = end
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts.length ? parts : [text]
}

function splitLongPhrase(segment: string, limit: number): string[] {
  if ([...segment].length <= limit) return [segment]
  const rawAtoms = segment.match(
    /[A-Za-z0-9]+(?:[._'-][A-Za-z0-9]+)*\s*|[^\sA-Za-z0-9]\s*|\s+/gu,
  ) ?? [...segment]
  const atoms: string[] = []
  for (const a of rawAtoms) {
    if ([...a].length <= limit) atoms.push(a)
    else atoms.push(...[...a])
  }
  let remLen = atoms.reduce((sum, a) => sum + [...a].length, 0)
  const out: string[] = []
  let cur = ''
  let curLen = 0
  for (const a of atoms) {
    const aLen = [...a].length
    const remGroups = Math.max(1, Math.ceil((remLen + curLen) / limit))
    const ideal = Math.min(limit, Math.ceil((remLen + curLen) / remGroups))
    if (curLen > 0 && curLen + aLen > limit) {
      out.push(cur)
      cur = a
      curLen = aLen
    } else if (curLen >= ideal && curLen + aLen > ideal && remLen <= (remGroups - 1) * limit) {
      out.push(cur)
      cur = a
      curLen = aLen
    } else {
      cur += a
      curLen += aLen
    }
    remLen -= aLen
  }
  if (cur) out.push(cur)
  return out
}

export function phrases(cue: SubtitleCue, limit: number): SubtitleCue[] {
  const span = cue.endSec - cue.startSec
  const totalLen = [...cue.text].length
  if (limit <= 0 || totalLen <= limit || !Number.isFinite(span) || span < 0.8) return [cue]

  const segments = splitClauses(cue.text).flatMap((part) => splitLongPhrase(part, limit))
  const chunks: string[] = []
  for (const part of segments) {
    const last = chunks.length - 1
    if (last >= 0 && [...chunks[last]!].length + [...part].length <= limit) {
      chunks[last] += part
    } else {
      chunks.push(part)
    }
  }
  if (chunks.length <= 1) return [cue]

  const maxMerged = Math.min(200, Math.max(limit * 2, limit + 8))
  while (chunks.length > 1) {
    const totalW = chunks.reduce((sum, t) => sum + Math.max(1, [...t].length), 0)
    let pick = -1
    let pickDur = Number.POSITIVE_INFINITY
    let pickTarget = -1
    for (let i = 0; i < chunks.length; i++) {
      const curLen = [...chunks[i]!].length
      const dur = (span * Math.max(1, curLen)) / totalW
      if (dur >= 0.65) continue
      const leftOk =
        i > 0 &&
        [...chunks[i - 1]!].length + curLen <= maxMerged &&
        chunks[i - 1]!.length + chunks[i]!.length <= 200
      const rightOk =
        i + 1 < chunks.length &&
        [...chunks[i + 1]!].length + curLen <= maxMerged &&
        chunks[i]!.length + chunks[i + 1]!.length <= 200
      if (!leftOk && !rightOk) continue
      let target: number
      if (leftOk && rightOk) {
        target = [...chunks[i - 1]!].length <= [...chunks[i + 1]!].length ? i - 1 : i + 1
      } else {
        target = leftOk ? i - 1 : i + 1
      }
      if (dur < pickDur) {
        pick = i
        pickDur = dur
        pickTarget = target
      }
    }
    if (pick === -1) break
    if (pickTarget < pick) {
      chunks[pickTarget] = chunks[pickTarget]! + chunks[pick]!
      chunks.splice(pick, 1)
    } else {
      chunks[pick] = chunks[pick]! + chunks[pickTarget]!
      chunks.splice(pickTarget, 1)
    }
  }

  if (chunks.length <= 1) return [cue]
  let cursor = cue.startSec
  const finalTotal = chunks.reduce((sum, t) => sum + [...t].length, 0)
  return chunks.map((text, i) => {
    const startSec = cursor
    cursor = i === chunks.length - 1 ? cue.endSec : cursor + (span * [...text].length) / finalTotal
    return { text, startSec, endSec: cursor }
  })
}

export const SCORE_SECONDS = 32
// Original, deterministic electric-piano motif. Render one bounded loop per job,
// not one buffer per second of film. No external samples, network or paid calls.
export async function makeScore(style: Score) {
  const rate = 24000
  const samples = rate * SCORE_SECONDS
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples * 2, 40)
  const chords =
    style === 'night'
      ? [
          [47, 54, 62, 66],
          [43, 50, 59, 62],
          [40, 47, 55, 62],
          [45, 52, 59, 64],
        ]
      : [
          [50, 57, 62, 66],
          [43, 50, 59, 62],
          [47, 54, 62, 66],
          [45, 52, 59, 64],
        ]
  const beat = style === 'bright' ? 0.5 : 1
  const phrase = [1, 2, 3, 2, 1, 3, 2, 1]
  const tau = (2 * Math.PI) / rate
  for (let bar = 0; bar < 8; bar++) {
    const notes = chords[bar % 4]!
    const tones = notes.map((m) => tau * 440 * 2 ** ((m - 69) / 12))
    for (let i = 0; i < rate * 4; i++) {
      if (i % 12000 === 0) await yieldTurn()
      const sec = i / rate
      const pulse = sec % beat
      const step = Math.floor(sec / beat)
      const a =
        tones[phrase[(bar * 3 + step) % phrase.length]!]! * rate * pulse * (bar % 3 === 1 ? 1 : 2)
      const bell = Math.sin(a) + 0.17 * Math.sin(2.001 * a)
      const pluck =
        bell *
        Math.exp(-3.8 * pulse) *
        (1 - Math.exp(-60 * pulse)) *
        Math.min(1, (beat - pulse) * 12)
      const pad =
        (Math.sin(tones[0]! * i) + 0.6 * Math.sin(tones[1]! * i) + 0.42 * Math.sin(tones[2]! * i)) *
        Math.sin((Math.PI * sec) / 4)
      wav.writeInt16LE(Math.round(3500 * pad + 5200 * pluck), 44 + (bar * 4 * rate + i) * 2)
    }
  }
  return wav
}
