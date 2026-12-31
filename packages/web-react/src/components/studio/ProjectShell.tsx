import { type MouseEvent, useEffect, useRef } from 'react'

import { useStudioProject } from '../../hooks/useStudioProject'
import { studioErrorText } from '../../lib/studio/api'
import type { StudioPage, StudioRoute } from '../../lib/studio/path'
import { type StudioStage, followStage, workStage } from '../../lib/studio/stage'
import type { ProvidersView } from '../../lib/studio/types'
import type { AuthSession, User } from '../../lib/types'
import { StateView } from './StateViews'
import { StudioWorkspace } from './StudioWorkspace'

export function ProjectShell(props: {
  auth: AuthSession
  user?: User | null
  laneReady?: boolean
  onRefreshBalance?: () => void
  onOpenChatSession?: (sessionId: string) => void
  dark: boolean
  onCycleTheme: () => void
  projectId: string
  page: StudioPage
  shot?: string
  film?: boolean
  providers: ProvidersView
  navigate: (r: StudioRoute, replace?: boolean) => void
  onBackToChat?: (event?: MouseEvent<HTMLAnchorElement>) => void
}) {
  const { auth, projectId, page, navigate } = props
  const {
    state,
    reload,
    refresh,
    retryNow,
    applyProject,
    applyWorkflow,
    consecutiveErrors,
    pollError,
  } = useStudioProject(auth, projectId)
  const stage = state.state === 'ready' ? workStage(state.view) : null

  // Editing or choosing a page takes control for this project's open shell lifetime.
  // Progress indicators still advance, while local form drafts stay mounted.
  const followEnabled = useRef(page !== 'board' && page !== 'review' && page !== 'timeline')
  const disableFollow = () => {
    followEnabled.current = false
  }
  useEffect(() => {
    const onPop = () => {
      followEnabled.current = false
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const followed = useRef<{ id: string; stage: StudioStage } | null>(null)
  useEffect(() => {
    if (!stage || page === 'board' || page === 'review' || page === 'timeline') return
    const prev = followed.current?.id === projectId ? followed.current.stage : null
    followed.current = { id: projectId, stage }
    if (!followEnabled.current) return
    const to = followStage(prev, stage, page)
    // Planning may reveal the canvas, never auto-open another inspector.
    if (to) navigate({ kind: 'project', id: projectId, page: 'board' }, true)
  }, [stage, page, projectId, navigate])

  if (state.state === 'loading') return <StateView kind="loading" />
  if (state.state === 'missing') {
    return (
      <StateView
        kind="closed"
        title="项目不存在或已删除"
        action={{ label: '回到媒体工坊', onClick: () => navigate({ kind: 'home' }, true) }}
      />
    )
  }
  if (state.state === 'error') {
    return (
      <StateView
        kind="error"
        title="项目加载失败"
        body={studioErrorText(state.error)}
        action={{ label: '重试', onClick: () => void reload() }}
      />
    )
  }
  return (
    <StudioWorkspace
      {...props}
      view={state.view}
      onEdit={disableFollow}
      onProject={applyProject}
      onWorkflowSync={applyWorkflow}
      pollDegraded={consecutiveErrors >= 3}
      pollError={pollError}
      onRetryPoll={retryNow}
      reload={reload}
      refresh={refresh}
    />
  )
}
