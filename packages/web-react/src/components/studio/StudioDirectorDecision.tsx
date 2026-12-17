import { useEffect, useRef, useState } from 'react'
import { feeFor, tools } from '../../lib/studio/creative'
import { sentState } from '../../lib/studio/annotations'
import { studioApi, studioErrorText } from '../../lib/studio/api'
import type { StudioAnnotation, StudioProjectView } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'

// Text instructions lack a takeId, so they never appear in the per-take Review panel.
// Surface the server's confirmation here. No automatic approval or model calls on render.
export function Decision({
  view,
  annotation,
  auth,
  onReload,
  canApply,
}: {
  annotation: StudioAnnotation
  auth: AuthSession
  onReload: () => void
  view: StudioProjectView
  canApply: boolean
}) {
  const [request, setRequest] = useState<'apply' | 'reject' | null>(null)
  const [error, setError] = useState('')
  const active = useRef<symbol | null>(null)
  useEffect(
    () => () => {
      active.current = null
    },
    [],
  )
  const sourceName = (id: string) => {
    const take = view.takes.find((t) => t.id === id)
    const owner = take?.ownerId ?? id
    const shot = view.shots.find((s) => s.id === owner)
    const label =
      view.assets.find((a) => a.id === owner)?.name ??
      (shot
        ? `镜头 ${shot.ordinal + 1}`
        : (view.lines.find((l) => l.id === owner)?.text ??
          (take?.ownerKind === 'music' ? '配乐' : '来源已不可用')))
    return take ? `${label} · v${take.version}` : label
  }
  const state = sentState(annotation)
  if (
    annotation.takeId ||
    annotation.interpretation?.reply ||
    !['understood', 'failed', 'not_understood'].includes(state) ||
    annotation.interpretation?.state === 'done'
  )
    return null
  const act = async (action: 'apply' | 'reject') => {
    if (active.current) return
    const epoch = auth.snapshot().epoch
    const token = Symbol()
    const live = () => active.current === token && epoch === auth.snapshot().epoch
    active.current = token
    setRequest(action)
    setError('')
    try {
      await studioApi.annotationAction(auth, annotation.id, action)
      if (live()) onReload()
    } catch (e) {
      if (live()) {
        setError(studioErrorText(e))
        onReload()
      }
    } finally {
      if (live()) {
        active.current = null
        setRequest(null)
      }
    }
  }
  return (
    <>
      {annotation.interpretation?.jobs?.map((j, i) => (
        <details className="text-xs break-words py-1" key={`${annotation.id}-${i + 1}-${j.kind}`}>
          <summary className="cursor-pointer">
            {j.kind === 'flow'
              ? `Flow · ${j.model} · 最多 ${annotation.interpretation?.quotes?.[i]} 积分`
              : feeFor(j.kind, annotation.interpretation?.sharedAudio, j.channel)}
            {j.shotId && ` · ${sourceName(j.shotId)}`}
            {(j.sourceIds ?? (j.sourceId ? [j.sourceId] : [])).map((id) => ` · ${sourceName(id)}`)}
          </summary>
          <p>
            {[
              j.kind === 'flow' ? j.mode : tools[j.kind],
              j.prompt,
              j.style,
              j.instrumental === undefined ? undefined : j.instrumental ? '纯音乐' : '歌曲',
              j.bpm && `${j.bpm} BPM`,
              j.lyrics,
              j.voice,
              j.voice2,
              j.sound,
              j.seconds && `${j.seconds} 秒`,
              j.durationSec && `${j.durationSec} 秒`,
              j.scale,
              j.aspect,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </details>
      ))}
      <div className="sd-line">
        {state !== 'not_understood' && (
          <button
            type="button"
            disabled={!!request || !canApply}
            className="st-btn st-btn-sm st-btn-primary"
            onClick={() => void act('apply')}
          >
            {request === 'apply' ? '正在提交…' : state === 'failed' ? '重试执行' : '确认执行'}
          </button>
        )}
        <button
          type="button"
          className="st-btn st-btn-sm"
          disabled={!!request}
          onClick={() => void act('reject')}
        >
          不采用
        </button>
      </div>
      {error && (
        <p className="sd-error" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

