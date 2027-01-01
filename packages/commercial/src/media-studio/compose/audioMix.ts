// All values cross both the stored-timeline and sandbox boundaries. Never pass
// a supplied filter, expression, or channel label through to FFmpeg.
export type AudioEffect =
  | { type: 'highpass' | 'lowpass'; hz: number }
  | { type: 'compressor'; thresholdDb: number; ratio: number }

export interface AudioMix {
  /** Relative to playback of the trimmed track. Hold the end points, interpolate in dB. */
  gainKeyframes?: Array<{ atSec: number; gainDb: number }>
  effects?: AudioEffect[]
  duckDb?: number
  duck?: { attackMs?: number; releaseMs?: number }
}

function range(n: unknown, min: number, max: number, name: string) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)
    throw new RangeError(`${name} 必须是 ${min}–${max} 之间的数字`)
  return n
}

function record(raw: unknown, name: string, keys: string[]) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !keys.includes(k)))
    throw new RangeError(`${name} 字段不正确`)
  return raw as Record<string, unknown>
}

export function readAudioMix(raw: object): AudioMix {
  const { effects, gainKeyframes, duck, duckDb } = raw as Record<string, unknown>
  const out: AudioMix = {}
  if (gainKeyframes !== undefined) {
    if (!Array.isArray(gainKeyframes) || gainKeyframes.length > 32)
      throw new RangeError('gainKeyframes 每条音轨最多 32 个音量关键帧')
    let prev = -1
    out.gainKeyframes = Array.from(gainKeyframes, (p, i) => {
      const key = `gainKeyframes[${i}]`
      const v = record(p, key, ['atSec', 'gainDb'])
      const atSec = Math.round(range(v.atSec, 0, 600, `${key}.atSec`) * 1000) / 1000
      if (atSec <= prev) throw new RangeError(`${key}.atSec 须按时间递增，精确到毫秒`)
      prev = atSec
      return { atSec, gainDb: range(v.gainDb, -60, 12, `${key}.gainDb`) }
    })
  }
  if (effects !== undefined) {
    if (!Array.isArray(effects) || effects.length > 6)
      throw new RangeError('effects 每条音轨最多 6 项效果')
    out.effects = Array.from(effects, (fx, i): AudioEffect => {
      const key = `effects[${i}]`
      const v = record(fx, key, fx?.type === 'compressor' ? ['type', 'thresholdDb', 'ratio'] : ['type', 'hz'])
      if (v.type === 'highpass' || v.type === 'lowpass')
        return { type: v.type, hz: range(v.hz, 20, 20000, `${key}.hz`) }
      if (v.type === 'compressor') return {
        type: 'compressor',
        thresholdDb: range(v.thresholdDb, -60, 0, `${key}.thresholdDb`),
        ratio: range(v.ratio, 1, 20, `${key}.ratio`),
      }
      throw new RangeError(`${key}.type 仅支持 highpass、lowpass 或 compressor`)
    })
  }
  if (duckDb !== undefined) out.duckDb = range(duckDb, 0, 30, 'duckDb')
  if (duck !== undefined) {
    const d = record(duck, 'duck', ['attackMs', 'releaseMs'])
    out.duck = {
      ...(d.attackMs !== undefined ? { attackMs: Math.round(range(d.attackMs, 1, 2000, 'duck.attackMs')) } : {}),
      ...(d.releaseMs !== undefined ? { releaseMs: Math.round(range(d.releaseMs, 10, 5000, 'duck.releaseMs')) } : {}),
    }
  }
  return out
}

// Keep the entire graph below the single-argument limit, including a 40-shot cut.
export const MAX_MIX_POINTS = 512 // limit-registered: studio.compose.mix_keyframes_per_graph

const fixed = (n: number) => Number(n.toFixed(3)).toString()

/** Run after trim/loop, before delay, so even late cues start their envelope at t=0. */
export function mixFilters(m: AudioMix): string {
  const parts = (m.effects ?? []).map(fx => {
    if (fx.type === 'compressor')
      return `acompressor=threshold=${(10 ** (fx.thresholdDb / 20)).toFixed(6)}:ratio=${fixed(fx.ratio)}`
    return `${fx.type === 'lowpass' ? 'lowpass' : 'highpass'}=f=${fixed(fx.hz)}`
  })
  const points = m.gainKeyframes
  if (points?.length) {
    // Sum bounded ramps instead of nesting ifs. Millisecond validation guarantees nonzero slopes.
    const db = points.map(({ atSec, gainDb }, i) => {
      if (!i) return fixed(gainDb)
      const prev = points[i - 1]!
      return `+(${fixed(gainDb - prev.gainDb)})*clip((t-${fixed(prev.atSec)})/${fixed(atSec - prev.atSec)},0,1)`
    }).join('')
    parts.push('asetpts=N/SR/TB', `volume='pow(10,(${db})/20)':eval=frame`)
  }
  return parts.length ? `,${parts.join(',')}` : ''
}

export type Bed = Pick<AudioMix, 'duckDb' | 'duck'> & { label: string }

/** Split only the voice bus. A continuous rain track must never key the score. */
export function mixBeds(graph: string[], voiceBus: string | null, beds: Bed[], span: string) {
  if (!beds.length) return voiceBus
  const keys = voiceBus ? beds.filter(b => (b.duckDb ?? 0) > 0) : []
  if (keys.length) {
    graph.push(`[${voiceBus}]asplit=${keys.length + 1}[voxa]${keys.map(b => `[key${b.label}]`).join('')}`)
  }
  const labels = voiceBus ? [keys.length ? 'voxa' : voiceBus] : []
  for (const { label, duckDb = 0, duck } of beds) {
    if (voiceBus && duckDb > 0) {
      // Preserve a dry share so the maximum reduction cannot exceed duckDb.
      const wet = (1 - 10 ** (-duckDb / 20)).toFixed(6)
      graph.push(
        `[${label}][key${label}]sidechaincompress=threshold=0.01:ratio=20:mix=${wet}:` +
        `attack=${fixed(duck?.attackMs ?? 20)}:release=${fixed(duck?.releaseMs ?? 400)}[${label}d]`,
      )
      labels.push(`${label}d`)
    } else labels.push(label)
  }
  if (labels.length === 1 && labels[0] === 'mus') return 'mus'
  const duration = voiceBus ? ':duration=first' : `,apad=whole_dur=${span},atrim=end=${span}`
  graph.push(`${labels.map(l => `[${l}]`).join('')}amix=inputs=${labels.length}:normalize=0${duration}[amix]`)
  return 'amix'
}
