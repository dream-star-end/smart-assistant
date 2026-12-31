import {
  Clapperboard,
  Clock3,
  MessageSquarePlus,
  Pause,
  Play,
  Scissors,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useBlobUrl } from '../../hooks/useBlobUrl'
import {
  type PreviewFrame,
  type PreviewVoice,
  filmBoard,
  filmSpans,
  previewBranch,
  previewDraft,
} from '../../lib/studio/filmPreview'
import { formatTimecode } from '../../lib/studio/format'
import type { StudioProjectView, StudioTake } from '../../lib/studio/types'
import type { WorkflowNode } from '../../lib/studio/workflowTypes'
import type { AuthSession } from '../../lib/types'
import { Button } from '../ui/Button'

export interface StudioFilmPreviewProps {
  auth: AuthSession
  view: StudioProjectView
  onAskDirector?: (draft: { nodeId?: string; prompt: string }) => void
  onOpenTimeline?: (composeId?: string) => void
  preferredComposeId?: string
  onComposeChange?: (id: string) => void
}

const tap = 'min-h-11 @[640px]/preview:min-h-8 px-2'

/** Use native controls for an actual render. The storyboard is a different,
 * clearly labelled clock, never an alleged reconstruction of that file. */
export function StudioFilmPreview(props: StudioFilmPreviewProps) {
  const { auth, view, preferredComposeId, onComposeChange } = props
  const [choice, setChoice] = useState<string>()
  const { cuts, cut, film } = previewBranch(view, preferredComposeId ?? choice)
  const cutId = cut?.id
  useEffect(() => {
    if (cutId && cutId !== preferredComposeId && cutId !== choice) onComposeChange?.(cutId)
  }, [cutId, preferredComposeId, choice, onComposeChange])
  return (
    <section
      aria-label="作品预览"
      className="@container/preview min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain"
    >
      <div className="mx-auto w-full max-w-6xl p-3 @[640px]/preview:p-5">
        {cuts.length > 1 && (
          <label className="mb-3 flex min-w-0 items-center gap-2 text-meta text-muted">
            合成分支
            <select
              value={cut?.id ?? ''}
              onChange={(e) => {
                setChoice(e.target.value)
                onComposeChange?.(e.target.value)
              }}
              className="min-h-11 min-w-0 max-w-[70%] rounded-lg border border-border bg-surface px-2 text-body text-fg max-md:text-base @[640px]/preview:min-h-8"
            >
              {!cut && (
                <option value="" disabled>
                  选择要查看的分支
                </option>
              )}
              {cuts.map((n, i) => (
                <option key={n.id} value={n.id}>
                  {i + 1} · {n.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {(cut || cuts.length <= 1) && (
          <FilmPlayer
            key={`${auth.snapshot().epoch}:${view.project.id}:${cut?.id ?? ''}`}
            {...props}
            cut={cut}
            film={film}
          />
        )}
      </div>
    </section>
  )
}

function FilmPlayer({
  auth,
  view,
  cut,
  film,
  onAskDirector,
  onOpenTimeline,
}: StudioFilmPreviewProps & {
  cut?: WorkflowNode
  film?: StudioTake
}) {
  const board = useMemo(() => filmBoard(view, cut), [view, cut])
  const { duration, frames, voices } = board
  const [mode, setMode] = useState<'film' | 'board'>(film ? 'film' : 'board')
  const [running, setRunning] = useState(false)
  const [mute, setMute] = useState(false)
  const [at, setAt] = useState(0)
  const [failed, setFailed] = useState<string>()
  const [playhead, setPlayhead] = useState({ id: '', sec: 0 })
  const [side, setSide] = useState<{ key: string; number: number }>()
  const video = useRef<HTMLVideoElement>(null)
  const showing = !!film && (mode === 'film' || !frames.length)
  const url = useBlobUrl(auth, showing ? film.blobSha : null)
  const time = showing ? (playhead.id === film.id ? playhead.sec : 0) : Math.min(at, duration)
  const spans: ReturnType<typeof filmSpans> = showing ? filmSpans(cut, film) : frames
  const current = spans.filter(
    (s) => s.startSec <= time && (time < s.endSec || (s === spans.at(-1) && time === s.endSec)),
  )
  const seamKey =
    current.length > 1
      ? JSON.stringify([
          showing ? film.id : (view.workflow?.timeline.revisionId ?? view.project.rev),
          showing ? film.blobSha : 'board',
          current.map((s) => [s.clipId, s.nodeId, s.startSec]),
        ])
      : undefined
  const targetNumber = seamKey && side?.key === seamKey ? side.number : undefined
  const position = spans.indexOf(current.at(-1)!)
  const frame = showing ? undefined : frames[position]
  const jump = useCallback(
    (index: number) => {
      video.current?.pause()
      setMode('board')
      setRunning(false)
      setAt(frames[index]!.startSec)
    },
    [frames],
  )
  useEffect(() => {
    if (!running || showing || !duration) return
    let previous = performance.now()
    const timer = window.setInterval(() => {
      const now = performance.now()
      const delta = (now - previous) / 1000
      previous = now
      setAt((t) => Math.min(duration, t + delta))
    }, 80)
    const suspend = () => {
      if (document.hidden) setRunning(false)
    }
    document.addEventListener('visibilitychange', suspend)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', suspend)
    }
  }, [duration, running, showing])
  useEffect(() => {
    if (showing || at >= duration) setRunning(false)
  }, [at, duration, showing])
  const annotate = () => {
    const point = showing ? video.current?.currentTime : time
    if (point === undefined || !Number.isFinite(point)) return
    video.current?.pause()
    setRunning(false)
    onAskDirector?.(
      previewDraft({
        view,
        cut,
        film: showing ? film : undefined,
        spans,
        time: point,
        targetNumber,
      }),
    )
  }
  if (!frames.length && !film) {
    return (
      <div className="oc-surface-recessed flex min-h-44 flex-col items-center justify-center gap-2 rounded-xl p-5 text-center text-body text-muted">
        <Clapperboard size={22} />
        {view.project.status === 'planning'
          ? '分镜规划中，完成后可在这里预演'
          : '添加分镜后，可用已有画面与旁白预演'}
      </div>
    )
  }
  return (
    <div className="grid min-w-0 grid-cols-1 gap-4 @[760px]/preview:grid-cols-[minmax(0,1fr)_minmax(14rem,28%)]">
      <div className="min-w-0">
        <div className="mb-2 flex flex-wrap items-center gap-1 text-meta">
          {film && (
            <Button
              size="sm"
              variant={showing ? 'subtle' : 'ghost'}
              aria-pressed={showing}
              className={tap}
              onClick={() => {
                setRunning(false)
                setMode('film')
              }}
            >
              成片 v{film.version}
              {cut?.stale && ' · 有新修改'}
            </Button>
          )}
          {!!frames.length && (
            <Button
              size="sm"
              variant={!showing ? 'subtle' : 'ghost'}
              aria-pressed={!showing}
              className={tap}
              onClick={() => {
                video.current?.pause()
                setMode('board')
              }}
            >
              分镜预演
            </Button>
          )}
          {onOpenTimeline && cut && (
            <Button
              size="sm"
              variant="ghost"
              className={`${tap} ml-auto`}
              onClick={() => onOpenTimeline(cut.id)}
            >
              <Scissors size={14} />
              精剪
            </Button>
          )}
        </div>
        <div
          className="oc-surface-recessed relative mx-auto flex aspect-video max-h-[52dvh] w-full items-center justify-center overflow-hidden rounded-xl text-body text-muted"
          style={{ aspectRatio: view.project.aspect.replace(':', '/') }}
        >
          {showing ? (
            !url || failed === url ? (
              <span>{url ? '成片暂时无法播放' : '正在载入成片…'}</span>
            ) : (
              // biome-ignore lint/a11y/useMediaCaption: play the exported film as delivered (burned-in, separate SRT, or deliberately silent).
              <video
                key={`${film.id}:${film.blobSha}`}
                ref={video}
                controls
                playsInline
                preload="metadata"
                src={url}
                aria-label={`成片 v${film.version}`}
                className="h-full w-full object-contain"
                onError={() => setFailed(url)}
                onLoadedMetadata={(e) => {
                  if (playhead.id === film.id && playhead.sec > 0)
                    e.currentTarget.currentTime = playhead.sec
                }}
                onPause={(e) => setPlayhead({ id: film.id, sec: e.currentTarget.currentTime })}
                onTimeUpdate={(e) => setPlayhead({ id: film.id, sec: e.currentTarget.currentTime })}
                onSeeked={(e) => setPlayhead({ id: film.id, sec: e.currentTarget.currentTime })}
              />
            )
          ) : (
            frame && <PreviewStill auth={auth} frame={frame} />
          )}
        </div>
        {!showing && (
          <>
            <div className="mt-2 flex items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                className="min-h-11 min-w-11 px-0"
                aria-label={running ? '暂停预演' : '播放预演'}
                onClick={() => {
                  if (at >= duration) setAt(0)
                  setRunning(!running)
                }}
              >
                {running ? <Pause size={17} /> : <Play size={17} />}
              </Button>
              <input
                type="range"
                min={0}
                max={duration}
                step={0.01}
                value={time}
                aria-label="分镜预演进度"
                aria-valuetext={formatTimecode(time)}
                onChange={(e) => setAt(Number(e.target.value))}
                className="h-11 min-w-0 flex-1 cursor-pointer accent-accent"
              />
              <span className="text-caption tabular-nums text-muted">
                {formatTimecode(duration)}
              </span>
              {!!voices.length && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="min-h-11 min-w-11 px-0"
                  aria-label={mute ? '开启旁白' : '静音旁白'}
                  onClick={() => setMute(!mute)}
                >
                  {mute ? <VolumeX size={16} /> : <Volume2 size={16} />}
                </Button>
              )}
            </div>
            {!mute &&
              voices
                .filter((v) => v.start <= time && time < v.end)
                .map((v) => (
                  <PreviewSound key={v.id} auth={auth} voice={v} playing={running} time={time} />
                ))}
            <p className="text-caption text-muted">
              按分镜节奏预演{voices.length ? '，仅播放已有旁白' : '，未配音处为静音'}。不生成视频。
            </p>
          </>
        )}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-meta text-muted">
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Clock3 size={14} />
            {formatTimecode(time)}
            {current.length
              ? ` · ${current.map((s) => `第 ${spans.indexOf(s) + 1} 镜`).join(' / ')}`
              : ' · 按时间定位'}
          </span>
          {onAskDirector && seamKey && (
            <select
              aria-label="接缝修改范围"
              className="min-h-11 min-w-0 max-w-full rounded-lg border border-border bg-surface px-2 text-body text-fg max-md:text-base @[640px]/preview:min-h-8"
              value={targetNumber ?? 0}
              onFocus={() => {
                video.current?.pause()
                setRunning(false)
              }}
              onChange={(e) => setSide({ key: seamKey, number: Number(e.target.value) })}
            >
              <option value={0}>接缝两侧</option>
              {current.map((s) => {
                const number = spans.indexOf(s) + 1
                return (
                  <option key={number} value={number}>
                    仅第 {number} 镜
                  </option>
                )
              })}
            </select>
          )}
          {onAskDirector && (
            <Button
              size="sm"
              className={tap}
              disabled={showing && (!url || failed === url)}
              title="暂停并将时间码、镜头和版本填入导演草稿，不自动发送"
              onClick={annotate}
            >
              <MessageSquarePlus size={15} />
              在这里提意见
            </Button>
          )}
        </div>
        {frame && (
          <div className="mt-3 space-y-1 text-body wrap-anywhere">
            <strong>{frame.title}</strong>
            {frame.description && (
              <p className="whitespace-pre-wrap text-muted">{frame.description}</p>
            )}
            {frame.line && <p className="whitespace-pre-wrap">旁白 · {frame.line}</p>}
          </div>
        )}
      </div>
      {!!frames.length && (
        <aside className="min-w-0">
          <h3 className="mb-2 text-body font-medium">分镜方案 · {frames.length} 镜</h3>
          <div className="flex gap-2 overflow-x-auto pb-2 @[760px]/preview:max-h-[70dvh] @[760px]/preview:flex-col @[760px]/preview:overflow-y-auto">
            {frames.map((f, i) => (
              <ShotButton
                key={`${f.clipId}:${i}`}
                index={i}
                frame={f}
                active={!showing && position === i}
                jump={jump}
              />
            ))}
          </div>
        </aside>
      )}
    </div>
  )
}

const ShotButton = memo(function ShotButton({
  frame,
  index,
  active,
  jump,
}: {
  frame: PreviewFrame
  index: number
  active: boolean
  jump: (i: number) => void
}) {
  return (
    <button
      type="button"
      onClick={() => jump(index)}
      aria-pressed={active}
      aria-label={`预演第 ${index + 1} 镜：${frame.title}`}
      className={`oc-surface-card flex w-44 shrink-0 cursor-pointer flex-col gap-1 rounded-xl border p-3 text-left text-body @[760px]/preview:w-full ${active ? 'border-accent bg-hover' : 'border-border hover:bg-hover'}`}
    >
      <span className="flex w-full justify-between gap-1 text-caption tabular-nums text-muted">
        <span>第 {index + 1} 镜</span>
        <span>
          {frame.estimated ? '预计 ' : '已定时长 '}
          {Number((frame.endSec - frame.startSec).toFixed(2))} 秒
        </span>
      </span>
      <strong className="line-clamp-1 w-full">{frame.title}</strong>
      {(frame.line || frame.description) && (
        <span className="line-clamp-2 w-full wrap-anywhere text-meta text-muted">
          {frame.line || frame.description}
        </span>
      )}
    </button>
  )
})

function PreviewStill({ auth, frame }: { auth: AuthSession; frame: PreviewFrame }) {
  const url = useBlobUrl(auth, frame.frame)
  const [failed, setFailed] = useState<string>()
  if (url && failed !== url)
    return (
      <img
        src={url}
        alt={frame.title}
        className="h-full w-full object-contain"
        onError={() => setFailed(url)}
      />
    )
  return (
    <div className="flex min-w-0 flex-col items-center gap-2 p-4 text-center">
      <Clapperboard size={22} />
      <span>
        {frame.frame ? (failed && failed === url ? '首帧暂不可用' : '首帧加载中') : '分镜占位'}
      </span>
      <strong className="line-clamp-2 text-title text-fg wrap-anywhere">{frame.title}</strong>
    </div>
  )
}

function PreviewSound({
  auth,
  voice,
  playing,
  time,
}: { auth: AuthSession; voice: PreviewVoice; playing: boolean; time: number }) {
  const url = useBlobUrl(auth, voice.sha)
  const ref = useRef<HTMLAudioElement>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const audio = ref.current
    if (!url || !audio) return
    const target = voice.offset + (time - voice.start) * voice.rate
    audio.volume = Math.max(0, Math.min(1, voice.gain))
    audio.playbackRate = Math.max(0.5, Math.min(2, voice.rate))
    if (Math.abs(audio.currentTime - target) > (playing ? 0.18 : 0.01)) audio.currentTime = target
  }, [url, voice, time, playing])
  useEffect(() => {
    const audio = ref.current
    if (!url || !audio || !playing) return
    let live = true
    setFailed(false)
    audio.play().catch(() => {
      if (live) setFailed(true)
    })
    return () => {
      live = false
      audio.pause()
    }
  }, [url, playing])
  if (!url) return null
  return (
    <>
      {/* biome-ignore lint/a11y/useMediaCaption: storyboard text and narration are both shown with the current shot. */}
      <audio
        ref={ref}
        src={url}
        aria-label="预演旁白"
        preload="metadata"
        onError={() => setFailed(true)}
      />
      {failed && (
        <span className="text-caption text-muted">旁白暂时无法播放，请重试或静音预演。</span>
      )}
    </>
  )
}
