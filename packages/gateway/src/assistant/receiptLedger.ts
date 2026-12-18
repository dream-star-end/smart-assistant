import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { AssistantRouteDecision } from '@openclaude/protocol'
import type { DelegateJobSnapshot } from '../delegate/jobsTypes.js'

const MIN = 60_000
const hash = (input: string) => createHash('sha256').update(input).digest('hex')
export const sendJobId = (uid: string, session: string, op: string) =>
  'as-' + hash(JSON.stringify([uid, session, op])).slice(0, 32)
export type Proof = 'completed' | 'failed' | 'not_accepted' | 'interrupted' | 'pending' | 'unknown'
type Row = {
  op: string; kind: string; target: string; agent: string; decision: string; attempts: number
  job: string; created: number; proof: string; checked: number; reviewed: number
}
type Ports = {
  read: (session: string, job: string) => Promise<Proof>
  lookup: (op: string) => DelegateJobSnapshot | undefined
  active: (op: string) => boolean
  stop: () => boolean
}

// Intent is committed before transport. Never infer success from queue disappearance,
// agent name or latest message. No prompt, transcript or credentials in this journal.
export class ReceiptLedger {
  constructor(private db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_proofs(
      uid TEXT NOT NULL, op TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, agent TEXT NOT NULL,
      decision TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0, proof TEXT NOT NULL DEFAULT 'pending', reviewed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(uid,op));
      CREATE INDEX IF NOT EXISTS assistant_proof_due ON assistant_proofs(uid,retry_at);`)
  }
  expectSend(uid: string, op: string, target: {sessionId: string; agentId: string}) {
    this.expect(uid, op, 'send', target.sessionId, target.agentId)
  }
  expectDelegate(uid: string, op: string, parent: string, decision: AssistantRouteDecision) {
    this.expect(uid, op, 'delegate', parent, decision.targetAgentId, JSON.stringify(decision))
  }
  private expect(uid: string, op: string, kind: string, target: string, agent: string, decision = 'null') {
    this.db.prepare('INSERT INTO assistant_proofs(uid,op,kind,target,agent,decision) VALUES(?,?,?,?,?,?)')
      .run(uid, op, kind, target, agent, decision)
  }
  forget(uid: string, op: string) {
    this.db.prepare('DELETE FROM assistant_proofs WHERE uid=? AND op=?').run(uid, op)
  }
  // Newly journaled delegates can disappear transiently while the durable
  // store rebuilds. Absence is not a terminal outcome. The legacy orphan
  // reconciler may only synthesize errors for operations without a journal.
  observeDelegate(uid: string, op: string, present: boolean, now: number) {
    const state = present ? 'pending' : 'unknown'
    const row = this.db.prepare<[string,string],{proof:string}>(
      "SELECT proof FROM assistant_proofs WHERE uid=? AND op=? AND kind='delegate'").get(uid,op)
    if (!row) return false
    if (row.proof !== state) {
      this.db.prepare("UPDATE assistant_proofs SET proof=?,checked=?,reviewed=0 WHERE uid=? AND op=? AND kind='delegate'")
        .run(state,now,uid,op)
    }
    return true
  }
  private rows(uid: string, where: string, ...params: number[]) {
    return this.db.prepare<unknown[], Row>(`SELECT p.*,o.created_at created,o.job_id job
      FROM assistant_proofs p JOIN assistant_operations o ON p.uid=o.user_id AND p.op=o.operation_id
      WHERE p.uid=? AND ${where}`).all(uid, ...params)
  }

  async reconcile(uid: string, now: number, io: Ports) {
    // Missing historical anchors cannot be reconstructed safely. Keep the original
    // idempotency fence even when a user acknowledges the incident.
    this.db.prepare(`INSERT OR IGNORE INTO assistant_proofs(uid,op,kind,target,agent,decision,proof,checked)
      SELECT user_id,operation_id,'unknown','','','null','unknown',? FROM assistant_operations
      WHERE user_id=? AND job_id='' AND status='queued' AND updated_at<=?`).run(now, uid, now - 15 * MIN)
    const rows = this.rows(uid, `p.kind!='unknown' AND p.proof IN ('pending','unknown')
      AND p.retry_at<=? AND o.created_at<=? AND (p.kind='send' OR o.job_id='')
      ORDER BY p.retry_at, o.created_at LIMIT 8`, now, now - MIN)
    for (const r of rows) {
      if (io.stop()) return
      if (io.active(r.op)) continue
      const job = sendJobId(uid, r.target, r.op)
      let proof: Proof = 'unknown'
      let adopted: DelegateJobSnapshot | undefined
      if (r.kind === 'send') {
        if (!r.job || r.job === job) {
          try { proof = await io.read(r.target, job) } catch { proof = 'unknown' }
        }
      } else {
        let found: DelegateJobSnapshot | undefined
        try { found = io.lookup(r.op) } catch { found = undefined }
        if (found?.idempotencyKey === r.op && found.agentId === r.agent &&
          found.parentSessionKey === r.target && found.callback === 'origin-inject' &&
          (!found.callbackOriginSessionKey || found.callbackOriginSessionKey === r.target) &&
          !!found.callbackOriginUserId && [uid, 'c:' + uid].includes(found.callbackOriginUserId) &&
          found.createdAt != null && found.createdAt >= r.created) {
          adopted = found
          proof = 'pending'
        }
      }
      if (io.stop()) return
      const backoff = Math.min(360, 5 * 2 ** Math.min(r.attempts, 7))
      this.db.transaction(() => {
        const fresh = this.db.prepare(`UPDATE assistant_proofs SET checked=?,attempts=attempts+1,
          retry_at=?,reviewed=CASE WHEN proof=? THEN reviewed ELSE 0 END,proof=?
          WHERE uid=? AND op=? AND attempts=?`).run(now, now + backoff * MIN, proof, proof, uid, r.op, r.attempts)
        if (!fresh.changes || r.job || (!adopted && proof === 'unknown')) return
        // For sends the operation tracks acceptance, not the target's execution.
        // A negative terminal proof is not an accepted submission.
        this.db.prepare(`UPDATE assistant_operations SET job_id=?,agent_id=?,session_key=?,status=?,
          route_decision_json=?,updated_at=? WHERE user_id=? AND operation_id=? AND job_id='' AND status='queued'`)
          .run(adopted?.id ?? job, r.agent, adopted ? adopted.sessionKey ?? null : `agent:${r.agent}:webchat:dm:${r.target}`,
            adopted ? 'running' : proof === 'not_accepted' ? 'failed' : 'completed', r.decision, now, uid, r.op)
      })()
    }
  }

  review(uid: string, key: string, now: number) {
    const row = this.issues(uid, now).find(r => this.key(uid,r) === key)
    if (!row) return false
    return this.db.prepare('UPDATE assistant_proofs SET reviewed=1 WHERE uid=? AND op=? AND proof=?')
      .run(uid, row.op, row.proof).changes === 1
  }
  private key(uid: string, r: Row) { return hash(JSON.stringify([uid, r.op, r.proof, r.created])) }
  private issues(uid: string, now: number) {
    return this.rows(uid, `p.reviewed=0 AND (p.kind='send' OR o.job_id='' OR
        (p.kind='delegate' AND p.proof='unknown' AND o.status IN ('running','queued')))
      AND (p.proof IN ('failed','interrupted','not_accepted') OR
        (p.proof IN ('unknown','pending') AND o.created_at<=?))
      ORDER BY CASE WHEN p.kind='unknown' THEN 1 ELSE 0 END, o.created_at, p.op`, now - 15 * MIN)
  }
  snapshot(uid: string, now: number) {
    const problems = this.issues(uid, now)
    const ok = this.rows(uid,"p.kind='send' AND p.proof='completed' AND p.checked>=? ORDER BY p.checked DESC", now - 1440 * MIN)
    const messages: Record<string,string> = {
      unknown: '缺少可核实回执，不自动重发', pending: '仍待核实，未重复派单',
      failed: '目标回合执行失败', interrupted: '目标回合中断', not_accepted: '目标未受理',
      completed: '目标回合已结束，业务结果仍以验收为准',
    }
    const receipts = [...problems.slice(0, 6), ...ok.slice(0, 2)].map(r => ({
      key: this.key(uid, r), issue: r.proof !== 'completed', at: r.created,
      ...(r.kind === 'unknown' ? { historical: true } : {}),
      label: (r.kind === 'send' ? '跨会话' : r.kind === 'delegate' ? '委派' : '历史操作') + ' · ' + this.key(uid, r).slice(0, 6),
      detail: messages[r.proof]!,
    }))
    const routing = this.db.prepare<[string], {source:string;tier:string;model:string;mode:string;at:number}>(`
      SELECT json_extract(decision,'$.source') source,json_extract(decision,'$.complexityTier') tier,
      json_extract(decision,'$.recommendedModel') model,json_extract(decision,'$.execMode') mode,o.created_at AS at
      FROM assistant_proofs p JOIN assistant_operations o ON o.operation_id=p.op AND o.user_id=p.uid
      WHERE p.uid=? AND p.kind='delegate' AND o.job_id!='' ORDER BY o.created_at DESC LIMIT 5`).all(uid)
    return { unresolved: problems.length, delivered: ok.length, receipts, routing }
  }
}
