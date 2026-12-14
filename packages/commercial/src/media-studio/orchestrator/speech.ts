import { setImmediate } from 'node:timers/promises'
import { audioOutput, pcmWave } from './creativeRunner.js'

// Prefer paragraphs/sentences, keep repeated phrases and punctuation. Each request
// spends a quota unit, so a run of tiny lines must not amplify into tiny calls.
export function speechParts(text: string) {
  const parts: string[] = []
  let rest = text
  while (rest.length > 480) {
    const window = rest.slice(359, 480)
    const end = Math.max(...Array.from(window.matchAll(/[。！？.!?；;\n]/g), (m) => 360 + m.index!))
    const phrase = Math.max(...Array.from(window.matchAll(/[，、,:：\s]/g), (m) => 360 + m.index!))
    const cut = end > 0 ? end : phrase > 0 ? phrase : /[\uD800-\uDBFF]/.test(rest[479]!) ? 479 : 480
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  parts.push(rest)
  return parts.map((p) => p.trim()).filter(Boolean)
}

// Keep the exact sample clock. Reject corrupt, compressed, stereo or resampled
// segments rather than concatenating headers or producing a partial take.
export function waveSamples(wav: Buffer) {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE')
    throw Error('WAVE')
  let pcm = false
  for (let at = 12; at + 8 <= wav.length; ) {
    const name = wav.toString('ascii', at, at + 4)
    const n = wav.readUInt32LE(at + 4)
    at += 8
    if (name === 'fmt ' && n >= 16 && at + n <= wav.length) {
      pcm =
        wav.readUInt16LE(at) === 1 &&
        wav.readUInt16LE(at + 2) === 1 &&
        wav.readUInt32LE(at + 4) === 24000 &&
        wav.readUInt16LE(at + 14) === 16
    }
    if (name === 'data' && pcm) {
      const size = n === 0xffffffff ? wav.length - at : n
      if (!size || size % 2 || at + size > wav.length) throw Error('DATA')
      return wav.subarray(at, at + size)
    }
    at += n + (n % 2)
  }
  throw Error('FORMAT')
}

// Estimate the voiced level on sparse samples. Only attenuate: no clipping,
// boosting quiet noise or modifying the first take. Yield on long recordings.
function level(p: Buffer) {
  let energy = 0
  let count = 0
  for (let i = 0; i < p.length; i += 32) {
    const v = p.readInt16LE(i)
    if (Math.abs(v) < 128) continue
    energy += v * v
    count++
  }
  return Math.sqrt(energy / Math.max(count, 1))
}
export async function joinSpeech(pieces: Buffer[], signal: AbortSignal) {
  const gap = 24000 * 2 * 0.15
  const total = pieces.reduce((sum, p) => sum + p.length, 0) + gap * (pieces.length - 1)
  if (!pieces.length || total > 64 * 1024 * 1024) throw Error('SIZE')
  const out = pcmWave(total / 2)
  let at = 44
  const reference = pieces.length > 1 ? level(pieces[0]!) : 0
  for (const p of pieces) {
    signal.throwIfAborted()
    const gain =
      reference && at !== 44 ? Math.max(0.5, Math.min(1, reference / (level(p) || reference))) : 1
    if (gain > 0.95) p.copy(out, at)
    else
      for (let i = 0; i < p.length; i += 2) {
        if (i % 524288 === 0) {
          await setImmediate()
          signal.throwIfAborted()
        }
        out.writeInt16LE(Math.round(p.readInt16LE(i) * gain), at + i)
      }
    at += p.length + gap
  }
  return audioOutput(out)
}
