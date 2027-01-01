import { useEffect, useRef, useState } from 'react'
import { useBlobUrl } from '../../hooks/useBlobUrl'
import { branchTimeline } from '../../lib/studio/clipTrial'
import type { StudioProjectView, StudioTake } from '../../lib/studio/types'
import type { StudioFinalDelivery } from '../../lib/studio/workflowApi'
import type { WorkflowNode } from '../../lib/studio/workflowTypes'
import type { AuthSession } from '../../lib/types'
import { Button } from '../ui/Button'
import { useConfirm } from '../ui/ConfirmDialog'
import type { StudioFilmPreviewProps } from './StudioFilmPreview'

type Patch = NonNullable<StudioFilmPreviewProps['onPatchCut']>

function deliveryRecord(value: unknown): StudioFinalDelivery | undefined {
  if (!value || typeof value !== 'object') return
  const item = value as Partial<StudioFinalDelivery>
  const valid = (id: unknown) => typeof id === 'string' && /^[\w-]+$/.test(id)
  if (
    !valid(item.composeNodeId) ||
    !valid(item.takeId) ||
    !valid(item.revisionId) ||
    !valid(item.blobSha) ||
    (item.previewSha != null && !valid(item.previewSha)) ||
    (item.srtSha != null && !valid(item.srtSha)) ||
    !Number.isSafeInteger(item.version) ||
    !(Number(item.version) > 0)
  )
    return
  return item as StudioFinalDelivery
}

function DeliveryLinks({
  auth,
  delivery,
  title,
  label,
  different,
}: {
  auth: AuthSession
  delivery: StudioFinalDelivery
  title: string
  label?: string
  different: boolean
}) {
  // A pinned file can outlive the branch and the project's last 500 takes.
  // Never resolve these links through the current cut or its current format.
  const film = useBlobUrl(auth, delivery.blobSha)
  const srt = useBlobUrl(auth, delivery.srtSha)
  const preview = useBlobUrl(auth, delivery.previewSha)
  const stem = `${title || '作品'}-定稿-v${delivery.version}`.replace(/[\\/:*?"<>|]/g, '_')
  const link =
    'inline-flex min-h-11 items-center text-accent hover:underline @[640px]/preview:min-h-8'
  return (
    <div className="mb-2 flex min-w-0 flex-wrap items-center gap-x-3 text-meta">
      <span className="min-w-0 truncate font-medium">
        项目定稿 · {label ? `${label} · ` : ''}v{delivery.version}
      </span>
      {different && <span className="text-muted">与当前成片不同</span>}
      {film ? (
        <a href={film} download={`${stem}.mp4`} className={link}>
          下载定稿原片
        </a>
      ) : (
        <span className="text-muted">正在获取定稿链接…</span>
      )}
      {preview && (
        <a href={preview} download={`${stem}-预览.mp4`} className={link}>
          下载定稿预览版
        </a>
      )}
      {srt && (
        <a href={srt} download={`${stem}.srt`} className={link}>
          下载定稿字幕
        </a>
      )}
    </div>
  )
}

function PinFilm({
  auth,
  target,
  label,
  previous,
  patch,
  onReceipt,
}: {
  auth: AuthSession
  target: StudioFinalDelivery
  label: string
  previous?: StudioFinalDelivery
  patch: Patch
  onReceipt: (receipt: StudioFinalDelivery) => void
}) {
  const [confirm, dialog] = useConfirm()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const owner = useRef(0)
  const lock = useRef(false)
  useEffect(
    () => () => {
      owner.current++
    },
    [],
  )
  const pin = async () => {
    if (lock.current) return
    lock.current = true
    const token = ++owner.current
    const epoch = auth.snapshot().epoch
    const live = () => owner.current === token && auth.snapshot().epoch === epoch
    setBusy(true)
    setError('')
    try {
      if (previous) {
        const ok = await confirm({
          title: '更换项目定稿？',
          body: `定稿下载将改为「${label}」v${target.version}。原定稿 v${previous.version} 仍保留，不会重新合成。`,
          confirmText: '更换定稿',
        })
        if (!live() || ok !== true) return
      }
      const { composeNodeId, takeId, revisionId } = target
      const result = await patch({
        finalDelivery: {
          composeNodeId,
          takeId,
          revisionId,
          previousTakeId: previous?.takeId ?? null,
        },
      })
      if (!live()) return
      const saved = deliveryRecord(result.finalDelivery)
      if (
        !saved ||
        saved.composeNodeId !== composeNodeId ||
        saved.takeId !== takeId ||
        saved.revisionId !== revisionId ||
        saved.blobSha !== target.blobSha ||
        saved.version !== target.version ||
        (saved.previewSha ?? null) !== (target.previewSha ?? null) ||
        (saved.srtSha ?? null) !== (target.srtSha ?? null)
      ) {
        throw new Error('missing delivery receipt')
      }
      onReceipt(saved)
    } catch (err) {
      if (live())
        setError(
          err && typeof err === 'object' && 'status' in err && err.status === 409
            ? '定稿或剪辑版本已变化，请刷新后重新确认。'
            : '未能确认定稿结果，请刷新核对。',
        )
    } finally {
      if (live()) {
        lock.current = false
        setBusy(false)
      }
    }
  }
  return (
    <>
      {dialog}
      <Button
        size="sm"
        variant="secondary"
        className="min-h-11 px-2 @[640px]/preview:min-h-8"
        disabled={busy}
        onClick={() => void pin()}
        title="固定这版成片与字幕，后续剪辑不会替换定稿"
      >
        {busy ? '确认中…' : '设为定稿'}
      </Button>
      {error && (
        <span role="alert" className="text-warning">
          {error}
        </span>
      )}
    </>
  )
}

export function useFinalDelivery(
  auth: AuthSession,
  view: StudioProjectView,
  cut?: WorkflowNode,
  film?: StudioTake,
  patch?: Patch,
) {
  const { project } = view
  const raw = project.settings.finalDelivery
  const persisted = deliveryRecord(raw)
  // Only bridge the delay until the project refresh. A newer snapshot always wins.
  const stamp = JSON.stringify([auth.snapshot().epoch, project.id, project.rev, persisted?.takeId])
  const [ack, setAck] = useState<{ stamp: string; receipt: StudioFinalDelivery }>()
  const pinned = ack?.stamp === stamp ? ack.receipt : persisted
  const timeline = branchTimeline(view, cut)
  const revisionId = timeline?.revisionId
  const links = pinned && (
    <DeliveryLinks
      key={`${auth.snapshot().epoch}:${project.id}:${pinned.takeId}`}
      auth={auth}
      title={project.title}
      delivery={pinned}
      label={view.workflow?.nodes.find((n) => n.id === pinned.composeNodeId)?.label}
      different={!!film && pinned.takeId !== film.id}
    />
  )
  if (
    !patch ||
    !cut ||
    !film?.blobSha ||
    !revisionId ||
    timeline.composeNodeId !== cut.id ||
    cut.status !== 'succeeded' ||
    cut.stale ||
    cut.activeTakeId !== film.id ||
    cut.outputData?.takeId !== film.id ||
    cut.outputData.revisionId !== revisionId ||
    cut.outputData.blobSha !== film.blobSha ||
    (cut.outputData.previewSha ?? null) !== (film.final?.previewSha ?? null) ||
    (cut.outputData.srtSha ?? null) !== (film.final?.srtSha ?? null) ||
    film.status !== 'succeeded' ||
    film.ownerKind !== 'final' ||
    film.ownerId !== cut.id ||
    film.final?.detached ||
    film.final?.revisionId !== revisionId ||
    (raw != null && !persisted) ||
    pinned?.takeId === film.id ||
    project.status === 'canceled'
  ) {
    return { links }
  }
  const target = {
    composeNodeId: cut.id,
    takeId: film.id,
    revisionId,
    version: film.version,
    blobSha: film.blobSha,
    previewSha: film.final.previewSha ?? undefined,
    srtSha: film.final.srtSha ?? undefined,
  }
  return {
    links,
    action: (
      <PinFilm
        key={JSON.stringify([stamp, target, pinned?.takeId])}
        auth={auth}
        target={target}
        label={cut.label}
        previous={pinned}
        patch={patch}
        onReceipt={(receipt) => setAck({ stamp, receipt })}
      />
    ),
  }
}
