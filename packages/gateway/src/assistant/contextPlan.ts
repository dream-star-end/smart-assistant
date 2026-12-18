import type { AssistantFocus } from '@openclaude/protocol'
import type { TaskboardDb } from '../taskboard/db/schema.js'
import { inspectQueue } from './officeQueue.js'
import { label, matchTopic, type Fact, type Need } from './contextPolicy.js'

// Surface the first actionable prerequisite instead of suggesting a blocked
// downstream action. The existing board remains the sole execution authority.
function dependencyPath(root: AssistantFocus, all: Map<string, AssistantFocus>) {
  const path = [root.identifier]
  let item = root
  for (let i = 0; i < 6; i++) {
    const id = item.plan?.blockers[0]
    if (!id) return path.length > 1 ? path : undefined
    if (path.includes(id)) return [...path, '循环依赖，需核实']
    const prior = all.get(id)
    if (!prior) return [...path, '前置未就绪']
    path.push(id)
    if (prior.plan?.group === 'hold') return [...path, '已暂停，不催办']
    item = prior
  }
  return [...path, '其余依赖待核对']
}

export function boardPlan(db: TaskboardDb, query: string, need: Need, now: number): Fact[] {
  const queue = inspectQueue(db, now)
  const byId = new Map(queue.focus.map((item) => [item.identifier, item]))
  const facts: Fact[] = []
  if (need.overview)
    facts.push({
      id: 'totals',
      data: { 在办分布: queue.counts, 巡检: queue.board, 范围: '优先事项摘要，非完整清单' },
    })
  const relevance = matchTopic(query)
  const selected = queue.focus
    .map((item, index) => ({ item, index, score: relevance(item.title) }))
    .filter(({ item, score }) =>
      need.ids.length
        ? need.ids.includes(item.identifier)
        : need.blocked
          ? item.status === 'blocked' || !!item.plan?.blockers.length
          : need.overview
            ? item.plan?.group !== 'hold'
            : score > 0,
    )
    .sort((a, b) => b.score - a.score || a.index - b.index)
  for (const { item } of selected.slice(0, need.overview ? 8 : 4)) {
    const p = item.plan
    const hold = p?.group === 'hold'
    facts.push({
      id: `board:${item.identifier}`,
      mutable: true,
      data: {
        任务单: item.identifier,
        标题: label(item.title, 68),
        状态: item.status,
        ...(hold ? { 已暂停: true } : {}),
        优先级: item.priority,
        期限: item.dueAt ? new Date(item.dueAt).toISOString() : undefined,
        阶段: p?.group,
        先核对: hold ? undefined : dependencyPath(item, byId),
        影响后续: p?.unlocks || undefined,
        下一步: p?.signal ?? item.next,
        最近变动: p?.changedAt,
      },
    })
  }
  for (const id of need.ids) {
    if (byId.has(id)) continue
    const row = db
      .prepare<[string], { title: string; status: string; at: number; audit: number }>(
        'SELECT t.title,t.status,t.updated_at at,EXISTS(SELECT 1 FROM tb_ticket_activity a ' +
          "WHERE a.ticket_id=t.id AND a.action='close_audit') audit FROM tb_ticket t " +
          'JOIN tb_project p ON t.project_id=p.id WHERE p.archived_at IS NULL AND t.identifier=?',
      )
      .get(id)
    facts.push({
      id: `ticket:${id}`,
      data: row
        ? {
            任务单: id,
            标题: label(row.title),
            状态: row.status,
            最近变动: row.at,
            有关单记录: !!row.audit,
            边界: '不自动重开或批准',
          }
        : { 任务单: id, 状态: '未核实，勿推断' },
    })
  }
  return facts
}
