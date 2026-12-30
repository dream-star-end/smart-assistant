/**
 * Deterministic audio envelope analysis for Media Studio editing primitives (OCV5-1606).
 *
 * Operates purely on 8 kHz mono s16le PCM produced by `waveform_pcm`, reusing `peaksFromPcm`
 * from `./spec.js` to detect leading/trailing silence, speech segments, local energy peaks
 * for beat/accent alignment, and conservative trim bounds.
 */
import { type LoudnormMeasured, peaksFromPcm } from './spec.js'

export type { LoudnormMeasured } from './spec.js'

const PCM_SAMPLE_RATE_HZ = 8000
const DEFAULT_BUCKETS_PER_SEC = 20
const UPPER_ANALYSIS_BUCKETS = 4000
const DEFAULT_SILENCE_RATIO = 0.03
const DEFAULT_MIN_SPEECH_SEC = 0.12
const DEFAULT_PAD_SEC = 0.08
const BRIDGE_GAP_SEC = 0.15
const PEAK_PROMINENCE_RATIO = 0.2
const PEAK_MIN_SEPARATION_SEC = 0.18
const TOP_PEAKS_COUNT = 16

const round3 = (n: number): number => Math.round(n * 1000) / 1000 || 0

export interface SpeechSegment {
  startSec: number
  endSec: number
  peak: number
}

export interface AudioEnvelopeAnalysis {
  durationSec: number
  bucketSec: number
  peaks: number[]
  leadingSilenceSec: number
  trailingSilenceSec: number
  speechSegments: SpeechSegment[]
  peakTimestampsSec: number[]
  suggestedTrimInSec: number
  suggestedTrimOutSec: number
}

export function analyzeAudioEnvelope(
  pcm: Buffer,
  durationSec: number,
  opts?: { buckets?: number; silenceThreshold?: number; minSpeechSec?: number; padSec?: number },
): AudioEnvelopeAnalysis {
  const safeDuration =
    Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : pcm.length >= 2
        ? Math.floor(pcm.length / 2) / PCM_SAMPLE_RATE_HZ
        : 0

  if (safeDuration <= 0) {
    return {
      durationSec: 0,
      bucketSec: 0,
      peaks: [],
      leadingSilenceSec: 0,
      trailingSilenceSec: 0,
      speechSegments: [],
      peakTimestampsSec: [],
      suggestedTrimInSec: 0,
      suggestedTrimOutSec: 0,
    }
  }

  const requestedBuckets =
    opts?.buckets !== undefined && Number.isFinite(opts.buckets) && opts.buckets >= 1
      ? Math.trunc(opts.buckets)
      : Math.round(safeDuration * DEFAULT_BUCKETS_PER_SEC)
  const bucketCount = Math.max(1, Math.min(UPPER_ANALYSIS_BUCKETS, requestedBuckets))

  const threshold =
    opts?.silenceThreshold !== undefined &&
    Number.isFinite(opts.silenceThreshold) &&
    opts.silenceThreshold > 0
      ? Math.min(0.99, opts.silenceThreshold)
      : DEFAULT_SILENCE_RATIO

  const minSpeechSec =
    opts?.minSpeechSec !== undefined &&
    Number.isFinite(opts.minSpeechSec) &&
    opts.minSpeechSec >= 0
      ? opts.minSpeechSec
      : DEFAULT_MIN_SPEECH_SEC

  const padSec =
    opts?.padSec !== undefined && Number.isFinite(opts.padSec) && opts.padSec >= 0
      ? opts.padSec
      : DEFAULT_PAD_SEC

  const peaks = peaksFromPcm(pcm, bucketCount)
  const rawBucketSec = safeDuration / peaks.length

  // 1. Collect contiguous active runs where amplitude >= silenceThreshold
  const rawRuns: Array<{ startIdx: number; endIdx: number; peak: number }> = []
  let firstActiveIdx = -1
  let lastActiveIdx = -1
  let globalPeak = 0
  let runStart = -1
  let runPeak = 0

  for (let i = 0; i < peaks.length; i++) {
    const v = peaks[i]!
    if (v > globalPeak) globalPeak = v
    if (v >= threshold) {
      if (firstActiveIdx < 0) firstActiveIdx = i
      lastActiveIdx = i
      if (runStart < 0) {
        runStart = i
        runPeak = v
      } else if (v > runPeak) {
        runPeak = v
      }
    } else if (runStart >= 0) {
      rawRuns.push({ startIdx: runStart, endIdx: i, peak: runPeak })
      runStart = -1
      runPeak = 0
    }
  }
  if (runStart >= 0) {
    rawRuns.push({ startIdx: runStart, endIdx: peaks.length, peak: runPeak })
  }

  // 2. Merge brief intra-speech breath/plosive gaps
  const mergedRuns: Array<{ startIdx: number; endIdx: number; peak: number }> = []
  for (const run of rawRuns) {
    const prev = mergedRuns[mergedRuns.length - 1]
    if (prev && (run.startIdx - prev.endIdx) * rawBucketSec <= BRIDGE_GAP_SEC + 1e-9) {
      prev.endIdx = run.endIdx
      if (run.peak > prev.peak) prev.peak = run.peak
    } else {
      mergedRuns.push({ ...run })
    }
  }

  // 3. Filter sustained speech segments
  const speechSegments: SpeechSegment[] = []
  for (const run of mergedRuns) {
    const dur = (run.endIdx - run.startIdx) * rawBucketSec
    if (dur + 1e-9 >= minSpeechSec) {
      speechSegments.push({
        startSec: round3(run.startIdx * rawBucketSec),
        endSec: round3(Math.min(safeDuration, run.endIdx * rawBucketSec)),
        peak: round3(run.peak),
      })
    }
  }

  // 4. Leading/trailing silence & conservative trim suggestion
  let leadingSilenceSec: number
  let trailingSilenceSec: number
  let suggestedTrimInSec: number
  let suggestedTrimOutSec: number

  if (speechSegments.length > 0) {
    const firstStart = speechSegments[0]!.startSec
    const lastEnd = speechSegments[speechSegments.length - 1]!.endSec
    leadingSilenceSec = round3(Math.max(0, firstStart))
    trailingSilenceSec = round3(Math.max(0, safeDuration - lastEnd))
    suggestedTrimInSec = round3(Math.max(0, firstStart - padSec))
    suggestedTrimOutSec = round3(Math.min(safeDuration, lastEnd + padSec))
  } else if (firstActiveIdx >= 0 && lastActiveIdx >= 0) {
    const firstStart = firstActiveIdx * rawBucketSec
    const lastEnd = Math.min(safeDuration, (lastActiveIdx + 1) * rawBucketSec)
    leadingSilenceSec = round3(Math.max(0, firstStart))
    trailingSilenceSec = round3(Math.max(0, safeDuration - lastEnd))
    suggestedTrimInSec = round3(Math.max(0, firstStart - padSec))
    suggestedTrimOutSec = round3(Math.min(safeDuration, lastEnd + padSec))
  } else {
    leadingSilenceSec = round3(safeDuration)
    trailingSilenceSec = round3(safeDuration)
    suggestedTrimInSec = 0
    suggestedTrimOutSec = round3(safeDuration)
  }

  // 5. Local energy peaks (plateau-aware, non-maximum suppressed, up to 16, ascending time)
  const peakTimestampsSec: number[] = []
  if (globalPeak >= threshold) {
    const peakFloor = Math.max(threshold, globalPeak * PEAK_PROMINENCE_RATIO)
    const candidates: Array<{ timeSec: number; amp: number }> = []
    for (let i = 0; i < peaks.length; i++) {
      const amp = peaks[i]!
      if (amp < peakFloor) continue
      let j = i
      while (j + 1 < peaks.length && peaks[j + 1] === amp) j++
      const left = i > 0 ? peaks[i - 1]! : 0
      const right = j + 1 < peaks.length ? peaks[j + 1]! : 0
      if (amp >= left && amp >= right && (amp > left || amp > right)) {
        const centerBucket = (i + j + 1) / 2
        candidates.push({
          timeSec: Math.min(safeDuration, Math.max(0, centerBucket * rawBucketSec)),
          amp,
        })
      }
      i = j
    }

    candidates.sort((a, b) => b.amp - a.amp || a.timeSec - b.timeSec)
    const minSepSec = Math.max(rawBucketSec, PEAK_MIN_SEPARATION_SEC)
    const chosen: Array<{ timeSec: number; amp: number }> = []
    for (const cand of candidates) {
      if (chosen.length >= TOP_PEAKS_COUNT) break
      if (chosen.some((c) => Math.abs(c.timeSec - cand.timeSec) < minSepSec)) continue
      chosen.push(cand)
    }
    chosen.sort((a, b) => a.timeSec - b.timeSec)
    for (const c of chosen) {
      peakTimestampsSec.push(round3(c.timeSec))
    }
  }

  return {
    durationSec: round3(safeDuration),
    bucketSec: round3(rawBucketSec),
    peaks,
    leadingSilenceSec,
    trailingSilenceSec,
    speechSegments,
    peakTimestampsSec,
    suggestedTrimInSec,
    suggestedTrimOutSec,
  }
}

export interface VideoCutAnalysis {
  durationSec: number
  sceneCuts: Array<{ timeSec: number; score: number }>
  blackRanges: Array<{ startSec: number; endSec: number }>
  freezeRanges: Array<{ startSec: number; endSec: number }>
  suggestedTrimInSec: number
  suggestedTrimOutSec: number
}

export interface BeatAnalysis {
  durationSec: number
  estimatedBpm: number | null
  confidence: number
  onsetTimestampsSec: number[]
  beatTimestampsSec: number[]
  downbeatTimestampsSec: number[]
}

const MIN_VALID_VIDEO_SEC = 0.5
const EDGE_TOLERANCE_SEC = 0.08
const DEAD_RANGE_MERGE_GAP_SEC = 0.05

function mergeIntervals(
  ranges: ReadonlyArray<{ startSec: number; endSec: number }>,
): Array<{ startSec: number; endSec: number }> {
  if (ranges.length === 0) return []
  const sorted = [...ranges].sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
  const merged: Array<{ startSec: number; endSec: number }> = [{ ...sorted[0]! }]
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!
    const prev = merged[merged.length - 1]!
    if (cur.startSec <= prev.endSec + DEAD_RANGE_MERGE_GAP_SEC) {
      if (cur.endSec > prev.endSec) prev.endSec = cur.endSec
    } else {
      merged.push({ ...cur })
    }
  }
  return merged
}

function clampRange(
  startSec: number,
  endSec: number,
  maxDur: number,
): { startSec: number; endSec: number } | null {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) return null
  const s = Math.max(0, Math.min(maxDur, startSec))
  const e = Math.max(0, Math.min(maxDur, endSec))
  if (e <= s + 1e-6) return null
  return { startSec: round3(s), endSec: round3(e) }
}

/**
 * Parse FFmpeg stderr produced by `scdet`, `blackdetect`, and `freezedetect` filters into
 * structured scene cuts, dead-frame ranges, and conservative head/tail trim bounds.
 */
export function parseSceneDetectStderr(stderr: string, durationSec: number): VideoCutAnalysis {
  const rawCuts: Array<{ timeSec: number; score: number }> = []
  const rawBlack: Array<{ startSec: number; endSec: number }> = []
  const rawFreeze: Array<{ startSec: number; endSec: number }> = []
  let maxSeenSec = 0
  let pendingFreezeStart: number | null = null

  const lines = typeof stderr === 'string' ? stderr.split(/\r?\n/) : []
  for (const line of lines) {
    // 1. scdet: lavfi.scd.score: X, lavfi.scd.time: Y (or reversed order)
    if (line.includes('scd') || line.includes('scdet')) {
      const scoreMatch = /lavfi\.scd\.score[:=]\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)
      const timeMatch = /lavfi\.scd\.time[:=]\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)
      if (scoreMatch && timeMatch) {
        const score = Number(scoreMatch[1])
        const timeSec = Number(timeMatch[1])
        if (Number.isFinite(score) && Number.isFinite(timeSec) && timeSec >= 0) {
          rawCuts.push({ timeSec, score })
          if (timeSec > maxSeenSec) maxSeenSec = timeSec
        }
      }
    }

    // 2. blackdetect: black_start:X black_end:Y
    const blackMatch =
      /black_start:\s*([0-9]+(?:\.[0-9]+)?)\s+black_end:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)
    if (blackMatch) {
      const startSec = Number(blackMatch[1])
      const endSec = Number(blackMatch[2])
      if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec) {
        rawBlack.push({ startSec, endSec })
        if (endSec > maxSeenSec) maxSeenSec = endSec
      }
    }

    // 3. freezedetect: freeze_start: X / freeze_end: Y (same line or separate lines)
    const freezeStartMatch = /freeze_start:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)
    const freezeEndMatch = /freeze_end:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)
    if (freezeStartMatch) {
      const startSec = Number(freezeStartMatch[1])
      if (Number.isFinite(startSec) && startSec >= 0) {
        pendingFreezeStart = startSec
        if (startSec > maxSeenSec) maxSeenSec = startSec
      }
    }
    if (freezeEndMatch) {
      const endSec = Number(freezeEndMatch[1])
      if (Number.isFinite(endSec) && pendingFreezeStart !== null && endSec > pendingFreezeStart) {
        rawFreeze.push({ startSec: pendingFreezeStart, endSec })
        if (endSec > maxSeenSec) maxSeenSec = endSec
        pendingFreezeStart = null
      }
    }
  }

  const safeDuration =
    Number.isFinite(durationSec) && durationSec > 0 ? durationSec : maxSeenSec > 0 ? maxSeenSec : 0

  if (pendingFreezeStart !== null && safeDuration > pendingFreezeStart) {
    rawFreeze.push({ startSec: pendingFreezeStart, endSec: safeDuration })
  }

  if (safeDuration <= 0) {
    return {
      durationSec: 0,
      sceneCuts: [],
      blackRanges: [],
      freezeRanges: [],
      suggestedTrimInSec: 0,
      suggestedTrimOutSec: 0,
    }
  }

  // Deduplicate and sort scene cuts within [0, safeDuration]
  rawCuts.sort((a, b) => a.timeSec - b.timeSec || b.score - a.score)
  const sceneCuts: Array<{ timeSec: number; score: number }> = []
  for (const cut of rawCuts) {
    if (cut.timeSec > safeDuration + 0.05) continue
    const t = round3(Math.min(safeDuration, cut.timeSec))
    const s = round3(cut.score)
    const prev = sceneCuts[sceneCuts.length - 1]
    if (prev && Math.abs(prev.timeSec - t) < 0.002) {
      if (s > prev.score) prev.score = s
    } else {
      sceneCuts.push({ timeSec: t, score: s })
    }
  }

  const blackRanges = rawBlack
    .map((r) => clampRange(r.startSec, r.endSec, safeDuration))
    .filter((r): r is { startSec: number; endSec: number } => r !== null)
    .sort((a, b) => a.startSec - b.startSec)

  const freezeRanges = rawFreeze
    .map((r) => clampRange(r.startSec, r.endSec, safeDuration))
    .filter((r): r is { startSec: number; endSec: number } => r !== null)
    .sort((a, b) => a.startSec - b.startSec)

  // Compute safe head/tail trim from contiguous leading/trailing black or freeze ranges
  let trimIn = 0
  let trimOut = safeDuration
  const dead = mergeIntervals([...blackRanges, ...freezeRanges])
  if (dead.length > 0 && safeDuration > MIN_VALID_VIDEO_SEC) {
    const first = dead[0]!
    const last = dead[dead.length - 1]!
    if (first.startSec <= EDGE_TOLERANCE_SEC) {
      trimIn = Math.min(safeDuration, first.endSec)
    }
    if (last.endSec >= safeDuration - EDGE_TOLERANCE_SEC) {
      trimOut = Math.max(0, last.startSec)
    }
    if (trimOut - trimIn < MIN_VALID_VIDEO_SEC) {
      // Preserve at least 0.5s of valid video; fall back conservatively
      if (safeDuration - trimIn >= MIN_VALID_VIDEO_SEC) {
        trimOut = safeDuration
      } else if (trimOut >= MIN_VALID_VIDEO_SEC) {
        trimIn = 0
      } else {
        trimIn = 0
        trimOut = safeDuration
      }
    }
  }

  return {
    durationSec: round3(safeDuration),
    sceneCuts,
    blackRanges,
    freezeRanges,
    suggestedTrimInSec: round3(trimIn),
    suggestedTrimOutSec: round3(trimOut),
  }
}

function parseFiniteInRange(raw: unknown, min: number, max: number): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const n = typeof raw === 'number' ? raw : Number(raw.trim())
  if (!Number.isFinite(n) || n < min || n > max) return null
  return round3(n)
}

/**
 * Extract the trailing FFmpeg `loudnorm=...:print_format=json` measurement block from stderr.
 * Returns null if the JSON block is missing, malformed, or contains non-finite values (e.g. -inf).
 */
export function parseLoudnormMeasureStderr(stderr: string): LoudnormMeasured | null {
  if (typeof stderr !== 'string' || !stderr.includes('input_i')) return null
  const blocks = stderr.match(/\{[^{}]*\}/g)
  if (!blocks || blocks.length === 0) return null

  for (let i = blocks.length - 1; i >= 0; i--) {
    const raw = blocks[i]!
    if (!raw.includes('"input_i"')) continue
    let parsed: Record<string, unknown>
    try {
      const obj = JSON.parse(raw) as unknown
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
      parsed = obj as Record<string, unknown>
    } catch {
      continue
    }
    const inputI = parseFiniteInRange(parsed.input_i, -70, 0)
    const inputTp = parseFiniteInRange(parsed.input_tp, -50, 12)
    const inputLra = parseFiniteInRange(parsed.input_lra, 0, 40)
    const inputThresh = parseFiniteInRange(parsed.input_thresh, -80, 0)
    if (inputI === null || inputTp === null || inputLra === null || inputThresh === null) {
      return null
    }
    const targetOffset = parseFiniteInRange(parsed.target_offset, -24, 24)
    return {
      inputI,
      inputTp,
      inputLra,
      inputThresh,
      ...(targetOffset !== null ? { targetOffset } : {}),
    }
  }
  return null
}

const BEAT_HOP_SAMPLES = 200 // 25 ms at 8 kHz (40 fps)
const BEAT_WIN_SAMPLES = 400 // 50 ms at 8 kHz
const BEAT_FPS = PCM_SAMPLE_RATE_HZ / BEAT_HOP_SAMPLES
const BEAT_MIN_DURATION_SEC = 1.5
const BEAT_SILENCE_RMS = 0.015
const BEAT_MIN_ONSET_SEP_FRAMES = 6 // 150 ms
const BEAT_ONSET_SNAP_SEC = 0.045

function emptyBeatAnalysis(durationSec: number): BeatAnalysis {
  return {
    durationSec: round3(Math.max(0, durationSec)),
    estimatedBpm: null,
    confidence: 0,
    onsetTimestampsSec: [],
    beatTimestampsSec: [],
    downbeatTimestampsSec: [],
  }
}

function computeEnergyFlux(pcm: Buffer, totalSamples: number): { flux: Float64Array; maxRms: number } {
  const numFrames = Math.floor((totalSamples - BEAT_WIN_SAMPLES) / BEAT_HOP_SAMPLES) + 1
  const hann = new Float64Array(BEAT_WIN_SAMPLES)
  for (let k = 0; k < BEAT_WIN_SAMPLES; k++) {
    hann[k] = 0.5 * (1 - Math.cos((2 * Math.PI * k) / (BEAT_WIN_SAMPLES - 1)))
  }

  const energy = new Float64Array(numFrames)
  let maxRms = 0
  for (let f = 0; f < numFrames; f++) {
    const base = f * BEAT_HOP_SAMPLES
    let sumSq = 0
    for (let k = 0; k < BEAT_WIN_SAMPLES; k++) {
      const s = (pcm.readInt16LE((base + k) * 2) / 32768) * hann[k]!
      sumSq += s * s
    }
    const rms = Math.sqrt(sumSq / BEAT_WIN_SAMPLES)
    energy[f] = rms
    if (rms > maxRms) maxRms = rms
  }

  const flux = new Float64Array(numFrames)
  let maxFlux = 0
  for (let f = 1; f < numFrames; f++) {
    const diff = energy[f]! - energy[f - 1]!
    if (diff > 0) {
      flux[f] = diff
      if (diff > maxFlux) maxFlux = diff
    }
  }
  if (maxFlux > 1e-9) {
    for (let f = 0; f < numFrames; f++) flux[f] = flux[f]! / maxFlux
  }
  return { flux, maxRms }
}

function extractOnsets(flux: Float64Array, safeDuration: number): number[] {
  const n = flux.length
  const radius = 6
  const candidates: Array<{ frame: number; val: number }> = []
  for (let f = 1; f < n - 1; f++) {
    const v = flux[f]!
    if (v <= 0.08 || v < flux[f - 1]! || v < flux[f + 1]!) continue
    const lo = Math.max(0, f - radius)
    const hi = Math.min(n - 1, f + radius)
    let sum = 0
    for (let j = lo; j <= hi; j++) sum += flux[j]!
    const localMean = sum / (hi - lo + 1)
    if (v > localMean * 1.45 + 0.06) {
      candidates.push({ frame: f, val: v })
    }
  }

  const chosen: Array<{ frame: number; val: number }> = []
  for (const c of candidates) {
    const prev = chosen[chosen.length - 1]
    if (prev && c.frame - prev.frame < BEAT_MIN_ONSET_SEP_FRAMES) {
      if (c.val > prev.val) chosen[chosen.length - 1] = c
    } else {
      chosen.push(c)
    }
  }

  return chosen.map((c) => {
    const t = (c.frame * BEAT_HOP_SAMPLES + BEAT_WIN_SAMPLES / 2) / PCM_SAMPLE_RATE_HZ
    return round3(Math.min(safeDuration, Math.max(0, t)))
  })
}

function estimateTempoFromFlux(
  flux: Float64Array,
  minBpm: number,
  maxBpm: number,
): { bpm: number; confidence: number } | null {
  const n = flux.length
  const minLag = Math.max(4, Math.floor((60 / maxBpm) * BEAT_FPS))
  const maxLag = Math.min(n - 2, Math.ceil((60 / minBpm) * BEAT_FPS))
  if (maxLag <= minLag) return null

  const ac = new Float64Array(maxLag + 2)
  let energy0 = 0
  for (let i = 0; i < n; i++) energy0 += flux[i]! * flux[i]!
  if (energy0 <= 1e-9) return null

  const scores: number[] = []
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0
    let normA = 0
    let normB = 0
    const len = n - lag
    for (let i = 0; i < len; i++) {
      const a = flux[i]!
      const b = flux[i + lag]!
      sum += a * b
      normA += a * a
      normB += b * b
    }
    const denom = Math.sqrt(normA * normB)
    const r = denom > 1e-9 ? sum / denom : 0
    ac[lag] = r
    scores.push(r)
  }

  let bestLag = minLag
  let bestWeighted = -1
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * BEAT_FPS) / lag
    // Mild perceptual tempo prior centered at 120 BPM avoids octave-down (60 BPM) ties
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2)
    const weighted = ac[lag]! * (0.85 + 0.15 * prior)
    if (weighted > bestWeighted) {
      bestWeighted = weighted
      bestLag = lag
    }
  }

  // Prefer fundamental half-lag if it has nearly equal periodicity
  const halfLag = Math.round(bestLag / 2)
  if (halfLag >= minLag && ac[halfLag]! >= ac[bestLag]! * 0.88) {
    bestLag = halfLag
  }

  const peakVal = ac[bestLag]!
  scores.sort((a, b) => a - b)
  const medianVal = scores[Math.floor(scores.length / 2)] ?? 0
  const confidence = round3(Math.max(0, Math.min(1, peakVal - medianVal * 0.5)))
  if (confidence < 0.15 || peakVal < 0.18) return null

  // Parabolic interpolation around bestLag for sub-frame BPM refinement
  let refinedLag = bestLag
  if (bestLag > minLag && bestLag < maxLag) {
    const left = ac[bestLag - 1]!
    const mid = ac[bestLag]!
    const right = ac[bestLag + 1]!
    const denom = left - 2 * mid + right
    if (Math.abs(denom) > 1e-9) {
      const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denom))
      refinedLag = bestLag + delta
    }
  }

  const bpm = Math.round(((60 * BEAT_FPS) / refinedLag) * 10) / 10
  if (bpm < minBpm - 2 || bpm > maxBpm + 2) return null
  return { bpm, confidence }
}

/**
 * Detect audio onsets, BPM, beat grid, and 4/4 downbeats from 8 kHz mono s16le PCM.
 */
export function detectAudioBeats(
  pcm: Buffer,
  durationSec: number,
  opts?: { minBpm?: number; maxBpm?: number; maxBeats?: number },
): BeatAnalysis {
  const totalSamples = Math.floor(pcm.length / 2)
  const safeDuration =
    Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : totalSamples / PCM_SAMPLE_RATE_HZ

  if (safeDuration < BEAT_MIN_DURATION_SEC || totalSamples < BEAT_WIN_SAMPLES * 2) {
    return emptyBeatAnalysis(safeDuration)
  }

  const minBpm =
    opts?.minBpm !== undefined && Number.isFinite(opts.minBpm)
      ? Math.max(40, Math.min(200, opts.minBpm))
      : 60
  const maxBpm =
    opts?.maxBpm !== undefined && Number.isFinite(opts.maxBpm)
      ? Math.max(minBpm + 10, Math.min(240, opts.maxBpm))
      : 180
  const maxBeats =
    opts?.maxBeats !== undefined && Number.isFinite(opts.maxBeats)
      ? Math.max(1, Math.min(512, Math.trunc(opts.maxBeats)))
      : 64

  const { flux, maxRms } = computeEnergyFlux(pcm, totalSamples)
  if (maxRms < BEAT_SILENCE_RMS) {
    return emptyBeatAnalysis(safeDuration)
  }

  const onsetTimestampsSec = extractOnsets(flux, safeDuration)
  if (onsetTimestampsSec.length < 2) {
    return {
      durationSec: round3(safeDuration),
      estimatedBpm: null,
      confidence: 0,
      onsetTimestampsSec,
      beatTimestampsSec: [],
      downbeatTimestampsSec: [],
    }
  }

  const tempo = estimateTempoFromFlux(flux, minBpm, maxBpm)
  if (!tempo) {
    return {
      durationSec: round3(safeDuration),
      estimatedBpm: null,
      confidence: 0,
      onsetTimestampsSec,
      beatTimestampsSec: [],
      downbeatTimestampsSec: [],
    }
  }

  // Align beat phase to measured onsets
  const periodSec = 60 / tempo.bpm
  const phaseSteps = 40
  let bestPhase = 0
  let bestPhaseScore = -1
  for (let s = 0; s < phaseSteps; s++) {
    const phi = (s / phaseSteps) * periodSec
    let score = 0
    for (const onset of onsetTimestampsSec) {
      const k = Math.round((onset - phi) / periodSec)
      const dist = Math.abs(onset - (phi + k * periodSec))
      score += Math.exp(-(dist * dist) / (2 * 0.03 * 0.03))
    }
    if (score > bestPhaseScore) {
      bestPhaseScore = score
      bestPhase = phi
    }
  }

  const beatTimestampsSec: number[] = []
  for (let k = 0; beatTimestampsSec.length < maxBeats; k++) {
    const gridTime = bestPhase + k * periodSec
    if (gridTime > safeDuration + 1e-6) break
    let snapped = gridTime
    let bestDist = BEAT_ONSET_SNAP_SEC
    for (const onset of onsetTimestampsSec) {
      const d = Math.abs(onset - gridTime)
      if (d < bestDist) {
        bestDist = d
        snapped = onset
      }
    }
    beatTimestampsSec.push(round3(Math.min(safeDuration, Math.max(0, snapped))))
  }

  const downbeatTimestampsSec = beatTimestampsSec.filter((_, idx) => idx % 4 === 0)

  return {
    durationSec: round3(safeDuration),
    estimatedBpm: tempo.bpm,
    confidence: tempo.confidence,
    onsetTimestampsSec,
    beatTimestampsSec,
    downbeatTimestampsSec,
  }
}
