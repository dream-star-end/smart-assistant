/** Only attach current, admitted uploads. Never promote prompt/history paths to audio. */
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createLimitRegistry } from '@openclaude/kernel'
import { paths } from '@openclaude/storage'
import { mediaProbeEnvironment } from '@openclaude/storage/launch'
import { CODEX_AUDIO_MAX_BYTES, CODEX_AUDIO_MAX_FILES, type CodexAudioMime } from '../engine/codexAudioInput.js'
import { isPersonalAstra } from '../engine/codexShared.js'
import { allowsPersonalNative, type PersonalNativeTurn } from './personalNative.js'
import type { SavedMedia } from './types.js'

export type CodexAudioBlock = {
  type: 'audio'
  source: { type: 'base64'; media_type: CodexAudioMime; data: string }
}

const limits = createLimitRegistry()
limits.register({
  id: 'gateway.codex_audio.turn_seconds', domain: 'gateway.codex_audio', owner: 'gateway',
  tier: 'L1_protocol', unit: 's', value: 20 * 60, onHit: 'artifact_ref',
  rationale: 'Keep combined compressed recordings within one native audio context budget.',
})
limits.register({
  id: 'gateway.codex_audio.probe_ms', domain: 'gateway.codex_audio', owner: 'gateway',
  tier: 'L2_budget', unit: 'ms', value: 3000, onHit: 'artifact_ref',
  rationale: 'Bound combined metadata-probe time even for multiple corrupt or adversarial uploads.',
})
const durationBudget = limits.resolve('gateway.codex_audio.turn_seconds')
const probeBudget = limits.resolve('gateway.codex_audio.probe_ms')

const mimeAliases = new Map<string, CodexAudioMime>([
  ['audio/wav', 'audio/wav'], ['audio/x-wav', 'audio/wav'], ['audio/wave', 'audio/wav'],
  ['audio/mpeg', 'audio/mpeg'], ['audio/mp3', 'audio/mpeg'],
  ['audio/mp4', 'audio/mp4'], ['audio/m4a', 'audio/mp4'], ['audio/x-m4a', 'audio/mp4'],
  ['audio/ogg', 'audio/ogg'], ['audio/webm', 'audio/webm'],
])

// Use the exact same bytes for validation and submission. Require a direct child
// of the uploads root; no URL fetch, links, special files or unbounded reads.
async function readUpload(file: SavedMedia, remaining: number): Promise<Buffer | null> {
  const root = paths.uploadsDir
  const name = basename(file.path)
  if (file.path !== join(root, name) || await realpath(root) !== root ||
      await realpath(file.path) !== file.path) return null
  // URL-backed saves use the resolved realpath. A different basename would
  // silently accept a symlink resolved earlier by the generic upload path.
  if (file.url && decodeURIComponent(file.url) !== '/api/media/' + name) return null
  const before = await lstat(file.path)
  if (!before.isFile() || before.nlink !== 1 || !before.size || before.size > remaining ||
      before.size !== file.sizeBytes) return null
  const fd = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await fd.stat()
    if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev || st.size !== before.size ||
        st.ctimeMs !== before.ctimeMs || await realpath(file.path) !== file.path) return null
    const bytes = Buffer.alloc(st.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) return null
      offset += bytesRead
    }
    const after = await fd.stat()
    return after.size === st.size && after.ctimeMs === st.ctimeMs ? bytes : null
  } finally {
    await fd.close()
  }
}

// Ordinary PCM WAV (including browser-exported odd-sized chunks) needs no external decoder.
function wavSeconds(b: Buffer): number {
  if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE' ||
      b.readUInt32LE(4) + 8 !== b.length) return 0
  let rate = 0, align = 0, samples = 0
  for (let p = 12; p + 8 <= b.length;) {
    const id = b.toString('latin1', p, p + 4)
    const len = b.readUInt32LE(p + 4)
    p += 8
    if (p + len > b.length) return 0
    if (id === 'fmt ') {
      if (len < 16 || rate || b.readUInt16LE(p) !== 1) return 0
      const channels = b.readUInt16LE(p + 2), bits = b.readUInt16LE(p + 14)
      rate = b.readUInt32LE(p + 4)
      align = b.readUInt16LE(p + 12)
      if (![1, 2].includes(channels) || ![8, 16, 24, 32].includes(bits) ||
          rate < 8000 || rate > 96000 || align !== channels * bits / 8 ||
          b.readUInt32LE(p + 8) !== rate * align) return 0
    } else if (id === 'data') {
      if (!align || !len || len % align) return 0
      samples += len / align
    }
    p += len + len % 2
  }
  return rate ? samples / rate : 0
}

// For compressed media, inspect the container and actual packet durations.
// The probe sees only the bounded bytes on stdin, no path, network or credentials.
// No probe / timeout / unexpected stream is a per-attachment fallback, not a turn error.
async function audioSeconds(mime: CodexAudioMime, b: Buffer, deadline: number): Promise<number> {
  if (mime === 'audio/wav') return wavSeconds(b)
  const timeout = Math.floor(deadline - performance.now())
  if (timeout < 1) return 0
  const format = { 'audio/mpeg': 'mp3', 'audio/mp4': 'mov', 'audio/ogg': 'ogg', 'audio/webm': 'matroska' }[mime]
  if (mime === 'audio/webm' && !b.subarray(0, 64).includes('webm')) return 0
  if (mime === 'audio/mp4' && b.toString('latin1', 4, 8) !== 'ftyp') return 0
  const output = await new Promise<string>((resolve) => {
    const probe = execFile('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'pipe', '-format_whitelist', 'mov,mp3,ogg,matroska,webm',
      '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,duration:packet=duration_time',
      '-of', 'compact=p=1:nk=1', '-i', 'pipe:0',
    ], { env: mediaProbeEnvironment(), timeout, killSignal: 'SIGKILL', maxBuffer: CODEX_AUDIO_MAX_BYTES }, (err, out, stderr) => {
      resolve(err || stderr ? '' : out)
    })
    probe.stdin?.on('error', () => resolve(''))
    probe.stdin?.end(b)
  })
  let streams = 0, duration = 0, packets = 0, matched = false
  for (const line of output.split('\n')) {
    const [kind, value, type, seconds] = line.split('|')
    if (kind === 'stream') {
      if (++streams !== 1 || type !== 'audio' || !value || value === 'unknown') return 0
      duration = Number(seconds) || 0
    } else if (kind === 'packet') {
      packets += Number(value) || 0
    } else if (kind === 'format') {
      matched = value?.split(',')[0] === format
      duration = Math.max(duration, Number(type) || 0)
    }
  }
  return matched && streams === 1 && packets > 0 ? Math.max(duration, packets) : 0
}

export async function prepareCodexAudio(opts: PersonalNativeTurn & {
  saved: readonly SavedMedia[]
  model?: string
}): Promise<{ blocks: CodexAudioBlock[]; hints: Map<number, string> } | undefined> {
  const { saved, authority, model } = opts
  if (!saved.some(m => m.kind === 'audio') || !allowsPersonalNative(opts) ||
      !isPersonalAstra(authority?.canonicalModel ?? model) || (model && !isPersonalAstra(model))) return

  const blocks: CodexAudioBlock[] = []
  const hints = new Map<number, string>()
  const deadline = performance.now() + probeBudget
  let remaining = CODEX_AUDIO_MAX_BYTES, seconds = durationBudget
  for (const file of saved) {
    if (file.kind !== 'audio') continue
    const skip = (reason: string) => hints.set(file.mediaIndex, '未附入原声：' + reason)
    if (blocks.length >= CODEX_AUDIO_MAX_FILES) { skip('超出本轮录音数量上限'); continue }
    if (file.sizeBytes && file.sizeBytes > remaining) { skip('超出本轮音频大小上限'); continue }
    try {
      const mime = mimeAliases.get(file.mimeType.split(';')[0]!.trim().toLowerCase())
      if (!mime) { skip('不支持该格式'); continue }
      const bytes = await readUpload(file, remaining)
      if (!bytes) { skip('文件不可读或已变化'); continue }
      const duration = await audioSeconds(mime, bytes, deadline)
      if (!Number.isFinite(duration) || duration <= 0) { skip('无法确认格式、音轨或时长'); continue }
      if (duration > seconds) { skip('超出本轮音频时长上限'); continue }
      remaining -= bytes.length
      seconds -= duration
      blocks.push({ type: 'audio', source: { type: 'base64', media_type: mime, data: bytes.toString('base64') } })
      hints.set(file.mediaIndex, '对应本轮第 ' + blocks.length + ' 段原声音频')
    } catch {
      skip('文件无法读取或校验')
    }
  }
  return { blocks, hints }
}
