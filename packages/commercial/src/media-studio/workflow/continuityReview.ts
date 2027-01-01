// Evidence from the *rendered* occurrence map. The same source node can be
// reused in several places, and automatic seam trims shift source time.
import type { SubtitleCue } from '../compose/ass.js'
import { REVIEW_CLIP_POINTS, type PreparedVideoReviewMedia } from './videoReviewPrep.js'

export interface ReviewedClip {
  clipId: string
  nodeId?: string
  startSec: number
  endSec: number
  inSec: number
  outSec: number
}

interface ReviewPoint {
  number: number
  clipId: string
  nodeId?: string
  atSec: number
  sourceSec: number
}

const categories = ['identity', 'age', 'wardrobe', 'scene', 'action', 'gaze', 'emotion', 'dialogue', 'lip_sync'] as const
type Category = typeof categories[number]

export interface ContinuityFinding extends ReviewPoint {
  category: Category
  evidence: string
  suggestion: string
  compare?: ReviewPoint
  /** Playback context. Not permission to trim or generate anything. */
  startSec: number
  endSec: number
}

export interface ReviewCoverage {
  durationSec: number
  sampleTimesSec?: number[]
  videoDurationSec?: number
  audioDurationSec?: number
}

const round2 = (sec: number): number => Math.round(sec * 100) / 100

export function reviewCoverage(
  prepared: PreparedVideoReviewMedia, durationSec: number, heard: boolean,
): ReviewCoverage {
  return {
    durationSec,
    ...(prepared.videoDurationSec ? { videoDurationSec: Math.min(prepared.videoDurationSec, durationSec) } : {}),
    ...(heard && prepared.audioDurationSec ? { audioDurationSec: Math.min(prepared.audioDurationSec, durationSec) } : {}),
    ...(prepared.sampledPoints === REVIEW_CLIP_POINTS.length
      ? { sampleTimesSec: REVIEW_CLIP_POINTS.map(point => round2(point * durationSec)) } : {}),
  }
}

/** For both opt-in final QA and director re-inspection of an existing take. */
export function continuityPrompt(
  clips: readonly ReviewedClip[] | undefined,
  coverage: ReviewCoverage,
  cues?: readonly SubtitleCue[],
  castByNode?: ReadonlyMap<string, string>,
): string {
  if (!clips?.length) return ''
  const shots = clips.map((clip, clipIndex) => ({
    clipIndex, ...clip, cast: clip.nodeId ? castByNode?.get(clip.nodeId)?.slice(0, 240) : undefined,
  }))
  return [
    `镜头时间表（clipIndex 从 0 开始；startSec/endSec 是成片时间，inSec/outSec 是源素材时间）：${JSON.stringify(shots)}`,
    cues?.length ? `本版字幕参考（秒、角色、文字，仅供对照，不能替代实听）：${JSON.stringify(cues.slice(0, 80).map(c => [c.startSec, c.speaker, c.text.slice(0, 64)]))}` : '',
    '对照相邻镜、同角色再次出场与本镜角色设定：辨别有意的闪回、换装、年龄跨度、画外音和反打，不把它们误判为穿帮。',
    'continuity 最多 8 条：identity 角色、age 年龄阶段、wardrobe 服装发型、scene 场景道具、action 动作方向、gaze 视线轴线、emotion 表情、dialogue 台词遗漏/重复/抢话/声线情绪、lip_sync 可见说话人口型疑似错位。检查不到不猜；口型只能指出疑点，不能断言毫秒偏移。',
    '每条写 {"category":"age","atSec":成片秒数,"compareSec":另一镜成片秒数,"evidence":"具体差异","suggestion":"最小局部修改"}。跨镜必须给出两处实证，单点缺陷省略 compareSec。叠化重叠区仅写入普通问题。不能以裁切代替内容修复。',
    coverage.sampleTimesSec ? `仅有抽帧，画面时间只可用 ${coverage.sampleTimesSec.join('、')} 秒，不判断连续动作或口型。` : '',
  ].filter(Boolean).join('\n')
}

function pointAt(
  atSec: unknown, category: Category, clips: readonly ReviewedClip[], coverage: ReviewCoverage,
): ReviewPoint | undefined {
  if (typeof atSec !== 'number' || !Number.isFinite(atSec) || atSec < 0 || atSec >= coverage.durationSec) return
  // Audio-only dialogue may be located between sampled frames. Mouth movement
  // needs both streams and is still only a lead for high-fps verification.
  if ((category === 'dialogue' || category === 'lip_sync') && atSec >= (coverage.audioDurationSec ?? 0)) return
  if (category !== 'dialogue' && atSec >= (coverage.videoDurationSec ?? 0)) {
    if (category === 'lip_sync' || category === 'action' || !coverage.sampleTimesSec?.includes(atSec)) return
  }
  const matches = clips.filter(c => c.startSec <= atSec && atSec < c.endSec)
  if (matches.length !== 1) return
  const clip = matches[0]!
  const sourceSec = round2(clip.inSec + atSec - clip.startSec)
  if (!Number.isFinite(sourceSec) || sourceSec < clip.inSec || sourceSec >= clip.outSec) return
  return {
    number: clips.indexOf(clip) + 1, clipId: clip.clipId, atSec, sourceSec,
    ...(clip.nodeId ? { nodeId: clip.nodeId } : {}),
  }
}

export function parseContinuity(
  raw: unknown, clips: readonly ReviewedClip[] | undefined, coverage: ReviewCoverage,
): ContinuityFinding[] {
  if (!clips?.length || !Array.isArray(raw)) return []
  const findings: ContinuityFinding[] = []
  for (const item of raw.slice(0, 8)) {
    if (!item || !categories.includes(item.category) || typeof item.evidence !== 'string' ||
        typeof item.suggestion !== 'string' || !item.evidence.trim() || !item.suggestion.trim()) continue
    const category: Category = item.category
    const point = pointAt(item.atSec, category, clips, coverage)
    if (!point || (item.clipId !== undefined && item.clipId !== point.clipId) ||
        (item.clipIndex !== undefined && item.clipIndex !== point.number - 1)) continue
    const compare = pointAt(item.compareSec, category, clips, coverage)
    if (item.compareSec !== undefined && (!compare || compare.number === point.number)) continue
    findings.push({
      ...point, category, ...(compare ? { compare } : {}),
      evidence: item.evidence.trim().slice(0, 200), suggestion: item.suggestion.trim().slice(0, 160),
      startSec: Math.max(0, round2(point.atSec - 1.5)), endSec: Math.min(coverage.durationSec, round2(point.atSec + 1.5)),
    })
  }
  return findings
}
