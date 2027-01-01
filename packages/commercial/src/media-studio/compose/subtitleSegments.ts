import type { SubtitleCue } from './ass.js'

export const TRANSCRIPT_CLAUSE_CHARS = 18

const words = new Intl.Segmenter('zh-Hans', { granularity: 'word' })
// Keep model names, grouped decimals and their units whole even when ICU reports
// separate tokens (e.g. "omni-1.2-flash", "1,200.5 微米", "30颗").
const unit =
  /[万亿]?(?:千米|公里|厘米|毫米|微米|纳米|米|公斤|千克|毫克|克|毫升|升|毫秒|秒|分钟|小时|摄氏度|度|颗|滴|个|倍|次|年|月|天|元)|[%％℃‰]|°[CF]?|(?:[kcmμµn]?m|kg|mg|g|ml|ms|s|[kmg]?hz)\b/iu
const identifier = /[+-]?[A-Za-z0-9]+(?:(?:[._'-]|(?<=\d)[,:](?=\d))[A-Za-z0-9]+)*/u
const technicalWord = new RegExp(
  String.raw`${identifier.source}(?:(?<=\d)[ \t]*(?:${unit.source}))?`,
  'giu',
)
const startsWithUnit = new RegExp(`^(?:${unit.source})`, 'iu')

function wordAtoms(text: string): string[] {
  const atoms: string[] = []
  function append(piece: string) {
    const last = atoms.length - 1
    if (
      last >= 0 &&
      (/^[\s，。！？；：、…,.!?;:”’」』）》"']/u.test(piece) || /[“‘「『（《]$/u.test(atoms[last]!))
    ) {
      atoms[last] += piece
    } else {
      atoms.push(piece)
    }
  }
  let from = 0
  for (const m of text.matchAll(technicalWord)) {
    for (const { segment } of words.segment(text.slice(from, m.index))) append(segment)
    append(m[0])
    from = m.index! + m[0].length
  }
  for (const { segment } of words.segment(text.slice(from))) append(segment)
  return atoms
}

// Minimize uneven line lengths at word boundaries. Only look ahead one display
// line. A single intact word may exceed the target; bound pathological long runs.
function splitRun(text: string, limit: number): string[] {
  if ([...text].length <= limit) return [text]
  const atoms = wordAtoms(text).flatMap((s) => ([...s].length > limit + 8 ? [...s] : [s]))
  const widths = atoms.map((s) => [...s].length)
  const cost = new Array<number>(atoms.length + 1).fill(Number.POSITIVE_INFINITY)
  const next: number[] = []
  cost[atoms.length] = 0
  for (let i = atoms.length - 1; i >= 0; i--) {
    let width = 0
    for (let j = i; j < atoms.length; j++) {
      width += widths[j]!
      if (j > i && width > limit) break
      const score = (limit - width) ** 2 + cost[j + 1]!
      if (score < cost[i]!) {
        cost[i] = score
        next[i] = j + 1
      }
    }
  }
  const out: string[] = []
  for (let i = 0; i < atoms.length; i = next[i]!) out.push(atoms.slice(i, next[i]).join(''))
  return out
}

export function splitSubtitleSegments(text: string, limit: number): string[] {
  const boundary =
    /(?:[，。！？；：、…!?;]+|(?:(?<!\d)[.,:]|(?<=\d)[.,:](?!\d))+)[”’」』）》"']*\s*/gu
  const parts: string[] = []
  let start = 0
  for (const m of text.matchAll(boundary)) {
    if (m.index === 0) continue
    const end = m.index! + m[0].length
    parts.push(text.slice(start, end))
    start = end
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts.flatMap((part) => splitRun(part, limit))
}

// Only for contiguous STT output, never manual captions. A provider can put a
// timestamp in the middle of a word. Keep both time ranges; move the text break
// to a nearby pause or the closest word edge, leaving valid boundaries alone.
export function repairTranscriptBoundaries(cues: readonly SubtitleCue[]): SubtitleCue[] {
  const out = cues.slice()
  for (let i = 1; i < out.length; i++) {
    const left = out[i - 1]!
    const right = out[i]!
    if (
      left.endSec !== right.startSec ||
      left.text.length > TRANSCRIPT_CLAUSE_CHARS ||
      right.text.length > TRANSCRIPT_CLAUSE_CHARS ||
      /[\r\n]/.test(left.text + right.text)
    )
      continue
    const insideWord = /\p{Script=Han}$/u.test(left.text) && /^\p{Script=Han}/u.test(right.text)
    const insideValue =
      (/\d$/.test(left.text) &&
        (/^[.,:]?\d/.test(right.text) || startsWithUnit.test(right.text))) ||
      (/\d[.,:]$/.test(left.text) && /^\d/.test(right.text))
    if (!insideWord && !insideValue) continue
    const text = left.text + right.text
    const cut = left.text.length
    let at = 0
    let best = cut
    let minScore = Number.POSITIVE_INFINITY
    for (const atom of wordAtoms(text)) {
      at += atom.length
      if (at === cut) {
        best = cut
        break
      }
      const distance = Math.abs(at - cut)
      if (distance > 4 || at < 2 || text.length - at < 2) continue
      const pause = /[，。！？；：、…,.!?;:]$/u.test(atom)
      const score = distance + (pause ? 0 : 4) + (/^[的了着]/u.test(text.slice(at)) ? 2 : 0)
      if (score < minScore) {
        best = at
        minScore = score
      }
    }
    if (best === cut) continue
    out[i - 1] = { ...left, text: text.slice(0, best) }
    out[i] = { ...right, text: text.slice(best) }
  }
  return out
}
