import { DEFAULT_CODEX_ENGINE_MODEL } from '@openclaude/protocol/engineModels'
import {
  ArrowUp,
  AtSign,
  ChevronRight,
  Clapperboard,
  History,
  PanelRightClose,
  Play,
  X,
} from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { musicInfo, soundtrack } from '../../lib/studio/music'
import type { ProvidersView } from '../../lib/studio/types'
import { creativeTake, feeFor, isCreative, tools } from '../../lib/studio/creative'

import { sentState } from '../../lib/studio/annotations'
import { studioApi, studioErrorText } from '../../lib/studio/api'
import { budgetPercent, formatCredits, formatDuration } from '../../lib/studio/format'
import { type ShotCardModel, clipSeconds, shotLabel, takesOf } from '../../lib/studio/model'
import type { StudioAnnotation, StudioProjectView, StudioTake } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { assetKey, type CanvasMedia } from './StudioCanvasMedia'
import { displayInstruction } from './StudioDirectorReferences'
import { AssistantCard, UserCard } from '../chat/cards'
import { ReadOnlySystemActionsBoundary } from '../iui/ReadOnlySystemActionsBoundary'
import { AtelierIcon } from '../ui/AtelierIcons'
import { MediaThumb } from './MediaThumb'
import { useDirectorActions } from './StudioDirectorActions'
import {
  type DirectorActivity,
  type DirectorTurn,
  directorFeed,
  directorStatus,
  shotNumber,
} from './StudioDirectorModel'
import { type FlowOpen, FlowResultLink } from './StudioFlow'
import './StudioDirector.css'

export interface StudioDirectorProps {
  auth: AuthSession
  providers?: ProvidersView
  onMusic?: () => void
  view: StudioProjectView
  cards: ShotCardModel[]
  selected: string[]
  references?: CanvasMedia[]
  onDropReference?: (key: string) => void
  onClear?: () => void
  missingReference?: boolean
  onSelect: (ids: string[]) => void
  onLocate: (id: string) => void
  onOpenShot: (id: string) => void
  onReload: () => void
  onClose: () => void
  focusSeq: number
  /** The brief already owns these project controls. Don't enable duplicate mutations. */
  briefOpen?: boolean
  onBrief?: () => void
  audioOnly?: boolean
  toolsEnabled?: boolean
  visualEnabled?: boolean
  onFlow?: (options?: Omit<FlowOpen, 'seq'>) => void
}

type Context = Pick<StudioDirectorProps, 'auth' | 'onLocate'>
type Actions = ReturnType<typeof useDirectorActions>

// Reuse the normal chat renderer, including Markdown, copy and safe read-only
// content. Studio controls stay outside the message, never in generated markup.
function Reply({ id, text, ts }: { id: string; text: string; ts: number }) {
  return (
    <AssistantCard
      readOnly
      msg={{ id: 'studio:' + id, ts, text, role: 'assistant' }}
      ctx={{ isLast: false, sending: false }}
      cb={{}}
    />
  )
}

function Reference({
  card,
  auth,
  onLocate,
  image = false,
}: Context & {
  card: ShotCardModel
  image?: boolean
}) {
  return (
    <button
      type="button"
      className="sd-ref"
      aria-label={`定位到${shotNumber(card.shot.ordinal)}`}
      title={shotLabel(card.shot)}
      onClick={() => onLocate(card.shot.id)}
    >
      {image && (card.frame ?? card.shown) ? (
        <MediaThumb auth={auth} take={card.frame ?? card.shown} className="sd-thumb" />
      ) : (
        <Clapperboard size={14} />
      )}
      {shotNumber(card.shot.ordinal)}
    </button>
  )
}

// Reuse the main timeline's read-only user card and its Markdown renderer without
// a chat session, media signing, permission handlers or timeline scroll effects.
const Turn = memo(function Turn({
  turn,
  card,
  auth,
  onLocate,
  decision,
}: Context & {
  decision?: React.ReactNode
  turn: DirectorTurn
  card?: ShotCardModel
}) {
  return (
    <article className="sd-turn">
      {card && (
        <div className="sd-sent-ref">
          <Reference auth={auth} card={card} onLocate={onLocate} image />
        </div>
      )}
      <UserCard
        readOnly
        msg={{
          id: turn.id,
          ts: turn.ts,
          text: turn.id === 'brief' ? turn.text : displayInstruction(turn.text),
          role: 'user',
        }}
      />
      {turn.label && (
        <div className="sd-response">
          {turn.explanation && (
            <Reply id={turn.id} ts={turn.ts} text={turn.explanation} />
          )}
          {turn.label !== '导演建议' && (
            <span className="sd-meta" role="status">{turn.label}</span>
          )}
          {turn.failure && turn.failure !== turn.explanation && (
            <Reply id={turn.id + ':failure'} ts={turn.ts} text={turn.failure} />
          )}
          {decision}
        </div>
      )}
    </article>
  )
})

// Text instructions lack a takeId, so they never appear in the per-take Review panel.
// Surface the server's confirmation here. No automatic approval or model calls on render.
function Decision({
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

function Activity({
  entry,
  card,
  auth,
  onLocate,
}: Context & {
  entry: DirectorActivity
  card?: ShotCardModel
}) {
  return (
    <div className="sd-activity" data-tone={entry.tone}>
      {entry.ts > 0 && (
        <time className="sd-meta" dateTime={new Date(entry.ts).toISOString()}>
          {new Date(entry.ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
        </time>
      )}
      <div>
        {card && <Reference card={card} auth={auth} onLocate={onLocate} />}
        {entry.text}
      </div>
    </div>
  )
}

function BoardSummary({
  auth,
  cards,
  view,
  onLocate,
}: Context & {
  cards: ShotCardModel[]
  view: StudioProjectView
}) {
  if (!cards.length) return null
  const duration = cards.reduce((total, c) => total + clipSeconds(view, c.shot), 0)
  const frames = cards.filter((c) => c.frame ?? c.shown).slice(0, 3)
  return (
    <button
      type="button"
      className="sd-board oc-surface-card oc-surface-card-hover"
      title="定位到首个镜头"
      onClick={() => onLocate(cards[0].shot.id)}
    >
      {frames.length ? (
        <div className="sd-stack">
          {frames.map((c) => (
            <MediaThumb key={c.shot.id} auth={auth} take={c.frame ?? c.shown} />
          ))}
        </div>
      ) : (
        <Clapperboard className="sd-mark" size={22} />
      )}
      <span className="sd-board-name">
        <strong>{view.project.title || '项目'} · 分镜</strong>
        <span className="sd-meta">
          {cards.length} 个镜头 · {formatDuration(duration)} · {view.project.aspect}
        </span>
      </span>
      <ChevronRight size={16} />
    </button>
  )
}

function Candidates({
  auth,
  card,
  view,
  onOpenShot,
  onLocate,
}: Context & {
  card: ShotCardModel
  view: StudioProjectView
  onOpenShot: StudioDirectorProps['onOpenShot']
}) {
  const id = card.shot.id
  const takes = takesOf(view, id, ['shot_frame', 'shot_video']).filter(
    (t) => t.status === 'succeeded' && t.blobSha,
  )
  const ranked = view.events.find((e) => e.type === 'shot.needs_user' && e.payload?.shotId === id)
    ?.payload?.takeIds
  const best = Array.isArray(ranked)
    ? ranked.map((key) => takes.find((t) => t.id === key)).filter((t): t is StudioTake => !!t)
    : []
  const versions = [...new Set([...best, ...takes])].slice(0, 2)
  return (
    <section className="sd-pending oc-surface-card">
      <div className="sd-line">
        <Reference auth={auth} card={card} onLocate={onLocate} />
        <span className="sd-meta">{card.chip}</span>
      </div>
      {card.spec.title && <strong>{card.spec.title}</strong>}
      <button type="button" className="sd-review" onClick={() => onOpenShot(id)}>
        {versions.length > 0 && (
          <div className="sd-versions">
            {versions.map((take) => (
              <div key={take.id}>
                <MediaThumb auth={auth} take={take} />
                <span className="sd-meta">
                  {take.ownerKind === 'shot_video' ? '视频' : '首帧'} v{take.version}
                </span>
              </div>
            ))}
          </div>
        )}
        <span className="sd-line">
          {versions.length > 1 ? '对比候选版本' : versions.length ? '查看候选版本' : '去审阅'}
          <ChevronRight size={15} />
        </span>
      </button>
    </section>
  )
}

function Composer({
  props,
  actions,
  closed,
}: {
  props: StudioDirectorProps
  actions: Actions
  closed: boolean
}) {
  const {
    auth,
    view: { project },
    cards,
    onSelect,
    onLocate,
    focusSeq,
  } = props
  const { draft, ids, busy, receipt, invalid, canSend } = actions
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (focusSeq > 0) input.current?.focus({ preventScroll: true })
  }, [focusSeq])
  const refs = props.references ?? []
  const hasRefs = !!(ids.length || refs.length || props.missingReference)
  const available = cards.filter((c) => !ids.includes(c.shot.id))
  const pct = budgetPercent(project.spentCredits, project.reservedCredits, project.budgetCredits)
  const disabled = closed || !!busy
  return (
    <footer className="sd-foot">
      <div className="sd-line sd-meta sd-budget">
        <span>已用 {formatCredits(project.spentCredits)}</span>
        <span className="sd-meter" title={`含预留 ${formatCredits(project.reservedCredits)} 积分`}>
          <span style={{ width: `${pct}%` }} />
        </span>
        <span>预算 {formatCredits(project.budgetCredits)}</span>
      </div>
      {receipt && (
        <div role="alert" className="sd-error">
          {receipt.accepted.length > 0 && (
            <div>已发送 {receipt.accepted.length} 镜，重试会跳过已发送的镜头。</div>
          )}
          {[...new Set(receipt.errors)].map((error) => (
            <div key={error}>{error}</div>
          ))}
        </div>
      )}
      {actions.restored && !closed && (
        <p className="sd-meta" role="status">已恢复文字草稿，发送前请核对画布引用。</p>
      )}
      {actions.tooLong && (
        <div role="alert" className="sd-error">
          指令与引用合计超过 2000 字，请精简或减少引用。
        </div>
      )}
      {invalid && (
        <div className="sd-error" role="alert">
          {props.missingReference
            ? '素材尚未同步或已移除，请重新选择。'
            : '引用的镜头已移除，请重新选择。'}
        </div>
      )}
      {ids.length > 1 && !closed && (
        <p className="sd-meta">发送给 {ids.length} 个镜头，逐镜处理并计入项目预算。</p>
      )}
      <div className="sd-box">
        {hasRefs && (
          <div className="sd-chips">
            {refs.map((item) => (
              <div key={item.key} className="sd-chip">
                <button
                  type="button"
                  className="sd-resource"
                  onClick={() => onLocate(item.key)}
                  title={item.label}
                >
                  {item.label}
                </button>
                <button
                  type="button"
                  className="sd-icon"
                  aria-label={'移除素材引用 ' + item.label}
                  disabled={!!busy}
                  onClick={() => props.onDropReference?.(item.key)}
                >
                  <X size={13} />
                </button>
              </div>
            ))}
            {ids.map((id) => {
              const card = cards.find((c) => c.shot.id === id)
              return (
                <div key={id} className="sd-chip">
                  {card ? (
                    <Reference card={card} auth={auth} onLocate={onLocate} image />
                  ) : (
                    '镜头已移除'
                  )}
                  <button
                    type="button"
                    className="sd-icon"
                    disabled={!!busy}
                    aria-label={card ? `移除${shotNumber(card.shot.ordinal)}引用` : '移除失效引用'}
                    onClick={() => onSelect(ids.filter((item) => item !== id))}
                  >
                    <X size={13} />
                  </button>
                </div>
              )
            })}
          </div>
        )}
        <textarea
          ref={input}
          className="text-base md:text-section"
          aria-label="导演指令"
          rows={2}
          maxLength={2000}
          disabled={closed}
          readOnly={!!busy}
          placeholder={
            closed
              ? '项目已结束，无法继续发送指令'
              : hasRefs
                ? '告诉导演怎么改…'
                : '告诉导演你的想法…'
          }
          value={draft}
          onChange={(e) => actions.edit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229)
              return
            e.preventDefault()
            if (!e.repeat) void actions.send()
          }}
        />
        <div className="sd-line sd-tools">
          <label className="sd-icon sd-picker" title="添加镜头引用">
            <AtSign size={18} />
            <select
              aria-label="添加镜头引用"
              disabled={disabled || !available.length}
              value=""
              onChange={(e) => {
                const value = e.target.value
                if (!value) return
                onSelect(value === 'all' ? cards.map((c) => c.shot.id) : [...ids, value])
                input.current?.focus({ preventScroll: true })
              }}
            >
              <option value="" disabled>
                引用镜头
              </option>
              {available.length > 1 && <option value="all">全选镜头</option>}
              {available.map((c) => (
                <option key={c.shot.id} value={c.shot.id}>
                  {shotLabel(c.shot)}
                </option>
              ))}
            </select>
          </label>
          {props.onFlow && (
            <details className="sd-transfer">
              <summary title="将草稿带到画布" aria-label="将草稿带到画布">
                ＋
              </summary>
              <div
                className="oc-surface-popover"
                onClick={(e) => {
                  const menu = e.currentTarget.closest('details')
                  if (menu) menu.open = false
                }}
              >
                {props.visualEnabled !== false && (
                  <button
                    type="button"
                    className="sd-flow"
                    aria-label="用草稿生成画面"
                    title="带入草稿，确认后才生成"
                    onClick={() => {
                      const id =
                        ids.length === 1 ? ids[0] : refs.length === 1 ? refs[0]?.shot : undefined
                      const images = refs
                        .filter((m) => m.kind === 'image' && m.sha)
                        .map((m) => ({ assetId: m.resource }))
                      const frame = cards.find((c) => c.shot.id === id)?.frame
                      props.onFlow?.({
                        draft: {
                          prompt: draft.trim(),
                          targetShotId: id,
                          mode: images.length ? 'i2i' : frame?.blobSha ? 'i2v' : 't2i',
                          sources: images.length
                            ? images
                            : frame?.blobSha
                              ? [{ takeId: frame.id }]
                              : [],
                        },
                      })
                    }}
                  >
                    生成画面
                  </button>
                )}
                {props.toolsEnabled && props.onFlow && (
                  <button
                    className="sd-flow"
                    type="button"
                    aria-label={props.audioOnly ? '音乐与配音' : '声音、字幕与超分'}
                    title={
                      props.audioOnly
                        ? '带入草稿，创作音乐、单人配音或双人对白'
                        : '带入草稿，创作配音、音乐、音效、字幕或超分'
                    }
                    onClick={() => props.onFlow?.({ tools: { prompt: draft.trim() } })}
                  >
                    {props.audioOnly ? '音乐与配音' : '声音与字幕'}
                  </button>
                )}
              </div>
            </details>
          )}
          {hasRefs && (
            <button
              type="button"
              className="sd-clear"
              disabled={!!busy}
              onClick={() => (props.onClear ? props.onClear() : onSelect([]))}
            >
              清空引用
            </button>
          )}
          <span className="sd-meta">{project.autonomy === 'max' ? '全自动' : '确认模式'}</span>
          <button
            type="button"
            className="sd-send"
            aria-label={busy === 'send' ? '正在发送' : '发送'}
            title="Enter 发送，Shift+Enter 换行"
            disabled={!canSend}
            onClick={() => void actions.send()}
          >
            <ArrowUp size={20} strokeWidth={2.4} />
          </button>
        </div>
      </div>
    </footer>
  )
}

function DirectorPanel({
  epoch,
  closed,
  ...props
}: StudioDirectorProps & { epoch: number; closed: boolean }) {
  const { view, auth, cards, onLocate, onOpenShot, onClose } = props
  const { project } = view
  const actions = useDirectorActions(props, epoch, closed)
  const { turns, activity } = useMemo(() => directorFeed(view), [view])
  const byId = useMemo(() => new Map(cards.map((c) => [c.shot.id, c])), [cards])
  const [history, setHistory] = useState(false)
  const [limit, setLimit] = useState(20)
  const context = { auth, onLocate }
  const status = directorStatus(view)
  const latest = actions.pause ? undefined : activity.find((a) => a.text !== status && a.text !== '已加入生成队列')
  const model = typeof project.settings?.directorModel === 'string' && project.settings.directorModel
    ? project.settings.directorModel : DEFAULT_CODEX_ENGINE_MODEL
  const options = props.providers?.directorModels
  const director = options?.find((m) => m.id === model)
  const modelName = director?.label ?? (model === DEFAULT_CODEX_ENGINE_MODEL ? 'GPT-6.3 Astra · xhigh' : model)
  const music = soundtrack(view)
  const track = musicInfo(music)?.track
  const musicRequest = /原曲|配乐|歌曲|音乐|节拍|卡点|MV\b/i.test(project.brief)
  const intro = project.status === 'draft'
    ? '说说你想拍什么，或在画布选中素材，告诉我怎么改。'
    : cards.length && project.status === 'running'
      ? '分镜已就绪，正在制作画面。选中镜头可以单独调整。'
      : status
  const pending = cards.filter((c) => c.shot.status === 'needs_user')
  const instructions = new Map((view.annotations ?? []).map((a) => [`annotation:${a.id}`, a]))
  const lastTool = view.assets.filter(isCreative).at(-1)
  const lastStatus = lastTool && creativeTake(view, lastTool.id)?.status
  const brief = project.brief.trim()
  useEffect(() => {
    if (props.focusSeq > 0) setHistory(false)
  }, [props.focusSeq])
  useEffect(() => {
    if (actions.busy === 'send') setHistory(false)
  }, [actions.busy])

  return (
    <aside className="sd-panel" aria-label="导演会话">
      <div className="sd-line sd-head">
        <AtelierIcon name="sparkles" size={23} className="sd-mark" />
        <div className="sd-identity">
          <strong>导演 Agent</strong>
          <button type="button" className="sd-model" title="查看导演模型与项目设置"
            disabled={!props.onBrief || props.briefOpen} onClick={props.onBrief}>
            {modelName}{options && !director ? ' · 暂不可用' : ''}
          </button>
        </div>
        <button
          type="button"
          aria-label="项目记录"
          title={history ? '返回会话' : '项目记录'}
          aria-pressed={history}
          className="sd-icon"
          onClick={() => setHistory(!history)}
        >
          <History size={17} />
        </button>
        <button
          type="button"
          aria-label="收起导演会话"
          title="收起导演会话"
          className="sd-icon"
          onClick={onClose}
        >
          <PanelRightClose size={17} />
        </button>
      </div>
      {history ? (
        <section key="history" className="sd-scroll sd-history" aria-label="项目记录">
          <div className="sd-line">
            <strong>项目记录</strong>
            <button type="button" className="sd-clear" onClick={() => setHistory(false)}>
              返回会话
            </button>
          </div>
          {!activity.length && <span className="sd-meta">暂无项目动态。</span>}
          {activity.map((e) => (
            <Activity key={e.id} {...context} entry={e} card={byId.get(e.shotId ?? '')} />
          ))}
        </section>
      ) : (
        <section key="thread" className="sd-scroll sd-thread" aria-label="导演消息">
          <ReadOnlySystemActionsBoundary readOnly>
            <div className="sd-messages">
              {brief && (
                <Turn
                  {...context}
                  turn={{ id: 'brief', text: brief, ts: Date.parse(project.createdAt) || 0 }}
                />
              )}
              <div className="sd-summary">
                {!actions.pause && (!turns.length || !!brief) && (
                  <Reply id={project.id + ':summary'} ts={Date.parse(project.createdAt) || 0}
                    text={project.status === 'running' && cards.length ? intro : latest?.text || intro} />
                )}
                {latest?.shotId && byId.has(latest.shotId) && (
                  <div><Reference {...context} card={byId.get(latest.shotId)!} /></div>
                )}
                <BoardSummary {...context} cards={cards} view={view} />
                {props.onMusic && (music || musicRequest) && (
                  <button type="button" className="sd-music" onClick={props.onMusic}>
                    <span>{music ? '配乐 · ' + (track?.title || '已采用音轨') : '使用指定原曲'}</span>
                    <small>{music ? '查看剪辑与混音' : '尚未绑定音频 · 上传并采用，歌名不能代替音源'}</small>
                  </button>
                )}
                {!turns.length && !brief && !closed && !actions.draft && (
                  <div className="sd-suggestions">
                    {['给我三个短片创意', '设计一组连贯的分镜', '写一段开场旁白'].map((prompt) => (
                      <button key={prompt} type="button" onClick={() => actions.edit(prompt + '：')}>
                        {prompt}
                      </button>
                    ))}
                  </div>
                )}
                {props.toolsEnabled && props.onFlow && lastTool && (
                  <button
                    type="button"
                    className="sf-last oc-surface-recessed"
                    onClick={() => props.onLocate(assetKey(lastTool.id))}
                  >
                    <span>
                      <b>
                        {tools[lastTool.meta.job.kind]} ·{' '}
                        {lastStatus === 'succeeded'
                          ? '查看结果'
                          : lastStatus === 'failed'
                            ? '未完成'
                            : lastStatus === 'canceled'
                              ? '已取消'
                              : '生成中'}
                      </b>
                      <small>{lastTool.name}</small>
                    </span>
                  </button>
                )}
                {props.onFlow && (
                  <FlowResultLink view={view} onOpen={(id) => props.onLocate(assetKey(id))} />
                )}
              </div>
              {turns.length > limit && (
                <button type="button" className="sd-clear" onClick={() => setLimit(limit + 20)}>
                  查看更早的指令
                </button>
              )}
              {turns.slice(-limit).map((turn) => {
                const a = instructions.get(turn.id)
                return (
                  <Turn
                    key={turn.id}
                    {...context}
                    turn={turn}
                    card={byId.get(turn.shotId ?? '')}
                    decision={
                      a && !closed ? (
                        <Decision
                          annotation={a}
                          view={view}
                          auth={auth}
                          onReload={props.onReload}
                          canApply={
                            a.interpretation?.op === 'create_media' ||
                            !['draft', 'planning'].includes(project.status)
                          }
                        />
                      ) : null
                    }
                  />
                )
              })}
              {!props.briefOpen && project.status === 'draft' && props.onBrief && (
                <button type="button" className="sd-clear sd-configure" onClick={props.onBrief}>
                  设置影片需求与预算 <ChevronRight size={16} />
                </button>
              )}
              {!props.briefOpen &&
                props.onBrief &&
                project.status === 'awaiting_user' &&
                (project.settings?.awaitingReason === 'approve_plan' ||
                  project.settings?.awaitingReason === 'budget') && (
                  <button type="button" className="st-btn st-btn-primary" onClick={props.onBrief}>
                    {project.settings.awaitingReason === 'budget'
                      ? '查看预估，调整预算'
                      : '查看预估，确认方案'}
                    <ChevronRight size={16} />
                  </button>
                )}
              {actions.pause && !props.briefOpen && (
                <div className="sd-pending" role="status">
                  <Reply id={project.id + ':pause'} ts={Date.parse(project.updatedAt) || 0}
                    text={actions.pause.reason} />
                  <button
                    type="button"
                    className="sd-line sd-resume"
                    disabled={!!actions.busy}
                    onClick={() => void actions.resume()}
                  >
                    <Play size={14} /> {actions.busy === 'continue' ? '正在继续…' : '继续'}
                  </button>
                  {actions.pause.action === 'approve' && props.onBrief && (
                    <button type="button" className="sd-clear sd-configure" onClick={props.onBrief}>
                      查看模型与预算 <ChevronRight size={16} />
                    </button>
                  )}
                  {actions.resumeError && (
                    <div role="alert" className="sd-error">
                      {actions.resumeError}
                    </div>
                  )}
                </div>
              )}
              {pending.map((card) => (
                <Candidates
                  key={card.shot.id}
                  {...context}
                  card={card}
                  view={view}
                  onOpenShot={onOpenShot}
                />
              ))}
            </div>
          </ReadOnlySystemActionsBoundary>
        </section>
      )}
      <Composer props={props} closed={closed} actions={actions} />
    </aside>
  )
}

const noSubscription = () => () => {}

export function StudioDirector(props: StudioDirectorProps) {
  const {
    auth,
    view: { project },
  } = props
  const epoch = useSyncExternalStore(
    auth.subscribeAccessGeneration ?? noSubscription,
    () => auth.snapshot().epoch,
  )
  // A replacement AuthSession can start again at epoch zero. Reset before the
  // new session can render the previous user's draft or in-flight receipt.
  const [session, setSession] = useState({ auth, generation: 0 })
  if (session.auth !== auth) setSession({ auth, generation: session.generation + 1 })
  const closed = ['done', 'canceled', 'failed'].includes(project.status)
  const key = `${session.generation}:${project.id}:${epoch}`
  return <DirectorPanel key={key} {...props} epoch={epoch} closed={closed} />
}
