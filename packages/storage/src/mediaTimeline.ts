import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { mediaProbeEnvironment } from './storageRuntimeSettings.js'
import { createLimitRegistry } from '@openclaude/kernel'
import {
  MEDIA_VIDEO_MAX_DURATION_SEC, type MediaChunk, isVideoMediaMime, parseMp4DurationSeconds,
  probeVideoDurationWithFfprobe,
} from './mediaChunker.js'

const run = promisify(execFile)
const SEGMENT_SEC = 60
const limits = createLimitRegistry()
function budget(key: string, value: number, unit: string, rationale: string) {
  const id = `storage.memory_media.${key}`
  limits.register({
    id, domain: 'storage.memory_media', tier: 'L2_budget', unit, value, rationale,
    owner: 'storage', onHit: 'backpressure',
  })
  return limits.resolve(id)
}
const MAX_SEGMENTS = budget('timeline_segments', 120, 'segments', 'Bound converter CPU per recording')
export const TIMELINE_BYTES = budget('timeline_bytes', 128 * 1024 * 1024, 'bytes', 'Bound recording file and converted payload memory')

export function timeline(mimeType: string) {
  return mimeType.startsWith('audio/') || isVideoMediaMime(mimeType)
}

// ffmpeg only receives a local copy of the digest-verified bytes. Permit no
// playlists, device inputs, remote URLs or metadata-derived filenames.
async function clip(
  src: string, dir: string, video: boolean, startSec: number, endSec: number, signal?: AbortSignal,
): Promise<MediaChunk> {
  const out = join(dir, video ? 'clip.mp4' : 'clip.mp3')
  const encode = video
    ? ['-map', '0:v:0', '-map', '0:a:0?', '-vf', "scale='min(960,iw)':-2,fps=6",
        '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-b:v', '640k', '-c:a', 'aac']
    : ['-map', '0:a:0', '-c:a', 'libmp3lame', '-ac', '1']
  await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp3,wav,ogg',
    '-ss', String(startSec), '-i', src, '-t', String(endSec - startSec), '-map_metadata', '-1',
    ...encode, '-b:a', '96k', out,
  ], { cwd: dir, env: { ...mediaProbeEnvironment(), HOME: dir }, signal, timeout: 120_000 })
  const data = await readFile(out, { signal })
  if (!data.length) throw new Error('empty_media_clip')
  return { data, mimeType: video ? 'video/mp4' : 'audio/mpeg', pageStart: null, pageEnd: null, startSec, endSec }
}

export async function timelineChunks(
  src: string, dir: string, mimeType: string, data: Buffer,
  opts: { probe?: () => Promise<number | null>; maxSec?: number; signal?: AbortSignal; only?: { startSec?: number; endSec?: number } },
): Promise<MediaChunk[] | null> {
  const video = isVideoMediaMime(mimeType)
  const duration = opts.probe ? await opts.probe()
    : (parseMp4DurationSeconds(data) ?? await probeVideoDurationWithFfprobe(src, opts.signal))
  const raw = { mimeType, data, pageStart: null, pageEnd: null }
  if (!duration || duration < 0 || !Number.isFinite(duration)) {
    if (opts.only?.startSec !== undefined || data.length > 16 * 1024 * 1024) return null
    return [raw]
  }
  if (opts.maxSec != null && video && duration > opts.maxSec) return null
  // Old rows without offsets represent a complete source, never just its first minute.
  if (opts.only && opts.only.startSec === undefined) return [raw]
  if (duration <= SEGMENT_SEC && data.length <= 16 * 1024 * 1024) {
    if (opts.only && (opts.only.startSec !== 0 || opts.only.endSec !== duration)) return null
    return [{ ...raw, startSec: 0, endSec: duration }]
  }
  if (duration > MAX_SEGMENTS * SEGMENT_SEC) return null
  const chunks: MediaChunk[] = []
  let total = 0
  for (let start = 0; start < duration; start += SEGMENT_SEC) {
    const end = Math.min(start + SEGMENT_SEC, duration)
    if (opts.only && (opts.only.startSec !== start || opts.only.endSec !== end)) continue
    try {
      const chunk = await clip(src, dir, video, start, end, opts.signal)
      total += chunk.data.length
      if (total > TIMELINE_BYTES) return null
      chunks.push(chunk)
    } catch {
      // An installation without transcoding may retain a valid short original.
      if (start === 0 && !opts.only && !opts.signal?.aborted && video && duration <= MEDIA_VIDEO_MAX_DURATION_SEC && data.length <= 16 * 1024 * 1024) {
        return [raw]
      }
      return null
    }
  }
  return chunks.length ? chunks : null
}
