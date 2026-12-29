import { useEffect, useMemo, useRef, useState } from 'react'
import { useBlobUrl } from '../../hooks/useBlobUrl'
import { UPLOAD_AUDIO_TYPES, studioApi, studioErrorText } from '../../lib/studio/api'
import {
  type CreativeAsset,
  type Job,
  type Tool,
  creativeSrt,
  creativeTake,
  feeFor,
  googleTool,
  isCreative,
  placements,
  tools,
} from '../../lib/studio/creative'
import { flowProviderKind } from '../../lib/studio/flow'
import type { ProvidersView, StudioProjectView, StudioVoiceItem } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { newRequestId } from './StudioFlowComposer'
import { projectBlockReason } from './StudioFlowFields'
import {
  EDGE_FALLBACK_VOICES,
  GEMINI_FALLBACK_VOICES,
  OPENAI_FALLBACK_VOICES,
  filterVoicesLocally,
} from './workflow/VoicePicker'
import './StudioCreative.css'

type Props = {
  auth: AuthSession
  view: StudioProjectView
  selected: string[]
  cap: NonNullable<ProvidersView['creative']>
  onRefresh: () => void
  onLocate: (id: string) => void
  onCreated?: (id: string) => void
}
const ambience = { rain: '雨声', wind: '风声', sea: '海浪', impact: '撞击', chime: '提示音' }
function Target({
  view,
  value,
  onChange,
}: { view: StudioProjectView; value: string; onChange: (id: string) => void }) {
  return (
    <label>
      关联镜头
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">仅保存素材</option>
        {view.shots.map((s) => (
          <option key={s.id} value={s.id}>
            镜头 {s.ordinal + 1} · {String(s.spec.title ?? '')}
          </option>
        ))}
      </select>
    </label>
  )
}
function Result({ item, props }: { item: CreativeAsset; props: Props }) {
  const { auth, view, selected, onRefresh, onLocate } = props
  const t = creativeTake(view, item.id)
  const url = useBlobUrl(auth, item.blobSha)
  const j = item.meta.job
  const k = j.kind
  const placed = placements(view).find((p) => p.assetId === item.id)
  const [shot, setShot] = useState(
    placed?.shotId ?? j.shotId ?? (selected.length === 1 ? selected[0]! : ''),
  )
  const [gain, setGain] = useState(placed?.gainDb ?? 0)
  const [offset, setOffset] = useState(placed?.offsetSec ?? 0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const layer = k !== 'music' && k !== 'upscale'
  const liveShot = view.shots.find((s) => s.id === shot)
  const srt = creativeSrt(item)
  const apply = async (remove = false) => {
    if (busy) return
    const epoch = auth.snapshot().epoch
    setBusy(true)
    setError('')
    try {
      await studioApi.placeMedia(auth, view.project.id, {
        assetId: item.id,
        shotId: remove || k === 'music' ? undefined : shot,
        offsetSec: offset,
        gainDb: gain,
        remove,
      })
      if (auth.snapshot().epoch !== epoch) return
      onRefresh()
      if (!remove && shot && k !== 'music') onLocate(shot)
    } catch (e) {
      if (auth.snapshot().epoch === epoch) setError(studioErrorText(e))
    } finally {
      setBusy(false)
    }
  }
  const ok = t?.status === 'succeeded'
  return (
    <article className="smx-card" aria-label={item.name}>
      <div className="flex items-center justify-between gap-2">
        <strong>{tools[k]}</strong>
        <small>
          {placed
            ? '已上轨'
            : ok
              ? '已完成'
              : t?.status === 'failed'
                ? '未完成，请先核对外部用量'
                : t?.status === 'canceled'
                  ? '已取消'
                  : t?.status === 'running'
                    ? '生成中'
                    : '排队中'}
        </small>
      </div>
      <div>{item.name}</div>
      {ok && (
        <>
          {url &&
            (k === 'upscale' ? (
              // biome-ignore lint/a11y/useMediaCaption: raw preview of a user-provided clip
              <video src={url} controls playsInline preload="none" />
            ) : (
              // biome-ignore lint/a11y/useMediaCaption: generated audio is previewed alongside the script
              <audio src={url} controls preload="none" />
            ))}
          {srt && (
            <details>
              <summary>查看字幕</summary>
              <pre>{srt}</pre>
            </details>
          )}
          {url && (
            <a href={url} download={item.name}>
              下载原文件 · {((item.meta.durationMs ?? 0) / 1000).toFixed(1)} 秒
            </a>
          )}
          {srt && (
            <a
              href={`data:text/plain;charset=utf-8,${encodeURIComponent(srt)}`}
              download="captions.srt"
            >
              下载 SRT 字幕
            </a>
          )}
          {k !== 'music' && <Target view={view} value={liveShot ? shot : ''} onChange={setShot} />}
          {layer && liveShot && (
            <div className="flex gap-3">
              <label>
                起点（镜头内秒数）
                <input
                  type="number"
                  step=".1"
                  min="0"
                  max="60"
                  value={offset}
                  onChange={(e) => setOffset(Number(e.target.value))}
                />
              </label>
              {k !== 'captions' && (
                <label>
                  音量 · {gain} dB
                  <input
                    type="range"
                    min="-30"
                    max="0"
                    value={gain}
                    onChange={(e) => setGain(Number(e.target.value))}
                  />
                </label>
              )}
            </div>
          )}
          {k !== 'music' && !liveShot && (
            <small>{view.shots.length ? '先关联镜头，再添加到时间轴。' : '还没有镜头。先在项目设置中生成分镜，再回来关联这条素材。'}</small>
          )}
          {layer && liveShot && <small>可跨镜头播放，超出全片的部分会截短。</small>}
          <div className="flex gap-2 flex-wrap">
            <button
              type="button"
              className="st-btn st-btn-primary"
              disabled={
                busy ||
                (!liveShot && k !== 'music') ||
                !['running', 'paused', 'awaiting_user', 'done'].includes(view.project.status)
              }
              onClick={() => void apply()}
            >
              {k === 'music'
                ? '采用为全片配乐'
                : k === 'upscale'
                  ? '采用为镜头视频'
                  : placed
                    ? '更新轨道'
                    : '添加到时间轴'}
            </button>
            {placed && (
              <button
                type="button"
                className="st-btn"
                disabled={busy}
                onClick={() => void apply(true)}
              >
                移出时间轴
              </button>
            )}
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </article>
  )
}
// The project shell is keyed by auth epoch and project. Keep drafts in memory only.
function toolLimit(tool: Tool, voiceLimit: number) {
  return tool === 'sfx' ? 400 : tool === 'voice' ? voiceLimit : 2000
}
type ToolDraft = { text?: string; style?: string; voice?: string; seconds?: number }
export function StudioCreative(
  props: Props & {
    seed?: {
      seq: number
      prompt: string
      history?: boolean
      kind?: Tool
      sourceId?: string
      assetId?: string
    }
  },
) {
  const { auth, view, cap, selected, onRefresh, seed } = props
  const [kind, setKind] = useState<Tool>(
    cap.sharedEdge && cap.edge ? 'edge'
      : cap.subscriptionMusic && !cap.audioReady && !cap.openaiReady ? 'music' : 'voice',
  )
  const [openai, setOpenai] = useState(!cap.audioReady && !!cap.openaiReady)
  const [openaiVoice, setOpenaiVoice] = useState('coral')
  const [soundTool, setSoundTool] = useState<Tool | null>(null)
  const [soundVoice, setSoundVoice] = useState('auto')
  const soundReady = !!cap.sound && (kind !== 'voice' || cap.sound.voice)
  const useSound = soundTool === kind
  const useOpenai = !useSound && kind === 'voice' && openai
  const [paidMusic, setPaidMusic] = useState(false)
  const [drafts, setDrafts] = useState<Partial<Record<Tool, ToolDraft>>>({})
  const { text = '', style = '', voice = 'Kore', seconds = 5 } = drafts[kind] ?? {}
  const updateDraft = (patch: ToolDraft) => {
    setDrafts((prev) => ({ ...prev, [kind]: { ...prev[kind], ...patch } }))
  }
  const [voice2, setVoice2] = useState('Puck')
  const [edgeVoice, setEdge] = useState(EDGE_FALLBACK_VOICES[0]!.id)
  const [voiceQuery, setVoiceQuery] = useState('')
  const [remoteVoiceHits, setRemoteVoiceHits] = useState<{
    key: string
    voices: readonly StudioVoiceItem[]
  } | null>(null)
  const activeVoiceChannel = useOpenai ? 'openai' : 'gemini'
  const trimmedVoiceQuery = voiceQuery.trim()
  const voiceSearchKey = `${activeVoiceChannel}::${trimmedVoiceQuery}`

  useEffect(() => {
    if (!trimmedVoiceQuery || useSound || (kind !== 'voice' && kind !== 'dialogue')) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      studioApi
        .listVoices(
          auth,
          { channel: activeVoiceChannel, q: trimmedVoiceQuery, limit: 30, includeUnavailable: true },
          controller.signal,
        )
        .then((res) => {
          if (!controller.signal.aborted) {
            setRemoteVoiceHits({ key: voiceSearchKey, voices: res.voices })
          }
        })
        .catch(() => {
          // Silent fallback to client-side lexical matches.
        })
    }, 220)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [auth, activeVoiceChannel, kind, trimmedVoiceQuery, useSound, voiceSearchKey])

  const baseVoiceCatalog: readonly StudioVoiceItem[] =
    kind === 'edge'
      ? EDGE_FALLBACK_VOICES
      : useOpenai
        ? OPENAI_FALLBACK_VOICES
        : GEMINI_FALLBACK_VOICES

  const filteredVoiceCatalog = useMemo(() => {
    if (kind === 'edge' || !trimmedVoiceQuery) return baseVoiceCatalog
    if (remoteVoiceHits && remoteVoiceHits.key === voiceSearchKey && remoteVoiceHits.voices.length > 0) {
      return remoteVoiceHits.voices
    }
    return filterVoicesLocally(baseVoiceCatalog, trimmedVoiceQuery)
  }, [baseVoiceCatalog, kind, remoteVoiceHits, trimmedVoiceQuery, voiceSearchKey])

  const optionsWithCurrent = (items: readonly StudioVoiceItem[], currentId: string): readonly StudioVoiceItem[] => {
    const effective = items.length > 0 ? items : baseVoiceCatalog
    if (effective.some((v) => v.id === currentId)) return effective
    const currentItem = baseVoiceCatalog.find((v) => v.id === currentId)
    return currentItem ? [currentItem, ...effective] : effective
  }
  const [sound, setSound] = useState('rain')
  const [scale, setScale] = useState('1080p')
  const [sourceId, setSource] = useState('')
  const [lyrics, setLyrics] = useState('')
  const [instrumental, setInst] = useState(true)
  const [bpm, setBpm] = useState('')
  const selectedId = selected.length === 1 ? selected[0]! : ''
  const [lastSelection, setLastSelection] = useState(selectedId)
  const [shot, setShot] = useState(selectedId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [recent, setRecent] = useState('')
  const [history, setHistory] = useState(false)
  const retry = useRef<{ key: string; id: string } | null>(null)
  const hasPrompt = kind !== 'upscale' && kind !== 'captions' && kind !== 'ambient'
  const voiceLimit = useSound ? 600 : cap.sharedAudio ? 3200 : 2000
  const maxLength = toolLimit(kind, voiceLimit)
  const directorPrompt = seed?.history ? '' : (seed?.prompt.trim() ?? '')
  // This editor stays mounted while hidden. Reconcile new inputs before committing
  // the form, without resetting a user's draft or manual shot on unrelated renders.
  const [lastSeed, setLastSeed] = useState<number | null>(null)
  if (lastSelection !== selectedId) {
    setLastSelection(selectedId)
    setShot(selectedId)
  }
  if (seed && lastSeed !== seed.seq) {
    setLastSeed(seed.seq)
    setHistory(!!seed.history)
    setSoundTool(null)
    setPaidMusic(false)
    const target = seed.kind ?? kind
    if (seed.kind) {
      setKind(target)
      setSource(seed.sourceId ?? '')
      setError('')
      setShot(selectedId)
    }
    if (
      !['upscale', 'captions', 'ambient'].includes(target) &&
      directorPrompt &&
      directorPrompt.length <= toolLimit(target, voiceLimit) &&
      !drafts[target]?.text
    ) {
      setDrafts({ ...drafts, [target]: { ...drafts[target], text: directorPrompt } })
    }
  }
  const quoted = text ? `${text}\n${directorPrompt}` : directorPrompt
  const results = view.assets.filter(isCreative).reverse()
  const first = seed?.assetId
  if (first) results.sort((a, b) => Number(b.id === first) - Number(a.id === first))
  const video = kind === 'upscale'
  const src = video || kind === 'captions'
  const fx = kind === 'sfx' || kind === 'ambient'
  const sources = video
    ? view.takes
        .filter(
          (t) =>
            t.status === 'succeeded' &&
            flowProviderKind(t.provider) === 'video' &&
            t.blobSha &&
            t.ownerKind !== 'final',
        )
        .map((t) => ({
          id: t.id,
          label:
            view.assets.find((a) => a.id === t.ownerId)?.name ??
            `镜头 ${(view.shots.find((s) => s.id === t.ownerId)?.ordinal ?? 0) + 1} · v${t.version}`,
        }))
    : [
        ...view.assets
          .filter(
            (a) =>
              a.blobSha &&
              a.kind !== 'voice' &&
              ['audio/wav', 'audio/mpeg'].includes(String(a.meta?.mime)),
          )
          .map((a) => ({ id: a.id, label: a.name })),
        ...view.takes
          .filter(
            (t) => t.blobSha && t.status === 'succeeded' && ['line', 'music'].includes(t.ownerKind),
          )
          .map((t) => ({
            id: t.id,
            label: `${t.ownerKind === 'music' ? '配乐' : (view.lines.find((l) => l.id === t.ownerId)?.text ?? '台词')} · v${t.version}`,
          })),
      ]
  const managedMusic = kind === 'music' && cap.subscriptionMusic !== undefined
  const channel = useSound ? 'sound' : useOpenai
    ? 'openai'
    : managedMusic
      ? paidMusic
        ? 'api'
        : 'flow-music'
      : undefined
  const edgeShared = kind === 'edge' && !!cap.sharedEdge
  const shared = !useSound && ((!!cap.sharedAudio && googleTool(kind)) || edgeShared)
  const apiMusicReady = cap.apiMusicReady ?? cap.audioReady
  const blocked = useSound ? !soundReady : useOpenai
    ? !cap.openaiReady || !shared
    : channel === 'flow-music'
      ? !cap.subscriptionMusic
      : edgeShared
        ? !cap.edge
        : cap.audioOnly && !googleTool(kind)
          ? true
          : shared
            ? !(kind === 'music' ? apiMusicReady : cap.audioReady)
            : kind === 'sfx'
              ? !cap.sfx
              : video
                ? !cap.upscale
                : kind === 'edge'
                  ? !cap.edge
                  : kind === 'ambient'
                    ? false
                    : !cap.engine
  const badDialogue =
    kind === 'dialogue' && (voice === voice2 || !/^A:/m.test(text) || !/^B:/m.test(text))
  const projectBlock = projectBlockReason(view.project)
  const disabled =
    (kind === 'music' &&
      !!bpm &&
      (!Number.isInteger(Number(bpm)) || Number(bpm) < 40 || Number(bpm) > 220)) ||
    (kind === 'sfx' && text.trim().length > 400) ||
    text.length > maxLength ||
    blocked ||
    busy ||
    badDialogue ||
    (src ? !sources.some((s) => s.id === sourceId) : kind !== 'ambient' && !text.trim()) ||
    !!projectBlock
  const upload = async (file: File) => {
    const epoch = auth.snapshot().epoch
    setError('')
    setBusy(true)
    try {
      const asset = await studioApi.uploadAsset(auth, view.project.id, file, UPLOAD_AUDIO_TYPES)
      if (auth.snapshot().epoch === epoch) {
        setSource(asset.id)
        onRefresh()
      }
    } catch (e) {
      setError(studioErrorText(e))
    } finally {
      setBusy(false)
    }
  }
  const create = async () => {
    if (disabled) return
    const job: Job = { kind, shotId: shot || undefined }
    if (useSound) {
      job.channel = 'sound'
      if (!fx) job.seconds = drafts[kind]?.seconds
    }
    if (src) {
      job.sourceId = sourceId
      if (video) job.scale = scale
    } else if (kind === 'ambient') {
      job.sound = sound
      job.seconds = seconds
    } else {
      job.prompt = text.trim()
      if (kind === 'music') {
        if (channel) job.channel = channel
        job.instrumental = useSound || instrumental
        if (!job.instrumental && lyrics.trim()) job.lyrics = lyrics.trim()
        if (bpm) job.bpm = Number(bpm)
      }
      if (kind === 'edge') job.voice = edgeVoice
      if (kind === 'voice' || kind === 'dialogue') {
        if (useOpenai) job.channel = 'openai'
        job.voice = useSound ? soundVoice : useOpenai ? openaiVoice : voice
        job.style = style.trim() || undefined
        if (kind === 'dialogue') job.voice2 = voice2
      }
      if (kind === 'sfx') job.seconds = seconds
    }
    const key = JSON.stringify(job)
    const epoch = auth.snapshot().epoch
    if (retry.current?.key !== key) retry.current = { key, id: newRequestId() }
    setError('')
    setBusy(true)
    try {
      const result = await studioApi.createMedia(
        auth,
        view.project.id,
        job,
        retry.current.id,
        shared,
      )
      if (auth.snapshot().epoch !== epoch) return
      retry.current = null
      setHistory(true)
      setRecent(result.assetId)
      props.onCreated?.(result.assetId)
      onRefresh()
    } catch (e) {
      setError(studioErrorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="smx">
      <div className="flex items-center justify-between">
        <strong>{history ? '创作记录' : seed?.kind ? '创作设置' : cap.audioOnly ? '音乐与配音' : '声音、字幕与超分'}</strong>
        <button className="st-btn st-btn-sm" type="button" onClick={() => setHistory(!history)}>
          {history ? '＋ 新建创作' : `查看记录 · ${results.length}`}
        </button>
      </div>
      {history ? (
        <>
          {!results.length && <p>生成结果会保存在项目里，采用前不改变原片。</p>}
          {recent && !results.some((a) => a.id === recent) && (
            <output>已提交，正在同步项目…</output>
          )}
          {results.map((item) => (
            <Result key={item.id} item={item} props={props} />
          ))}
        </>
      ) : (
        <fieldset disabled={busy}>
          {projectBlock && <p role="status">{projectBlock}</p>}
          <details className="sf-settings" open={!seed?.kind}>
            <summary>创作类型 · {tools[kind]}</summary>
            <div className="sfc-mode-grid">
              {(Object.keys(tools) as Tool[])
                .filter((k) => !cap.audioOnly || (!!cap.sound && (k === 'sfx' || k === 'ambient')) || googleTool(k) || (cap.sharedEdge && k === 'edge'))
                .map((k) => (
                  <button
                    className="sfc-pill sfc-mode-btn"
                    key={k}
                    type="button"
                    aria-pressed={kind === k}
                    onClick={() => {
                      setSoundTool(null)
                      setPaidMusic(false)
                      setKind(k)
                      setError('')
                      setSource('')
                    }}
                  >
                    {tools[k]}
                  </button>
                ))}
            </div>
          </details>
          {(soundReady || useSound) && (fx || kind === 'voice' || kind === 'music') && (
            <div className="st-cap">
              <label>
                <input
                  type="checkbox"
                  checked={useSound}
                  onChange={(e) => setSoundTool(e.target.checked ? kind : null)}
                />
                使用 OpenAI Sound
              </label>
              {useSound && !fx && (
                <label>
                  {kind === 'voice' ? '合成旁白' : '原创纯音乐'} · 时长（秒）
                  <select
                    value={drafts[kind]?.seconds ?? ''}
                    onChange={(e) => updateDraft({ seconds: Number(e.target.value) || undefined })}
                  >
                    <option value="">{kind === 'voice' ? '按文本估算' : '默认 20 秒'}</option>
                    {Array.from({ length: 60 }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
                  </select>
                </label>
              )}
            </div>
          )}
          {!useSound && (kind === 'music' || kind === 'voice' || kind === 'dialogue') && (
            <div className="st-cap">
              {kind === 'voice' && cap.sharedAudio && cap.openaiReady !== undefined && (
                <label>
                  配音服务
                  <select
                    value={openai ? 'openai' : 'gemini'}
                    onChange={(e) => setOpenai(e.target.value === 'openai')}
                  >
                    <option value="gemini" disabled={!cap.audioReady}>
                      Gemini TTS{!cap.audioReady ? ' · 暂不可用' : ' · 30 音色'}
                    </option>
                    <option value="openai" disabled={!cap.openaiReady}>
                      OpenAI TTS{!cap.openaiReady ? ' · 暂不可用' : ' · 13 音色'}
                    </option>
                  </select>
                </label>
              )}
              {managedMusic && apiMusicReady && (
                <label>
                  音乐来源
                  <select value={channel} onChange={(e) => setPaidMusic(e.target.value === 'api')}>
                    <option value="flow-music">Flow Music · {cap.subscriptionMusic ? '订阅优先' : '订阅暂不可用'}</option>
                    <option value="api">Lyria API · 另行计费</option>
                  </select>
                </label>
              )}
              {kind === 'dialogue' && <p>双人对白使用 Gemini，按 A: 和 B: 分行填写。</p>}
              {kind === 'music' && <p>已有原曲？请在「配乐库 → 我的音乐」上传并采用。</p>}
              {blocked ? null : channel === 'flow-music'
                ? '每人 24 小时最多 10 条共享音频。'
                : shared
                  ? kind === 'voice'
                    ? '长文自动分段，合成一条音轨。每段计一次，24 小时内共享音频最多 10 次。'
                    : '使用平台 API 额度，每人 24 小时最多 10 次。'
                  : '使用个人 Google API 额度，不走 Flow 共享池。'}
            </div>
          )}
          {blocked && (
            <output>
              {useSound ? 'Sound 暂不可用，不会自动切换服务。' : channel === 'flow-music'
                ? '订阅暂不可用，请联系管理员验证音乐权益。不会自动改用 API。'
                : shared && kind !== 'music'
                  ? '所选配音服务暂不可用，请稍后重试或手动选择其他服务。'
                  : shared
                    ? '共享音频池暂不可用。请稍后刷新，或联系管理员检查服务状态。'
                    : kind === 'sfx'
                      ? '暂未开通 AI 拟声音效（未配置 ElevenLabs）。也可选择「环境音」，本地生成雨声、海浪等。'
                      : '服务未连接，请刷新服务后再试。'}
            </output>
          )}
          {src && (
            <>
              <label>
                {video ? '选择 Flow 原视频' : '选择待转写音频'}
                <select value={sourceId} onChange={(e) => setSource(e.target.value)}>
                  <option value="">{sources.length ? '请选择项目素材' : '暂无可用素材'}</option>
                  {sources.map((s) => (
                    <option value={s.id} key={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
              {video ? (
                <label>
                  目标清晰度
                  <select value={scale} onChange={(e) => setScale(e.target.value)}>
                    <option value="1080p">1080p · 增强</option>
                    <option value="4k">4K · Ultra · 消耗积分</option>
                  </select>
                </label>
              ) : (
                <label>
                  或上传录音 · MP3 / WAV，最多 25 MB
                  <input
                    type="file"
                    accept="audio/mpeg,audio/wav"
                    onChange={(e) => {
                      const f = e.currentTarget.files?.[0]
                      e.currentTarget.value = ''
                      if (f) void upload(f)
                    }}
                  />
                </label>
              )}
            </>
          )}
          {hasPrompt && (
            <label>
              {kind === 'music'
                ? '曲风、乐器与情绪'
                : kind === 'sfx'
                  ? '音效描述'
                  : kind === 'dialogue'
                    ? '对白脚本 · 每行以 A: 或 B: 开头'
                    : kind === 'voice' && shared
                      ? '朗读文本 · ' + text.length + ' / ' + maxLength
                      : '朗读文本'}
              <textarea
                value={text}
                rows={4}
                maxLength={kind === 'voice' && shared ? undefined : maxLength}
                onChange={(e) => updateDraft({ text: e.target.value })}
                placeholder={
                  kind === 'dialogue'
                    ? 'A: 你听到了吗？\nB: 雨停了。'
                    : kind === 'music'
                      ? '极简钢琴，远处有潮汐声，节奏舒缓'
                      : '写下要创作的内容…'
                }
              />
            </label>
          )}
          {kind === 'voice' && text.length > maxLength && (
            <output>单次最多 {maxLength} 字，已保留完整原稿，请分批提交。</output>
          )}
          {hasPrompt && directorPrompt && !text.includes(directorPrompt) && (
            <button
              type="button"
              className="st-btn st-btn-sm"
              disabled={quoted.length > maxLength}
              title={quoted.length > maxLength ? '引用后将超过字数上限' : directorPrompt}
              onClick={() => updateDraft({ text: quoted })}
            >
              引用导演指令
            </button>
          )}
          {(kind === 'voice' || kind === 'dialogue' || kind === 'edge') && (
            <>
              {!useSound && kind !== 'edge' && (
                <label>
                  搜索音色（可选）
                  <input
                    type="search"
                    value={voiceQuery}
                    maxLength={120}
                    placeholder="搜音色风格：沉稳纪录片、温婉女声、磁性男声、英式…"
                    onChange={(e) => setVoiceQuery(e.target.value)}
                  />
                  {trimmedVoiceQuery && (
                    <small>
                      {filteredVoiceCatalog.length > 0
                        ? `匹配 ${filteredVoiceCatalog.length} 个音色`
                        : `未找到匹配「${trimmedVoiceQuery}」的音色，显示全部 ${baseVoiceCatalog.length} 个音色`}
                    </small>
                  )}
                </label>
              )}
              {!useSound && kind !== 'edge' && trimmedVoiceQuery && filteredVoiceCatalog.length > 0 && (
                <div className="flex flex-wrap gap-1.5" aria-label="匹配音色快捷选择">
                  {filteredVoiceCatalog.slice(0, 6).map((item) => {
                    const currentPrimary = useOpenai ? openaiVoice : voice
                    const active = currentPrimary === item.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="sfc-pill"
                        aria-pressed={active}
                        title={item.description[0]}
                        onClick={() => {
                          if (useOpenai) setOpenaiVoice(item.id)
                          else updateDraft({ voice: item.id })
                        }}
                      >
                        {item.name}
                      </button>
                    )
                  })}
                </div>
              )}
              <div className="flex gap-2">
                <label>
                  {kind === 'dialogue' ? '角色 A' : '音色'}
                  <select
                    value={useSound ? soundVoice : kind === 'edge' ? edgeVoice : useOpenai ? openaiVoice : voice}
                    onChange={(e) => {
                      if (useSound) setSoundVoice(e.target.value)
                      else if (kind === 'edge') setEdge(e.target.value)
                      else if (useOpenai) setOpenaiVoice(e.target.value)
                      else updateDraft({ voice: e.target.value })
                    }}
                  >
                    {useSound ? (
                      <>
                        <option value="auto">自动匹配</option>
                        <option value="female">女声</option>
                        <option value="male">男声</option>
                      </>
                    ) : optionsWithCurrent(
                        filteredVoiceCatalog,
                        kind === 'edge' ? edgeVoice : useOpenai ? openaiVoice : voice,
                      ).map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </label>
                {kind === 'dialogue' && (
                  <label>
                    角色 B
                    <select value={voice2} onChange={(e) => setVoice2(e.target.value)}>
                      {optionsWithCurrent(filteredVoiceCatalog, voice2).map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {!useSound && (
                <small>
                  {
                    baseVoiceCatalog.find(
                      (v) => v.id === (kind === 'edge' ? edgeVoice : useOpenai ? openaiVoice : voice),
                    )?.description[0]
                  }
                </small>
              )}
              {kind !== 'edge' && (
                <label>
                  语气（可选）
                  <input
                    value={style}
                    maxLength={120}
                    placeholder="温暖沉静，句尾略停顿"
                    onChange={(e) => updateDraft({ style: e.target.value })}
                  />
                </label>
              )}
              {badDialogue && <small>请使用不同音色，并给 A 和 B 都写上台词。</small>}
            </>
          )}
          {kind === 'music' && (
            <>
              {!useSound && <label>
                形式
                <select
                  value={instrumental ? 'pure' : 'song'}
                  onChange={(e) => setInst(e.target.value === 'pure')}
                >
                  <option value="pure">纯音乐</option>
                  <option value="song">带人声歌曲</option>
                </select>
              </label>}
              {!useSound && !instrumental && (
                <label>
                  歌词（可选）
                  <textarea
                    rows={4}
                    maxLength={2000}
                    value={lyrics}
                    onChange={(e) => setLyrics(e.target.value)}
                  />
                </label>
              )}
              <label>
                速度 BPM（可选）
                <input
                  type="number"
                  min="40"
                  max="220"
                  value={bpm}
                  onChange={(e) => setBpm(e.target.value)}
                />
              </label>
            </>
          )}
          {kind === 'ambient' && (
            <label>
              声音
              <select value={sound} onChange={(e) => setSound(e.target.value)}>
                {Object.entries(ambience).map(([k, n]) => (
                  <option key={k} value={k}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          )}
          {fx && (
            <label>
              时长 · {seconds} 秒
              <input
                type="range"
                min="1"
                max="15"
                value={seconds}
                onChange={(e) => updateDraft({ seconds: Number(e.target.value) })}
              />
            </label>
          )}
          <Target view={view} value={shot} onChange={setShot} />
          <div className="sfc-footer">
            <small>{!blocked && feeFor(kind, shared, channel) + '。'}结果先保存到项目，采用后才进入时间轴。</small>
            {error && <span role="alert">{error}</span>}
            <button
              className="sfc-submit"
              type="button"
              disabled={disabled}
              onClick={() => void create()}
            >
              {busy
                ? '处理中…'
                : `确认${video ? '超分' : kind === 'captions' ? '转写' : '生成'} · ${tools[kind]}`}
            </button>
          </div>
        </fieldset>
      )}
    </div>
  )
}
