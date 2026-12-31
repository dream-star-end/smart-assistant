// OCV5-593 FE-5 配乐 (mockups d10–d13 / m06; user 2026-10-23 20:52: build it to these). Music comes
// from sources under the shared provider interface (OCV5-591 M1): 我的音乐 (the user's own tracks),
// 免版权曲库 (the hand-verified catalog) and AI 生成 (draft, then confirm in creative tools). Choosing a track
// makes it the project's soundtrack (a free music take); the editor then cuts it into the film.

import { FolderHeart, Info, Library, Loader2, Scissors, Sparkles } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'

import { kindView } from '../../../hooks/useStudioProviders'
import { studioApi, studioErrorText } from '../../../lib/studio/api'
import { shotCard, timeline } from '../../../lib/studio/model'
import {
  type MusicTrack,
  musicInfo,
  musicSources,
  pendingMusic,
  soundtrack,
  storedEdit,
  tempoForShots,
} from '../../../lib/studio/music'
import type { ProvidersView, StudioProjectView } from '../../../lib/studio/types'
import type { AuthSession } from '../../../lib/types'
import { useToast } from '../../ui'
import { Timeline } from '../Timeline'
import { LibrarySearch } from '../music/LibrarySearch'
import { LicenseCard } from '../music/LicenseCard'
import { MusicEditor } from '../music/MusicEditor'
import { MyMusic, UploadMusic } from '../music/MyMusic'
import { cacheDraft, readDraft } from '../directorDraft'
import { layoutKey } from '../StudioCanvasLayout'
import { projectBlockReason } from '../StudioFlowFields'
import { usePreview } from '../music/usePreview'

type Tab = 'mine' | 'catalog' | 'ai'

interface MusicPageProps {
  auth: AuthSession
  view: StudioProjectView
  providers: ProvidersView
  onGenerate?: (prompt: string) => void
  onOpenShot: (shotId: string) => void
  onReload?: () => Promise<void> | void
}

export function MusicPage(props: MusicPageProps) {
  const { epoch, token } = props.auth.snapshot()
  const scope = layoutKey(token, props.view.project.id)
  return (
    <ProjectMusic
      key={`${epoch}:${scope ?? props.view.project.id}`}
      {...props}
      draftKey={scope ? `${scope}:music-prompt` : null}
    />
  )
}

function ProjectMusic(props: MusicPageProps & { draftKey: string | null }) {
  const { auth, view, draftKey } = props
  const [prompt, setPrompt] = useState(() => readDraft(draftKey))
  const [storedPrompt, setStoredPrompt] = useState(!!prompt)
  const [uploaded, setUploaded] = useState(0)
  const toast = useToast()
  const sources = musicSources(props.providers)
  const music = kindView(props.providers, 'music')
  const catalog = music.providers.find((p) => p.id === 'music-catalog')
  const cap = props.providers.creative
  // Match the initial selection in StudioCreative. Never fall back from a disabled
  // subscription to a separately billed service just because it is also listed.
  const canMakeMusic =
    cap?.subscriptionMusic !== undefined
      ? cap.subscriptionMusic
      : cap?.sharedAudio
        ? (cap.apiMusicReady ?? cap.audioReady)
        : cap?.engine
  const blockedProject = projectBlockReason(view.project)
  const unavailable =
    blockedProject ?? (!props.onGenerate || !canMakeMusic ? '当前服务暂不支持配乐' : null)
  const hasAlternative = cap?.sound || (cap?.sharedAudio && (cap.apiMusicReady ?? cap.audioReady))
  const tl = useMemo(() => timeline(view), [view])
  const cards = useMemo(
    () => [...view.shots].sort((a, b) => a.ordinal - b.ordinal).map((s) => shotCard(view, s)),
    [view],
  )
  const shown = useMemo(() => new Map(cards.map((c) => [c.shot.id, c.shown])), [cards])
  const current = soundtrack(view)
  const pending = pendingMusic(view)
  const info = musicInfo(current)
  const stored = useMemo(() => storedEdit(view), [view])
  const tempo = useMemo(() => tempoForShots(tl.clips.map((c) => c.end - c.start)), [tl])
  const needsTrack = /原曲|歌曲|音乐|卡点|MV\b/i.test(view.project.brief)
  const [tab, setTab] = useState<Tab>(
    needsTrack && sources.mine?.state === 'ready'
      ? 'mine'
      : sources.catalog?.state === 'ready'
        ? 'catalog'
        : 'mine',
  )
  const [editing, setEditing] = useState(true)
  const [focus, setFocus] = useState<MusicTrack | null>(null)
  const [choosing, setChoosing] = useState(false)
  const onError = useCallback((err: unknown) => toast(studioErrorText(err), 'error'), [toast])
  const preview = usePreview(auth, onError)
  const { stop } = preview
  const clearPreview = useCallback(() => {
    stop()
    setFocus(null)
  }, [stop])

  const use = async (providerId: string, t: MusicTrack) => {
    setChoosing(true)
    try {
      await studioApi.selectMusic(auth, view.project.id, providerId, t.id)
      toast(`配乐换成「${t.title}」，正在准备`, 'success')
      setEditing(true)
      await props.onReload?.()
    } catch (err) {
      onError(err)
    } finally {
      setChoosing(false)
    }
  }

  const tabs: Array<[Tab, string, typeof Library, { id: string; state: string } | null]> = [
    ['mine', '我的音乐', FolderHeart, sources.mine],
    ['catalog', '免版权曲库', Library, sources.catalog],
    ['ai', 'AI 生成', Sparkles, sources.ai],
  ]
  const showEditor = Boolean(current) && editing
  const inUseSha = current?.blobSha ?? null
  const source = tab === 'catalog' ? sources.catalog : tab === 'mine' ? sources.mine : null

  return (
    <div className="st-board st-board-music">
      <div className="st-board-main">
        <div className="st-board-scroll">
          <div className="st-row st-board-head st-music-head">
            <h2 className="st-title" style={{ fontSize: 18 }}>
              配乐
            </h2>
            <div className="st-seg st-music-tabs" role="tablist" aria-label="音乐来源">
              {tabs.map(([id, label, Icon, src]) => {
                const unconfigured = id === 'ai' && !props.onGenerate && src?.state !== 'ready'
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={!showEditor && tab === id}
                    aria-label={unconfigured ? `${label}（未配置）` : undefined}
                    title={unconfigured ? `${label}（未配置）` : label}
                    className={`min-w-0 overflow-hidden${!showEditor && tab === id ? ' on' : ''}`}
                    onClick={() => {
                      if (showEditor || id !== tab) clearPreview()
                      setTab(id)
                      setEditing(false)
                    }}
                  >
                    <Icon aria-hidden="true" className="shrink-0" />
                    <span className="st-music-tab-label min-w-0 truncate">{label}</span>
                    {unconfigured ? (
                      <span className="st-chip st-tab-off shrink-0">未配置</span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            <span style={{ flex: 1 }} />
            {!showEditor && tab === 'mine' && source?.state === 'ready' && (
              <UploadMusic auth={auth} onDone={() => setUploaded((n) => n + 1)} />
            )}
            {pending ? (
              <span className="st-chip st-chip-agent">
                <Loader2 className="st-spin" />
                正在换配乐…
              </span>
            ) : null}
            {current ? (
              <button
                type="button"
                className={`st-btn st-btn-sm${showEditor ? ' st-btn-primary' : ''}`}
                aria-pressed={showEditor}
                onClick={() => setEditing(true)}
              >
                <Scissors />
                剪辑配乐
              </button>
            ) : null}
          </div>

          {showEditor && current ? (
            <MusicEditor
              auth={auth}
              projectId={view.project.id}
              take={current}
              track={info?.track ?? null}
              stored={stored}
              tl={tl}
              preview={preview}
              onSaved={() => props.onReload?.()}
              onChange={() => {
                clearPreview()
                setEditing(false)
              }}
            />
          ) : tab === 'ai' ? (
            <div className="st-card st-music-draft grid gap-4 p-4">
              {!props.onGenerate && <div className="st-h3">AI 生成音乐还没有配置</div>}
              <label className="flex items-center gap-2 rounded-xl border border-border p-3 focus-within:border-accent">
                <textarea
                  className="min-w-0 flex-1"
                  aria-label="配乐描述"
                  placeholder="描述想要的曲风、乐器和情绪"
                  value={prompt}
                  rows={2}
                  maxLength={2000}
                  onChange={(event) => {
                    setPrompt(event.target.value)
                    cacheDraft(draftKey, event.target.value)
                    setStoredPrompt(!!draftKey && readDraft(draftKey) === event.target.value)
                  }}
                />
                {storedPrompt && prompt.trim() && <span className="st-cap">草稿已保留</span>}
              </label>
              <div className="st-row st-music-actions flex-wrap gap-2">
                {unavailable ? (
                  <span
                    className="st-cap st-music-warning inline-flex items-center gap-1.5"
                    style={{ color: 'var(--warning)' }}
                  >
                    <Info size={15} />
                    {unavailable}
                  </span>
                ) : (
                  <span className="st-cap">下一步确认生成设置和费用</span>
                )}
                <span style={{ flex: 1 }} />
                {props.onGenerate && !canMakeMusic && hasAlternative && !blockedProject && (
                  <button
                    type="button"
                    className="st-music-link"
                    onClick={() => props.onGenerate?.(prompt.trim())}
                  >
                    查看其他服务
                  </button>
                )}
                {sources.mine?.state === 'ready' && (
                  <button type="button" className="st-music-link" onClick={() => setTab('mine')}>
                    选用已有音乐
                  </button>
                )}
                <button
                  type="button"
                  className="st-btn st-btn-primary"
                  disabled={!!unavailable || !prompt.trim()}
                  onClick={() => {
                    if (!unavailable && prompt.trim()) props.onGenerate?.(prompt.trim())
                  }}
                >
                  继续
                </button>
              </div>
            </div>
          ) : !source || source.state !== 'ready' ? (
            <div className="st-card st-music-ai">
              <div className="st-h3">{tab === 'catalog' ? '曲库' : '我的音乐'}暂时不可用</div>
              <div className="st-cap">
                {music.state === 'unconfigured' ? '工作台的音乐服务还没开启。' : '稍后再试。'}
              </div>
            </div>
          ) : tab === 'catalog' ? (
            <LibrarySearch
              auth={auth}
              catalogEmpty={catalog?.empty ?? catalog?.trackCount === 0}
              onMine={sources.mine?.state === 'ready' ? () => setTab('mine') : undefined}
              providerId={source.id}
              tempo={tempo}
              inUseSha={inUseSha}
              busy={choosing || Boolean(pending)}
              preview={preview}
              onUse={(t) => use(source.id, t)}
              onFocus={setFocus}
              onReset={clearPreview}
              onError={onError}
            />
          ) : (
            <MyMusic
              key={uploaded}
              auth={auth}
              providerId={source.id}
              inUseSha={inUseSha}
              busy={choosing || Boolean(pending)}
              preview={preview}
              onUse={(t) => use(source.id, t)}
              onFocus={setFocus}
              onReset={clearPreview}
              onError={onError}
            />
          )}
        </div>
        <Timeline
          auth={auth}
          model={tl}
          shown={shown}
          musicState={music.state}
          selectedShotId={null}
          onSelect={props.onOpenShot}
        />
      </div>
      <aside className="st-panel st-music-side" aria-label="配乐与授权">
        <div className="st-music-side-b">
          {current ? (
            <LicenseCard
              title="当前配乐 · 授权"
              track={info?.track ?? null}
              license={info?.license ?? null}
            />
          ) : (
            <div className="st-card st-cap">
              还没有选配乐。挑一首“用在这支片”，就会成为这支片的配乐，之后可以裁剪、循环和调混音。
            </div>
          )}
          {focus && focus.previewSha !== current?.blobSha && !showEditor ? (
            <LicenseCard title="这首的授权" track={focus} />
          ) : null}
          <div className="st-card st-cap st-music-note">
            曲库里每首都经过人工核验：协议、署名、来源页快照都随曲目保存。CC BY
            的曲子导出成片时必须保留署名。
            标着“情绪为推测”的曲目没有试听过，情绪按曲名和配器推测，BPM 未知。
          </div>
        </div>
      </aside>
    </div>
  )
}
