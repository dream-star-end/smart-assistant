import type { AssistantPreferences } from '@openclaude/protocol/browser'
import { ChevronRight } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { PendingDecisionsHubHandle } from '../../hooks/usePendingDecisionsHub'
import { fetchAssistantPreferences } from '../../lib/assistantMode'
import { LazyBoundary } from '../ChunkErrorBoundary'
import { createRetryableLazy } from '../ui/retryableLazy'
import {
  AssistantArtifactsTab,
  AssistantDrawerHeader,
  type AssistantDrawerTab,
} from './AssistantArtifactsTab'
import { AssistantDecisionQueue } from './AssistantDecisionQueue'
import { projectDecisionState } from './assistantDecisionRouting'
import { AssistantHistory } from './AssistantHistory'
import type { CapsuleProps } from './AssistantStatusCapsule'
import { AssistantTaskRow, TASK_ROW_CONTROL_CLASS } from './AssistantTaskRow'
import { isRunningTask, isUnreadTerminal } from './assistantTaskPresentation'

const Office = createRetryableLazy(() => import('./AssistantOfficePanel'))
const Preferences = createRetryableLazy(async () => ({
  default: (await import('./AssistantPreferencesPanel')).AssistantPreferencesPanel,
}))
const Schedules = createRetryableLazy(async () => ({
  default: (await import('./AssistantSchedulesSection')).AssistantSchedulesSection,
}))

type DeskProps = CapsuleProps & {
  now: number
  hasUnread: boolean
  onClose: () => void
  projectHub: PendingDecisionsHubHandle
}

const panelClass =
  'min-h-0 overflow-y-auto overscroll-contain px-3 py-3 [overflow-wrap:anywhere] [scrollbar-width:thin] min-[381px]:px-4'

export default function AssistantDeskPanel(props: DeskProps) {
  const { auth } = props
  // Replacing the session can also reset its epoch. Never reuse open tasks or drafts.
  const [owner, setOwner] = useState({ auth, generation: 0 })
  if (owner.auth !== auth) {
    setOwner({ auth, generation: owner.generation + 1 })
    return null
  }
  return <Desk key={`${owner.generation}:${auth?.snapshot().epoch}`} {...props} />
}

const loading = <p className="py-3 text-meta text-muted">正在读取…</p>

function Desk(props: DeskProps) {
  const { auth, hasUnread, markAllRead, onClose, onPreviewArtifact, onOpenCluster } = props
  const [tab, setTab] = useState<AssistantDrawerTab>('tasks')
  const [visited, setVisited] = useState<Partial<Record<AssistantDrawerTab, boolean>>>({})
  const [prefsOpen, setPrefsOpen] = useState(false)
  const [prefs, setPrefs] = useState<AssistantPreferences | null>()
  const settings = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // The sticky header can be activated while the list is scrolled into history.
    if (prefsOpen) settings.current?.focus()
  }, [prefsOpen])
  const epoch = auth?.snapshot().epoch
  useEffect(() => {
    if (!auth) return
    let disposed = false
    const apply = (next: AssistantPreferences | null) => {
      if (!disposed && auth.snapshot().epoch === epoch) setPrefs(next)
    }
    void fetchAssistantPreferences(auth).then(
      (res) => apply(res?.ok ? (res.preferences ?? null) : null),
      () => apply(null),
    )
    return () => {
      disposed = true
    }
  }, [auth, epoch])

  const changeTab = (next: AssistantDrawerTab) => {
    setPrefsOpen(false)
    setVisited((previous) => previous[next] ? previous : { ...previous, [next]: true })
    setTab(next)
  }

  return (
    <>
      <AssistantDrawerHeader
        tab={tab}
        onTabChange={changeTab}
        hasUnread={hasUnread}
        // The inflight feed is owner-scoped and paged. Indicate presence, never an inferred total.
        hasUnreadCluster={props.items.some(
          (item) => item.unread === true && /^cluster-notify-[a-zA-Z0-9_-]+-direct_(?:[a-f0-9]{2})+$/.test(item.jobId ?? ''),
        )}
        hasUnreadArtifacts={props.items.some(
          (item) =>
            Boolean(item.artifacts?.length) && isUnreadTerminal(item, props.unreadCompletedCount),
        )}
        markAllRead={markAllRead}
        hasAuth={Boolean(auth)}
        autonomy={prefs?.autonomy}
        prefsOpen={prefsOpen}
        onTogglePrefs={() => setPrefsOpen(!prefsOpen)}
        onOpenCluster={
          onOpenCluster
            ? () => {
                onClose()
                onOpenCluster()
              }
            : undefined
        }
        onClose={onClose}
      />
      {/* Independent scroll containers retain native scroll position, selection and drafts.
          The existing auth/epoch key discards the entire set on identity changes. */}
      {prefsOpen && auth && (
        <div ref={settings} tabIndex={-1} className={panelClass}>
          <LazyBoundary fallback={loading}>
            {prefs === undefined ? (
              loading
            ) : (
              <Preferences auth={auth} cachedPrefs={prefs} onPrefsChange={setPrefs} />
            )}
          </LazyBoundary>
        </div>
      )}
      <div hidden={prefsOpen || tab !== 'tasks'} className={panelClass} data-testid="assistant-task-pane">
        <Tasks {...props} onArtifacts={() => changeTab('artifacts')} />
      </div>
      {visited.artifacts && (
        <div hidden={prefsOpen || tab !== 'artifacts'} className={panelClass}>
          <AssistantArtifactsTab auth={auth ?? null} onPreviewArtifact={onPreviewArtifact} />
        </div>
      )}
      {visited.schedules && auth && (
        <div hidden={prefsOpen || tab !== 'schedules'} className={panelClass}>
          <LazyBoundary fallback={loading}>
            <Schedules auth={auth} />
          </LazyBoundary>
        </div>
      )}
    </>
  )
}

function Tasks({
  auth,
  projectHub,
  items,
  health,
  refresh,
  unreadCompletedCount,
  now,
  onArtifacts,
  onView,
  onPreviewArtifact,
  cancelWorker,
  resolveConfirmation,
  retryWorker,
  steerWorker,
  markRead,
}: DeskProps & { onArtifacts: () => void }) {
  const projects = projectDecisionState(projectHub.snapshot)
  const showEmpty = items.length === 0 && (!auth ||
    (projectHub.snapshot.hasLoaded && !projects.rows.length && !projects.unavailable))
  const groups = [
    {
      heading: '需要你决定',
      key: 'attention',
      rows: items.filter((i) => i.state === 'needs_user'),
    },
    { heading: '正在处理', key: 'active', rows: items.filter(isRunningTask) },
    {
      heading: '未完成',
      key: 'incomplete',
      rows: items.filter((i) => i.state === 'failed' || i.state === 'cancelled'),
    },
    { heading: '最近完成', key: 'completed', rows: items.filter((i) => i.state === 'completed') },
  ]
  return (
    <div className="space-y-3">
      {health === 'degraded' ? (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-hover/60 px-2.5 py-1.5 text-meta text-muted">
          正在同步任务进展
          <button
            type="button"
            data-product-control
            className={TASK_ROW_CONTROL_CLASS}
            onClick={refresh}
          >
            刷新
          </button>
        </div>
      ) : (
        showEmpty && (
          <p className="py-5 text-center text-body text-muted">暂无进行中的任务</p>
        )
      )}
      {auth && <AssistantDecisionQueue auth={auth} sharedHub={projectHub} />}
      {groups.map(
        ({ heading, key, rows }) =>
          rows.length > 0 && (
            <section key={key} data-testid={`assistant-group-${key}`} aria-label={heading}>
              <div className="flex min-h-7 items-center gap-1.5 text-body font-medium text-muted">
                <h3>{heading}</h3>
                <span className="min-w-5 rounded-md bg-hover px-1 text-center text-caption tabular-nums leading-5">
                  {rows.length}
                </span>
                {key === 'completed' && auth && (
                  <button
                    type="button"
                    data-product-control
                    onClick={onArtifacts}
                    className={`${TASK_ROW_CONTROL_CLASS} ml-auto gap-0.5 text-accent`}
                  >
                    全部成果 <ChevronRight aria-hidden size={14} />
                  </button>
                )}
              </div>
              <ul
                className={key === 'attention' ? 'mt-1.5 space-y-2' : 'divide-y divide-border/60'}
              >
                {rows.map((item) => (
                  <AssistantTaskRow
                    key={item.id}
                    auth={auth}
                    item={item}
                    now={now}
                    unread={isUnreadTerminal(item, unreadCompletedCount)}
                    onView={onView}
                    onPreviewArtifact={onPreviewArtifact}
                    cancelWorker={cancelWorker}
                    resolveConfirmation={resolveConfirmation}
                    retryWorker={retryWorker}
                    steerWorker={steerWorker}
                    markRead={markRead}
                  />
                ))}
              </ul>
            </section>
          ),
      )}
      {auth && (
        <div className="border-t border-border/70 pt-2">
          <LazyBoundary fallback={null}>
            <Office auth={auth} />
          </LazyBoundary>
          <AssistantHistory auth={auth} />
        </div>
      )}
    </div>
  )
}
