import { copyFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLimitRegistry, type LimitTier } from '@openclaude/kernel'
import sharp, { type OverlayOptions } from 'sharp'

import type { DirectorInlineMedia } from '../../grok/visionPorts.js'
import { STUDIO_CODEX_DIRECTOR } from '../../grok/visionProxy.js'
import type { ComposeRunnerLike } from '../orchestrator/compose.js'
import { MediaProviderError } from '../providers/types.js'

const limits = createLimitRegistry()
function reg(id: string, value: number, unit: string, tier: LimitTier, rationale: string): number {
  limits.register({
    id,
    value,
    unit,
    tier,
    rationale,
    onHit: 'fail_loud',
    domain: 'commercial.media_studio',
    owner: 'commercial-studio',
  })
  return limits.resolve(id)
}

export const reviewProxyMaxBytes = reg(
  'studio_video_review.proxy_max_bytes',
  4 * 1024 * 1024,
  'bytes',
  'L0_physical',
  'Bound inline compressed MP4 review proxy sent to native-video director models.',
)
const reviewAudioMaxBytes = reg(
  'studio_video_review.audio_max_bytes',
  4 * 1024 * 1024,
  'bytes',
  'L0_physical',
  'Bound inline WAV audio track sent alongside 6-frame contact sheets to Codex review models.',
)
const reviewSheetMaxBytes = reg(
  'studio_video_review.sheet_max_bytes',
  6 * 1024 * 1024,
  'bytes',
  'L0_physical',
  'Bound JPEG contact sheet sent to vision models.',
)

/** Sample points across full clip, explicitly covering head (0-10%) and tail (85-100%) dead-frame zones. */
export const REVIEW_CLIP_POINTS = [0.02, 0.2, 0.4, 0.6, 0.8, 0.98] as const

export type VideoReviewMode = 'native_video' | 'frames_and_audio' | 'frames_only'

export interface PrepareVideoReviewMediaArgs {
  compose: ComposeRunnerLike
  videoPath: string
  durationSec: number
  modelId: string
  refBuffers?: Buffer[]
  jobIdPrefix: string
  signal?: AbortSignal
}

export interface PreparedVideoReviewMedia {
  mode: VideoReviewMode
  image?: { mediaType: 'image/jpeg'; data: string }
  media?: DirectorInlineMedia
  hasAudio: boolean
  sampledPoints: number
  candidateLabels?: string[]
  referenceLabels?: string[]
}

const SHEET_BG = { r: 24, g: 24, b: 27, alpha: 1 }

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted || (err instanceof Error && err.name === 'AbortError'))
}

/** ComposeRunner enforces `/^[a-z0-9][a-z0-9-]{7,63}$/`. */
function makeReviewJobId(prefix: string, suffix: string): string {
  const cleanSuffix = suffix.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 10) || 'rev'
  const cleanPrefix = prefix
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  const maxPrefixLen = Math.max(4, 62 - cleanSuffix.length)
  const head = (cleanPrefix || 'vrev').slice(0, maxPrefixLen).replace(/-+$/g, '') || 'vrev'
  const combined = `${head}-${cleanSuffix}`
  return combined.length >= 8 ? combined : `${combined}-00000000`.slice(0, 8)
}

export function videoReviewCapabilityForModel(modelId: string): VideoReviewMode {
  const id = modelId.trim()
  if (/^antigravity-/i.test(id)) return 'native_video'
  if (id === STUDIO_CODEX_DIRECTOR || /^gpt-/i.test(id)) return 'frames_and_audio'
  return 'frames_only'
}

function labelBadge(text: string): Buffer {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="72" height="40"><rect width="72" height="40" rx="6" fill="#000" fill-opacity="0.7"/><text x="36" y="28" font-family="sans-serif" font-size="24" font-weight="700" fill="#fff" text-anchor="middle">${text}</text></svg>`,
  )
}

async function tileBuffer(img: Buffer, w: number, h: number): Promise<Buffer> {
  return sharp(img).resize(w, h, { fit: 'contain', background: SHEET_BG }).png().toBuffer()
}

async function encodeBoundedJpeg(
  layers: OverlayOptions[],
  width: number,
  height: number,
): Promise<Buffer> {
  const png = await sharp({ create: { width, height, channels: 3, background: SHEET_BG } })
    .composite(layers)
    .png()
    .toBuffer()
  for (const quality of [85, 70, 55]) {
    const jpeg = await sharp(png).jpeg({ quality }).toBuffer()
    if (jpeg.length <= reviewSheetMaxBytes) return jpeg
  }
  throw new Error('video review contact sheet over the vision size limit')
}

async function buildReviewContactSheet(
  candidates: Buffer[],
  references: Buffer[],
): Promise<{ jpeg: Buffer; candidates: string[]; references: string[] }> {
  const cands = candidates.slice(0, 6)
  if (cands.length < 1) throw new Error('at least 1 candidate frame is required')
  const refs = references.slice(0, 3)
  const cols = cands.length === 1 ? 1 : cands.length <= 4 ? 2 : 3
  const cell = cols === 1 ? 1280 : cols === 2 ? 704 : 512
  const rows = Math.ceil(cands.length / cols)
  const mainW = cell * cols
  const mainH = cell * rows
  const refSize = refs.length ? Math.min(cols === 3 ? 340 : 400, Math.floor(mainH / refs.length)) : 0
  const width = mainW + (refs.length ? refSize + 16 : 0)
  const height = Math.max(mainH, refSize * refs.length)

  const layers: OverlayOptions[] = []
  const candidateLabels: string[] = []
  for (const [i, buf] of cands.entries()) {
    const left = (i % cols) * cell
    const top = Math.floor(i / cols) * cell
    const tag = `F${i + 1}`
    layers.push({ input: await tileBuffer(buf, cell, cell), left, top })
    layers.push({ input: labelBadge(tag), left: left + 8, top: top + 8 })
    candidateLabels.push(tag)
  }

  const refLabels: string[] = []
  for (const [i, buf] of refs.entries()) {
    const left = mainW + 16
    const top = i * refSize
    const tag = `R${i + 1}`
    layers.push({ input: await tileBuffer(buf, refSize, refSize), left, top })
    layers.push({ input: labelBadge(tag), left: left + 8, top: top + 8 })
    refLabels.push(tag)
  }

  const jpeg = await encodeBoundedJpeg(layers, width, height)
  return { jpeg, candidates: candidateLabels, references: refLabels }
}

async function buildReferenceAnchorSheet(
  references: Buffer[],
): Promise<{ jpeg: Buffer; labels: string[] }> {
  const refs = references.slice(0, 3)
  const cell = refs.length === 1 ? 960 : 600
  const width = cell * refs.length
  const height = cell
  const layers: OverlayOptions[] = []
  const labels: string[] = []
  for (const [i, buf] of refs.entries()) {
    const left = i * cell
    const tag = `R${i + 1}`
    layers.push({ input: await tileBuffer(buf, cell, cell), left, top: 0 })
    layers.push({ input: labelBadge(tag), left: left + 8, top: 8 })
    labels.push(tag)
  }
  const jpeg = await encodeBoundedJpeg(layers, width, height)
  return { jpeg, labels }
}

async function tryBuildReviewProxy(
  compose: ComposeRunnerLike,
  videoPath: string,
  durationSec: number,
  jobId: string,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  try {
    const { inDir } = await compose.prepare(jobId)
    await copyFile(videoPath, join(inDir, 'clip.mp4'))
    const maxDurationSec = Math.min(90, Math.max(1, Math.ceil(durationSec)))
    const out = await compose.run(
      jobId,
      { op: 'review_proxy', file: 'clip.mp4', maxDurationSec, fps: 2, height: 360 },
      signal,
    )
    const item = out.outputs.find((o) => o.name === 'review.mp4')
    if (!item) return null
    const buf = await readFile(item.path)
    if (buf.length === 0 || buf.length > reviewProxyMaxBytes) return null
    return buf
  } catch (err) {
    if (isAbortError(err, signal)) throw err
    return null
  } finally {
    await compose.cleanup(jobId).catch(() => {})
  }
}

async function extractReviewFrames(
  compose: ComposeRunnerLike,
  videoPath: string,
  durationSec: number,
  refBuffers: Buffer[],
  jobId: string,
  signal?: AbortSignal,
): Promise<{ jpeg: Buffer; candidates: string[]; references: string[] }> {
  try {
    const { inDir } = await compose.prepare(jobId)
    await copyFile(videoPath, join(inDir, 'clip.mp4'))
    const times = REVIEW_CLIP_POINTS.map((p) => round2(p * durationSec))
    const out = await compose.run(jobId, { op: 'frames', file: 'clip.mp4', times }, signal)
    const frames = await Promise.all(
      times.map(async (_t, i) => {
        const item = out.outputs.find((o) => o.name === `frame-${i}.png`)
        if (!item) throw new MediaProviderError('QA_FRAMES', true, '视频抽帧失败')
        return readFile(item.path)
      }),
    )
    return await buildReviewContactSheet(frames, refBuffers)
  } finally {
    await compose.cleanup(jobId).catch(() => {})
  }
}

async function tryExtractReviewAudio(
  compose: ComposeRunnerLike,
  videoPath: string,
  durationSec: number,
  jobId: string,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  try {
    const { inDir } = await compose.prepare(jobId)
    await copyFile(videoPath, join(inDir, 'clip.mp4'))
    const maxDurationSec = Math.min(60, Math.max(1, Math.ceil(durationSec)))
    const out = await compose.run(
      jobId,
      { op: 'review_audio', file: 'clip.mp4', maxDurationSec },
      signal,
    )
    const item = out.outputs.find((o) => o.name === 'audio.wav')
    if (!item) return null
    const buf = await readFile(item.path)
    if (buf.length === 0 || buf.length > reviewAudioMaxBytes) return null
    return buf
  } catch (err) {
    if (isAbortError(err, signal)) throw err
    return null
  } finally {
    await compose.cleanup(jobId).catch(() => {})
  }
}

/** Fail-soft ffprobe duration lookup for uploaded/unprobed videos. */
export async function probeVideoDurationSec(
  compose: ComposeRunnerLike,
  videoPath: string,
  jobIdPrefix: string,
  fallbackSec = 10,
  signal?: AbortSignal,
): Promise<number> {
  const jobId = makeReviewJobId(jobIdPrefix, 'pr')
  try {
    const { inDir } = await compose.prepare(jobId)
    await copyFile(videoPath, join(inDir, 'clip.mp4'))
    const out = await compose.run(jobId, { op: 'probe', file: 'clip.mp4' }, signal)
    const json = out.stdoutJson as {
      format?: { duration?: unknown }
      streams?: Array<{ codec_type?: unknown; duration?: unknown }>
    } | null
    const vidDur = Number(json?.streams?.find((s) => s?.codec_type === 'video')?.duration)
    if (Number.isFinite(vidDur) && vidDur > 0) return vidDur
    const fmtDur = Number(json?.format?.duration)
    if (Number.isFinite(fmtDur) && fmtDur > 0) return fmtDur
    return fallbackSec
  } catch (err) {
    if (isAbortError(err, signal)) throw err
    return fallbackSec
  } finally {
    await compose.cleanup(jobId).catch(() => {})
  }
}

export async function prepareVideoReviewMedia(
  args: PrepareVideoReviewMediaArgs,
): Promise<PreparedVideoReviewMedia> {
  const capability = videoReviewCapabilityForModel(args.modelId)
  const refs = (args.refBuffers ?? []).slice(0, 3)
  const durationSec = Number.isFinite(args.durationSec) && args.durationSec > 0 ? args.durationSec : 5

  if (capability === 'native_video') {
    const proxy = await tryBuildReviewProxy(
      args.compose,
      args.videoPath,
      durationSec,
      makeReviewJobId(args.jobIdPrefix, 'vp'),
      args.signal,
    )
    if (proxy) {
      const refSheet = refs.length > 0 ? await buildReferenceAnchorSheet(refs) : null
      return {
        mode: 'native_video',
        ...(refSheet
          ? {
              image: { mediaType: 'image/jpeg', data: refSheet.jpeg.toString('base64') },
              referenceLabels: refSheet.labels,
            }
          : {}),
        media: { video: { mediaType: 'video/mp4', data: proxy.toString('base64') } },
        hasAudio: true,
        sampledPoints: 0,
      }
    }
    const fallbackSheet = await extractReviewFrames(
      args.compose,
      args.videoPath,
      durationSec,
      refs,
      makeReviewJobId(args.jobIdPrefix, 'vf'),
      args.signal,
    )
    return {
      mode: 'frames_only',
      image: { mediaType: 'image/jpeg', data: fallbackSheet.jpeg.toString('base64') },
      hasAudio: false,
      sampledPoints: REVIEW_CLIP_POINTS.length,
      candidateLabels: fallbackSheet.candidates,
      referenceLabels: fallbackSheet.references,
    }
  }

  const sheet = await extractReviewFrames(
    args.compose,
    args.videoPath,
    durationSec,
    refs,
    makeReviewJobId(args.jobIdPrefix, 'vf'),
    args.signal,
  )
  const image = { mediaType: 'image/jpeg' as const, data: sheet.jpeg.toString('base64') }

  if (capability === 'frames_and_audio') {
    const audio = await tryExtractReviewAudio(
      args.compose,
      args.videoPath,
      durationSec,
      makeReviewJobId(args.jobIdPrefix, 'va'),
      args.signal,
    )
    if (audio) {
      return {
        mode: 'frames_and_audio',
        image,
        media: { audio: { mediaType: 'audio/wav', data: audio.toString('base64') } },
        hasAudio: true,
        sampledPoints: REVIEW_CLIP_POINTS.length,
        candidateLabels: sheet.candidates,
        referenceLabels: sheet.references,
      }
    }
  }

  return {
    mode: 'frames_only',
    image,
    hasAudio: false,
    sampledPoints: REVIEW_CLIP_POINTS.length,
    candidateLabels: sheet.candidates,
    referenceLabels: sheet.references,
  }
}

export function buildVideoReviewGuidance(
  mode: VideoReviewMode,
  hasAudio: boolean,
  refCount: number,
): string {
  const refRange = refCount > 1 ? `R1–R${refCount}` : 'R1'
  const anchorNote =
    refCount > 0
      ? `附带参考锚点图 ${refRange}，请重点对照核验人物身份/服装一致性、场景光影连贯性、衔接跳变。`
      : ''

  if (mode === 'native_video') {
    return [
      `输入为压缩原生视频流（含连续画面与原生音轨）。${anchorNote}`,
      '请同时审查：',
      '① 画面连贯性、主体身份/服装一致性、手脚/物理畸变、穿模闪烁与字幕清晰度/叠字；',
      '② 片头起幅冻结/黑帧（0–10%）与片尾收束崩坏/停顿（85–100%）废帧区；',
      '③ 音频清晰度、口播音画同步（抢拍/吞字/漂移）、爆音/截断及 BGM 闪避人声平衡。',
    ].join('\n')
  }

  if (mode === 'frames_and_audio' && hasAudio) {
    return [
      `输入包含按全片 2%/20%/40%/60%/80%/98% 抽取的 6 帧拼图（F1–F6）以及原生 WAV 音轨。${anchorNote}`,
      '请同时审查：',
      '① 画面连贯性、主体身份/服装一致性、手脚/物理畸变与字幕清晰度/叠字；',
      '② 片头起幅冻结/黑帧（F1，0–10%）与片尾收束崩坏/停顿（F6，85–100%）废帧区；',
      '③ 音频清晰度、口播音画同步（抢拍/吞字/漂移）、爆音/截断及 BGM 闪避人声平衡。',
    ].join('\n')
  }

  return [
    `输入为按全片 2%/20%/40%/60%/80%/98% 抽取的 6 帧拼图（F1–F6；本次未附带音轨，请勿臆测声音表现）。${anchorNote}`,
    '请重点审查：',
    '① 画面连贯性、主体身份/服装一致性、手脚/物理畸变、穿模闪烁与字幕清晰度/叠字；',
    '② 片头起幅冻结/黑帧（F1，0–10%）与片尾收束崩坏/停顿（F6，85–100%）废帧区。',
  ].join('\n')
}
