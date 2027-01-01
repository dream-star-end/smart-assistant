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
  Moon,
  MoreHorizontal,
  Music,
  PenLine,
  Pencil,
  Plus,
  Ratio,
  ShoppingBag,
  Sparkles,
  Sun,
  Timer,
  Trash2,
  WandSparkles,
  X,
} from 'lucide-react'
import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useBlobUrl } from '../../hooks/useBlobUrl'
import { studioApi, studioErrorText } from '../../lib/studio/api'
import { filmState } from '../../lib/studio/filmState'
import { formatAgo, formatCredits } from '../../lib/studio/format'
import type { StudioRoute } from '../../lib/studio/path'
import {
  type ProvidersView,
  type StudioAspect,
  type StudioProject,
  type StudioStatus,
} from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { BrandMark } from '../BrandMark'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  useConfirm,
  usePrompt,
  useToast,
} from '../ui'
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
  const state = filmState(p)
  if (f === 'active') return state.active || state.status === 'paused'
  if (f === 'needs') return state.needsAction
  if (f === 'done') return state.hasFilm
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

export function StatusChip({ status, onMedia = false }: { status: StudioStatus; onMedia?: boolean }) {
  const s = STATUS_CHIP[status]
  return (
    <span className={`st-chip ${onMedia ? 'st-chip-dark' : ''} ${s.tone}`}>
      {s.icon ?? <span className="st-dot" />}
      {s.label}
    </span>
  )
}

const GALLERY_HIGHLIGHTS: ReadonlyArray<{
  k: string
  v: string
  tag: string
}> = [
  { k: '16:9 横屏', v: '知识科普与纪录片', tag: '智能分镜' },
  { k: '9:16 竖屏', v: '产品广告与预告片', tag: '节奏配乐' },
  { k: '分镜画布', v: '镜头与角色可控编辑', tag: '随时微调' },
  { k: '审片导出', v: '配音字幕一键精剪', tag: '高清成片' },
]

export function StudioHome(props: {
  auth: AuthSession
  providers: ProvidersView
  navigate: (r: StudioRoute) => void
  userCredits?: string | null
  dark?: boolean
  onToggleTheme?: () => void
  onBackToChat?: (event?: MouseEvent<HTMLAnchorElement>) => void
}) {
  const { auth, navigate, userCredits, dark, onToggleTheme, onBackToChat } = props
  const toast = useToast()
  const [confirm, confirmEl] = useConfirm()
  const [promptText, promptEl] = usePrompt()
  const [brief, setBrief] = useState('')
  const [aspect, setAspect] = useState<StudioAspect>('16:9')
  const [silent, setSilent] = useState(false)
  const [finishMode, setFinishMode] = useState<'auto' | 'titles' | 'plain'>('auto')
  const worksEnabled = props.providers.filmFeatures?.works !== false
  const choices = props.providers.directorModels
  const [chosen, setChosen] = useState<string>(DEFAULT_CODEX_ENGINE_MODEL)
  const director = choices?.find((m) => m.id === chosen)
  const unavailable = !!choices && !director
  const [sec, setSec] = useState(30)
  const [creating, setCreating] = useState(false)
  const [projects, setProjects] = useState<StudioProject[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const hasPaginated = useRef(false)
  const pending = useRef(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [search, setSearch] = useState('')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')

  const load = useCallback(
    async (merge = false) => {
      if (pending.current && merge) return
      pending.current = true
      try {
        const page = await studioApi.listProjects(auth)
        setProjects((cur) => {
          if (!merge || !cur || cur.length === 0) return page.projects
          const existing = new Map(cur.map((p) => [p.id, p]))
          const fresh = page.projects.map((p) => {
            const old = existing.get(p.id)
            existing.delete(p.id)
            // Tickets rotate on every refresh. Do not redownload unchanged posters.
            if (p.summary?.coverSha && old?.summary?.coverUrl && p.summary.coverSha === old.summary.coverSha) {
              return { ...p, summary: { ...p.summary, coverUrl: old.summary.coverUrl } }
            }
            return p
          })
          return [...fresh, ...existing.values()]
        })
        if (!merge || !hasPaginated.current) setNext(page.next)
        setLoadError(null)
      } catch (err) {
        if (!merge) setLoadError(studioErrorText(err))
      } finally {
        pending.current = false
      }
    },
    [auth],
  )

  useEffect(() => {
    hasPaginated.current = false
    void load(false)
  }, [load])

  // Poll only while something is in flight, and never in a hidden tab.
  const anyActive = projects?.some((p) => filmState(p).active) ?? false
  useEffect(() => {
    if (!anyActive) return
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true)
    }, POLL_MS)
    return () => window.clearInterval(id)
  }, [anyActive, load])

  const loadMore = async () => {
    if (!next || pending.current) return
    pending.current = true
    setLoadingMore(true)
    try {
      const page = await studioApi.listProjects(auth, next)
      hasPaginated.current = true
      setProjects((cur) => {
        const existing = cur ?? []
        const seen = new Set(existing.map((p) => p.id))
        return [...existing, ...page.projects.filter((p) => !seen.has(p.id))]
      })
      setNext(page.next)
    } catch (err) {
      toast(studioErrorText(err), 'error')
    } finally {
      pending.current = false
      setLoadingMore(false)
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
    const text = brief.trim() + (silent ? '\n声音要求：无旁白。' : '')
    if (text.length > BRIEF_MAX) return toast('请缩短影片需求，留出声音说明的位置。', 'error')
    if (!brief.trim() || creating || unavailable) return
    const choice = await confirm({
      title: '确认全自动开拍？',
      body: `将按你的需求自动编写分镜并生成 ${sec} 秒（${aspect}）的画面${silent ? '' : '、配音'}与成片，按实际生成步骤消耗账户积分${userCredits != null ? `（当前余额 ${formatCredits(userCredits)} 积分）` : ''}。如需先审阅分镜与预估积分再扣费，可选择「先生成分镜方案」。`,
      confirmText: '确认全自动开拍',
      altText: '先生成分镜方案',
      cancelText: '取消',
    })
    if (choice === false) return
    const confirmFirst = choice === 'alt'
    setCreating(true)
    try {
      const project = await studioApi.createProject(auth, {
        title: titleFromBrief(brief),
        brief: text,
        aspect,
        targetSec: sec,
        finishMode,
        ...(confirmFirst ? { autonomy: 'confirm' as const } : {}),
        ...(director ? { directorModel: director.id } : {}),
      })
      // 全自动开拍 means start: the director begins planning now, not after a second click on the
      // brief page. A start that fails leaves a draft there, with its own 全自动开始 to retry.
      try {
        await studioApi.start(auth, project.id)
        navigate({ kind: 'project', id: project.id, page: 'board', ...(worksEnabled ? { film: true as const } : {}) })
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

  const renameProject = useCallback(
    async (p: StudioProject) => {
      const nextTitle = await promptText({
        title: '重命名项目',
        initial: p.title || '',
        placeholder: '请输入新的项目名称',
        confirmText: '保存',
        maxLength: 80,
      })
      const trimmed = nextTitle?.trim()
      if (!trimmed || trimmed === p.title) return
      try {
        const updated = await studioApi.updateProject(auth, p.id, p.rev, { title: trimmed })
        setProjects((cur) => (cur ? cur.map((item) => (item.id === p.id ? { ...item, ...updated } : item)) : cur))
        toast(`已重命名为「${updated.title}」`, 'success')
      } catch (err) {
        toast(studioErrorText(err), 'error')
      }
    },
    [auth, promptText, toast],
  )

  const deleteProject = useCallback(
    async (p: StudioProject) => {
      const ok = await confirm({
        title: `删除项目「${p.title || '未命名影片'}」？`,
        body: '删除后该项目的所有分镜、画布与已生成素材都将移除且无法恢复。',
        confirmText: '删除项目',
        cancelText: '取消',
        danger: true,
      })
      if (ok !== true) return
      try {
        await studioApi.deleteProject(auth, p.id)
        setProjects((cur) => (cur ? cur.filter((item) => item.id !== p.id) : cur))
        toast('已删除项目', 'success')
      } catch (err) {
        toast(studioErrorText(err), 'error')
      }
    },
    [auth, confirm, toast],
  )

  const shown = useMemo(
    () => (projects ?? []).filter((p) => matches(p, filter) &&
      (p.title || '未命名影片').toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())),
    [projects, filter, search],
  )
  const label = { auto: '自动精剪', titles: '仅片头字幕', plain: '基础剪辑' }[finishMode]

  return (
    <div style={{ flex: 1, overflowY: 'auto' }}>
      <header className="st-home-topbar" data-testid="studio-home-topbar">
        <a
          className="st-home-back"
          href="/"
          onClick={onBackToChat}
          aria-label="返回对话"
          data-testid="studio-mobile-back-to-chat"
        >
          <ArrowLeft size={15} aria-hidden="true" />
          <span>返回对话</span>
        </a>
        <span className="st-row" style={{ gap: 8 }}>
          <BrandMark className="size-6" rounded="rounded-md" flat />
          <span style={{ fontWeight: 600, fontSize: 14 }}>媒体工坊</span>
        </span>
        <span style={{ flex: 1 }} />
        {userCredits != null && (
          <span
            className="st-chip tnum border border-border bg-surface text-muted"
            data-testid="studio-home-credits"
            title="当前可用账户积分余额"
          >
            <Coins size={13} />
            <span className="st-hide-sm">余额 </span>
            {formatCredits(userCredits)}
            <span className="st-hide-sm"> 积分</span>
          </span>
        )}
        {onToggleTheme && (
          <button
            type="button"
            className="st-iconbtn st-only-sm"
            onClick={onToggleTheme}
            title={dark ? '切换至浅色主题' : '切换至深色主题'}
            aria-label={dark ? '切换至浅色主题' : '切换至深色主题'}
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        )}
      </header>

      <section className="st-home-hero" data-testid="studio-home-hero">
        <div>
          <div className="st-row st-hide-sm" style={{ color: 'var(--accent)', gap: 8 }}>
            <Sparkles size={15} />
            <span style={{ fontSize: 12.5, fontWeight: 600, letterSpacing: '.02em' }}>
              导演助手 · 生图 · 视频 · 配音 · 音乐 · 成片
            </span>
          </div>
          <h1 className="st-display st-home-title">
            一句话，
            <br className="st-only-sm" />
            拍一支片。
          </h1>
          <p className="st-home-lede st-hide-sm">
            说出你想要的画面，导演助手会写分镜、定角色、逐镜头生成、配音配乐，最后剪成成片。只有拿不准的时候才来问你。
          </p>
          <form
            className="st-home-brief"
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
              className="max-md:text-base"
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
                className="st-chip st-home-chip"
                aria-label={`画幅 ${aspect}，点击切换`}
                onClick={() => setAspect(ASPECTS[(ASPECTS.indexOf(aspect) + 1) % ASPECTS.length]!)}
              >
                <Ratio />
                {aspect}
              </button>
              <button
                type="button"
                className="st-chip st-home-chip"
                aria-label={`时长 ${sec} 秒，点击切换`}
                onClick={() =>
                  setSec(DURATIONS[(DURATIONS.indexOf(sec) + 1) % DURATIONS.length] ?? 30)
                }
              >
                <Timer />
                {sec} 秒
              </button>
              <button
                type="button"
                className="st-chip st-home-chip"
                aria-pressed={silent}
                aria-label={silent ? '无旁白，切换为默认旁白' : '默认旁白，切换为无旁白'}
                onClick={() => setSilent(!silent)}
              >
                <Mic />
                {silent ? '无旁白' : '默认旁白'}
              </button>
              <button
                type="button"
                className="st-chip st-home-chip"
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
                className="st-btn st-btn-lg"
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
            className="st-cap flex flex-wrap items-center gap-x-3 gap-y-1.5 text-muted"
            style={{ marginTop: 10 }}
          >
            {choices && (
              <label className="inline-flex max-w-full items-center gap-2 shrink-0">
                <span>导演</span>
                <select
                  className="min-w-0 max-w-full rounded-lg border border-border-strong bg-surface px-2.5 py-1 text-fg max-md:text-base outline-none focus:border-accent"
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
            className="st-row st-cap st-hide-sm text-faint"
            style={{ marginTop: 12, gap: 6 }}
          >
            <Coins size={13} />
            按实际生成扣积分；点击「全自动开拍」前可选择先看分镜方案再扣费
          </div>
        </div>
        <div className="st-home-collage" aria-hidden="true">
          {GALLERY_HIGHLIGHTS.map((item) => (
            <div key={item.k} className="st-home-tile">
              <span className="st-home-tile-k">{item.k}</span>
              <span className="st-home-tile-v">{item.v}</span>
              <span className="st-home-tile-tag">{item.tag}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="st-home-section">
        <div className="st-row" style={{ marginBottom: 14, gap: 8, flexWrap: 'wrap' }}>
          <h2 className="st-title" style={{ fontSize: 18 }}>
            我的项目
          </h2>
          {projects ? <span className="st-cap">{projects.length}</span> : null}
          <div style={{ flex: 1 }} />
          {(projects?.length || search) ? (
            <input
              className="w-40 max-w-full min-h-8 max-sm:min-h-11 rounded-lg border border-border bg-surface px-3 text-meta max-md:text-base text-fg"
              type="search"
              aria-label="搜索已加载的项目"
              placeholder="搜索已加载的项目"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          ) : null}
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
        <StudioProjectsList
          auth={auth}
          projects={projects}
          shown={shown}
          loadError={loadError}
          hasMore={Boolean(next)}
          loadingMore={loadingMore}
          onRetry={() => void load()}
          onLoadMore={() => void loadMore()}
          onOpen={(id) => {
            const p = shown.find((item) => item.id === id)
            const asFilm = worksEnabled && p && (p.status !== 'draft' || p.summary?.filmTakeId || p.summary?.shotCount)
            navigate({ kind: 'project', id, page: 'board', ...(asFilm ? { film: true as const } : {}) })
          }}
          onRename={(p) => void renameProject(p)}
          onDelete={(p) => void deleteProject(p)}
        />

        <StudioTemplateGrid
          onSelect={(t) => {
            setBrief(t.brief)
            setAspect(t.aspect)
            setSec(t.sec)
            document.getElementById('st-brief')?.focus()
          }}
        />
      </section>
      {confirmEl}
      {promptEl}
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
  onRename,
  onDelete,
}: {
  auth: AuthSession
  project: StudioProject
  onOpen: () => void
  onRename: () => void
  onDelete: () => void
}) {
  const state = filmState(p)
  const coverSha = p.summary?.coverSha ?? projectCoverSha(p)
  const [failedUrl, setFailedUrl] = useState('')
  const [failedRenewal, setFailedRenewal] = useState('')
  const inlineUrl = p.summary?.coverUrl
  const renewed = useBlobUrl(auth, inlineUrl && inlineUrl !== failedUrl ? null : coverSha)
  const coverUrl = inlineUrl && inlineUrl !== failedUrl ? inlineUrl : (renewed !== failedRenewal ? renewed : null)
  const seconds = p.summary?.durationMs ? Math.round(p.summary.durationMs / 100) / 10 : null
  const displayName = p.title || '未命名影片'
  return (
    <div
      className="st-card hoverable relative"
      style={{ overflow: 'hidden', padding: 0, textAlign: 'left' }}
      data-testid="studio-project-card"
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={`打开项目 ${displayName}`}
        className="block w-full border-0 bg-transparent p-0 text-left cursor-pointer text-inherit"
      >
        <div
          className={coverUrl ? 'st-media shade' : 'st-home-thumb'}
          style={{
            aspectRatio: '16 / 9',
            borderRadius: 0,
          }}
        >
          {coverUrl ? (
            <img
              src={coverUrl}
              onError={() => coverUrl === inlineUrl ? setFailedUrl(coverUrl) : setFailedRenewal(coverUrl)}
              alt=""
              className="st-media-fill"
              loading="lazy"
              decoding="async"
            />
          ) : (
            <div
              className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 text-caption font-semibold tracking-[0.06em] text-faint"
              aria-hidden="true"
            >
              <Clapperboard size={20} strokeWidth={1.6} />
              <span className="tnum">{p.aspect}</span>
            </div>
          )}
          <div style={{ position: 'absolute', left: 10, top: 10 }}>
            <StatusChip status={state.status} onMedia={Boolean(coverUrl)} />
          </div>
          <div className="st-pcard-overlay st-only-sm" aria-hidden="true">
            {displayName}
          </div>
          {state.active && state.shotCount > 0 && (
            <div className="st-genbar">
              <i style={{ width: `${(100 * state.readyCount) / state.shotCount}%` }} />
            </div>
          )}
        </div>
        <div style={{ padding: '12px 14px 14px' }}>
          <div
            className="st-h3 st-pcard-title pr-7"
            style={{
              fontSize: 14,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {displayName}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 text-meta text-fg">
            {state.plan && <strong>看分镜与预估</strong>}
            {state.failed > 0 && <strong className="text-danger">{state.failed} 项失败</strong>}
            {state.hasFilm && p.summary?.version && <span>可播 v{p.summary.version}</span>}
            {state.stale && state.hasFilm && <span className="text-muted">有修改未导出</span>}
            {state.shotCount > 0 && <span>已完成 {state.readyCount}/{state.shotCount} 镜</span>}
          </div>
          <div className="st-cap st-row" style={{ marginTop: 4, gap: 6, flexWrap: 'wrap' }}>
            <span>
              {p.aspect} · {seconds ? `${seconds} 秒` : `目标 ${p.targetSec} 秒`} · 已用 {formatCredits(p.spentCredits)} 积分
            </span>
            <span style={{ flex: 1 }} />
            <span>{formatAgo(p.updatedAt)}</span>
          </div>
        </div>
      </button>
      <ProjectCardMenu displayName={displayName} onRename={onRename} onDelete={onDelete} />
    </div>
  )
}

function StudioProjectsList({
  auth,
  projects,
  shown,
  loadError,
  hasMore,
  loadingMore,
  onRetry,
  onLoadMore,
  onOpen,
  onRename,
  onDelete,
}: {
  auth: AuthSession
  projects: StudioProject[] | null
  shown: StudioProject[]
  loadError: string | null
  hasMore: boolean
  loadingMore: boolean
  onRetry: () => void
  onLoadMore: () => void
  onOpen: (id: string) => void
  onRename: (project: StudioProject) => void
  onDelete: (project: StudioProject) => void
}) {
  return (
    <>
      {loadError ? (
        <StateView
          kind="error"
          title="项目加载失败"
          body={loadError}
          action={{ label: '重试', onClick: onRetry }}
        />
      ) : projects === null ? (
        <div className="st-grid">
          {[0, 1, 2, 3].map((i) => (
            <div key={i}>
              <div className="st-home-thumb" style={{ borderRadius: 12 }}>
                <div className="st-sk" style={{ position: 'absolute', inset: 0, borderRadius: 12 }} />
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
              onOpen={() => onOpen(p.id)}
              onRename={() => onRename(p)}
              onDelete={() => onDelete(p)}
            />
          ))}
        </div>
      )}
      {hasMore ? (
        <div style={{ textAlign: 'center', marginTop: 16 }}>
          <button type="button" className="st-btn st-btn-sm" disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore ? '加载中…' : '加载更多'}
          </button>
        </div>
      ) : null}
    </>
  )
}

function StudioTemplateGrid({ onSelect }: { onSelect: (t: (typeof TEMPLATES)[number]) => void }) {
  return (
    <>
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
            onClick={() => onSelect(t)}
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
              <span style={{ display: 'block', fontWeight: 600 }}>{t.name}</span>
              <span className="st-cap">{t.meta}</span>
            </span>
            <ArrowUpRight size={16} style={{ color: 'var(--faint)' }} />
          </button>
        ))}
      </div>
    </>
  )
}

function ProjectCardMenu({
  displayName,
  onRename,
  onDelete,
}: {
  displayName: string
  onRename: () => void
  onDelete: () => void
}) {
  return (
    <div className="absolute right-2 top-2 z-[2]">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`项目「${displayName}」更多操作`}
            title="更多操作"
            onClick={(e) => e.stopPropagation()}
            className="inline-flex size-7 items-center justify-center rounded-md border border-border/70 bg-surface/85 text-muted backdrop-blur-xs transition-colors hover:bg-surface hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11"
          >
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-36">
          <DropdownMenuItem onSelect={onRename} className="[@media(hover:none)]:min-h-11">
            <Pencil size={13} className="mr-2 text-muted" />
            重命名
          </DropdownMenuItem>
          <DropdownMenuItem destructive onSelect={onDelete} className="[@media(hover:none)]:min-h-11">
            <Trash2 size={13} className="mr-2" />
            删除项目
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
