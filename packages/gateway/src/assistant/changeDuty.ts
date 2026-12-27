import { createHash } from 'node:crypto'
import { loadRunHistoryStrict } from '../storageSeam/cronHistory.js'
import type { CronJob } from '../cronTypes.js'
import { ASSISTANT_DUTY_PREFIX } from '../contracts/assistantDuty.js'
import type { TaskboardDb } from '../taskboard/db/schema.js'
import { personalBoard } from './officeQueue.js'

export const CHANGE_PREFIX = ASSISTANT_DUTY_PREFIX + 'changes-'
export { REPORT_PREFIX } from '../contracts/assistantDuty.js'

export function isChangeDuty(job: CronJob): boolean {
  return job.id.startsWith(CHANGE_PREFIX)
}

// No transcript, raw comments or per-tick wall clock in the fingerprint.
// Include a deadline edge even when no one has edited the ticket.
export function projectDigest(db: TaskboardDb | null, project: string, now: number): string | null {
  if (!db || !db.prepare('SELECT 1 FROM tb_project WHERE id=? AND archived_at IS NULL').get(project)) return null
  const rows = db.prepare(`SELECT t.id,t.status,t.version,t.priority,t.due_date,t.stage_id,
    CASE WHEN t.due_date IS NULL OR t.status IN ('done','canceled') THEN 0
         WHEN t.due_date<=? THEN 2 WHEN t.due_date<=? THEN 1 ELSE 0 END deadline,
    (SELECT count(*) FROM tb_ticket_comment c WHERE c.ticket_id=t.id) comments,
    (SELECT max(c.created_at) FROM tb_ticket_comment c WHERE c.ticket_id=t.id) latest,
    (SELECT count(*) FROM tb_ticket_relation r JOIN tb_ticket d ON d.id=r.from_ticket_id
      WHERE r.to_ticket_id=t.id AND r.kind='blocks' AND d.status!='done') dependencies
    FROM tb_ticket t WHERE t.project_id=? ORDER BY t.id`).all(now, now + 86_400_000, project)
  return createHash('sha256').update(JSON.stringify([project, rows])).digest('hex')
}

export async function checkDutyChange(job: CronJob, read = personalBoard) {
  if (!isChangeDuty(job) || !job.sourceUserId || !job.createdAt || job.agent !== 'main' ||
    job.deliver !== 'local' || job.resume !== 'isolated' || job.projectMode !== 'fixed' ||
    !job.boardProjectId || !/^[a-f0-9]{64}$/.test(job.officeBaseline ?? '')) return null
  const history = (await loadRunHistoryStrict())[job.id] ?? []
  const prior = history.find(run => run.jobId === job.id && run.startedAt >= job.createdAt! &&
    (run.status === 'succeeded' || run.status === 'silent') && run.officeCheck)
  const digest = projectDigest(read(), job.boardProjectId, Date.now())
  if (!digest) return null
  return { digest, skipped: digest === (prior?.officeCheck?.digest ?? job.officeBaseline) }
}
