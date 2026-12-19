import {
  ChartNoAxesGantt,
  ChevronDown,
  ChevronUp,
  Maximize2,
  Mic,
  Minimize2,
  Music2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Video,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useBlobUrl } from '../../hooks/useBlobUrl'
import { tools } from '../../lib/studio/creative'
import { formatTimecode } from '../../lib/studio/format'
import {
  type ShotCardModel,
  type TimelineModel,
  rulerTicks,
  shotLabel,
  timeline,
} from '../../lib/studio/model'
import { musicInfo, storedEdit } from '../../lib/studio/music'
import type { StudioProjectView, StudioTake } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { MediaThumb } from './MediaThumb'
import { StudioCutPlayer, musicSpan } from './StudioCutPlayer'
import { audioPeaks } from './Waveform'
import './StudioCut.css'

export interface StudioCutProps {
  auth: AuthSession
  view: StudioProjectView
  cards: ShotCardModel[]
  selected: string[]
  onSelect: (ids: string[]) => void
  onOpenShot: (id: string) => void
  onEdit: (editing: boolean) => void
  editing: boolean
  preview: { id: string; seq: number } | null
  onTool: (tool: 'music' | 'voice') => void
}

const pct = (value: number, total: number) => `${(100 * value) / total}%`
const seconds = (value: number) => `${Number(value.toFixed(2))} 秒`
const clock = (value: number) => formatTimecode(Math.floor(value)).split('.')[0]

// timeline() lays clips out in order, end-exclusive except at the film's end.
// Use the same boundary rule for a frame tick, the scrubber and a shot click.
function clipIndexAt(clips: TimelineModel['clips'], at: number) {
  let low = 0
  let high = clips.length - 1
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (clips[mid].end <= at) low = mid + 1
    else high = mid
  }
  return high
}

function Peaks({ auth, take }: { auth: AuthSession; take: StudioTake }) {
  const sha = take.blobSha
  const url = useBlobUrl(auth, sha)
  const [path, setPath] = useState('')
  useEffect(() => {
    if (!sha || !url) return
    let live = true
    audioPeaks(sha, url, 320)
      .then((peaks) => {
        if (!live) return
        setPath(peaks.map((p, i) => `M${i * 3 + 1} ${10 - p * 10}v${20 * p}`).join(''))
      })
      .catch(() => {
        if (live) setPath('')
      })
    return () => {
      live = false
    }
  }, [sha, url])
  return path ? (
    <svg viewBox="0 0 960 20" preserveAspectRatio="none" role="img" aria-label="配乐原声波形">
      <path d={path} stroke="currentColor" strokeWidth="1.6" />
    </svg>
  ) : null
}

type TracksProps = Pick<StudioCutProps, 'auth' | 'selected' | 'view' | 'onOpenShot' | 'onTool'> & {
  model: TimelineModel
  media: Map<string, StudioTake | null>
  seek: (time: number) => void
}

// Selecting a shot changes the track buttons, not the other thumbnails' media.
const ClipThumb = memo(MediaThumb)

// Keep decoded tracks and thumbnails out of the player clock's render path.
const Tracks = memo(function Tracks({
  auth,
  model,
  media,
  selected,
  view,
  seek,
  onOpenShot,
  onTool,
}: TracksProps) {
  const { clips, lines, music, total } = model
  const range = musicSpan(storedEdit(view), total)
  const track = musicInfo(music)
  const title = track?.track?.title || track?.license?.title || '项目配乐'
  const ticks = rulerTicks(total)
  const stride = Math.max(1, Math.ceil(ticks.length / 7))
  return (
    <>
      <div className="sw-cut-ticks" aria-hidden="true">
        {ticks
          .filter((s, i) => !(i % stride) && s < total * 0.9)
          .map((s) => (
            <span key={s} style={{ left: pct(s, total) }}>
              {clock(s)}
            </span>
          ))}
        <span style={{ left: '100%' }}>{clock(total)}</span>
      </div>
      <div className="sw-cut-film">
        {clips.map(({ shot, start, end }) => {
          const take = media.get(shot.id) ?? null
          const label = `${shotLabel(shot)} · ${seconds(end - start)}${take ? '' : ' · 暂无画面'}`
          return (
            <button
              key={shot.id}
              type="button"
              className="sw-cut-clip"
              style={{ left: pct(start, total), width: pct(end - start, total) }}
              aria-label={`时间轴 ${label}`}
              title={label}
              aria-pressed={selected.includes(shot.id)}
              onClick={(e) => {
                const { left, width } = e.currentTarget.getBoundingClientRect()
                const ratio =
                  e.detail && width ? Math.max(0, Math.min(0.999, (e.clientX - left) / width)) : 0
                seek(start + ratio * (end - start))
              }}
              onDoubleClick={() => onOpenShot(shot.id)}
            >
              <ClipThumb auth={auth} take={take} />
              <span>{String(shot.ordinal + 1).padStart(2, '0')}</span>
              <small>{seconds(end - start)}</small>
            </button>
          )
        })}
      </div>
      {lines.length > 0 && (
        <div className="sw-cut-voice">
          {lines.map(({ line, start, end, take, placed, fits }) => (
            <button
              key={line.id}
              type="button"
              style={{ left: pct(start, total), width: pct(Math.max(0, end - start), total) }}
              data-fits={fits}
              title={`${line.text} · ${!fits ? '配音超出镜头时长' : !take?.blobSha ? '待配音' : !placed ? '预估位置' : '已配音'}`}
              onClick={() => seek(start)}
            >
              {take?.blobSha && <Mic size={11} />}
              {line.text}
            </button>
          ))}
        </div>
      )}
      {model.layers?.map((l) => (
        <div key={l.assetId} className="sw-cut-voice">
          <button
            type="button"
            style={{ left: pct(l.start, total), width: pct(Math.max(0.1, l.end - l.start), total) }}
            onClick={() => seek(l.start)}
            title={l.name}
          >
            {l.name}
          </button>
        </div>
      ))}
      <button
        type="button"
        className="sw-cut-music"
        aria-label={music ? `更换配乐：${title}` : '添加配乐'}
        onClick={() => onTool('music')}
      >
        {music ? (
          <span
            style={{
              left: pct(range.start, total),
              width: pct(Math.max(0, range.end - range.start), total),
            }}
          >
            <Peaks key={music.blobSha} auth={auth} take={music} />
            <b>{title}</b>
          </span>
        ) : (
          '＋ 添加配乐'
        )}
      </button>
    </>
  )
})

export function StudioCut(props: StudioCutProps) {
  return <Cut key={`${props.auth.snapshot().epoch}:${props.view.project.id}`} {...props} />
}

function Cut({
  auth,
  view,
  cards,
  selected,
  editing,
  preview,
  onSelect,
  onOpenShot,
  onEdit,
  onTool,
}: StudioCutProps) {
  const model = useMemo(() => timeline(view), [view])
  const { total, clips, lines, music } = model
  const byShot = useMemo(() => {
    const index = new Map(
      clips.map((clip) => [clip.shot.id, { clip, cues: [] as TimelineModel['lines'] }]),
    )
    for (const cue of lines) {
      const id = cue.line.shotId
      if (id) index.get(id)?.cues.push(cue)
    }
    return index
  }, [clips, lines])
  const media = useMemo(() => new Map(cards.map((c) => [c.shot.id, c.shown])), [cards])
  const [folded, setFolded] = useState(false)
  const [muted, setMuted] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [seekId, setSeekId] = useState(0)
  const rail = useRef<HTMLDivElement>(null)
  const requested = useRef<number | null>(null)
  const selection = selected.length === 1 ? selected[0] : null
  const lastSelection = useRef<string | null>(null)
  const at = Math.min(time, total)
  const index = clipIndexAt(clips, at)
  const clip = clips[index]
  const current = clip?.shot.id
  const cue = byShot.get(current)?.cues.find((l) => l.start <= at && at < l.end)
  const pause = useCallback(() => setPlaying(false), [])
  const seek = useCallback(
    (t: number) => {
      const dest = Math.max(0, Math.min(t, total))
      const id = clips[clipIndexAt(clips, dest)]?.shot.id
      setTime(dest)
      setSeekId((i) => i + 1)
      if (id && id !== selection) {
        onSelect([id])
      }
    },
    [total, clips, onSelect, selection],
  )

  useLayoutEffect(() => {
    if (!preview) requested.current = null
    if (preview && requested.current !== preview.seq && clips.length) {
      const target = preview.id ? byShot.get(preview.id)?.clip : clips[0]
      if (!target) return
      lastSelection.current = selection
      requested.current = preview.seq
      if (!editing) onEdit(true)
      seek(target.start)
      setPlaying(true)
      return
    }
    if (selection !== lastSelection.current) {
      lastSelection.current = selection
      const target = selection ? byShot.get(selection)?.clip : undefined
      if (target && target.shot.id !== current) seek(target.start)
    }
  }, [preview, clips, byShot, editing, onEdit, selection, current, seek])

  useEffect(() => {
    if (!editing || time >= total) {
      pause()
      if (time > total) setTime(total)
    }
  }, [editing, time, total, pause])

  useLayoutEffect(() => {
    const row = rail.current
    if (folded || !row || !total) return
    const x = (at / total) * row.scrollWidth
    if (x < row.scrollLeft || x > row.scrollLeft + row.clientWidth) {
      row.scrollLeft = Math.max(0, x - row.clientWidth / 3)
    }
  }, [at, total, folded])

  const ended = at >= total
  const toggle = useCallback(() => {
    if (!total) return
    if (playing) return pause()
    if (!editing) onEdit(true)
    if (ended) seek(0)
    setPlaying(true)
  }, [editing, onEdit, ended, total, playing, pause, seek])

  const step = useCallback(
    (delta: number) => {
      const dest = clips[index + delta]
      if (dest) seek(dest.start)
    },
    [clips, index, seek],
  )

  useEffect(() => {
    if (!editing) return
    const keydown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        document.querySelector('[role="dialog"], dialog[open]')
      )
        return
      if (
        e.target instanceof Element &&
        e.target.closest('input,textarea,select,button,[contenteditable],[role="textbox"]')
      )
        return
      if (e.key === ' ') {
        if (!e.repeat) toggle()
      } else if (e.key === 'ArrowLeft') step(-1)
      else if (e.key === 'ArrowRight') step(1)
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [editing, toggle, step])

  const open = useCallback(
    (id: string) => {
      pause()
      onOpenShot(id)
    },
    [onOpenShot, pause],
  )
  const tool = useCallback(
    (kind: 'voice' | 'music') => {
      pause()
      onTool(kind)
    },
    [onTool, pause],
  )
  const hasLines = lines.length > 0
  const layerRows = model.layers?.length
    ? {
        height: 'auto',
        minHeight: '100%',
        gridTemplateRows: `18px minmax(28px,1fr) repeat(${model.layers.length + (hasLines ? 1 : 0)},21px) 23px`,
      }
    : undefined
  return (
    <section className="studio-cut" data-editing={editing} aria-label="分镜剪辑">
      {editing && (
        <div className="sw-cut-monitor">
          {clip ? (
            <>
              <div className="sw-cut-screen">
                <StudioCutPlayer
                  key={current}
                  auth={auth}
                  take={media.get(current) ?? null}
                  clip={clip}
                  cue={cue}
                  layers={model.layers}
                  music={music}
                  edit={storedEdit(view)}
                  total={total}
                  time={at}
                  seekId={seekId}
                  playing={playing}
                  muted={muted}
                  onToggle={toggle}
                  onPause={pause}
                  onTime={setTime}
                />
              </div>
              <div className="sw-cut-caption">
                <span>分镜预览 · 非成片</span>
                <button type="button" onClick={() => open(current)} title="打开镜头审阅">
                  {shotLabel(clip.shot)}
                </button>
                <span>{seconds(clip.end - clip.start)}</span>
              </div>
            </>
          ) : (
            '暂无镜头可预览'
          )}
        </div>
      )}
      <div className="sw-cut-dock" data-folded={folded} data-voice={hasLines} data-muted={muted}>
        <div className="sw-cut-head">
          <button
            type="button"
            aria-label={folded ? '展开时间轴' : '收起时间轴'}
            aria-expanded={!folded}
            onClick={() => setFolded(!folded)}
          >
            <ChartNoAxesGantt size={16} />
            <span>时间轴</span>
            {folded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          <div className="sw-cut-transport">
            <button
              type="button"
              aria-label="上一镜"
              title="上一镜 · ←"
              disabled={index <= 0}
              onClick={() => step(-1)}
            >
              <SkipBack size={15} fill="currentColor" />
            </button>
            <button
              type="button"
              className="sw-cut-play"
              aria-label={playing ? '暂停' : '播放'}
              title="播放 / 暂停 · 空格"
              disabled={!clip}
              onClick={toggle}
            >
              {playing ? (
                <Pause size={14} fill="currentColor" />
              ) : (
                <Play size={14} fill="currentColor" />
              )}
            </button>
            <button
              type="button"
              aria-label="下一镜"
              title="下一镜 · →"
              disabled={index >= clips.length - 1}
              onClick={() => step(1)}
            >
              <SkipForward size={15} fill="currentColor" />
            </button>
            <span className="sw-cut-time">
              {clock(at)} <span>/ {clock(total)}</span>
            </span>
          </div>
          <div>
            <button
              type="button"
              aria-label={muted ? '取消静音' : '静音'}
              onClick={() => setMuted(!muted)}
            >
              {muted ? <VolumeX size={17} /> : <Volume2 size={17} />}
            </button>
            <button
              type="button"
              aria-label={editing ? '返回画布' : '聚焦剪辑'}
              onClick={() => onEdit(!editing)}
            >
              {editing ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
            </button>
          </div>
        </div>
        {!folded &&
          (clip ? (
            <div className="sw-cut-lanes" data-layers={!!model.layers?.length}>
              <div className="sw-cut-labels" style={layerRows}>
                <span>
                  <Video size={15} />
                  <span>画面</span>
                </span>
                {hasLines && (
                  <button type="button" aria-label="配音与字幕" onClick={() => tool('voice')}>
                    <Mic size={14} />
                    <span>配音</span>
                  </button>
                )}
                {model.layers?.map((l) => (
                  <button
                    type="button"
                    key={l.assetId}
                    title={l.name}
                    onClick={() => seek(l.start)}
                  >
                    {l.kind === 'ambient' ? '环境音' : tools[l.kind].slice(-2)}
                  </button>
                ))}
                <button type="button" aria-label="配乐" onClick={() => tool('music')}>
                  <Music2 size={15} />
                  <span>配乐</span>
                </button>
              </div>
              <div ref={rail} className="sw-cut-rail">
                <div
                  className="sw-cut-tracks"
                  style={{ ...layerRows, minWidth: Math.max(260, clips.length * 66) }}
                >
                  <Tracks
                    auth={auth}
                    model={model}
                    view={view}
                    media={media}
                    selected={selected}
                    seek={seek}
                    onOpenShot={open}
                    onTool={tool}
                  />
                  <input
                    className="sw-cut-scrub"
                    type="range"
                    min={0}
                    max={total}
                    step="any"
                    aria-label="预览进度"
                    aria-valuetext={formatTimecode(at)}
                    value={at}
                    onChange={(e) => seek(e.currentTarget.valueAsNumber)}
                  />
                  <i className="sw-cut-needle" style={{ left: pct(at, total) }} />
                </div>
              </div>
            </div>
          ) : (
            <p>写好分镜后，镜头会按顺序出现在这里。</p>
          ))}
      </div>
    </section>
  )
}
