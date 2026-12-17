import type {
  AssistantArtifactKind,
  AssistantArtifactRef,
  AssistantArtifactShelfItem,
  AssistantPreferences,
} from '@openclaude/protocol/browser'
import { CheckCheck, ChevronRight, FileCode, FileImage, FileText, Pause, ShieldCheck, Table2, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { fetchAssistantArtifacts } from '../../lib/assistantMode'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'
import { BrandMark } from '../BrandMark'
import { StatusPill } from '../ui/StatusPill'
import { preview } from './assistantTaskPresentation'

export type AssistantDrawerTab = 'tasks' | 'artifacts' | 'schedules'

type ArtifactFilterKey = 'all' | 'doc' | 'image' | 'data' | 'code'

const controlBtn =
  'oc-btn-tactile inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg px-2.5 text-meta font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [@media(hover:none)]:min-h-11'

const filterBtn =
  'oc-btn-tactile inline-flex min-h-11 min-w-11 items-center justify-center rounded-full px-1 py-0.5 text-caption font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-7 [@media(hover:none)]:min-h-11'

const ARTIFACT_FILTERS: ReadonlyArray<{ key: ArtifactFilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'doc', label: '文档' },
  { key: 'image', label: '图片' },
  { key: 'data', label: '数据' },
  { key: 'code', label: '代码' },
]

const KIND_LABELS: Readonly<Record<AssistantArtifactKind, string>> = {
  markdown: '文档',
  html: '文档',
  file: '文件',
  image: '图片',
  data: '数据',
  code: '代码',
}

function matchesArtifactFilter(kind: AssistantArtifactKind, filter: ArtifactFilterKey): boolean {
  if (filter === 'all') return true
  if (filter === 'doc') return kind === 'markdown' || kind === 'html' || kind === 'file'
  return kind === filter
}

export function formatArtifactRelativeTime(createdAt: number, nowMs = Date.now()): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - createdAt) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 7) return `${diffDay} 天前`
  const d = new Date(createdAt)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

export type AssistantDrawerHeaderProps = {
  tab: AssistantDrawerTab
  onTabChange: (next: AssistantDrawerTab) => void
  hasUnread: boolean
  markAllRead?: () => Promise<boolean>
  hasAuth: boolean
  prefsOpen: boolean
  onTogglePrefs: () => void
  onClose: () => void
  hasUnreadArtifacts: boolean
  autonomy?: AssistantPreferences['autonomy']
}

const tabs = [['tasks', '任务'], ['artifacts', '成果'], ['schedules', '日程']] as const
const modes = { careful: '谨慎', balanced: '均衡', high: '高度自主' } as const

function useExpired(expiresAt?: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!expiresAt || expiresAt <= now) return
    // A 30-day grant can outlive the browser's signed 32-bit timeout.
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [expiresAt, now])
  return Boolean(expiresAt && expiresAt <= now)
}

export function AssistantDrawerHeader({
  tab, onTabChange, hasUnread, hasUnreadArtifacts, markAllRead, hasAuth, prefsOpen,
  onTogglePrefs, onClose, autonomy,
}: AssistantDrawerHeaderProps) {
  const expired = useExpired(autonomy?.expiresAt)
  const label = !autonomy ? '助理设置' : autonomy.version === 0 ? '自主权限'
    : expired ? '授权已到期' : autonomy.paused ? '托管已暂停' : modes[autonomy.mode]
  const ModeIcon = autonomy?.paused || expired ? Pause : ShieldCheck
  return (
    <div className="shrink-0 px-3 min-[381px]:px-4">
      <div className="flex min-h-15 items-center gap-2 pt-1">
        <BrandMark className="size-7 min-[381px]:size-8" flat />
        <h2 className="min-w-0 flex-1 text-title font-semibold tracking-tight text-fg">个人助理</h2>
        {hasAuth && (
          <button
            type="button"
            data-product-control
            data-testid="assistant-prefs-toggle"
            aria-label={autonomy ? `自主权限：${label}` : '助理提醒设置'}
            aria-expanded={prefsOpen}
            className="oc-btn-tactile group inline-flex min-h-11 shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onTogglePrefs}
          >
            <span className={cn(
              'inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-meta font-medium group-hover:bg-accent-soft group-hover:text-accent',
              autonomy && autonomy.version !== 0 && !expired && !autonomy.paused ? 'bg-success-soft text-success' : 'bg-hover text-muted',
            )}>
              <ModeIcon aria-hidden size={15} />{label}
              <ChevronRight aria-hidden size={13} className={prefsOpen ? 'rotate-90' : ''} />
            </span>
          </button>
        )}
        <button type="button" data-product-control aria-label="收起面板" onClick={onClose}
          className={cn(controlBtn, '-mr-2 px-0 text-muted hover:text-fg sm:min-w-8')}>
          <X aria-hidden size={18} />
        </button>
      </div>
      <nav aria-label="个人助理" className="flex items-center gap-2 border-b border-border min-[381px]:gap-4">
        {tabs.map(([key, text]) => key === 'schedules' && !hasAuth ? null : (
          <button
            key={key}
            type="button"
            data-product-control
            data-testid={`assistant-drawer-tab-${key}`}
            aria-pressed={tab === key}
            className={cn(
              'relative inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-section outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-ring',
              tab === key ? 'font-semibold text-accent' : 'font-medium text-muted',
            )}
            onClick={() => onTabChange(key)}
          >
            {text}
            {key === 'artifacts' && hasUnreadArtifacts && (
              <StatusPill status="unread" label="有未读成果" className="absolute right-0 top-2.5" />
            )}
            {tab === key && <span aria-hidden className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent" />}
          </button>
        ))}
        {tab === 'tasks' && hasUnread && markAllRead && (
          <button
            type="button"
            data-product-control
            data-testid="assistant-mark-all-read"
            aria-label="全部已读"
            title="全部已读"
            className={cn(controlBtn, 'ml-auto gap-1 px-1.5 text-muted hover:text-accent')}
            onClick={() => void markAllRead()}
          >
            <CheckCheck aria-hidden size={17} />
            <span className="hidden min-[360px]:inline">全部已读</span>
          </button>
        )}
      </nav>
    </div>
  )
}

export type AssistantArtifactsTabProps = {
  auth: AuthSession | null
  onPreviewArtifact?: (artifact: AssistantArtifactRef) => void
}

export function AssistantArtifactsTab({ auth, onPreviewArtifact }: AssistantArtifactsTabProps) {
  const epoch = auth?.snapshot().epoch ?? null
  const [items, setItems] = useState<AssistantArtifactShelfItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(Boolean(auth))
  const [loadFailed, setLoadFailed] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [filter, setFilter] = useState<ArtifactFilterKey>('all')

  useEffect(() => {
    void epoch
    setItems([])
    setLoaded(false)
    setLoading(Boolean(auth))
    setLoadFailed(false)
    setFilter('all')
  }, [auth, epoch])

  useEffect(() => {
    void reloadNonce
    if (!auth || loaded) return
    let cancelled = false
    setLoading(true)
    setLoadFailed(false)
    void fetchAssistantArtifacts(auth)
      .then((res) => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        if (!res?.ok || !Array.isArray(res.items)) {
          setLoadFailed(true)
          setLoading(false)
          return
        }
        setItems([...res.items])
        setLoaded(true)
        setLoading(false)
      })
      .catch(() => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        setLoadFailed(true)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [auth, epoch, loaded, reloadNonce])

  const filteredItems = useMemo(
    () => items.filter((item) => matchesArtifactFilter(item.kind, filter)),
    [items, filter],
  )

  return (
    <div data-testid="assistant-artifacts-tab" className="space-y-2.5">
      <div
        data-testid="assistant-artifacts-filters"
        className="grid grid-cols-5 gap-1"
      >
        {ARTIFACT_FILTERS.map(({ key, label }) => {
          const active = filter === key
          return (
            <button
              key={key}
              type="button"
              data-product-control
              data-testid={`assistant-artifacts-filter-${key}`}
              aria-pressed={active}
              className={cn(
                filterBtn,
                active
                  ? 'bg-accent-soft text-accent'
                  : 'bg-hover/60 text-muted hover:bg-hover hover:text-fg',
              )}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          )
        })}
      </div>

      {loading && !loaded ? (
        <p className="py-2 text-meta text-muted">正在读取产出文件…</p>
      ) : loadFailed && !loaded ? (
        <div className="flex items-center justify-between gap-2 text-meta text-danger">
          <span>暂时无法读取产出列表</span>
          <button
            type="button"
            data-product-control
            data-testid="assistant-artifacts-retry"
            className={controlBtn}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            重试
          </button>
        </div>
      ) : items.length === 0 ? (
        <p data-testid="assistant-artifacts-empty" className="py-2 text-meta text-muted">
          还没有后台生成的文档或图片，安排专家产出后会收在这里
        </p>
      ) : filteredItems.length === 0 ? (
        <p data-testid="assistant-artifacts-filter-empty" className="py-2 text-meta text-muted">
          这一类暂时还没有产出
        </p>
      ) : (
        <div>
          <h3 className="pt-1 text-body font-medium text-muted">最近交付</h3>
          <ul data-testid="assistant-artifacts-list" className="divide-y divide-border/60">
            {filteredItems.map((item) => {
              const relTime = formatArtifactRelativeTime(item.createdAt)
              const Icon = item.kind === 'image' ? FileImage : item.kind === 'data' ? Table2 : item.kind === 'code' ? FileCode : FileText
              const title = preview(item.taskTitle)
              return (
                <li key={item.path}>
                  <button
                    type="button"
                    data-product-control
                    data-testid="assistant-artifact-shelf-item"
                    className="oc-btn-tactile flex min-h-11 w-full items-center gap-2.5 rounded-xl px-1 py-3 text-left outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() =>
                      onPreviewArtifact?.({
                        path: item.path,
                        name: item.name,
                        kind: item.kind,
                      })
                    }
                  >
                    <span className={cn(
                      'grid size-9 shrink-0 place-items-center rounded-xl',
                      item.kind === 'data' ? 'bg-success-soft text-success' :
                        item.kind === 'image' ? 'bg-accent-soft text-accent' : 'bg-info-soft text-info',
                    )}>
                      <Icon aria-hidden size={18} />
                    </span>
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="block truncate text-section font-medium text-fg">{item.name}</span>
                      <span className="block truncate text-meta text-muted">
                        {KIND_LABELS[item.kind]}{title && ` · ${title}`}
                      </span>
                    </span>
                    {relTime && <span className="shrink-0 text-caption tabular-nums text-muted">{relTime}</span>}
                    <ChevronRight aria-hidden size={15} className="shrink-0 text-muted" />
                  </button>
                </li>
              )
            })}
          </ul>
          <p className="mt-2 rounded-xl bg-hover/60 p-3 text-meta text-muted">
            查看成果或标为已读，不代表通过验收。
          </p>
        </div>
      )}
    </div>
  )
}
