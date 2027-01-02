import { randomUUID } from 'node:crypto'
import type { ClusterEdge, ClusterNode } from '@openclaude/protocol'
import type Database from 'better-sqlite3'
import { redactTraceText } from './clusterRunsStore.js'
import { nextLocalMidnight, reservedIntervalSlots } from './clusterWakeBudget.js'

export interface HandoffContext {
  userId: string
  nodeName: string
  summary: string
  hopDepth: number
  rootChainId: string
  runId: string
}

export interface PendingHandoff extends HandoffContext {
  edgeId: string
  targetId: string
  operation: string
  expiresAt: number
}

const HANDOFF_COLUMNS = `user_id AS userId,edge_id AS edgeId,target_id AS targetId,run_id AS runId,
        operation,source_name AS nodeName,summary,hop_depth AS hopDepth,root_chain_id AS rootChainId,expires_at AS expiresAt`

// Professional handoffs share the source terminal transaction. A busy node is not
// a failed delivery. Keep the delegate idempotency key stable across gateway restarts.
export class ClusterHandoffStore {
  constructor(
    private readonly db: Database.Database,
    private readonly offset: (uid: string) => number,
    now: () => number,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_cluster_handoffs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, edge_id TEXT NOT NULL,
      target_id TEXT NOT NULL, run_id TEXT NOT NULL, operation TEXT NOT NULL,
      source_name TEXT NOT NULL, summary TEXT NOT NULL, hop_depth INTEGER NOT NULL,
      root_chain_id TEXT NOT NULL, expires_at INTEGER, UNIQUE(user_id,edge_id,run_id));
      CREATE INDEX IF NOT EXISTS assistant_cluster_handoffs_target
        ON assistant_cluster_handoffs(user_id,target_id,seq);
      CREATE TRIGGER IF NOT EXISTS assistant_cluster_disconnect AFTER DELETE ON assistant_cluster_edges
      BEGIN
        DELETE FROM assistant_cluster_handoffs WHERE user_id=OLD.user_id AND edge_id=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS assistant_cluster_reroute AFTER UPDATE OF label,trigger ON assistant_cluster_edges
      WHEN NEW.label!=OLD.label OR NEW.trigger!=OLD.trigger
      BEGIN
        DELETE FROM assistant_cluster_handoffs WHERE user_id=OLD.user_id AND edge_id=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS assistant_cluster_cancel_handoffs
      AFTER UPDATE OF status,target_agent_id ON assistant_cluster_nodes
      WHEN NEW.status='paused' OR NEW.target_agent_id!=OLD.target_agent_id
      BEGIN
        DELETE FROM assistant_cluster_handoffs WHERE user_id=OLD.user_id AND edge_id IN
          (SELECT id FROM assistant_cluster_edges WHERE user_id=OLD.user_id
           AND (from_node_id=OLD.id OR to_node_id=OLD.id));
      END;`)
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('assistant_cluster_handoffs') WHERE name='expires_at'",
        )
        .get()
    ) {
      db.exec('ALTER TABLE assistant_cluster_handoffs ADD COLUMN expires_at INTEGER')
    }
    // Also cover requests queued by an older gateway after rollback. Use the
    // original terminal time, not a fresh lifetime on every gateway restart.
    const legacy = db
      .prepare<[], { seq: number; uid: string; at: number | null }>(`
      SELECT h.seq,h.user_id AS uid,r.finished_at AS at FROM assistant_cluster_handoffs h
      LEFT JOIN assistant_cluster_runs r ON h.user_id=r.user_id AND h.run_id=r.run_id
      WHERE h.expires_at IS NULL`)
      .all()
    const backfill = db.prepare(
      'UPDATE assistant_cluster_handoffs SET expires_at=? WHERE seq=? AND expires_at IS NULL',
    )
    for (const row of legacy) backfill.run(this.deadline(row.uid, row.at ?? now()), row.seq)
  }

  // Allow one full local quota day after today's reset, even for late arrivals.
  private deadline(uid: string, now: number): number {
    const offset = this.offset(uid)
    return nextLocalMidnight(nextLocalMidnight(now, offset), offset)
  }

  waitReason(uid: string, edge: ClusterEdge, target: ClusterNode, now: number): string | undefined {
    if (
      target.scheduleMode === 'interval' &&
      target.nextRunAt !== null &&
      target.nextRunAt <= now
    ) {
      return '定时巡检已到点，巡检优先'
    }
    if (target.wakesToday >= target.maxWakesPerDay) return '今日唤醒名额已用完'
    const reserved =
      target.scheduleMode === 'interval' ? reservedIntervalSlots(target, now, this.offset(uid)) : 0
    if (target.wakesToday + reserved >= target.maxWakesPerDay)
      return `为今天剩余 ${reserved} 次定时巡检预留名额`
    if (
      edge.lastFiredAt !== null &&
      edge.cooldownMinutes > 0 &&
      edge.lastFiredAt + edge.cooldownMinutes * 60_000 > now
    )
      return '连线冷却中'
    if (target.activeJobId || target.status === 'running') return '正在运行'
    return undefined
  }

  enqueue(edge: ClusterEdge, input: HandoffContext & { nowMs: number }): boolean {
    return (
      this.db
        .prepare(`INSERT INTO assistant_cluster_handoffs
      (user_id,edge_id,target_id,run_id,operation,source_name,summary,hop_depth,root_chain_id,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,edge_id,run_id) DO NOTHING`)
        .run(
          input.userId,
          edge.id,
          edge.toNodeId,
          input.runId,
          randomUUID(),
          input.nodeName,
          redactTraceText(input.summary, 4000),
          input.hopDepth,
          input.rootChainId,
          this.deadline(input.userId, input.nowMs),
        ).changes > 0
    )
  }

  expired(now: number, uid?: string): PendingHandoff[] {
    return this.db
      .prepare<[number, string | null, string | null], PendingHandoff>(`
      SELECT ${HANDOFF_COLUMNS}
      FROM assistant_cluster_handoffs WHERE expires_at<=? AND (? IS NULL OR user_id=?) ORDER BY seq`)
      .all(now, uid ?? null, uid ?? null)
  }

  // One eligible entry per owner/target per pass. A cooling edge cannot block
  // independent sources. Rechecking the operation after awaits fences stale scans.
  ready(now: number, uid?: string): PendingHandoff[] {
    return this.db
      .prepare<[string | null, string | null, number, number], PendingHandoff>(`
      SELECT ${HANDOFF_COLUMNS}
      FROM assistant_cluster_handoffs WHERE seq IN (
        SELECT MIN(h.seq) FROM assistant_cluster_handoffs h
        JOIN assistant_cluster_edges e ON e.user_id=h.user_id AND e.id=h.edge_id
        JOIN assistant_cluster_nodes n ON n.user_id=h.user_id AND n.id=h.target_id
        WHERE (? IS NULL OR h.user_id=?) AND n.status IN ('sleep','error') AND n.active_job_id IS NULL AND h.expires_at>?
          AND (e.last_fired_at IS NULL OR e.cooldown_minutes=0 OR e.last_fired_at+e.cooldown_minutes*60000<=?)
        GROUP BY h.user_id,h.target_id
      ) ORDER BY seq`)
      .all(uid ?? null, uid ?? null, now, now)
  }

  pending(item: PendingHandoff): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM assistant_cluster_handoffs
      WHERE user_id=? AND edge_id=? AND run_id=? AND operation=?`)
      .get(item.userId, item.edgeId, item.runId, item.operation)
  }

  remove(item: PendingHandoff): void {
    this.db
      .prepare(`DELETE FROM assistant_cluster_handoffs
      WHERE user_id=? AND edge_id=? AND run_id=? AND operation=?`)
      .run(item.userId, item.edgeId, item.runId, item.operation)
  }
}
