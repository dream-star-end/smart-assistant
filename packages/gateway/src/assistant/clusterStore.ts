import type { ClusterBoardLookup } from './clusterBoard.js'
import { ClusterOutcomeWorkflow } from './clusterOutcomeWorkflow.js'
import { adoptExperience, purgeOutcomes } from './clusterOutcomes.js'
import { ClusterHandoffStore } from './clusterHandoffStore.js'
import { ClusterJournal, reportMode } from './clusterJournal.js'
import { resolveDutyPatch } from './clusterDuty.js'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  CLUSTER_CYCLE_MAX_HOPS, CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES, CLUSTER_DEFAULT_COOLDOWN_MINUTES,
  CLUSTER_DEFAULT_MAX_HOPS, CLUSTER_DEFAULT_MAX_WAKES_PER_DAY, CLUSTER_DEFAULT_TEMPLATES,
  CLUSTER_HUB_NODE_ID, CLUSTER_MAX_EDGES, CLUSTER_MAX_NODES, findCycleEdgeIds, wouldEdgeCreateCycle,
  type AssistantClusterSnapshot, type ClusterEdge, type ClusterEdgeHistoryEntry,
  type ClusterEdgeTrigger, type ClusterLiveEvent, type ClusterNode, type ClusterNodeApproval,
  type ClusterNodeLogEntry, type ClusterNodeRunDetail, type ClusterNodeRunSummary,
  type ClusterNodeStatus, type ClusterNodeWebhookInfo, type ClusterRunStep,
  type ConfigureClusterNodeWebhookRequest, type CreateClusterEdgeRequest,
  type CreateClusterNodeRequest, type PatchClusterEdgeRequest, type PatchClusterNodeRequest,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import {
  CLUSTER_NODE_MIGRATIONS, CLUSTER_STORE_SCHEMA_SQL, DEFAULT_TZ_OFFSET_MINUTES, EDGE_COLUMNS,
  HOUR_MS, HUB_DEFAULT_X, HUB_DEFAULT_Y, MAX_EDGE_HISTORY, MAX_MEMORY_CHARS,
  MAX_STORED_EVENTS_PER_USER, NODE_COLUMNS, SNAPSHOT_RECENT_EVENTS_LIMIT, STARTER_EDGES,
  STARTER_NODES, computeClusterStats, computeRelayoutCoords, dayKey, decodeEdge, decodeEvent,
  decodeNode, findFreeNodeCoords, normalizeCooldownMinutes, normalizeEdgeTrigger, normalizeMaxHops,
  normalizeText, prependNodeLog, resolveCreateNodeValues, resolvePatchEdgeValues,
  safeParseJsonArray, type RawEdgeRow, type RawEventRow, type RawNodeRow,
} from './clusterStoreHelpers.js'
import {
  appendRunStepRow, completeNodeRunRow, createNodeRunRow, deleteNodeRunRows, getNodeRunDetailRow,
  listNodeRunRows, rebindNodeRunJobRow, updateNodeRunProgressRow,
  type CompleteNodeRunInput, type CreateNodeRunInput, type UpdateNodeRunProgressInput,
} from './clusterRunsStore.js'
import {
  CLUSTER_WEBHOOK_INDEX_SQL, configureNodeWebhookRow, deleteNodeWebhookRow,
  recordNodeWebhookOutcomeRow, type RecordNodeWebhookOutcomeInput,
} from './clusterWebhook.js'

const INSERT_NODE_SQL = `INSERT INTO assistant_cluster_nodes (
  user_id, id, name, role, icon, is_hub, target_agent_id, model_tier, model, duty, memory, x, y,
  status, schedule_mode, interval_hours, next_run_at, wakes_today, wakes_day_key,
  max_wakes_per_day, active_job_id, active_run_id, active_hop_depth, live_bubble, last_summary,
  last_run_at, last_run_id, last_model, logs_json, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'sleep', ?, ?, ?, 0, ?, ?, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, '[]', ?, ?)`

const INSERT_EDGE_SQL = `INSERT INTO assistant_cluster_edges (
  user_id, id, from_node_id, to_node_id, label, trigger,
  cooldown_minutes, max_hops, last_fired_at, history_json, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?)`

export interface CreateClusterNodeResult {
  readonly node: ClusterNode; readonly createdEdge?: ClusterEdge
  readonly cycleDetected?: boolean; readonly clampedMaxHops?: number
}
export interface CreateClusterEdgeResult {
  readonly edge: ClusterEdge; readonly cycleDetected: boolean; readonly clampedMaxHops?: number
}
export interface PatchClusterEdgeResult {
  readonly edge: ClusterEdge; readonly cycleDetected: boolean; readonly clampedMaxHops?: number
}
export interface RecordNodeWakeInput {
  readonly jobId: string; readonly runId?: string | null; readonly model?: string | null
  readonly reason: string; readonly bubble?: string | null; readonly hopDepth?: number; readonly nowMs?: number
}
export interface RecordNodeTerminalInput {
  readonly jobId?: string; readonly model?: string | null; readonly status: 'sleep' | 'error'
  readonly silent?: boolean; readonly summary: string; readonly nowMs?: number
}
export interface RecordEdgeFiredInput {
  readonly trial?: boolean; readonly text: string; readonly blockedReason?: string; readonly nowMs?: number
}
export type AppendClusterLiveEventInput = Omit<ClusterLiveEvent, 'id' | 'at'> & {
  readonly id?: string; readonly at?: number
}

export class AssistantClusterStore {
  readonly journal: ClusterJournal
  readonly outcomes: ClusterOutcomeWorkflow
  readonly handoffs: ClusterHandoffStore
  private readonly now: () => number

  constructor(
    private readonly db: Database.Database,
    opts?: { now?: () => number },
  ) {
    this.now = opts?.now ?? Date.now
    this.db.exec(CLUSTER_STORE_SCHEMA_SQL)
    const colNames = new Set(
      this.db.prepare<[], { name: string }>('PRAGMA table_info(assistant_cluster_nodes)').all().map((c) => c.name),
    )
    for (const [col, sql] of CLUSTER_NODE_MIGRATIONS) {
      if (!colNames.has(col)) this.db.exec(sql)
    }
    this.db.exec(CLUSTER_WEBHOOK_INDEX_SQL)
    this.journal = new ClusterJournal(db)
    this.outcomes = new ClusterOutcomeWorkflow(db, (uid, now) => this.bumpRevision(uid, now))
    this.handoffs = new ClusterHandoffStore(db, uid => this.getUserTimezoneOffset(uid), this.now)
  }

  private experienceOwner?: string

  // Scoped by the personal gateway's canonical coordination identity, never
  // chosen by a report, webhook, HTTP caller or a commercial agent.
  enableExperienceReview(uid: string): void {
    if (this.experienceOwner === uid) return
    const now = this.now()
    this.db.transaction(() => {
      if (adoptExperience(this.db, uid)) this.bumpRevision(uid, now)
    }).immediate()
    this.experienceOwner = uid
  }

  experienceOnly(uid: string): boolean {
    return this.experienceOwner === uid
  }

  private getUserTimezoneOffset(userId: string): number {
    try {
      const row = this.db
        .prepare<[string], { tz: number }>('SELECT timezone_offset_minutes AS tz FROM assistant_preferences WHERE user_id=?')
        .get(userId)
      if (row && typeof row.tz === 'number' && Number.isFinite(row.tz)) return row.tz
    } catch {
      // assistant_preferences table may not exist in isolated test DBs
    }
    return DEFAULT_TZ_OFFSET_MINUTES
  }

  private userDayKey(userId: string, nowMs = this.now()): string {
    return dayKey(nowMs, this.getUserTimezoneOffset(userId))
  }

  private getRawNode(userId: string, nodeId: string): RawNodeRow | undefined {
    return this.db
      .prepare<[string, string], RawNodeRow>(`SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE user_id=? AND id=?`)
      .get(userId, nodeId)
  }

  private getRawEdge(userId: string, edgeId: string): RawEdgeRow | undefined {
    return this.db
      .prepare<[string, string], RawEdgeRow>(`SELECT ${EDGE_COLUMNS} FROM assistant_cluster_edges WHERE user_id=? AND id=?`)
      .get(userId, edgeId)
  }

  private decodeMultiUserNodes(rows: RawNodeRow[], nowMs: number): Array<{ userId: string; node: ClusterNode }> {
    const dayByUser = new Map<string, string>()
    return rows.map((row) => {
      let today = dayByUser.get(row.userId)
      if (!today) {
        today = this.userDayKey(row.userId, nowMs)
        dayByUser.set(row.userId, today)
      }
      return { userId: row.userId, node: decodeNode(row, today) }
    })
  }

  private bumpRevision(userId: string, nowMs: number): { revision: number; updatedAt: number } {
    this.db
      .prepare(
        `INSERT INTO assistant_cluster_meta (user_id, revision, updated_at) VALUES (?, 1, ?)
         ON CONFLICT(user_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at`,
      )
      .run(userId, nowMs)
    return this.getMeta(userId, nowMs)
  }

  private getMeta(userId: string, nowMs: number): { revision: number; updatedAt: number } {
    const row = this.db
      .prepare<[string], { revision: number; updatedAt: number }>(
        'SELECT revision, updated_at AS updatedAt FROM assistant_cluster_meta WHERE user_id=?',
      )
      .get(userId)
    return row ?? { revision: 1, updatedAt: nowMs }
  }

  ensureHub(userId: string): ClusterNode {
    const nowMs = this.now()
    const today = this.userDayKey(userId, nowMs)
    const inserted = this.db
      .prepare(INSERT_NODE_SQL.replace('INSERT INTO', 'INSERT OR IGNORE INTO'))
      .run(
        userId, CLUSTER_HUB_NODE_ID, '个人助理', '总控 · 接收汇报与拍板分发', 'hub', 1,
        'main', 'balanced', null,
        '作为常驻 Agent 集群总控，接收各常驻岗位的异常告警与精炼汇报，统筹决策并在高风险动作前挂起等待用户拍板。',
        HUB_DEFAULT_X, HUB_DEFAULT_Y, 'manual', 24, null, today, CLUSTER_DEFAULT_MAX_WAKES_PER_DAY, nowMs, nowMs,
      )
    if (inserted.changes > 0) {
      this.db
        .prepare('INSERT OR IGNORE INTO assistant_cluster_meta (user_id, revision, updated_at) VALUES (?, 1, ?)')
        .run(userId, nowMs)
    }
    return this.getNode(userId, CLUSTER_HUB_NODE_ID)!
  }

  getNode(userId: string, nodeId: string): ClusterNode | undefined {
    const row = this.getRawNode(userId, nodeId)
    return row ? decodeNode(row, this.userDayKey(userId)) : undefined
  }

  getNodeActiveHopDepth(userId: string, nodeId: string): number {
    return this.getRawNode(userId, nodeId)?.activeHopDepth ?? 0
  }

  listNodes(userId: string): ClusterNode[] {
    const today = this.userDayKey(userId)
    const rows = this.db
      .prepare<[string], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE user_id=? ORDER BY is_hub DESC, created_at ASC, id ASC`,
      )
      .all(userId)
    return rows.filter(row => row.pauseSource !== 'archive').map((row) => decodeNode(row, today))
  }

  getEdge(userId: string, edgeId: string): ClusterEdge | undefined {
    const row = this.getRawEdge(userId, edgeId)
    return row ? decodeEdge(row) : undefined
  }

  listEdges(userId: string): ClusterEdge[] {
    return this.db
      .prepare<[string], RawEdgeRow>(
        `SELECT ${EDGE_COLUMNS} FROM assistant_cluster_edges WHERE user_id=? ORDER BY created_at ASC, id ASC`,
      )
      .all(userId)
      .map(decodeEdge)
  }

  listOutgoingEdges(userId: string, fromNodeId: string): ClusterEdge[] {
    return this.db
      .prepare<[string, string], RawEdgeRow>(
        `SELECT ${EDGE_COLUMNS} FROM assistant_cluster_edges WHERE user_id=? AND from_node_id=?
           AND to_node_id NOT IN (SELECT id FROM assistant_cluster_nodes WHERE user_id=assistant_cluster_edges.user_id AND pause_source='archive') ORDER BY created_at ASC, id ASC`,
      )
      .all(userId, fromNodeId)
      .map(decodeEdge)
  }

  findNodeByJobId(jobId: string): { userId: string; node: ClusterNode; activeHopDepth: number } | undefined {
    if (!jobId) return undefined
    const row = this.db
      .prepare<[string], RawNodeRow>(`SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE active_job_id=? LIMIT 1`)
      .get(jobId)
    if (!row) return undefined
    return { userId: row.userId, node: decodeNode(row, this.userDayKey(row.userId)), activeHopDepth: row.activeHopDepth }
  }

  listRunningNodes(nowMs = this.now()): Array<{ userId: string; node: ClusterNode }> {
    const rows = this.db
      .prepare<[], RawNodeRow>(`SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE status='running' OR (status='paused' AND active_job_id IS NOT NULL) ORDER BY updated_at ASC, id ASC`)
      .all()
    return this.decodeMultiUserNodes(rows, nowMs)
  }

  listDueIntervalNodes(nowMs = this.now()): Array<{ userId: string; node: ClusterNode }> {
    const rows = this.db
      .prepare<[number], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes
         WHERE status IN ('sleep', 'error', 'running') AND schedule_mode='interval'
           AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC, id ASC`,
      )
      .all(nowMs)
    return this.decodeMultiUserNodes(rows, nowMs)
  }

  deferNodeNextRun(userId: string, nodeId: string, nextRunAt: number, nowMs = this.now(), expected?: number): boolean {
    const res = this.db
      .prepare("UPDATE assistant_cluster_nodes SET next_run_at=?, schedule_anchor=COALESCE(schedule_anchor,next_run_at) WHERE user_id=? AND id=? AND schedule_mode='interval' AND status!='paused' AND (? IS NULL OR next_run_at=?)")
      .run(nextRunAt, userId, nodeId, expected ?? null, expected ?? null)
    if (res.changes) this.bumpRevision(userId, nowMs)
    return res.changes > 0
  }

  resetOrphanRunningNode(userId: string, nodeId: string, nowMs = this.now()): ClusterNode | undefined {
    const row = this.getRawNode(userId, nodeId)
    if (!row || row.status !== 'running' || row.activeJobId) return undefined
    const nextRunAt = row.nextRunAt
    const logsJson = prependNodeLog(row.logsJson, {
      id: `log-${randomUUID().slice(0, 8)}`,
      at: nowMs,
      kind: 'system',
      text: '运行状态缺少任务绑定，已自动复位待命',
    })
    this.db
      .prepare(
        `UPDATE assistant_cluster_nodes
         SET status='sleep', active_job_id=NULL, active_run_id=NULL, active_hop_depth=0, live_bubble=NULL, next_run_at=?, logs_json=?, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(nextRunAt, logsJson, nowMs, userId, nodeId)
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)
  }

  rebindNodeActiveJob(userId: string, nodeId: string, newJobId: string, nowMs = this.now()): ClusterNode | undefined {
    const existing = this.getRawNode(userId, nodeId)
    const res = this.db
      .prepare(
        `UPDATE assistant_cluster_nodes
         SET active_job_id=?, status=CASE WHEN status='paused' THEN 'paused' ELSE 'running' END, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(newJobId, nowMs, userId, nodeId)
    if (res.changes === 0) return undefined
    if (existing?.activeRunId) rebindNodeRunJobRow(this.db, userId, existing.activeRunId, newJobId, nowMs)
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)
  }

  appendNodeLog(
    userId: string,
    nodeId: string,
    kind: ClusterNodeLogEntry['kind'],
    text: string,
    nowMs = this.now(),
  ): ClusterNode | undefined {
    const row = this.getRawNode(userId, nodeId)
    if (!row) return undefined
    const logsJson = prependNodeLog(row.logsJson, {
      id: `log-${randomUUID().slice(0, 8)}`,
      at: nowMs,
      kind,
      text: text.slice(0, 400),
    })
    this.db
      .prepare('UPDATE assistant_cluster_nodes SET logs_json=?, updated_at=? WHERE user_id=? AND id=?')
      .run(logsJson, nowMs, userId, nodeId)
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)
  }

  getSnapshot(
    userId: string,
    opts?: {
      approvals?: Map<string, ClusterNodeApproval>
      approvalCounts?: Map<string, number>
      lookupTickets?: ClusterBoardLookup
      totalApprovalCount?: number
    },
  ): AssistantClusterSnapshot {
    this.ensureHub(userId)
    const nowMs = this.now()
    const today = this.userDayKey(userId, nowMs)
    const nodeRows = this.db
      .prepare<[string], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE user_id=? ORDER BY is_hub DESC, created_at ASC, id ASC`,
      )
      .all(userId)
    const archivedNodes = nodeRows.filter(row => row.pauseSource === 'archive').map(({id, name}) => ({id, name}))
    const hidden = new Set(archivedNodes.map(n => n.id))
    const nodes = nodeRows.filter(row => !hidden.has(row.id)).map((row) =>
      decodeNode(row, today, opts?.approvals?.get(row.id) ?? null, opts?.approvalCounts?.get(row.id)),
    )
    const eventRows = this.db
      .prepare<[string, number], RawEventRow>(
        `SELECT id, at, kind, from_node_id AS fromNodeId, to_node_id AS toNodeId,
         edge_id AS edgeId, node_id AS nodeId, label, tone
         FROM assistant_cluster_events WHERE user_id=? ORDER BY at DESC, rowid DESC LIMIT ?`,
      )
      .all(userId, SNAPSHOT_RECENT_EVENTS_LIMIT)
    const outcomes = this.outcomes.snapshot(userId, nodes, nowMs, opts?.lookupTickets)
    const meta = this.getMeta(userId, nowMs)
    return {
      ...outcomes,
      ...(this.experienceOnly(userId) ? {reviewPolicy: 'experience' as const} : {}),
      ok: true,
      revision: meta.revision,
      nodes,
      archivedNodes,
      reports: this.journal.reports(userId),
      tracking: this.journal.tracking(userId),
      edges: this.listEdges(userId).filter(e => !hidden.has(e.fromNodeId) && !hidden.has(e.toNodeId)),
      recentEvents: eventRows.map(decodeEvent),
      templates: CLUSTER_DEFAULT_TEMPLATES,
      stats: computeClusterStats(nodes, opts?.totalApprovalCount),
      updatedAt: meta.updatedAt,
    }
  }

  seedStarterCluster(userId: string): { snapshot: AssistantClusterSnapshot; createdCount: number } {
    const hub = this.ensureHub(userId)
    const existingNonHub = this.db
      .prepare<[string, string], { n: number }>('SELECT count(*) AS n FROM assistant_cluster_nodes WHERE user_id=? AND id!=?')
      .get(userId, CLUSTER_HUB_NODE_ID)!.n
    if (existingNonHub > 0) return { snapshot: this.getSnapshot(userId), createdCount: 0 }
    const nowMs = this.now()
    const today = this.userDayKey(userId, nowMs)
    const insertNode = this.db.prepare(INSERT_NODE_SQL)
    const insertEdge = this.db.prepare(INSERT_EDGE_SQL)
    this.db.transaction(() => {
      for (const [idx, n] of STARTER_NODES.entries()) {
        insertNode.run(
          userId, n.id, n.name, n.role, n.icon, 0, n.targetAgentId, n.modelTier, null, n.duty,
          hub.x + n.offsetX, hub.y + n.offsetY, 'manual', n.intervalHours, null, today,
          CLUSTER_DEFAULT_MAX_WAKES_PER_DAY, nowMs + idx, nowMs + idx,
        )
      }
      for (const [idx, e] of STARTER_EDGES.entries()) {
        insertEdge.run(
          userId, e.id, e.fromNodeId, e.toNodeId, e.label, 'non_silent',
          CLUSTER_DEFAULT_COOLDOWN_MINUTES, CLUSTER_DEFAULT_MAX_HOPS, nowMs + idx, nowMs + idx,
        )
      }
      this.bumpRevision(userId, nowMs)
    })()
    return { snapshot: this.getSnapshot(userId), createdCount: STARTER_NODES.length }
  }

  createNode(userId: string, input: CreateClusterNodeRequest): CreateClusterNodeResult {
    this.ensureHub(userId)
    const count = this.db
      .prepare<[string], { n: number }>('SELECT count(*) AS n FROM assistant_cluster_nodes WHERE user_id=?')
      .get(userId)!.n
    if (count >= CLUSTER_MAX_NODES) throw new AssistantError(400, 'CLUSTER_MAX_NODES_EXCEEDED')
    const defaultCoords = findFreeNodeCoords(this.listNodes(userId), {
      connectToNodeId: input.connectToNodeId,
      connectFromNodeId: input.connectFromNodeId,
    })
    if (!input.templateKey && typeof input.name === 'string' && input.name.trim() === '平台告警值守') input = {...input,templateKey:'alert-watch'}
    const mode = input.reportMode === undefined && input.templateKey === 'alert-watch'
      ? 'escalate' : reportMode(input.reportMode)
    const vals = resolveCreateNodeValues(input.templateKey === 'alert-watch' && mode === 'escalate' && input.connectToNodeId === undefined
      ? { ...input, connectToNodeId: CLUSTER_HUB_NODE_ID } : input, defaultCoords)
    const nowMs = this.now()
    const today = this.userDayKey(userId, nowMs)
    const nodeId = `node-${randomUUID().slice(0, 8)}`
    const nextRunAt = vals.scheduleMode === 'interval' ? nowMs + vals.intervalHours * HOUR_MS : null

    return this.db.transaction(() => {
      this.db
        .prepare(INSERT_NODE_SQL)
        .run(
          userId, nodeId, vals.name, vals.role, vals.icon, 0, vals.targetAgentId, vals.modelTier,
          vals.model, vals.duty, vals.x, vals.y, vals.scheduleMode, vals.intervalHours, nextRunAt,
          today, vals.maxWakesPerDay, nowMs, nowMs,
        )
      this.db.prepare('UPDATE assistant_cluster_nodes SET report_mode=? WHERE user_id=? AND id=?')
        .run(mode, userId, nodeId)
      const edgeMeta = this.attachInitialEdges(userId, nodeId, vals)
      this.bumpRevision(userId, nowMs)
      return { node: this.getNode(userId, nodeId)!, ...edgeMeta }
    })()
  }

  private attachInitialEdges(
    userId: string,
    nodeId: string,
    vals: { connectFromNodeId?: string; connectToNodeId?: string; edgeLabel: string },
  ): Omit<CreateClusterNodeResult, 'node'> {
    let createdEdge: ClusterEdge | undefined
    let cycleDetected: boolean | undefined
    let clampedMaxHops: number | undefined
    if (vals.connectFromNodeId) {
      const res = this.createEdge(userId, { fromNodeId: vals.connectFromNodeId, toNodeId: nodeId, label: vals.edgeLabel })
      createdEdge = res.edge
      cycleDetected = res.cycleDetected
      clampedMaxHops = res.clampedMaxHops
    }
    if (vals.connectToNodeId) {
      const res = this.createEdge(userId, { fromNodeId: nodeId, toNodeId: vals.connectToNodeId, label: vals.edgeLabel })
      createdEdge = res.edge
      cycleDetected = Boolean(cycleDetected || res.cycleDetected)
      if (res.clampedMaxHops !== undefined) clampedMaxHops = res.clampedMaxHops
    }
    return {
      ...(createdEdge ? { createdEdge } : {}),
      ...(cycleDetected !== undefined ? { cycleDetected } : {}),
      ...(clampedMaxHops !== undefined ? { clampedMaxHops } : {}),
    }
  }

  patchNode(userId: string, nodeId: string, patch: PatchClusterNodeRequest, groupPause = false): ClusterNode {
    this.ensureHub(userId)
    const existing = this.getNode(userId, nodeId)
    if (!existing) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    const nowMs = this.now()
    if (patch.reportMode !== undefined && existing.isHub) throw new AssistantError(400, 'CLUSTER_HUB_IMMUTABLE')
    if (patch.reportMode !== undefined && existing.activeJobId) throw new AssistantError(409, 'CLUSTER_NODE_BUSY')
    const mode = reportMode(patch.reportMode === undefined ? existing.reportMode : patch.reportMode)
    const next = resolveDutyPatch(existing, patch, nowMs, groupPause)
    this.db
      .prepare(
        `UPDATE assistant_cluster_nodes
         SET name=?, role=?, icon=?, target_agent_id=?, model_tier=?, model=?, duty=?, memory=?,
             x=?, y=?, status=?, schedule_mode=?, interval_hours=?, next_run_at=?,
             max_wakes_per_day=?, pause_source=?, schedule_anchor=?, report_mode=?, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(
        next.name, next.role, next.icon, next.targetAgentId, next.modelTier, next.model, next.duty,
        next.memory, next.x, next.y, next.status, next.scheduleMode, next.intervalHours, next.nextRunAt,
        next.maxWakesPerDay, next.pauseSource, next.scheduleAnchor, mode, nowMs, userId, nodeId,
      )
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)!
  }

  deleteNode(userId: string, nodeId: string): void {
    this.ensureHub(userId)
    if (nodeId === CLUSTER_HUB_NODE_ID) throw new AssistantError(400, 'CLUSTER_HUB_IMMUTABLE')
    const existing = this.getNode(userId, nodeId)
    if (!existing) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    if (existing.isHub) throw new AssistantError(400, 'CLUSTER_HUB_IMMUTABLE')
    if (existing.activeJobId) throw new AssistantError(409, 'CLUSTER_NODE_BUSY')
    const nowMs = this.now()
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM assistant_cluster_edges WHERE user_id=? AND (from_node_id=? OR to_node_id=?)').run(userId, nodeId, nodeId)
      this.journal.purge(userId, nodeId)
      purgeOutcomes(this.db, userId, nodeId)
      deleteNodeRunRows(this.db, userId, nodeId)
      this.db.prepare('DELETE FROM assistant_cluster_nodes WHERE user_id=? AND id=?').run(userId, nodeId)
      this.bumpRevision(userId, nowMs)
    })()
  }

  private clampCycleEdges(userId: string, cycleEdgeIds: readonly string[], nowMs: number): void {
    if (cycleEdgeIds.length === 0) return
    const clampStmt = this.db.prepare(
      `UPDATE assistant_cluster_edges
       SET max_hops=MIN(max_hops, ?), cooldown_minutes=MAX(cooldown_minutes, ?), updated_at=?
       WHERE user_id=? AND id=?`,
    )
    for (const cid of cycleEdgeIds) {
      clampStmt.run(CLUSTER_CYCLE_MAX_HOPS, CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES, nowMs, userId, cid)
    }
  }

  createEdge(userId: string, input: CreateClusterEdgeRequest): CreateClusterEdgeResult {
    this.ensureHub(userId)
    const fromNodeId = normalizeText(input.fromNodeId, 64, 'INVALID_EDGE_ENDPOINT')
    const toNodeId = normalizeText(input.toNodeId, 64, 'INVALID_EDGE_ENDPOINT')
    if (fromNodeId === toNodeId) throw new AssistantError(400, 'CLUSTER_SELF_LOOP_FORBIDDEN')
    if (!this.getNode(userId, fromNodeId) || !this.getNode(userId, toNodeId)) {
      throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    }
    const existingEdges = this.listEdges(userId)
    if (existingEdges.length >= CLUSTER_MAX_EDGES) throw new AssistantError(400, 'CLUSTER_MAX_EDGES_EXCEEDED')
    if (existingEdges.some((e) => e.fromNodeId === fromNodeId && e.toNodeId === toNodeId)) {
      throw new AssistantError(409, 'CLUSTER_EDGE_DUPLICATE')
    }
    const label = input.label !== undefined ? normalizeText(input.label, 64, 'INVALID_EDGE_LABEL', true) || '信号交接' : '信号交接'
    const trigger: ClusterEdgeTrigger = input.trigger !== undefined ? normalizeEdgeTrigger(input.trigger) : 'non_silent'
    const rawCooldown = input.cooldownMinutes !== undefined ? normalizeCooldownMinutes(input.cooldownMinutes) : CLUSTER_DEFAULT_COOLDOWN_MINUTES
    const rawMaxHops = input.maxHops !== undefined ? normalizeMaxHops(input.maxHops) : CLUSTER_DEFAULT_MAX_HOPS

    const cycleDetected = wouldEdgeCreateCycle(existingEdges, fromNodeId, toNodeId)
    const maxHops = cycleDetected ? Math.min(rawMaxHops, CLUSTER_CYCLE_MAX_HOPS) : rawMaxHops
    const cooldownMinutes = cycleDetected ? Math.max(rawCooldown, CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES) : rawCooldown
    const cycleEdgeIds = cycleDetected ? findCycleEdgeIds(existingEdges, fromNodeId, toNodeId) : []

    const nowMs = this.now()
    const edgeId = `edge-${randomUUID().slice(0, 8)}`
    this.db.transaction(() => {
      this.db
        .prepare(INSERT_EDGE_SQL)
        .run(userId, edgeId, fromNodeId, toNodeId, label, trigger, cooldownMinutes, maxHops, nowMs, nowMs)
      this.clampCycleEdges(userId, cycleEdgeIds, nowMs)
      this.bumpRevision(userId, nowMs)
    })()
    return { edge: this.getEdge(userId, edgeId)!, cycleDetected, ...(cycleDetected ? { clampedMaxHops: maxHops } : {}) }
  }

  patchEdge(userId: string, edgeId: string, patch: PatchClusterEdgeRequest): PatchClusterEdgeResult {
    this.ensureHub(userId)
    const existing = this.getEdge(userId, edgeId)
    if (!existing) throw new AssistantError(404, 'CLUSTER_EDGE_NOT_FOUND')
    const otherEdges = this.listEdges(userId).filter((e) => e.id !== edgeId)
    const cycleDetected = wouldEdgeCreateCycle(otherEdges, existing.fromNodeId, existing.toNodeId)
    const next = resolvePatchEdgeValues(existing, patch, cycleDetected)
    const nowMs = this.now()
    this.db
      .prepare('UPDATE assistant_cluster_edges SET label=?, trigger=?, cooldown_minutes=?, max_hops=?, updated_at=? WHERE user_id=? AND id=?')
      .run(next.label, next.trigger, next.cooldownMinutes, next.maxHops, nowMs, userId, edgeId)
    this.bumpRevision(userId, nowMs)
    return { edge: this.getEdge(userId, edgeId)!, cycleDetected, ...(cycleDetected ? { clampedMaxHops: next.maxHops } : {}) }
  }

  deleteEdge(userId: string, edgeId: string): void {
    const result = this.db.prepare('DELETE FROM assistant_cluster_edges WHERE user_id=? AND id=?').run(userId, edgeId)
    if (result.changes === 0) throw new AssistantError(404, 'CLUSTER_EDGE_NOT_FOUND')
    this.bumpRevision(userId, this.now())
  }

  relayoutNodes(userId: string): AssistantClusterSnapshot {
    this.ensureHub(userId)
    const nodes = this.listNodes(userId)
    const coords = computeRelayoutCoords(nodes, this.listEdges(userId))
    const nowMs = this.now()
    const updateStmt = this.db.prepare('UPDATE assistant_cluster_nodes SET x=?, y=?, updated_at=? WHERE user_id=? AND id=?')
    this.db.transaction(() => {
      for (const node of nodes) {
        const pt = coords.get(node.id)
        if (pt) updateStmt.run(pt.x, pt.y, nowMs, userId, node.id)
      }
      this.bumpRevision(userId, nowMs)
    })()
    return this.getSnapshot(userId)
  }

  recordNodeWake(userId: string, nodeId: string, input: RecordNodeWakeInput): ClusterNode {
    const nowMs = input.nowMs ?? this.now()
    const today = this.userDayKey(userId, nowMs)
    const row = this.getRawNode(userId, nodeId)
    if (!row) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')

    const nextWakesToday = (row.wakesDayKey === today ? row.wakesToday : 0) + 1
    const nextRunAt = row.nextRunAt
    const logsJson = prependNodeLog(row.logsJson, {
      id: `log-${randomUUID().slice(0, 8)}`,
      at: nowMs,
      kind: 'wake',
      text: input.reason.slice(0, 400),
    })
    const bubble = input.bubble === undefined ? '巡检执行中…' : input.bubble === null ? null : input.bubble.trim().slice(0, 120)
    const hopDepth = Math.max(0, Math.floor(input.hopDepth ?? 0))

    this.db
      .prepare(
        `UPDATE assistant_cluster_nodes
         SET status=CASE WHEN status='paused' THEN 'paused' ELSE 'running' END, active_job_id=?, active_run_id=?, last_run_id=COALESCE(?, last_run_id),
             last_model=COALESCE(?, last_model), active_hop_depth=?, live_bubble=?,
             wakes_today=?, wakes_day_key=?, next_run_at=?, logs_json=?, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(
        input.jobId, input.runId ?? null, input.runId ?? null, input.model ?? null,
        hopDepth, bubble, nextWakesToday, today, nextRunAt, logsJson, nowMs, userId, nodeId,
      )
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)!
  }

  recordNodeTerminal(userId: string, nodeId: string, input: RecordNodeTerminalInput): ClusterNode | undefined {
    const nowMs = input.nowMs ?? this.now()
    const row = this.getRawNode(userId, nodeId)
    if (!row) return undefined

    const nextActiveJobId = input.jobId && row.activeJobId && row.activeJobId !== input.jobId ? row.activeJobId : null
    const stale = nextActiveJobId !== null
    const nextStatus: ClusterNodeStatus = row.status === 'paused' ? 'paused' : stale ? 'running' : input.status
    // The scheduler owns its clock. Manual, upstream and slow runs must not move it.
    const nextRunAt = nextStatus === 'paused' ? null : row.nextRunAt
    const summary = input.summary.slice(0, 2000)
    const logKind: ClusterNodeLogEntry['kind'] = input.status === 'error' ? 'error' : input.silent ? 'silent' : 'done'
    const logsJson = prependNodeLog(row.logsJson, {
      id: `log-${randomUUID().slice(0, 8)}`,
      at: nowMs,
      kind: logKind,
      text: summary.slice(0, 400),
    })

    this.db
      .prepare(
        `UPDATE assistant_cluster_nodes
         SET status=?, active_job_id=?, active_run_id=?, active_hop_depth=?, live_bubble=?, last_summary=?,
             last_run_at=?, last_model=COALESCE(?, last_model), next_run_at=?, logs_json=?, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(
        nextStatus, nextActiveJobId, stale ? row.activeRunId : null, stale ? row.activeHopDepth : 0,
        stale ? row.liveBubble : null, summary, nowMs, input.model ?? null, nextRunAt, logsJson, nowMs,
        userId, nodeId,
      )
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)
  }

  recordNodeSteer(userId: string, nodeId: string, message: string, nowMs = this.now()): ClusterNode {
    const cleaned = normalizeText(message, 2000, 'INVALID_STEER_MESSAGE')
    const row = this.getRawNode(userId, nodeId)
    if (!row) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')

    const stamp = new Date(nowMs).toISOString().slice(0, 16).replace('T', ' ')
    let nextMemory = row.memory ? `${row.memory}\n[人工纠偏 ${stamp}] ${cleaned}` : `[人工纠偏 ${stamp}] ${cleaned}`
    if (nextMemory.length > MAX_MEMORY_CHARS) nextMemory = nextMemory.slice(nextMemory.length - MAX_MEMORY_CHARS)
    const logsJson = prependNodeLog(row.logsJson, {
      id: `log-${randomUUID().slice(0, 8)}`,
      at: nowMs,
      kind: 'steer',
      text: cleaned.slice(0, 400),
    })
    const nextBubble = row.activeJobId ? `收到纠偏：${cleaned.slice(0, 36)}` : row.liveBubble
    this.db
      .prepare('UPDATE assistant_cluster_nodes SET memory=?, live_bubble=?, logs_json=?, updated_at=? WHERE user_id=? AND id=?')
      .run(nextMemory, nextBubble, logsJson, nowMs, userId, nodeId)
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)!
  }

  recordEdgeFired(userId: string, edgeId: string, input: RecordEdgeFiredInput): ClusterEdge | undefined {
    const nowMs = input.nowMs ?? this.now()
    const row = this.getRawEdge(userId, edgeId)
    if (!row) return undefined
    const nextHistory: ClusterEdgeHistoryEntry[] = [
      {
        id: `eh-${randomUUID().slice(0, 8)}`,
        at: nowMs,
        text: input.text.slice(0, 240),
        ...(input.blockedReason ? { blockedReason: input.blockedReason.slice(0, 160) } : {}),
      },
      ...safeParseJsonArray<ClusterEdgeHistoryEntry>(row.historyJson),
    ].slice(0, MAX_EDGE_HISTORY)
    const nextLastFiredAt = input.blockedReason || input.trial ? row.lastFiredAt : nowMs
    this.db
      .prepare('UPDATE assistant_cluster_edges SET last_fired_at=?, history_json=?, updated_at=? WHERE user_id=? AND id=?')
      .run(nextLastFiredAt, JSON.stringify(nextHistory), nowMs, userId, edgeId)
    this.bumpRevision(userId, nowMs)
    return this.getEdge(userId, edgeId)
  }

  updateNodeLiveBubble(userId: string, nodeId: string, bubble: string | null, nowMs = this.now()): void {
    const cleaned = bubble === null ? null : bubble.trim().slice(0, 120) || null
    const res = this.db
      .prepare('UPDATE assistant_cluster_nodes SET live_bubble=?, updated_at=? WHERE user_id=? AND id=?')
      .run(cleaned, nowMs, userId, nodeId)
    if (res.changes > 0) this.bumpRevision(userId, nowMs)
  }

  appendLiveEvent(userId: string, event: AppendClusterLiveEventInput): ClusterLiveEvent {
    const nowMs = event.at ?? this.now()
    const id = event.id ?? `evt-${randomUUID().slice(0, 10)}`
    const label = event.label.trim().slice(0, 160)
    this.db
      .prepare(
        `INSERT INTO assistant_cluster_events (id, user_id, at, kind, from_node_id, to_node_id, edge_id, node_id, label, tone)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, nowMs, event.kind, event.fromNodeId ?? null, event.toNodeId ?? null, event.edgeId ?? null, event.nodeId ?? null, label, event.tone)
    this.db
      .prepare(
        `DELETE FROM assistant_cluster_events WHERE user_id=? AND rowid NOT IN (
           SELECT rowid FROM assistant_cluster_events WHERE user_id=? ORDER BY at DESC, rowid DESC LIMIT ?
         )`,
      )
      .run(userId, userId, MAX_STORED_EVENTS_PER_USER)
    this.bumpRevision(userId, nowMs)
    return {
      id,
      at: nowMs,
      kind: event.kind,
      ...(event.fromNodeId ? { fromNodeId: event.fromNodeId } : {}),
      ...(event.toNodeId ? { toNodeId: event.toNodeId } : {}),
      ...(event.edgeId ? { edgeId: event.edgeId } : {}),
      ...(event.nodeId ? { nodeId: event.nodeId } : {}),
      label,
      tone: event.tone,
    }
  }

  getNodeWithWebhookSecret(userId: string, nodeId: string): { node: ClusterNode; secret: string | null } | undefined {
    const row = this.getRawNode(userId, nodeId)
    if (!row) return undefined
    return { node: decodeNode(row, this.userDayKey(userId)), secret: row.webhookSecret }
  }

  findNodeByWebhookId(hookId: string): { userId: string; node: ClusterNode; secret: string | null } | undefined {
    if (!hookId) return undefined
    const row = this.db
      .prepare<[string], RawNodeRow>(`SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE webhook_id=? LIMIT 1`)
      .get(hookId)
    if (!row) return undefined
    return { userId: row.userId, node: decodeNode(row, this.userDayKey(row.userId)), secret: row.webhookSecret }
  }

  configureNodeWebhook(
    userId: string, nodeId: string, input: ConfigureClusterNodeWebhookRequest,
  ): { webhook: ClusterNodeWebhookInfo; secret?: string } {
    this.ensureHub(userId)
    const row = this.getRawNode(userId, nodeId)
    if (!row) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    const nowMs = this.now()
    const { secret } = configureNodeWebhookRow(this.db, userId, nodeId, row, input, nowMs)
    this.bumpRevision(userId, nowMs)
    const updated = this.getNode(userId, nodeId)!
    return { webhook: updated.webhook!, ...(secret ? { secret } : {}) }
  }

  deleteNodeWebhook(userId: string, nodeId: string): void {
    this.ensureHub(userId)
    if (!this.getRawNode(userId, nodeId)) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    const nowMs = this.now()
    deleteNodeWebhookRow(this.db, userId, nodeId, nowMs)
    this.bumpRevision(userId, nowMs)
  }

  recordNodeWebhookOutcome(
    userId: string, nodeId: string, input: Omit<RecordNodeWebhookOutcomeInput, 'nowMs'> & { nowMs?: number },
  ): void {
    const nowMs = input.nowMs ?? this.now()
    recordNodeWebhookOutcomeRow(this.db, userId, nodeId, { ...input, nowMs })
    this.bumpRevision(userId, nowMs)
  }

  createNodeRun(userId: string, input: Omit<CreateNodeRunInput, 'startedAt'> & { startedAt?: number }): ClusterNodeRunDetail {
    return createNodeRunRow(this.db, userId, { ...input, startedAt: input.startedAt ?? this.now() })
  }

  updateNodeRunProgress(userId: string, runId: string, input: Omit<UpdateNodeRunProgressInput, 'nowMs'> & { nowMs?: number }): void {
    const nowMs = input.nowMs ?? this.now()
    updateNodeRunProgressRow(this.db, userId, runId, { ...input, nowMs })
    if (input.model) {
      this.db.prepare('UPDATE assistant_cluster_nodes SET last_model=? WHERE user_id=? AND active_run_id=?').run(input.model, userId, runId)
    }
  }

  appendRunStep(userId: string, runId: string, step: Omit<ClusterRunStep, 'id'> & { readonly id?: string }, nowMs = this.now()): ClusterRunStep | undefined {
    return appendRunStepRow(this.db, userId, runId, step, nowMs)
  }

  completeNodeRun(userId: string, runId: string, input: Omit<CompleteNodeRunInput, 'finishedAt'> & { finishedAt?: number }): ClusterNodeRunDetail | undefined {
    return completeNodeRunRow(this.db, userId, runId, { ...input, finishedAt: input.finishedAt ?? this.now() })
  }

  listNodeRuns(userId: string, nodeId: string, limit = 10): ClusterNodeRunSummary[] {
    this.ensureHub(userId)
    if (!this.getRawNode(userId, nodeId)) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    return listNodeRunRows(this.db, userId, nodeId, limit)
  }

  getNodeRunDetail(userId: string, nodeId: string, runId: string): ClusterNodeRunDetail {
    this.ensureHub(userId)
    if (!this.getRawNode(userId, nodeId)) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    return getNodeRunDetailRow(this.db, userId, nodeId, runId)
  }
}
