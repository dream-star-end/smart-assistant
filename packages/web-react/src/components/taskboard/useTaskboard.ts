import { type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, AuthEpochStaleError } from '../../lib/api'
import {
  ACTIVE_LIST_STATUSES,
  type BoardAgent,
  type BoardSnapshot,
  type Project,
  type ProjectCreateInput,
  type ProjectPatchInput,
  type Ticket,
  type TicketCreateInput,
  type TicketListQuery,
  type TicketMoveInput,
  type TicketMoveResult,
  type TicketRun,
  type TicketType,
  boardErrorCode,
  boardErrorDetail,
  isVersionConflict,
  taskboardApi,
  taskboardErrorMessage,
  writeLastProjectId,
  syncTicketApprovalFromTicket,
} from '../../lib/taskboard'
import type { AuthSession } from '../../lib/types'
import { useToast } from '../ui'

const POLL_MS = 60_000
const LIST_PAGE_SIZE = 200
const TERMINAL_LIST_STATUSES = 'done,canceled'

function isMissingPipelineError(err: unknown): boolean {
  const code = boardErrorCode(err)
  if (code === 'pipeline_not_found' || code === 'no_pipeline') return true
  return err instanceof ApiError && err.status === 404
}

export type TicketAction =
  | { kind: 'ready' }
  | { kind: 'approve'; close?: boolean; optimistic?: boolean }
  | { kind: 'reject'; reason: string; targetStageId?: string | null }
  | { kind: 'block'; reason: string }
  | { kind: 'done' }
  | { kind: 'cancel'; reason?: string | null }

export type RunningStopTarget =
  | { kind: 'stop_only' }
  | { kind: 'ready' }
  | { kind: 'done' }
  | { kind: 'cancel'; reason?: string | null }
  | { kind: 'block'; reason: string }

function optimisticStatus(action: TicketAction): Ticket['status'] | undefined {
  switch (action.kind) {
    case 'ready':
      return 'ready'
    case 'approve':
      return action.close ? 'done' : 'ready'
    case 'reject':
      return 'ready'
    case 'block':
      return 'blocked'
    case 'done':
      return 'done'
    case 'cancel':
      return 'canceled'
  }
}

function actionSuccessToast(ticket: Ticket, action: TicketAction, next: Ticket): string {
  switch (action.kind) {
    case 'approve':
      if (next.status === 'done') return '已确认通过，任务已完成'
      if (ticket.status === 'waiting_human') return '已确认通过，已进入下一阶段执行'
      return '已加入排队，等待专家接手'
    case 'ready':
      if (ticket.status === 'blocked') return '已恢复任务，重新加入排队中'
      if (ticket.status === 'done' || ticket.status === 'canceled') return '已重新打开，已加入排队中'
      return '已移至排队中'
    case 'reject':
      return '已打回并发送意见，任务将重新推进'
    case 'block':
      return '已暂缓任务，可随时恢复执行'
    case 'done':
      return '已标记任务完成'
    case 'cancel':
      return '已取消任务，已归入已取消区'
  }
}

function isExecutionActive(exec: TicketRun | null | undefined): boolean {
  return (
    exec != null &&
    (exec.status === 'running' || exec.status === 'queued' || exec.settling === true)
  )
}

function patchTicketInBoard(
  cur: BoardSnapshot | null,
  id: string,
  patch: Partial<Ticket>,
): BoardSnapshot | null {
  if (!cur) return cur
  const mapCol = (tickets: Ticket[]) => tickets.map((t) => (t.id === id ? { ...t, ...patch } : t))
  return {
    ...cur,
    columns: cur.columns.map((c) => ({ ...c, tickets: mapCol(c.tickets) })),
    inbox: mapCol(cur.inbox),
    backlog: { tickets: mapCol(cur.backlog?.tickets ?? []) },
  }
}

function replaceTicketInBoard(cur: BoardSnapshot | null, fresh: Ticket): BoardSnapshot | null {
  if (!cur) return cur
  const swap = (list: Ticket[]) => list.map((t) => (t.id === fresh.id ? fresh : t))
  const without = (list: Ticket[]) => list.filter((t) => t.id !== fresh.id)
  const has = (list: Ticket[]) => list.some((t) => t.id === fresh.id)
  const backlogList = cur.backlog?.tickets ?? []
  return {
    ...cur,
    columns: cur.columns.map((c) => ({
      ...c,
      tickets:
        fresh.status !== 'backlog' && c.stage.id === fresh.stageId
          ? has(swap(c.tickets))
            ? swap(c.tickets)
            : [...without(c.tickets), fresh]
          : without(c.tickets),
    })),
    inbox:
      fresh.status === 'waiting_human'
        ? has(swap(cur.inbox))
          ? swap(cur.inbox)
          : [...without(cur.inbox), fresh]
        : without(cur.inbox),
    backlog: {
      tickets:
        fresh.status === 'backlog'
          ? has(swap(backlogList))
            ? swap(backlogList)
            : [fresh, ...without(backlogList)]
          : without(backlogList),
    },
  }
}

function normalizeBoardSnap(snap: BoardSnapshot): BoardSnapshot {
  const columns = Array.isArray(snap.columns)
    ? snap.columns
        .filter((col): col is NonNullable<typeof col> => !!col && !!col.stage)
        .map((col) => ({
          ...col,
          tickets: Array.isArray(col.tickets) ? col.tickets : [],
        }))
    : []
  return {
    ...snap,
    columns,
    inbox: Array.isArray(snap.inbox) ? snap.inbox : [],
    backlog: { tickets: Array.isArray(snap.backlog?.tickets) ? snap.backlog.tickets : [] },
  }
}

async function fetchTicketWindowPages(
  a: NonNullable<AuthSession>,
  query: TicketListQuery,
  loadedCount: number,
) {
  const wanted = Math.max(LIST_PAGE_SIZE, loadedCount)
  const items: Ticket[] = []
  const seen = new Set<string>()
  let offset = 0
  let total = 0
  do {
    const page = await taskboardApi.listTickets(a, {
      ...query,
      offset,
      limit: Math.min(LIST_PAGE_SIZE, wanted - offset),
    })
    total = page.total
    for (const item of page.items) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        items.push(item)
      }
    }
    offset += page.items.length
    if (page.items.length === 0) break
  } while (offset < wanted && offset < total)
  return { items, total }
}

async function dispatchTicketAction(
  a: NonNullable<AuthSession>,
  ticket: Ticket,
  action: TicketAction,
): Promise<{ ticket: Ticket }> {
  switch (action.kind) {
    case 'ready':
      return taskboardApi.ready(a, ticket.id, ticket.version)
    case 'approve':
      return taskboardApi.approve(a, ticket.id, ticket.version, action.close)
    case 'reject':
      return taskboardApi.reject(a, ticket.id, ticket.version, action.reason, action.targetStageId)
    case 'block':
      return taskboardApi.block(a, ticket.id, ticket.version, action.reason)
    case 'done':
      return taskboardApi.done(a, ticket.id, ticket.version)
    case 'cancel':
      return taskboardApi.cancel(a, ticket.id, ticket.version, action.reason)
  }
}

function stoppingRequestedToast(target: RunningStopTarget): string {
  switch (target.kind) {
    case 'stop_only':
      return '已请求停止执行，正在保留输出并收尾'
    case 'ready':
      return '已请求停止执行，收尾完成后将自动移回排队中'
    case 'block':
      return '已请求停止执行，收尾完成后将自动暂缓任务'
    case 'done':
      return '已请求停止执行，收尾完成后将自动标记完成'
    case 'cancel':
      return '已请求停止执行，收尾完成后将自动取消任务'
  }
}

async function applyStopTargetTransition(
  a: NonNullable<AuthSession>,
  current: Ticket,
  target: RunningStopTarget,
  autoCompleted: boolean,
  replaceTicket: (fresh: Ticket) => void,
  toast: (message: string, tone: 'success' | 'error') => void,
): Promise<boolean> {
  if (target.kind === 'stop_only') {
    toast(autoCompleted ? '本次执行已停止' : '本次执行已结束', 'success')
    return true
  }
  if (target.kind === 'ready') {
    if (current.status !== 'ready') {
      const out = await taskboardApi.ready(a, current.id, current.version)
      replaceTicket(out.ticket)
    }
    toast(autoCompleted ? '停止完成，已自动移回排队中' : '已移回排队中', 'success')
    return true
  }
  if (target.kind === 'done') {
    if (current.status !== 'done') {
      const out = await taskboardApi.done(a, current.id, current.version)
      replaceTicket(out.ticket)
    }
    toast(autoCompleted ? '停止完成，已自动标记完成' : '已标记任务完成', 'success')
    return true
  }
  if (target.kind === 'cancel') {
    if (current.status !== 'canceled') {
      const out = await taskboardApi.cancel(a, current.id, current.version, target.reason)
      replaceTicket(out.ticket)
    }
    toast(autoCompleted ? '停止完成，已自动取消任务' : '已取消任务', 'success')
    return true
  }
  if (target.kind === 'block') {
    if (current.status !== 'blocked') {
      const out = await taskboardApi.block(a, current.id, current.version, target.reason)
      replaceTicket(out.ticket)
    }
    toast(autoCompleted ? '停止完成，已自动暂缓任务' : '已暂缓任务', 'success')
    return true
  }
  return true
}

const STOPPING_POLL_MS = 2_500
const STOPPING_TIMEOUT_MS = 90_000 // limit-registered: web.taskboard.stopping_timeout_ms

export function useTaskboard(
  auth: AuthSession | null,
  enabled: boolean,
  ticketTypeFromUrl?: TicketType | null,
  lockedProjectId?: string | null,
  takeInitialProjects?: () => Project[] | null,
) {
  const toast = useToast()
  const [projects, setProjects] = useState<Project[] | null>(null)
  const [tickets, setTickets] = useState<Ticket[] | null>(null)
  const [board, setBoard] = useState<BoardSnapshot | null>(null)
  const [agents, setAgents] = useState<BoardAgent[]>([])
  const [projectId, setProjectId] = useState<string | null>(null)
  const [ticketType, setTicketType] = useState<TicketType | ''>(ticketTypeFromUrl ?? '')
  const [listQuery, setListQuery] = useState<TicketListQuery>({ status: ACTIVE_LIST_STATUSES })
  const [backlogTickets, setBacklogTickets] = useState<Ticket[]>([])
  const [terminalTickets, setTerminalTickets] = useState<Ticket[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<string[]>([])
  const [listTotal, setListTotal] = useState(0)
  const [listLoadingMore, setListLoadingMore] = useState(false)
  const [backlogTotal, setBacklogTotal] = useState(0)
  const [backlogLoadingMore, setBacklogLoadingMore] = useState(false)
  const [createBusy, setCreateBusy] = useState(false)
  const [stoppingTargets, setStoppingTargets] = useState<Record<string, RunningStopTarget>>({})
  const [latestRuns, setLatestRuns] = useState<Record<string, TicketRun>>({})

  const authRef = useRef(auth)
  authRef.current = auth
  const stoppingTargetsRef = useRef(stoppingTargets)
  stoppingTargetsRef.current = stoppingTargets
  const stoppingStartedAtRef = useRef<Record<string, number>>({})
  const completingStopIdsRef = useRef<Set<string>>(new Set())
  const listQueryRef = useRef(listQuery)
  listQueryRef.current = listQuery
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const lockedProjectIdRef = useRef(lockedProjectId)
  const prevLockedProjectIdRef = useRef(lockedProjectId)
  if (
    prevLockedProjectIdRef.current &&
    lockedProjectId &&
    prevLockedProjectIdRef.current !== lockedProjectId &&
    listQueryRef.current.q
  ) {
    const { q: _drop, ...rest } = listQueryRef.current
    listQueryRef.current = rest
  }
  prevLockedProjectIdRef.current = lockedProjectId
  lockedProjectIdRef.current = lockedProjectId

  const prevEffectLockedProjectIdRef = useRef(lockedProjectId)
  useEffect(() => {
    if (prevEffectLockedProjectIdRef.current === lockedProjectId) return
    prevEffectLockedProjectIdRef.current = lockedProjectId
    setListQuery((cur) => {
      if (!cur.q) return cur
      const { q: _drop, ...rest } = cur
      return rest
    })
  }, [lockedProjectId])
  const ticketsRef = useRef(tickets)
  ticketsRef.current = tickets
  const backlogRef = useRef(backlogTickets)
  backlogRef.current = backlogTickets
  const ticketTypeRef = useRef(ticketType)
  ticketTypeRef.current = ticketType
  const explicitType = useRef(!!ticketTypeFromUrl)
  const mounted = useRef(true)
  const epoch = useRef(0)
  const initialLoadGeneration = useRef(0)
  const agentsGeneration = useRef(0)
  const createInFlight = useRef(false)
  const loadMoreInFlight = useRef(false)
  const backlogMoreInFlight = useRef(false)

  const scopedQuery = useCallback((extra?: Partial<TicketListQuery>): TicketListQuery => {
    // Locked project is the owner. Filters must not override it; selectProject
    // passes the id only when the lock is absent or already equal to that id.
    const pid = lockedProjectIdRef.current || extra?.projectId || projectIdRef.current || undefined
    return {
      ...listQueryRef.current,
      ...extra,
      limit: extra?.limit ?? LIST_PAGE_SIZE,
      offset: extra?.offset ?? 0,
      ...(pid ? { projectId: pid } : {}),
    }
  }, [])

  const applyListPage = useCallback((items: Ticket[], total: number, append: boolean) => {
    setListTotal(total)
    if (append) {
      setTickets((cur) => {
        const have = new Set((cur ?? []).map((t) => t.id))
        return [...(cur ?? []), ...items.filter((t) => !have.has(t.id))]
      })
    } else {
      setTickets(items)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const commitTickets = useCallback((next: SetStateAction<Ticket[] | null>) => {
    epoch.current += 1
    setTickets(next)
  }, [])

  const commitBoard = useCallback((next: SetStateAction<BoardSnapshot | null>) => {
    epoch.current += 1
    setBoard(next)
  }, [])

  const markPending = useCallback((id: string, on: boolean) => {
    setPending((cur) =>
      on ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id),
    )
  }, [])

  const recordLatestRun = useCallback((ticketId: string, run: TicketRun | null | undefined) => {
    if (!run) return
    setLatestRuns((cur) => {
      const prev = cur[ticketId]
      if (prev && prev.id === run.id && prev.status === run.status && prev.finishedAt === run.finishedAt) {
        return cur
      }
      if (prev && prev.createdAt > run.createdAt) return cur
      return { ...cur, [ticketId]: run }
    })
  }, [])

  const clearStoppingTarget = useCallback((id: string) => {
    delete stoppingStartedAtRef.current[id]
    setStoppingTargets((cur) => {
      if (!(id in cur)) return cur
      const next = { ...cur }
      delete next[id]
      return next
    })
  }, [])

  const setStoppingTarget = useCallback((id: string, target: RunningStopTarget) => {
    stoppingStartedAtRef.current[id] = Date.now()
    setStoppingTargets((cur) => ({ ...cur, [id]: target }))
  }, [])

  const patchTicket = useCallback(
    (id: string, patch: Partial<Ticket>) => {
      commitTickets((cur) => cur?.map((t) => (t.id === id ? { ...t, ...patch } : t)) ?? cur)
      setBacklogTickets((cur) => cur.map((t) => (t.id === id ? { ...t, ...patch } : t)))
      setTerminalTickets((cur) => cur.map((t) => (t.id === id ? { ...t, ...patch } : t)))
      commitBoard((cur) => patchTicketInBoard(cur, id, patch))
    },
    [commitBoard, commitTickets],
  )

  const replaceTicket = useCallback(
    (fresh: Ticket) => {
      syncTicketApprovalFromTicket(fresh)
      commitTickets((cur) => {
        if (!cur) return [fresh]
        if (cur.some((t) => t.id === fresh.id)) {
          return cur.map((t) => (t.id === fresh.id ? fresh : t))
        }
        return [fresh, ...cur]
      })
      setBacklogTickets((cur) => {
        const without = cur.filter((t) => t.id !== fresh.id)
        return fresh.status === 'backlog' ? [fresh, ...without] : without
      })
      setTerminalTickets((cur) => {
        const without = cur.filter((t) => t.id !== fresh.id)
        return fresh.status === 'done' || fresh.status === 'canceled' ? [fresh, ...without] : without
      })
      commitBoard((cur) => replaceTicketInBoard(cur, fresh))
    },
    [commitBoard, commitTickets],
  )

  const boardQueryType = useCallback((): TicketType | undefined => {
    return explicitType.current ? ticketTypeRef.current || undefined : undefined
  }, [])

  const applyBoardSnap = useCallback((snap: BoardSnapshot) => {
    setBoard(normalizeBoardSnap(snap))
    if (!explicitType.current && snap.ticketType) {
      setTicketType(snap.ticketType)
      ticketTypeRef.current = snap.ticketType
    }
  }, [])

  const fetchBacklog = useCallback(
    async (
      a: NonNullable<AuthSession>,
      pid: string,
      window?: { offset?: number; limit?: number },
    ) => {
      return taskboardApi.listTickets(a, {
        projectId: pid,
        status: 'backlog',
        limit: window?.limit ?? LIST_PAGE_SIZE,
        offset: window?.offset ?? 0,
      })
    },
    [],
  )

  const fetchTerminal = useCallback(
    async (a: NonNullable<AuthSession>, pid: string) => {
      return taskboardApi.listTickets(a, {
        projectId: pid,
        status: TERMINAL_LIST_STATUSES,
        limit: LIST_PAGE_SIZE,
        offset: 0,
      })
    },
    [],
  )

  const fetchBoardSoft = useCallback(
    async (a: NonNullable<AuthSession>, pid: string, queryType?: TicketType) => {
      try {
        return await taskboardApi.getProjectBoard(a, pid, queryType)
      } catch (e) {
        // 项目尚未配置流水线时优雅降级为全量 4 列任务看板，不阻断用户
        if (isMissingPipelineError(e)) return null
        throw e
      }
    },
    [],
  )

  // HTTP and the database both cap pages at 200. Refresh the loaded window with
  // bounded real pages, not an oversized limit that an API fake might accept.
  const fetchTicketWindow = useCallback(
    (a: NonNullable<AuthSession>, query: TicketListQuery, loadedCount: number) =>
      fetchTicketWindowPages(a, query, loadedCount),
    [],
  )

  // 执行者不阻塞首屏或对账，也不因用户恰好筛选了任务而丢失（T-01）。
  // 独立序号保证刷新后先前的慢响应不能覆盖新名单。
  const refreshAgents = useCallback(async (a: AuthSession) => {
    const generation = ++agentsGeneration.current
    const owner = lockedProjectIdRef.current
    const authEpoch = a.snapshot().epoch
    try {
      const items = await taskboardApi.listAgents(a)
      if (mounted.current && agentsGeneration.current === generation &&
        authRef.current === a && a.snapshot().epoch === authEpoch && lockedProjectIdRef.current === owner) {
        setAgents(items)
      }
    } catch {
      /* 辅助列表失败保留已有名单，下次刷新或对账重试 */
    }
  }, [])

  const checkStoppingTargetsRef = useRef<() => Promise<void>>(async () => {})

  const reconcile = useCallback(async (opts?: { skipStoppingCheck?: boolean }) => {
    const a = authRef.current
    if (!a) return
    const ticket = (epoch.current += 1)
    const authEpoch = a.snapshot().epoch
    const scope = lockedProjectIdRef.current || projectIdRef.current
    const current = () => mounted.current && epoch.current === ticket && authRef.current === a &&
      a.snapshot().epoch === authEpoch && (lockedProjectIdRef.current || projectIdRef.current) === scope
    const query = scopedQuery({ offset: 0 })
    void refreshAgents(a)
    if (!opts?.skipStoppingCheck && Object.keys(stoppingTargetsRef.current).length > 0) {
      void checkStoppingTargetsRef.current()
    }
    try {
      const [freshProjects, freshList] = await Promise.all([
        taskboardApi.listProjects(a),
        fetchTicketWindow(a, query, ticketsRef.current?.length ?? 0),
      ])
      if (!current()) return
      setProjects(freshProjects)
      applyListPage(freshList.items, freshList.total, false)
      if (freshProjects.length && !projectIdRef.current) {
        setProjectId(freshProjects[0].id)
      }
      const pid = lockedProjectIdRef.current || projectIdRef.current || freshProjects[0]?.id
      if (pid) {
        const [snap, backlog, terminal] = await Promise.all([
          fetchBoardSoft(a, pid, boardQueryType()),
          fetchTicketWindow(a, { projectId: pid, status: 'backlog' }, backlogRef.current.length),
          fetchTerminal(a, pid).catch(() => ({ items: [] as Ticket[], total: 0 })),
        ])
        if (current()) {
          if (snap) applyBoardSnap(snap)
          else setBoard(null)
          setBacklogTickets(backlog.items)
          setBacklogTotal(backlog.total)
          setTerminalTickets(terminal.items)
        }
      }
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      /* 后台对账失败静默，保留乐观值 */
    }
  }, [applyBoardSnap, applyListPage, boardQueryType, fetchBoardSoft, fetchTerminal, fetchTicketWindow, refreshAgents, scopedQuery])

  // biome-ignore lint/correctness/useExhaustiveDependencies: lockedProjectId 变化必须让 loadInitial 换身份,才能驱动下面的 effect 为新项目重新加载(它是唯一的加载路径,见 TaskboardView)
  const loadInitial = useCallback(async () => {
    const a = authRef.current
    if (!a) return
    const initialEpoch = (epoch.current += 1)
    const initialGeneration = (initialLoadGeneration.current += 1)
    const initialOwner = lockedProjectIdRef.current
    const authEpoch = a.snapshot().epoch
    const ownsLoading = () => mounted.current && initialLoadGeneration.current === initialGeneration &&
      lockedProjectIdRef.current === initialOwner && authRef.current === a && a.snapshot().epoch === authEpoch
    const isCurrent = () => ownsLoading() && epoch.current === initialEpoch
    setLoading(true)
    setError(null)
    void refreshAgents(a)
    try {
      // 命中首屏列表也保留异步边界，让同轮 URL 类型同步先完成，避免抢跑两次看板。
      const freshProjects = await (takeInitialProjects?.() ?? taskboardApi.listProjects(a))
      // 项目管理入口不受筛选触发的任务 epoch 影响（T-01）。
      if (!ownsLoading()) return
      setProjects(freshProjects)
      if (!isCurrent()) return
      const first = initialOwner
        ? freshProjects.find((p) => p.id === initialOwner) ?? null
        : null
      if (!first) {
        setTickets([])
        setListTotal(0)
        setBacklogTickets([])
        setBacklogTotal(0)
        setTerminalTickets([])
        setProjectId(null)
        setBoard(null)
        return
      }
      setProjectId(first.id)
      projectIdRef.current = first.id
      writeLastProjectId(first.id)
      try {
        const queryType = boardQueryType()
        const scope = first.id
        const [snap, backlog, freshList, terminal] = await Promise.all([
          fetchBoardSoft(a, first.id, queryType),
          fetchBacklog(a, first.id).catch(() => ({ items: [] as Ticket[], total: 0 })),
          taskboardApi.listTickets(a, scopedQuery({ projectId: first.id, offset: 0 })),
          fetchTerminal(a, first.id).catch(() => ({ items: [] as Ticket[], total: 0 })),
        ])
        if (isCurrent() && (lockedProjectIdRef.current || projectIdRef.current) === scope) {
          applyListPage(freshList.items, freshList.total, false)
          if (snap) applyBoardSnap(snap)
          else setBoard(null)
          setBacklogTickets(backlog.items)
          setBacklogTotal(backlog.total)
          setTerminalTickets(terminal.items)
        }
      } catch (e) {
        if (!(e instanceof AuthEpochStaleError) && isCurrent()) {
          // 看板 / 列表接口失败要落到带「重试」的错误态，而不是只清空数据让页面停在
          // 「还没有流水线列」这种错误解释上（审计 T-03）。
          setBoard(null)
          setTickets([])
          setTerminalTickets([])
          setError(taskboardErrorMessage(e, '加载看板失败'))
        }
      }
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      if (isCurrent()) setError(taskboardErrorMessage(e, '加载我的任务失败'))
    } finally {
      if (ownsLoading()) setLoading(false)
    }
  }, [applyBoardSnap, applyListPage, boardQueryType, fetchBacklog, fetchBoardSoft, fetchTerminal, lockedProjectId, refreshAgents, scopedQuery, takeInitialProjects])

  useEffect(() => {
    if (!enabled || !auth) {
      epoch.current += 1
      setTickets(null)
      setListTotal(0)
      setProjects(null)
      setAgents([])
      setBoard(null)
      setBacklogTickets([])
      setBacklogTotal(0)
      setTerminalTickets([])
      setProjectId(null)
      projectIdRef.current = null
      setLoading(false)
      setError(null)
      return
    }
    void loadInitial()
    const tick = () => {
      if (document.visibilityState === 'visible') void reconcile()
    }
    const timer = window.setInterval(tick, POLL_MS)
    const onVis = () => {
      if (document.visibilityState === 'visible') void reconcile()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      epoch.current += 1
      initialLoadGeneration.current += 1
      agentsGeneration.current += 1
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [enabled, auth, loadInitial, reconcile])

  const selectProject = useCallback(
    async (id: string, type?: TicketType | '') => {
      setProjectId(id)
      projectIdRef.current = id
      if (!id) return
      writeLastProjectId(id)
      if (type !== undefined) {
        setTicketType(type)
        ticketTypeRef.current = type
        explicitType.current = !!type
      }
      const a = authRef.current
      if (!a) return
      const gate = (epoch.current += 1)
      const scope = id
      setError(null)
      try {
        const queryType = type !== undefined ? type || undefined : boardQueryType()
        const [snap, backlog, freshList, terminal] = await Promise.all([
          fetchBoardSoft(a, id, queryType),
          fetchBacklog(a, id).catch(() => ({ items: [] as Ticket[], total: 0 })),
          taskboardApi.listTickets(a, scopedQuery({ projectId: id, offset: 0 })),
          fetchTerminal(a, id).catch(() => ({ items: [] as Ticket[], total: 0 })),
        ])
        if (
          mounted.current &&
          epoch.current === gate &&
          projectIdRef.current === scope &&
          (lockedProjectIdRef.current == null || lockedProjectIdRef.current === scope)
        ) {
          if (snap) applyBoardSnap(snap)
          else setBoard(null)
          setBacklogTickets(backlog.items)
          setBacklogTotal(backlog.total)
          setTerminalTickets(terminal.items)
          applyListPage(freshList.items, freshList.total, false)
        }
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return
        // 与 loadInitial 同一落点：错误态 + 重试，而不是几秒后消失的 toast（审计 T-03）。
        if (mounted.current && epoch.current === gate) {
          setError(taskboardErrorMessage(e, '加载看板失败'))
        }
      }
    },
    [applyBoardSnap, applyListPage, boardQueryType, fetchBacklog, fetchBoardSoft, fetchTerminal, scopedQuery],
  )

  const selectTicketType = useCallback(
    async (type: TicketType) => {
      explicitType.current = true
      setTicketType(type)
      ticketTypeRef.current = type
      const a = authRef.current
      const pid = projectIdRef.current
      if (!a || !pid) return
      const gate = (epoch.current += 1)
      try {
        const snap = await taskboardApi.getProjectBoard(a, pid, type)
        if (mounted.current && epoch.current === gate) applyBoardSnap(snap)
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return
        toast(taskboardErrorMessage(e, '加载看板失败'), 'error')
      }
    },
    [applyBoardSnap, toast],
  )

  const applyListQuery = useCallback(
    async (next: TicketListQuery) => {
      const stored: TicketListQuery = lockedProjectIdRef.current
        ? { ...next, projectId: undefined }
        : next
      setListQuery(stored)
      listQueryRef.current = stored
      const a = authRef.current
      if (!a) return
      const gate = (epoch.current += 1)
      const scope = lockedProjectIdRef.current || projectIdRef.current
      try {
        const fresh = await taskboardApi.listTickets(a, scopedQuery({ ...stored, offset: 0 }))
        if (!mounted.current || epoch.current !== gate) return
        if ((lockedProjectIdRef.current || projectIdRef.current) !== scope) return
        applyListPage(fresh.items, fresh.total, false)
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return
        toast(taskboardErrorMessage(e, "筛选任务失败"), "error")
      }
    },
    [applyListPage, scopedQuery, toast],
  )

  const loadMoreTickets = useCallback(async () => {
    const a = authRef.current
    if (!a || loadMoreInFlight.current) return
    const scope = lockedProjectIdRef.current || projectIdRef.current
    const offset = ticketsRef.current?.length ?? 0
    if (offset === 0) return
    loadMoreInFlight.current = true
    setListLoadingMore(true)
    const gate = (epoch.current += 1)
    try {
      const fresh = await taskboardApi.listTickets(a, scopedQuery({ offset }))
      if (!mounted.current || epoch.current !== gate) return
      if ((lockedProjectIdRef.current || projectIdRef.current) !== scope) return
      applyListPage(fresh.items, fresh.total, true)
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      toast(taskboardErrorMessage(e, "加载更多任务失败"), "error")
    } finally {
      loadMoreInFlight.current = false
      if (mounted.current) setListLoadingMore(false)
    }
  }, [applyListPage, scopedQuery, toast])

  const loadMoreBacklog = useCallback(async () => {
    const a = authRef.current
    const pid = lockedProjectIdRef.current || projectIdRef.current
    if (!a || !pid || backlogMoreInFlight.current) return
    const offset = backlogRef.current.length
    if (offset === 0) return
    backlogMoreInFlight.current = true
    setBacklogLoadingMore(true)
    const scope = pid
    const gate = (epoch.current += 1)
    try {
      const page = await fetchBacklog(a, pid, { offset, limit: LIST_PAGE_SIZE })
      if (!mounted.current || epoch.current !== gate) return
      if ((lockedProjectIdRef.current || projectIdRef.current) !== scope) return
      setBacklogTotal(page.total)
      setBacklogTickets((cur) => {
        const have = new Set(cur.map((t) => t.id))
        return [...cur, ...page.items.filter((t) => !have.has(t.id))]
      })
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      toast(taskboardErrorMessage(e, "加载更多待开始任务失败"), "error")
    } finally {
      backlogMoreInFlight.current = false
      if (mounted.current) setBacklogLoadingMore(false)
    }
  }, [fetchBacklog, toast])

  const upsertProject = useCallback((fresh: Project) => {
    setProjects((cur) => {
      const list = cur ?? []
      const idx = list.findIndex((p) => p.id === fresh.id)
      if (idx < 0) return [...list, fresh]
      const next = list.slice()
      next[idx] = fresh
      return next
    })
  }, [])

  const createProject = useCallback(
    async (input: ProjectCreateInput) => {
      const a = authRef.current
      if (!a) return null
      try {
        const out = await taskboardApi.createProject(a, input)
        upsertProject(out.project)
        toast(`已创建项目 ${out.project.key}`, 'success')
        await selectProject(out.project.id)
        void reconcile()
        return out.project
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return null
        toast(taskboardErrorMessage(e, '创建项目失败'), 'error')
        return null
      }
    },
    [reconcile, selectProject, toast, upsertProject],
  )

  const patchProject = useCallback(
    async (id: string, input: ProjectPatchInput) => {
      const a = authRef.current
      if (!a) return null
      try {
        const out = await taskboardApi.patchProject(a, id, input)
        upsertProject(out.project)
        toast('已更新项目', 'success')
        void reconcile()
        return out.project
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return null
        toast(taskboardErrorMessage(e, '更新项目失败'), 'error')
        return null
      }
    },
    [reconcile, toast, upsertProject],
  )

  const archiveProject = useCallback(
    async (id: string) => {
      const a = authRef.current
      if (!a) return false
      try {
        const out = await taskboardApi.archiveProject(a, id)
        const remaining = await taskboardApi.listProjects(a)
        if (!mounted.current) return true
        setProjects(remaining)
        if (projectIdRef.current === id) {
          if (remaining[0]) {
            await selectProject(remaining[0].id)
          } else {
            setProjectId(null)
            setBoard(null)
          }
        }
        toast(`已归档 ${out.project.key}`, 'success')
        void reconcile()
        return true
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return false
        toast(taskboardErrorMessage(e, '归档项目失败'), 'error')
        return false
      }
    },
    [reconcile, selectProject, toast],
  )

  const unarchiveProject = useCallback(
    async (id: string) => {
      const a = authRef.current
      if (!a) return null
      try {
        const out = await taskboardApi.patchProject(a, id, { archivedAt: null })
        upsertProject(out.project)
        toast(`已取消归档 ${out.project.key}`, 'success')
        void reconcile()
        return out.project
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return null
        toast(taskboardErrorMessage(e, '取消归档失败'), 'error')
        return null
      }
    },
    [reconcile, toast, upsertProject],
  )

  const createTicket = useCallback(
    async (input: TicketCreateInput) => {
      const a = authRef.current
      if (!a || createInFlight.current) return null
      createInFlight.current = true
      setCreateBusy(true)
      try {
        const out = await taskboardApi.createTicket(a, input)
        commitTickets((cur) => (cur ? [out.ticket, ...cur] : [out.ticket]))
        if (out.ticket.status === 'backlog') {
          setBacklogTickets((cur) => [out.ticket, ...cur.filter((t) => t.id !== out.ticket.id)])
        }
        toast(`已创建 ${out.ticket.identifier}`, 'success')
        void reconcile()
        return out.ticket
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return null
        toast(taskboardErrorMessage(e, "创建任务失败"), "error")
        return null
      } finally {
        createInFlight.current = false
        if (mounted.current) setCreateBusy(false)
      }
    },
    [commitTickets, reconcile, toast],
  )

  const runAction = useCallback(
    async (
      ticket: Ticket,
      action: TicketAction,
      opts?: { silent?: boolean; skipReconcile?: boolean },
    ) => {
      const a = authRef.current
      if (!a) return false
      const skipOptimistic =
        ticket.status === 'running' || (action.kind === 'approve' && action.optimistic === false)
      const nextStatus = skipOptimistic ? undefined : optimisticStatus(action)
      markPending(ticket.id, true)
      if (nextStatus) {
        patchTicket(ticket.id, {
          status: nextStatus,
          blockedReason: action.kind === 'block' ? action.reason : ticket.blockedReason,
        })
      }
      try {
        const out = await dispatchTicketAction(a, ticket, action)
        replaceTicket(out.ticket)
        if (!opts?.silent) toast(actionSuccessToast(ticket, action, out.ticket), 'success')
        if (!opts?.skipReconcile) void reconcile()
        return true
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return false
        if (isVersionConflict(e)) {
          if (!opts?.silent) toast(taskboardErrorMessage(e, "任务已被更新，已刷新"), "error")
          if (!opts?.skipReconcile) void reconcile()
          return false
        }
        patchTicket(ticket.id, {
          status: ticket.status,
          blockedReason: ticket.blockedReason,
          version: ticket.version,
        })
        if (!opts?.silent) toast(taskboardErrorMessage(e, "更新任务失败"), "error")
        return false
      } finally {
        if (mounted.current) markPending(ticket.id, false)
      }
    },
    [markPending, patchTicket, reconcile, replaceTicket, toast],
  )

  const moveTicket = useCallback(
    async (
      ticket: Ticket,
      input: Omit<TicketMoveInput, 'expectedVersion'>,
    ): Promise<
      | { ok: true; result: TicketMoveResult }
      | { ok: false; code: string; error: unknown; detail?: Record<string, unknown> }
    > => {
      const a = authRef.current
      if (!a) return { ok: false, code: 'unavailable', error: new Error('unauthenticated') }
      markPending(ticket.id, true)
      try {
        const out = await taskboardApi.moveTicket(a, ticket.id, {
          ...input,
          expectedVersion: ticket.version,
        })
        replaceTicket(out.ticket)
        void reconcile()
        return { ok: true, result: out }
      } catch (e) {
        if (e instanceof AuthEpochStaleError) {
          return { ok: false, code: 'stale', error: e }
        }
        const code = boardErrorCode(e) ?? 'unknown'
        if (code === 'version_conflict') {
          void reconcile()
          return { ok: false, code: 'version_conflict', error: e, detail: boardErrorDetail(e) }
        }
        return { ok: false, code, error: e, detail: boardErrorDetail(e) }
      } finally {
        if (mounted.current) markPending(ticket.id, false)
      }
    },
    [markPending, reconcile, replaceTicket],
  )

  const startNow = useCallback(
    async (
      ticket: Ticket,
      preStep?: 'approve' | 'ready',
    ): Promise<boolean> => {
      const a = authRef.current
      if (!a) return false
      markPending(ticket.id, true)
      let current = ticket
      let advancedToQueue = false
      try {
        if (preStep === 'approve') {
          const out = await taskboardApi.approve(a, current.id, current.version)
          current = out.ticket
          replaceTicket(current)
          advancedToQueue = true
        } else if (preStep === 'ready') {
          const out = await taskboardApi.ready(a, current.id, current.version)
          current = out.ticket
          replaceTicket(current)
          advancedToQueue = true
        }
        try {
          const started = await taskboardApi.patrol(a, current.id, current.version)
          replaceTicket(started.ticket)
          recordLatestRun(started.ticket.id, started.run)
          toast('已开始运行', 'success')
          void reconcile()
          return true
        } catch (patrolErr) {
          if (patrolErr instanceof AuthEpochStaleError) return false
          if (advancedToQueue) {
            toast('已加入排队，等待专家自动接手', 'success')
            void reconcile({ skipStoppingCheck: true })
            return true
          }
          if (isVersionConflict(patrolErr)) {
            toast(taskboardErrorMessage(patrolErr, '任务已被更新，已刷新'), 'error')
            void reconcile()
            return false
          }
          toast(taskboardErrorMessage(patrolErr, '暂时无法立即启动，任务仍在排队中'), 'error')
          void reconcile()
          return false
        }
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return false
        if (isVersionConflict(e)) {
          toast(taskboardErrorMessage(e, '任务已被更新，已刷新'), 'error')
          void reconcile()
          return false
        }
        toast(taskboardErrorMessage(e, '启动任务失败'), 'error')
        return false
      } finally {
        if (mounted.current) markPending(ticket.id, false)
      }
    },
    [markPending, reconcile, recordLatestRun, replaceTicket, toast],
  )

  const executeStopTarget = useCallback(
    (
      a: NonNullable<AuthSession>,
      current: Ticket,
      target: RunningStopTarget,
      autoCompleted: boolean,
    ) => applyStopTargetTransition(a, current, target, autoCompleted, replaceTicket, toast),
    [replaceTicket, toast],
  )

  const checkStoppingTargets = useCallback(async () => {
    const a = authRef.current
    if (!a) return
    const entries = Object.entries(stoppingTargetsRef.current)
    if (entries.length === 0) return
    for (const [tid, target] of entries) {
      if (completingStopIdsRef.current.has(tid)) continue
      const startedAt = stoppingStartedAtRef.current[tid] ?? Date.now()
      if (Date.now() - startedAt > STOPPING_TIMEOUT_MS) {
        clearStoppingTarget(tid)
        if (target.kind !== 'stop_only') {
          toast('停止收尾耗时较长，请稍后手动完成目标操作', 'error')
        }
        continue
      }
      completingStopIdsRef.current.add(tid)
      try {
        const detail = await taskboardApi.getTicketDetail(a, tid)
        if (!mounted.current || authRef.current !== a) return
        recordLatestRun(tid, detail.execution)
        replaceTicket(detail.ticket)
        const stillRunning = isExecutionActive(detail.execution) || detail.ticket.status === 'running'
        if (stillRunning) continue
        clearStoppingTarget(tid)
        try {
          await executeStopTarget(a, detail.ticket, target, true)
          void reconcile()
        } catch (err) {
          if (err instanceof AuthEpochStaleError) return
          toast(
            taskboardErrorMessage(err, '执行已停止，但自动流转未完成，请手动操作'),
            'error',
          )
          void reconcile()
        }
      } catch (err) {
        if (err instanceof AuthEpochStaleError) return
        /* 后台检查失败，下轮重试 */
      } finally {
        completingStopIdsRef.current.delete(tid)
      }
    }
  }, [clearStoppingTarget, executeStopTarget, reconcile, recordLatestRun, replaceTicket, toast])
  checkStoppingTargetsRef.current = checkStoppingTargets

  const hasStoppingTargets = Object.keys(stoppingTargets).length > 0
  useEffect(() => {
    if (!enabled || !auth || !hasStoppingTargets) return
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        void checkStoppingTargets()
      }
    }, STOPPING_POLL_MS)
    return () => window.clearInterval(timer)
  }, [auth, checkStoppingTargets, enabled, hasStoppingTargets])

  const stopAndTransition = useCallback(
    async (ticket: Ticket, target: RunningStopTarget): Promise<boolean> => {
      const a = authRef.current
      if (!a) return false
      markPending(ticket.id, true)
      try {
        const detail = await taskboardApi.getTicketDetail(a, ticket.id)
        let current = detail.ticket
        replaceTicket(current)
        const exec = detail.execution
        recordLatestRun(current.id, exec)
        const hasLiveRun = isExecutionActive(exec)
        if (hasLiveRun && exec) {
          const stopped = await taskboardApi.stopRun(a, current.id, current.version, exec.id)
          current = stopped.ticket
          replaceTicket(current)
          recordLatestRun(current.id, stopped.run)
          if (stopped.state === 'stopping') {
            setStoppingTarget(current.id, target)
            toast(stoppingRequestedToast(target), 'success')
            void reconcile({ skipStoppingCheck: true })
            return true
          }
          clearStoppingTarget(current.id)
          if (target.kind === 'stop_only') {
            toast('本次执行已结束', 'success')
            void reconcile({ skipStoppingCheck: true })
            return true
          }
        } else if (target.kind === 'stop_only') {
          clearStoppingTarget(current.id)
          toast('当前执行已结束，已刷新最新状态', 'success')
          void reconcile()
          return true
        }

        clearStoppingTarget(current.id)
        await executeStopTarget(a, current, target, false)
        void reconcile()
        return true
      } catch (e) {
        if (e instanceof AuthEpochStaleError) return false
        if (isVersionConflict(e)) {
          toast(taskboardErrorMessage(e, '任务已被更新，已刷新'), 'error')
          void reconcile()
          return false
        }
        toast(taskboardErrorMessage(e, '停止执行失败，请稍后重试'), 'error')
        void reconcile()
        return false
      } finally {
        if (mounted.current) markPending(ticket.id, false)
      }
    },
    [clearStoppingTarget, executeStopTarget, markPending, reconcile, recordLatestRun, replaceTicket, setStoppingTarget, toast],
  )

  useEffect(() => {
    if (!enabled || !ticketTypeFromUrl) return
    if (explicitType.current && ticketTypeRef.current === ticketTypeFromUrl) return
    void selectTicketType(ticketTypeFromUrl)
  }, [enabled, selectTicketType, ticketTypeFromUrl])

  const inboxTickets = (tickets ?? []).filter((t) => t.status === 'waiting_human')

  return {
    projects,
    tickets,
    board,
    agents,
    projectId,
    ticketType,
    listQuery,
    listTotal,
    listLoadingMore,
    backlogTotal,
    backlogLoadingMore,
    createBusy,
    loading,
    error,
    pending,
    stoppingTargets,
    latestRuns,
    inboxTickets,
    backlogTickets,
    terminalTickets,
    selectProject,
    selectTicketType,
    setTicketType,
    applyListQuery,
    loadMoreTickets,
    loadMoreBacklog,
    createProject,
    patchProject,
    archiveProject,
    unarchiveProject,
    createTicket,
    runAction,
    stopAndTransition,
    checkStoppingTargets,
    startNow,
    moveTicket,
    replaceTicket,
    reconcile,
    refresh: loadInitial,
    isPending: (id: string) => pending.includes(id),
  }
}
