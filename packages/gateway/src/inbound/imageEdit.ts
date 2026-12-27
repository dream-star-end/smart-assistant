/**
 * Inbound Image 2 annotated-edit / outpaint deterministic relay stage (OCV5-928).
 * Uses async FS + injected relayFetch / relayConfig so this module stays pure L3 runtime.
 */
import { access, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import sharp from 'sharp'
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import { isCodexEngineModel, type OutboundMessage } from '@openclaude/protocol'
import { paths, type AgentDef } from '@openclaude/storage'
import {
  isOutpaintAspect,
  normalizeImageEditMask,
  orientedImageDimensions,
  outpaintTargetDimensions,
  type OutpaintAspect,
} from '../media/imageProcessing.js'
import { V3_CODEX_RELAY_PREFIX } from '../v3CodexRelay.js'
import type { ExternalTurnGuard } from '../session/types.js'
import type { AgentSession } from '../sessionTypes.js'
import type { PromptQueueTurnLifecycle } from '../promptQueueCoordinator.js'
import type {
  ExtendedInboundMessage,
  ExternalImageEditQueueState,
  InboundDispatchHost,
  OutboundFrameBuilders,
  SavedMedia,
} from './types.js'
import type { RejectInboundFn } from './mediaPrepare.js'

type RawImageEdit = NonNullable<ExtendedInboundMessage['content']['imageEdit']>

interface ResolvedEditAssets {
  isOutpaint: boolean
  outpaintAspect: OutpaintAspect | null
  source: SavedMedia
  mask?: SavedMedia
  guide: SavedMedia
}

interface RelayRequestPayload {
  masterBaseUrl: string
  containerToken: string
  body: string
}

interface PreparedImageEditJob {
  jobId: string
  outputPath: string
  expectedDims: { width: number; height: number }
  cachedOutputPath: string | null
  relayRequest: RelayRequestPayload | null
}

function resolveImageEditAssets(
  rawImageEdit: RawImageEdit,
  mediaLength: number,
  savedMedia: readonly SavedMedia[],
  rejectEdit: (reason: string) => void,
): ResolvedEditAssets | null {
  const isOutpaint = rawImageEdit.mode === 'outpaint'
  const byIndex = (idx: number) => savedMedia.find((m) => m.mediaIndex === idx)
  if (isOutpaint) {
    if (!isOutpaintAspect(rawImageEdit.targetAspect)) {
      rejectEdit('目标比例无效')
      return null
    }
    const indices = [rawImageEdit.sourceIndex, rawImageEdit.guideIndex]
    if (!indices.every((n) => Number.isInteger(n) && n >= 0 && n < mediaLength) || new Set(indices).size !== 2) {
      rejectEdit('媒体索引错误')
      return null
    }
    const source = byIndex(rawImageEdit.sourceIndex)
    const guide = byIndex(rawImageEdit.guideIndex)
    if (!source || !guide || source.kind !== 'image' || guide.kind !== 'image') {
      rejectEdit('源图或标注图缺失')
      return null
    }
    return { isOutpaint: true, outpaintAspect: rawImageEdit.targetAspect, source, guide }
  }
  const maskIndex = rawImageEdit.maskIndex
  if (typeof maskIndex !== 'number' || !Number.isInteger(maskIndex)) {
    rejectEdit('遮罩索引缺失')
    return null
  }
  const indices = [rawImageEdit.sourceIndex, maskIndex, rawImageEdit.guideIndex]
  if (!indices.every((n) => Number.isInteger(n) && n >= 0 && n < mediaLength) || new Set(indices).size !== 3) {
    rejectEdit('媒体索引错误')
    return null
  }
  const source = byIndex(rawImageEdit.sourceIndex)
  const mask = byIndex(maskIndex)
  const guide = byIndex(rawImageEdit.guideIndex)
  if (!source || !mask || !guide || [source, mask, guide].some((m) => m.kind !== 'image')) {
    rejectEdit('源图、遮罩或标注图缺失')
    return null
  }
  return { isOutpaint: false, outpaintAspect: null, source, mask, guide }
}

async function readCachedImageOutput(
  outputPath: string,
  expectedDims: { width: number; height: number },
): Promise<string | null> {
  try {
    await access(outputPath)
  } catch {
    return null
  }
  try {
    const existingMeta = await sharp(outputPath, { failOn: 'error' }).metadata()
    if (
      existingMeta.format === 'png' &&
      existingMeta.width === expectedDims.width &&
      existingMeta.height === expectedDims.height
    ) {
      return outputPath
    }
  } catch (err) {
    void err
  }
  return null
}

async function prepareImageEditJob(
  rawImageEdit: RawImageEdit,
  assets: ResolvedEditAssets,
  text: string,
  readRelayConfig: () => { masterBaseUrl: string; containerToken: string } | null,
): Promise<PreparedImageEditJob> {
  const [sourceMeta, orientedSource, guideMeta, sourceBytes] = await Promise.all([
    sharp(assets.source.path).metadata(),
    orientedImageDimensions(assets.source.path),
    sharp(assets.guide.path).metadata(),
    readFile(assets.source.path),
  ])
  if (!['png', 'jpeg', 'webp'].includes(sourceMeta.format ?? '')) throw new Error('源图格式不受支持')
  if (!['png', 'jpeg', 'webp'].includes(guideMeta.format ?? '')) throw new Error('标注预览格式不受支持')
  if (orientedSource.width !== rawImageEdit.width || orientedSource.height !== rawImageEdit.height) {
    throw new Error('源图尺寸不一致')
  }
  if (rawImageEdit.width * rawImageEdit.height > 16_777_216) throw new Error('图片像素过大')
  let normalizedMaskBytes: Buffer | null = null
  if (!assets.isOutpaint) {
    const [maskMeta, maskBytes] = await Promise.all([
      sharp(assets.mask!.path).metadata(),
      readFile(assets.mask!.path),
    ])
    if (maskMeta.format !== 'png') throw new Error('遮罩必须为 PNG')
    normalizedMaskBytes = await normalizeImageEditMask(maskBytes, orientedSource)
  }
  const expectedDims = assets.isOutpaint
    ? outpaintTargetDimensions(rawImageEdit.width, rawImageEdit.height, assets.outpaintAspect!)
    : { width: rawImageEdit.width, height: rawImageEdit.height }
  const jobId = rawImageEdit.clientJobId
  const outputPath = resolve(paths.generatedDir, `image2-edit-${jobId}.png`)
  if (dirname(outputPath) !== resolve(paths.generatedDir)) throw new Error('输出路径越界')
  const cachedOutputPath = await readCachedImageOutput(outputPath, expectedDims)
  let relayRequest: RelayRequestPayload | null = null
  if (!cachedOutputPath) {
    const relayCfg = readRelayConfig()
    if (!relayCfg) throw new Error('商业版图片计费通道未配置')
    relayRequest = {
      masterBaseUrl: relayCfg.masterBaseUrl,
      containerToken: relayCfg.containerToken,
      body: JSON.stringify({
        jobId,
        prompt: text,
        width: rawImageEdit.width,
        height: rawImageEdit.height,
        sourceBase64: sourceBytes.toString('base64'),
        ...(assets.isOutpaint
          ? { outpaint: { aspect: assets.outpaintAspect } }
          : { maskBase64: normalizedMaskBytes!.toString('base64') }),
      }),
    }
  }
  return { jobId, outputPath, expectedDims, cachedOutputPath, relayRequest }
}

async function callImageEditRelayWithRetry(opts: {
  relayRequest: RelayRequestPayload
  imageEditJobId: string
  outputPath: string
  expectedDims: { width: number; height: number }
  signal?: AbortSignal
  relayFetch: (url: string, init: RequestInit) => Promise<Response>
}): Promise<string> {
  const relayUrl = `${opts.relayRequest.masterBaseUrl}${V3_CODEX_RELAY_PREFIX}/backend-api/codex/images/annotated-edits`
  let lastDeliveryError: unknown = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const generated = await opts.relayFetch(relayUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${opts.relayRequest.containerToken}`,
          'content-type': 'application/json',
          'x-openclaude-image-job': opts.imageEditJobId,
        },
        body: opts.relayRequest.body,
        signal: opts.signal,
      })
      const generatedBody = (await generated.json()) as {
        data?: Array<{ b64_json?: string }>
        error?: { code?: string; message?: string }
      }
      const encoded = generatedBody.data?.[0]?.b64_json
      if (!generated.ok || generatedBody.data?.length !== 1 || typeof encoded !== 'string') {
        throw Object.assign(
          new Error(generatedBody.error?.message ?? `Image 2 生成失败 (${generated.status})`),
          {
            imageCode: generatedBody.error?.code,
            imageStatus: generated.status,
            noRetry: generated.status !== 409 && generated.status < 500,
          },
        )
      }
      const finalImage = Buffer.from(encoded, 'base64')
      const finalMeta = await sharp(finalImage, { failOn: 'error' }).metadata()
      if (
        finalMeta.format !== 'png' ||
        finalMeta.width !== opts.expectedDims.width ||
        finalMeta.height !== opts.expectedDims.height
      ) {
        throw new Error('Image 2 返回图片尺寸异常')
      }
      const tmpOutputPath = `${opts.outputPath}.${process.pid}.tmp`
      try {
        await writeFile(tmpOutputPath, finalImage, { mode: 0o600 })
        await rename(tmpOutputPath, opts.outputPath)
      } catch (err) {
        try {
          await unlink(tmpOutputPath)
        } catch (unlinkErr) {
          void unlinkErr
        }
        throw err
      }
      return opts.outputPath
    } catch (err) {
      if (opts.signal?.aborted) throw err
      if ((err as { noRetry?: boolean }).noRetry) throw err
      lastDeliveryError = err
    }
  }
  throw lastDeliveryError ?? new Error('Image 2 服务连接失败')
}

function classifyImageEditError(err: unknown): {
  code: 'insufficient_credits' | 'rate_limited' | 'upstream_failed'
  message: string
} {
  const imageCode = (err as { imageCode?: string }).imageCode
  const rateLimited =
    (err as { imageStatus?: number }).imageStatus === 429 ||
    imageCode === 'IMAGE_DAILY_LIMIT' ||
    imageCode === 'IMAGE_ATTEMPT_LIMIT' ||
    imageCode === 'IMAGE_SERVER_BUSY'
  const insufficient = imageCode === 'ERR_INSUFFICIENT_CREDITS'
  const rejectionMap: Record<string, string> = {
    IMAGE_UPSTREAM_REJECTED_FORMAT: '图片服务拒绝了请求格式，请稍后重试。',
    IMAGE_UPSTREAM_REJECTED_IMAGE: '图片数据无法被识别，请更换图片后重试。',
    IMAGE_UPSTREAM_REJECTED_MODERATION: '图片内容被安全策略拦截，请更换图片。',
    IMAGE_UPSTREAM_REJECTED: '图片服务拒绝了本次请求，请更换图片或稍后重试。',
  }
  const message = insufficient
    ? '积分不足，Image 2 每张需要 50 积分。'
    : rateLimited
      ? 'Image 2 当前繁忙或已达使用上限，请稍后重试。'
      : ((imageCode && rejectionMap[imageCode]) || 'Image 2 服务暂时不可用，请稍后重试。')
  return {
    code: insufficient ? 'insufficient_credits' : rateLimited ? 'rate_limited' : 'upstream_failed',
    message,
  }
}

function reportImageEditFailure(opts: {
  host: InboundDispatchHost
  adapter?: ChannelAdapter
  out: OutboundMessage & { _userId?: string }
  externalTurnGuard: ExternalTurnGuard | null
  queueState: ExternalImageEditQueueState
  frameBuilders: Pick<OutboundFrameBuilders, 'buildImageErrorFrame'>
  imageRuntimeStarted: boolean
  rejectEdit: (reason: string) => void
  err: unknown
}): void {
  const { host, adapter, out, queueState, err } = opts
  queueState.error = err
  if (opts.externalTurnGuard?.signal.aborted) {
    queueState.terminalText = '[error] 图片任务已中断。'
    return
  }
  if (!opts.imageRuntimeStarted) {
    opts.rejectEdit(err instanceof Error ? err.message : '图片校验失败')
    return
  }
  const { code, message } = classifyImageEditError(err)
  queueState.terminalText = `[error] ${message}`
  host.log.warn('image job failed (raw detail logged here only)', {
    sessionKey: out.sessionKey,
    error: err instanceof Error ? err.message : String(err),
    ...(out.traceId ? { traceId: out.traceId } : {}),
  })
  host.deliver(
    opts.frameBuilders.buildImageErrorFrame({
      code,
      message,
      ...(out.traceId ? { detail: out.traceId } : {}),
    }),
    adapter,
  )
  host.deliver({ ...out, blocks: [{ kind: 'text', text: `[error] ${message}` }], isFinal: true }, adapter)
}

export async function runInboundImageEdit(opts: {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  adapter?: ChannelAdapter
  session: AgentSession
  sessionKey: string
  activeUserId: string
  turnTraceId: string
  text: string
  mediaLength: number
  savedMedia: readonly SavedMedia[]
  rawImageEdit: RawImageEdit
  safeModel?: string
  effectiveAgent: AgentDef
  chatProjectId?: string | null
  out: OutboundMessage & { _userId?: string }
  externalTurnGuard: ExternalTurnGuard | null
  promptQueueLifecycle?: PromptQueueTurnLifecycle
  queueState: ExternalImageEditQueueState
  frameBuilders: Pick<OutboundFrameBuilders, 'buildImageErrorFrame'>
  rejectFrame: RejectInboundFn
  readRelayConfig: () => { masterBaseUrl: string; containerToken: string } | null
  relayFetch: (url: string, init: RequestInit) => Promise<Response>
}): Promise<boolean> {
  const { host, frame, rawImageEdit, queueState } = opts
  const rejectEdit = (reason: string) => opts.rejectFrame(`图片标注无效: ${reason}`)
  if (
    rawImageEdit === null ||
    typeof rawImageEdit !== 'object' ||
    typeof rawImageEdit.clientJobId !== 'string' ||
    !/^[0-9a-f]{32}$/.test(rawImageEdit.clientJobId)
  ) {
    rejectEdit('任务标识无效')
    return false
  }
  if (!isCodexEngineModel(opts.safeModel ?? opts.effectiveAgent.model ?? '')) {
    rejectEdit('当前模型不支持 Image 2 精确修改')
    return false
  }
  const assets = resolveImageEditAssets(rawImageEdit, opts.mediaLength, opts.savedMedia, rejectEdit)
  if (!assets) return false
  let imageRuntimeStarted = false
  try {
    const job = await prepareImageEditJob(rawImageEdit, assets, opts.text, opts.readRelayConfig)
    queueState.jobId = job.jobId
    queueState.outputPath = job.cachedOutputPath
    if (opts.promptQueueLifecycle) {
      queueState.reservation = await host.sessions.reservePromptQueueExternalTurn(
        opts.session,
        opts.promptQueueLifecycle,
        opts.turnTraceId,
      )
      queueState.lifecycleOwned = true
      host._promptQueueLifecycleByFrame.delete(frame)
      host._promptQueueExecutionFenceByFrame.delete(frame)
    }
    if (job.relayRequest) {
      imageRuntimeStarted = true
      queueState.outputPath = await callImageEditRelayWithRetry({
        relayRequest: job.relayRequest,
        imageEditJobId: job.jobId,
        outputPath: job.outputPath,
        expectedDims: job.expectedDims,
        signal: opts.externalTurnGuard?.signal,
        relayFetch: opts.relayFetch,
      })
    }
    return true
  } catch (err) {
    reportImageEditFailure({
      host,
      adapter: opts.adapter,
      out: opts.out,
      externalTurnGuard: opts.externalTurnGuard,
      queueState,
      frameBuilders: opts.frameBuilders,
      imageRuntimeStarted,
      rejectEdit,
      err,
    })
    return false
  }
}
