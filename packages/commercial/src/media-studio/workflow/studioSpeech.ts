import { randomUUID } from 'node:crypto'
import { copyFile, lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { OUTPUT_CAP, isSpeechTrackHeader } from '../compose/spec.js'
import { audioDurationMs, mp3Frame } from '../music/audioLength.js'
import type { ComposeRunnerLike } from '../orchestrator/compose.js'

type Speech = { bytes: Buffer; mime: 'audio/wav' | 'audio/mpeg'; durationMs: number }

const speechDurationMs = 20 * 60_000
const inputTypes = new Map([
  ['audio/wav', 'wav'], ['audio/x-wav', 'wav'], ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'],
  ['audio/ogg', 'ogg'], ['audio/flac', 'flac'], ['audio/mp4', 'm4a'], ['audio/x-m4a', 'm4a'],
  ['audio/aac', 'aac'], ['audio/webm', 'webm'], ['video/mp4', 'mp4'], ['video/webm', 'webm'],
  ['video/quicktime', 'mov'], ['video/x-matroska', 'mkv'],
])

// The catalog duration reader deliberately accepts partial tracks. For direct
// submission also require a PCM header and a complete, frame-aligned data chunk.
function completeWav(b: Buffer): boolean {
  if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE')
    return false
  const size = b.readUInt32LE(4)
  if (size !== 0xffffffff && size + 8 !== b.length) return false
  let align = 0
  let found = false
  for (let p = 12; p + 8 <= b.length;) {
    const tag = b.toString('latin1', p, p + 4)
    let n = b.readUInt32LE(p + 4)
    p += 8
    if (tag === 'data' && n === 0xffffffff) n = b.length - p
    if (p + n > b.length) return false
    if (tag === 'fmt ') {
      if (align || n < 16 || b.readUInt16LE(p) !== 1) return false
      const channels = b.readUInt16LE(p + 2)
      const hz = b.readUInt32LE(p + 4)
      const bits = b.readUInt16LE(p + 14)
      align = b.readUInt16LE(p + 12)
      if (![1, 2].includes(channels) || ![8, 16, 24, 32].includes(bits) || hz < 8000 ||
          hz > 96000 || align !== channels * bits / 8 || b.readUInt32LE(p + 8) !== hz * align) return false
    }
    if (tag === 'data') {
      if (found || !align || !n || n % align) return false
      found = true
    }
    p += n + n % 2
  }
  return found
}

function completeMp3(b: Buffer): boolean {
  let p = 0
  if (b.length >= 10 && b.toString('latin1', 0, 3) === 'ID3') {
    const size = b.subarray(6, 10)
    if (size.some(byte => byte > 127)) return false
    p = 10 + size.reduce((n, byte) => n * 128 + byte, 0) + (b[5]! & 16 ? 10 : 0)
  }
  let frames = 0
  while (p < b.length) {
    if (b.length - p === 128 && b.toString('latin1', p, p + 3) === 'TAG') break
    const frame = mp3Frame(b, p)
    if (!frame || (b[p + 1]! & 6) !== 2 || p + frame.length > b.length) return false
    p += frame.length
    frames++
  }
  return frames >= 2
}

async function transcode(
  path: string, extension: string, compose: ComposeRunnerLike, signal?: AbortSignal,
): Promise<Speech | null> {
  const jobId = 'speech-' + randomUUID()
  const file = 'source.' + extension
  try {
    const { inDir, outDir } = await compose.prepare(jobId)
    signal?.throwIfAborted()
    await copyFile(path, join(inDir, file))
    signal?.throwIfAborted()
    const result = await compose.run(jobId, { op: 'speech_track', file }, signal)
    signal?.throwIfAborted()
    const output = result.outputs[0]
    if (result.outputs.length !== 1 || output?.name !== 'speech.mp3' ||
        output.path !== join(outDir, output.name) || output.bytes <= 0 || output.bytes > OUTPUT_CAP.speechTrack)
      return null
    const bytes = await readFile(output.path, { signal })
    if (bytes.length !== output.bytes || !isSpeechTrackHeader(bytes) || !completeMp3(bytes)) return null
    let durationMs = audioDurationMs('audio/mpeg', bytes)
    if (!durationMs || durationMs > speechDurationMs + 500) return null
    // MP3 pads the last frame. At the exact boundary allow only verified padding,
    // never shorten a long recording or trust a shorter container/video duration.
    if (durationMs > speechDurationMs) {
      const probe = await compose.run(jobId, { op: 'probe', file }, signal)
      const info = probe.stdoutJson as { streams?: { codec_type?: string; duration?: string }[] }
      const seconds = Number(info?.streams?.find(s => s.codec_type === 'audio')?.duration)
      if (!Number.isFinite(seconds) || seconds > speechDurationMs / 1000 || durationMs - seconds * 1000 > 500)
        return null
      durationMs = Math.round(seconds * 1000)
    }
    return { bytes, mime: 'audio/mpeg', durationMs }
  } finally {
    await compose.cleanup(jobId).catch(() => {})
  }
}

/** Only accepts paths resolved by the tenant-scoped studio blob store. */
export async function prepareStudioSpeech(
  file: { path: string; mime: string }, compose: ComposeRunnerLike | undefined, signal?: AbortSignal,
): Promise<Speech | null> {
  signal?.throwIfAborted()
  const ext = inputTypes.get(file.mime)
  if (!ext) return null
  try {
    const stat = await lstat(file.path)
    signal?.throwIfAborted()
    if (!stat.isFile() || !stat.size || stat.size > OUTPUT_CAP.final) return null
    if ((ext === 'wav' || ext === 'mp3') && stat.size <= OUTPUT_CAP.speechTrack) {
      const bytes = await readFile(file.path, { signal })
      signal?.throwIfAborted()
      if (bytes.length !== stat.size || !(ext === 'wav' ? completeWav(bytes) : completeMp3(bytes))) return null
      const mime = ext === 'wav' ? 'audio/wav' : 'audio/mpeg'
      const durationMs = audioDurationMs(mime, bytes)
      return durationMs && durationMs <= speechDurationMs ? { bytes, mime, durationMs } : null
    }
    if (!compose?.configured()) return null
    const track = await transcode(file.path, ext, compose, signal)
    signal?.throwIfAborted()
    return track
  } catch (err) {
    signal?.throwIfAborted()
    if (err instanceof Error && err.name === 'AbortError') throw err
    return null
  }
}
