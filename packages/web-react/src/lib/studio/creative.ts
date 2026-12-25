import type { StudioAsset, StudioProjectView, StudioTake } from './types'
export const tools = {
  voice: '单人配音',
  dialogue: '双人对白',
  edge: 'Edge 朗读',
  music: '原创音乐',
  ambient: '环境音',
  sfx: 'AI 音效',
  captions: '转写字幕',
  upscale: '视频超分',
}
export type Tool = keyof typeof tools
export type Job = {
  kind: Tool | 'flow'
  channel?: 'flow-music' | 'api' | 'openai' | 'sound'
  shotId?: string
  prompt?: string
  style?: string
  voice?: string
  voice2?: string
  sourceId?: string
  sound?: string
  seconds?: number
  scale?: string
  instrumental?: boolean
  lyrics?: string
  bpm?: number
  model?: string
  durationSec?: number
  mode?: string
  aspect?: string
  sourceIds?: string[]
}
export interface Placement {
  assetId: string
  shotId: string
  offsetSec: number
  gainDb: number
  kind: Tool
}
export interface CreativeAsset extends StudioAsset {
  meta: {
    source: 'director_tools'
    job: Job & { kind: Tool }
    durationMs?: number
    mime?: string
    cues?: Array<{ startSec: number; endSec: number; text: string }>
  }
}
export function isCreative(a: StudioAsset): a is CreativeAsset {
  return a.meta?.source === 'director_tools' && !!a.meta.job
}
export function creativeTake(view: StudioProjectView, id: string) {
  return view.takes.find((t) => t.ownerKind === 'bible' && t.ownerId === id)
}
export function placements(view: StudioProjectView): Placement[] {
  const data = view.project.settings?.creativeLayers
  return Array.isArray(data) ? data : []
}
export interface CueLayer extends Placement {
  start: number
  end: number
  take?: StudioTake
  name: string
  asset: CreativeAsset
}
export function placedLayers(
  view: StudioProjectView,
  clips: Array<{ shot: { id: string }; start: number }>,
  total: number,
): CueLayer[] {
  return placements(view).flatMap((p) => {
    const clip = clips.find((c) => c.shot.id === p.shotId)
    const asset = view.assets.find((a) => a.id === p.assetId)
    if (!clip || !asset || !isCreative(asset)) return []
    const start = clip.start + p.offsetSec
    return [
      {
        ...p,
        asset,
        start,
        end: Math.min(total, start + (asset.meta.durationMs ?? 0) / 1000),
        take: creativeTake(view, asset.id),
        name: asset.name,
      },
    ]
  })
}
export const fees = {
  voice: 'Gemini TTS · 发送台词到 Google，使用个人 API 额度',
  dialogue: 'Gemini TTS · 发送对白到 Google，使用个人 API 额度',
  music: 'Lyria · 发送描述与歌词到 Google，使用个人 API 额度',
  edge: 'Edge TTS · 发送台词到微软朗读服务',
  ambient: '本地合成 · 不调用外部服务',
  sfx: 'ElevenLabs · 按外部账号计费',
  captions: 'Gemini STT · 上传所选音频到 Google，使用个人 API 额度',
  upscale: 'Google Flow · 直接使用个人账号，4K 会消耗 Flow 积分',
}
export function googleTool(kind: Tool) {
  return kind === 'music' || kind === 'voice' || kind === 'dialogue'
}
export function feeFor(kind: Tool, shared?: boolean | null, channel?: Job['channel']) {
  if (channel === 'sound') return 'OpenAI Sound · 发送至 OpenAI，使用本人订阅额度，沿用工坊项目预算规则'
  if (kind === 'music' && channel === 'flow-music')
    return 'Flow Music · 消耗服务账号订阅积分，不自动转付费 API'
  if (kind === 'voice' && channel === 'openai')
    return 'OpenAI TTS · 台词发送至 OpenAI，按 API 用量计费'
  if (!shared || !googleTool(kind)) return fees[kind]
  return kind === 'music'
    ? 'Lyria · 发送描述与歌词到 Google，使用共享音频池（API 单独计费）'
    : 'Gemini TTS · 台词发送至 Google，按 API 用量计费'
}
export function creativeSrt(asset: CreativeAsset) {
  const stamp = (t: number) =>
    new Date(Math.round(t * 1000)).toISOString().slice(11, 23).replace('.', ',')
  return asset.meta.cues
    ?.map((c, i) => `${i + 1}\n${stamp(c.startSec)} --> ${stamp(c.endSec)}\n${c.text}`)
    .join('\n\n')
}
