/**
 * Deterministic audio envelope analysis for Media Studio editing primitives (OCV5-1606).
 *
 * Operates purely on 8 kHz mono s16le PCM produced by `waveform_pcm`, reusing `peaksFromPcm`
 * from `./spec.js` to detect leading/trailing silence, speech segments, local energy peaks
 * for beat/accent alignment, and conservative trim bounds.
 */
import { peaksFromPcm } from './spec.js'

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
