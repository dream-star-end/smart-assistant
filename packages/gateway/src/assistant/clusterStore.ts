import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  CLUSTER_CYCLE_MAX_HOPS,
  CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES,
  CLUSTER_DEFAULT_COOLDOWN_MINUTES,
  CLUSTER_DEFAULT_MAX_HOPS,
  CLUSTER_DEFAULT_MAX_WAKES_PER_DAY,
  CLUSTER_DEFAULT_TEMPLATES,
  CLUSTER_HUB_NODE_ID,
  CLUSTER_MAX_EDGES,
  CLUSTER_MAX_NODES,
  wouldEdgeCreateCycle,
  type AssistantClusterSnapshot,
  type AssistantClusterStats,
  type ClusterEdge,
  type ClusterEdgeHistoryEntry,
  type ClusterEdgeTrigger,
  type ClusterLiveEvent,
  type ClusterNode,
  type ClusterNodeApproval,
  type ClusterNodeLogEntry,
  type ClusterNodeStatus,
  type CreateClusterEdgeRequest,
  type CreateClusterNodeRequest,
  type PatchClusterNodeRequest,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import {
  CLUSTER_STORE_SCHEMA_SQL,
  EDGE_COLUMNS,
  HOUR_MS,
  HUB_DEFAULT_X,
  HUB_DEFAULT_Y,
  MAX_EDGE_HISTORY,
  MAX_MEMORY_CHARS,
  MAX_NODE_LOGS,
  MAX_STORED_EVENTS_PER_USER,
  NODE_COLUMNS,
  SNAPSHOT_RECENT_EVENTS_LIMIT,
  STARTER_EDGES,
  STARTER_NODES,
  dayKey,
  decodeEdge,
  decodeEvent,
  decodeNode,
  normalizeCooldownMinutes,
  normalizeEdgeTrigger,
  normalizeMaxHops,
  normalizeText,
  resolveCreateNodeValues,
  resolvePatchNodeValues,
  safeParseJsonArray,
  type RawEdgeRow,
  type RawEventRow,
  type RawNodeRow,
} from './clusterStoreHelpers.js'

export interface CreateClusterNodeResult {
  readonly node: ClusterNode
  readonly createdEdge?: ClusterEdge
  readonly cycleDetected?: boolean
  readonly clampedMaxHops?: number
}

export interface CreateClusterEdgeResult {
  readonly edge: ClusterEdge
  readonly cycleDetected: boolean
  readonly clampedMaxHops?: number
}

export interface RecordNodeWakeInput {
  readonly jobId: string
  readonly reason: string
  readonly bubble?: string | null
  readonly nowMs?: number
}

export interface RecordNodeTerminalInput {
  readonly jobId?: string
  readonly status: 'sleep' | 'error'
  readonly silent?: boolean
  readonly summary: string
  readonly nowMs?: number
}

export interface RecordEdgeFiredInput {
  readonly text: string
  readonly blockedReason?: string
  readonly nowMs?: number
}

export type AppendClusterLiveEventInput = Omit<ClusterLiveEvent, 'id' | 'at'> & {
  readonly id?: string
  readonly at?: number
}

function computeClusterStats(nodes: readonly ClusterNode[]): AssistantClusterStats {
  let activeCount = 0
  let sleepingCount = 0
  let pausedCount = 0
  let approvalCount = 0
  let wakesToday = 0
  let dailyBudgetCap = 0
  for (const node of nodes) {
    if (node.status === 'running') activeCount++
    else if (node.status === 'sleep') sleepingCount++
    else if (node.status === 'paused') pausedCount++
    else if (node.status === 'approval') approvalCount++
    wakesToday += node.wakesToday
    dailyBudgetCap += node.maxWakesPerDay
  }
  return { activeCount, sleepingCount, pausedCount, approvalCount, wakesToday, dailyBudgetCap }
}

export class AssistantClusterStore {
  private readonly now: () => number

  constructor(
    private readonly db: Database.Database,
    opts?: { now?: () => number },
  ) {
    this.now = opts?.now ?? Date.now
    this.db.exec(CLUSTER_STORE_SCHEMA_SQL)
  }

  private bumpRevision(userId: string, nowMs: number): { revision: number; updatedAt: number } {
    this.db
      .prepare(
        `INSERT INTO assistant_cluster_meta (user_id, revision, updated_at)
         VALUES (?, 1, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           revision = revision + 1,
           updated_at = excluded.updated_at`,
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
    const today = dayKey(nowMs)
    const inserted = this.db
      .prepare(
        `INSERT OR IGNORE INTO assistant_cluster_nodes (
          user_id, id, name, role, icon, is_hub, target_agent_id, model_tier,
          duty, memory, x, y, status, schedule_mode, interval_hours, next_run_at,
          wakes_today, wakes_day_key, max_wakes_per_day, active_job_id,
          live_bubble, last_summary, last_run_at, logs_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, '', ?, ?, 'sleep', 'manual', 24, NULL, 0, ?, ?, NULL, NULL, NULL, NULL, '[]', ?, ?)`,
      )
      .run(
        userId,
        CLUSTER_HUB_NODE_ID,
        '个人助理',
        '总控 · 接收汇报与拍板分发',
        'hub',
        'main',
        'balanced',
        '作为常驻 Agent 集群总控，接收各常驻岗位的异常告警与精炼汇报，统筹决策并在高风险动作前挂起等待用户拍板。',
        HUB_DEFAULT_X,
        HUB_DEFAULT_Y,
        today,
        CLUSTER_DEFAULT_MAX_WAKES_PER_DAY,
        nowMs,
        nowMs,
      )
    if (inserted.changes > 0) {
      this.db
        .prepare('INSERT OR IGNORE INTO assistant_cluster_meta (user_id, revision, updated_at) VALUES (?, 1, ?)')
        .run(userId, nowMs)
    }
    return this.getNode(userId, CLUSTER_HUB_NODE_ID)!
  }

  getNode(userId: string, nodeId: string): ClusterNode | undefined {
    const row = this.db
      .prepare<[string, string], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE user_id=? AND id=?`,
      )
      .get(userId, nodeId)
    return row ? decodeNode(row, dayKey(this.now())) : undefined
  }

  listNodes(userId: string): ClusterNode[] {
    const today = dayKey(this.now())
    const rows = this.db
      .prepare<[string], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes
         WHERE user_id=? ORDER BY is_hub DESC, created_at ASC, id ASC`,
      )
      .all(userId)
    return rows.map((row) => decodeNode(row, today))
  }

  getEdge(userId: string, edgeId: string): ClusterEdge | undefined {
    const row = this.db
      .prepare<[string, string], RawEdgeRow>(
        `SELECT ${EDGE_COLUMNS} FROM assistant_cluster_edges WHERE user_id=? AND id=?`,
      )
      .get(userId, edgeId)
    return row ? decodeEdge(row) : undefined
  }

  listEdges(userId: string): ClusterEdge[] {
    const rows = this.db
      .prepare<[string], RawEdgeRow>(
        `SELECT ${EDGE_COLUMNS} FROM assistant_cluster_edges
         WHERE user_id=? ORDER BY created_at ASC, id ASC`,
      )
      .all(userId)
    return rows.map(decodeEdge)
  }

  listOutgoingEdges(userId: string, fromNodeId: string): ClusterEdge[] {
    const rows = this.db
      .prepare<[string, string], RawEdgeRow>(
        `SELECT ${EDGE_COLUMNS} FROM assistant_cluster_edges
         WHERE user_id=? AND from_node_id=? ORDER BY created_at ASC, id ASC`,
      )
      .all(userId, fromNodeId)
    return rows.map(decodeEdge)
  }

  findNodeByJobId(jobId: string): { userId: string; node: ClusterNode } | undefined {
    if (!jobId) return undefined
    const row = this.db
      .prepare<[string], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE active_job_id=? LIMIT 1`,
      )
      .get(jobId)
    return row ? { userId: row.userId, node: decodeNode(row, dayKey(this.now())) } : undefined
  }

  listDueIntervalNodes(nowMs = this.now()): Array<{ userId: string; node: ClusterNode }> {
    const today = dayKey(nowMs)
    const rows = this.db
      .prepare<[number], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes
         WHERE status='sleep' AND schedule_mode='interval'
           AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC, id ASC`,
      )
      .all(nowMs)
    return rows.map((row) => ({ userId: row.userId, node: decodeNode(row, today) }))
  }

  deferNodeNextRun(userId: string, nodeId: string, nextRunAt: number, nowMs = this.now()): void {
    this.db
      .prepare(
        `UPDATE assistant_cluster_nodes SET next_run_at=?, updated_at=?
         WHERE user_id=? AND id=? AND schedule_mode='interval'`,
      )
      .run(nextRunAt, nowMs, userId, nodeId)
  }

  getSnapshot(
    userId: string,
    opts?: { approvals?: Map<string, ClusterNodeApproval> },
  ): AssistantClusterSnapshot {
    this.ensureHub(userId)
    const nowMs = this.now()
    const today = dayKey(nowMs)
    const nodeRows = this.db
      .prepare<[string], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes
         WHERE user_id=? ORDER BY is_hub DESC, created_at ASC, id ASC`,
      )
      .all(userId)
    const nodes = nodeRows.map((row) => decodeNode(row, today, opts?.approvals?.get(row.id) ?? null))
    const edges = this.listEdges(userId)
    const eventRows = this.db
      .prepare<[string, number], RawEventRow>(
        `SELECT id, at, kind, from_node_id AS fromNodeId, to_node_id AS toNodeId,
         edge_id AS edgeId, node_id AS nodeId, label, tone
         FROM assistant_cluster_events
         WHERE user_id=? ORDER BY at DESC, rowid DESC LIMIT ?`,
      )
      .all(userId, SNAPSHOT_RECENT_EVENTS_LIMIT)
    const meta = this.getMeta(userId, nowMs)
    return {
      ok: true,
      revision: meta.revision,
      nodes,
      edges,
      recentEvents: eventRows.map(decodeEvent),
      templates: CLUSTER_DEFAULT_TEMPLATES,
      stats: computeClusterStats(nodes),
      updatedAt: meta.updatedAt,
    }
  }

  seedStarterCluster(userId: string): { snapshot: AssistantClusterSnapshot; createdCount: number } {
    this.ensureHub(userId)
    const existingNonHub = this.db
      .prepare<[string, string], { n: number }>(
        'SELECT count(*) AS n FROM assistant_cluster_nodes WHERE user_id=? AND id!=?',
      )
      .get(userId, CLUSTER_HUB_NODE_ID)!.n
    if (existingNonHub > 0) {
      return { snapshot: this.getSnapshot(userId), createdCount: 0 }
    }
    const nowMs = this.now()
    const today = dayKey(nowMs)
    const insertNode = this.db.prepare(
      `INSERT INTO assistant_cluster_nodes (
        user_id, id, name, role, icon, is_hub, target_agent_id, model_tier,
        duty, memory, x, y, status, schedule_mode, interval_hours, next_run_at,
        wakes_today, wakes_day_key, max_wakes_per_day, active_job_id,
        live_bubble, last_summary, last_run_at, logs_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, '', ?, ?, 'sleep', 'manual', ?, NULL, 0, ?, ?, NULL, NULL, NULL, NULL, '[]', ?, ?)`,
    )
    const insertEdge = this.db.prepare(
      `INSERT INTO assistant_cluster_edges (
        user_id, id, from_node_id, to_node_id, label, trigger,
        cooldown_minutes, max_hops, last_fired_at, history_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'non_silent', ?, ?, NULL, '[]', ?, ?)`,
    )
    this.db.transaction(() => {
      for (const [idx, node] of STARTER_NODES.entries()) {
        insertNode.run(
          userId, node.id, node.name, node.role, node.icon, node.targetAgentId,
          node.modelTier, node.duty, node.x, node.y, node.intervalHours,
          today, CLUSTER_DEFAULT_MAX_WAKES_PER_DAY, nowMs + idx, nowMs + idx,
        )
      }
      for (const [idx, edge] of STARTER_EDGES.entries()) {
        insertEdge.run(
          userId, edge.id, edge.fromNodeId, edge.toNodeId, edge.label,
          CLUSTER_DEFAULT_COOLDOWN_MINUTES, CLUSTER_DEFAULT_MAX_HOPS, nowMs + idx, nowMs + idx,
        )
      }
      this.bumpRevision(userId, nowMs)
    })()
    return { snapshot: this.getSnapshot(userId), createdCount: STARTER_NODES.length }
  }

  private computeDefaultCoords(userId: string): { x: number; y: number } {
    const nodes = this.listNodes(userId)
    const hub = nodes.find((n) => n.isHub)
    const cx = hub?.x ?? HUB_DEFAULT_X
    const cy = hub?.y ?? HUB_DEFAULT_Y
    const nonHubCount = nodes.filter((n) => !n.isHub).length
    const ring = Math.floor(nonHubCount / 6)
    const slot = nonHubCount % 6
    const angle = -Math.PI / 2 + slot * (Math.PI / 3) + ring * 0.35
    return {
      x: Math.round((cx + Math.cos(angle) * (250 + ring * 120)) * 10) / 10,
      y: Math.round((cy + Math.sin(angle) * (185 + ring * 95)) * 10) / 10,
    }
  }

  createNode(userId: string, input: CreateClusterNodeRequest): CreateClusterNodeResult {
    this.ensureHub(userId)
    const count = this.db
      .prepare<[string], { n: number }>('SELECT count(*) AS n FROM assistant_cluster_nodes WHERE user_id=?')
      .get(userId)!.n
    if (count >= CLUSTER_MAX_NODES) {
      throw new AssistantError(400, 'CLUSTER_MAX_NODES_EXCEEDED')
    }
    const vals = resolveCreateNodeValues(input, this.computeDefaultCoords(userId))
    const nowMs = this.now()
    const today = dayKey(nowMs)
    const nodeId = `node-${randomUUID().slice(0, 8)}`
    const nextRunAt = vals.scheduleMode === 'interval' ? nowMs + vals.intervalHours * HOUR_MS : null

    return this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO assistant_cluster_nodes (
            user_id, id, name, role, icon, is_hub, target_agent_id, model_tier,
            duty, memory, x, y, status, schedule_mode, interval_hours, next_run_at,
            wakes_today, wakes_day_key, max_wakes_per_day, active_job_id,
            live_bubble, last_summary, last_run_at, logs_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, '', ?, ?, 'sleep', ?, ?, ?, 0, ?, ?, NULL, NULL, NULL, NULL, '[]', ?, ?)`,
        )
        .run(
          userId, nodeId, vals.name, vals.role, vals.icon, vals.targetAgentId, vals.modelTier,
          vals.duty, vals.x, vals.y, vals.scheduleMode, vals.intervalHours, nextRunAt,
          today, vals.maxWakesPerDay, nowMs, nowMs,
        )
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
      const res = this.createEdge(userId, {
        fromNodeId: vals.connectFromNodeId,
        toNodeId: nodeId,
        label: vals.edgeLabel,
      })
      createdEdge = res.edge
      cycleDetected = res.cycleDetected
      clampedMaxHops = res.clampedMaxHops
    }
    if (vals.connectToNodeId) {
      const res = this.createEdge(userId, {
        fromNodeId: nodeId,
        toNodeId: vals.connectToNodeId,
        label: vals.edgeLabel,
      })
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

  patchNode(userId: string, nodeId: string, patch: PatchClusterNodeRequest): ClusterNode {
    this.ensureHub(userId)
    const existing = this.getNode(userId, nodeId)
    if (!existing) {
      throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    }
    const nowMs = this.now()
    const next = resolvePatchNodeValues(existing, patch, nowMs)
    this.db
      .prepare(
        `UPDATE assistant_cluster_nodes
         SET name=?, role=?, icon=?, target_agent_id=?, model_tier=?, duty=?, memory=?,
             x=?, y=?, status=?, schedule_mode=?, interval_hours=?, next_run_at=?,
             max_wakes_per_day=?, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(
        next.name, next.role, next.icon, next.targetAgentId, next.modelTier, next.duty, next.memory,
        next.x, next.y, next.status, next.scheduleMode, next.intervalHours, next.nextRunAt,
        next.maxWakesPerDay, nowMs, userId, nodeId,
      )
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)!
  }

  deleteNode(userId: string, nodeId: string): void {
    this.ensureHub(userId)
    if (nodeId === CLUSTER_HUB_NODE_ID) {
      throw new AssistantError(400, 'CLUSTER_HUB_IMMUTABLE')
    }
    const existing = this.getNode(userId, nodeId)
    if (!existing) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
    if (existing.isHub) throw new AssistantError(400, 'CLUSTER_HUB_IMMUTABLE')
    const nowMs = this.now()
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM assistant_cluster_edges WHERE user_id=? AND (from_node_id=? OR to_node_id=?)')
        .run(userId, nodeId, nodeId)
      this.db.prepare('DELETE FROM assistant_cluster_nodes WHERE user_id=? AND id=?').run(userId, nodeId)
      this.bumpRevision(userId, nowMs)
    })()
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
    if (existingEdges.length >= CLUSTER_MAX_EDGES) {
      throw new AssistantError(400, 'CLUSTER_MAX_EDGES_EXCEEDED')
    }
    if (existingEdges.some((e) => e.fromNodeId === fromNodeId && e.toNodeId === toNodeId)) {
      throw new AssistantError(409, 'CLUSTER_EDGE_DUPLICATE')
    }
    const label =
      input.label !== undefined
        ? normalizeText(input.label, 64, 'INVALID_EDGE_LABEL', true) || '信号交接'
        : '信号交接'
    const trigger: ClusterEdgeTrigger =
      input.trigger !== undefined ? normalizeEdgeTrigger(input.trigger) : 'non_silent'
    const requestedCooldown =
      input.cooldownMinutes !== undefined
        ? normalizeCooldownMinutes(input.cooldownMinutes)
        : CLUSTER_DEFAULT_COOLDOWN_MINUTES
    const requestedMaxHops =
      input.maxHops !== undefined ? normalizeMaxHops(input.maxHops) : CLUSTER_DEFAULT_MAX_HOPS

    const cycleDetected = wouldEdgeCreateCycle(existingEdges, fromNodeId, toNodeId)
    const maxHops = cycleDetected ? Math.min(requestedMaxHops, CLUSTER_CYCLE_MAX_HOPS) : requestedMaxHops
    const cooldownMinutes = cycleDetected
      ? Math.max(requestedCooldown, CLUSTER_CYCLE_MIN_COOLDOWN_MINUTES)
      : requestedCooldown

    const nowMs = this.now()
    const edgeId = `edge-${randomUUID().slice(0, 8)}`
    this.db
      .prepare(
        `INSERT INTO assistant_cluster_edges (
          user_id, id, from_node_id, to_node_id, label, trigger,
          cooldown_minutes, max_hops, last_fired_at, history_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?)`,
      )
      .run(userId, edgeId, fromNodeId, toNodeId, label, trigger, cooldownMinutes, maxHops, nowMs, nowMs)
    this.bumpRevision(userId, nowMs)
    return {
      edge: this.getEdge(userId, edgeId)!,
      cycleDetected,
      ...(cycleDetected ? { clampedMaxHops: maxHops } : {}),
    }
  }

  deleteEdge(userId: string, edgeId: string): void {
    const result = this.db
      .prepare('DELETE FROM assistant_cluster_edges WHERE user_id=? AND id=?')
      .run(userId, edgeId)
    if (result.changes === 0) throw new AssistantError(404, 'CLUSTER_EDGE_NOT_FOUND')
    this.bumpRevision(userId, this.now())
  }

  recordNodeWake(userId: string, nodeId: string, input: RecordNodeWakeInput): ClusterNode {
    const nowMs = input.nowMs ?? this.now()
    const today = dayKey(nowMs)
    const row = this.db
      .prepare<[string, string], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE user_id=? AND id=?`,
      )
      .get(userId, nodeId)
    if (!row) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')

    const nextWakesToday = (row.wakesDayKey === today ? row.wakesToday : 0) + 1
    const nextRunAt =
      row.scheduleMode === 'interval' ? nowMs + row.intervalHours * HOUR_MS : row.nextRunAt
    const prevLogs = safeParseJsonArray<ClusterNodeLogEntry>(row.logsJson)
    const nextLogs: ClusterNodeLogEntry[] = [
      { id: `log-${randomUUID().slice(0, 8)}`, at: nowMs, kind: 'wake' as const, text: input.reason.slice(0, 400) },
      ...prevLogs,
    ].slice(0, MAX_NODE_LOGS)
    const bubble =
      input.bubble === undefined
        ? '巡检执行中…'
        : input.bubble === null
          ? null
          : input.bubble.trim().slice(0, 120)

    this.db
      .prepare(
        `UPDATE assistant_cluster_nodes
         SET status='running', active_job_id=?, live_bubble=?, wakes_today=?,
             wakes_day_key=?, next_run_at=?, logs_json=?, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(input.jobId, bubble, nextWakesToday, today, nextRunAt, JSON.stringify(nextLogs), nowMs, userId, nodeId)
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)!
  }

  recordNodeTerminal(
    userId: string,
    nodeId: string,
    input: RecordNodeTerminalInput,
  ): ClusterNode | undefined {
    const nowMs = input.nowMs ?? this.now()
    const row = this.db
      .prepare<[string, string], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE user_id=? AND id=?`,
      )
      .get(userId, nodeId)
    if (!row) return undefined

    const nextStatus: ClusterNodeStatus = row.status === 'paused' ? 'paused' : input.status
    const nextRunAt =
      nextStatus === 'paused'
        ? null
        : row.scheduleMode === 'interval'
          ? nowMs + row.intervalHours * HOUR_MS
          : null
    const summary = input.summary.slice(0, 2000)
    const prevLogs = safeParseJsonArray<ClusterNodeLogEntry>(row.logsJson)
    const logKind: ClusterNodeLogEntry['kind'] =
      input.status === 'error' ? 'error' : input.silent ? 'silent' : 'done'
    const nextLogs: ClusterNodeLogEntry[] = [
      { id: `log-${randomUUID().slice(0, 8)}`, at: nowMs, kind: logKind, text: summary.slice(0, 400) },
      ...prevLogs,
    ].slice(0, MAX_NODE_LOGS)
    const nextActiveJobId =
      input.jobId && row.activeJobId && row.activeJobId !== input.jobId ? row.activeJobId : null

    this.db
      .prepare(
        `UPDATE assistant_cluster_nodes
         SET status=?, active_job_id=?, live_bubble=NULL, last_summary=?,
             last_run_at=?, next_run_at=?, logs_json=?, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(nextStatus, nextActiveJobId, summary, nowMs, nextRunAt, JSON.stringify(nextLogs), nowMs, userId, nodeId)
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)
  }

  recordNodeSteer(userId: string, nodeId: string, message: string, nowMs = this.now()): ClusterNode {
    const cleaned = normalizeText(message, 2000, 'INVALID_STEER_MESSAGE')
    const row = this.db
      .prepare<[string, string], RawNodeRow>(
        `SELECT ${NODE_COLUMNS} FROM assistant_cluster_nodes WHERE user_id=? AND id=?`,
      )
      .get(userId, nodeId)
    if (!row) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')

    const stamp = new Date(nowMs).toISOString().slice(0, 16).replace('T', ' ')
    const line = `[人工纠偏 ${stamp}] ${cleaned}`
    let nextMemory = row.memory ? `${row.memory}\n${line}` : line
    if (nextMemory.length > MAX_MEMORY_CHARS) {
      nextMemory = nextMemory.slice(nextMemory.length - MAX_MEMORY_CHARS)
    }
    const prevLogs = safeParseJsonArray<ClusterNodeLogEntry>(row.logsJson)
    const nextLogs: ClusterNodeLogEntry[] = [
      { id: `log-${randomUUID().slice(0, 8)}`, at: nowMs, kind: 'steer' as const, text: cleaned.slice(0, 400) },
      ...prevLogs,
    ].slice(0, MAX_NODE_LOGS)
    const nextBubble = row.activeJobId ? `收到纠偏：${cleaned.slice(0, 36)}` : row.liveBubble

    this.db
      .prepare(
        `UPDATE assistant_cluster_nodes
         SET memory=?, live_bubble=?, logs_json=?, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(nextMemory, nextBubble, JSON.stringify(nextLogs), nowMs, userId, nodeId)
    this.bumpRevision(userId, nowMs)
    return this.getNode(userId, nodeId)!
  }

  recordEdgeFired(
    userId: string,
    edgeId: string,
    input: RecordEdgeFiredInput,
  ): ClusterEdge | undefined {
    const nowMs = input.nowMs ?? this.now()
    const row = this.db
      .prepare<[string, string], RawEdgeRow>(
        `SELECT ${EDGE_COLUMNS} FROM assistant_cluster_edges WHERE user_id=? AND id=?`,
      )
      .get(userId, edgeId)
    if (!row) return undefined

    const prevHistory = safeParseJsonArray<ClusterEdgeHistoryEntry>(row.historyJson)
    const nextHistory: ClusterEdgeHistoryEntry[] = [
      {
        id: `eh-${randomUUID().slice(0, 8)}`,
        at: nowMs,
        text: input.text.slice(0, 240),
        ...(input.blockedReason ? { blockedReason: input.blockedReason.slice(0, 160) } : {}),
      },
      ...prevHistory,
    ].slice(0, MAX_EDGE_HISTORY)
    const nextLastFiredAt = input.blockedReason ? row.lastFiredAt : nowMs

    this.db
      .prepare(
        `UPDATE assistant_cluster_edges
         SET last_fired_at=?, history_json=?, updated_at=?
         WHERE user_id=? AND id=?`,
      )
      .run(nextLastFiredAt, JSON.stringify(nextHistory), nowMs, userId, edgeId)
    this.bumpRevision(userId, nowMs)
    return this.getEdge(userId, edgeId)
  }

  updateNodeLiveBubble(
    userId: string,
    nodeId: string,
    bubble: string | null,
    nowMs = this.now(),
  ): void {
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
        `INSERT INTO assistant_cluster_events (
          id, user_id, at, kind, from_node_id, to_node_id, edge_id, node_id, label, tone
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, userId, nowMs, event.kind, event.fromNodeId ?? null, event.toNodeId ?? null,
        event.edgeId ?? null, event.nodeId ?? null, label, event.tone,
      )
    this.db
      .prepare(
        `DELETE FROM assistant_cluster_events
         WHERE user_id=? AND rowid NOT IN (
           SELECT rowid FROM assistant_cluster_events
           WHERE user_id=? ORDER BY at DESC, rowid DESC LIMIT ?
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
}
