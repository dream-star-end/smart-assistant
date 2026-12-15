import type { AssistantFocus, AssistantOfficeReport } from '@openclaude/protocol'
import { getTaskboardDb } from '../taskboard/db/index.js'
import type { TaskboardDb } from '../taskboard/db/schema.js'
import { getSettings } from '../taskboard/db/settings.js'
import { isTaskboardEnabled } from '../taskboard/feature.js'

import { dependencies, planStep } from './workPlan.js'

interface Row {
  changedAt: number
  identifier: string
  title: string
  status: 'ready' | 'running' | 'blocked' | 'waiting_human'
  priority: string
  dueAt: number | null
  reason: string | null
  automatic: number | null
  dependencies: number
  openDependencies: number
}

export function personalBoard(): TaskboardDb | null {
  return isTaskboardEnabled() ? getTaskboardDb() : null
}

export type OfficeQueue = Pick<AssistantOfficeReport, 'board' | 'projects' | 'counts' | 'focus'>
export function emptyQueue(): OfficeQueue {
  return { board: 'unavailable', projects: [], focus: [],
    counts: { ready: 0, running: 0, blocked: 0, waiting_human: 0, held: 0 } }
}

function classify(t: Row, now: number, paused: boolean): AssistantFocus {
  const { identifier, title, status, priority, dueAt } = t
  const item = (reason: AssistantFocus['reason'], next: string): AssistantFocus =>
    ({ identifier, title: title.slice(0, 140), status, priority, dueAt, reason, next })
  if (status === 'blocked' && /暂停|暂缓|搁置|停止|搁浅|暂不|不要执行|等.*指令|不要.*继续|\b(?:pause[d]?|on hold)\b/i.test(t.reason ?? '')) {
    return item('held', '保持暂停，等待明确恢复指令')
  }
  const next = status === 'waiting_human' ? '等待本人验收'
    : status === 'running' ? '跟进执行回执，不重复派单'
    : t.openDependencies ? '等待前置任务完成'
    : status === 'blocked' ? '核对阻塞原因，不自动解锁'
    : paused ? '任务巡检已暂停' : t.automatic ? '由任务巡检按授权和额度接续' : '阶段未启用自动执行'
  if (dueAt != null && dueAt <= now) return item('overdue', next)
  if (dueAt != null && dueAt <= now + 86_400_000) return item('soon', next)
  if (status === 'waiting_human') return item('review', next)
  if (status === 'blocked' && t.dependencies && !t.openDependencies) {
    return item('dependency', '前置已完成，核对剩余阻塞后再恢复')
  }
  return item(status === 'blocked' ? 'blocked' : status === 'running' ? 'working' : 'queued', next)
}

const order = ['overdue', 'soon', 'dependency', 'review', 'working', 'queued', 'blocked', 'held']
export function inspectQueue(db: TaskboardDb, now: number): OfficeQueue {
  const result = emptyQueue()
  result.projects = db.prepare<[], { id: string; name: string }>(
    'SELECT id, name FROM tb_project WHERE archived_at IS NULL ORDER BY name',
  ).all()
  const paused = getSettings(db).patrolPaused
  result.board = paused ? 'paused' : 'available'
  const tickets = db.prepare<[], Row>(`
    SELECT t.identifier, t.title, t.status, t.priority, t.due_date dueAt,
      max(t.updated_at, coalesce((SELECT max(c.created_at) FROM tb_ticket_comment c WHERE c.ticket_id=t.id),0),
        coalesce((SELECT max(a.created_at) FROM tb_ticket_activity a WHERE a.ticket_id=t.id AND a.action NOT LIKE '%skip%'),0)) changedAt,
      t.blocked_reason reason, s.patrol_enabled automatic,
      count(d.id) dependencies, count(CASE WHEN d.status != 'done' THEN 1 END) openDependencies
    FROM tb_ticket t JOIN tb_project p ON p.id=t.project_id AND p.archived_at IS NULL
    LEFT JOIN tb_pipeline_stage s ON s.id=t.stage_id
    LEFT JOIN tb_ticket_relation r ON r.to_ticket_id=t.id AND r.kind='blocks'
    LEFT JOIN tb_ticket d ON d.id=r.from_ticket_id
    WHERE t.status IN ('ready','running','blocked','waiting_human')
    GROUP BY t.id ORDER BY t.updated_at ASC`).all()
  const links = dependencies(db)
  for (const ticket of tickets) {
    const focus = classify(ticket, now, paused)
    focus.plan = planStep(focus, ticket.changedAt, now, links, !!ticket.automatic, paused, ticket.reason)
    if (focus.plan.group !== 'hold' && focus.plan.stale && focus.reason === 'blocked') focus.next = focus.plan.signal
    result.counts[ticket.status]++
    if (focus.reason === 'held') result.counts.held++
    result.focus.push(focus)
  }
  result.focus.sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason)
    || (a.dueAt ?? Number.POSITIVE_INFINITY) - (b.dueAt ?? Number.POSITIVE_INFINITY) || a.priority.localeCompare(b.priority) || (b.plan?.score ?? 0) - (a.plan?.score ?? 0))
  return result
}

export function signalFor(item: AssistantFocus): string | undefined {
  if (!['overdue', 'soon', 'dependency', 'review'].includes(item.reason)) return undefined
  return [item.identifier, item.reason, item.dueAt].join(':')
}
