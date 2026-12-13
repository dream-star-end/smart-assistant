import { Image as ImageIcon, Pause, Play } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useBlobUrl } from '../../hooks/useBlobUrl'
import type { TimelineClip, TimelineModel } from '../../lib/studio/model'
import { EDIT_DEFAULTS, type MusicEdit } from '../../lib/studio/music'
import type { StudioTake } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { isVideoTake } from './MediaThumb'

type Cue = TimelineModel['lines'][number]

export function musicSpan(edit: MusicEdit, total: number) {
  const start = Math.min(edit.startSec ?? 0, Math.max(0, total - 1))
  const limit = Math.min(total, edit.endSec ?? total)
  const offset = edit.inSec ?? 0
  const part = (edit.outSec ?? Number.POSITIVE_INFINITY) - offset
  const end = edit.loop ? limit : Math.min(limit, start + part)
  return { start, end, offset, part }
}

// Follow the picture clock rather than running an independent playlist. Never
// leave audio playing behind a paused, buffering or unmounted preview.
function Sound(props: {
  auth: AuthSession
  take: StudioTake | null
  at: number
  volume: number
  running: boolean
  label: string
}) {
  const { at, running, volume, label } = props
  const url = useBlobUrl(props.auth, props.take?.blobSha)
  const ref = useRef<HTMLAudioElement>(null)
  const [error, setError] = useState(false)
  useLayoutEffect(() => {
    const audio = ref.current
    if (!audio || !url) return
    audio.volume = Math.min(1, Math.max(0, volume))
    if (at >= audio.duration) {
      if (!audio.paused) audio.pause()
    } else if (Math.abs(audio.currentTime - at) > (running ? 0.18 : 0.01)) {
      audio.currentTime = at
    }
  }, [at, running, volume, url])
  useEffect(() => {
    const audio = ref.current
    if (!audio || !url || !running) return
    let live = true
    setError(false)
    audio.play().catch(() => {
      if (live) setError(true)
    })
    return () => {
      live = false
      audio.pause()
    }
  }, [url, running])
  if (!url) return null
  return (
    <>
      {/* biome-ignore lint/a11y/useMediaCaption: narration is captioned by the synchronized timeline cue; music is instrumental or user supplied. */}
      <audio
        ref={ref}
        src={url}
        preload="metadata"
        aria-label={label}
        onError={() => setError(true)}
      />
      {error && <span>{label}暂时无法播放</span>}
    </>
  )
}

interface PictureProps {
  auth: AuthSession
  take: StudioTake | null
  clip: TimelineClip
  layers?: TimelineModel['layers']
  cue?: Cue
  music: StudioTake | null
  edit: MusicEdit
  total: number
  time: number
  seekId: number
  playing: boolean
  muted: boolean
  onToggle: () => void
  onPause: () => void
  onTime: (time: number) => void
}

export function StudioCutPlayer(props: PictureProps) {
  const { auth, take, clip, time, playing, muted, cue, edit, seekId, onTime, onPause } = props
  const url = useBlobUrl(auth, take?.blobSha)
  const video = isVideoTake(take)
  const ref = useRef<HTMLVideoElement>(null)
  const [loaded, setLoaded] = useState<string>()
  const [blocked, setBlocked] = useState(false)
  const [failed, setFailed] = useState<string>()
  const [moving, setMoving] = useState(false)
  const { start, end } = clip
  const ready = !take?.blobSha || (url && loaded === url && failed !== url)
  const running = Boolean(playing && ready && (!video || moving))
  const position = useRef({ time, seekId })
  useLayoutEffect(() => {
    position.current = { time, seekId }
  }, [time, seekId])

  // Only a user seek (including repeated preview of the same shot), a new
  // source or a transport change may reset the clock. A React tick may not.
  useEffect(() => {
    if (!ready || position.current.seekId !== seekId) return
    const el = ref.current
    const from = position.current.time
    if (el) {
      el.currentTime = Math.max(0, from - start)
      if (playing && el.currentTime >= el.duration) {
        onTime(end)
        return
      }
    }
    if (!playing) return
    let live = true
    let frame = 0
    const zero = performance.now()
    let last = zero
    setBlocked(false)
    if (el) {
      el.play().catch(() => {
        if (!live) return
        setBlocked(true)
        onPause()
      })
    }
    const tick = (now: number) => {
      if (!live || position.current.seekId !== seekId) return
      if (now - last >= 30) {
        last = now
        const next = el ? start + el.currentTime : from + (now - zero) / 1000
        onTime(Math.min(end, next))
        if (next >= end) return
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => {
      live = false
      cancelAnimationFrame(frame)
      el?.pause()
    }
  }, [playing, ready, start, end, seekId, onPause, onTime])

  const { start: inPoint, end: outPoint, offset, part } = musicSpan(edit, props.total)
  const elapsed = time - inPoint
  const span = outPoint - inPoint
  const fadeIn = Math.min(edit.fadeInSec ?? EDIT_DEFAULTS.fadeInSec, span / 2)
  const fadeOut = Math.min(edit.fadeOutSec ?? EDIT_DEFAULTS.fadeOutSec, span / 2)
  const activeLayers = props.layers?.filter((l) => l.start <= time && time < l.end) ?? []
  const caption = activeLayers
    .flatMap(
      (l) =>
        l.asset.meta.cues
          ?.filter((c) => c.startSec <= time - l.start && time - l.start < c.endSec)
          .map((c) => c.text) ?? [],
    )
    .join(' · ')
  const duck =
    cue?.take?.blobSha || activeLayers.some((l) => l.take?.blobSha)
      ? (edit.duckDb ?? EDIT_DEFAULTS.duckDb)
      : 0
  const gain = 10 ** (((edit.gainDb ?? EDIT_DEFAULTS.gainDb) - duck) / 20)
  const volume =
    gain * Math.min(1, fadeIn ? elapsed / fadeIn : 1, fadeOut ? (outPoint - time) / fadeOut : 1)
  useEffect(() => {
    if (playing && failed) setFailed(undefined)
  }, [playing, failed])
  function fail() {
    setLoaded(undefined)
    if (url) setFailed(url)
    onPause()
  }
  return (
    <div className="sw-cut-picture">
      {url &&
        failed !== url &&
        (video ? (
          <video
            key={url}
            ref={ref}
            src={url}
            aria-label="镜头视频"
            playsInline
            muted={muted}
            onLoadedMetadata={() => setLoaded(url)}
            onPlaying={() => setMoving(true)}
            onWaiting={() => setMoving(false)}
            onPause={() => setMoving(false)}
            onEnded={() => playing && onTime(end)}
            onError={fail}
          />
        ) : (
          <img key={url} src={url} alt="镜头静帧" onLoad={() => setLoaded(url)} onError={fail} />
        ))}
      {!ready || !take?.blobSha || blocked ? (
        <span className="sw-cut-slate">
          <ImageIcon size={20} />
          {!take?.blobSha
            ? '此镜头暂无画面'
            : failed === url
              ? '画面加载失败'
              : blocked
                ? '播放受限，请重试或静音播放'
                : '正在加载画面…'}
        </span>
      ) : null}
      {(cue || caption) && (
        <span className="sw-cut-subtitle">
          {[cue?.line.text, caption].filter(Boolean).join(' · ')}
        </span>
      )}
      {!muted &&
        activeLayers.map(
          (l) =>
            l.take?.blobSha && (
              <Sound
                key={l.assetId}
                auth={auth}
                label={l.name}
                take={l.take}
                at={time - l.start}
                volume={10 ** (l.gainDb / 20)}
                running={running}
              />
            ),
        )}
      <output className="sw-cut-sound">
        {!muted && cue?.take?.blobSha && (
          <Sound
            key={cue.line.id}
            auth={auth}
            label="配音"
            take={cue.take}
            at={time - cue.start}
            volume={1}
            running={running}
          />
        )}
        {!muted && props.music && elapsed >= 0 && time < outPoint && part > 0 && (
          <Sound
            key={props.music.id}
            auth={auth}
            label="配乐"
            take={props.music}
            at={offset + (elapsed % part)}
            volume={volume}
            running={running}
          />
        )}
      </output>
      <button
        type="button"
        className="sw-cut-overlay"
        aria-label={playing ? '暂停画面' : '播放画面'}
        onClick={() => {
          setFailed(undefined)
          props.onToggle()
        }}
        data-playing={playing}
      >
        {playing ? <Pause size={22} /> : <Play size={22} />}
      </button>
    </div>
  )
}
