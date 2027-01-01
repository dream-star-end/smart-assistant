// Convert resolved workflow inputs into provider requests. No purchase, network
// call, or mutation of the workspace occurs while planning these requests.
import { MAX_REFERENCE_IMAGES } from '../../billing/image2Run.js'
import type { SubtitleCue } from '../compose/ass.js'
import type { CreativeJob } from '../orchestrator/creativeContract.js'
import type { CreativeRunner } from '../orchestrator/creativeRunner.js'
import { gptImageAdapter } from '../providers/adapters/gptImage.js'
import { studioFlowChannel } from '../providers/flowCapabilities.js'
import { type MediaInput, type MediaOp, type MediaProvider, MediaProviderError, type MediaRequest } from '../providers/types.js'
import { workflowMusicRoute } from './audioNodes.js'
import { clipDuration } from './visualRequest.js'
import type { WorkflowNode, WorkflowNodeKind } from './types.js'
import {
  EDGE_TTS_VOICES as EDGE_VOICES,
  GEMINI_TTS_VOICES as GEMINI_VOICES,
  OPENAI_TTS_VOICES as OPENAI_VOICES,
  matchCanonicalVoice,
} from '../voices/catalog.js'

export interface UpstreamMediaItem {
  nodeId: string
  nodeKind: WorkflowNodeKind
  label: string
  port: string
  takeId: string | null
  blobSha: string
  mime: string | null
  durationMs: number | null
  hasAudio?: boolean
  flowJob?: string
  resumeSnapshotId?: string
  text?: string
}

export interface CollectedInputs {
  texts: string[]
  text: string
  images: UpstreamMediaItem[]
  firstFrame: UpstreamMediaItem | null
  lastFrame: UpstreamMediaItem | null
  refImages: UpstreamMediaItem[]
  videos: UpstreamMediaItem[]
  audios: UpstreamMediaItem[]
  cues: SubtitleCue[]
  cueGroups?: Array<{ nodeId: string; cues: SubtitleCue[] }>
  byPort: Map<string, Array<{ node: WorkflowNode; media: UpstreamMediaItem | null; text: string }>>
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function toAspect(raw: unknown, fallback: '16:9' | '9:16' | '1:1'): '16:9' | '9:16' | '1:1' {
  return raw === '16:9' || raw === '9:16' || raw === '1:1' ? raw : fallback
}

interface VisualInputs {
  node: WorkflowNode
  inputs: CollectedInputs
  projectAspect: '16:9' | '9:16' | '1:1'
}
type SelectProvider = (op: MediaOp) => { provider: MediaProvider; model?: string } | null

export function imageRequest({ node, inputs, projectAspect }: VisualInputs, select: SelectProvider) {
  const prompt = [inputs.text, str(node.config.prompt)].filter(Boolean).join('\n').trim()
  if (!prompt) {
    throw new MediaProviderError('INVALID_INPUT', false, '请填写生图提示词或连接上游提示词节点')
  }
  if (inputs.byPort.get('image')?.some(item => !item.media) ||
      (!inputs.images.length && (node.config.mode === 'i2i' || node.config.mode === 'edit'))) {
    throw new MediaProviderError('INVALID_INPUT', false, '参考图未就绪，无法执行图生图或编辑')
  }
  const op = inputs.images.length ? 'image.edit' : 'image.generate'
  const picked = select(op)
  if (!picked) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      '当前没有可用的图像生成模型通道，请先配置或切换图像服务',
    )
  }
  const rawAspect = str(node.config.aspect)
  const isFlowImageAspect = rawAspect === '4:3' || rawAspect === '3:4'
  const aspect = toAspect(node.config.aspect, projectAspect)
  const maxRefs =
    picked.provider.id === gptImageAdapter.adapter ||
    picked.provider.adapter === gptImageAdapter.adapter
      ? MAX_REFERENCE_IMAGES
      : picked.provider.models().find(m => m.id === picked.model)?.maxSources ?? 6
  if (inputs.images.length > maxRefs) {
    throw new MediaProviderError('INVALID_INPUT', false, `参考图过多，当前模型最多支持 ${maxRefs} 张`)
  }
  const mediaInputs: MediaInput[] = inputs.images.map((img, index) => ({
    role: node.config.mode === 'edit' && index === 0 ? 'source' : 'reference',
    blobSha: img.blobSha,
  }))
  const req: MediaRequest = {
    op,
    ...(picked.model ? { model: picked.model } : {}),
    prompt,
    aspect,
    ...(isFlowImageAspect && studioFlowChannel(picked.provider.adapter)?.kind === 'image'
      ? { flow: { mode: op === 'image.edit' ? 'i2i' : 't2i', aspect: rawAspect } }
      : {}),
    ...(mediaInputs.length > 0 ? { inputs: mediaInputs } : {}),
  }
  return {
    provider: picked.provider,
    req,
    mediaKind: 'image' as const,
    progressLabel: `正在调用 ${picked.provider.label} 生成图像...`,
    extraOutput: { aspect: isFlowImageAspect ? rawAspect : aspect, prompt },
  }
}

function videoOperation(node: WorkflowNode, inputs: CollectedInputs) {
  const wantExtend =
    inputs.videos.length > 0 &&
    (node.config.mode === 'extend' || Boolean(inputs.videos[0]?.resumeSnapshotId))

  if ((!inputs.firstFrame && (inputs.lastFrame || inputs.byPort.has('image'))) ||
      (!inputs.firstFrame && !inputs.refImages.length && (node.config.mode === 'i2v' || node.config.mode === 'r2v')) ||
      inputs.byPort.get('image_ref')?.some(item => !item.media) ||
      (inputs.byPort.has('image_end') && !inputs.lastFrame) ||
      (!wantExtend && node.config.mode === 'extend')) {
    throw new MediaProviderError('INVALID_INPUT', false, '上游视频、首尾帧或参考图未就绪，请核对连线')
  }
  if (wantExtend) return 'video.extend'
  if (inputs.firstFrame || inputs.refImages.length) return 'video.from_image'
  return 'video.from_text'
}

function videoSources(inputs: CollectedInputs, op: MediaOp, maxSources: number) {
  const mediaInputs: MediaInput[] = []
  if (op === 'video.extend') {
    mediaInputs.push({ role: 'source', blobSha: inputs.videos[0]!.blobSha })
  } else if (op === 'video.from_image') {
    if (inputs.firstFrame) {
      mediaInputs.push({ role: 'first_frame', blobSha: inputs.firstFrame.blobSha })
    }
    if (inputs.lastFrame && mediaInputs.length < maxSources) {
      mediaInputs.push({ role: 'last_frame', blobSha: inputs.lastFrame.blobSha })
    }
    for (const ref of inputs.refImages) {
      if (mediaInputs.length >= maxSources) break
      mediaInputs.push({ role: 'reference', blobSha: ref.blobSha })
    }
  }
  return mediaInputs
}

export function videoRequest({ node, inputs, projectAspect }: VisualInputs, select: SelectProvider) {
  const rawPrompt = [inputs.text, str(node.config.prompt)].filter(Boolean).join('\n').trim()
  const aspect = toAspect(node.config.aspect, projectAspect)
  const op = videoOperation(node, inputs)
  const resumeSnapshotId = op === 'video.extend' ? inputs.videos[0]!.resumeSnapshotId : undefined
  const prompt = rawPrompt || (op === 'video.from_image' ? '自然流畅的电影运镜' : '')
  if (!prompt && op === 'video.from_text') {
    throw new MediaProviderError('INVALID_INPUT', false, '请填写视频动作提示词或连接首帧图片')
  }

  const picked = select(op)
  if (!picked) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      `当前没有可用的视频生成模型通道（${op}），请检查配置或切换模型`,
    )
  }
  const modelSpec = picked.provider
    .models()
    .find((m) => (picked.model ? m.id === picked.model : m.isDefault))
  const maxSources = modelSpec?.maxSources ?? (modelSpec?.pricing?.mode === 'quote' ? 3 : 6)

  // A queued graph can outlive the model selection that passed admission.
  // Recheck the actual request, before the provider sees a forced r2v job.
  if (inputs.firstFrame && inputs.refImages.length && studioFlowChannel(picked.provider.adapter)?.kind === 'video') {
    throw new MediaProviderError('INVALID_INPUT', false, 'Flow 的首尾帧与参考图不能混接，请只保留首尾帧或只使用参考图。')
  }
  if (Array.isArray(node.config.castRefs) && inputs.refImages.length > maxSources) {
    throw new MediaProviderError('INVALID_INPUT', false, `角色和场景参考图共 ${inputs.refImages.length} 张，模型上限 ${maxSources}，请减少参考图或先合成多人定妆图。`)
  }
  const mediaInputs = videoSources(inputs, op, maxSources)
  const durationSec = clipDuration(node.config.durationSec, modelSpec, !!inputs.lastFrame)

  const req: MediaRequest = {
    op,
    ...(picked.model ? { model: picked.model } : {}),
    ...(prompt ? { prompt } : {}),
    aspect,
    durationSec,
    ...(mediaInputs.length > 0 ? { inputs: mediaInputs } : {}),
    ...(resumeSnapshotId ? { resumeSnapshotId } : {}),
  }
  return {
    provider: picked.provider,
    req,
    mediaKind: 'video' as const,
    progressLabel: `正在调用 ${picked.provider.label} 生成视频...`,
    extraOutput: { aspect, durationSec, prompt },
  }
}

type Capabilities = ReturnType<CreativeRunner['capabilities']> | null
type CreativeRequest = { job: CreativeJob; sharedAudio: boolean; progressLabel: string }

export function speechRequest(
  node: WorkflowNode, text: string, channel: 'edge' | 'openai' | 'gemini', cap: Capabilities,
): CreativeRequest {
  const voiceRaw = str(node.config.voice) || str(node.config.voiceId)
  const style = str(node.config.emotion) || str(node.config.style) || undefined
  if (channel === 'edge') {
    if (!cap?.edge) {
      throw new MediaProviderError(
        'STUDIO_PROVIDER_UNCONFIGURED',
        false,
        '当前实例未开通 Edge TTS 配音通道（未自动降级到付费通道）',
      )
    }
    const voice = matchCanonicalVoice(EDGE_VOICES, voiceRaw) ?? 'zh-CN-XiaoxiaoNeural'
    return {
      job: { kind: 'edge', prompt: text.slice(0, 2000), voice },
      sharedAudio: Boolean(cap.sharedEdge),
      progressLabel: '正在调用 Edge TTS 生成配音...',
    }
  }
  if (channel === 'openai') {
    if (!(cap?.sharedAudio && cap.openaiReady)) {
      throw new MediaProviderError(
        'STUDIO_PROVIDER_UNCONFIGURED',
        false,
        '当前实例未开通 OpenAI TTS 配音通道（未自动降级到付费通道）',
      )
    }
    const voice = matchCanonicalVoice(OPENAI_VOICES, voiceRaw) ?? 'nova'
    return {
      job: {
        kind: 'voice',
        channel: 'openai',
        prompt: text.slice(0, 3200),
        voice,
        ...(style ? { style } : {}),
      },
      sharedAudio: true,
      progressLabel: '正在调用 OpenAI TTS 生成配音...',
    }
  }
  if (!cap || !((cap.sharedAudio && cap.audioReady) || cap.engine)) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      '当前实例未开通 Gemini TTS 配音通道（未自动降级到付费通道）',
    )
  }
  const voice = matchCanonicalVoice(GEMINI_VOICES, voiceRaw) ?? 'Kore'
  return {
    job: {
      kind: 'voice',
      prompt: text.slice(0, 3200),
      voice,
      ...(style ? { style } : {}),
    },
    sharedAudio: Boolean(cap.sharedAudio && cap.audioReady),
    progressLabel: '正在调用 Gemini TTS 生成配音...',
  }
}

export function musicRequest(node: WorkflowNode, prompt: string, cap: Capabilities): CreativeRequest {
  const route = workflowMusicRoute(node.config.channel, cap)
  if (!route) {
    throw new MediaProviderError(
      'STUDIO_PROVIDER_UNCONFIGURED',
      false,
      'AI 原创配乐通道未配置，可改用「曲库 / 原曲素材」节点选取背景音乐',
    )
  }
  const { channel } = route
  const bpmNum = Number(node.config.bpm)
  const bpm = Number.isFinite(bpmNum) ? Math.max(40, Math.min(220, Math.round(bpmNum))) : undefined
  const instrumental = node.config.instrumental !== false
  const lyrics = !instrumental ? str(node.config.lyrics) || undefined : undefined
  return {
    job: {
      kind: 'music',
      ...(channel ? { channel } : {}),
      prompt: prompt.slice(0, 2000),
      instrumental,
      ...(bpm ? { bpm } : {}),
      ...(lyrics ? { lyrics } : {}),
    },
    sharedAudio: channel !== undefined,
    progressLabel: '正在生成 AI 原创配乐...',
  }
}
