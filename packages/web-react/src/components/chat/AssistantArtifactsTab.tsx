import type {
  AssistantArtifactKind,
  AssistantArtifactRef,
  AssistantArtifactShelfItem,
} from '@openclaude/protocol/browser'
import { CheckCheck, FileText, Settings2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { fetchAssistantArtifacts } from '../../lib/assistantMode'
import type { AuthSession } from '../../lib/types'
import { cn } from '../../lib/utils'

export type AssistantDrawerTab = 'tasks' | 'artifacts'

type ArtifactFilterKey = 'all' | 'doc' | 'image' | 'data' | 'code'

const controlBtn =
  'oc-btn-tactile inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg px-2.5 text-meta font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [@media(hover:none)]:min-h-11'

const tabBtn =
  'oc-btn-tactile inline-flex min-h-11 items-center justify-center rounded-lg px-2.5 text-meta font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-7 [@media(hover:none)]:min-h-11'

const filterBtn =
  'oc-btn-tactile inline-flex min-h-11 items-center justify-center rounded-full px-2.5 py-0.5 text-caption font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-7 [@media(hover:none)]:min-h-11'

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
}

export function AssistantDrawerHeader({
  tab,
  onTabChange,
  hasUnread,
  markAllRead,
  hasAuth,
  prefsOpen,
  onTogglePrefs,
}: AssistantDrawerHeaderProps) {
  return (
    <div className="mb-2.5 flex items-center justify-between gap-2 border-b border-border/60 pb-2">
      <div className="inline-flex items-center gap-1 rounded-lg bg-hover/60 p-0.5">
        <button
          type="button"
          data-product-control
          data-testid="assistant-drawer-tab-tasks"
          aria-pressed={tab === 'tasks'}
          className={cn(tabBtn, tab === 'tasks' ? 'bg-surface text-fg' : 'text-muted hover:text-fg')}
          onClick={() => onTabChange('tasks')}
        >
          任务
        </button>
        <button
          type="button"
          data-product-control
          data-testid="assistant-drawer-tab-artifacts"
          aria-pressed={tab === 'artifacts'}
          className={cn(
            tabBtn,
            tab === 'artifacts' ? 'bg-surface text-fg' : 'text-muted hover:text-fg',
          )}
          onClick={() => onTabChange('artifacts')}
        >
          产出
        </button>
      </div>
      <div className="flex items-center gap-1">
        {tab === 'tasks' && hasUnread && markAllRead && (
          <button
            type="button"
            data-product-control
            data-testid="assistant-mark-all-read"
            className={cn(controlBtn, 'gap-1 text-accent')}
            onClick={() => void markAllRead()}
          >
            <CheckCheck aria-hidden size={14} />
            全部已读
          </button>
        )}
        {hasAuth && (
          <button
            type="button"
            data-product-control
            data-testid="assistant-prefs-toggle"
            aria-label="助理提醒设置"
            aria-expanded={prefsOpen}
            className={cn(
              controlBtn,
              'px-2 text-muted hover:text-fg',
              prefsOpen && 'bg-hover text-fg',
            )}
            onClick={onTogglePrefs}
          >
            <Settings2 aria-hidden size={14} />
          </button>
        )}
      </div>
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
        className="flex flex-wrap items-center gap-1.5"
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
        <ul data-testid="assistant-artifacts-list" className="divide-y divide-border">
          {filteredItems.map((item) => {
            const relTime = formatArtifactRelativeTime(item.createdAt)
            return (
              <li key={item.path} className="py-2 first:pt-0 last:pb-0">
                <button
                  type="button"
                  data-product-control
                  data-testid="assistant-artifact-shelf-item"
                  className="oc-btn-tactile flex w-full items-start gap-2 rounded-xl px-2 py-1.5 text-left outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() =>
                    onPreviewArtifact?.({
                      path: item.path,
                      name: item.name,
                      kind: item.kind,
                    })
                  }
                >
                  <FileText aria-hidden size={14} className="mt-0.5 shrink-0 text-accent" />
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-meta font-medium text-fg">
                        {item.name}
                      </span>
                      <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted">
                        {KIND_LABELS[item.kind]}
                      </span>
                    </span>
                    <span className="flex items-center justify-between gap-2 text-caption text-muted">
                      <span className="min-w-0 truncate">
                        {item.taskTitle.trim() || '后台任务'}
                      </span>
                      {relTime && <span className="shrink-0 tabular-nums">{relTime}</span>}
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
