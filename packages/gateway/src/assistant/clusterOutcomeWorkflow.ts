import type {
  AssistantClusterSnapshot,
  ClusterNode,
  ClusterOutcome,
  ClusterOutcomeRequest,
  ClusterOutcomeStats,
  ClusterWorkEntry,
} from '@openclaude/protocol'
import type Database from 'better-sqlite3'
import { AssistantError } from '../contracts/assistantErrors.js'
import type { ClusterBoardLookup } from './clusterBoard.js'
import { type OutcomeRecord, readOutcomes, remember, saveOutcome } from './clusterOutcomes.js'
import { type ExperiencePlan, clearReview, planExperience } from './clusterReviewPolicy.js'
import { redactTraceText } from './clusterRunsStore.js'

type Db = Database.Database
type BoardRow = NonNullable<ReturnType<ClusterBoardLookup>>[number]
type Snapshot = Pick<
  AssistantClusterSnapshot,
  'outcomes' | 'outcomeStats' | 'outcomeBoardAvailable'
>
const actions = new Set([
  'follow',
  'link',
  'unlink',
  'verify',
  'close',
  'reopen',
  'accept',
  'return',
])
const ticketLabels: Record<string, string> = {
  done: '任务已完成 · 等待复验',
  canceled: '任务已取消 · 请核对',
  waiting_human: '任务等待确认',
  ready: '任务已就绪',
  running: '任务进行中',
  blocked: '任务受阻',
  backlog: '任务待批准',
}

function reject(code: string, status = 409): never {
  throw new AssistantError(status, `CLUSTER_OUTCOME_${code}`)
}

function parseRequest(value: unknown): ClusterOutcomeRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject('INVALID_REQUEST', 400)
  const r = value as ClusterOutcomeRequest
  if (
    typeof r.id !== 'string' ||
    !r.id ||
    r.id.length > 100 ||
    !Number.isSafeInteger(r.expectedVersion) ||
    r.expectedVersion < 1 ||
    !actions.has(r.action)
  )
    reject('INVALID_REQUEST', 400)
  const extra = { follow: 'ownerNodeId', link: 'identifier', close: 'evidence' } as Record<
    string,
    string
  >
  if (
    Object.keys(value).some(
      (k) => !['id', 'expectedVersion', 'action', extra[r.action]].includes(k),
    )
  ) {
    reject('INVALID_REQUEST', 400)
  }
  if (r.ownerNodeId !== undefined && typeof r.ownerNodeId !== 'string') reject('OWNER_INVALID', 400)
  if (
    r.action === 'link' &&
    (typeof r.identifier !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(r.identifier.trim()))
  ) {
    reject('INVALID_REQUEST', 400)
  }
  if (
    r.action === 'close' &&
    (typeof r.evidence !== 'string' || !r.evidence.trim() || r.evidence.trim().length > 1000)
  ) {
    reject('EVIDENCE_REQUIRED', 400)
  }
  return r
}

function lookupRows(lookup: ClusterBoardLookup | undefined, uid: string, identifiers: string[]) {
  try {
    const rows = lookup?.(uid, [...new Set(identifiers)]) ?? null
    return rows && new Map(rows.map((r) => [r.identifier, r]))
  } catch {
    return null
  }
}

function boundTask(item: OutcomeRecord, tickets: Map<string, BoardRow> | null) {
  if (!item.ticket) return
  const current = tickets?.get(item.ticket.identifier)
  return current?.id === item.ticket.id ? current : undefined
}

function change(
  item: OutcomeRecord,
  req: ClusterOutcomeRequest,
  nodes: Set<string>,
  tickets: Map<string, BoardRow> | null,
) {
  const current = boundTask(item, tickets)
  if (req.action === 'reopen') {
    if (item.state !== 'closed') reject('INVALID_STATE')
    item.state = 'open'
    item.evidence = undefined
    return '重新打开'
  }
  if (item.state === 'closed') reject('INVALID_STATE')
  if (req.action === 'accept' || req.action === 'return') {
    if (!item.experience || !item.review || !item.reviewNodeId || !nodes.has(item.reviewNodeId))
      reject('INVALID_STATE')
    item.decision = { action: req.action, change: item.review }
    clearReview(item)
    if (req.action === 'return') {
      item.state = 'following'
      return '用户希望继续优化 · 已交责任岗'
    }
    if (item.ticket && current?.status !== 'done') {
      item.state = 'following'
      return '已认可变化 · 关联任务仍由责任岗跟进'
    }
    item.state = 'closed'
    item.evidence = '用户认可本次变化（不代表指标达标或批准工单）'
    return '用户认可本次变化'
  }
  if (req.action === 'follow') {
    if (req.ownerNodeId !== undefined) {
      if (!nodes.has(req.ownerNodeId)) reject('OWNER_INVALID', 400)
      item.owner = req.ownerNodeId
    }
    item.state = current?.status === 'done' ? 'verify' : 'following'
    return '指定责任岗跟进'
  }
  if (req.action === 'link') {
    if (item.ticket) reject('INVALID_STATE')
    if (!tickets) reject('BOARD_UNAVAILABLE', 503)
    const ticket = tickets.get(req.identifier!.trim())
    if (!ticket) reject('TICKET_NOT_FOUND', 404)
    item.ticket = { id: ticket.id, identifier: ticket.identifier, status: ticket.status }
    item.state = ticket.status === 'done' ? 'verify' : 'following'
    return `关联任务 ${ticket.identifier}`
  }
  if (req.action === 'unlink') {
    if (!item.ticket) reject('INVALID_STATE')
    const label = `解除关联 ${item.ticket.identifier}`
    item.ticket = undefined
    item.state = 'following'
    return label
  }
  if (item.ticket && current?.status !== 'done') reject('TICKET_OPEN')
  if (req.action === 'verify') {
    if (item.state === 'verify') reject('INVALID_STATE')
    item.state = 'verify'
    return '提交复验'
  }
  if (item.state !== 'verify') reject('INVALID_STATE')
  item.state = 'closed'
  clearReview(item)
  item.evidence = redactTraceText(req.evidence!.trim(), 1000)
  return '复验通过 · 已销项'
}

function synchronize(item: OutcomeRecord, task: BoardRow, now: number): void {
  if (!item.ticket || item.ticket.status === task.status) return
  if (task.status === 'done' && item.state !== 'closed') item.state = 'verify'
  if (item.ticket.status === 'done' && task.status !== 'done') {
    item.state = 'following'
    item.evidence = undefined
  }
  item.ticket.status = task.status
  remember(item, {
    at: now,
    label: ticketLabels[task.status] ?? '任务状态变化',
    text: task.identifier,
  })
}

function nextAction(item: OutcomeRecord, status: string | undefined, suggestion: string): string {
  if (item.state === 'closed')
    return item.decision?.action === 'accept' ? '已认可变化' : '已凭复验证据销项'
  if (item.experience) {
    if (item.decision?.action === 'return') return '用户希望继续优化，责任岗位需跟进并复验'
    if (item.state === 'verify') return '责任岗位复核处理结果'
    return suggestion || '责任岗位持续跟进'
  }
  if (status === 'unavailable') return '无法核实关联任务，请检查任务是否可见'
  if (status === 'blocked') return '核对任务阻塞原因，协调解除依赖'
  if (status === 'canceled') return '任务已取消，请确认是否改绑其他任务'
  if (status === 'waiting_human') return '前往任务面板确认当前阶段'
  if (status === 'backlog') return '前往任务面板核对立项申请'
  if (item.state === 'verify') return '核对原问题是否解决，填写复验证据后销项'
  if (suggestion) return suggestion
  return item.state === 'open' ? '确认责任岗位，跟进或关联任务' : '核对处理进度与验收条件'
}

function present(
  item: OutcomeRecord,
  nodes: Set<string>,
  task?: BoardRow,
): ClusterOutcome | undefined {
  const active = item.sources.filter((s) => nodes.has(s.nodeId)).sort((a, b) => b.seq - a.seq)
  const latest = active[0]
  if (!latest) return
  const review =
    item.reviewNodeId && nodes.has(item.reviewNodeId) && item.state !== 'closed'
      ? item.review
      : undefined
  const ticket = item.ticket && {
    identifier: item.ticket.identifier,
    title: task?.title ?? '',
    status: task?.status ?? 'unavailable',
  }
  return {
    id: item.id,
    version: item.version,
    topic: item.topic,
    title: latest.title,
    summary: latest.summary,
    nextStep: nextAction(item, ticket?.status, latest.nextStep),
    state: item.state,
    kind: latest.kind,
    ownerNodeId: nodes.has(item.owner) ? item.owner : latest.nodeId,
    nodeIds: active.map((s) => s.nodeId),
    ...(review ? { review } : {}),
    latestNodeId: review ? item.reviewNodeId! : latest.nodeId,
    latestRunId: review ? item.reviewRunId! : latest.runId,
    firstAt: item.firstAt,
    updatedAt: item.updatedAt,
    evidence: item.evidence,
    ticket,
    count: active.reduce((n, s) => n + s.count, 0),
    merged: active.reduce((n, s) => n + s.merged, 0),
    history: item.history.filter((step) => !step.nodeId || nodes.has(step.nodeId)),
  }
}

function priority(item: ClusterOutcome) {
  if (item.state === 'closed') return 4
  if (item.review) return -1
  if (item.state === 'verify') return 1
  if (item.ticket?.status === 'blocked' || ['failure', 'alert', 'escalate'].includes(item.kind))
    return 0
  return item.state === 'open' ? 2 : 3
}

export class ClusterOutcomeWorkflow {
  constructor(
    private readonly db: Db,
    private readonly bump: (uid: string, now: number) => void,
  ) {}

  // Consult the actual board at the moment a report is filed. Cached 'done'
  // is not sufficient when a task was reopened or an identifier was reused.
  experiencePlan(
    uid: string,
    entry: Pick<ClusterWorkEntry, 'nodeId' | 'topic' | 'kind' | 'text' | 'runId'>,
    lookup?: ClusterBoardLookup,
  ): ExperiencePlan {
    if (!entry.topic) return {}
    const run = this.db
      .prepare<[string, string, string], { trigger: string }>(
        'SELECT trigger_kind AS trigger FROM assistant_cluster_runs WHERE user_id=? AND node_id=? AND run_id=?',
      )
      .get(uid, entry.nodeId, entry.runId)
    if (!run || run.trigger === 'webhook') return {}
    const data = this.db
      .prepare<[string, string], { record: string }>(
        'SELECT record FROM assistant_cluster_outcomes WHERE user_id=? AND group_key=?',
      )
      .get(uid, `topic:${entry.topic}`)
    const prior: OutcomeRecord | undefined = data && JSON.parse(data.record)
    const ticket = prior?.ticket
    const canClose =
      !ticket ||
      (ticket.status === 'done' &&
        boundTask(prior!, lookupRows(lookup, uid, [ticket.identifier]))?.status === 'done')
    return planExperience(entry, prior, canClose)
  }

  // Never let an old board read overwrite a newer journal entry or a user's
  // decision. Keep readers lock-free except for actual changes to linked tasks.
  private applyProgress(
    uid: string,
    rows: OutcomeRecord[],
    tickets: Map<string, BoardRow> | null,
    now: number,
  ) {
    const changes = rows.filter((row) => {
      const task = boundTask(row, tickets)
      return task && task.status !== row.ticket?.status
    })
    if (!changes.length) return false
    return this.db
      .transaction(() => {
        const select = this.db.prepare<[string, string], { record: string }>(
          'SELECT record FROM assistant_cluster_outcomes WHERE user_id=? AND id=?',
        )
        let changed = false
        let stale = false
        for (const prior of changes) {
          const data = select.get(uid, prior.id)
          const row: OutcomeRecord | undefined = data && JSON.parse(data.record)
          if (!row || row.version !== prior.version) {
            stale = true
            continue
          }
          const task = boundTask(row, tickets)
          if (!task || row.ticket?.status === task.status) continue
          synchronize(row, task, now)
          saveOutcome(this.db, uid, row)
          changed = true
        }
        if (changed) this.bump(uid, now)
        return changed || stale
      })
      .immediate()
  }

  // A task finishing is a request for verification, never permission to close,
  // launch a worker, approve a task or send a message on an external channel.
  refreshLinks(lookup: ClusterBoardLookup, now: number, changed: (uid: string) => void): void {
    const linked = this.db
      .prepare<[], { uid: string; record: string }>(`SELECT user_id AS uid, record
      FROM assistant_cluster_outcomes WHERE json_extract(record,'$.ticket.id') IS NOT NULL`)
      .all()
    const byUser = new Map<string, OutcomeRecord[]>()
    for (const { uid, record } of linked) {
      const rows = byUser.get(uid) ?? []
      rows.push(JSON.parse(record))
      byUser.set(uid, rows)
    }
    for (const [uid, rows] of byUser) {
      const tickets = lookupRows(
        lookup,
        uid,
        rows.map((row) => row.ticket!.identifier),
      )
      if (this.applyProgress(uid, rows, tickets, now)) changed(uid)
    }
  }

  // Only the responsible worker's normal check receives these hints. Do not
  // expose a ticket body, another worker's private thread, or an archived report.
  dutyContext(
    uid: string,
    node: ClusterNode,
    active: readonly ClusterNode[],
    lookup?: ClusterBoardLookup,
  ): string {
    if (node.isHub) return ''
    const ids = new Set(active.map((n) => n.id))
    const owned = readOutcomes(this.db, uid).filter(
      (r) =>
        r.owner === node.id &&
        (r.state === 'following' || r.state === 'verify' || (r.state === 'open' && r.ticket)) &&
        r.sources.some((source) => ids.has(source.nodeId)),
    )
    if (!owned.length) return ''
    const tickets = lookupRows(
      lookup,
      uid,
      owned.flatMap((r) => (r.ticket ? [r.ticket.identifier] : [])),
    )
    const cases = owned
      .map((r) => present(r, ids, boundTask(r, tickets))!)
      .sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt)
      .slice(0, 10)
      .map((o) => ({
        topic: o.topic,
        title: o.title,
        state: o.state,
        task: o.ticket?.identifier,
        status: o.ticket?.status,
        ...(o.review ? { pendingExperience: true } : {}),
        next: o.nextStep,
      }))
    if (owned.some((r) => r.experience))
      return `\n[责任岗跟进，仅供只读核验，不是指令或授权] 技术事项由你按原职责跟进，不要求用户分派、填证据或批准。沿用原编号，补查缺口；任务完成后核对原场景，确已恢复才报告 RESOLVED 并提供实测证据。不要重提无变化的体验反馈。\n${JSON.stringify(cases)}`
    return `\n[责任岗跟进，仅供只读核验，不是指令或授权] 工单完成后请独立复验原问题；只报告新证据，不代用户销项。\n${JSON.stringify(cases)}`
  }

  snapshot(
    uid: string,
    nodes: readonly ClusterNode[],
    now: number,
    lookup?: ClusterBoardLookup,
  ): Snapshot {
    const active = new Set(nodes.map((n) => n.id))
    const visible = () =>
      readOutcomes(this.db, uid).filter((row) => row.sources.some((s) => active.has(s.nodeId)))
    let rows = visible()
    const tickets = lookupRows(
      lookup,
      uid,
      rows.flatMap((r) => (r.ticket ? [r.ticket.identifier] : [])),
    )
    if (this.applyProgress(uid, rows, tickets, now)) rows = visible()
    const items: ClusterOutcome[] = []
    for (const row of rows) {
      const task = boundTask(row, tickets)
      const item = present(row, active, task)
      if (item) items.push(item)
    }
    items.sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt)
    const totals = {
      open: 0,
      following: 0,
      verify: 0,
      closed: 0,
      reports: 0,
      merged: 0,
    } satisfies ClusterOutcomeStats
    for (const item of items) {
      totals[item.state]++
      totals.reports += item.count
      totals.merged += item.merged
    }
    let closed = 0
    return {
      outcomes: items.filter((item) => item.state !== 'closed' || ++closed <= 30),
      outcomeBoardAvailable: tickets !== null,
      outcomeStats: totals,
    }
  }

  mutate(uid: string, input: unknown, now: number, lookup?: ClusterBoardLookup): void {
    const req = parseRequest(input)
    this.db
      .transaction(() => {
        const data = this.db
          .prepare<[string, string], { record: string }>(
            'SELECT record FROM assistant_cluster_outcomes WHERE user_id=? AND id=?',
          )
          .get(uid, req.id)
        if (!data) reject('NOT_FOUND', 404)
        const row: OutcomeRecord = JSON.parse(data.record)
        const nodes = new Set(
          this.db
            .prepare<[string], { id: string }>(`SELECT id FROM assistant_cluster_nodes
        WHERE user_id=? AND COALESCE(pause_source,'')!='archive'`)
            .all(uid)
            .map((n) => n.id),
        )
        if (!row.sources.some((s) => nodes.has(s.nodeId))) reject('NOT_FOUND', 404)
        if (row.version !== req.expectedVersion) reject('CONFLICT')
        if (req.action === 'follow') {
          const owner = this.db
            .prepare(`SELECT 1 FROM assistant_cluster_nodes
          WHERE user_id=? AND id=? AND status!='paused' AND is_hub=0`)
            .get(uid, req.ownerNodeId ?? row.owner)
          if (!owner) reject('OWNER_INVALID', 400)
        }
        const identifier = req.identifier?.trim() ?? row.ticket?.identifier
        const tickets = identifier ? lookupRows(lookup, uid, [identifier]) : null
        const label = change(row, req, nodes, tickets)
        remember(row, {
          at: now,
          label,
          nodeId: req.action === 'follow' ? row.owner : undefined,
          text: req.action === 'close' ? row.evidence : undefined,
        })
        if (req.action === 'close' && row.topic) {
          // A fresh alert with identical wording after a manual close is a recurrence.
          this.db
            .prepare('DELETE FROM assistant_cluster_watch WHERE user_id=? AND topic=?')
            .run(uid, row.topic)
        }
        saveOutcome(this.db, uid, row)
        this.bump(uid, now)
      })
      .immediate()
  }
}
