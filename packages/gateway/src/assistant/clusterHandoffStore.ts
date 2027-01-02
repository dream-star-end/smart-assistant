import type Database from 'better-sqlite3'
import type { ClusterEdge } from '@openclaude/protocol'
import { randomUUID } from 'node:crypto'
import { redactTraceText } from './clusterRunsStore.js'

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
}

// Professional handoffs share the source terminal transaction. A busy node is not
// a failed delivery. Keep the delegate idempotency key stable across gateway restarts.
export class ClusterHandoffStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_cluster_handoffs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, edge_id TEXT NOT NULL,
      target_id TEXT NOT NULL, run_id TEXT NOT NULL, operation TEXT NOT NULL,
      source_name TEXT NOT NULL, summary TEXT NOT NULL, hop_depth INTEGER NOT NULL,
      root_chain_id TEXT NOT NULL, UNIQUE(user_id,edge_id,run_id));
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
  }

  enqueue(edge: ClusterEdge, input: HandoffContext): boolean {
    return this.db.prepare(`INSERT INTO assistant_cluster_handoffs
      (user_id,edge_id,target_id,run_id,operation,source_name,summary,hop_depth,root_chain_id)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,edge_id,run_id) DO NOTHING`)
      .run(input.userId, edge.id, edge.toNodeId, input.runId, randomUUID(), input.nodeName,
        redactTraceText(input.summary, 4000), input.hopDepth, input.rootChainId).changes > 0
  }

  // One eligible entry per owner/target per pass. A cooling edge cannot block
  // independent sources. Rechecking the operation after awaits fences stale scans.
  ready(now: number, uid?: string): PendingHandoff[] {
    return this.db.prepare<[string | null,string | null,number],PendingHandoff>(`
      SELECT user_id AS userId,edge_id AS edgeId,target_id AS targetId,run_id AS runId,
        operation,source_name AS nodeName,summary,hop_depth AS hopDepth,root_chain_id AS rootChainId
      FROM assistant_cluster_handoffs WHERE seq IN (
        SELECT MIN(h.seq) FROM assistant_cluster_handoffs h
        JOIN assistant_cluster_edges e ON e.user_id=h.user_id AND e.id=h.edge_id
        JOIN assistant_cluster_nodes n ON n.user_id=h.user_id AND n.id=h.target_id
        WHERE (? IS NULL OR h.user_id=?) AND n.status IN ('sleep','error') AND n.active_job_id IS NULL
          AND (e.last_fired_at IS NULL OR e.cooldown_minutes=0 OR e.last_fired_at+e.cooldown_minutes*60000<=?)
        GROUP BY h.user_id,h.target_id
      ) ORDER BY seq`).all(uid ?? null, uid ?? null, now)
  }

  pending(item: PendingHandoff): boolean {
    return !!this.db.prepare(`SELECT 1 FROM assistant_cluster_handoffs
      WHERE user_id=? AND edge_id=? AND run_id=? AND operation=?`)
      .get(item.userId, item.edgeId, item.runId, item.operation)
  }

  remove(item: PendingHandoff): void {
    this.db.prepare(`DELETE FROM assistant_cluster_handoffs
      WHERE user_id=? AND edge_id=? AND run_id=? AND operation=?`)
      .run(item.userId, item.edgeId, item.runId, item.operation)
  }
}
