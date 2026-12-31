/** Shared preview/render clock. Independent of DOM, file access and generated assets. */
type Clip = {
  nodeId?: string
  inSec: number
  outSec: number
  transition?: 'fade' | 'cut' | 'dissolve'
}
type Node = { id: string; kind: string; config: Record<string, unknown>; outputData?: Record<string, unknown> | null }
type Edge = { sourceNodeId: string; targetNodeId: string; targetPort: string }
const round2 = (value: number) => Math.round(value * 100) / 100

export function studioClipGainDb(value: unknown) {
  if (value === undefined || value === null || value === '') return -18
  const gain = Number(value)
  return Number.isFinite(gain) ? round2(Math.max(-30, Math.min(0, gain))) : -18
}

// Follow selected and pass-through branches, not every incoming edge.
function relayCuts(clips: readonly Clip[], nodes: readonly Node[], edges: readonly Edge[]) {
  const byId = new Map(nodes.map(n => [n.id, n]))
  const incoming = new Map<string, Edge[]>()
  for (const e of edges) {
    const list = incoming.get(e.targetNodeId)
    if (list) list.push(e)
    else incoming.set(e.targetNodeId, [e])
  }
  const source = (id: string, port: string) => incoming.get(id)?.find(e => e.targetPort === port)?.sourceNodeId
  function origin(id?: string) {
    const seen = new Set<string>()
    while (id && !seen.has(id)) {
      seen.add(id)
      const n = byId.get(id)
      if (!n || !['qa_inspect', 'proc_upscale', 'compare_select'].includes(n.kind)) break
      const port = n.kind === 'compare_select' ? String(n.outputData?.selectedSlot || n.config.selectedSlot || 'in_a') : 'video'
      const next = source(id, port)
      if (!next) break
      id = next
    }
    return id
  }
  const ids = clips.map(c => origin(c.nodeId))
  return ids.map((id, i) => {
    if (!i || !id || !ids[i - 1] || byId.get(id)?.kind !== 'gen_video') return false
    const frame = source(id, 'image')
    return !!frame && byId.get(frame)?.kind === 'proc_extract_frame' && origin(source(frame, 'video')) === ids[i - 1]
  })
}

/** A seam belongs to the incoming clip. Do not round the running cursor between dissolves. */
export function studioTiming(
  clips: readonly Clip[], config: Record<string, unknown>, nodes: readonly Node[], edges: readonly Edge[],
  mode: 'auto' | 'manual' | 'legacy' = 'auto',
) {
  const relays = relayCuts(clips, nodes, edges)
  const trim = Number(config.seamTrimSec)
  const explicit = Number.isFinite(trim) && trim > 0 ? round2(Math.min(0.25, trim)) : 0
  const raw = config.transition
  const forced = mode !== 'manual' && (raw === 'fade' || raw === 'cut') ? raw : undefined
  const dur = Number(config.transitionDurSec)
  const durSec = Number.isFinite(dur) ? round2(Math.max(0.2, Math.min(1, dur))) : 0.35
  const perClip = clips.slice(1).some(c => c.transition !== undefined)
  const blend = (t: Clip['transition']) => t === 'fade' || t === 'dissolve'
  // Old projects could put the only transition on clip zero, for all boundaries.
  const legacy = mode === 'legacy' && (raw !== 'auto' || perClip || blend(clips[0]?.transition))
  const automatic = !forced && !legacy && mode !== 'manual'
  const useSeams = !forced && (automatic || perClip || mode === 'manual')
  let seamTrimSec = explicit
  const spans = clips.map((clip, i) => {
    const overlap = forced ? forced === 'fade' : automatic ? !relays[i]
      : blend(legacy && !perClip ? clips[0]?.transition : clip.transition)
    const seam: 'fade' | 'cut' = i > 0 && overlap ? 'fade' : 'cut'
    const advance = i ? explicit || (relays[i] ? 0.08 : 0) : 0
    let inSec = clip.inSec
    const outSec = Math.max(inSec + 0.5, clip.outSec)
    if (advance && outSec - round2(inSec + advance) >= 0.5) {
      inSec = round2(inSec + advance)
      seamTrimSec = advance
    }
    return { startSec: 0, endSec: 0, inSec, outSec, len: outSec - inSec, seam }
  })
  const fade = Math.min(durSec, ...spans.map(s => s.len / 2))
  // Inputs have centisecond precision; 200 ticks/s also represent a half-clip
  // crossfade exactly. FFmpeg quantizes the finished stream to output frames.
  let ticks = 0
  for (const span of spans) {
    if (span.seam === 'fade') ticks -= Math.round(fade * 200)
    span.startSec = round2(ticks / 200)
    ticks += Math.round(span.len * 200)
    span.endSec = round2(ticks / 200)
  }
  const kind: 'cut' | 'fade' = spans.some(s => s.seam === 'fade') ? 'fade' : 'cut'
  const transitionMode = automatic && spans.length > 1 ? 'auto' : kind
  return { spans, expectedSec: round2(ticks / 200), kind, transitionMode, useSeams, durSec, seamTrimSec }
}

/** Match shots where counts agree; otherwise place narration sequentially without overlap. */
export function studioVoiceStarts(starts: readonly number[], durations: readonly number[]) {
  const aligned = durations.length > 1 && durations.length === starts.length
  let end = 0
  return durations.map((duration, i) => {
    const shot = (starts[i] ?? end) + 0.15
    const start = aligned ? Math.max(shot, i ? end + 0.2 : 0) : i ? end + 0.25 : 0
    const startSec = Math.min(600, round2(start))
    end = startSec + (Number.isFinite(duration) && duration > 0 ? duration : 4)
    return startSec
  })
}


type Audio = { kind: 'voice' | 'music' | 'sfx'; durationSec: number; nodeId?: string }
type Shot = { clipId: string; startSec: number; nodeId?: string }
type Placement = { startSec: number; clipId?: string; clipOffsetSec?: number }

/** A projected storyboard can have silent shots, multiple lines per shot,
 * or reordered shots. Prefer its explicit links over the positional fallback. */
export function studioAudioSchedule(
  shots: readonly Shot[], audio: readonly Audio[], nodes?: ReadonlyMap<string, Node>,
): Placement[] {
  const shotId = (id?: string) => {
    const key = id && nodes?.get(id)?.config.shotId
    return typeof key === 'string' ? key.trim() : ''
  }
  const linked = new Map<string, Shot>()
  for (const shot of shots) {
    const id = shotId(shot.nodeId)
    if (id && !linked.has(id)) linked.set(id, shot)
  }
  const tails = new Map<string, number>()
  const voices = audio.filter(t => t.kind === 'voice')
  const aligned = voices.length > 1 && voices.length === shots.length
  const times = studioVoiceStarts(shots.map(s => s.startSec), voices.map(v => v.durationSec))
  let voice = 0
  return audio.map(track => {
    if (track.kind !== 'voice') return { startSec: 0 }
    const matched = linked.get(shotId(track.nodeId))
    const shot = matched ?? (aligned ? shots[voice] : undefined)
    let startSec = times[voice++]!
    if (matched) {
      startSec = round2(Math.max(matched.startSec + 0.15, tails.get(matched.clipId) ?? 0))
      const len = Number.isFinite(track.durationSec) && track.durationSec > 0 ? track.durationSec : 4
      tails.set(matched.clipId, startSec + len + 0.2)
    }
    return shot
      ? { startSec, clipId: shot.clipId, clipOffsetSec: round2(startSec - shot.startSec) }
      : { startSec }
  })
}

export function studioTrackStart(track: Placement, starts: ReadonlyMap<string, number>) {
  const base = track.clipId ? starts.get(track.clipId) : undefined
  if (base === undefined || !Number.isFinite(track.clipOffsetSec)) return track.startSec
  return Math.max(0, round2(base + track.clipOffsetSec!))
}
