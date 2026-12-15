import type { AssistantFocus } from '@openclaude/protocol'
import type { TaskboardDb } from '../taskboard/db/schema.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
type Links = { blockers: string[]; downstream: number }
type Candidate = { identifier: string; createdAt: number; dueDate: number | null }
type Plan = NonNullable<AssistantFocus['plan']>

// A projection, never another copy of the work queue. One SQL snapshot of the
// dependency edges is reused across the whole pass. No ticket body or chat.
export function dependencies(db: TaskboardDb) {
  const links = new Map<string,Links>()
  function entry(key: string) {
    if (!links.has(key)) links.set(key,{ blockers: [], downstream: 0 })
    return links.get(key)!
  }
  const rows = db.prepare<[],{ src:string; dest:string; archived:number|null }>(`
    SELECT a.identifier src,b.identifier dest,p.archived_at archived
    FROM tb_ticket_relation r JOIN tb_ticket a ON a.id=r.from_ticket_id
    JOIN tb_ticket b ON b.id=r.to_ticket_id JOIN tb_project p ON p.id=a.project_id
    JOIN tb_project q ON q.id=b.project_id AND q.archived_at IS NULL
    WHERE r.kind='blocks' AND a.status!='done' AND b.status IN ('ready','running','blocked','waiting_human')
    ORDER BY a.identifier`).all()
  for (const edge of rows) {
    entry(edge.dest).blockers.push(edge.archived == null ? edge.src : '已归档前置')
    if (edge.archived == null) entry(edge.src).downstream++
  }
  return links
}

function urgency(due: number | null, now: number) {
  return due == null ? 0 : due <= now ? 200 : due <= now + DAY ? 100 : 0
}
function weight(t: Candidate, links: Map<string,Links>, now: number) {
  // Aging only breaks ties inside the owner's priority lane.
  return urgency(t.dueDate, now) + Math.min(32, (links.get(t.identifier)?.downstream ?? 0) * 8)
    + Math.min(48, Math.max(0, Math.floor((now - t.createdAt) / DAY)))
}
export function rankReady(db: TaskboardDb, items: Candidate[], now: number) {
  const links = dependencies(db)
  return new Map(items.map(t => [t.identifier, weight(t,links,now)]))
}

export function planStep(item: AssistantFocus, changedAt: number, now: number,
  links: Map<string,Links>, automatic: boolean, paused: boolean, reason?: string | null): Plan {
  const edge = links.get(item.identifier)
  const blockers = edge?.blockers.slice(0,4) ?? []
  const unlocks = edge?.downstream ?? 0
  const elapsed = Math.max(0, now - changedAt)
  const threshold = item.status === 'running' ? 6 * HOUR : item.status === 'blocked' ? 3 * DAY : DAY
  const stale = elapsed >= threshold && item.reason !== 'held'
  const group = (): Plan['group'] => {
    if (item.reason === 'held') return 'hold'
    if (item.status === 'waiting_human') return 'decide'
    if (blockers.length) return 'await'
    if (item.status === 'blocked' || stale && item.status === 'running') return 'prepare'
    if (item.status === 'ready' && automatic && !paused) return 'advance'
    return 'await'
  }
  const lane = group()
  let signal = item.next
  if (lane === 'hold') signal = '等待本人明确恢复，不安排催办'
  else if (lane === 'decide') signal = '核对交付物与验收条件，等本人决定'
  else if (blockers.length) signal = '先核对 ' + blockers.join('、') + '，前置完成后重新排程'
  else if (item.status === 'running' && stale) signal = '核对执行回执与占用，不重复派单'
  else if (item.status === 'blocked') {
    if (item.reason === 'dependency') signal = '前置已完成，核对剩余阻塞；仅本人可解锁'
    else if (/授权|登录|权限|凭证|验证|审批/.test(reason ?? '')) signal = '先备齐申请范围和替代方案，待本人授权'
    else if (/超时|网络|失败|异常|错误|中断/.test(reason ?? '')) signal = '先核对最近失败回执和已产生的结果，再决定是否重试'
    else signal = '核对原阻塞条件及替代路径，仅本人可解锁'
  } else if (lane === 'advance') signal = '交由已启用的看板巡检按原权限和额度推进'
  else if (item.status === 'ready' && stale && !paused) signal = '核对负责人和推进条件；未开启自动执行'
  const next = [changedAt+threshold,changedAt+7*DAY,item.dueAt == null ? 0 : item.dueAt-DAY,item.dueAt ?? 0]
    .filter(t => t>now)
  const nextReview = lane === 'hold' ? null : Math.min(...next,(Math.floor(now / HOUR)+1)*HOUR)
  return { group: lane, signal, nextReview, changedAt, unlocks, blockers, stale,
    score: lane === 'hold' ? -1 : weight({identifier:item.identifier,dueDate:item.dueAt,createdAt:changedAt},links,now) +
      (lane === 'decide' ? 64 : lane === 'advance' ? 32 : 0) + (stale ? 12 : 0) }
}
