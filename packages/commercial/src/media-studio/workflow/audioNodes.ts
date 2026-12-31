import { HttpError } from '../../http/util.js'
import { creativeJob, isSoundJob, type SoundJob } from '../orchestrator/creativeContract.js'
import type { CreativeRunner } from '../orchestrator/creativeRunner.js'
import type { WorkflowNode } from './types.js'

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

export function usesSound(node: Pick<WorkflowNode, 'kind' | 'config'>): boolean {
  return ['gen_tts', 'gen_sfx', 'gen_music'].includes(node.kind) &&
    str(node.config.channel).toLowerCase() === 'sound'
}

// Validate both on enqueue and after resolving upstream text. In particular,
// never reinterpret a catalog clip or a vocal-song request as Sound music.
export function soundNodeJob(
  node: Pick<WorkflowNode, 'kind' | 'config'>, upstream: string, uid: string, runner?: CreativeRunner,
): SoundJob {
  const cap = uid === '3' && runner?.allowed(uid) ? runner.capabilities(uid).sound : null
  if (!usesSound(node) || !cap || (node.kind === 'gen_tts' && !cap.voice)) {
    throw new HttpError(409, 'STUDIO_PROVIDER_UNCONFIGURED', '官方 Sound 暂不可用，不会切换到其他服务。')
  }
  const c = node.config
  const seconds = c.seconds ?? undefined
  const text = (v: unknown, style?: unknown) => [upstream, str(v), str(style)].filter(Boolean).join('，').trim()
  let data: Record<string, unknown>
  if (node.kind === 'gen_music') {
    if (str(c.trackId) || (c.instrumental != null && c.instrumental !== true) || str(c.lyrics) || c.vocals || c.vocal) {
      throw new HttpError(400, 'INVALID_INPUT', '官方 Sound 仅支持原创器乐配乐，不能使用歌词或已有曲目。')
    }
    data = { kind: 'music', prompt: text(c.prompt, c.style), seconds, instrumental: true, bpm: c.bpm }
  } else if (node.kind === 'gen_tts') {
    if (str(c.voiceId) || str(c.voice) || (c.speed != null && c.speed !== 1))
      throw new HttpError(400, 'INVALID_INPUT', '请使用 Sound 合成音色，不支持自定义音色 ID 或指定语速。')
    data = { kind: 'voice', prompt: [upstream, str(c.text)].filter(Boolean).join('\n').trim(),
      voice: c.soundVoice ?? 'auto', seconds, style: str(c.style) || str(c.emotion) || undefined }
  } else if (c.mode && c.mode !== 'ambient' && c.mode !== 'sfx') {
    throw new HttpError(400, 'INVALID_INPUT', '请选择 Sound 音效或环境音模式。')
  } else if (c.mode === 'ambient') {
    data = { kind: 'ambient', sound: c.sound ?? 'rain', seconds: seconds ?? 5 }
  } else {
    data = { kind: 'sfx', prompt: text(c.prompt), seconds: seconds ?? 5 }
  }
  const parsed = creativeJob.safeParse({ ...data, channel: 'sound' })
  if (!parsed.success || !isSoundJob(parsed.data)) {
    throw new HttpError(400, 'INVALID_INPUT', '请检查 Sound 描述、音色和时长，长旁白请分段。')
  }
  return parsed.data
}

// A pinned service must not fall through to a different billing source.
// "lyria" was the original canvas value; "api" is the explicit pooled route.
export function workflowMusicRoute(raw: unknown, cap?: ReturnType<CreativeRunner['capabilities']> | null) {
  if (!cap) return null
  const requested = str(raw)
  if (!requested || requested === 'flow-music') {
    if (cap.subscriptionMusic && cap.sharedAudio) return { channel: 'flow-music' as const }
    if (requested) return null
  }
  if (!requested || requested === 'api' || requested === 'lyria') {
    if (cap.sharedAudio && (cap.apiMusicReady ?? cap.audioReady)) return { channel: 'api' as const }
    if (requested !== 'api' && !cap.sharedAudio && cap.engine) return { channel: undefined }
  }
  return null
}

export function validateAudioNode(
  node: WorkflowNode, hasTextEdge: boolean, creative: CreativeRunner | undefined, userId: string,
) {
  if (usesSound(node)) {
    const c = node.config
    const hasInput = node.kind === 'gen_tts' ? str(c.text) : str(c.prompt) || (node.kind === 'gen_music' && str(c.style))
    soundNodeJob(node, hasTextEdge && !hasInput ? '上游文本' : '', userId, creative)
    return
  }
  if (node.kind === 'gen_tts') {
    if (!str(node.config.text) && !hasTextEdge) {
      throw new HttpError(400, 'INVALID_INPUT', '请填写配音台词或连接上游文本节点')
    }
    const channel = (str(node.config.channel) || 'minimax').toLowerCase()
    if (creative && (channel === 'edge' || channel === 'openai' || channel === 'gemini')) {
      const cap = creative.allowed(userId) ? creative.capabilities(userId) : null
      const ok =
        channel === 'edge'
          ? Boolean(cap?.edge)
          : channel === 'openai'
            ? Boolean(cap?.sharedAudio && cap.openaiReady)
            : Boolean((cap?.sharedAudio && cap.audioReady) || cap?.engine)
      if (!ok) {
        throw new HttpError(
          409,
          'STUDIO_PROVIDER_UNCONFIGURED',
          `当前实例未开通 ${channel.toUpperCase()} TTS 配音通道`,
        )
      }
    }
    return
  }
  if (node.kind === 'gen_music') {
    const trackId = str(node.config.trackId)
    if (trackId) return
    if (!str(node.config.prompt) && !str(node.config.style) && !hasTextEdge) {
      throw new HttpError(400, 'INVALID_INPUT', '请填写配乐风格描述或连接上游提示词节点')
    }
    if (creative) {
      const cap = creative.allowed(userId) ? creative.capabilities(userId) : null
      if (!workflowMusicRoute(node.config.channel, cap)) {
        throw new HttpError(
          409,
          'STUDIO_PROVIDER_UNCONFIGURED',
          'AI 原创配乐通道未配置，可改用「曲库 / 原曲素材」节点选取背景音乐',
        )
      }
    }
    return
  }
  if (node.kind === 'gen_sfx') {
    const mode = str(node.config.mode)
    if (mode === 'ambient') return
    if (!str(node.config.prompt) && !hasTextEdge) {
      throw new HttpError(400, 'INVALID_INPUT', '请填写音效描述或连接上游提示词节点')
    }
    if (creative) {
      const cap = creative.allowed(userId) ? creative.capabilities(userId) : null
      if (!cap?.sfx) {
        throw new HttpError(
          409,
          'STUDIO_PROVIDER_UNCONFIGURED',
          'AI 音效服务未配置（需要开通 ElevenLabs SFX 或改用环境音模式）',
        )
      }
    }
    return
  }
}
