// OCV5-593 typed client for /api/studio/*. Same auth fence as MediaTaskCenter: every call goes
// through callWithRefresh, and a response from a previous identity is never handed to the UI.

import { assertAuthResponseCurrent, bearerHeaders, callWithRefresh } from '../api'
import { fetchWithExecutionGuard } from '../api/browserTransport'
import type { AuthSession } from '../types'
import { userFacingError } from '../userErrorView'
import type { AnnotationBody } from './annotations'
import type { FlowGenerate } from './flow'
import type { MusicEdit, MusicQuery, MusicSearchResult } from './music'
import type {
  ExportVariant,
  ProvidersView,
  StudioAspect,
  StudioAsset,
  StudioProject,
  StudioProjectPage,
  StudioProjectView,
  StudioVoicesQuery,
  StudioVoicesResponse,
} from './types'

export const STUDIO_API = '/api/studio'
export const UPLOAD_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
/** Voice clone samples (the server sniffs the bytes; mp3 or wav, 10 s – 5 min). */
export const UPLOAD_AUDIO_TYPES = ['audio/mpeg', 'audio/wav']
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024
const VIDEO_UPLOAD_MAX_BYTES = 128 * 1024 * 1024

export class StudioApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'StudioApiError'
  }
}

const STUDIO_GET_MS = 30_000 // limit-registered: web.studio.get_timeout_ms

/** A single read window includes headers and body. Only SSE renews it, on actual bytes.
 * Race abort as well as passing the signal: refresh or a stalled reader may not observe it. */
export async function withStudioReadDeadline<T>(
  parent: AbortSignal | null | undefined,
  ms: number,
  run: (signal: AbortSignal, reset: () => void) => Promise<T>,
): Promise<T> {
  if (parent?.aborted) throw parent.reason ?? new DOMException('aborted', 'AbortError')
  const ac = new AbortController()
  const onAbort = () => ac.abort(parent?.reason)
  let timer: ReturnType<typeof setTimeout> | undefined
  const reset = () => {
    if (ac.signal.aborted) return
    clearTimeout(timer)
    timer = setTimeout(() => ac.abort(new DOMException('工坊响应超时，请核对项目状态。', 'TimeoutError')), ms)
  }
  const interrupted = new Promise<never>((_, reject) => {
    ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true })
  })
  parent?.addEventListener('abort', onAbort, { once: true })
  reset()
  try {
    return await Promise.race([interrupted, run(ac.signal, reset)])
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', onAbort)
  }
}

function call<T>(auth: AuthSession, path: string, init?: RequestInit): Promise<T> {
  if (init?.method && init.method !== 'GET') return requestJson<T>(auth, path, init)
  return withStudioReadDeadline(init?.signal, STUDIO_GET_MS, (signal) =>
    requestJson<T>(auth, path, { ...init, signal }),
  )
}

export { call as studioRequest }

async function requestJson<T>(auth: AuthSession, path: string, init?: RequestInit): Promise<T> {
  const response = await callWithRefresh(auth, (token) =>
    fetchWithExecutionGuard(`${STUDIO_API}${path}`, {
      ...init,
      credentials: 'include',
      headers: { ...bearerHeaders(token, init?.body !== undefined), ...init?.headers },
    }),
  )
  assertAuthResponseCurrent(response)
  const value = (await response.json().catch((error) => {
    // A broken GET body is not a valid empty project. Preserve existing write/error semantics.
    if (response.ok && (!init?.method || init.method === 'GET')) throw error
    return {}
  })) as Record<string, unknown>
  assertAuthResponseCurrent(response)
  if (!response.ok) {
    const err = (value.error ?? {}) as { code?: string; message?: string }
    throw new StudioApiError(
      response.status,
      typeof err.code === 'string' ? err.code : `HTTP_${response.status}`,
      typeof err.message === 'string' ? err.message : `HTTP ${response.status}`,
    )
  }
  return value as T
}

export interface ProjectDraft {
  finishMode?: 'auto' | 'titles' | 'plain'
  title?: string
  brief?: string
  aspect?: StudioAspect
  targetSec?: number
  budgetCredits?: number
  autonomy?: 'max' | 'confirm'
  /** Director model for the plan, annotation interpret, and visual QA. Default grok-build. */
  directorModel?: string | null
  directorSessionId?: string | null
  imageProvider?: string | null
  imageModel?: string | null
  videoProvider?: string | null
  videoModel?: string | null
}

const VOICE_LIST_TTL_MS = 2 * 60_000 // limit-registered: web.studio.voice_list_cache_ttl_ms
const voiceListCache = new Map<
  string,
  { expiresAt: number; value?: StudioVoicesResponse; pending?: Promise<StudioVoicesResponse> }
>()

function abortIfSignaled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }
}

/** Test seam & cache reset after voice clone/design. */
export function __resetStudioVoicesCache(): void {
  voiceListCache.clear()
}

export const studioApi = {
  providers: (auth: AuthSession) => call<ProvidersView>(auth, '/providers'),
  /** OCV5-1711: list full voice catalog (cached per auth epoch) or run live semantic/lexical search. */
  listVoices: async (
    auth: AuthSession,
    params?: StudioVoicesQuery,
    signal?: AbortSignal,
  ): Promise<StudioVoicesResponse> => {
    const channel = params?.channel ?? 'all'
    const q = (params?.q ?? '').trim().slice(0, 200)
    const includeUnavailable = params?.includeUnavailable ?? !q
    const sp = new URLSearchParams({ channel })
    if (q) sp.set('q', q)
    if (params?.limit !== undefined) sp.set('limit', String(params.limit))
    sp.set('includeUnavailable', includeUnavailable ? '1' : '0')
    const path = `/voices?${sp.toString()}`

    if (q) {
      return call<StudioVoicesResponse>(auth, path, signal ? { signal } : undefined)
    }

    abortIfSignaled(signal)
    const epoch = auth.snapshot().epoch
    const cacheKey = `${epoch}:${path}`
    const now = Date.now()
    const hit = voiceListCache.get(cacheKey)
    if (hit?.value && hit.expiresAt > now) {
      return hit.value
    }
    if (hit?.pending) {
      const res = await hit.pending
      abortIfSignaled(signal)
      return res
    }
    const pending = call<StudioVoicesResponse>(auth, path)
      .then((res) => {
        if (auth.snapshot().epoch === epoch) {
          voiceListCache.set(cacheKey, { value: res, expiresAt: Date.now() + VOICE_LIST_TTL_MS })
        } else {
          voiceListCache.delete(cacheKey)
        }
        return res
      })
      .catch((err) => {
        voiceListCache.delete(cacheKey)
        throw err
      })
    voiceListCache.set(cacheKey, { expiresAt: 0, pending })
    const res = await pending
    abortIfSignaled(signal)
    return res
  },
  listProjects: (auth: AuthSession, before?: string) =>
    call<StudioProjectPage>(
      auth,
      `/projects${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    ),
  createProject: async (auth: AuthSession, draft: ProjectDraft) =>
    (
      await call<{ project: StudioProject }>(auth, '/projects', {
        method: 'POST',
        body: JSON.stringify(draft),
      })
    ).project,
  project: (auth: AuthSession, id: string, signal?: AbortSignal) =>
    call<StudioProjectView>(auth, `/projects/${encodeURIComponent(id)}`, { signal }),
  updateProject: async (auth: AuthSession, id: string, expectedRev: number, patch: ProjectDraft) =>
    (
      await call<{ project: StudioProject }>(auth, `/projects/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ ...patch, expectedRev }),
      })
    ).project,
  deleteProject: (auth: AuthSession, id: string) =>
    call<{ ok: true }>(auth, `/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  transition: async (auth: AuthSession, id: string, action: 'pause' | 'resume' | 'cancel') =>
    (
      await call<{ project: StudioProject }>(
        auth,
        `/projects/${encodeURIComponent(id)}/${action}`,
        { method: 'POST' },
      )
    ).project,
  /** OCV5-593 FE-4: draft → planning (director agent). Returns the refreshed project view. */
  start: (auth: AuthSession, id: string) =>
    call<StudioProjectView>(auth, `/projects/${encodeURIComponent(id)}/start`, { method: 'POST' }),
  /** Confirm a waiting plan / raised budget (awaiting_user + approve_plan|budget). */
  approve: (auth: AuthSession, id: string) =>
    call<StudioProjectView>(auth, `/projects/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
    }),
  /** Upload (project video ≤ 128 MB, all other files ≤ 25 MB); the server checks the bytes. */
  uploadAsset: async (
    auth: AuthSession,
    projectId: string,
    file: File,
    allowed: readonly string[] = UPLOAD_IMAGE_TYPES,
    signal?: AbortSignal,
  ) => {
    if (!allowed.includes(file.type)) {
      throw new StudioApiError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'unsupported upload type')
    }
    const maxBytes = file.type === 'video/mp4' || file.type === 'video/webm' ? VIDEO_UPLOAD_MAX_BYTES : UPLOAD_MAX_BYTES
    if (file.size > maxBytes) {
      throw new StudioApiError(413, 'STUDIO_UPLOAD_TOO_LARGE', `upload exceeds ${maxBytes / 1024 / 1024} MB`)
    }
    return (
      await call<{ asset: StudioAsset }>(
        auth,
        `/projects/${encodeURIComponent(projectId)}/uploads`,
        {
          method: 'POST',
          body: file,
          signal,
          headers: {
            'content-type': file.type,
            'x-filename': encodeURIComponent(file.name.slice(0, 200)),
          },
        },
      )
    ).asset
  },
  createMedia: (
    auth: AuthSession,
    id: string,
    job: import('./creative').Job,
    requestId: string,
    sharedAudio?: boolean,
  ) =>
    call<{ assetId: string }>(auth, `/projects/${encodeURIComponent(id)}/creative`, {
      method: 'POST',
      body: JSON.stringify({
        job,
        requestId,
        confirmed: true,
        ...(sharedAudio ? { sharedAudio: true } : {}),
      }),
    }),
  placeMedia: (
    auth: AuthSession,
    id: string,
    body: {
      assetId: string
      shotId?: string
      offsetSec?: number
      gainDb?: number
      remove?: boolean
    },
  ) =>
    call<{ assetId: string }>(auth, `/projects/${encodeURIComponent(id)}/creative-place`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  generateFlow: (auth: AuthSession, projectId: string, body: FlowGenerate) =>
    call<{ assetId: string }>(auth, `/projects/${encodeURIComponent(projectId)}/flow`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  applyFlow: (auth: AuthSession, projectId: string, body: { assetId: string; shotId: string }) =>
    call<{ takeId: string }>(auth, `/projects/${encodeURIComponent(projectId)}/flow-apply`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** Design or clone a voice with MiniMax; it runs as a studio task (watch the voice asset). */
  createVoice: async (
    auth: AuthSession,
    projectId: string,
    body:
      | { mode: 'design'; name: string; prompt: string; previewText: string }
      | { mode: 'clone'; name: string; sampleAssetId: string; consent: true; previewText?: string },
  ) => {
    const res = await call<{ assetId: string }>(
      auth,
      `/projects/${encodeURIComponent(projectId)}/voices`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    )
    voiceListCache.clear()
    return res
  },
  useVoiceForNarration: (auth: AuthSession, assetId: string) =>
    call<{ projectId: string }>(auth, `/assets/${encodeURIComponent(assetId)}/narration`, {
      method: 'POST',
    }),
  /** OCV5-593 FE-5: search one music source (the curated catalog or My Music). */
  musicSearch: (auth: AuthSession, provider: string, q: MusicQuery) => {
    const p = new URLSearchParams({ provider })
    if (q.origin) p.set('origin', q.origin)
    if (q.text?.trim()) p.set('text', q.text.trim())
    if (q.moods?.length) p.set('moods', q.moods.join(','))
    if (q.genres?.length) p.set('genres', q.genres.join(','))
    for (const k of ['bpmMin', 'bpmMax', 'minSec', 'maxSec'] as const)
      if (q[k] !== undefined) p.set(k, String(q[k]))
    if (q.vocals !== undefined) p.set('vocals', String(q.vocals))
    if (q.cursor) p.set('cursor', q.cursor)
    return call<MusicSearchResult>(auth, `/music/search?${p.toString()}`)
  },
  /** Use a track as the project's music (a free music take; watch the project for it). */
  selectMusic: (auth: AuthSession, projectId: string, providerId: string, trackId: string) =>
    call<{ queued: true }>(auth, `/projects/${encodeURIComponent(projectId)}/music`, {
      method: 'POST',
      body: JSON.stringify({ providerId, trackId }),
    }),
  setMusicEdit: async (auth: AuthSession, projectId: string, edit: MusicEdit) =>
    (
      await call<{ musicEdit: MusicEdit }>(
        auth,
        `/projects/${encodeURIComponent(projectId)}/music/edit`,
        { method: 'PUT', body: JSON.stringify(edit) },
      )
    ).musicEdit,
  /** My Music upload (MP3 / WAV ≤ 25 MB) with the uploader's rights statement. */
  uploadTrack: async (auth: AuthSession, file: File, title: string, note: string) => {
    if (!UPLOAD_AUDIO_TYPES.includes(file.type)) {
      throw new StudioApiError(415, 'STUDIO_UNSUPPORTED_MEDIA', 'unsupported upload type')
    }
    if (file.size > UPLOAD_MAX_BYTES) {
      throw new StudioApiError(413, 'STUDIO_UPLOAD_TOO_LARGE', 'upload exceeds 25 MB')
    }
    const p = new URLSearchParams({ title: title.trim().slice(0, 200), rights: 'own_or_licensed' })
    if (note.trim()) p.set('note', note.trim().slice(0, 300))
    return (
      await call<{ track: { id: string; title: string } }>(auth, `/music/tracks?${p.toString()}`, {
        method: 'POST',
        body: file,
        headers: { 'content-type': file.type },
      })
    ).track
  },
  /**
   * OCV5-593 FE-6: the film in another export format. The same format and inputs hand back that
   * film (`reused`); otherwise the director re-composes it, free (`queued`; watch the project).
   */
  requestExport: (auth: AuthSession, projectId: string, variant: ExportVariant & { composeNodeId?: string; revisionId?: string }) =>
    call<{ reused: true; takeId: string } | { queued: true }>(
      auth,
      `/projects/${encodeURIComponent(projectId)}/export`,
      { method: 'POST', body: JSON.stringify(variant) },
    ),
  /** OCV5-593 FE-7b (OCV5-591 A2-1b-2): annotations — create a draft, send it, apply / reject. */
  createAnnotation: (auth: AuthSession, projectId: string, body: AnnotationBody) =>
    call<{ id: string }>(auth, `/projects/${encodeURIComponent(projectId)}/annotations`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** A draft's fields on the server (FE-7b r2: a retry sends what the draft says now). */
  updateAnnotation: (auth: AuthSession, id: string, body: Omit<AnnotationBody, 'takeId'>) =>
    call<{ ok: true }>(auth, `/annotations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  annotationAction: (auth: AuthSession, id: string, action: 'send' | 'apply' | 'reject') =>
    call<{ ok: true }>(auth, `/annotations/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
    }),
  /** Send a director instruction for the project (optionally targeting a shot). */
  sendDirectorMessage: (
    auth: AuthSession,
    projectId: string,
    text: string,
    targetShotId?: string,
  ) =>
    call<{ eventId: string; annotationId: string; taskId: string }>(
      auth,
      `/projects/${encodeURIComponent(projectId)}/director-messages`,
      {
        method: 'POST',
        body: JSON.stringify(targetShotId ? { text, targetShotId } : { text }),
      },
    ),
  /**
   * Adopt one finished take (POST /takes/:id/select). A video is kept and the shot is ready; a frame
   * sends the shot back to generating a new video from it. A project waiting on the user resumes.
   */
  selectTake: (auth: AuthSession, takeId: string) =>
    call<{ projectId: string }>(auth, `/takes/${encodeURIComponent(takeId)}/select`, {
      method: 'POST',
    }),
  blobTicket: (auth: AuthSession, sha: string) =>
    call<{ url: string; expiresInSeconds: number }>(auth, `/blobs/${sha}/ticket`, {
      method: 'POST',
    }),
}

/** User-facing text for an API failure; 409s are told apart by code (FE plan review P2). */
export function studioErrorText(err: unknown): string {
  if (err instanceof StudioApiError) {
    switch (err.code) {
      case 'STUDIO_PLAN_IMAGE_UNAVAILABLE':
        return '当前方案还需要生成首帧，所选图片服务暂不可用。方案已保留，尚未开拍。'
      case 'STUDIO_PLAN_VIDEO_UNAVAILABLE':
        return '所选视频服务暂不可用。方案已保留，尚未开拍。'
      case 'STUDIO_PLAN_VOICE_UNAVAILABLE':
        return '请先检查本片的配音服务和音色。方案已保留，尚未开拍。'
      case 'STUDIO_FEATURE_PAUSED':
        return '此操作暂不可用，已有作品和已提交任务不受影响。'
      case 'STUDIO_TOOL_INPUT':
        return '请核对台词、素材和镜头内起点。独立音轨与字幕合计最多 12 条。'
      case 'STUDIO_AUDIO_QUOTA':
        return '共享音频剩余额度不足（24 小时每人 10 次，全站 60 次）。长篇配音每段计一次，请缩短文本或稍后再试。'
      case 'STUDIO_AUDIO_BUSY':
        return '共享音频池排队已满，请等待已有任务完成。'
      case 'STUDIO_TOOL_OFF':
        return '这项服务尚未开通或暂不可用，不会改用其他服务。'
      case 'STUDIO_FLOW_INPUT':
        return '检查提示词、比例、时长和参考图。仅支持当前项目中 10 MB 以内的 PNG、JPEG 或 WebP。'
      case 'STUDIO_FLOW_GONE':
        return '镜头或素材已失效，请刷新后重新选择。'
      case 'STUDIO_FLOW_PRICE_CHANGED':
        return '生成价格已变化，请刷新后重新确认。'
      case 'STUDIO_FLOW_UNAVAILABLE':
        return '所选 Google Flow 模型暂不可用。未切换服务，请稍后再试。'
      case 'STUDIO_FLOW_CONFLICT':
        return '这次请求的参数已变更，请重新提交。'
      case 'STUDIO_FLOW_IN_HISTORY':
        return '这个素材已加入镜头版本，当前镜头后来有过修改。请在审阅中切换已有版本。'
      case 'STUDIO_FLOW_LIMIT':
        return '项目已有多项 Flow 任务，请等当前任务结束再生成。'
      case 'STUDIO_REV_CONFLICT':
        return '项目已在别处更新，已为你刷新'
      case 'STUDIO_NOT_DRAFT':
        return '项目已开拍，需求和画幅不能再改'
      case 'STUDIO_BUDGET_BELOW_SPENT':
        return '已用积分已变更，请刷新后重试'
      case 'STUDIO_BAD_TRANSITION':
        return '项目当前的状态不能这样操作'
      case 'STUDIO_PROJECT_LIMIT':
        return '项目数量已达上限，先删除不需要的项目'
      case 'STUDIO_UNSUPPORTED_MEDIA':
        return '文件格式不支持（图片用 PNG、JPEG、WebP；声音样本用 MP3、WAV）'
      case 'STUDIO_UPLOAD_TOO_LARGE':
        return err.message.includes('128 MB') ? '项目视频不能超过 128 MB' : '文件不能超过 25 MB'
      case 'STUDIO_BUDGET_TOO_LOW':
        return '积分不足：新建一个音色需要 990 积分'
      case 'STUDIO_VOICE_UNAVAILABLE':
        return '配音服务未配置'
      case 'STUDIO_VOICE_NOT_READY':
        return '这个音色还没准备好'
      case 'CLONE_CONSENT_REQUIRED':
        return '请先确认声音样本是你本人的，或你已获得授权'
      case 'STUDIO_MUSIC_UNAVAILABLE':
        return '这个音乐来源暂时不可用'
      case 'MUSIC_RIGHTS_REQUIRED':
        return '请先确认你拥有这段音乐，或已获得授权'
      case 'TRACK_UNAVAILABLE':
        return '这首曲子已经不在曲库里了，换一首吧'
      case 'STUDIO_ORCHESTRATOR_OFF':
        return '导演 agent 暂时没有运行'
      case 'STUDIO_BRIEF_REQUIRED':
        return '请先写好影片需求再开拍'
      case 'STUDIO_PROJECT_BUSY':
        return '你还有另一个项目在拍，先等它完成或取消'
      case 'STUDIO_TARGET_TOO_LONG':
        return '目标时长太长了，请先调短'
      case 'STUDIO_VOICE_CUSTOM_OFF':
        return '自定义音色即将开放，现在可以用系统音色'
      case 'STUDIO_TAKE_NOT_READY':
        return '这个版本还没生成完，不能采用'
      case 'ANNOTATION_BUSY':
        return '这条批注正在执行或已经处理过了'
      case 'ANNOTATION_LIMIT':
        return '这个项目的批注太多了'
      case 'ANNOTATION_NOT_DRAFT':
        return '这条批注已经交给 agent 了'
      case 'STUDIO_COMPOSE_OFF':
        return '合成沙箱暂时没有运行'
      case 'STUDIO_NOT_DONE':
        return '成片完成后才能导出其他规格'
      case 'FLOW_NOT_ENABLED':
        return '当前账号未开通 Google Flow，请选择其他模型'
      case 'FLOW_BRIDGE_OFFLINE':
      case 'FLOW_BRIDGE_LOST':
        return 'Google Flow 连接已断开，请稍后重试'
      case 'BRIDGE_OFFLINE':
        return '模型桥接服务暂时离线，请稍后重试'
      case 'STUDIO_PROVIDER_UNCONFIGURED':
        return '所选模型通道未开通或未配置，请换用其他可用模型'
      case 'FLOW_INSUFFICIENT_CREDITS':
        return '积分不足，无法使用 Google Flow 生成，请补充积分或换用其他模型'
      case 'FLOW_BUSY':
        return 'Google Flow 正忙，请稍后重试'
      case 'FLOW_QUOTE_EXCEEDS_CAP':
        return 'Google Flow 的报价超过单次生成上限，请缩短视频或更换模型'
      case 'FLOW_QUOTA_HOURLY':
        return 'Google Flow 本小时的生成次数已用完，请稍后再试'
      case 'FLOW_QUOTA_DAILY':
        return 'Google Flow 今日的生成次数已用完，请明天再试'
      case 'STUDIO_QUOTA':
        return '工作台存储空间已满'
      case 'DIRECTOR_UNPRICED':
        return '导演模型暂时没法估价，请稍后再试'
      case 'STUDIO_BUDGET_EXCEEDED':
        return '积分不足，请补充积分后再试'
      case 'ERR_INSUFFICIENT_CREDITS':
        return '积分不足'
      default:
        if (err.status === 404) return '项目不存在或已删除'
        if (err.status >= 500) return '服务暂时不可用，请稍后再试'
        return userFacingError(err, '操作未完成，请先检查项目状态。')
    }
  }
  return '网络异常，请稍后再试'
}

/** Why a voice task failed, from its take error code (the MiniMax plan / account limits included). */
export function voiceFailureText(code: string | null): string {
  switch (code) {
    case 'MINIMAX_PLAN_NO_VOICE_DESIGN':
      return '当前 MiniMax 套餐不包含声音设计，需要升级套餐后再试'
    case 'MINIMAX_CLONE_NOT_ENABLED':
      return 'MiniMax 账号还没有开通声音克隆（通常需要先完成认证）'
    case 'MINIMAX_CLONE_REJECTED':
      return '声音样本没有通过审核，换一段清晰的本人录音再试'
    case 'ERR_INSUFFICIENT_CREDITS':
      return '积分不足'
    case 'BAD_BODY':
      return '样本格式或时长不符合要求（MP3 / WAV，10 秒到 5 分钟）'
    default:
      return '声音生成未完成，请检查声音样本后再试。'
  }
}
