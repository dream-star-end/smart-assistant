/**
 * 时间线低频重卡片(TeamPanel 多智能体协作面板、GeneratingPlaceholderCard 本地生图占位卡、
 * PermissionCard / PermissionPromptHost 权限审批卡与弹窗宿主)
 * 只在对应场景下渲染,移出首屏同步入口闭包(first-screen-budget,见 vite.config.ts)。
 *
 * 同 lazyToolBody.tsx:
 * - 首屏空闲时预取,正常进入会话后早已就绪;
 * - 模块就绪后 lazy 工厂返回同步 thenable,React 当场解析、不挂起、不闪 fallback;
 * - 需要同步断言的测试文件通过 loadBeforeAll(preloadTimelineCards) 预热。
 */
import { Component, lazy, Suspense, type ComponentProps, type ReactNode } from 'react'
import { ToolCardSlot } from '../../hooks/sharedRenderers'
import { domainViews, domainViewsRegistered, type DomainViewLoaders } from '../../hooks/domainViews'
import { createRetryableLazy } from '../ui/retryableLazy'
import { readNetworkInformation, shouldPrefetchCenters } from '../../lib/prefetchPolicy'

type AgentGroupModule = Awaited<ReturnType<DomainViewLoaders["agentGroup"]>>
type AgentGroupCardProps = ComponentProps<AgentGroupModule['AgentGroupCard']>
type DelegateProcessListModule = Awaited<ReturnType<DomainViewLoaders["processList"]>>
type DelegateProcessListProps = ComponentProps<DelegateProcessListModule['DelegateProcessList']>
type TeamPanelModule = Awaited<ReturnType<DomainViewLoaders["team"]>>
type TeamPanelProps = ComponentProps<TeamPanelModule['TeamPanel']>
type GeneratingPlaceholderModule = typeof import('./GeneratingPlaceholderCard')
type GeneratingPlaceholderProps = ComponentProps<
  GeneratingPlaceholderModule['GeneratingPlaceholderCard']
>
type PermissionCardModule = typeof import('./PermissionCard')
type PermissionCardProps = ComponentProps<PermissionCardModule['PermissionCard']>
type PermissionPromptHostProps = ComponentProps<PermissionCardModule['PermissionPromptHost']>
type PinnedDelegateModule = Awaited<ReturnType<DomainViewLoaders["delegates"]>>
type PinnedDelegateProps = ComponentProps<PinnedDelegateModule['PinnedDelegateTracker']>
type PinnedTaskModule = Awaited<ReturnType<DomainViewLoaders["tasks"]>>
type PinnedTaskProps = ComponentProps<PinnedTaskModule['PinnedTaskTracker']>
type PinnedGoalModule = typeof import('./PinnedGoalBar')
type PinnedGoalProps = ComponentProps<PinnedGoalModule['PinnedGoalBar']>
type QueuedSendModule = typeof import('./QueuedSendList')
type QueuedSendProps = ComponentProps<QueuedSendModule['QueuedSendList']>
type TapeRecordCardsModule = typeof import('./messageRenderer/TapeRecordCards')
type DeferredTapeRecordCardProps = ComponentProps<TapeRecordCardsModule['DeferredTapeRecordCard']>
type ExactTapeRecordDisclosureProps = ComponentProps<
  TapeRecordCardsModule['ExactTapeRecordDisclosure']
>
type RuntimeEventCardProps = ComponentProps<TapeRecordCardsModule['RuntimeEventCard']>
export type PermissionCardLoader = () => Promise<PermissionCardModule>

const defaultPermissionCardLoader: PermissionCardLoader = () => import('./PermissionCard')
let permissionCardLoader: PermissionCardLoader = defaultPermissionCardLoader

let loadedAgentGroup: AgentGroupModule | null = null
let pendingAgentGroup: Promise<AgentGroupModule> | null = null

let loadedDelegateProcessList: DelegateProcessListModule | null = null
let pendingDelegateProcessList: Promise<DelegateProcessListModule> | null = null

let loadedTeam: TeamPanelModule | null = null
let pendingTeam: Promise<TeamPanelModule> | null = null

let loadedPlaceholder: GeneratingPlaceholderModule | null = null
let pendingPlaceholder: Promise<GeneratingPlaceholderModule> | null = null

let loadedPermission: PermissionCardModule | null = null
let pendingPermission: Promise<PermissionCardModule> | null = null

function makeLazyPermissionCard() {
  return lazy(() => {
    const ready = loadedPermission
    if (ready) {
      const sync = {
        // biome-ignore lint/suspicious/noThenProperty: synchronous thenable for React.lazy once preloaded
        then(resolve: (value: { default: PermissionCardModule['PermissionCard'] }) => void) {
          resolve({ default: ready.PermissionCard })
        },
      }
      return sync as unknown as Promise<{ default: PermissionCardModule['PermissionCard'] }>
    }
    return preloadPermissionCard().then((module) => ({ default: module.PermissionCard }))
  })
}

function makeLazyPermissionPromptHost() {
  return lazy(() => {
    const ready = loadedPermission
    if (ready) {
      const sync = {
        // biome-ignore lint/suspicious/noThenProperty: synchronous thenable for React.lazy once preloaded
        then(resolve: (value: { default: PermissionCardModule['PermissionPromptHost'] }) => void) {
          resolve({ default: ready.PermissionPromptHost })
        },
      }
      return sync as unknown as Promise<{ default: PermissionCardModule['PermissionPromptHost'] }>
    }
    return preloadPermissionCard().then((module) => ({ default: module.PermissionPromptHost }))
  })
}

let LazyPermissionCard = makeLazyPermissionCard()
let LazyPermissionPromptHost = makeLazyPermissionPromptHost()

function rebuildFailedPermissionLazy(): void {
  if (!loadedPermission) {
    LazyPermissionCard = makeLazyPermissionCard()
    LazyPermissionPromptHost = makeLazyPermissionPromptHost()
  }
}

export function _setPermissionCardLoaderForTest(loader?: PermissionCardLoader | null): void {
  permissionCardLoader = loader ?? defaultPermissionCardLoader
  loadedPermission = null
  pendingPermission = null
  LazyPermissionCard = makeLazyPermissionCard()
  LazyPermissionPromptHost = makeLazyPermissionPromptHost()
}

export function preloadAgentGroupCard(): Promise<AgentGroupModule> {
  if (!pendingAgentGroup) {
    pendingAgentGroup = domainViews().agentGroup().then(
      (module) => {
        loadedAgentGroup = module
        return module
      },
      (error: unknown) => {
        pendingAgentGroup = null
        throw error
      },
    )
  }
  return pendingAgentGroup
}

export function preloadDelegateProcessList(): Promise<DelegateProcessListModule> {
  if (!pendingDelegateProcessList) {
    pendingDelegateProcessList = domainViews().processList().then(
      (module) => {
        loadedDelegateProcessList = module
        return module
      },
      (error: unknown) => {
        pendingDelegateProcessList = null
        throw error
      },
    )
  }
  return pendingDelegateProcessList
}

export function preloadTeamPanel(): Promise<TeamPanelModule> {
  if (!pendingTeam) {
    pendingTeam = domainViews().team().then(
      (module) => {
        loadedTeam = module
        return module
      },
      (error: unknown) => {
        pendingTeam = null
        throw error
      },
    )
  }
  return pendingTeam
}

export function preloadGeneratingPlaceholderCard(): Promise<GeneratingPlaceholderModule> {
  if (!pendingPlaceholder) {
    pendingPlaceholder = import('./GeneratingPlaceholderCard').then(
      (module) => {
        loadedPlaceholder = module
        return module
      },
      (error: unknown) => {
        pendingPlaceholder = null
        throw error
      },
    )
  }
  return pendingPlaceholder
}

export function preloadPermissionCard(): Promise<PermissionCardModule> {
  if (!pendingPermission) {
    pendingPermission = permissionCardLoader().then(
      (module) => {
        loadedPermission = module
        return module
      },
      (error: unknown) => {
        pendingPermission = null
        LazyPermissionCard = makeLazyPermissionCard()
        LazyPermissionPromptHost = makeLazyPermissionPromptHost()
        throw error
      },
    )
  }
  return pendingPermission
}

export function preloadTimelineCards(): Promise<unknown> {
  return Promise.all([
    preloadAgentGroupCard(),
    preloadDelegateProcessList(),
    ToolCardSlot.preload(),
    preloadTeamPanel(),
    preloadGeneratingPlaceholderCard(),
    preloadPermissionCard(),
    preloadTapeRecordCards(),
  ])
}

/** 动态读取模块命名空间上的 AgentGroupCard，确保预热后 vi.spyOn(AgentGroupMod, 'AgentGroupCard') 仍能命中。 */
function AgentGroupCardProxy(props: AgentGroupCardProps) {
  const Comp = loadedAgentGroup!.AgentGroupCard
  return <Comp {...props} />
}

function makeLazyAgentGroupCard() {
  return lazy(() => {
    if (loadedAgentGroup) {
      const sync = {
        // biome-ignore lint/suspicious/noThenProperty: synchronous thenable for React.lazy once preloaded
        then(resolve: (value: { default: typeof AgentGroupCardProxy }) => void) {
          resolve({ default: AgentGroupCardProxy })
        },
      }
      return sync as unknown as Promise<{ default: typeof AgentGroupCardProxy }>
    }
    return preloadAgentGroupCard().then(() => ({ default: AgentGroupCardProxy }))
  })
}

function makeLazyDelegateProcessList() {
  return lazy(() => {
    const ready = loadedDelegateProcessList
    if (ready) {
      const sync = {
        // biome-ignore lint/suspicious/noThenProperty: synchronous thenable for React.lazy once preloaded
        then(resolve: (value: { default: DelegateProcessListModule['DelegateProcessList'] }) => void) {
          resolve({ default: ready.DelegateProcessList })
        },
      }
      return sync as unknown as Promise<{ default: DelegateProcessListModule['DelegateProcessList'] }>
    }
    return preloadDelegateProcessList().then((module) => ({ default: module.DelegateProcessList }))
  })
}

function makeLazyTeamPanel() {
  return lazy(() => {
    const ready = loadedTeam
    if (ready) {
      const sync = {
        // biome-ignore lint/suspicious/noThenProperty: synchronous thenable for React.lazy once preloaded
        then(resolve: (value: { default: TeamPanelModule['TeamPanel'] }) => void) {
          resolve({ default: ready.TeamPanel })
        },
      }
      return sync as unknown as Promise<{ default: TeamPanelModule['TeamPanel'] }>
    }
    return preloadTeamPanel().then((module) => ({ default: module.TeamPanel }))
  })
}

function makeLazyGeneratingPlaceholderCard() {
  return lazy(() => {
    const ready = loadedPlaceholder
    if (ready) {
      const sync = {
        // biome-ignore lint/suspicious/noThenProperty: synchronous thenable for React.lazy once preloaded
        then(
          resolve: (value: {
            default: GeneratingPlaceholderModule['GeneratingPlaceholderCard']
          }) => void,
        ) {
          resolve({ default: ready.GeneratingPlaceholderCard })
        },
      }
      return sync as unknown as Promise<{
        default: GeneratingPlaceholderModule['GeneratingPlaceholderCard']
      }>
    }
    return preloadGeneratingPlaceholderCard().then((module) => ({
      default: module.GeneratingPlaceholderCard,
    }))
  })
}

let LazyAgentGroupCard = makeLazyAgentGroupCard()
let LazyDelegateProcessList = makeLazyDelegateProcessList()
let LazyTeamPanel = makeLazyTeamPanel()
let LazyGeneratingPlaceholderCard = makeLazyGeneratingPlaceholderCard()

class InlineTimelineErrorBoundary extends Component<
  { label: string; compact?: boolean; onRebuild?: () => void; renderChildren: () => ReactNode },
  { error: unknown }
> {
  state: { error: unknown } = { error: null }
  static getDerivedStateFromError(error: unknown) {
    return { error }
  }
  private handleRetry = () => {
    this.props.onRebuild?.()
    this.setState({ error: null })
  }
  render() {
    if (this.state.error !== null) {
      return (
        <div
          role="alert"
          className={
            this.props.compact
              ? 'mx-auto flex max-w-3xl items-center justify-between gap-2 px-5 py-1.5 text-caption text-muted'
              : 'flex items-center justify-between gap-2 rounded-md border border-border bg-surface px-3 py-2 text-meta text-muted'
          }
        >
          <span>{this.props.label}</span>
          <button
            type="button"
            onClick={this.handleRetry}
            className="shrink-0 rounded-full bg-hover px-2.5 py-1 text-caption text-fg hover:bg-border/60 [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
          >
            重试
          </button>
        </div>
      )
    }
    return this.props.renderChildren()
  }
}

class PermissionLazyErrorBoundary extends Component<
  { renderChildren: () => ReactNode; compact?: boolean; resetKey?: string },
  { error: unknown }
> {
  state: { error: unknown } = { error: null }

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error }
  }

  componentDidUpdate(prevProps: {
    renderChildren: () => ReactNode
    compact?: boolean
    resetKey?: string
  }): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error !== null) {
      rebuildFailedPermissionLazy()
      this.setState({ error: null })
    }
  }

  private handleRetry = () => {
    rebuildFailedPermissionLazy()
    this.setState({ error: null })
  }

  render() {
    if (this.state.error !== null) {
      return (
        <div
          role="alert"
          data-testid="permission-lazy-error"
          className={
            this.props.compact
              ? 'mx-auto flex max-w-3xl items-center justify-between gap-2 px-5 py-1.5 text-caption text-muted'
              : 'flex items-center justify-between gap-2 rounded-md border border-border bg-surface px-3 py-2 text-meta text-muted'
          }
        >
          <span>{this.props.compact ? '审批弹窗加载失败' : '权限卡片加载失败'}</span>
          <button
            type="button"
            onClick={this.handleRetry}
            className="shrink-0 rounded-full bg-hover px-2.5 py-1 text-caption text-fg hover:bg-border/60 [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
          >
            重试
          </button>
        </div>
      )
    }
    return this.props.renderChildren()
  }
}

function prefetchWhenIdle(): void {
  if (!domainViewsRegistered()) return;
  if (!shouldPrefetchCenters(readNetworkInformation())) return
  preloadTimelineCards().catch(() => {})
}

if (typeof window !== 'undefined') {
  const idle = (window as Window & { requestIdleCallback?: (cb: () => void) => number })
    .requestIdleCallback
  if (idle) idle(prefetchWhenIdle)
  else window.setTimeout(prefetchWhenIdle, 1500)
}

export function AgentGroupCard(props: AgentGroupCardProps) {
  return (
    <InlineTimelineErrorBoundary
      label="协作卡片加载失败"
      onRebuild={() => { if (!loadedAgentGroup) LazyAgentGroupCard = makeLazyAgentGroupCard() }}
      renderChildren={() => (
        <Suspense fallback={<div className="py-1 text-caption text-faint">加载中…</div>}>
          <LazyAgentGroupCard {...props} />
        </Suspense>
      )}
    />
  )
}

export function DelegateProcessListLazy(props: DelegateProcessListProps) {
  return (
    <InlineTimelineErrorBoundary
      label="子过程详情加载失败"
      onRebuild={() => { if (!loadedDelegateProcessList) LazyDelegateProcessList = makeLazyDelegateProcessList() }}
      renderChildren={() => (
        <Suspense fallback={<div className="px-3.5 py-2 text-caption text-faint">加载中…</div>}>
          <LazyDelegateProcessList {...props} />
        </Suspense>
      )}
    />
  )
}

export function TeamPanel(props: TeamPanelProps) {
  return (
    <InlineTimelineErrorBoundary
      label="团队面板加载失败"
      onRebuild={() => { if (!loadedTeam) LazyTeamPanel = makeLazyTeamPanel() }}
      renderChildren={() => (
        <Suspense fallback={<div className="py-1 text-caption text-faint">加载中…</div>}>
          <LazyTeamPanel {...props} />
        </Suspense>
      )}
    />
  )
}

export function GeneratingPlaceholderCard(props: GeneratingPlaceholderProps) {
  return (
    <InlineTimelineErrorBoundary
      compact
      label="生成状态卡片加载失败"
      onRebuild={() => { if (!loadedPlaceholder) LazyGeneratingPlaceholderCard = makeLazyGeneratingPlaceholderCard() }}
      renderChildren={() => (
        <Suspense fallback={null}>
          <LazyGeneratingPlaceholderCard {...props} />
        </Suspense>
      )}
    />
  )
}

export function PermissionCard(props: PermissionCardProps) {
  return (
    <PermissionLazyErrorBoundary
      resetKey={props.msg.requestId ?? props.msg.id}
      renderChildren={() => (
        <Suspense fallback={<div className="py-1 text-caption text-faint">加载中…</div>}>
          <LazyPermissionCard {...props} />
        </Suspense>
      )}
    />
  )
}

export function PermissionPromptHost(props: PermissionPromptHostProps) {
  return (
    <PermissionLazyErrorBoundary
      compact
      resetKey={props.sessionId}
      renderChildren={() => (
        <Suspense fallback={null}>
          <LazyPermissionPromptHost {...props} />
        </Suspense>
      )}
    />
  )
}

export {
  PinnedSwarmDock,
  preloadSwarmViews,
  SwarmBoardDrawer,
  SwarmInlineCard,
  SwarmPlaybookPopoverLazy,
} from '../../hooks/lazySwarmViews'

// ── PinnedDelegateTracker & TapeRecordCards: single shared lazy chunks ──
const LazyPinnedDelegateTracker = createRetryableLazy(() =>
  domainViews().delegates().then((m) => ({ default: m.PinnedDelegateTracker })),
)
const LazyPinnedTaskTracker = createRetryableLazy(() =>
  domainViews().tasks().then((m) => ({ default: m.PinnedTaskTracker })),
)
const LazyPinnedGoalBar = createRetryableLazy(() =>
  import('./PinnedGoalBar').then((m) => ({ default: m.PinnedGoalBar })),
)
const LazyQueuedSendList = createRetryableLazy(() =>
  import('./QueuedSendList').then((m) => ({ default: m.QueuedSendList })),
)
const LazyDeferredTapeRecordCard = createRetryableLazy(() =>
  import('./messageRenderer/TapeRecordCards').then((m) => ({ default: m.DeferredTapeRecordCard })),
)
const LazyExactTapeRecordDisclosure = createRetryableLazy(() =>
  import('./messageRenderer/TapeRecordCards').then((m) => ({
    default: m.ExactTapeRecordDisclosure,
  })),
)
const LazyRuntimeEventCard = createRetryableLazy(() =>
  import('./messageRenderer/TapeRecordCards').then((m) => ({ default: m.RuntimeEventCard })),
)

export function preloadTapeRecordCards(): Promise<unknown> {
  return Promise.all([
    LazyDeferredTapeRecordCard.preload(),
    LazyExactTapeRecordDisclosure.preload(),
    LazyRuntimeEventCard.preload(),
  ])
}

export function PinnedDelegateTrackerLazy(props: PinnedDelegateProps) {
  if (props.items.length === 0) return null
  return (
    <InlineTimelineErrorBoundary
      compact
      label="协作进度条加载失败"
      renderChildren={() => (
        <Suspense fallback={null}>
          <LazyPinnedDelegateTracker {...props} />
        </Suspense>
      )}
    />
  )
}

export function PinnedTaskTrackerLazy(props: PinnedTaskProps) {
  if (props.todos.length === 0) return null
  return (
    <InlineTimelineErrorBoundary
      compact
      label="任务进度条加载失败"
      renderChildren={() => (
        <Suspense fallback={null}>
          <LazyPinnedTaskTracker {...props} />
        </Suspense>
      )}
    />
  )
}

export function PinnedGoalBarLazy(props: PinnedGoalProps) {
  if (!props.messages.some((m) => m?.role === 'goal' && m.cleared !== true)) return null
  return (
    <InlineTimelineErrorBoundary
      compact
      label="会话目标条加载失败"
      renderChildren={() => (
        <Suspense fallback={null}>
          <LazyPinnedGoalBar {...props} />
        </Suspense>
      )}
    />
  )
}

export function QueuedSendListLazy(props: QueuedSendProps) {
  if (props.messages.length === 0) return null
  return (
    <InlineTimelineErrorBoundary
      compact
      label="待发队列加载失败"
      renderChildren={() => (
        <Suspense fallback={null}>
          <LazyQueuedSendList {...props} />
        </Suspense>
      )}
    />
  )
}

export function DeferredTapeRecordCard(props: DeferredTapeRecordCardProps) {
  return (
    <InlineTimelineErrorBoundary
      compact
      label="完整记录加载失败"
      renderChildren={() => (
        <Suspense
          fallback={
            <div className="rounded-lg border border-dashed border-border bg-surface px-3.5 py-3 text-caption text-muted">
              <span>{props.message._userPayloadDeferred ? '正在加载完整消息…' : '正在加载内容…'}</span>
            </div>
          }
        >
          <LazyDeferredTapeRecordCard {...props} />
        </Suspense>
      )}
    />
  )
}

export function ExactTapeRecordDisclosure(props: ExactTapeRecordDisclosureProps) {
  if (!props.messages.some((message) => !!message._turnTapeId)) return null
  return (
    <InlineTimelineErrorBoundary
      compact
      label="原始记录视图加载失败"
      renderChildren={() => (
        <Suspense fallback={null}>
          <LazyExactTapeRecordDisclosure {...props} />
        </Suspense>
      )}
    />
  )
}

export function RuntimeEventCard(props: RuntimeEventCardProps) {
  return (
    <InlineTimelineErrorBoundary
      compact
      label="运行事件卡片加载失败"
      renderChildren={() => (
        <Suspense fallback={null}>
          <LazyRuntimeEventCard {...props} />
        </Suspense>
      )}
    />
  )
}
