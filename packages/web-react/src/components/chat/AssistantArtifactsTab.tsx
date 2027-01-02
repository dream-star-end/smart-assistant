import type {
  AssistantArtifactKind,
  AssistantArtifactRef,
  AssistantArtifactShelfItem,
  AssistantPreferences,
} from '@openclaude/protocol/browser'
import { CheckCheck, ChevronRight, FileCode, FileImage, FileText, Network, Pause, RefreshCw, ShieldCheck, Table2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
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
  onOpenCluster?: () => void
  onClose: () => void
  hasUnreadArtifacts: boolean
  hasUnreadCluster?: boolean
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
  tab, onTabChange, hasUnread, hasUnreadArtifacts, hasUnreadCluster, markAllRead, hasAuth, prefsOpen,
  onTogglePrefs, onOpenCluster, onClose, autonomy,
}: AssistantDrawerHeaderProps) {
  const clusterLabel = hasUnreadCluster ? '打开常驻集群，有未读岗位直报' : '打开常驻集群'
  const expired = useExpired(autonomy?.expiresAt)
  const label = !autonomy ? '助理设置' : autonomy.version === 0 ? '自主权限'
    : expired ? '授权已到期' : autonomy.paused ? '托管已暂停' : modes[autonomy.mode]
  const ModeIcon = autonomy?.paused || expired ? Pause : ShieldCheck
  return (
    <div className="shrink-0 px-3 min-[381px]:px-4">
      <div className="flex min-h-15 items-center gap-2 pt-1">
        <BrandMark className="size-7 min-[381px]:size-8" flat />
        <h2 className="min-w-0 flex-1 text-title font-semibold tracking-tight text-fg">个人助理</h2>
        {onOpenCluster && (
          <button
            type="button"
            data-product-control
            data-testid="assistant-cluster-open"
            aria-label={clusterLabel}
            title={clusterLabel}
            onClick={onOpenCluster}
            className="oc-btn-tactile group inline-flex min-h-11 shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="relative inline-flex items-center gap-1 rounded-full bg-hover px-2.5 py-1.5 text-meta font-medium text-muted transition-colors group-hover:bg-accent-soft group-hover:text-accent">
              <Network aria-hidden size={14} />
              <span>集群</span>
              {hasUnreadCluster && <StatusPill status="unread" decorative className="absolute right-0 top-0" />}
            </span>
          </button>
        )}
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

type Page = {
  items: AssistantArtifactShelfItem[]
  nextCursor?: string
  partial: boolean
}
type Request = { key: ArtifactFilterKey; cursor?: string }

// Desk is keyed by auth identity + epoch. Keep the cache in this drawer only.
function useArtifactPages(auth: AuthSession | null) {
  const epoch = auth?.snapshot().epoch
  const [pages, setPages] = useState<Partial<Record<ArtifactFilterKey, Page>>>({})
  const [filter, setFilter] = useState<ArtifactFilterKey>('all')
  const [request, setRequest] = useState<Request | null>(auth ? { key: 'all' } : null)
  const [failed, setFailed] = useState<Request | null>(null)

  useEffect(() => {
    if (!auth || !request) return
    const { key, cursor } = request
    let cancelled = false
    void fetchAssistantArtifacts(auth, { kind: key === 'all' ? undefined : key, cursor })
      .then((res) => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        if (!res?.ok || !Array.isArray(res.items) || (cursor && res.nextCursor === cursor)) {
          throw new Error('Invalid artifact page')
        }
        setPages(previous => {
          const rows = new Map<string, AssistantArtifactShelfItem>()
          if (cursor) for (const entry of previous[key]?.items ?? []) rows.set(entry.path, entry)
          // An older callback may reference a newer file. Keep the newest metadata.
          for (const entry of res.items) {
            if (!rows.has(entry.path) && matchesArtifactFilter(entry.kind, key)) rows.set(entry.path, entry)
          }
          const page: Page = {
            items: [...rows.values()],
            nextCursor: res.nextCursor,
            partial: Boolean(res.nextCursor) || res.total > res.items.length,
          }
          return { ...previous, [key]: page }
        })
        setRequest(null)
      })
      .catch(() => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        setFailed(request)
        setRequest(null)
      })
    return () => {
      cancelled = true
    }
  }, [auth, epoch, request])

  const complete = pages.all && !pages.all.partial ? pages.all : undefined
  const page = pages[filter] ?? complete
  const load = (next: Request | null) => {
    setFailed(null)
    setRequest(next)
  }
  const select = (key: ArtifactFilterKey) => {
    if (key === filter || !auth) return
    setFilter(key)
    load(pages[key] || complete ? null : { key })
  }
  const refresh = () => {
    setPages(page ? { [filter]: page } : {})
    load({ key: filter })
  }
  return { filter, select, page, load, refresh, failed, loading: Boolean(request) }
}

export function AssistantArtifactsTab({ auth, onPreviewArtifact }: AssistantArtifactsTabProps) {
  const { filter, select, page, load, refresh, failed, loading } = useArtifactPages(auth)
  const items = page?.items.filter(item => matchesArtifactFilter(item.kind, filter)) ?? []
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
              onClick={() => select(key)}
            >
              {label}
            </button>
          )
        })}
      </div>

      <div className="flex items-center justify-between gap-2 text-meta text-muted">
        <h3 aria-live="polite" className="font-medium">
          {loading ? '正在读取成果…' : items.length ? `最近交付 · 已显示 ${items.length} 项` : '最近交付'}
        </h3>
        {auth && (
          <button type="button" data-product-control aria-label="刷新成果" disabled={loading}
            className={cn(controlBtn, 'px-0 hover:text-fg sm:min-w-8')} onClick={refresh}>
            <RefreshCw aria-hidden size={15} />
          </button>
        )}
      </div>
      {!loading && !failed && items.length === 0 && (
        <p data-testid={filter === 'all' ? 'assistant-artifacts-empty' : 'assistant-artifacts-filter-empty'}
          className="py-2 text-meta text-muted">
          {page?.partial ? '这批记录中没有匹配的成果。' : filter === 'all'
            ? '还没有后台生成的文档或图片，安排专家产出后会收在这里'
            : '这一类暂时还没有产出'}
        </p>
      )}
      {items.length > 0 && (
          <ul data-testid="assistant-artifacts-list" className="divide-y divide-border/60">
            {items.map((item) => {
              const relTime = formatArtifactRelativeTime(item.createdAt)
              const name = Array.from(item.name)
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
                      <span title={item.name} className="flex text-section font-medium text-fg">
                        <span className="truncate">{name.slice(0, -9).join('')}</span>
                        <span className="shrink-0">{name.slice(-9).join('')}</span>
                      </span>
                      <span className="flex items-center gap-2 text-meta text-muted">
                        <span className="truncate">{KIND_LABELS[item.kind]}{title && ` · ${title}`}</span>
                        {relTime && <span className="ml-auto shrink-0 text-caption tabular-nums">{relTime}</span>}
                      </span>
                    </span>
                    <ChevronRight aria-hidden size={15} className="shrink-0 text-muted" />
                  </button>
                </li>
              )
            })}
          </ul>
      )}
      {failed ? (
        <div role="status" className="flex items-center justify-between gap-2 text-meta text-muted">
          <span>{failed.cursor ? '暂时无法读取更早成果' : '成果暂时无法同步'}</span>
          <button type="button" data-product-control data-testid="assistant-artifacts-retry"
            className={cn(controlBtn, 'text-accent')} onClick={() => load(failed)}>重试</button>
        </div>
      ) : page?.nextCursor ? (
        <button type="button" data-product-control data-testid="assistant-artifacts-more" disabled={loading}
          className={cn(controlBtn, 'w-full text-accent')} onClick={() => load({ key: filter, cursor: page.nextCursor })}>
          {loading ? '正在读取…' : '查看更早的成果'}
        </button>
      ) : page?.partial ? (
        <p className="text-meta text-muted">当前仅显示部分成果，可按类别查找。</p>
      ) : null}
      {items.length > 0 && <p className="py-2 text-meta text-muted">查看成果或标为已读，不代表通过验收。</p>}
    </div>
  )
}
