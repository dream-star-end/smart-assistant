import { useEffect, useRef, useState } from 'react'
import { useBlobUrl } from '../../hooks/useBlobUrl'
import type { ClipTrial } from '../../lib/studio/clipTrial'
import type { AuthSession } from '../../lib/types'
import { Button } from '../ui/Button'

const tap = 'min-h-11 @[640px]/preview:min-h-8 px-2'

type TrimSide = 'head' | 'tail'

/** Read the selected source, not an estimated still or an unrelated final.
 * Audition is muted and bounded. Only an explicit acceptance saves a revision. */
export function StudioClipTrial({
  auth,
  trial,
  busy,
  apply,
  close,
}: {
  auth: AuthSession
  trial: ClipTrial
  busy: boolean
  apply: (side: TrimSide) => void
  close: () => void
}) {
  const { options, original } = trial
  const [side, setSide] = useState<TrimSide>(
    options.head && (!options.tail || options.head.duration > options.tail.duration)
      ? 'head'
      : 'tail',
  )
  const choice = options[side]!
  const url = useBlobUrl(auth, trial.sha)
  const video = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState<'original' | 'trial'>()
  const [seen, setSeen] = useState<TrimSide>()
  const [error, setError] = useState(false)
  const playId = useRef(0)
  const interval = playing === 'original' ? original : choice

  useEffect(() => {
    if (!url) return
    setPlaying(undefined)
    setError(false)
    setSeen(undefined)
    const media = video.current
    return () => {
      playId.current++
      media?.pause()
    }
  }, [url])

  useEffect(() => {
    const media = video.current
    if (!media || !playing) return
    let id = 0
    const bound = () => {
      if (
        !media.paused &&
        playing === 'trial' &&
        !media.seeking &&
        media.currentTime > interval.start &&
        media.currentTime <= interval.end &&
        media.duration + 0.05 >= interval.end &&
        seen !== side
      )
        setSeen(side)
      if (!media.paused && media.currentTime >= interval.end) {
        media.pause()
      } else {
        id = requestAnimationFrame(bound)
      }
    }
    id = requestAnimationFrame(bound)
    return () => cancelAnimationFrame(id)
  }, [playing, interval, seen, side])

  const pause = () => {
    playId.current++
    video.current?.pause()
    setPlaying(undefined)
  }
  const play = (source: 'original' | 'trial') => {
    const media = video.current
    if (!media || !url) return
    if (source === playing) return pause()
    const token = ++playId.current
    setError(false)
    setPlaying(source)
    media.currentTime = source === 'original' ? original.start : choice.start
    media.play().catch(() => {
      if (token !== playId.current) return
      setError(true)
      setPlaying(undefined)
    })
  }
  return (
    <section
      aria-label="单镜试剪"
      className="oc-surface-card mt-2 grid gap-2 rounded-xl p-3 text-meta"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>第 {trial.number} 镜 · 试剪</strong>
        <Button variant="ghost" size="sm" className={tap} disabled={busy} onClick={close}>
          取消试剪
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {(['head', 'tail'] as const).map(
          (key) =>
            options[key] && (
              <Button
                key={key}
                size="sm"
                className={tap}
                variant={key === side ? 'subtle' : 'ghost'}
                aria-pressed={side === key}
                disabled={busy}
                onClick={() => {
                  pause()
                  setSide(key)
                }}
              >
                {key === 'head' ? '裁掉前段' : '裁掉后段'}
              </Button>
            ),
        )}
        <span className="tabular-nums text-muted">
          保留 {choice.start.toFixed(2)}–{choice.end.toFixed(2)} 秒 · 全片{' '}
          {trial.duration.toFixed(2)} → {choice.duration.toFixed(2)} 秒
        </span>
      </div>
      {url && (
        <video
          ref={video}
          src={url}
          aria-label="局部素材预览"
          muted
          playsInline
          preload="metadata"
          className="oc-surface-recessed max-h-[30dvh] w-full rounded-lg object-contain"
          onLoadedMetadata={(e) => {
            e.currentTarget.currentTime = interval.start
          }}
          onError={() => {
            setError(true)
            pause()
          }}
          onPause={() => setPlaying(undefined)}
          onEnded={() => setPlaying(undefined)}
          onTimeUpdate={(e) => {
            const media = e.currentTarget
            if (
              playing === 'trial' &&
              !media.seeking &&
              media.currentTime > choice.start &&
              media.currentTime <= choice.end &&
              media.duration + 0.05 >= choice.end
            )
              setSeen(side)
            if (playing && media.currentTime >= interval.end) pause()
          }}
        />
      )}
      <p className="text-muted">
        {error
          ? '原素材暂时无法播放，请重试。'
          : '仅预览本镜画面，原音轨保留。采纳只保存新版本，不生成视频。'}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="ghost"
          className={tap}
          disabled={!url || busy}
          onClick={() => play('original')}
        >
          {playing === 'original' ? '暂停原片段' : '看原片段'}
        </Button>
        <Button
          size="sm"
          variant="subtle"
          className={tap}
          disabled={!url || busy}
          onClick={() => play('trial')}
        >
          {playing === 'trial' ? '暂停试剪' : '看试剪'}
        </Button>
        <Button
          size="sm"
          className={tap}
          disabled={!url || error || busy || seen !== side}
          onClick={() => {
            pause()
            apply(side)
          }}
        >
          {busy ? '保存中…' : '采纳试剪'}
        </Button>
      </div>
    </section>
  )
}
