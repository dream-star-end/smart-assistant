import { DEFAULT_CODEX_ENGINE_MODEL } from '@openclaude/protocol/engineModels'
// OCV5-593 studio home (d01 / m01): one-line brief on the stage, project cards, templates.

import {
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  Check,
  Clapperboard,
  Coins,
  Gift,
  GraduationCap,
  Hand,
  Mic,
  Music,
  PenLine,
  Plus,
  Ratio,
  ShoppingBag,
  Sparkles,
  Timer,
  WandSparkles,
  X,
} from 'lucide-react'
import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'

import { useBlobUrl } from '../../hooks/useBlobUrl'
import { studioApi, studioErrorText } from '../../lib/studio/api'
import { formatAgo, formatCredits } from '../../lib/studio/format'
import type { StudioRoute } from '../../lib/studio/path'
import {
  ACTIVE_STATUSES,
  type ProvidersView,
  type StudioAspect,
  type StudioProject,
  type StudioStatus,
} from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { BrandMark } from '../BrandMark'
import { useToast } from '../ui'
import { StateView } from './StateViews'

const ASPECTS: StudioAspect[] = ['16:9', '9:16', '1:1']
const DURATIONS = [15, 30, 60]
const BRIEF_MAX = 4000
const POLL_MS = 5000

const TEMPLATES: Array<{
  name: string
  meta: string
  brief: string
  aspect: StudioAspect
  sec: number
  bg: string
  fg: string
  icon: ReactNode
}> = [
  {
    name: '产品广告',
    meta: '15 秒 · 竖屏 · 旁白 + 节奏配乐',
    brief: '为我的产品拍一条 15 秒竖屏广告：开头 2 秒抓眼球，中间展示卖点，结尾出品牌名和口号。',
    aspect: '9:16',
    sec: 15,
    bg: 'var(--accent-soft)',
    fg: 'var(--accent)',
    icon: <ShoppingBag size={20} />,
  },
  {
    name: '知识科普',
    meta: '60 秒 · 横屏 · 讲解旁白',
    brief: '做一条 60 秒的横屏科普短片，旁白讲清楚一个知识点，画面配示意动画和关键词字幕。',
    aspect: '16:9',
    sec: 60,
    bg: 'var(--info-soft)',
    fg: 'var(--info)',
    icon: <GraduationCap size={20} />,
  },
  {
    name: '故事短片',
    meta: '30 秒 · 横屏 · 角色对白',
    brief: '拍一条 30 秒的故事短片：一个角色、一个场景、一次转折，带简短对白，结尾留一点余味。',
    aspect: '16:9',
    sec: 30,
    bg: 'var(--warning-soft)',
    fg: 'var(--warning)',
    icon: <BookOpen size={20} />,
  },
  {
    name: '节日祝福',
    meta: '20 秒 · 竖屏 · 温暖配乐',
    brief: '做一条 20 秒竖屏节日祝福视频，温暖的画面和配乐，结尾出现祝福语。',
    aspect: '9:16',
    sec: 20,
    bg: 'var(--success-soft)',
    fg: 'var(--success)',
    icon: <Gift size={20} />,
  },
]

type Filter = 'all' | 'active' | 'needs' | 'done'
const FILTERS: Array<[Filter, string]> = [
  ['all', '全部'],
  ['active', '进行中'],
  ['needs', '需要你'],
  ['done', '已完成'],
]

function matches(p: StudioProject, f: Filter): boolean {
  if (f === 'active') return ACTIVE_STATUSES.has(p.status) || p.status === 'paused'
  if (f === 'needs') return p.status === 'awaiting_user'
  if (f === 'done') return p.status === 'done'
  return true
}

function titleFromBrief(brief: string): string {
  const first = brief.trim().split(/[。！？!?\n]/)[0] ?? ''
  return [...first].slice(0, 24).join('') || '未命名影片'
}

const STATUS_CHIP: Record<StudioStatus, { label: string; tone: string; icon?: ReactNode }> = {
  draft: { label: '草稿', tone: '', icon: <PenLine /> },
  planning: { label: '写分镜中', tone: 'st-chip-agent' },
  running: { label: '生成中', tone: 'st-chip-agent' },
  composing: { label: '合成中', tone: 'st-chip-agent' },
  awaiting_user: { label: '需要你', tone: 'st-chip-warn', icon: <Hand /> },
  paused: { label: '已暂停', tone: 'st-chip-warn' },
  done: { label: '已完成', tone: 'st-chip-ok', icon: <Check /> },
  failed: { label: '失败', tone: 'st-chip-bad', icon: <X /> },
  canceled: { label: '已取消', tone: '' },
}

export function StatusChip({ status }: { status: StudioStatus }) {
  const s = STATUS_CHIP[status]
  return (
    <span className={`st-chip st-chip-dark ${s.tone}`}>
      {s.icon ?? <span className="st-dot" />}
      {s.label}
    </span>
  )
}

export function StudioHome(props: {
  auth: AuthSession
  providers: ProvidersView
  navigate: (r: StudioRoute) => void
  userCredits?: string | null
  onBackToChat?: (event?: MouseEvent<HTMLAnchorElement>) => void
}) {
  const { auth, navigate, userCredits, onBackToChat } = props
  const toast = useToast()
  const [brief, setBrief] = useState('')
  const [aspect, setAspect] = useState<StudioAspect>('16:9')
  const [finishMode, setFinishMode] = useState<'auto' | 'titles' | 'plain'>('auto')
  const choices = props.providers.directorModels
  const [chosen, setChosen] = useState<string>(DEFAULT_CODEX_ENGINE_MODEL)
  const director = choices?.find((m) => m.id === chosen)
  const unavailable = !!choices && !director
  const [sec, setSec] = useState(30)
  const [creating, setCreating] = useState(false)
  const [projects, setProjects] = useState<StudioProject[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [hasPaginated, setHasPaginated] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')

  const load = useCallback(
    async (merge = false) => {
      try {
        const page = await studioApi.listProjects(auth)
        setProjects((cur) => {
          if (!merge || !cur || cur.length === 0) return page.projects
          const freshIds = new Set(page.projects.map((p) => p.id))
          const older = cur.filter((p) => !freshIds.has(p.id))
          return [...page.projects, ...older]
        })
        if (!merge || !hasPaginated) setNext(page.next)
        setLoadError(null)
      } catch (err) {
        if (!merge) setLoadError(studioErrorText(err))
      }
    },
    [auth, hasPaginated],
  )

  useEffect(() => {
    void load(false)
  }, [load])

  // Poll only while something is in flight, and never in a hidden tab.
  const anyActive = projects?.some((p) => ACTIVE_STATUSES.has(p.status)) ?? false
  useEffect(() => {
    if (!anyActive) return
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true)
    }, POLL_MS)
    return () => window.clearInterval(id)
  }, [anyActive, load])

  const loadMore = async () => {
    if (!next) return
    try {
      const page = await studioApi.listProjects(auth, next)
      setHasPaginated(true)
      setProjects((cur) => {
        const existing = cur ?? []
        const seen = new Set(existing.map((p) => p.id))
        return [...existing, ...page.projects.filter((p) => !seen.has(p.id))]
      })
      setNext(page.next)
    } catch (err) {
      toast(studioErrorText(err), 'error')
    }
  }

  // Blank canvases must never schedule generation or reserve a budget.
  async function blank() {
    if (creating) return
    setCreating(true)
    try {
      const project = await studioApi.createProject(auth, {
        // Leave the stored title empty so the director's first plan can name this canvas.
        title: '',
        aspect,
        autonomy: 'confirm',
        ...(director ? { directorModel: director.id } : {}),
      })
      navigate({ kind: 'project', id: project.id, page: 'board' })
    } catch (err) {
      toast(studioErrorText(err), 'error')
    } finally {
      setCreating(false)
    }
  }

  const start = async () => {
    const text = brief.trim()
    if (!text || creating || unavailable) return
    setCreating(true)
    try {
      const project = await studioApi.createProject(auth, {
        title: titleFromBrief(text),
        brief: text,
        aspect,
        targetSec: sec,
        finishMode,
        ...(director ? { directorModel: director.id } : {}),
      })
      // 全自动开拍 means start: the director begins planning now, not after a second click on the
      // brief page. A start that fails leaves a draft there, with its own 全自动开始 to retry.
      try {
        await studioApi.start(auth, project.id)
        navigate({ kind: 'project', id: project.id, page: 'board' })
        return
      } catch (err) {
        toast(`项目已创建，但没能开拍：${studioErrorText(err)}`, 'error')
      }
      navigate({ kind: 'project', id: project.id, page: 'brief' })
    } catch (err) {
      toast(studioErrorText(err), 'error')
    } finally {
      setCreating(false)
    }
  }

  const shown = useMemo(
    () => (projects ?? []).filter((p) => matches(p, filter)),
    [projects, filter],
  )
  const label = { auto: '自动精剪', titles: '仅片头字幕', plain: '基础剪辑' }[finishMode]

  return (
    <div style={{ flex: 1, overflowY: 'auto' }}>
      <section className="st-stage st-home-hero max-md:pt-[max(16px,calc(12px+env(safe-area-inset-top,0px)))] bg-[linear-gradient(180deg,var(--hover)_0%,var(--bg)_100%)] text-fg dark:bg-none dark:text-[var(--st-stage-fg)]">
        <div>
          <div className="st-mobile-head st-only-sm">
            <a
              className="inline-flex min-h-9 flex-none items-center gap-1 whitespace-nowrap rounded-full border border-border-strong bg-surface px-2.5 text-body font-medium text-fg no-underline dark:border-white/20 dark:bg-white/10 dark:text-[var(--st-stage-fg)]"
              href="/"
              onClick={onBackToChat}
              aria-label="返回对话"
              data-testid="studio-mobile-back-to-chat"
            >
              <ArrowLeft size={15} aria-hidden="true" />
              <span>返回对话</span>
            </a>
            <BrandMark className="size-7" rounded="rounded-lg" flat />
            <span style={{ fontWeight: 650, fontSize: 15 }}>媒体工坊</span>
            <span style={{ flex: 1 }} />
            {userCredits != null && (
              <span className="st-chip st-chip-dark tnum" data-testid="studio-home-credits-mobile">
                <Coins size={12} />
                {formatCredits(userCredits)}
              </span>
            )}
          </div>
          <div className="st-row st-hide-sm" style={{ color: 'var(--st-agent)', gap: 8 }}>
            <Sparkles size={15} />
            <span style={{ fontSize: 12.5, fontWeight: 650, letterSpacing: '.02em' }}>
              导演助手 · 生图 · 视频 · 配音 · 音乐 · 成片
            </span>
            <span style={{ flex: 1 }} />
            {userCredits != null && (
              <span
                className="st-chip st-chip-dark tnum"
                data-testid="studio-home-credits"
                title="当前可用账户积分余额"
              >
                <Coins size={13} />
                余额 {formatCredits(userCredits)} 积分
              </span>
            )}
          </div>
          <h1 className="st-display st-home-title text-fg dark:text-[var(--st-stage-fg)]">
            一句话，
            <br className="st-only-sm" />
            拍一支片。
          </h1>
          <p className="st-home-lede st-hide-sm text-muted dark:text-[var(--st-stage-muted)]">
            说出你想要的画面，导演助手会写分镜、定角色、逐镜头生成、配音配乐，最后剪成成片。只有拿不准的时候才来问你。
          </p>
          <form
            className="st-home-brief bg-surface border-border-strong shadow-pop dark:bg-white/[0.06] dark:border-white/[0.12]"
            onSubmit={(e) => {
              e.preventDefault()
              void start()
            }}
          >
            <label htmlFor="st-brief" className="sr-only">
              影片需求
            </label>
            <textarea
              id="st-brief"
              value={brief}
              maxLength={BRIEF_MAX}
              rows={2}
              className="text-fg placeholder:text-faint max-md:text-base dark:text-[var(--st-stage-fg)] dark:placeholder:text-[var(--st-stage-muted)]"
              placeholder="拍一条 30 秒的冬日红狐短片，纪录片质感，旁白沉稳，结尾出片名"
              onChange={(e) => setBrief(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  void start()
                }
              }}
            />
            <div className="st-row" style={{ marginTop: 14, gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="st-chip st-chip-dark st-chip-action bg-hover text-fg shadow-[inset_0_0_0_1px_var(--border-strong)] hover:bg-active dark:bg-white/[0.08] dark:text-[var(--st-stage-fg)] dark:hover:bg-white/[0.14]"
                aria-label={`画幅 ${aspect}，点击切换`}
                onClick={() => setAspect(ASPECTS[(ASPECTS.indexOf(aspect) + 1) % ASPECTS.length]!)}
              >
                <Ratio />
                {aspect}
              </button>
              <button
                type="button"
                className="st-chip st-chip-dark st-chip-action bg-hover text-fg shadow-[inset_0_0_0_1px_var(--border-strong)] hover:bg-active dark:bg-white/[0.08] dark:text-[var(--st-stage-fg)] dark:hover:bg-white/[0.14]"
                aria-label={`时长 ${sec} 秒，点击切换`}
                onClick={() =>
                  setSec(DURATIONS[(DURATIONS.indexOf(sec) + 1) % DURATIONS.length] ?? 30)
                }
              >
                <Timer />
                {sec} 秒
              </button>
              <span className="st-chip st-chip-static text-muted shadow-[inset_0_0_0_1px_var(--border)] dark:text-[var(--st-stage-muted)]" aria-label="默认包含旁白">
                <Mic />
                <span className="st-hide-sm">默认旁白</span>
              </span>
              <button
                type="button"
                className="st-chip st-chip-dark st-chip-action bg-hover text-fg shadow-[inset_0_0_0_1px_var(--border-strong)] hover:bg-active dark:bg-white/[0.08] dark:text-[var(--st-stage-fg)] dark:hover:bg-white/[0.14]"
                title="自动精剪：片头、分句字幕、按分镜本地配乐。点击切换"
                aria-label={`${label}，点击切换成片模式`}
                onClick={() =>
                  setFinishMode(
                    finishMode === 'auto' ? 'titles' : finishMode === 'titles' ? 'plain' : 'auto',
                  )
                }
              >
                <Music />
                {label}
              </button>
              <div style={{ flex: 1 }} />
              <button
                type="button"
                className="st-btn st-btn-lg bg-surface border-border-strong text-fg hover:bg-hover dark:bg-white/[0.09] dark:border-white/20 dark:text-[var(--st-stage-fg)] dark:hover:bg-white/[0.15]"
                disabled={creating}
                onClick={() => void blank()}
              >
                <Plus />
                空白画布
              </button>
              <button
                type="submit"
                className="st-btn st-btn-primary st-btn-lg disabled:opacity-65"
                disabled={!brief.trim() || creating || unavailable}
              >
                <WandSparkles />
                {creating ? (
                  '正在开拍…'
                ) : (
                  <>
                    <span className="st-hide-sm">全自动开拍</span>
                    <span className="st-only-sm">开拍</span>
                  </>
                )}
              </button>
            </div>
          </form>
          <div
            className="st-cap flex flex-wrap items-center gap-x-3 gap-y-1.5"
            style={{ marginTop: 10, color: 'var(--st-stage-muted)' }}
          >
            {choices && (
              <label className="inline-flex max-w-full items-center gap-2 shrink-0">
                <span>导演</span>
                <select
                  className="min-w-0 max-w-full rounded-lg border border-white/15 bg-white/10 px-2.5 py-1 text-[var(--st-stage-fg)] max-md:text-base outline-none focus:border-[var(--st-agent)] [&>option]:bg-[var(--st-stage)] [&>option]:text-[var(--st-stage-fg)]"
                  value={chosen}
                  onChange={(e) => setChosen(e.target.value)}
                  disabled={creating || !choices.length}
                >
                  {!director && <option disabled value={chosen}>请选择可用模型</option>}
                  {choices.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <span className="min-w-0">
              {unavailable && '默认导演暂不可用，可切换模型或先建空白画布。 '}
              {finishMode === 'auto'
                ? '片头与分句字幕，按导演方案搭配本地轻音乐；精剪合成不额外消耗模型额度。'
                : finishMode === 'titles'
                  ? '片头与分句字幕，不自动配乐。'
                  : '保留原画与常规字幕，不自动配乐。'}
            </span>
          </div>
          <div
            className="st-row st-cap st-hide-sm"
            style={{ marginTop: 14, color: 'var(--st-stage-faint)', gap: 6 }}
          >
            <Coins size={13} />
            按实际生成扣积分；导演写好分镜后先算出预估，超出预算会暂停问你
          </div>
        </div>
        <div className="st-home-collage" aria-hidden="true">
          <div
            className="st-media st-placeholder"
            style={{ right: 20, top: 6, width: '78%', height: 242, transform: 'rotate(2deg)' }}
          />
          <div
            className="st-media st-placeholder"
            style={{ left: 0, top: 70, width: '55%', height: 169, transform: 'rotate(-4deg)' }}
          />
          <div
            className="st-media st-placeholder shade"
            style={{ right: 70, bottom: 0, width: '66%', height: 202 }}
          >
            <Clapperboard
              size={28}
              style={{
                position: 'absolute',
                left: '50%',
                top: '50%',
                translate: '-50% -50%',
                color: 'var(--st-stage-faint)',
              }}
            />
          </div>
        </div>
      </section>

      <section className="st-home-section">
        <div className="st-row" style={{ marginBottom: 14, gap: 8, flexWrap: 'wrap' }}>
          <h2 className="st-title" style={{ fontSize: 18 }}>
            我的项目
          </h2>
          {projects ? <span className="st-cap">{projects.length}</span> : null}
          <div style={{ flex: 1 }} />
          <fieldset className="st-seg st-home-filter" aria-label="筛选项目">
            {FILTERS.map(([f, label]) => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
              >
                {label}
              </button>
            ))}
          </fieldset>
        </div>
        {loadError ? (
          <StateView
            kind="error"
            title="项目加载失败"
            body={loadError}
            action={{ label: '重试', onClick: () => void load() }}
          />
        ) : projects === null ? (
          <div className="st-grid">
            {[0, 1, 2, 3].map((i) => (
              <div key={i}>
                <div className="st-stage" style={{ borderRadius: 12, aspectRatio: '16 / 9' }}>
                  <div
                    className="st-sk"
                    style={{ position: 'absolute', inset: 0, borderRadius: 12 }}
                  />
                </div>
                <div className="st-sk" style={{ height: 10, width: '70%', marginTop: 8 }} />
              </div>
            ))}
          </div>
        ) : shown.length === 0 ? (
          <div className="st-card" style={{ padding: 22, boxShadow: 'none' }}>
            <div className="st-h3" style={{ fontSize: 14 }}>
              {projects.length === 0 ? '还没有项目' : '这个分类下没有项目'}
            </div>
            <div className="st-cap" style={{ marginTop: 4 }}>
              {projects.length === 0 ? '在上面写一句话，或者从下面的模板开始。' : '换个筛选看看。'}
            </div>
          </div>
        ) : (
          <div className="st-grid">
            {shown.map((p) => (
              <ProjectCard
                key={p.id}
                auth={auth}
                project={p}
                onOpen={() =>
                  navigate({
                    kind: 'project',
                    id: p.id,
                    page: 'board',
                  })
                }
              />
            ))}
          </div>
        )}
        {next ? (
          <div style={{ textAlign: 'center', marginTop: 16 }}>
            <button type="button" className="st-btn st-btn-sm" onClick={() => void loadMore()}>
              加载更多
            </button>
          </div>
        ) : null}

        <div className="st-row" style={{ margin: '24px 0 12px', gap: 8 }}>
          <h2 className="st-h3">从模板开始</h2>
          <span className="st-cap">导演助手会按模板的节奏写分镜</span>
        </div>
        <div className="st-grid">
          {TEMPLATES.map((t) => (
            <button
              key={t.name}
              type="button"
              className="st-card hoverable st-row"
              style={{ padding: 12, gap: 12, textAlign: 'left' }}
              onClick={() => {
                setBrief(t.brief)
                setAspect(t.aspect)
                setSec(t.sec)
                document.getElementById('st-brief')?.focus()
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: 14,
                  background: t.bg,
                  color: t.fg,
                  border: '1px solid var(--border)',
                  display: 'grid',
                  placeItems: 'center',
                  flex: 'none',
                }}
              >
                {t.icon}
              </span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block', fontWeight: 620 }}>{t.name}</span>
                <span className="st-cap">{t.meta}</span>
              </span>
              <ArrowUpRight size={16} style={{ color: 'var(--faint)' }} />
            </button>
          ))}
        </div>
      </section>
    </div>
  )
}

function projectCoverSha(p: StudioProject): string | null {
  const s = p.settings as Record<string, unknown> | undefined
  for (const key of ['coverSha', 'thumbnailSha', 'previewSha', 'posterSha']) {
    const val = s?.[key]
    if (typeof val === 'string' && val.length >= 8) return val
  }
  const direct = (p as unknown as Record<string, unknown>).coverSha
  return typeof direct === 'string' && direct.length >= 8 ? direct : null
}

function ProjectCard({
  auth,
  project: p,
  onOpen,
}: {
  auth: AuthSession
  project: StudioProject
  onOpen: () => void
}) {
  const active = ACTIVE_STATUSES.has(p.status)
  const coverSha = projectCoverSha(p)
  const coverUrl = useBlobUrl(auth, coverSha)
  const pct =
    Number(p.budgetCredits) > 0
      ? Math.min(100, (Number(p.spentCredits) / Number(p.budgetCredits)) * 100)
      : 0
  return (
    <button
      type="button"
      className="st-card hoverable"
      style={{ overflow: 'hidden', padding: 0, textAlign: 'left' }}
      onClick={onOpen}
      data-testid="studio-project-card"
    >
      <div
        className="st-media st-placeholder shade"
        style={{
          aspectRatio: '16 / 9',
          borderRadius: 0,
          ...(coverUrl
            ? undefined
            : {
                backgroundColor: 'var(--st-stage-2)',
                backgroundImage:
                  'linear-gradient(to right,color-mix(in srgb,var(--st-stage-fg) 6%,transparent) 1px,transparent 1px),linear-gradient(to bottom,color-mix(in srgb,var(--st-stage-fg) 6%,transparent) 1px,transparent 1px),radial-gradient(90% 80% at 50% 0%,color-mix(in srgb,var(--accent) 16%,transparent),var(--st-stage) 72%)',
                backgroundSize: '20px 20px,20px 20px,100% 100%',
              }),
        }}
      >
        {coverUrl ? (
          <img
            src={coverUrl}
            alt=""
            className="st-media-fill"
            loading="lazy"
            decoding="async"
          />
        ) : (
          <div
            className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 text-caption font-semibold tracking-[0.06em] text-[var(--st-stage-faint)]"
            aria-hidden="true"
          >
            <Clapperboard size={20} strokeWidth={1.6} />
            <span className="tnum">{p.aspect}</span>
          </div>
        )}
        <div style={{ position: 'absolute', left: 10, top: 10 }}>
          <StatusChip status={p.status} />
        </div>
        <div className="st-pcard-overlay st-only-sm" aria-hidden="true">
          {p.title || '未命名影片'}
        </div>
        {active ? (
          <>
            <div className="st-gen" />
            <div className="st-genbar">
              <i style={{ width: `${Math.max(4, pct)}%` }} />
            </div>
          </>
        ) : null}
      </div>
      <div style={{ padding: '12px 14px 14px' }}>
        <div
          className="st-h3 st-pcard-title"
          style={{
            fontSize: 14,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {p.title || '未命名影片'}
        </div>
        <div className="st-cap st-row" style={{ marginTop: 4, gap: 6 }}>
          <span>
            {p.aspect} · {p.targetSec} 秒 · {formatCredits(p.spentCredits)} 积分
          </span>
          <span style={{ flex: 1 }} />
          <span>{formatAgo(p.updatedAt)}</span>
        </div>
      </div>
    </button>
  )
}
