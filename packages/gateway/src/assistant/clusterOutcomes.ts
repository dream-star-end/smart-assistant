import { randomUUID } from 'node:crypto'
import type { ClusterOutcome, ClusterOutcomeState, ClusterWorkEntry } from '@openclaude/protocol'
import type Database from 'better-sqlite3'
import {
  type ExperiencePlan,
  type ReviewRecord,
  applyExperience,
  clearReview,
  recoveryEvidence,
} from './clusterReviewPolicy.js'
import { redactTraceText } from './clusterRunsStore.js'

type Db = Database.Database
type Step = ClusterOutcome['history'][number]
type Source = Pick<
  ClusterOutcome,
  'title' | 'summary' | 'nextStep' | 'kind' | 'count' | 'merged'
> & {
  nodeId: string
  runId: string
  seq: number
  at: number
}

// Materialized by owner + explicit topic. Reports without a stable key must
// never be merged by title similarity, task references, or model guesses.
export interface OutcomeRecord extends ReviewRecord {
  id: string
  key: string
  version: number
  state: ClusterOutcomeState
  lastSeq: number
  firstAt: number
  updatedAt: number
  owner: string
  topic?: string
  ticket?: { id: string; identifier: string; status: string }
  evidence?: string
  sources: Source[]
  history: Step[]
}
const labels: Record<ClusterWorkEntry['kind'], string> = {
  alert: '重要告警',
  escalate: '请求协调',
  update: '跟进进展',
  resolved: '报告恢复',
  failure: '巡检异常',
  report: '岗位报告',
  question: '问题',
  reply: '答复',
}

function brief(text: string, kind: ClusterWorkEntry['kind']) {
  const lines = redactTraceText(text, 2000)
    .split('\n')
    .map((line) =>
      line
        .replace(/^[\s#>*•-]+/u, '')
        .replace(/\*\*|`/g, '')
        .trim(),
    )
    .filter(Boolean)
  // Before structured reports, many entries led with a timestamp and a
  // heading such as “一、核验结论”. Prefer the actual finding below it.
  const content = lines.filter(
    (line) =>
      !/^(?:(?:巡检|核查|报告|检查|对账|核验|复核)时间[:：]|[一二三四五六七八九十]+、)/u.test(line),
  )
  const headline = content[0] ?? lines[0] ?? labels[kind]
  const title = headline
    .replace(/^(?:标题|结论)(?:（[^）]*）)?[:：]\s*/u, '')
    .replace(/^\d+[.、]\s+/u, '')
    .replace(/｜\d{4}-\d\d-\d\d \d\d:\d\d[^：｜]*?(?=：|$)/u, '')
  const impact = lines
    .find((line) => /^(影响|现状)[:：]/u.test(line))
    ?.replace(/^[^:：]+[:：]\s*/u, '')
  const next = lines
    .find((line) => /^(下一步|建议|验收要求)[:：]/u.test(line))
    ?.replace(/^[^:：]+[:：]\s*/u, '')
  const detail = content
    .filter(
      (line) => !/^(标题|影响|下一步|建议|巡检时间|核验时间|报告时间|核查时间)[:：]/u.test(line),
    )
    .filter((line) => line !== headline)
    .join(' ')
  return {
    title: title.slice(0, 64) || labels[kind],
    summary: (impact || (title.length > 64 ? title : detail) || title).slice(0, 240),
    nextStep: next?.slice(0, 160) ?? '',
  }
}

export function remember(record: OutcomeRecord, step: Step): void {
  record.history = [step, ...record.history].slice(0, 10)
  record.updatedAt = Math.max(step.at, record.updatedAt)
}

export function saveOutcome(db: Db, uid: string, record: OutcomeRecord): void {
  record.version++
  db.prepare(`INSERT INTO assistant_cluster_outcomes(user_id,id,group_key,last_seq,record)
    VALUES(?,?,?,?,?) ON CONFLICT(user_id,id) DO UPDATE SET last_seq=excluded.last_seq, record=excluded.record`).run(
    uid,
    record.id,
    record.key,
    record.lastSeq,
    JSON.stringify(record),
  )
}

export function observeClusterReport(
  db: Db,
  uid: string,
  entry: ClusterWorkEntry,
  plan?: ExperiencePlan,
): void {
  if (entry.route === 'thread' || entry.kind === 'question' || entry.kind === 'reply') return
  const { id: seq, topic, nodeId, runId, at, kind } = entry
  const key = topic ? `topic:${topic}` : `report:${seq}`
  const row = db
    .prepare<[string, string], { record: string }>(
      'SELECT record FROM assistant_cluster_outcomes WHERE user_id=? AND group_key=?',
    )
    .get(uid, key)
  const record: OutcomeRecord = row
    ? JSON.parse(row.record)
    : {
        id: randomUUID(),
        key,
        version: 0,
        state: 'open',
        owner: nodeId,
        firstAt: at,
        updatedAt: at,
        topic: topic || undefined,
        lastSeq: 0,
        sources: [],
        history: [],
      }
  if (seq <= record.lastSeq) return
  record.lastSeq = seq
  const prev = record.sources.find((source) => source.nodeId === nodeId)
  const merged = entry.route === 'merged'
  const source =
    merged && prev
      ? prev
      : {
          ...brief(entry.text, kind),
          kind,
          seq,
          at,
          runId,
          nodeId,
        }
  record.sources = [
    ...record.sources.filter((s) => s.nodeId !== nodeId),
    { ...source, count: (prev?.count ?? 0) + 1, merged: (prev?.merged ?? 0) + Number(merged) },
  ]
  if (!merged || !row) {
    let label = labels[kind]
    if (plan?.repeated) {
      label = '同一体验变化 · 已留档'
    } else if (kind === 'resolved') {
      if (record.state !== 'closed' && (!record.ticket || record.ticket.status === 'done'))
        record.state = 'verify'
    } else if (
      record.state === 'closed' ||
      (record.state === 'verify' && ['alert', 'escalate', 'failure'].includes(kind))
    ) {
      label = record.state === 'closed' ? '新进展 · 重新打开' : '复验时发现异常'
      record.state = 'open'
      record.evidence = undefined
      // A previous completed task is not evidence for a recurrence.
      if (record.ticket?.status === 'done') {
        label += `（原任务 ${record.ticket.identifier}）`
        record.ticket = undefined
      }
    }
    if (plan) label = applyExperience(record, plan, entry) ?? label
    remember(record, { at, label, nodeId, runId, text: plan?.verified ?? source.title })
  }
  saveOutcome(db, uid, record)
}

export function initializeClusterOutcomes(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS assistant_cluster_outcomes (
    user_id TEXT NOT NULL, id TEXT NOT NULL, group_key TEXT NOT NULL,
    last_seq INTEGER NOT NULL, record TEXT NOT NULL,
    PRIMARY KEY(user_id,id), UNIQUE(user_id,group_key));
    CREATE INDEX IF NOT EXISTS assistant_cluster_outcomes_seq ON assistant_cluster_outcomes(user_id,last_seq);
    CREATE INDEX IF NOT EXISTS assistant_cluster_outcomes_linked ON assistant_cluster_outcomes(user_id)
    WHERE json_extract(record,'$.ticket.id') IS NOT NULL`)
  // Also handles a rollback to an older writer. Projection only: do not replay
  // delegation or receipts. Archived sources are filtered when serving a snapshot.
  const unseen = db
    .prepare<[], ClusterWorkEntry & { uid: string }>(`SELECT user_id uid,seq AS id,
    node_id nodeId,run_id runId,at,kind,text,topic,route FROM assistant_cluster_journal j
    WHERE route!='thread' AND kind NOT IN ('question','reply') AND seq>COALESCE(
      (SELECT MAX(last_seq) FROM assistant_cluster_outcomes o WHERE o.user_id=j.user_id),0)
    ORDER BY seq`)
    .all()
  if (unseen.length)
    db.transaction(() => {
      for (const entry of unseen) observeClusterReport(db, entry.uid, entry)
    })()
}

export function readOutcomes(db: Db, uid: string): OutcomeRecord[] {
  return db
    .prepare<[string], { record: string }>(
      'SELECT record FROM assistant_cluster_outcomes WHERE user_id=? ORDER BY last_seq DESC',
    )
    .all(uid)
    .map((row) => JSON.parse(row.record))
}

export function purgeOutcomes(db: Db, uid: string, nodeId: string): void {
  for (const item of readOutcomes(db, uid)) {
    if (
      item.owner !== nodeId &&
      !item.sources.some((s) => s.nodeId === nodeId) &&
      !item.history.some((step) => step.nodeId === nodeId)
    )
      continue
    if (item.reviewNodeId === nodeId) clearReview(item)
    item.sources = item.sources.filter((s) => s.nodeId !== nodeId)
    item.history = item.history.filter((step) => step.nodeId !== nodeId)
    if (!item.sources.length) {
      db.prepare('DELETE FROM assistant_cluster_outcomes WHERE user_id=? AND id=?').run(
        uid,
        item.id,
      )
    } else {
      if (item.owner === nodeId) item.owner = item.sources[0]!.nodeId
      saveOutcome(db, uid, item)
    }
  }
}

// Reclassify existing open work once without replaying reports, rewriting
// receipts or certifying anything on behalf of the user. Only verifiable,
// unlinked recoveries from the duty owner can be filed automatically.
export function adoptExperience(db: Db, uid: string) {
  const verified = db.prepare<[string, number, string], { text: string }>(`
    SELECT j.text FROM assistant_cluster_journal j
    JOIN assistant_cluster_runs r ON r.user_id=j.user_id AND r.run_id=j.run_id AND r.node_id=j.node_id
    WHERE j.user_id=? AND j.seq=? AND j.node_id=? AND j.kind='resolved' AND j.route!='thread'
    AND r.status='completed' AND r.trigger_kind='interval'`)
  let changed = false
  for (const row of readOutcomes(db, uid)) {
    if (row.experience || row.state === 'closed') continue
    row.experience = true
    if (row.state === 'open') row.state = 'following'
    const old =
      row.topic && !row.ticket && row.state === 'verify'
        ? verified.get(uid, row.lastSeq, row.owner)
        : undefined
    const proof = old && recoveryEvidence(old.text)
    if (proof) {
      row.state = 'closed'
      row.evidence = proof
      remember(row, {
        at: row.updatedAt,
        nodeId: row.owner,
        label: '已核对历史恢复证据 · 自动销项',
        text: proof,
      })
    }
    saveOutcome(db, uid, row)
    changed = true
  }
  return changed
}
