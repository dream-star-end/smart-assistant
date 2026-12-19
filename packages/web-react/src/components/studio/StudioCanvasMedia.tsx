import { AudioLines, Captions, Film, Image, StickyNote } from 'lucide-react'
import { memo, useState } from 'react'
import { useBlobUrl } from '../../hooks/useBlobUrl'
import { isCreative, placements, tools } from '../../lib/studio/creative'
import { isFlowAsset } from '../../lib/studio/flow'
import { formatDuration } from '../../lib/studio/format'
import type { StudioProjectView, StudioTake } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { type Point, cardHeight, cardWidth } from './StudioCanvasLayout'

export interface CanvasMedia {
  key: string
  label: string
  kind: 'image' | 'video' | 'audio' | 'captions' | 'note'
  origin: 'flow' | 'creative' | 'asset' | 'line' | 'music' | 'final' | 'note'
  resource: string
  status: string
  take?: StudioTake
  sha?: string | null
  shot?: string
  text?: string
  description?: string
}
export const assetKey = (id: string) => 'asset:' + id

// Only real project resources. Never turn the result of a generation into a shot by
// implication: promotion still goes through the existing explicit apply/placement APIs.
export function canvasMedia(view: StudioProjectView): CanvasMedia[] {
  const linked = new Map(placements(view).map((p) => [p.assetId, p.shotId]))
  const byOwner = new Map<string, StudioTake>()
  const byId = new Map<string, StudioTake>()
  for (const take of view.takes) {
    byId.set(take.id, take)
    if (take.ownerKind !== 'bible') continue
    const prior = byOwner.get(take.ownerId)
    if (!prior || prior.version < take.version) byOwner.set(take.ownerId, take)
  }
  // Keep the full library/history intact. Fold only exact, active adoptions;
  // two independent jobs may legitimately have identical file hashes.
  const adopted = new Set<string>()
  function mark(id: unknown, owner: string, kind: StudioTake['ownerKind']) {
    const t = typeof id === 'string' ? byId.get(id) : undefined
    if (
      t?.sourceAssetId &&
      t.ownerKind === kind &&
      t.ownerId === owner &&
      t.status === 'succeeded' &&
      t.blobSha
    )
      adopted.add(t.sourceAssetId)
  }
  for (const shot of view.shots) {
    mark(shot.activeTakeId, shot.id, 'shot_video')
    mark(shot.spec.frameTakeId, shot.id, 'shot_frame')
  }
  mark(view.project.settings.musicTakeId, view.project.id, 'music')
  const items: CanvasMedia[] = []
  for (const a of view.assets) {
    if (a.kind === 'voice' || adopted.has(a.id)) continue
    const flow = isFlowAsset(a) ? a.meta.flow : undefined
    const creative = isCreative(a) ? a.meta : undefined
    const take = byOwner.get(a.id)
    const sha = a.blobSha || take?.blobSha
    const mime = String(a.meta?.mime || '')
    const k = creative?.job.kind
    const kind =
      k === 'captions'
        ? 'captions'
        : k === 'upscale' || flow?.mode?.endsWith('v') || mime.startsWith('video/')
          ? 'video'
          : k || mime.startsWith('audio/')
            ? 'audio'
            : 'image'
    const status = take?.status
    items.push({
      key: assetKey(a.id),
      label: a.name || (k ? tools[k] : '参考素材'),
      resource: a.id,
      kind,
      origin: flow ? 'flow' : creative ? 'creative' : 'asset',
      sha,
      take,
      shot: linked.get(a.id) || flow?.targetShotId || creative?.job.shotId,
      description: !sha && !flow && !creative && kind === 'image' ? a.descriptor?.trim() : undefined,
      text: creative?.cues?.map((c) => c.text).join(' '),
      status: linked.has(a.id)
        ? '已采用'
        : status === 'failed'
          ? '生成失败'
          : status === 'canceled'
            ? '已取消'
            : status === 'running'
              ? '生成中'
              : status === 'queued'
                ? '排队中'
                : sha || creative?.cues?.length
                  ? flow || k
                    ? '候选'
                    : a.kind === 'upload'
                      ? '已上传'
                      : '参考'
                  : '等待生成',
    })
  }
  for (const line of view.lines) {
    const take = line.activeTakeId && byId.get(line.activeTakeId)
    if (take && take.blobSha)
      items.push({
        key: 'line:' + line.id,
        resource: take.id,
        label: line.text,
        origin: 'line',
        kind: 'audio',
        shot: line.shotId ?? undefined,
        take,
        sha: take.blobSha,
        status: '旁白',
      })
  }
  for (const take of view.takes) {
    const origin = take.ownerKind
    if ((origin !== 'music' && origin !== 'final') || !take.blobSha || take.status !== 'succeeded')
      continue
    items.push({
      key: 'take:' + take.id,
      resource: take.id,
      origin,
      kind: origin === 'final' ? 'video' : 'audio',
      label: (origin === 'final' ? '成片' : '配乐') + ' · v' + take.version,
      sha: take.blobSha,
      take,
      status: '已生成',
    })
  }
  return items
}

const icons = { image: Image, video: Film, audio: AudioLines, captions: Captions, note: StickyNote }
export const mediaLabels = {
  image: '图片',
  video: '视频',
  audio: '音频',
  captions: '字幕',
  note: '便签',
}
export const MediaTile = memo(function MediaTile({
  item,
  auth,
  pos,
  selected,
  onPick,
}: {
  item: CanvasMedia
  auth: AuthSession
  pos: Point
  selected: boolean
  onPick: (id: string, add: boolean) => void
}) {
  const { key, kind, label, sha, status, text, take } = item
  const Icon = icons[kind]
  const url = useBlobUrl(auth, sha)
  return (
    <div
      className="sc-shot sc-material"
      data-shot-id={key}
      data-selected={selected}
      style={{ left: pos.x, top: pos.y, width: cardWidth, height: cardHeight }}
    >
      <div className="sc-caption">
        <Icon size="1.16em" />
        <span className="sc-title">{label}</span>
      </div>
      <div className="sc-frame" data-kind={kind}>
        {url && kind === 'image' ? (
          <img className="sc-cover" src={url} alt="" loading="lazy" />
        ) : url && kind === 'video' ? (
          <video
            className="sc-cover"
            src={url + '#t=0.1'}
            muted
            playsInline
            preload="metadata"
            aria-hidden="true"
          />
        ) : (
          <div className="sc-empty">
            {item.description ? (
              <span className="sc-scene-copy">
                <b>{take?.status === 'failed' ? '设定已保留' : '视觉设定'}</b>
                <span>{item.description}</span>
              </span>
            ) : text ? <p>{text}</p> : <Icon size="2.7em" />}
          </div>
        )}
        <span
          className="sc-chip"
          data-tone={status === '生成中' ? 'gen' : status === '生成失败' ? 'bad' : undefined}
        >
          {status}
        </span>
        {!!take?.durationMs && (
          <span className="sc-time" title={take.durationMs / 1000 + ' 秒'}>
            {formatDuration(Math.floor(take.durationMs / 1000))}
          </span>
        )}
        {kind === 'audio' && url && (
          <audio data-action="" controls preload="metadata" src={url} aria-label={label} />
        )}
      </div>
      <button
        type="button"
        className="sc-hit"
        aria-label={mediaLabels[kind] + ' · ' + label}
        aria-pressed={selected}
        onClick={(e) => {
          if (e.detail === 0) onPick(key, e.shiftKey || e.ctrlKey || e.metaKey)
        }}
      />
    </div>
  )
})

export function MaterialPreview({ auth, item }: { auth: AuthSession; item: CanvasMedia }) {
  const url = useBlobUrl(auth, item.sha)
  return (
    <div className="sw-media-preview">
      {url && item.kind === 'image' ? (
        <img src={url} alt={item.label} />
      ) : url && item.kind === 'video' ? (
        <video src={url} controls playsInline>
          <track kind="captions" />
        </video>
      ) : url && item.kind === 'audio' ? (
        <audio src={url} controls />
      ) : (
        <p>{item.text || item.status}</p>
      )}
    </div>
  )
}

// Notes are a private scratchpad in this tab; never put prompt text in the layout cache.
export function useCanvasNotes(layout: string | null) {
  const storage = layout ? layout + ':notes' : null
  const [notes, setNotes] = useState<CanvasMedia[]>(() => {
    try {
      const data: unknown = storage && JSON.parse(sessionStorage.getItem(storage) || '[]')
      return Array.isArray(data)
        ? data
            .filter(
              (n) =>
                n?.kind === 'note' &&
                n.origin === 'note' &&
                typeof n.text === 'string' &&
                typeof n.key === 'string' &&
                n.key.startsWith('note:'),
            )
            .map((n) => note(n.key, n.text))
        : []
    } catch {
      return []
    }
  })
  function note(key: string, text: string): CanvasMedia {
    return {
      key,
      kind: 'note',
      origin: 'note',
      label: text.split('\n')[0].slice(0, 32),
      resource: key,
      text,
      status: '本标签页',
    }
  }
  return {
    notes,
    save(key: string, text: string) {
      const next = notes.filter((n) => n.key !== key)
      if (text.trim()) next.push(note(key, text.trim()))
      setNotes(next)
      try {
        if (storage) sessionStorage.setItem(storage, JSON.stringify(next))
      } catch {
        /* tab memory only */
      }
    },
  }
}
