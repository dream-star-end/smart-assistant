// OCV5-593 FE-5 我的音乐 (d12): the user's own tracks, reusable across projects, and the upload
// dialog. An upload needs the uploader's statement that they own the music or are licensed to use
// it; the statement (and an optional note, e.g. a contract number) is stored with the track.

import { LockKeyhole, Upload, X } from 'lucide-react'
import { useState } from 'react'

import {
  UPLOAD_AUDIO_TYPES,
  UPLOAD_MAX_BYTES,
  studioApi,
  studioErrorText,
} from '../../../lib/studio/api'
import type { MusicQuery, MusicTrack } from '../../../lib/studio/music'
import type { AuthSession } from '../../../lib/types'
import { useToast } from '../../ui'
import { StudioDialog } from '../Dialog'
import { TrackRow } from './TrackRow'
import { usePagedSearch } from './usePagedSearch'
import type { Preview } from './usePreview'

const FILTERS = [
  [undefined, '全部'],
  ['user-upload', '我上传的'],
  ['user-generated', '我生成的'],
] as const

function UploadDialog(props: { auth: AuthSession; onClose: () => void; onDone: () => void }) {
  const toast = useToast()
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState('')
  const [note, setNote] = useState('')
  const [rights, setRights] = useState(false)
  const [busy, setBusy] = useState(false)
  const tooBig = file !== null && file.size > UPLOAD_MAX_BYTES
  const wrongType = file !== null && !UPLOAD_AUDIO_TYPES.includes(file.type)
  const ok = file && !tooBig && !wrongType && title.trim() && rights
  return (
    <StudioDialog label="上传音乐" onClose={props.onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          if (!ok || busy || !file) return
          setBusy(true)
          try {
            await studioApi.uploadTrack(props.auth, file, title, note)
            toast('已加到「我的音乐」，所有项目都能用', 'success')
            props.onDone()
          } catch (err) {
            toast(studioErrorText(err), 'error')
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="st-row">
          <b className="st-h3">上传音乐</b>
          <span style={{ flex: 1 }} />
          <button type="button" className="st-iconbtn" onClick={props.onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </div>
        <label className="st-field" htmlFor="st-mu-file">
          音乐文件（MP3 / WAV，最大 25 MB）
          <input
            id="st-mu-file"
            type="file"
            accept={UPLOAD_AUDIO_TYPES.join(',')}
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null
              setFile(f)
              if (f && !title) setTitle(f.name.replace(/\.[a-z0-9]+$/i, '').slice(0, 200))
            }}
          />
        </label>
        {tooBig ? <output className="st-chip st-chip-bad">文件超过 25 MB</output> : null}
        {wrongType ? <output className="st-chip st-chip-bad">只支持 MP3 或 WAV</output> : null}
        <label className="st-field" htmlFor="st-mu-title">
          曲名
          <input
            id="st-mu-title"
            className="st-input"
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className="st-consent" htmlFor="st-mu-rights">
          <input
            id="st-mu-rights"
            type="checkbox"
            checked={rights}
            onChange={(e) => setRights(e.target.checked)}
          />
          <span>我拥有这段音乐，或已获得在商业视频中使用它的授权。这条声明会和音乐一起保存。</span>
        </label>
        <label className="st-field" htmlFor="st-mu-note">
          授权说明（可选）
          <input
            id="st-mu-note"
            className="st-input"
            maxLength={300}
            value={note}
            placeholder="例如：客户 2026-10 授权，合同编号…"
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        <button type="submit" className="st-btn st-btn-primary" disabled={!ok || busy}>
          <Upload />
          {busy ? '上传中…' : '上传'}
        </button>
      </form>
    </StudioDialog>
  )
}

export function UploadMusic(props: { auth: AuthSession; onDone: () => void }) {
  const [uploading, setUploading] = useState(false)
  return (
    <>
      <button type="button" className="st-btn st-mine-upload" onClick={() => setUploading(true)}>
        <Upload /> 上传音乐
      </button>
      {uploading && (
        <UploadDialog
          auth={props.auth}
          onClose={() => setUploading(false)}
          onDone={() => {
            setUploading(false)
            props.onDone()
          }}
        />
      )}
    </>
  )
}

export function MyMusic(props: {
  auth: AuthSession
  providerId: string
  inUseSha: string | null
  busy: boolean
  preview: Preview
  onUse: (track: MusicTrack) => void
  onFocus: (track: MusicTrack) => void
  onReset: () => void
  onError: (err: unknown) => void
}) {
  const [origin, setOrigin] = useState<MusicQuery['origin']>()
  return (
    <div className="st-lib st-mine">
      <div className="st-row st-lib-count">
        <fieldset className="st-mine-filters min-w-0" aria-label="曲目来源">
          {FILTERS.map(([value, label]) => (
            <button
              key={label}
              type="button"
              aria-pressed={origin === value}
              onClick={() => setOrigin(value)}
            >
              {label}
            </button>
          ))}
        </fieldset>
        <span className="st-cap st-mine-private ml-auto inline-flex items-center gap-1.5">
          <LockKeyhole size={13} /> 仅自己可见
        </span>
      </div>
      <MyTracks {...props} key={origin ?? 'all'} origin={origin} />
    </div>
  )
}

function MyTracks(
  props: Parameters<typeof MyMusic>[0] & {
    origin: MusicQuery['origin']
  },
) {
  const query: MusicQuery = props.origin ? { origin: props.origin } : {}
  const search = usePagedSearch(props.auth, props.providerId, query, props.onError, props.onReset)
  const tracks = search.tracks
  return (
    <div className="st-col st-lib-list" aria-busy={search.loading}>
      {search.failed ? (
        <button type="button" className="st-btn st-lib-next" onClick={search.reload}>
          重新加载
        </button>
      ) : tracks?.length === 0 ? (
        <div className="st-card st-lib-empty st-cap">
          {props.origin === 'user-generated'
            ? '还没有生成过音乐。完成后，可以在这里跨项目使用。'
            : props.origin === 'user-upload'
              ? '还没有上传过音乐。只上传你拥有或已获授权的音乐。'
              : '你上传和生成的音乐会出现在这里，在所有项目中都能使用。'}
        </div>
      ) : null}
      {(tracks ?? []).map((t) => (
        <TrackRow
          key={t.id}
          track={t}
          playing={props.preview.playing === t.previewSha}
          loading={props.preview.loading === t.previewSha}
          inUse={props.inUseSha === t.previewSha}
          busy={props.busy}
          onPlay={() => props.preview.toggle(t.previewSha)}
          onUse={() => props.onUse(t)}
          onFocus={() => props.onFocus(t)}
        />
      ))}
      {search.next ? (
        <button
          type="button"
          className="st-btn st-lib-next"
          disabled={search.loadingMore}
          onClick={search.more}
        >
          {search.loadingMore ? '加载中…' : '再看 20 首'}
        </button>
      ) : null}
    </div>
  )
}
