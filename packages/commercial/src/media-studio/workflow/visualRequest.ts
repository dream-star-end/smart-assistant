import { HttpError } from '../../http/util.js'
import { flowVideoControls, studioFlowChannel } from '../providers/flowCapabilities.js'
import type { ProviderRegistry } from '../providers/registry.js'
import { defaultModelFor, kindOf, supportsOp, type MediaOp, type StudioUser, type ModelInfo } from '../providers/types.js'
import type { WorkflowEdge, WorkflowNode } from './types.js'

function id(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

/** A concrete choice is a constraint, not consent to bill an unrelated default model. */
export function pickVisual(
  providers: ProviderRegistry,
  user: StudioUser,
  op: MediaOp,
  settings: Record<string, unknown>,
  config: Record<string, unknown>,
) {
  const kind = kindOf(op)
  const candidates = providers.candidates(kind, op, user, { includeOffline: true })
  const pinned = Boolean(id(config.provider) || id(config.model))
  const providerId = pinned ? id(config.provider) : id(settings[kind + 'Provider'])
  const model = pinned ? id(config.model) : id(settings[kind + 'Model'])
  const exact = candidates.find(
    (p) => (!providerId || p.id === providerId) && supportsOp(p, op, model || undefined),
  )
  if (exact) return { provider: exact, model: model || defaultModelFor(exact, op)?.id }
  if (pinned) return null
  // Unpinned node: if the project default only lacks support for this sub-op
  // (e.g. image.edit / video.extend), fall back to a compatible provider/model.
  const sameProvider = providerId
    ? candidates.find((p) => p.id === providerId && supportsOp(p, op))
    : undefined
  if (sameProvider) return { provider: sameProvider, model: defaultModelFor(sameProvider, op)?.id }
  const configured = providerId ? providers.get(providerId) : undefined
  if (configured && supportsOp(configured, op, model || undefined)) return null
  const fallback = candidates[0]
  if (!fallback) return null
  return { provider: fallback, model: defaultModelFor(fallback, op)?.id }
}

export function videoLimits(model?: ModelInfo, endFrame = false) {
  const rule = model?.pricing
  const min = rule && 'minSec' in rule ? rule.minSec ?? 1 : 1
  const max = rule && 'maxSec' in rule ? rule.maxSec ?? 15 : 15
  const step = model?.durationStep ?? flowVideoControls(model?.id)?.durationStep ?? 1
  return { min, max: endFrame ? Math.min(max, model?.maxEndFrameSec ?? max) : max, step }
}

export function clipDuration(value: unknown, model?: ModelInfo, endFrame = false) {
  const { min, max, step } = videoLimits(model, endFrame)
  if (value === undefined || value === null || value === '') {
    const def = Math.max(min, Math.min(max, step === 2 ? 6 : 5))
    const aligned = def <= min ? min : min + Math.ceil((def - min) / step) * step
    const maxAligned = min + Math.floor((max - min) / step) * step
    return Math.min(maxAligned, Math.max(min, aligned))
  }
  const duration = typeof value === 'boolean' ? Number.NaN : Number(value)
  const rule = model?.pricing
  const rawMax = rule && 'maxSec' in rule ? rule.maxSec ?? 15 : 15
  const hardMax = Math.max(max, rawMax) + step
  if (!Number.isFinite(duration) || duration <= 0 || duration > hardMax) {
    const range = step === 1 ? min + '–' + max : Array.from(
      { length: Math.floor((max - min) / step) + 1 }, (_, i) => min + i * step,
    ).join('、')
    throw new HttpError(400, 'INVALID_INPUT', '视频时长 ' + String(value) + 's 不可用，' +
      (endFrame ? '带尾帧时' : '') + '请选择 ' + range + ' 秒')
  }
  const whole = Math.ceil(duration)
  const aligned = whole <= min ? min : min + Math.ceil((whole - min) / step) * step
  const maxAligned = min + Math.floor((max - min) / step) * step
  return Math.min(maxAligned, Math.max(min, aligned))
}

export function validateVisual(
  node: WorkflowNode,
  edges: readonly WorkflowEdge[],
  providers: ProviderRegistry | undefined,
  user: StudioUser,
  settings: Record<string, unknown>,
  director = false,
) {
  if (director && node.kind === 'source_asset' && node.config.assetId &&
      edges.some(e => e.sourceNodeId === node.id && e.sourcePort !== node.config.mediaKind)) {
    throw new HttpError(400, 'INVALID_INPUT', '「' + node.label + '」输出端口与附件类型不一致')
  }
  if (node.kind !== 'gen_image' && node.kind !== 'gen_video') return
  const image = node.kind === 'gen_image'
  const ports = edges.filter(e => e.targetNodeId === node.id).map(e => e.targetPort)
  const first = ports.includes('image')
  const last = ports.includes('image_end')
  const refs = ports.includes('image_ref')
  const sources = ports.filter(port => port === 'image' || port === 'image_ref' || port === 'image_end').length
  const { config } = node
  const mode = id(config.mode)
  const error = (message: string): never => {
    throw new HttpError(400, 'INVALID_INPUT', '「' + node.label + '」' + message)
  }
  if (image) {
    if ((mode === 'i2i' || mode === 'edit') && !first) error('图生图或编辑必须把原图接到 image 端口')
    if (director && mode && !['t2i', 'i2i', 'edit', 'auto'].includes(mode)) error('请选择 t2i、i2i 或 edit')
  } else {
    if (last && !first) error('尾帧 image_end 需要同时连接首帧 image')
    if (mode === 'i2v' && !first && !refs) error('图生视频需要首帧或参考图；纯文字请使用 t2v')
    if (director && mode === 't2v' && (first || refs)) error('已有图片输入，请选择 i2v 或 r2v，不要指定 t2v')
    if (director && mode === 'i2v' && refs && !first) error('只连接了参考图，请选择 r2v 或把首帧接到 image')
    if (mode === 'r2v' && !refs) error('参考图生视频需要连接 image_ref')
    if (mode === 'extend' && !ports.includes('video')) error('视频延长需要连接源视频')
    if (mode === 'extend' && (first || refs)) error('视频延长不能同时指定首帧或参考图')
    if (director && ports.includes('video') && mode !== 'extend') error('源视频端口仅用于 extend，图生视频请先抽帧')
    if (director && mode && !['t2v', 'i2v', 'r2v', 'extend', 'auto'].includes(mode)) error('请选择 t2v、i2v、r2v 或 extend')
  }
  const op = image ? first ? 'image.edit' : 'image.generate'
    : mode === 'extend' ? 'video.extend' : first || refs ? 'video.from_image' : 'video.from_text'
  const picked = providers && pickVisual(providers, user, op, settings, config)
  const model = picked?.provider.models().find(m => m.id === picked.model)
  if (last && model?.id === 'muse-video') error('Muse 不支持指定尾帧，请改选支持首尾帧的模型')
  if (!image) clipDuration(config.durationSec, model, last)
  if (providers && !picked && (id(config.model) || id(config.provider))) {
    error('指定模型不可用或不支持 ' + op + '，请重新选择模型')
  }
  if (director && picked?.provider.status(user).state === 'offline') {
    error('所选模型离线，请根据当前可用通道重新选择，用户指定时先询问')
  }
  const flowVideo = !image && studioFlowChannel(picked?.provider.adapter)?.kind === 'video'
  // Flow selects r2v as soon as it sees any reference; mixing it with a frame
  // silently loses the requested starting/ending pose. Correct the proposal before saving.
  if (director && first && refs && (flowVideo || studioFlowChannel(config.provider)?.kind === 'video' ||
      flowVideoControls(config.model))) {
    error('Flow 的首尾帧与 image_ref 不能混接。要固定起点，请先用参考图制作首帧，只接 image；仅锁定身份请用 r2v。')
  }
  const allowedAspects = image
    ? ['16:9', '9:16', '1:1', '4:3', '3:4']
    : flowVideo
      ? ['16:9', '9:16']
      : ['16:9', '9:16', '1:1']
  if (config.aspect && !allowedAspects.includes(String(config.aspect))) {
    error(
      image
        ? '图片画幅仅支持 16:9、9:16、1:1、4:3 或 3:4'
        : flowVideo
          ? 'Flow 视频仅支持 16:9 或 9:16'
          : '画幅仅支持 16:9、9:16 或 1:1',
    )
  }
  if (model?.maxSources && sources > model.maxSources && (director || image || flowVideoControls(model.id))) {
    error('当前模型最多可接入 ' + model.maxSources + ' 张图片，请减少参考图')
  }
}
