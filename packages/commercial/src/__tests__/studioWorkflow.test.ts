import { configRegistry } from '../configRegistry/index.js'
import { pcmWave } from '../media-studio/orchestrator/creativeRunner.js'
import { makeGrokRunner } from '../grok/application.js'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { Pool, PoolClient } from 'pg'
import sharp from 'sharp'

import { CAPABILITY_SCHEMA_VERSION, ModelCatalogSnapshot } from '../billing/modelCatalog.js'
import { InMemoryPreCheckRedis } from '../billing/preCheck.js'
import { PricingCache } from '../billing/pricing.js'
import {
  GROK_RUNNER_MAX_PROMPT_CHARS,
  STUDIO_CODEX_DIRECTOR,
  masterMaxPromptCharsForContextWindow,
  type GrokRunInput,
  type GrokRunner,
} from '../grok/visionProxy.js'
import { PUBLIC_VISION_AUTHZ } from './helpers/grokVisionFixtures.js'
import type { StudioBlobStore } from '../media-studio/blobs.js'
import { type ComposeOp, type ComposeSpec, buildCommand } from '../media-studio/compose/spec.js'
import type { ComposeRunnerLike } from '../media-studio/orchestrator/compose.js'
import type { ExecuteDeps } from '../media-studio/orchestrator/executeHelpers.js'
import type { ProviderRegistry } from '../media-studio/providers/registry.js'
import type { MediaProvider, MediaRequest, MediaResult } from '../media-studio/providers/types.js'
import type { StudioTask } from '../media-studio/queue.js'
import {
  DirectorTagStreamParser,
  buildDirectorPrompt,
  buildDirectorRequest,
  buildDirectorSystemPrompt,
  buildNodeAliasMap,
  executeDirectorTool,
  serializeConfigLossless,
  streamStudioDirector,
} from '../media-studio/workflow/directorStream.js'
import {
  StudioWorkflowRunner,
  collectUpstreamInputs,
  enqueueWorkflowRun,
  executeWorkflowNodeTask,
  failWorkflowNodeTask,
} from '../media-studio/workflow/runner.js'
import { cutIdentity, renderOptions, resolveExportNode } from '../media-studio/workflow/cutIdentity.js'
import { StudioWorkflowStore } from '../media-studio/workflow/store.js'
import { BUILTIN_WORKFLOW_TEMPLATES } from '../media-studio/workflow/templates.js'
import {
  type WorkflowEdge,
  type WorkflowNode,
  collectDownstream,
  validateWorkflowDag,
} from '../media-studio/workflow/types.js'

const USER_ID = '247'
const PROJECT_ID = '11111111-2222-4333-8444-555555555555'
const P1_ID = 'aaaaaaaa-0001-4000-8000-000000000001'
const IMGA_ID = 'aaaaaaaa-0002-4000-8000-000000000002'
const IMGB_ID = 'aaaaaaaa-0003-4000-8000-000000000003'
const CMP_ID = 'aaaaaaaa-0004-4000-8000-000000000004'
const VID1_ID = 'aaaaaaaa-0005-4000-8000-000000000005'

interface MemNodeRow {
  id: string
  project_id: string
  kind: WorkflowNode['kind']
  label: string
  pos_x: number
  pos_y: number
  config: Record<string, unknown>
  status: WorkflowNode['status']
  stale: boolean
  active_take_id: string | null
  output_data: Record<string, unknown> | null
  last_error: string | null
  progress: number
  progress_label: string
  group_id: string | null
  created_at: Date
  updated_at: Date
}

interface MemEdgeRow {
  id: string
  project_id: string
  source_node_id: string
  source_port: string
  target_node_id: string
  target_port: string
  created_at: Date
}

interface MemTaskRow {
  id: string
  project_id: string
  kind: string
  payload: Record<string, unknown>
  idempotency_key: string
  status: string
  lease_owner: string | null
  lease_epoch: number
  reserved_credits: bigint
  last_error: string | null
}

interface MemTakeRow {
  id: string
  project_id: string
  owner_kind: string
  owner_id: string
  version: number
  provider: string
  model: string
  op: string
  status: string
  blob_sha: string | null
  cost_credits: string
  provider_ref: Record<string, unknown> | null
  qa: Record<string, unknown> | null
  meta: Record<string, unknown>
  error_code: string | null
  created_at: Date
}

interface MemTurnRow {
  id: string
  project_id: string
  user_id: string
  role: 'user' | 'assistant'
  text: string
  references_json: unknown[]
  steps_json: unknown[]
  status: 'streaming' | 'done' | 'failed' | 'canceled'
  model: string
  cost_credits: string
  created_at: Date
  updated_at: Date
}

interface MemEventRow {
  id: string
  project_id: string
  type: string
  payload: Record<string, unknown>
}

function createMemoryWorkflowDb(initial?: {
  nodes?: MemNodeRow[]
  edges?: MemEdgeRow[]
  projectStatus?: string
  audioUsage?: { mine: number; total: number; pending: number }
  grokDebited?: bigint
  userCredits?: bigint
  budgetCredits?: bigint
  legacyLines?: Array<{id:string; shot_id:string;ordinal:number;text:string;active_take_id:string}>
  legacyShots?: Array<{ id: string; ordinal: number; spec: Record<string, unknown>; status: string; active_take_id: string | null }>
}) {
  const project = {
    id: PROJECT_ID,
    user_id: USER_ID,
    title: '测试短片项目',
    brief: '雨夜霓虹短片',
    aspect: '16:9' as const,
    status: initial?.projectStatus ?? 'draft',
    target_sec: 15,
    autonomy: 'max' as const,
    budget_credits: initial?.budgetCredits ?? 5000n,
    spent_credits: 0n,
    reserved_credits: 0n,
    settings: {} as Record<string, unknown>,
  }
  const wallet = { credits: initial?.userCredits ?? 5000n }
  const charges = new Map<string, { id: number; costCredits: bigint }>()
  let nextChargeId = 1
  let nextLedgerId = 1n
  const nodes = new Map<string, MemNodeRow>((initial?.nodes ?? []).map((n) => [n.id, { ...n }]))
  const edges = new Map<string, MemEdgeRow>((initial?.edges ?? []).map((e) => [e.id, { ...e }]))
  const tasks = new Map<string, MemTaskRow>()
  const takes = new Map<string, MemTakeRow>()
  const blobs = new Map<string, { sha: string; mime: string; bytes: Buffer }>()
  const turns = new Map<string, MemTurnRow>()
  const events: MemEventRow[] = []
  const sqlLog: string[] = []
  const runReceipts = new Map<string,{request_key:string;receipt:unknown}>()
  const versions = new Map<string, {timeline:Record<string,unknown>;id:string;compose_node_id:unknown;created_at:Date;label:string}>()
  const audioUsage = {
    mine: initial?.audioUsage?.mine ?? 0,
    total: initial?.audioUsage?.total ?? 0,
    pending: initial?.audioUsage?.pending ?? 0,
  }
  const grokDebited = initial?.grokDebited ?? 0n
  let eventSeq = 1

  const query = async (sqlRaw: string, params: unknown[] = []) => {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim()
    sqlLog.push(sql)

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM org_memberships m JOIN orgs o') || sql.startsWith('SELECT id::text AS id, period_credits::text AS period_credits FROM user_subscriptions')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT u.credits::text AS wallet, COALESCE(us.period_credits, 0)::text AS period FROM users u')) {
      return { rows: [{ wallet: wallet.credits.toString(), period: '0' }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT credits::text AS credits FROM users WHERE id = $1 FOR UPDATE')) {
      return { rows: [{ credits: wallet.credits.toString() }], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE users SET credits = $1 WHERE id = $2')) {
      wallet.credits = BigInt(String(params[0]))
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO credit_ledger')) {
      const id = nextLedgerId++
      return { rows: [{ id: id.toString() }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT cost_credits::text AS cost_credits FROM studio_charges WHERE user_id=$1 AND request_id=$2')) {
      const hit = charges.get(`${params[0]}:${params[1]}`)
      return hit ? { rows: [{ cost_credits: hit.costCredits.toString() }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('INSERT INTO studio_charges(')) {
      const key = `${params[0]}:${params[2]}`
      if (charges.has(key)) return { rows: [], rowCount: 0 }
      const id = nextChargeId++
      charges.set(key, { id, costCredits: BigInt(String(params[3])) })
      return { rows: [{ id: String(id) }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT COALESCE(SUM(t.reserved_credits), 0)::text AS reserved FROM studio_tasks t JOIN studio_projects p')) {
      let sum = 0n
      for (const t of tasks.values()) {
        if ((t.status === 'queued' || t.status === 'leased') && t.reserved_credits > 0n) {
          sum += t.reserved_credits
        }
      }
      return { rows: [{ reserved: sum.toString() }], rowCount: 1 }
    }
    if (sql.includes('FROM rate_limit_events')) {
      return { rows: [{ ...audioUsage }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO rate_limit_events')) {
      const count = Number(params[1] ?? 1)
      audioUsage.mine += count
      audioUsage.total += count
      return { rows: [], rowCount: count }
    }

    if (sql.startsWith('INSERT INTO studio_run_receipts')) {
      runReceipts.set(String(params[1]),{request_key:String(params[2]),receipt:JSON.parse(String(params[3]))})
      return { rows:[],rowCount:1 }
    }
    if (sql.includes('FROM studio_run_receipts')) {
      const r = runReceipts.get(String(params[1]))
      return {rows:r?[r]:[],rowCount:r?1:0}
    }
    if (sql.startsWith('INSERT INTO studio_cut_revisions')) {
      const id = String(params[0])
      versions.set(id,{id,timeline:JSON.parse(String(params[5])), compose_node_id:params[2], created_at:new Date(),label:'手动剪辑'})
      return {rows:[],rowCount:1}
    }
    if (sql.includes('FROM studio_cut_revisions')) {
      const rows = [...versions.values()].reverse().filter(v=> !params[1] || v.id===params[1] || v.compose_node_id===params[1])
      return {rows,rowCount:rows.length}
    }
    // studio_projects
    if (sql.includes('FROM studio_projects') && sql.includes('spent_credits + reserved_credits > budget_credits')) {
      return {
        rows: [{ over: project.spent_credits + project.reserved_credits > project.budget_credits }],
        rowCount: 1,
      }
    }
    if (sql.includes('FROM studio_projects') && sql.includes('WHERE id = $1')) {
      const pid = String(params[0])
      const uid = params.length >= 2 ? String(params[1]) : project.user_id
      if (pid !== project.id || uid !== project.user_id) return { rows: [], rowCount: 0 }
      return {
        rows: [
          {
            ...project,
            budget_credits: project.budget_credits.toString(),
            spent_credits: project.spent_credits.toString(),
            reserved_credits: project.reserved_credits.toString(),
          },
        ],
        rowCount: 1,
      }
    }
    if (sql.startsWith('UPDATE studio_projects SET reserved_credits = reserved_credits + $2')) {
      const est = BigInt(String(params[1]))
      if (sql.includes('budget_credits') && project.spent_credits + project.reserved_credits + est > project.budget_credits) {
        return { rows: [], rowCount: 0 }
      }
      project.reserved_credits += est
      return { rows: [{ id: project.id }], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_projects SET rev=rev+1') && sql.includes('workflowMaterialized')) {
      project.settings = { ...project.settings, workflowMaterialized: true }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('SELECT t.version, t.blob_sha,') && sql.includes('studio_blob_refs')) {
      const [pid, take, cut, revision, uid] = params
      const t = takes.get(String(take))
      if (t?.blob_sha && blobs.has(t.blob_sha) && t.project_id === pid && project.user_id === uid &&
        t.owner_id === cut && t.owner_kind === 'final' && t.status === 'succeeded' &&
        t.meta.revisionId === revision && !t.meta.detached) {
        return { rows: [{ version: t.version, blob_sha: t.blob_sha, preview_sha: t.meta.previewSha, srt_sha: t.meta.srtSha }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('UPDATE studio_projects SET settings =') && sql.includes("'finalDelivery'")) {
      project.settings = { ...project.settings, finalDelivery: JSON.parse(String(params[1])) }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_projects SET settings =')) {
      project.settings = {
        ...project.settings,
        workflowTimeline: JSON.parse(String(params[1])),
      }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith("UPDATE studio_projects SET status = 'done'")) {
      if (['draft', 'running', 'composing'].includes(project.status)) {
        project.status = 'done'
      }
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith("SELECT settings->>'directorModel' AS model FROM studio_projects")) {
      return { rows: [{ model: (project.settings.directorModel as string | null) ?? null }], rowCount: 1 }
    }

    // studio_workflow_nodes
    if (sql.startsWith('SELECT COUNT(*)::int AS n FROM studio_workflow_nodes')) {
      return { rows: [{ n: nodes.size }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT * FROM studio_workflow_nodes WHERE id = $1 AND project_id = $2')) {
      const n = nodes.get(String(params[0]))
      return n ? { rows: [n], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('UPDATE studio_workflow_nodes SET active_take_id = $3, output_data = $4::jsonb')) {
      const n = nodes.get(String(params[0]))
      if (n) {
        n.active_take_id = String(params[2])
        n.output_data = JSON.parse(String(params[3]))
        n.status = 'succeeded'
        n.stale = false
        n.last_error = null
        n.progress = 100
      }
      return n ? { rows: [n], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('SELECT * FROM studio_workflow_nodes WHERE project_id = $1')) {
      const list = [...nodes.values()].sort(
        (a, b) => a.created_at.getTime() - b.created_at.getTime(),
      )
      return { rows: list, rowCount: list.length }
    }
    if (sql.startsWith('DELETE FROM studio_workflow_nodes WHERE project_id = $1 AND NOT (id = ANY')) {
      const keep = new Set(params[1] as string[])
      for (const id of [...nodes.keys()]) if (!keep.has(id)) nodes.delete(id)
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('DELETE FROM studio_workflow_nodes WHERE project_id = $1')) {
      nodes.clear()
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO studio_workflow_nodes')) {
      const id = String(params[0])
      const prev = nodes.get(id)
      const now = new Date()
      const hasStaleCol = params.length >= 11
      const row: MemNodeRow = {
        id,
        project_id: String(params[1]),
        kind: params[2] as WorkflowNode['kind'],
        label: String(params[3]),
        pos_x: Number(params[4]),
        pos_y: Number(params[5]),
        config: JSON.parse(String(params[6])),
        status: prev ? prev.status : (params[7] as WorkflowNode['status']),
        stale: hasStaleCol ? Boolean(params[8]) : false,
        active_take_id: ((hasStaleCol ? params[9] : params[8]) as string | null) ?? null,
        output_data: prev ? prev.output_data : null,
        last_error: prev ? prev.last_error : null,
        progress: prev ? prev.progress : 0,
        progress_label: prev ? prev.progress_label : '',
        group_id: (hasStaleCol ? (params[10] as string | null) : null) ?? null,
        created_at: prev ? prev.created_at : now,
        updated_at: now,
      }
      nodes.set(id, row)
      return { rows: [row], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_workflow_nodes SET stale = TRUE')) {
      const ids = new Set(params[1] as string[])
      let count = 0
      for (const n of nodes.values()) {
        if (ids.has(n.id) && n.status === 'succeeded') {
          n.stale = true
          count++
        }
      }
      return { rows: [], rowCount: count }
    }
    if (sql.startsWith("UPDATE studio_workflow_nodes SET status = 'succeeded', stale = FALSE, progress = 100, progress_label = '已就绪'")) {
      const n = nodes.get(String(params[0]))
      if (n) {
        n.status = 'succeeded'
        n.stale = false
        n.progress = 100
        n.progress_label = '已就绪'
        n.active_take_id = (params[2] as string | null) ?? null
        n.output_data = JSON.parse(String(params[3]))
        n.last_error = null
      }
      return { rows: [], rowCount: n ? 1 : 0 }
    }
    if (sql.startsWith("UPDATE studio_workflow_nodes SET status = 'succeeded', stale = FALSE, progress = 100, progress_label = $3")) {
      const n = nodes.get(String(params[0]))
      if (n) {
        n.status = 'succeeded'
        n.stale = false
        n.progress = 100
        n.progress_label = String(params[2])
        n.active_take_id = (params[3] as string | null) ?? null
        n.output_data = JSON.parse(String(params[4]))
        n.last_error = null
      }
      return { rows: [], rowCount: n ? 1 : 0 }
    }
    if (sql.startsWith("UPDATE studio_workflow_nodes SET status = 'queued'")) {
      const n = nodes.get(String(params[0]))
      if (n) {
        n.status = 'queued'
        n.stale = false
        n.progress = 0
        n.progress_label = String(params[2])
        n.last_error = null
      }
      return { rows: [], rowCount: n ? 1 : 0 }
    }
    if (sql.startsWith("UPDATE studio_workflow_nodes SET status = 'running'")) {
      const n = nodes.get(String(params[0]))
      if (n) {
        n.status = 'running'
        n.progress = Number(params[2])
        n.progress_label = String(params[3])
        n.last_error = null
      }
      return { rows: [], rowCount: n ? 1 : 0 }
    }
    if (sql.startsWith("UPDATE studio_workflow_nodes SET status = 'failed'")) {
      const n = nodes.get(String(params[0]))
      if (n) {
        n.status = 'failed'
        n.progress = 0
        n.progress_label = '执行失败'
        n.last_error = String(params[2])
      }
      return { rows: [], rowCount: n ? 1 : 0 }
    }
    if (sql.startsWith("UPDATE studio_workflow_nodes SET status = 'canceled'")) {
      const ids = new Set(params[1] as string[])
      const canceled: Array<{ id: string }> = []
      for (const n of nodes.values()) {
        if (ids.has(n.id) && n.status === 'queued') {
          n.status = 'canceled'
          n.progress = 0
          n.progress_label = '上游失败已取消'
          n.last_error = String(params[2])
          canceled.push({ id: n.id })
        }
      }
      return { rows: canceled, rowCount: canceled.length }
    }

    // studio_workflow_edges
    if (sql.startsWith('SELECT * FROM studio_workflow_edges WHERE project_id = $1')) {
      const list = [...edges.values()]
      return { rows: list, rowCount: list.length }
    }
    if (sql.startsWith('DELETE FROM studio_workflow_edges WHERE project_id = $1 AND NOT (id = ANY')) {
      const keep = new Set(params[1] as string[])
      for (const id of [...edges.keys()]) if (!keep.has(id)) edges.delete(id)
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('DELETE FROM studio_workflow_edges WHERE project_id = $1')) {
      edges.clear()
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO studio_workflow_edges')) {
      const id = String(params[0])
      edges.set(id, {
        id,
        project_id: String(params[1]),
        source_node_id: String(params[2]),
        source_port: String(params[3]),
        target_node_id: String(params[4]),
        target_port: String(params[5]),
        created_at: new Date(),
      })
      return { rows: [], rowCount: 1 }
    }

    // studio_tasks
    if (sql.startsWith("SELECT id::text AS id, payload->>'nodeId' AS node_id FROM studio_tasks WHERE project_id = $1 AND kind = 'workflow_node'")) {
      const rows = [...tasks.values()]
        .filter((t) => t.project_id === String(params[0]) && t.kind === 'workflow_node' && (t.status === 'queued' || t.status === 'leased'))
        .map((t) => ({ id: t.id, node_id: typeof t.payload.nodeId === 'string' ? t.payload.nodeId : null }))
      return { rows, rowCount: rows.length }
    }
    if (sql.startsWith('INSERT INTO studio_tasks(')) {
      const id = String(params[0])
      const key = String(params[4])
      for (const existing of tasks.values()) {
        if (existing.idempotency_key === key) return { rows: [], rowCount: 0 }
      }
      tasks.set(id, {
        id,
        project_id: String(params[1]),
        kind: String(params[2]),
        payload: JSON.parse(String(params[3])),
        idempotency_key: key,
        status: 'queued',
        lease_owner: null,
        lease_epoch: 0,
        reserved_credits: BigInt(String(params[8] ?? '0')),
        last_error: null,
      })
      return { rows: [{ id }], rowCount: 1 }
    }
    if (sql.startsWith('SELECT id::text AS id, project_id::text AS project_id FROM studio_tasks WHERE idempotency_key=$1')) {
      const key = String(params[0])
      const found = [...tasks.values()].find((t) => t.idempotency_key === key)
      return found ? { rows: [{ id: found.id, project_id: found.project_id }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.startsWith("SELECT 1 FROM studio_tasks WHERE id = $1 AND lease_owner = $2 AND lease_epoch = $3 AND status = 'leased'")) {
      const t = tasks.get(String(params[0]))
      const ok = t && t.lease_owner === params[1] && t.lease_epoch === params[2] && t.status === 'leased'
      return ok ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('UPDATE studio_tasks SET reserved_credits = $2')) {
      const t = tasks.get(String(params[0]))
      if (t) t.reserved_credits = BigInt(String(params[1]))
      return { rows: [], rowCount: t ? 1 : 0 }
    }
    if (sql.startsWith('UPDATE studio_tasks SET payload = payload || $2::jsonb')) {
      const t = tasks.get(String(params[0]))
      if (t) t.payload = { ...t.payload, ...JSON.parse(String(params[1])) }
      return { rows: [], rowCount: t ? 1 : 0 }
    }
    if (sql.startsWith("UPDATE studio_tasks SET payload = payload - 'takeId' - 'providerId'")) {
      const t = tasks.get(String(params[0]))
      if (t) {
        const { takeId: _dropTake, providerId: _dropProvider, ...next } = t.payload
        t.payload = next
      }
      return { rows: [], rowCount: t ? 1 : 0 }
    }
    if (sql.startsWith('UPDATE studio_tasks SET status=$4, last_error=$5')) {
      const t = tasks.get(String(params[0]))
      if (t && t.lease_owner === params[1] && t.lease_epoch === params[2] && t.status === 'leased') {
        t.status = String(params[3])
        t.last_error = (params[4] as string | null) ?? null
        t.lease_owner = null
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }
    if (sql.startsWith('WITH t AS ( SELECT id, reserved_credits AS held')) {
      const t = tasks.get(String(params[0]))
      if (!t) return { rows: [], rowCount: 0 }
      const charged = BigInt(String(params[2]))
      const release = Boolean(params[3])
      const booked = BigInt(String(t.payload.booked ?? '0'))
      const delta = charged - booked
      const released = release ? t.reserved_credits : 0n
      t.payload = { ...t.payload, booked: charged.toString() }
      if (release) t.reserved_credits = 0n
      project.spent_credits = project.spent_credits + delta > 0n ? project.spent_credits + delta : 0n
      project.reserved_credits =
        project.reserved_credits - released > 0n ? project.reserved_credits - released : 0n
      return { rows: [{ delta: delta.toString(), released: released.toString() }], rowCount: 1 }
    }

    // studio_takes
    if (sql.startsWith('SELECT COALESCE(MAX(version), 0) + 1 AS next FROM studio_takes')) {
      const kind = String(params[0])
      const ownerId = String(params[1])
      let maxV = 0
      for (const t of takes.values()) {
        if (t.owner_kind === kind && t.owner_id === ownerId && t.version > maxV) maxV = t.version
      }
      return { rows: [{ next: maxV + 1 }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO studio_takes(')) {
      const id = String(params[0])
      takes.set(id, {
        id,
        project_id: String(params[1]),
        owner_kind: String(params[2]),
        owner_id: String(params[3]),
        version: Number(params[4]),
        provider: String(params[5]),
        model: String(params[6]),
        op: String(params[7]),
        status: 'running',
        blob_sha: null,
        cost_credits: '0',
        provider_ref: null,
        qa: null,
        meta: JSON.parse(String(params[10])),
        error_code: null,
        created_at: new Date(),
      })
      return { rows: [{ id }], rowCount: 1 }
    }
    if (sql.startsWith("UPDATE studio_takes SET status = 'succeeded'")) {
      const t = takes.get(String(params[0]))
      if (t) {
        t.status = 'succeeded'
        t.blob_sha = (params[1] as string | null) ?? null
        t.cost_credits = String(params[2])
        if (params[3]) t.provider_ref = JSON.parse(String(params[3]))
        if (params[4]) t.model = String(params[4])
        t.meta = { ...t.meta, ...JSON.parse(String(params[5])) }
      }
      return { rows: [], rowCount: t ? 1 : 0 }
    }
    if (sql.startsWith("UPDATE studio_takes SET status = 'failed'")) {
      const t = takes.get(String(params[0]))
      if (t && (t.status === 'queued' || t.status === 'running')) {
        t.status = 'failed'
        t.error_code = String(params[1])
        t.cost_credits = String(params[2])
      }
      return { rows: [], rowCount: t ? 1 : 0 }
    }
    if (sql.startsWith('SELECT t.id::text AS id, t.status, t.owner_id::text AS owner_id')) {
      const t = takes.get(String(params[0]))
      if (!t || t.project_id !== String(params[1])) return { rows: [], rowCount: 0 }
      return {
        rows: [
          {
            id: t.id,
            status: t.status,
            owner_id: t.owner_id,
            owner_kind: t.owner_kind,
            blob_sha: t.blob_sha,
            mime: t.blob_sha ? (blobs.get(t.blob_sha)?.mime ?? null) : null,
            provider: t.provider,
            model: t.model,
            meta: t.meta,
          },
        ],
        rowCount: 1,
      }
    }
    if (sql.startsWith('SELECT t.id::text AS id, t.blob_sha, t.provider')) {
      const ids = new Set(params[1] as string[])
      const rows = [...takes.values()]
        .filter((t) => ids.has(t.id))
        .map((t) => ({
          id: t.id,
          blob_sha: t.blob_sha,
          provider: t.provider,
          model: t.model,
          op: t.op,
          meta: t.meta,
          provider_ref: t.provider_ref,
          mime: t.blob_sha ? (blobs.get(t.blob_sha)?.mime ?? null) : null,
        }))
      return { rows, rowCount: rows.length }
    }
    if (sql.startsWith('SELECT id::text AS id, owner_id::text AS owner_id, version')) {
      const ownerFilter =
        sql.includes('owner_id = ANY($2') && Array.isArray(params[1])
          ? new Set((params[1] as string[]).map((x) => String(x)))
          : null
      const rows = [...takes.values()]
        .filter(
          (t) =>
            t.project_id === String(params[0]) && (!ownerFilter || ownerFilter.has(t.owner_id)),
        )
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .map((t) => ({
          id: t.id,
          owner_id: t.owner_id,
          version: t.version,
          status: t.status,
          provider: t.provider,
          model: t.model,
          blob_sha: t.blob_sha,
          qa: t.qa,
          meta: t.meta,
        }))
      return { rows, rowCount: rows.length }
    }

    // studio_director_turns
    if (sql.startsWith('SELECT * FROM studio_director_turns WHERE project_id = $1')) {
      const list = [...turns.values()].sort(
        (a, b) => a.created_at.getTime() - b.created_at.getTime(),
      )
      const rows = (sql.includes('created_at DESC') ? list.reverse() : list).slice(0, 80)
      return { rows, rowCount: rows.length }
    }
    if (sql.startsWith('INSERT INTO studio_director_turns(')) {
      const now = new Date()
      const row: MemTurnRow = {
        id: String(params[0]),
        project_id: String(params[1]),
        user_id: String(params[2]),
        role: params[3] as 'user' | 'assistant',
        text: String(params[4]),
        references_json: JSON.parse(String(params[5])),
        steps_json: JSON.parse(String(params[6])),
        status: params[7] as MemTurnRow['status'],
        model: String(params[8]),
        cost_credits: '0',
        created_at: now,
        updated_at: now,
      }
      turns.set(row.id, row)
      return { rows: [row], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE studio_director_turns SET')) {
      const t = turns.get(String(params[0]))
      if (t) {
        if (params[1] !== null && params[1] !== undefined) t.text = String(params[1])
        if (params[2] !== null && params[2] !== undefined) t.steps_json = JSON.parse(String(params[2]))
        if (params[3] !== null && params[3] !== undefined) t.status = params[3] as MemTurnRow['status']
        if (params[4] !== null && params[4] !== undefined) t.cost_credits = String(params[4])
        if (params[5] !== null && params[5] !== undefined) t.model = String(params[5])
        t.updated_at = new Date()
      }
      return { rows: [], rowCount: t ? 1 : 0 }
    }

    // studio_events
    if (sql.startsWith('INSERT INTO studio_events(')) {
      const id = String(eventSeq++)
      events.push({
        id,
        project_id: String(params[0]),
        type: String(params[1]),
        payload: JSON.parse(String(params[2])),
      })
      return { rows: [{ id }], rowCount: 1 }
    }

    // grokCharged / legacy materialization fallbacks
    if (sql.includes('FROM usage_records')) {
      return { rows: [{ debited: grokDebited.toString() }], rowCount: 1 }
    }
    if (sql.includes('FROM studio_lines')) {
      const rows = initial?.legacyLines ?? []
      return {rows, rowCount:rows.length}
    }
    if (sql.includes('FROM studio_shots')) {
      const rows = initial?.legacyShots ?? []
      return { rows, rowCount: rows.length }
    }
    if (
      sql.includes('FROM studio_assets') ||
      sql.includes('FROM studio_lines') ||
      sql.includes('FROM studio_takes')
    ) {
      return { rows: [], rowCount: 0 }
    }

    throw new Error(`Unhandled SQL in workflow test mock: ${sql}`)
  }

  const client = {
    query: query as PoolClient['query'],
    release: () => {},
  } as unknown as PoolClient

  const pool = {
    query: query as Pool['query'],
    connect: async () => client,
  } as unknown as Pool

  const leaseTask = (taskId: string): StudioTask => {
    const row = tasks.get(taskId)
    if (!row) throw new Error(`task ${taskId} not found`)
    row.status = 'leased'
    row.lease_owner = 'test-worker'
    row.lease_epoch += 1
    return {
      id: row.id,
      owner: 'test-worker',
      epoch: row.lease_epoch,
      projectId: row.project_id,
      kind: row.kind,
      payload: { ...row.payload },
      attempts: 1,
      execRequestId: `studio:${row.id}`,
      affinity: null,
      providerJobRef: null,
      reservedCredits: row.reserved_credits,
      failover: false,
    }
  }

  const blobStore = {
    put: async (args: { mime: string; source: Buffer }) => {
      const sha = `${'a'.repeat(56)}${String(blobs.size + 1).padStart(8, '0')}`
      blobs.set(sha, { sha, mime: args.mime, bytes: args.source })
      return { sha, bytes: args.source.length, mime: args.mime, newForUser: true }
    },
    open: async (_uid: bigint, sha: string) => {
      const b = blobs.get(sha)
      return b ? { path: `/mock/${sha}`, bytes: b.bytes.length, mime: b.mime, sha } : null
    },
    openCatalog: async () => null,
  } as unknown as StudioBlobStore

  return { pool, project, wallet, charges, nodes, edges, tasks, takes, blobs, turns, events, sqlLog, audioUsage, leaseTask, blobStore }
}

function makeFakeImageProvider(id: string, costCredits = 10n): MediaProvider {
  return {
    id,
    adapter: id,
    kind: 'image',
    label: `Mock ${id}`,
    priority: 10,
    models: () => [
      { id: 'mock-img-v1', label: 'Mock Image v1', ops: ['image.generate', 'image.edit'], isDefault: true },
    ],
    status: () => ({ state: 'ready' }),
    estimateMaxCost: () => costCredits,
    affinity: () => null,
    chargedFor: async () => costCredits,
    run: async (_ctx, req: MediaRequest): Promise<MediaResult> => ({
      outputs: [{ bytes: Buffer.from(`PNG:${id}:${req.prompt ?? ''}`), mime: 'image/png' }],
      model: req.model ?? 'mock-img-v1',
      costCredits,
      charged: true,
      overReservation: false,
      providerRef: { table: 'mock_ledger', id: `ref-${id}` },
    }),
  }
}

function makeFakeRegistry(list: MediaProvider[]): ProviderRegistry {
  return {
    list: () => list,
    get: (id) => list.find((p) => p.id === id),
    candidates: (kind, op) =>
      list.filter((p) => p.kind === kind && p.models().some((m) => m.ops.includes(op))),
    describe: () => ({
      kinds: [
        {
          kind: 'image',
          state: list.some((p) => p.kind === 'image') ? 'ready' : 'unconfigured',
          providers: list
            .filter((p) => p.kind === 'image')
            .map((p) => ({ id: p.id, label: p.label, state: 'ready', models: p.models() })),
        },
        { kind: 'video', state: 'unconfigured', reason: 'NO_PROVIDER', providers: [] },
        { kind: 'voice', state: 'unconfigured', reason: 'NO_PROVIDER', providers: [] },
        { kind: 'music', state: 'unconfigured', reason: 'NO_PROVIDER', providers: [] },
      ],
    }),
  }
}

function makeFakeSseResponse() {
  let statusCode = 0
  let headers: Record<string, string> = {}
  let raw = ''
  let ended = false
  const res = {
    get headersSent() {
      return statusCode !== 0
    },
    get writableEnded() {
      return ended
    },
    writeHead(code: number, hdrs: Record<string, string>) {
      statusCode = code
      headers = hdrs
      return res
    },
    write(chunk: string) {
      raw += chunk
      return true
    },
    end() {
      ended = true
    },
  } as unknown as ServerResponse

  const parseEvents = () => {
    const out: Array<{ event: string; data: Record<string, unknown> }> = []
    for (const block of raw.split('\n\n')) {
      const trimmed = block.trim()
      if (!trimmed) continue
      let event = ''
      let dataStr = ''
      for (const line of trimmed.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7).trim()
        else if (line.startsWith('data: ')) dataStr += line.slice(6)
      }
      if (event) out.push({ event, data: JSON.parse(dataStr) })
    }
    return out
  }

  return {
    res,
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getRaw: () => raw,
    parseEvents,
  }
}

function makeNodeRow(
  id: string,
  kind: WorkflowNode['kind'],
  label: string,
  config: Record<string, unknown>,
  status: WorkflowNode['status'] = 'idle',
): MemNodeRow {
  const now = new Date()
  return {
    id,
    project_id: PROJECT_ID,
    kind,
    label,
    pos_x: 0,
    pos_y: 0,
    config,
    status,
    stale: false,
    active_take_id: null,
    output_data: null,
    last_error: null,
    progress: status === 'succeeded' ? 100 : 0,
    progress_label: '',
    group_id: null,
    created_at: now,
    updated_at: now,
  }
}

function makeEdgeRow(
  id: string,
  sourceNodeId: string,
  sourcePort: string,
  targetNodeId: string,
  targetPort: string,
): MemEdgeRow {
  return {
    id,
    project_id: PROJECT_ID,
    source_node_id: sourceNodeId,
    source_port: sourcePort,
    target_node_id: targetNodeId,
    target_port: targetPort,
    created_at: new Date(),
  }
}

describe('Media Studio DAG validation & downstream stale cascade', () => {
  it('validates legal DAG in topological order and rejects cycles, self-loops, and port mismatches', () => {
    const nodes = [
      { id: 'p1', kind: 'source_prompt' as const },
      { id: 'imgA', kind: 'gen_image' as const },
      { id: 'imgB', kind: 'gen_image' as const },
      { id: 'cmp', kind: 'compare_select' as const },
      { id: 'vid1', kind: 'gen_video' as const },
    ]
    const edges = [
      { sourceNodeId: 'p1', sourcePort: 'text', targetNodeId: 'imgA', targetPort: 'text' },
      { sourceNodeId: 'p1', sourcePort: 'text', targetNodeId: 'imgB', targetPort: 'text' },
      { sourceNodeId: 'imgA', sourcePort: 'image', targetNodeId: 'cmp', targetPort: 'in_a' },
      { sourceNodeId: 'imgB', sourcePort: 'image', targetNodeId: 'cmp', targetPort: 'in_b' },
      { sourceNodeId: 'cmp', sourcePort: 'out', targetNodeId: 'vid1', targetPort: 'image' },
    ]
    const okRes = validateWorkflowDag(nodes, edges)
    assert.equal(okRes.ok, true)
    if (okRes.ok) {
      assert.ok(okRes.order.indexOf('p1') < okRes.order.indexOf('imgA'))
      assert.ok(okRes.order.indexOf('imgA') < okRes.order.indexOf('cmp'))
      assert.ok(okRes.order.indexOf('imgB') < okRes.order.indexOf('cmp'))
      assert.ok(okRes.order.indexOf('cmp') < okRes.order.indexOf('vid1'))
    }

    // Self-loop
    const selfRes = validateWorkflowDag(
      [{ id: 'cmp', kind: 'compare_select' }],
      [{ sourceNodeId: 'cmp', sourcePort: 'out', targetNodeId: 'cmp', targetPort: 'in_a' }],
    )
    assert.equal(selfRes.ok, false)
    if (!selfRes.ok) assert.match(selfRes.error, /自身/)

    // Cycle A -> B -> A
    const cycleRes = validateWorkflowDag(
      [
        { id: 'c1', kind: 'compare_select' },
        { id: 'c2', kind: 'compare_select' },
      ],
      [
        { sourceNodeId: 'c1', sourcePort: 'out', targetNodeId: 'c2', targetPort: 'in_a' },
        { sourceNodeId: 'c2', sourcePort: 'out', targetNodeId: 'c1', targetPort: 'in_a' },
      ],
    )
    assert.equal(cycleRes.ok, false)
    if (!cycleRes.ok) assert.match(cycleRes.error, /循环依赖/)

    // Incompatible ports (text -> image)
    const badPortRes = validateWorkflowDag(
      [
        { id: 'p1', kind: 'source_prompt' },
        { id: 'vid1', kind: 'gen_video' },
      ],
      [{ sourceNodeId: 'p1', sourcePort: 'text', targetNodeId: 'vid1', targetPort: 'image' }],
    )
    assert.equal(badPortRes.ok, false)
    if (!badPortRes.ok) assert.match(badPortRes.error, /不兼容/)
  })

  it('collects strict downstream descendants and marks succeeded downstream nodes stale on patchGraph', async () => {
    const edges: Pick<WorkflowEdge, 'sourceNodeId' | 'targetNodeId'>[] = [
      { sourceNodeId: P1_ID, targetNodeId: IMGA_ID },
      { sourceNodeId: P1_ID, targetNodeId: IMGB_ID },
      { sourceNodeId: IMGA_ID, targetNodeId: CMP_ID },
      { sourceNodeId: IMGB_ID, targetNodeId: CMP_ID },
      { sourceNodeId: CMP_ID, targetNodeId: VID1_ID },
    ]
    assert.deepEqual(new Set(collectDownstream([P1_ID], edges)), new Set([IMGA_ID, IMGB_ID, CMP_ID, VID1_ID]))
    assert.deepEqual(new Set(collectDownstream([IMGA_ID], edges)), new Set([CMP_ID, VID1_ID]))

    const db = createMemoryWorkflowDb({
      nodes: [
        makeNodeRow(P1_ID, 'source_prompt', '主提示词', { text: '初始文案' }, 'succeeded'),
        makeNodeRow(IMGA_ID, 'gen_image', '方案 A', { prompt: '' }, 'succeeded'),
        makeNodeRow(IMGB_ID, 'gen_image', '方案 B', { prompt: '' }, 'succeeded'),
        makeNodeRow(CMP_ID, 'compare_select', 'A/B 对比', { selectedSlot: 'in_a' }, 'succeeded'),
      ],
      edges: [
        makeEdgeRow('e1', P1_ID, 'text', IMGA_ID, 'text'),
        makeEdgeRow('e2', P1_ID, 'text', IMGB_ID, 'text'),
        makeEdgeRow('e3', IMGA_ID, 'image', CMP_ID, 'in_a'),
        makeEdgeRow('e4', IMGB_ID, 'image', CMP_ID, 'in_b'),
      ],
    })
    const store = new StudioWorkflowStore(db.pool)
    const patched = await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [{ id: P1_ID, config: { text: '修改后的雨夜赛博朋克文案' } }],
    })
    assert.deepEqual(new Set(patched.staleNodeIds), new Set([IMGA_ID, IMGB_ID, CMP_ID]))
    assert.equal(db.nodes.get(P1_ID)?.stale, true)
    assert.equal(db.nodes.get(IMGA_ID)?.stale, true)
    assert.equal(db.nodes.get(CMP_ID)?.stale, true)
  })
})

describe('Media Studio workflow DAG runner (waves, execution, failure cascade)', () => {
  it('resolves immediate source nodes synchronously and schedules async DAG waves only when all upstream succeed', async () => {
    const db = createMemoryWorkflowDb({
      nodes: [
        makeNodeRow(P1_ID, 'source_prompt', '统一提示词', { text: '雨夜霓虹街角特写', role: 'prompt' }),
        makeNodeRow(IMGA_ID, 'gen_image', '方案 A', { prompt: '', provider: 'mock-a', aspect: '16:9' }),
        makeNodeRow(IMGB_ID, 'gen_image', '方案 B', { prompt: '', provider: 'mock-b', aspect: '16:9' }),
        makeNodeRow(CMP_ID, 'compare_select', 'A/B 对比', { selectedSlot: 'in_b' }),
        makeNodeRow(VID1_ID, 'gen_video', '动态镜头', { prompt: '缓慢推镜', aspect: '16:9', durationSec: 5 }),
      ],
      edges: [
        makeEdgeRow('e1', P1_ID, 'text', IMGA_ID, 'text'),
        makeEdgeRow('e2', P1_ID, 'text', IMGB_ID, 'text'),
        makeEdgeRow('e3', IMGA_ID, 'image', CMP_ID, 'in_a'),
        makeEdgeRow('e4', IMGB_ID, 'image', CMP_ID, 'in_b'),
        makeEdgeRow('e5', CMP_ID, 'out', VID1_ID, 'image'),
      ],
    })
    const store = new StudioWorkflowStore(db.pool)
    const providers = makeFakeRegistry([
      makeFakeImageProvider('mock-a', 12n),
      makeFakeImageProvider('mock-b', 15n),
    ])
    const kicked: string[] = []
    const runner = new StudioWorkflowRunner(db.pool, store, providers, (pid) => kicked.push(pid))

    const enq = await runner.enqueueRun({
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'downstream',
      nodeId: P1_ID,
    })

    // P1 is immediate -> succeeded synchronously
    assert.deepEqual(enq.immediateNodeIds, [P1_ID])
    assert.equal(db.nodes.get(P1_ID)?.status, 'succeeded')
    assert.equal(db.nodes.get(P1_ID)?.progress, 100)
    assert.deepEqual(db.nodes.get(P1_ID)?.output_data?.deliveryReceipt, {
      runId: enq.runId, takeId: null, blobSha: null,
    })
    assert.equal(db.nodes.get(P1_ID)?.output_data?.text, '雨夜霓虹街角特写')

    // Wave 1: only IMGA and IMGB are enqueued as studio_tasks; CMP and VID1 wait in queued state
    assert.deepEqual(new Set(enq.queuedNodeIds), new Set([IMGA_ID, IMGB_ID]))
    assert.deepEqual(new Set(enq.waitingNodeIds), new Set([CMP_ID, VID1_ID]))
    assert.equal(db.tasks.size, 2)
    assert.equal(db.nodes.get(CMP_ID)?.status, 'queued')
    assert.equal(db.nodes.get(VID1_ID)?.status, 'queued')
    assert.deepEqual(kicked, [PROJECT_ID])

    const deps: ExecuteDeps = {
      pool: db.pool,
      blobs: db.blobStore,
      providers,
      systemVoices: async () => [],
    }

    // Execute IMGA (first branch) -> CMP must NOT be enqueued yet because IMGB is still queued
    const taskA = [...db.tasks.values()].find((t) => t.payload.nodeId === IMGA_ID)!
    await executeWorkflowNodeTask(deps, db.leaseTask(taskA.id), new AbortController().signal)
    assert.equal(db.nodes.get(IMGA_ID)?.status, 'succeeded')
    assert.ok(db.nodes.get(IMGA_ID)?.active_take_id)
    assert.deepEqual(db.nodes.get(IMGA_ID)?.output_data?.deliveryReceipt, {
      runId: enq.runId, taskId: taskA.id, takeId: db.nodes.get(IMGA_ID)?.active_take_id,
      blobSha: db.nodes.get(IMGA_ID)?.output_data?.blobSha,
    })
    assert.equal(db.tasks.size, 2) // CMP still waiting for IMGB

    // Execute IMGB (second branch) -> now both IMGA and IMGB succeeded, so CMP wave-2 task is enqueued!
    const taskB = [...db.tasks.values()].find((t) => t.payload.nodeId === IMGB_ID)!
    await executeWorkflowNodeTask(deps, db.leaseTask(taskB.id), new AbortController().signal)
    assert.equal(db.nodes.get(IMGB_ID)?.status, 'succeeded')
    assert.equal(db.project.spent_credits, 27n)
    assert.equal(db.project.reserved_credits, 0n)

    const taskCmp = [...db.tasks.values()].find((t) => t.payload.nodeId === CMP_ID)
    assert.ok(taskCmp, 'CMP wave-2 task should be enqueued after both upstream branches succeeded')

    // Execute CMP (zero-cost compare_select picking slot in_b) -> forwards IMGB take & triggers VID1 wave-3
    await executeWorkflowNodeTask(deps, db.leaseTask(taskCmp.id), new AbortController().signal)
    assert.equal(db.nodes.get(CMP_ID)?.status, 'succeeded')
    assert.equal(db.nodes.get(CMP_ID)?.active_take_id, db.nodes.get(IMGB_ID)?.active_take_id)
    assert.deepEqual(db.nodes.get(CMP_ID)?.output_data?.deliveryReceipt, {
      runId: enq.runId, taskId: taskCmp.id, takeId: db.nodes.get(IMGB_ID)?.active_take_id,
      blobSha: db.nodes.get(IMGB_ID)?.output_data?.blobSha,
    })
    const taskVid = [...db.tasks.values()].find((t) => t.payload.nodeId === VID1_ID)
    assert.ok(taskVid, 'VID1 wave-3 task should be enqueued after compare_select finishes')

    // Fail VID1 -> marks VID1 failed cleanly (and test downstream cancel on a fresh run)
    await failWorkflowNodeTask(deps, db.leaseTask(taskVid.id), new Error('video provider offline'))
    assert.equal(db.nodes.get(VID1_ID)?.status, 'failed')
    assert.match(db.nodes.get(VID1_ID)?.last_error ?? '', /video provider offline/)
  })

  it('cancels downstream queued nodes when an upstream node fails', async () => {
    const db = createMemoryWorkflowDb({
      nodes: [
        makeNodeRow(P1_ID, 'source_prompt', '提示词', { text: '海边日落' }),
        makeNodeRow(IMGA_ID, 'gen_image', '首帧', { prompt: '' }),
        makeNodeRow(VID1_ID, 'gen_video', '视频', { prompt: '' }),
      ],
      edges: [
        makeEdgeRow('e1', P1_ID, 'text', IMGA_ID, 'text'),
        makeEdgeRow('e2', IMGA_ID, 'image', VID1_ID, 'image'),
      ],
    })
    const store = new StudioWorkflowStore(db.pool)
    const providers = makeFakeRegistry([makeFakeImageProvider('mock-a')])
    const enq = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'downstream',
      nodeId: P1_ID,
    })
    assert.deepEqual(enq.queuedNodeIds, [IMGA_ID])
    assert.deepEqual(enq.waitingNodeIds, [VID1_ID])

    const deps: ExecuteDeps = {
      pool: db.pool,
      blobs: db.blobStore,
      providers,
      systemVoices: async () => [],
    }
    const imgTask = [...db.tasks.values()].find((t) => t.payload.nodeId === IMGA_ID)!
    await failWorkflowNodeTask(deps, db.leaseTask(imgTask.id), new Error('upstream boom'))

    assert.equal(db.nodes.get(IMGA_ID)?.status, 'failed')
    assert.equal(db.nodes.get(VID1_ID)?.status, 'canceled')
    assert.ok(
      db.events.some(
        (e) =>
          e.type === 'workflow.node_status' &&
          e.payload.nodeId === VID1_ID &&
          e.payload.status === 'canceled',
      ),
    )
  })
})

describe('Media Studio live director SSE stream & tool loop', () => {
  it('strips <studio_tool> across arbitrary 1-char chunk splits without any tag leakage', () => {
    const parser = new DirectorTagStreamParser()
    const raw =
      '先为你搭建节点。<studio_tool>{"tool":"inspect_workspace","title":"检查画布","args":{}}</studio_tool>已完成检查。'
    let emitted = ''
    for (const ch of raw) emitted += parser.push(ch)
    emitted += parser.flush()

    assert.equal(emitted, '先为你搭建节点。已完成检查。')
    assert.equal(emitted.includes('<studio_tool>'), false)
    assert.equal(emitted.includes('</studio_tool>'), false)
    assert.equal(parser.toolCalls.length, 1)
    assert.equal(parser.toolCalls[0]?.call?.tool, 'inspect_workspace')
  })

  it('OCV5-1581: completed patch items reach SSE while the answer is still open, without partial writes', async () => {
    const db = createMemoryWorkflowDb()
    db.project.brief = ''
    const store = new StudioWorkflowStore(db.pool)
    const sse = makeFakeSseResponse()
    const observed: unknown[] = []
    const events = () => sse.parseEvents().filter(e => e.event === 'graph_preview')
    let count = 0
    const grok: GrokRunner = async input => {
      const pieces = [
        '先搭画布。<studio_tool>{"tool":"apply_workflow_patch","args":{"nodes":[',
        JSON.stringify({ refId: 'p', kind: 'source_prompt', label: '开场「}]"」', config: {
          text: '不可显示的参数', nested: { nodes: [{ kind: 'gen_image' }] },
        } }),
        ',{"kind":"gen_video","refId":"v","label":"接近视界","config":{"durationSec":15}}',
        '],"edges":[{"sourceRef":"p","sourcePort":"text","targetRef":"v","targetPort":"text"}]',
        '}}</studio_tool>',
      ]
      const text = count++ === 0 ? pieces.join('') : '完成'
      if (count === 1) {
        for (const part of pieces) {
          for (const ch of part) await input.onDelta?.(ch)
          observed.push([events().length, db.nodes.size])
        }
      }
      return { text, requestId: input.requestId, model: 'gpt-6.3-astra', usage: {
        input_tokens: 20, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
      } }
    }
    await streamStudioDirector({ res: sse.res, pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID,
      text: '搭画布，不开拍', grok })
    assert.deepEqual(observed, [[1, 0], [2, 0], [3, 0], [4, 0], [4, 0]])
    assert.deepEqual(events().map(e => e.data.stage), ['begin', 'node', 'node', 'edge', 'end'])
    assert.equal((events()[1]!.data.node as {label: string}).label, '开场「}]"」')
    assert.doesNotMatch(JSON.stringify(events()), /不可显示的参数|<studio_tool>|nested/)
    assert.equal(sse.parseEvents().filter(e => e.event === 'graph_updated').length, 1)
    assert.equal(db.nodes.size, 2)
    assert.equal(db.edges.size, 1)
  })

  it('OCV5-1581: interrupted streams never persist tentative nodes or start a generation', async () => {
    const db = createMemoryWorkflowDb()
    db.project.brief = ''
    const store = new StudioWorkflowStore(db.pool)
    const sse = makeFakeSseResponse()
    const abort = new AbortController()
    const grok: GrokRunner = async input => {
      const text = '<studio_tool>{"tool":"apply_workflow_patch","args":{"autoRun":true,"nodes":[{"refId":"a","kind":"gen_image"}'
      await input.onDelta?.(text)
      abort.abort()
      return { text, model: input.model!, requestId: input.requestId, usage: {
        input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
      } }
    }
    await streamStudioDirector({ res: sse.res, pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID,
      text: '搭建', grok, signal: abort.signal })
    assert.ok(sse.parseEvents().some(e => e.event === 'graph_preview' && e.data.stage === 'node'))
    assert.equal(db.nodes.size, 0)
    assert.equal(db.tasks.size, 0)
    assert.equal([...db.turns.values()].find(t => t.role === 'assistant')?.status, 'canceled')
  })

  it('OCV5-1581: director rejects incompatible routes before writing, Omni 15s reaches the provider unchanged', async () => {
    const db = createMemoryWorkflowDb()
    db.project.brief = ''
    const store = new StudioWorkflowStore(db.pool)
    const requests: MediaRequest[] = []
    const video: MediaProvider = {
      ...makeFakeImageProvider('flow-video'), kind: 'video',
      models: () => [
        { id: 'omni-1.2-flash', label: 'Omni', isDefault: true, ops: ['video.from_image', 'video.from_text'],
          pricing: { mode: 'per_second', creditsPerSec: 30, minSec: 3, maxSec: 15 }, maxEndFrameSec: 10, maxSources: 6 },
        { id: 'veo-lite', label: 'Veo', ops: ['video.from_image', 'video.from_text'],
          pricing: { mode: 'quote', maxCredits: 100, minSec: 4, maxSec: 8 }, durationStep: 2, maxSources: 3 },
      ],
      run: async (_ctx, req) => {
        requests.push(req)
        return { outputs: [{ bytes: Buffer.from('video'), mime: 'video/mp4', durationMs: 15000 }],
          model: req.model!, costCredits: 10n, charged: true, overReservation: false, providerRef: null }
      },
    }
    const providers = makeFakeRegistry([video, makeFakeImageProvider('gpt-image')])
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, providers }
    const add = (kind: string, config: Record<string, unknown>) => executeDirectorTool({
      tool: 'apply_workflow_patch', args: { nodes: [{ kind, refId: 'one', label: '视界', config: { prompt: '慢推', ...config } }] },
    }, ctx)
    for (const bad of [
      await add('gen_image', { mode: 'edit' }),
      await add('gen_image', { provider: 'gpt-image', model: 'nano3' }),
      await add('gen_video', { mode: 'r2v' }),
      await add('gen_video', { model: 'veo-lite', durationSec: 11 }),
      await add('gen_video', { model: 'omni-1.2-flash', durationSec: 20 }),
      await add('gen_video', { model: 'omni-1.2-flash', aspect: '1:1' }),
    ]) assert.equal(bad.ok, false, bad.summary)
    assert.equal(db.nodes.size, 0)
    const saved = await add('gen_video', { mode: 't2v', model: 'omni-1.2-flash', durationSec: 15 })
    assert.equal(saved.ok, true, saved.summary)
    const nodeId = saved.targetNodeIds![0]!
    const invalid = await executeDirectorTool({ tool: 'update_node_params', args: { nodeId, model: 'veo-lite' } }, ctx)
    assert.equal(invalid.ok, false)
    assert.equal(db.nodes.get(nodeId)?.config.model, 'omni-1.2-flash')
    const run = await enqueueWorkflowRun({ ...ctx, mode: 'single', nodeId })
    await executeWorkflowNodeTask({ pool: db.pool, providers, blobs: db.blobStore, systemVoices: async () => [] },
      db.leaseTask(run.taskIds[0]!), new AbortController().signal)
    assert.deepEqual(requests.map(r => [r.op, r.model, r.durationSec]), [['video.from_text', 'omni-1.2-flash', 15]])
    const videoWithSource = (mode: string, ports: string[], durationSec: number) => executeDirectorTool({
      tool: 'apply_workflow_patch', args: { nodes: [
        { refId: 'src', kind: 'source_asset', label: '参考-' + mode, config: { mediaKind: 'image', blobSha: '9'.repeat(64) } },
        // Preserve both ports for the intentional same-frame loop duration negative control.
        { refId: 'clip', kind: 'gen_video', label: '片段-' + mode, sameFrameLoop: ports.includes('image_end'),
          config: { mode, prompt: '推进', durationSec, model: 'omni-1.2-flash' } },
      ], edges: ports.map(targetPort => ({ sourceRef: 'src', sourcePort: 'image', targetRef: 'clip', targetPort })) },
    }, ctx)
    for (const invalid of [
      await videoWithSource('i2v', ['image_end'], 8),
      await videoWithSource('i2v', ['image', 'image_end'], 20),
      await videoWithSource('t2v', ['image'], 6),
    ]) assert.equal(invalid.ok, false, invalid.summary)
    assert.equal(db.nodes.size, 1)
    for (const [mode, port, role] of [['i2v', 'image', 'first_frame'], ['r2v', 'image_ref', 'reference']] as const) {
      const valid = await videoWithSource(mode, [port], 15)
      assert.ok(valid.ok, valid.summary)
      const queued = await enqueueWorkflowRun({ ...ctx, mode: 'dirty', nodeIds: valid.targetNodeIds })
      await executeWorkflowNodeTask({ pool: db.pool, providers, blobs: db.blobStore, systemVoices: async () => [] },
        db.leaseTask(queued.taskIds[0]!), new AbortController().signal)
      assert.equal(requests.at(-1)?.op, 'video.from_image')
      assert.equal(requests.at(-1)?.durationSec, 15)
      assert.deepEqual(requests.at(-1)?.inputs, [{ role, blobSha: '9'.repeat(64) }])
    }
    const system = buildDirectorSystemPrompt()
    for (const key of ['nano3', 'GPT Image', 'mode=edit', 'mode=t2i', 'mode=i2i', 'mode=t2v', 'mode=i2v', 'mode=r2v', 'image_end', '15 秒', 'ready']) {
      assert.ok(system.includes(key), key)
    }
    for (const key of [
      'gpt-image-2',
      'omni-1.2-flash',
      'veo-lite',
      'muse-video',
      'speech-2.8-turbo',
      'speech-2.8-hd',
      'dialogue',
      'gpt-4o-mini-tts',
      'ambient',
      'ducking',
      '先声后画',
      'compare_select',
      'selectedSlot',
      '重校准',
    ]) {
      assert.ok(system.includes(key), `director system prompt missing enhanced rule: ${key}`)
    }
    for (const forbidden of ['剩余预算', '超预算', '控成本', '高耗先用 nano3']) {
      assert.equal(
        system.includes(forbidden),
        false,
        `director system prompt must not contain budget/cost constraint: ${forbidden}`,
      )
    }
  })

  it('OCV5-1590: director resolves each shot independently before saving, replaying or executing', async () => {
    const db = createMemoryWorkflowDb()
    db.project.brief = ''
    const store = new StudioWorkflowStore(db.pool)
    const requests = new Map<string, MediaRequest>()
    const video: MediaProvider = {
      ...makeFakeImageProvider('flow-video'), kind: 'video',
      models: () => [{ id: 'omni-1.2-flash', label: 'Omni', isDefault: true, ops: ['video.from_image'],
        pricing: { mode: 'per_second', creditsPerSec: 30, minSec: 3, maxSec: 15 }, maxEndFrameSec: 10 }],
      run: async (_ctx, req) => {
        requests.set(req.prompt!, req)
        return { outputs: [{ bytes: Buffer.from(req.prompt!), mime: 'video/mp4', durationMs: 6000 }],
          model: req.model!, costCredits: 10n, charged: true, overReservation: false, providerRef: null }
      },
    }
    const providers = makeFakeRegistry([video])
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, providers }
    const a = 'a'.repeat(64)
    const b = 'b'.repeat(64)
    const asset = (refId: string, blobSha: string) =>
      ({ refId, kind: 'source_asset', label: refId, config: { mediaKind: 'image', blobSha } })
    const shot = (refId: string, durationSec = 6) =>
      ({ refId, kind: 'gen_video', label: refId, config: { mode: 'i2v', prompt: refId, durationSec } })
    const wire = (sourceRef: string, targetRef: string, targetPort: string) =>
      ({ sourceRef, sourcePort: 'image', targetRef, targetPort })
    const sources = [asset('A', a), asset('B', b)]
    for (const [port, seconds, error] of [
      ['image_end', 20, /带尾帧/], ['image_ref', 6, /不能混接/], ['image', 6, /一个首帧/],
    ] as const) {
      const bad = await executeDirectorTool({ tool: 'apply_workflow_patch', args: {
        nodes: [...sources, shot('video', seconds)], edges: [wire('A', 'video', 'image'), wire('B', 'video', port)],
      } }, ctx)
      assert.equal(bad.ok, false)
      assert.match(bad.summary, error)
      assert.equal(db.nodes.size, 0)
    }
    const call = { tool: 'apply_workflow_patch' as const, args: {
      nodes: [...sources, asset('A副本', a), shot('吸积盘旋转'), shot('微光闪烁'),
        { ...shot('无缝循环'), sameFrameLoop: true }, shot('转场')],
      edges: [
        wire('A', '吸积盘旋转', 'image_end'), wire('A', '吸积盘旋转', 'image'),
        wire('A', '微光闪烁', 'image'), wire('A副本', '微光闪烁', 'image_end'),
        wire('B', '无缝循环', 'image'), wire('B', '无缝循环', 'image_end'),
        wire('A', '转场', 'image'), wire('B', '转场', 'image_end'),
      ],
    } }
    const result = await executeDirectorTool(call, ctx)
    assert.ok(result.ok, result.summary)
    assert.match(result.summary, /2 个非循环镜头/)
    assert.equal(result.graphUpdate!.edges.length, 6)
    assert.equal(db.edges.size, 6)
    const again = await executeDirectorTool(call, ctx)
    assert.ok(again.ok, again.summary)
    assert.deepEqual(again.targetNodeIds, result.targetNodeIds)
    const queued = await enqueueWorkflowRun({ ...ctx, mode: 'dirty', nodeIds: result.targetNodeIds })
    for (const id of queued.taskIds) {
      await executeWorkflowNodeTask({ pool: db.pool, providers, blobs: db.blobStore, systemVoices: async () => [] },
        db.leaseTask(id), new AbortController().signal)
    }
    const first = (blobSha: string) => ({ role: 'first_frame', blobSha })
    const last = (blobSha: string) => ({ role: 'last_frame', blobSha })
    assert.deepEqual(requests.get('吸积盘旋转')?.inputs, [first(a)])
    assert.deepEqual(requests.get('微光闪烁')?.inputs, [first(a)])
    assert.deepEqual(requests.get('无缝循环')?.inputs, [first(b), last(b)])
    assert.deepEqual(requests.get('转场')?.inputs, [first(a), last(b)])
  })

  it('OCV5-1590: live director receives corrected wiring and keeps a continuous shot linked by its extracted frame', async () => {
    const db = createMemoryWorkflowDb()
    db.project.brief = ''
    const store = new StudioWorkflowStore(db.pool)
    const sse = makeFakeSseResponse()
    const proposal = { tool: 'apply_workflow_patch', args: {
      nodes: [
        { refId: 'img', kind: 'gen_image', label: '标题图', config: { prompt: '黑洞' } },
        { refId: 'video', kind: 'gen_video', label: '轻推' },
        { refId: 'end', kind: 'proc_extract_frame', label: '抽尾帧', config: { position: 'last' } },
        { refId: 'next', kind: 'gen_video', label: '接力' },
      ],
      edges: [
        { sourceRef: 'img', sourcePort: 'image', targetRef: 'video', targetPort: 'image' },
        { sourceRef: 'img', sourcePort: 'image', targetRef: 'video', targetPort: 'image_end' },
        { sourceRef: 'video', sourcePort: 'video', targetRef: 'end', targetPort: 'video' },
        { sourceRef: 'end', sourcePort: 'image', targetRef: 'next', targetPort: 'image' },
      ],
    } }
    const turns: string[] = []
    const grok: GrokRunner = async input => {
      turns.push(input.prompt)
      const text = turns.length === 1 ? '<studio_tool>' + JSON.stringify(proposal) + '</studio_tool>' : '完成'
      await input.onDelta?.(text)
      return { text, requestId: input.requestId, model: 'gpt-6.3-astra', usage: {
        input_tokens: 20, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
      } }
    }
    await streamStudioDirector({ res: sse.res, pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID,
      text: '标题图动起来，下一镜接着推进', grok })
    assert.match(turns[1]!, /1 个非循环镜头已改为只接首帧/)
    const graph = await store.getGraph(USER_ID, PROJECT_ID)
    const labels = new Map(graph.nodes.map(n => [n.id, n.label]))
    assert.deepEqual(graph.edges.map(e =>
      labels.get(e.sourceNodeId) + '→' + labels.get(e.targetNodeId) + '.' + e.targetPort).sort(),
      ['标题图→轻推.image', '轻推→抽尾帧.video', '抽尾帧→接力.image'].sort())
    assert.equal(db.tasks.size, 0)
  })

  it('OCV5-1590: a second director call cannot add a redundant end to an ordinary animated still', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID }
    const wire = { sourceNodeId: IMGA_ID, sourcePort: 'image', targetNodeId: VID1_ID }
    await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [{ id: IMGA_ID, kind: 'gen_image' }, { id: VID1_ID, kind: 'gen_video' }],
      upsertEdges: [{ ...wire, targetPort: 'image' }],
    })
    for (const sameFrameLoop of [false, true]) {
      const result = await executeDirectorTool({ tool: 'apply_workflow_patch', args: {
        nodes: [{ id: VID1_ID, label: sameFrameLoop ? '循环' : '短镜头', sameFrameLoop }],
        edges: [{ ...wire, targetPort: 'image_end' }],
      } }, ctx)
      assert.ok(result.ok, result.summary)
      assert.equal(result.graphUpdate?.edges.length, sameFrameLoop ? 2 : 1)
    }
  })

  it('OCV5-1590: director preserves manual loops and distinguishes QA from caption tracks', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID }
    await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [{ id: IMGA_ID, kind: 'gen_image' }, { id: VID1_ID, kind: 'gen_video' }],
      upsertEdges: ['image', 'image_end'].map(targetPort =>
        ({ sourceNodeId: IMGA_ID, sourcePort: 'image', targetNodeId: VID1_ID, targetPort })),
    })
    const caption = (sourceRef: string) => ({ tool: 'apply_workflow_patch' as const, args: {
      nodes: [{ id: VID1_ID, label: '已定镜头' }, { refId: 'qa', kind: 'qa_inspect' },
        { refId: 'voice', kind: 'gen_tts' }, { refId: 'stt', kind: 'proc_stt' },
        { refId: 'cut', kind: 'compose_cut' }],
      edges: [
        { sourceNodeId: VID1_ID, sourcePort: 'video', targetRef: 'qa', targetPort: 'video' },
        { sourceRef: 'qa', sourcePort: 'video', targetRef: 'cut', targetPort: 'video' },
        { sourceRef: 'voice', sourcePort: 'audio', targetRef: 'cut', targetPort: 'audio' },
        { sourceRef: 'voice', sourcePort: 'audio', targetRef: 'stt', targetPort: 'audio' },
        { sourceRef, sourcePort: 'cues', targetRef: 'cut', targetPort: 'cues' },
      ],
    } })
    const bad = await executeDirectorTool(caption('qa'), ctx)
    assert.equal(bad.ok, false)
    assert.match(bad.summary, /proc_stt/)
    assert.equal(db.nodes.size, 2)
    const good = await executeDirectorTool(caption('stt'), ctx)
    assert.ok(good.ok, good.summary)
    assert.equal(good.graphUpdate!.edges.length, 7)
    assert.ok(good.graphUpdate!.edges.some(e => e.targetNodeId === VID1_ID && e.targetPort === 'image_end'))
  })

  it('OCV5-1581: only owned media reach vision and the attached original reaches image.edit; document text is real context', async () => {
    const db = createMemoryWorkflowDb()
    db.project.brief = ''
    const store = new StudioWorkflowStore(db.pool)
    const dir = await mkdtemp(join(tmpdir(), 'studio-dir-ref-'))
    const original = join(dir, 'reference.png')
    const sha = '7'.repeat(64)
    const assetId = '00aaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const refs = [
      { key: 'a', kind: 'image', label: 'not the server name', assetId, blobSha: 'spoofed' },
      { key: 'b', kind: 'document', label: '分镜.md', documentText: '第一场：冬日的海岸。' },
    ]
    const pool = {
      ...db.pool,
      query: async (sql: string, params: unknown[]) => {
        if (!sql.includes('FROM studio_assets a JOIN studio_blobs b')) return db.pool.query(sql, params)
        assert.match(sql, /a\.project_id = \$1 AND a\.user_id = \$2/)
        assert.deepEqual(params.slice(0, 2), [PROJECT_ID, USER_ID])
        return { rows: (params[2] as string[]).includes(assetId)
          ? [{ id: assetId, name: '海岸.png', mime: 'image/png', blob_sha: sha }] : [] }
      },
    } as unknown as Pool
    const blobs = { open: async (uid: bigint, hash: string) => {
      assert.equal(uid, BigInt(USER_ID))
      assert.equal(hash, sha)
      return { path: original, mime: 'image/png' }
    } } as unknown as StudioBlobStore
    const captured: MediaRequest[] = []
    const provider = makeFakeImageProvider('gpt-image')
    const run = provider.run
    provider.run = async (context, request) => { captured.push(request); return run(context, request) }
    const providers = makeFakeRegistry([provider])
    const ctx = { pool, store, userId: USER_ID, projectId: PROJECT_ID, text: '只改天空', blobs, providers }
    try {
      await assert.rejects(streamStudioDirector({ ...ctx, res: makeFakeSseResponse().res,
        references: [{ ...refs[0]!, assetId: IMGA_ID }] }), { code: 'STUDIO_DIRECTOR_ATTACHMENT' })
      await assert.rejects(streamStudioDirector({ ...ctx, res: makeFakeSseResponse().res,
        references: [{ ...refs[1]!, documentText: '甲'.repeat(24001) }] }), { code: 'STUDIO_DIRECTOR_ATTACHMENT' })
      assert.equal(db.turns.size, 0)
      await sharp({ create: { width: 24, height: 32, channels: 3, background: 'white' } }).png().toFile(original)
      const seen: GrokRunInput[] = []
      const grok: GrokRunner = async input => {
        seen.push(input)
        const text = seen.length === 1 ? '<studio_tool>' + JSON.stringify({
          tool: 'apply_workflow_patch', args: { nodes: [
            { refId: 'ref', kind: 'source_asset', label: '海岸', config: { assetId, blobSha: 'spoofed' } },
            { refId: 'im', kind: 'gen_image', label: '改天空', config: { mode: 'edit', prompt: '只改天空' } },
          ], edges: [{ sourceRef: 'ref', sourcePort: 'image', targetRef: 'im', targetPort: 'image' }] },
        }) + '</studio_tool>' : '已搭建'
        await input.onDelta?.(text)
        return { text, model: 'gpt-6.3-astra', requestId: input.requestId, usage: {
          input_tokens: 20, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
        } }
      }
      await streamStudioDirector({ ...ctx, res: makeFakeSseResponse().res, references: refs, grok })
      assert.equal(seen.length, 2)
      assert.equal(seen[0]!.image?.mediaType, 'image/jpeg')
      assert.equal((await sharp(Buffer.from(seen[0]!.image!.data, 'base64')).metadata()).width, 24)
      assert.match(seen[0]!.prompt, /海岸.png/)
      assert.match(seen[0]!.prompt, /第一场：冬日的海岸/)
      assert.doesNotMatch(seen[0]!.prompt, /spoofed|not the server name|data:image/)
      const graph = await store.getGraph(USER_ID, PROJECT_ID)
      assert.equal(graph.nodes.find(n => n.kind === 'source_asset')?.config.blobSha, sha)
      const queue = await enqueueWorkflowRun({ ...ctx, mode: 'dirty' })
      await executeWorkflowNodeTask({ pool: db.pool, providers, blobs: db.blobStore, systemVoices: async () => [] },
        db.leaseTask(queue.taskIds[0]!), new AbortController().signal)
      assert.equal(captured[0]?.op, 'image.edit')
      assert.deepEqual(captured[0]?.inputs, [{ role: 'source', blobSha: sha }])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('OCV5-1572: repeated director patch reuses the graph, preserves edits and rejects a stale card snapshot', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    db.project.brief = ''
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID }
    const proposal = {
      tool: 'apply_workflow_patch' as const,
      args: {
        nodes: [
          { refId: 'p', kind: 'source_prompt', label: '开场', config: { text: '日出' } },
          { refId: 'i', kind: 'gen_image', label: '云海' },
        ],
        edges: [{ sourceRef: 'p', sourcePort: 'text', targetRef: 'i', targetPort: 'text' }],
      },
    }
    const first = await executeDirectorTool(proposal, ctx)
    assert.ok(first.ok)
    const repeat = await executeDirectorTool(proposal, ctx)
    assert.ok(repeat.ok)
    assert.deepEqual(repeat.targetNodeIds, first.targetNodeIds)
    assert.equal(db.nodes.size, 2)
    assert.equal(db.edges.size, 1)
    const snapshot = { expectedNodeIds: [], upsertNodes: [{ kind: 'gen_image' as const, label: '迟到的副本' }] }
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, snapshot), /画布已变化/)
    assert.equal(db.nodes.size, 2)
    const [pid] = first.targetNodeIds!
    await store.patchGraph(USER_ID, PROJECT_ID, { upsertNodes: [{ id: pid!, config: { text: '手工改过' } }] })
    const changed = await executeDirectorTool(proposal, ctx)
    assert.equal(changed.ok, false)
    assert.equal(db.nodes.get(pid!)?.config.text, '手工改过')
    assert.equal(db.nodes.size, 2)
    const branch = await executeDirectorTool({
      ...proposal, args: { ...proposal.args, nodes: proposal.args.nodes.map(n => ({ ...n, label: n.label + ' B' })) },
    }, ctx)
    assert.ok(branch.ok)
    assert.equal(db.nodes.size, 4)
    assert.equal(db.edges.size, 2)
  })

  it('OCV5-1572: composition uses proposal order even when persisted edges arrive backwards', async () => {
    const secondId = 'aaaaaaaa-0006-4000-8000-000000000006'
    const db = createMemoryWorkflowDb()
    db.project.brief = ''
    const store = new StudioWorkflowStore(db.pool)
    const saved = await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [
        { id: VID1_ID, kind: 'gen_video', label: '远景' },
        { id: secondId, kind: 'gen_video', label: '特写' },
        { id: CMP_ID, kind: 'compose_cut', label: '成片' },
      ],
      upsertEdges: [VID1_ID, secondId].map(sourceNodeId => ({
        sourceNodeId, sourcePort: 'video', targetNodeId: CMP_ID, targetPort: 'video',
      })),
      timeline: { composeNodeId: CMP_ID, clips: [], audioTracks: [], resolution: '1080p', subtitles: 'burn' },
    })
    assert.equal(saved.timeline.composeNodeId, CMP_ID)
    const graph = await store.getGraph(USER_ID, PROJECT_ID)
    const cut = graph.nodes.find(n => n.id === CMP_ID)!
    assert.deepEqual(cut.config.videoOrder, [VID1_ID, secondId])
    const primary = graph.nodes.find(n => n.id === VID1_ID)!
    const second = graph.nodes.find(n => n.id === secondId)!
    primary.outputData = { blobSha: 'a'.repeat(64), mediaKind: 'video' }
    second.outputData = { blobSha: 'b'.repeat(64), mediaKind: 'video' }
    const reverse = graph.edges.slice().reverse()
    const order = async () => (await collectUpstreamInputs(db.pool, PROJECT_ID, CMP_ID, graph.nodes, reverse))
      .videos.map(v => v.nodeId)
    assert.deepEqual(await order(), [VID1_ID, secondId])
    delete cut.config.videoOrder
    primary.label = '镜1 · 穿云入天门 视频'
    second.label = '镜2 · 凌空见天阙 视频'
    assert.deepEqual(await order(), [VID1_ID, secondId])
    second.label = '另一分支'
    assert.deepEqual(await order(), [secondId, VID1_ID])
  })

  it('OCV5-1572: rewiring invalidates the old output, but replaying exactly that wire is a no-op', async () => {
    const db = createMemoryWorkflowDb({
      nodes: [
        makeNodeRow(P1_ID, 'source_prompt', '提示词', {}, 'succeeded'),
        makeNodeRow(IMGA_ID, 'gen_image', '首帧', {}, 'succeeded'),
        makeNodeRow(VID1_ID, 'gen_video', '镜头', {}, 'succeeded'),
      ],
      edges: [makeEdgeRow('e1', IMGA_ID, 'image', VID1_ID, 'image')],
    })
    const store = new StudioWorkflowStore(db.pool)
    const change = { upsertEdges: [{ sourceNodeId: P1_ID, sourcePort: 'text', targetNodeId: IMGA_ID, targetPort: 'text' }] }
    const saved = await store.patchGraph(USER_ID, PROJECT_ID, change)
    assert.deepEqual(new Set(saved.staleNodeIds), new Set([IMGA_ID, VID1_ID]))
    assert.equal(saved.nodes.find(n => n.id === IMGA_ID)?.stale, true)
    assert.deepEqual((await store.patchGraph(USER_ID, PROJECT_ID, change)).staleNodeIds, [])
  })

  it('OCV5-1572: concurrent director requests cannot bill or append duplicate turns, later sends still work', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const send = () => streamStudioDirector({
      res: makeFakeSseResponse().res, pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, text: '只看画布',
    })
    const first = send()
    await assert.rejects(send(), { code: 'STUDIO_DIRECTOR_BUSY' })
    await first
    assert.equal(db.turns.size, 2)
    await send()
    assert.equal(db.turns.size, 4)
  })

  it('OCV5-1572: ambiguous submissions never start a batch or claim the whole project was paused', async () => {
    const db = createMemoryWorkflowDb({
      nodes: [makeNodeRow(IMGA_ID, 'gen_image', '图片', { prompt: '朝阳' }, 'idle')],
    })
    const store = new StudioWorkflowStore(db.pool)
    const providers = makeFakeRegistry([makeFakeImageProvider('mock-a', 12n)])
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, providers, mode: 'dirty' as const }
    const first = await enqueueWorkflowRun(ctx)
    const deps: ExecuteDeps = { pool: db.pool, providers, blobs: db.blobStore, systemVoices: async () => [] }
    await failWorkflowNodeTask(deps, db.leaseTask(first.taskIds[0]!), Object.assign(new Error('provider detail'), {
      code: 'FLOW_POOL_UNCERTAIN',
    }))
    assert.match(db.nodes.get(IMGA_ID)!.last_error!, /待核实/)
    assert.doesNotMatch(db.nodes.get(IMGA_ID)!.last_error!, /制作已暂停|provider detail/)
    await assert.rejects(enqueueWorkflowRun(ctx), { code: 'STUDIO_RESULT_UNCERTAIN' })
    assert.equal(db.tasks.size, 1)
  })

  it('OCV5-1572: template replay only links its own nodes, not unrelated work; ambiguous runs are refused', async () => {
    const db = createMemoryWorkflowDb({ nodes: [makeNodeRow(CMP_ID, 'compose_cut', '原片', {}, 'idle')] })
    const store = new StudioWorkflowStore(db.pool)
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID }
    const template = { tool: 'apply_template' as const, args: { templateId: 'builtin-short-film', replace: false } }
    const first = await executeDirectorTool(template, ctx)
    assert.ok(first.ok, first.summary)
    assert.equal(first.targetNodeIds!.length, db.nodes.size - 1)
    assert.ok(!first.targetNodeIds!.includes(CMP_ID))
    const before = [...db.nodes.keys()]
    const replay = await executeDirectorTool(template, ctx)
    assert.deepEqual(replay.targetNodeIds, first.targetNodeIds)
    assert.deepEqual([...db.nodes.keys()], before)
    assert.equal((await executeDirectorTool({ tool: 'run_workflow_nodes', args: {} }, ctx)).ok, false)
    assert.equal(db.tasks.size, 0)
    const repeated = { kind: 'gen_image', label: '第一帧', config: { prompt: '晴天' } }
    const conflict = await executeDirectorTool({
      tool: 'apply_workflow_patch', args: { nodes: [repeated, repeated] },
    }, ctx)
    assert.equal(conflict.ok, false)
    assert.deepEqual([...db.nodes.keys()], before)
  })

  it('OCV5-1572: confirm mode cannot start a job, replace, or delete; ordinary parameter updates remain possible', async () => {
    const db = createMemoryWorkflowDb({ nodes: [makeNodeRow(P1_ID, 'source_prompt', '原稿', { text: '旧文案' }, 'succeeded')] })
    const store = new StudioWorkflowStore(db.pool)
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, confirmBeforeRun: true }
    const denied = await executeDirectorTool({ tool: 'run_workflow_nodes', args: { nodeId: P1_ID } }, ctx)
    assert.equal(denied.ok, false)
    assert.match(denied.summary, /确认/)
    for (const args of [{ replace: true }, { deleteNodeIds: [P1_ID] }]) {
      assert.equal((await executeDirectorTool({ tool: 'apply_workflow_patch', args }, ctx)).ok, false)
    }
    const edited = await executeDirectorTool({
      tool: 'apply_workflow_patch',
      args: { autoRun: true, nodes: [{ id: P1_ID, kind: 'source_prompt', config: { text: '改好' } }] },
    }, ctx)
    assert.equal(edited.ok, true)
    assert.equal(db.nodes.get(P1_ID)?.config.text, '改好')
    assert.equal(db.nodes.get(P1_ID)?.stale, true)
    assert.equal(db.nodes.size, 1)
    assert.equal(db.tasks.size, 0)
    assert.equal(db.project.spent_credits, 0n)
  })

  it('OCV5-1659 (P0-4): confirm mode allows deleting edges and draft/failed nodes without succeeded takes, while still blocking replace and succeeded-take node deletion', async () => {
    const failedWithTakeId = 'aaaaaaaa-0010-4000-8000-000000000010'
    const draftNodeId = 'aaaaaaaa-0011-4000-8000-000000000011'
    const failedCleanId = 'aaaaaaaa-0012-4000-8000-000000000012'
    const refEdgeId = 'cccccccc-0001-4000-8000-000000000001'
    const db = createMemoryWorkflowDb({
      nodes: [
        makeNodeRow(P1_ID, 'source_asset', '参考图', { assetId: 'a1', mediaKind: 'image' }, 'succeeded'),
        makeNodeRow(VID1_ID, 'gen_video', '视频草稿', { prompt: '推进' }, 'idle'),
        makeNodeRow(draftNodeId, 'gen_image', '多余草稿', { prompt: '草稿' }, 'idle'),
        makeNodeRow(failedCleanId, 'gen_image', '失败草稿', { prompt: '重试' }, 'failed'),
        makeNodeRow(failedWithTakeId, 'gen_image', '曾成功节点', { prompt: '已出图' }, 'failed'),
      ],
      edges: [makeEdgeRow(refEdgeId, P1_ID, 'image', VID1_ID, 'image_ref')],
    })
    db.takes.set('bbbbbbbb-0001-4000-8000-000000000001', {
      id: 'bbbbbbbb-0001-4000-8000-000000000001',
      project_id: PROJECT_ID,
      owner_kind: 'bible',
      owner_id: failedWithTakeId,
      version: 1,
      provider: 'flow-image',
      model: 'nano3',
      op: 'image.generate',
      status: 'succeeded',
      blob_sha: 'a'.repeat(64),
      cost_credits: '10',
      provider_ref: null,
      qa: null,
      meta: {},
      error_code: null,
      created_at: new Date(),
    })
    const store = new StudioWorkflowStore(db.pool)
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, confirmBeforeRun: true }

    // Swapping image_ref edge -> image edge via deleteEdgeIds + edges must succeed in confirm mode
    const swapEdge = await executeDirectorTool(
      {
        tool: 'apply_workflow_patch',
        args: {
          deleteEdgeIds: [refEdgeId],
          edges: [{ sourceNodeId: P1_ID, sourcePort: 'image', targetNodeId: VID1_ID, targetPort: 'image' }],
        },
      },
      ctx,
    )
    assert.equal(swapEdge.ok, true, swapEdge.summary)
    assert.equal(db.edges.has(refEdgeId), false)
    assert.ok([...db.edges.values()].some((e) => e.target_node_id === VID1_ID && e.target_port === 'image'))

    // Deleting idle (draft) and failed nodes without succeeded takes must succeed
    const delDrafts = await executeDirectorTool(
      { tool: 'apply_workflow_patch', args: { deleteNodeIds: [draftNodeId, failedCleanId] } },
      ctx,
    )
    assert.equal(delDrafts.ok, true, delDrafts.summary)
    assert.equal(db.nodes.has(draftNodeId), false)
    assert.equal(db.nodes.has(failedCleanId), false)

    // Deleting a node with succeeded status OR a historical succeeded take must still be blocked
    const delSucceeded = await executeDirectorTool(
      { tool: 'apply_workflow_patch', args: { deleteNodeIds: [P1_ID] } },
      ctx,
    )
    assert.equal(delSucceeded.ok, false)
    assert.equal(db.nodes.has(P1_ID), true)

    const delWithTake = await executeDirectorTool(
      { tool: 'apply_workflow_patch', args: { deleteNodeIds: [failedWithTakeId] } },
      ctx,
    )
    assert.equal(delWithTake.ok, false)
    assert.equal(db.nodes.has(failedWithTakeId), true)

    // Full replace and paid execution remain blocked
    assert.equal((await executeDirectorTool({ tool: 'apply_workflow_patch', args: { replace: true } }, ctx)).ok, false)
    assert.equal((await executeDirectorTool({ tool: 'run_workflow_nodes', args: { nodeId: VID1_ID } }, ctx)).ok, false)
    assert.equal(db.tasks.size, 0)
  })

  it('OCV5-1572: partial no-op config changes and stale dirty-run replays never schedule an extra take', async () => {
    const db = createMemoryWorkflowDb({
      nodes: [
        makeNodeRow(P1_ID, 'source_prompt', '开场', { text: '起风', role: 'prompt' }, 'succeeded'),
        makeNodeRow(IMGA_ID, 'gen_image', '首帧', { prompt: '起风' }, 'succeeded'),
      ],
      edges: [makeEdgeRow('e1', P1_ID, 'text', IMGA_ID, 'text')],
    })
    const store = new StudioWorkflowStore(db.pool)
    const providers = makeFakeRegistry([makeFakeImageProvider('mock-a', 12n)])
    const ctx = { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, providers, mode: 'dirty' as const }
    const noChange = await store.patchGraph(USER_ID, PROJECT_ID, { upsertNodes: [{ id: P1_ID, config: { text: '起风' } }] })
    assert.deepEqual(noChange.staleNodeIds, [])
    const clean = await enqueueWorkflowRun(ctx)
    assert.deepEqual(clean.orderedNodeIds, [])
    assert.equal(db.tasks.size, 0)
    await store.patchGraph(USER_ID, PROJECT_ID, { upsertNodes: [{ id: P1_ID, config: { text: '落雨' } }] })
    for (const nodeIds of [[P1_ID], [IMGA_ID]]) {
      await assert.rejects(enqueueWorkflowRun({ ...ctx, nodeIds, restrictToNodeIds: true }), { code: 'STUDIO_GRAPH_CHANGED' })
    }
    assert.equal(db.tasks.size, 0)
    const scope = { ...ctx, nodeIds: [P1_ID, IMGA_ID], restrictToNodeIds: true }
    const first = await enqueueWorkflowRun(scope)
    assert.equal(first.taskIds.length, 1)
    await assert.rejects(enqueueWorkflowRun(scope), { code: 'STUDIO_WORKFLOW_ACTIVE' })
    assert.equal(db.tasks.size, 1)
    const stale = await store.getGraph(USER_ID, PROJECT_ID)
    const deps: ExecuteDeps = { pool: db.pool, providers, blobs: db.blobStore, systemVoices: async () => [] }
    await executeWorkflowNodeTask(deps, db.leaseTask(first.taskIds[0]!), new AbortController().signal)
    // An unlocked getGraph would still report an active task. Enqueue must
    // instead read the finished graph inside the project lock.
    store.getGraph = async () => stale
    const replay = await enqueueWorkflowRun(scope)
    assert.deepEqual(replay.orderedNodeIds, [])
    assert.equal(db.tasks.size, 1)
    assert.equal(db.takes.size, 1)
    assert.equal(db.project.spent_credits, 12n)
  })

  it('OCV5-1572: graph and director history both keep the newest 80 records in chat order', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    for (let i = 0; i < 84; i++) {
      const row = await store.createDirectorTurn({ userId: USER_ID, projectId: PROJECT_ID,
        role: i % 2 ? 'assistant' : 'user', text: 'row-' + i })
      db.turns.get(row.id)!.created_at = new Date(1700000000000 + i * 1000)
    }
    const graph = await store.getGraph(USER_ID, PROJECT_ID)
    const history = await store.listDirectorTurns(USER_ID, PROJECT_ID)
    assert.equal(history.length, 80)
    assert.equal(history.at(0)?.text, 'row-4')
    assert.equal(history.at(-1)?.text, 'row-83')
    assert.deepEqual(history, graph.directorTurns)
  })

  it('executes multi-round tool loop (apply_workflow_patch -> UI block), streams ordered SSE frames, and persists turns', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const providers = makeFakeRegistry([makeFakeImageProvider('gpt-image')])
    const sse = makeFakeSseResponse()
    const req = new EventEmitter() as unknown as IncomingMessage

    let callCount = 0
    const mockGrok: GrokRunner = async (input: GrokRunInput) => {
      callCount += 1
      if (callCount === 1) {
        await input.onThinking?.('先分析需求：需要提示词节点连到图像生成节点。')
        // Split <studio_tool> awkwardly across chunk boundaries to prove zero tag leakage
        const chunks = [
          '好的，我来为你搭',
          '建生图工作流。<stu',
          'dio_tool>{"tool":"apply_workflow_patch","title":"创建生图节点","args":{"replace":true,"nodes":[{"refId":"p1","kind":"source_prompt","label":"主提示词","position":{"x":40,"y":60},"config":{"text":"赛博雨夜霓虹街角"}},{"refId":"img1","kind":"gen_image","label":"首帧生图","position":{"x":380,"y":60},"config":{"aspect":"16:9"}}],"edges":[{"sourceRef":"p1","sourcePort":"text","targetRef":"img1","targetPort":"text"}]}}</studio_',
          'tool>',
        ]
        for (const c of chunks) await input.onDelta?.(c)
        return {
          text: chunks.join(''),
          model: 'gpt-6.3-astra',
          usage: { input_tokens: 120, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 30 },
          requestId: input.requestId,
        }
      }

      // Round 2: confirm tool result appeared in prompt and emit Intelligent UI patch card
      assert.match(input.prompt, /apply_workflow_patch/)
      await input.onThinking?.('画布已写入成功，整理展示卡片给用户。')
      const reply = [
        '已经把「主提示词 → 首帧生图」落到画布上了，你也可以直接预览调整：',
        '```ui',
        JSON.stringify({
          type: 'studio_workflow_patch',
          title: '赛博雨夜生图流水线',
          summary: '已新增提示词与图像生成节点并完成连线',
          nodes: [
            { refId: 'p1', kind: 'source_prompt', label: '主提示词' },
            { refId: 'img1', kind: 'gen_image', label: '首帧生图' },
          ],
          edges: [{ sourceRef: 'p1', sourcePort: 'text', targetRef: 'img1', targetPort: 'text' }],
        }),
        '```',
      ].join('\n')
      await input.onDelta?.(reply)
      return {
        text: reply,
        model: 'gpt-6.3-astra',
        usage: { input_tokens: 200, output_tokens: 110, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 20 },
        requestId: input.requestId,
      }
    }

    await streamStudioDirector({
      req,
      res: sse.res,
      pool: db.pool,
      store,
      providers,
      grok: mockGrok,
      userId: USER_ID,
      projectId: PROJECT_ID,
      text: '帮我建一个赛博雨夜生图流程',
    })

    assert.equal(callCount, 2)
    assert.equal(sse.getStatus(), 200)
    assert.equal(sse.getHeaders()['Content-Type'], 'text/event-stream; charset=utf-8')
    assert.equal(sse.getHeaders()['Cache-Control'], 'no-cache')

    const frames = sse.parseEvents()
    const eventNames = frames.map((f) => f.event)
    const idxStart = eventNames.indexOf('turn_start')
    const idxThink = eventNames.indexOf('thinking_delta')
    const idxToolStart = eventNames.indexOf('tool_start')
    const idxToolRes = eventNames.indexOf('tool_result')
    const idxGraph = eventNames.indexOf('graph_updated')
    const idxTextAfterGraph = eventNames.lastIndexOf('text_delta')
    const idxDone = eventNames.indexOf('turn_done')

    assert.ok(idxStart === 0, 'first SSE frame must be turn_start')
    assert.ok(idxStart < idxThink, 'thinking_delta must follow turn_start')
    assert.ok(idxThink < idxToolStart, 'tool_start must follow thinking_delta')
    assert.ok(idxToolStart < idxToolRes, 'tool_result must follow tool_start')
    assert.ok(idxToolRes < idxGraph, 'graph_updated must follow tool_result')
    assert.ok(idxGraph < idxTextAfterGraph, 'round-2 text_delta must follow graph_updated')
    assert.equal(idxDone, eventNames.length - 1, 'last SSE frame must be turn_done')

    assert.equal(typeof frames[idxThink]!.data.stepId, 'string')
    assert.equal(frames[idxToolRes]!.data.ok, true)
    assert.equal(frames[idxToolStart]!.data.textOffset, '好的，我来为你搭建生图工作流。'.length)

    // Graph actually mutated with 2 nodes + 1 edge
    assert.equal(db.nodes.size, 2)
    assert.equal(db.edges.size, 1)
    const graphFrame = frames[idxGraph]!
    assert.equal((graphFrame.data.nodes as unknown[]).length, 2)
    assert.equal((graphFrame.data.edges as unknown[]).length, 1)

    // Verify zero <studio_tool> leakage in any text_delta or persisted turn
    const streamedText = frames
      .filter((f) => f.event === 'text_delta')
      .map((f) => String(f.data.delta))
      .join('')
    assert.equal(streamedText.includes('<studio_tool>'), false)
    assert.equal(streamedText.includes('</studio_tool>'), false)
    assert.match(streamedText, /studio_workflow_patch/)

    const assistantTurn = [...db.turns.values()].find((t) => t.role === 'assistant')
    assert.ok(assistantTurn)
    assert.equal(assistantTurn.status, 'done')
    assert.equal(assistantTurn.text.includes('<studio_tool>'), false)
    assert.equal(assistantTurn.text.includes('</studio_tool>'), false)
    assert.ok(assistantTurn.steps_json.length >= 2)
  })

  it('gracefully degrades without throwing 500 when grok runner is unconfigured', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const sse = makeFakeSseResponse()

    await streamStudioDirector({
      res: sse.res,
      pool: db.pool,
      store,
      userId: USER_ID,
      projectId: PROJECT_ID,
      text: '帮我规划分镜',
    })

    assert.equal(sse.getStatus(), 200)
    const frames = sse.parseEvents()
    assert.equal(frames[0]?.event, 'turn_start')
    assert.ok(frames.some((f) => f.event === 'text_delta' && String(f.data.delta).includes('尚未配置')))
    assert.equal(frames.at(-1)?.event, 'turn_done')
    assert.equal(frames.at(-1)?.data.status, 'done')
  })
})

describe('OCV5-1520 Media Studio workflow safety, billing, validation & lockless reads', () => {
  it('P0-2: createNodeTakeAndReserve reuses existing takeId & reservation idempotently on re-claim without leaking reserved_credits', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [
        { id: IMGA_ID, kind: 'gen_image', label: '生图', position: { x: 0, y: 0 }, config: { prompt: '雪山' } },
      ],
    })
    let attemptCalls = 0
    const fakeProvider = {
      id: 'fake-image',
      adapter: 'fake-image',
      kind: 'image',
      label: 'Fake Image',
      priority: 10,
      models: () => [{ id: 'm1', label: 'M1', ops: ['image.generate'], isDefault: true }],
      status: () => ({ state: 'ready' as const }),
      estimateMaxCost: () => 50n,
      affinity: () => null,
      chargedFor: async () => 50n,
      run: async () => {
        attemptCalls++
        if (attemptCalls === 1) throw new Error('simulated crash after reserve')
        return {
          outputs: [{ bytes: Buffer.from('img-bytes'), mime: 'image/png' }],
          model: 'm1',
          costCredits: 50n,
          charged: true,
          overReservation: false,
          providerRef: null,
        }
      },
    } as unknown as MediaProvider
    const providers = makeFakeRegistry([fakeProvider])

    const run = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'single',
      nodeId: IMGA_ID,
    })
    const task = db.leaseTask(run.taskIds[0]!)
    const deps: ExecuteDeps = {
      pool: db.pool,
      providers,
      blobs: db.blobStore,
      systemVoices: async () => [],
    }

    // Attempt 1 reserves 50 credits, creates take, then crashes before settlement.
    await assert.rejects(executeWorkflowNodeTask(deps, task, new AbortController().signal))
    assert.equal(db.project.reserved_credits, 50n)
    assert.equal(db.takes.size, 1)
    const firstTakeId = String(task.payload.takeId)

    // Attempt 2 (re-claimed with existing payload.takeId & reservedCredits=50n) MUST reuse take & NOT reserve another 50n!
    await executeWorkflowNodeTask(deps, task, new AbortController().signal)
    assert.equal(db.takes.size, 1, 'must not insert a duplicate take on retry')
    assert.equal(db.nodes.get(IMGA_ID)?.active_take_id, firstTakeId)
    assert.equal(db.project.reserved_credits, 0n, 'reserved_credits must cleanly return to 0 without leaking')
    assert.equal(db.project.spent_credits, 50n)
  })

  it('P0-3: DAG sharedAudio creative node has no 24h cap (preserves pending concurrency guard) and qa_inspect books grokCharged', async () => {
    const db = createMemoryWorkflowDb({
      audioUsage: { mine: 10, total: 60, pending: 0 },
      grokDebited: 18n,
    })
    const store = new StudioWorkflowStore(db.pool)
    const ttsId = 'aaaaaaaa-0006-4000-8000-000000000006'
    const qaId = 'aaaaaaaa-0007-4000-8000-000000000007'
    const imgSha = 'b'.repeat(64)
    db.blobs.set(imgSha, { sha: imgSha, mime: 'image/png', bytes: Buffer.from('png') })
    await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [
        { id: ttsId, kind: 'gen_tts', label: 'Gemini配音', position: { x: 0, y: 0 }, config: { text: '你好世界', channel: 'gemini' } },
        { id: IMGA_ID, kind: 'source_asset', label: '素材', position: { x: 0, y: 200 }, config: { blobSha: imgSha, mediaKind: 'image' } },
        { id: qaId, kind: 'qa_inspect', label: '质检', position: { x: 300, y: 200 }, config: {} },
      ],
      upsertEdges: [{ sourceNodeId: IMGA_ID, sourcePort: 'image', targetNodeId: qaId, targetPort: 'image' }],
    })
    const emptyProviders = makeFakeRegistry([])
    const creative = {
      allowed: () => true,
      capabilities: () => ({ sharedAudio: true, audioReady: true, engine: true, edge: false, sfx: false, upscale: false }),
      run: async () => ({ bytes: Buffer.from('wav'), mime: 'audio/wav', durationMs: 1200 }),
    }
    const ttsRun = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers: emptyProviders,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'single',
      nodeId: ttsId,
    })
    const ttsTask = db.leaseTask(ttsRun.taskIds[0]!)
    const deps: ExecuteDeps = {
      pool: db.pool,
      providers: emptyProviders,
      creative,
      qa: { enabled: true, maxCost: async () => 25n } as never,
      grok: async () => ({
        text: '{"passed":true,"score":0.95,"issues":[],"summary":"清晰"}',
        model: 'grok-v',
        requestId: 'r1',
        usage: {
          input_tokens: 10,
          output_tokens: 10,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          reasoning_output_tokens: 0,
        },
      }),
      blobs: {
        ...db.blobStore,
        open: async (_u: bigint, sha: string) =>
          db.blobs.has(sha) ? { path: '/dev/null', bytes: 3, mime: 'image/png', sha } : null,
      } as unknown as StudioBlobStore,
      systemVoices: async () => [],
    }
    // 1. OCV5-1601: 24h mine=10 / total=60 no longer blocks sharedAudio with STUDIO_AUDIO_QUOTA
    await executeWorkflowNodeTask(deps, ttsTask, new AbortController().signal)
    assert.equal(db.audioUsage.mine, 11)
    assert.equal(db.audioUsage.total, 61)
    assert.equal(db.project.spent_credits, 10n)
    assert.equal(db.project.reserved_credits, 0n)

    // 1b. Concurrent pending >= 24 queue protection rejects with STUDIO_AUDIO_BUSY (retryable), while < 24 (e.g. 8-shot batch) passes
    db.audioUsage.pending = 23
    const ttsAllowedRun = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers: emptyProviders,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'single',
      nodeId: ttsId,
    })
    await executeWorkflowNodeTask(deps, db.leaseTask(ttsAllowedRun.taskIds[0]!), new AbortController().signal)
    assert.equal(db.audioUsage.mine, 12)
    assert.equal(db.audioUsage.total, 62)

    db.audioUsage.pending = 24
    const ttsBusyRun = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers: emptyProviders,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'single',
      nodeId: ttsId,
    })
    await assert.rejects(
      executeWorkflowNodeTask(deps, db.leaseTask(ttsBusyRun.taskIds[0]!), new AbortController().signal),
      { code: 'STUDIO_AUDIO_BUSY', retryable: true },
    )
    db.audioUsage.pending = 0

    // 2. qa_inspect accurately books actual grokCharged (18n) and releases its reservation
    const qaRun = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers: emptyProviders,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'downstream',
      nodeId: IMGA_ID,
    })
    const qaTask = db.leaseTask(qaRun.taskIds[0]!)
    await executeWorkflowNodeTask(deps, qaTask, new AbortController().signal)
    assert.equal(db.project.spent_credits, 38n, 'qa_inspect must book actual Grok charge on top of prior 20n')
    assert.equal(db.project.reserved_credits, 0n, 'qa_inspect must release its reservation')
    assert.equal(db.nodes.get(qaId)?.output_data?.costCredits, '18')
  })

  it('P0-4: proc_stt uses sharedAudio:false, gen_tts edge never silently falls back to minimax, gen_video rejects out-of-range durationSec, canceled project & unknown patch keys are rejected, and active nodes dedupe', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const audioSha = 'c'.repeat(64)
    db.blobs.set(audioSha, { sha: audioSha, mime: 'audio/mpeg', bytes: Buffer.from('ID3audio') })
    const sttId = 'aaaaaaaa-0008-4000-8000-000000000008'
    const edgeTtsId = 'aaaaaaaa-0009-4000-8000-000000000009'

    // 1. Unknown top-level patch key -> 400 INVALID_PATCH
    await assert.rejects(
      store.patchGraph(USER_ID, PROJECT_ID, { updateNodes: [] } as never),
      { code: 'INVALID_PATCH', status: 400 },
    )

    await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [
        { id: IMGA_ID, kind: 'source_asset', label: '音频', position: { x: 0, y: 0 }, config: { blobSha: audioSha, mediaKind: 'audio' } },
        { id: sttId, kind: 'proc_stt', label: '字幕提取', position: { x: 300, y: 0 }, config: {} },
        { id: edgeTtsId, kind: 'gen_tts', label: 'Edge配音', position: { x: 0, y: 200 }, config: { text: '测试', channel: 'edge' } },
        { id: VID1_ID, kind: 'gen_video', label: '超长视频', position: { x: 0, y: 400 }, config: { prompt: '海浪', durationSec: 999 } },
      ],
      upsertEdges: [{ sourceNodeId: IMGA_ID, sourcePort: 'audio', targetNodeId: sttId, targetPort: 'audio' }],
    })

    const videoProvider = {
      id: 'flow-video',
      adapter: 'flow-video',
      kind: 'video',
      label: 'Flow Video',
      priority: 10,
      models: () => [
        {
          id: 'omni-1.2-flash',
          label: 'Omni',
          ops: ['video.from_text', 'video.from_image'],
          isDefault: true,
          pricing: { mode: 'per_second' as const, creditsPerSec: 30, minSec: 3, maxSec: 15 },
        },
      ],
      status: () => ({ state: 'ready' as const }),
      estimateMaxCost: () => 90n,
      affinity: () => null,
      chargedFor: async () => 0n,
      run: async () => { throw new Error('unused') },
    } as unknown as MediaProvider
    const minimaxProvider = {
      id: 'minimax-speech',
      adapter: 'minimax-speech',
      kind: 'voice',
      label: 'MiniMax',
      priority: 10,
      models: () => [{ id: 'speech-2.8-turbo', label: 'Turbo', ops: ['voice.tts'], isDefault: true }],
      status: () => ({ state: 'ready' as const }),
      estimateMaxCost: () => 1n,
      affinity: () => null,
      chargedFor: async () => 1n,
      run: async () => { throw new Error('MUST NEVER FALLBACK TO PAID MINIMAX') },
    } as unknown as MediaProvider
    const providers = makeFakeRegistry([videoProvider, minimaxProvider])

    // 2. gen_video durationSec=999 rejected synchronously
    await assert.rejects(
      enqueueWorkflowRun({
        pool: db.pool,
        store,
        providers,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: VID1_ID,
      }),
      { code: 'INVALID_INPUT', status: 400 },
    )

    // 3. proc_stt runs with sharedAudio:false when cap.engine=true
    let sttSharedArg: boolean | undefined
    const creativeWithEngine = {
      allowed: () => true,
      capabilities: () => ({ sharedAudio: true, audioReady: true, engine: true, edge: false, sfx: false, upscale: false }),
      run: async (_uid: string, _job: unknown, _src: unknown, _sig: AbortSignal, shared?: boolean) => {
        sttSharedArg = shared
        return { mime: 'text/plain', cues: [{ startSec: 0, endSec: 2, text: '你好' }], durationMs: 2000 }
      },
    }
    const sttRun = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers,
      creative: creativeWithEngine,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'downstream',
      nodeId: IMGA_ID,
    })
    // Calling enqueueWorkflowRun again while sttId is queued MUST dedupe and reuse the existing task!
    const sttRunDup = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers,
      creative: creativeWithEngine,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'single',
      nodeId: sttId,
    })
    assert.deepEqual(sttRunDup.taskIds, sttRun.taskIds, 'duplicate run on active node must reuse existing task')

    const sttTask = db.leaseTask(sttRun.taskIds[0]!)
    const speechDir = await mkdtemp(join(tmpdir(), 'studio-speech-'))
    const speechPath = join(speechDir, 'input.wav')
    const recording = pcmWave(48000)
    await writeFile(speechPath, recording)
    const execDeps: ExecuteDeps = {
      pool: db.pool,
      providers,
      creative: creativeWithEngine,
      blobs: {
        ...db.blobStore,
        open: async (_u: bigint, sha: string) =>
          db.blobs.has(sha) ? { path: speechPath, bytes: recording.length, mime: 'audio/wav', sha } : null,
      } as unknown as StudioBlobStore,
      systemVoices: async () => [],
    }
    try {
      await executeWorkflowNodeTask(execDeps, sttTask, new AbortController().signal)
    } finally {
      await rm(speechDir, { recursive: true, force: true })
    }
    assert.equal(sttSharedArg, false, 'proc_stt must pass sharedAudio:false to creative.run')
    assert.equal(db.nodes.get(sttId)?.status, 'succeeded')

    // 4. gen_tts with channel:'edge' when edge:false throws STUDIO_PROVIDER_UNCONFIGURED (never falls back to minimax!)
    await assert.rejects(
      enqueueWorkflowRun({
        pool: db.pool,
        store,
        providers,
        creative: creativeWithEngine,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: edgeTtsId,
      }),
      { code: 'STUDIO_PROVIDER_UNCONFIGURED', status: 409 },
    )
    const edgeRun = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'single',
      nodeId: edgeTtsId,
    })
    const edgeTask = db.leaseTask(edgeRun.taskIds[0]!)
    await assert.rejects(executeWorkflowNodeTask(execDeps, edgeTask, new AbortController().signal), {
      code: 'STUDIO_PROVIDER_UNCONFIGURED',
      retryable: false,
    })

    // 5. Canceled project cannot enqueue workflow runs
    db.project.status = 'canceled'
    await assert.rejects(
      enqueueWorkflowRun({
        pool: db.pool,
        store,
        providers,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: sttId,
      }),
      { code: 'STUDIO_BAD_TRANSITION', status: 409 },
    )
  })

  it('P0-5/P1/P2: materializeLegacy sets unfinished shots to idle, getGraph is lockless when nodes exist, and selectNodeTake validates owner & refreshes output_data', async () => {
    const shotId = 'bbbbbbbb-0001-4000-8000-000000000001'
    const db = createMemoryWorkflowDb({
      legacyShots: [{ id: shotId, ordinal: 0, spec: { title: '镜1', action: '奔跑', durationSec: 5 }, status: 'generating', active_take_id: null }],
    })
    const store = new StudioWorkflowStore(db.pool)
    const first = await store.getGraph(USER_ID, PROJECT_ID)
    const vidNode = first.nodes.find((n) => n.kind === 'gen_video')
    assert.ok(vidNode)
    assert.equal(db.nodes.size, 0, 'read-only preview must not persist any node')
    assert.equal(db.edges.size, 0)
    assert.equal(vidNode.status, 'idle', 'unfinished legacy generating shot must materialize as idle, not running')

    // Second getGraph MUST NOT take a FOR UPDATE lock!
    db.sqlLog.length = 0
    await store.getGraph(USER_ID, PROJECT_ID)
    assert.equal(
      db.sqlLog.some((s) => s.includes('FOR UPDATE')),
      false,
      'getGraph must be lockless once workflow nodes exist',
    )

    assert.equal((await store.getGraph(USER_ID, PROJECT_ID)).nodes.find(n => n.kind === 'gen_video')?.id,vidNode.id)
    await store.patchGraph(USER_ID, PROJECT_ID,{expectedNodeIds: first.nodes.map(n=>n.id)})
    assert.equal(db.nodes.size,first.nodes.length,'explicit edit materializes exactly once')
    // selectNodeTake rejects take belonging to another node and refreshes output_data for matching owner
    const goodTakeId = 'cccccccc-0001-4000-8000-000000000001'
    const foreignTakeId = 'cccccccc-0002-4000-8000-000000000002'
    const sha = 'd'.repeat(64)
    db.blobs.set(sha, { sha, mime: 'video/mp4', bytes: Buffer.from('mp4') })
    db.takes.set(goodTakeId, {
      id: goodTakeId,
      project_id: PROJECT_ID,
      owner_kind: 'bible',
      owner_id: vidNode.id,
      version: 2,
      provider: 'flow-video',
      model: 'omni-1.2-flash',
      op: 'video.from_image',
      status: 'succeeded',
      blob_sha: sha,
      cost_credits: '90',
      provider_ref: null,
      qa: null,
      meta: { durationMs: 4000 },
      error_code: null,
      created_at: new Date(),
    })
    db.takes.set(foreignTakeId, {
      ...db.takes.get(goodTakeId)!,
      id: foreignTakeId,
      owner_id: 'dddddddd-0001-4000-8000-000000000001',
    })
    await assert.rejects(store.selectNodeTake(USER_ID, PROJECT_ID, vidNode.id, foreignTakeId), {
      code: 'STUDIO_WORKFLOW_INVALID',
    })
    db.nodes.get(vidNode.id)!.output_data = { deliveryReceipt: { runId: 'previous' } }
    const selected = await store.selectNodeTake(USER_ID, PROJECT_ID, vidNode.id, goodTakeId)
    assert.equal(selected.node.outputData?.deliveryReceipt, undefined)
    assert.equal(selected.node.activeTakeId, goodTakeId)
    assert.equal(selected.node.outputData?.blobSha, sha)
    assert.equal(selected.node.outputData?.mime, 'video/mp4')
    assert.equal(selected.node.outputData?.durationMs, 4000)
    assert.equal(selected.node.outputData?.takeId, goodTakeId)
    const same = await store.selectNodeTake(USER_ID, PROJECT_ID, vidNode.id, goodTakeId)
    assert.deepEqual(same.staleNodeIds, [])
    db.nodes.get(vidNode.id)!.status = 'running'
    const nextId = 'cccccccc-0003-4000-8000-000000000003'
    db.takes.set(nextId, { ...db.takes.get(goodTakeId)!, id: nextId })
    await assert.rejects(store.selectNodeTake(USER_ID, PROJECT_ID, vidNode.id, nextId),
      { code: 'STUDIO_WORKFLOW_ACTIVE' })
    assert.equal(db.nodes.get(vidNode.id)!.active_take_id, goodTakeId)
  })

  it('OCV5-1530: proc_extract_frame extracts last frame with 0 credits and fails with STUDIO_COMPOSE_OFF without sandbox', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-extract-'))
    try {
      const videoPath = join(tmp, 'clip.mp4')
      const pngBytes = await sharp({
        create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 40, b: 80 } },
      })
        .png()
        .toBuffer()
      await writeFile(videoPath, Buffer.from('00000018ftypmp42'))
      const vidSha = 'e'.repeat(64)
      const srcId = 'eeeeeeee-0001-4000-8000-000000000001'
      const extId = 'eeeeeeee-0002-4000-8000-000000000002'
      const db = createMemoryWorkflowDb()
      const store = new StudioWorkflowStore(db.pool)
      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: srcId, kind: 'source_asset', label: '镜头视频', position: { x: 0, y: 0 }, config: { blobSha: vidSha, mediaKind: 'video' } },
          { id: extId, kind: 'proc_extract_frame', label: '抽尾帧', position: { x: 300, y: 0 }, config: { position: 'last', offsetSec: 0.08 } },
        ],
        upsertEdges: [{ sourceNodeId: srcId, sourcePort: 'video', targetNodeId: extId, targetPort: 'video' }],
      })
      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'downstream',
        nodeId: srcId,
      })
      const task = db.leaseTask(runRes.taskIds[0]!)
      const ops: ComposeOp[] = []
      const fakeCompose: ComposeRunnerLike = {
        configured: () => true,
        prepare: async (jobId) => {
          const inDir = join(tmp, jobId, 'in')
          const outDir = join(tmp, jobId, 'out')
          await mkdir(inDir, { recursive: true })
          await mkdir(outDir, { recursive: true })
          return { inDir, outDir }
        },
        run: async (jobId, op) => {
          ops.push(op)
          if (op.op === 'probe') {
            return { outputs: [], stdoutJson: { format: { duration: '5.0' } } }
          }
          const framePath = join(tmp, jobId, 'out', 'frame-0.png')
          await writeFile(framePath, pngBytes)
          return { outputs: [{ name: 'frame-0.png', path: framePath, bytes: pngBytes.length }] }
        },
        cleanup: async () => {},
      }
      const blobs = {
        ...db.blobStore,
        open: async (_u: bigint, sha: string) =>
          sha === vidSha ? { path: videoPath, bytes: 16, mime: 'video/mp4', sha } : null,
      } as unknown as StudioBlobStore
      const baseDeps: ExecuteDeps = {
        pool: db.pool,
        providers: makeFakeRegistry([]),
        blobs,
        systemVoices: async () => [],
      }

      await assert.rejects(
        executeWorkflowNodeTask(baseDeps, task, new AbortController().signal),
        { code: 'STUDIO_COMPOSE_OFF', retryable: false },
      )

      await executeWorkflowNodeTask({ ...baseDeps, compose: fakeCompose }, task, new AbortController().signal)
      assert.equal(ops[0]?.op, 'probe')
      assert.deepEqual(ops[1], { op: 'frames', file: 'clip.mp4', times: [4.92] })
      const out = db.nodes.get(extId)?.output_data
      assert.equal(out?.position, 'last')
      assert.equal(out?.timeSec, 4.92)
      assert.equal(out?.mime, 'image/png')
      assert.ok(typeof out?.blobSha === 'string' && out.blobSha.length === 64)
      assert.ok(typeof out?.takeId === 'string')
      assert.equal(db.project.spent_credits, 0n)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1530: proc_extract_frame prefers video stream duration over AAC-padded format duration and steps back on COMPOSE_OUTPUT', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-extract-fallback-'))
    try {
      const videoPath = join(tmp, 'clip.mp4')
      await writeFile(videoPath, Buffer.from('00000018ftypmp42'))
      const pngBytes = await sharp({
        create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 140, b: 220 } },
      })
        .png()
        .toBuffer()
      const vidSha = 'd'.repeat(64)
      const srcId = 'dddddddd-0001-4000-8000-000000000001'
      const extId = 'dddddddd-0002-4000-8000-000000000002'
      const db = createMemoryWorkflowDb()
      const store = new StudioWorkflowStore(db.pool)
      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: srcId, kind: 'source_asset', label: '视频', position: { x: 0, y: 0 }, config: { blobSha: vidSha, mediaKind: 'video' } },
          { id: extId, kind: 'proc_extract_frame', label: '尾帧', position: { x: 300, y: 0 }, config: { position: 'last', offsetSec: 0.08 } },
        ],
        upsertEdges: [{ sourceNodeId: srcId, sourcePort: 'video', targetNodeId: extId, targetPort: 'video' }],
      })
      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'downstream',
        nodeId: srcId,
      })
      const task = db.leaseTask(runRes.taskIds[0]!)
      const frameTimes: number[] = []
      const fakeCompose: ComposeRunnerLike = {
        configured: () => true,
        prepare: async (jobId) => {
          const inDir = join(tmp, jobId, 'in')
          const outDir = join(tmp, jobId, 'out')
          await mkdir(inDir, { recursive: true })
          await mkdir(outDir, { recursive: true })
          return { inDir, outDir }
        },
        run: async (jobId, op) => {
          if (op.op === 'probe') {
            return {
              outputs: [],
              stdoutJson: {
                format: { duration: '3.000000' },
                streams: [
                  { codec_type: 'video', duration: '2.958333', avg_frame_rate: '24/1' },
                  { codec_type: 'audio', duration: '3.000000' },
                ],
              },
            }
          }
          if (op.op === 'frames') {
            frameTimes.push(op.times[0]!)
            if (frameTimes.length === 1) {
              const err = Object.assign(new Error('missing output frame-0.png'), { code: 'COMPOSE_OUTPUT' })
              throw err
            }
            const framePath = join(tmp, jobId, 'out', 'frame-0.png')
            await writeFile(framePath, pngBytes)
            return { outputs: [{ name: 'frame-0.png', path: framePath, bytes: pngBytes.length }] }
          }
          return { outputs: [] }
        },
        cleanup: async () => {},
      }
      const blobs = {
        ...db.blobStore,
        open: async (_u: bigint, sha: string) =>
          sha === vidSha ? { path: videoPath, bytes: 16, mime: 'video/mp4', sha } : null,
      } as unknown as StudioBlobStore
      await executeWorkflowNodeTask(
        {
          pool: db.pool,
          providers: makeFakeRegistry([]),
          blobs,
          compose: fakeCompose,
          systemVoices: async () => [],
        },
        task,
        new AbortController().signal,
      )
      // 2.958333 - 0.08 = 2.88 (using video stream duration, not 3.0 - 0.08 = 2.92), then stepped back by 0.15 -> 2.73
      assert.deepEqual(frameTimes, [2.88, 2.73])
      assert.equal(db.nodes.get(extId)?.output_data?.timeSec, 2.73)
      assert.equal(db.nodes.get(extId)?.output_data?.mime, 'image/png')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1530: proc_upscale falls back to local FFmpeg 1080p/4K upscale with 0 credits and engine=ffmpeg', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-upscale-'))
    try {
      const imgPath = join(tmp, 'src.png')
      const pngBytes = await sharp({
        create: { width: 8, height: 8, channels: 3, background: { r: 60, g: 90, b: 120 } },
      })
        .png()
        .toBuffer()
      await writeFile(imgPath, pngBytes)
      const imgSha = 'f'.repeat(64)
      const srcId = 'ffffffff-0001-4000-8000-000000000001'
      const upId = 'ffffffff-0002-4000-8000-000000000002'
      const db = createMemoryWorkflowDb()
      const store = new StudioWorkflowStore(db.pool)
      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: srcId, kind: 'source_asset', label: '原图', position: { x: 0, y: 0 }, config: { blobSha: imgSha, mediaKind: 'image' } },
          { id: upId, kind: 'proc_upscale', label: '4K 超分', position: { x: 300, y: 0 }, config: { scale: '4k' } },
        ],
        upsertEdges: [{ sourceNodeId: srcId, sourcePort: 'image', targetNodeId: upId, targetPort: 'image' }],
      })
      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'downstream',
        nodeId: srcId,
      })
      const task = db.leaseTask(runRes.taskIds[0]!)
      const ops: ComposeOp[] = []
      const fakeCompose: ComposeRunnerLike = {
        configured: () => true,
        prepare: async (jobId) => {
          const inDir = join(tmp, jobId, 'in')
          const outDir = join(tmp, jobId, 'out')
          await mkdir(inDir, { recursive: true })
          await mkdir(outDir, { recursive: true })
          return { inDir, outDir }
        },
        run: async (jobId, op) => {
          ops.push(op)
          const outPath = join(tmp, jobId, 'out', 'upscaled.png')
          await writeFile(outPath, pngBytes)
          return { outputs: [{ name: 'upscaled.png', path: outPath, bytes: pngBytes.length }] }
        },
        cleanup: async () => {},
      }
      const blobs = {
        ...db.blobStore,
        open: async (_u: bigint, sha: string) =>
          sha === imgSha ? { path: imgPath, bytes: pngBytes.length, mime: 'image/png', sha } : null,
      } as unknown as StudioBlobStore
      await executeWorkflowNodeTask(
        {
          pool: db.pool,
          providers: makeFakeRegistry([]),
          blobs,
          compose: fakeCompose,
          systemVoices: async () => [],
        },
        task,
        new AbortController().signal,
      )
      assert.deepEqual(ops, [{ op: 'upscale', file: 'in.png', mediaKind: 'image', width: 3840, height: 2160 }])
      const out = db.nodes.get(upId)?.output_data
      assert.equal(out?.engine, 'ffmpeg')
      assert.equal(out?.mediaKind, 'image')
      assert.equal(out?.scale, '4k')
      assert.equal(db.project.spent_credits, 0n)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1530: Flow refuses mixed frames before dispatch; independent references and provider source limits are retained', async () => {
    const captured: MediaRequest[] = []
    const videoProvider = {
      id: 'flow-video',
      adapter: 'flow-video',
      kind: 'video',
      label: 'Flow Video',
      priority: 10,
      models: () => [
        {
          id: 'model-quote-cap3',
          label: 'Cap3',
          ops: ['video.from_image', 'video.from_text'],
          isDefault: true,
          maxSources: 3,
          pricing: { mode: 'quote' as const, maxCredits: 100, minSec: 4, maxSec: 8 },
        },
      ],
      status: () => ({ state: 'ready' as const }),
      estimateMaxCost: () => 100n,
      affinity: () => null,
      chargedFor: async () => 50n,
      run: async (_ctx: unknown, req: MediaRequest): Promise<MediaResult> => {
        captured.push(req)
        return {
          outputs: [{ bytes: Buffer.from('00000018ftypmp42'), mime: 'video/mp4', durationMs: 5000 }],
          model: 'model-quote-cap3',
          costCredits: 50n,
          charged: true,
          overReservation: false,
          providerRef: null,
        }
      },
    } as unknown as MediaProvider
    const flow = makeFakeRegistry([videoProvider])
    const providers = makeFakeRegistry([{ ...videoProvider, id: 'multi-video', adapter: 'multi-video' }])
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const r1 = '11111111-0001-4000-8000-000000000001'
    const r2 = '11111111-0002-4000-8000-000000000002'
    const f1 = '11111111-0003-4000-8000-000000000003'
    const fEnd = '11111111-0004-4000-8000-000000000004'
    const vidRefOnly = '11111111-0005-4000-8000-000000000005'
    const vidClamped = '11111111-0006-4000-8000-000000000006'
    await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [
        { id: r1, kind: 'source_asset', label: '角色锚点1', position: { x: 0, y: 0 }, config: { blobSha: '1'.repeat(64), mediaKind: 'image' } },
        { id: r2, kind: 'source_asset', label: '场景锚点2', position: { x: 0, y: 120 }, config: { blobSha: '2'.repeat(64), mediaKind: 'image' } },
        { id: f1, kind: 'source_asset', label: '首帧', position: { x: 0, y: 240 }, config: { blobSha: '3'.repeat(64), mediaKind: 'image' } },
        { id: fEnd, kind: 'source_asset', label: '尾帧', position: { x: 0, y: 360 }, config: { blobSha: '4'.repeat(64), mediaKind: 'image' } },
        { id: vidRefOnly, kind: 'gen_video', label: '锚点视频', position: { x: 300, y: 0 }, config: { prompt: '角色转身微笑', durationSec: 6 } },
        { id: vidClamped, kind: 'gen_video', label: '首尾帧+多锚点', position: { x: 300, y: 240 }, config: { prompt: '推镜过渡', durationSec: 6 } },
      ],
      upsertEdges: [
        { sourceNodeId: r1, sourcePort: 'image', targetNodeId: vidRefOnly, targetPort: 'image_ref' },
        { sourceNodeId: r2, sourcePort: 'image', targetNodeId: vidRefOnly, targetPort: 'image_ref' },
        { sourceNodeId: f1, sourcePort: 'image', targetNodeId: vidClamped, targetPort: 'image' },
        { sourceNodeId: fEnd, sourcePort: 'image', targetNodeId: vidClamped, targetPort: 'image_end' },
        { sourceNodeId: r1, sourcePort: 'image', targetNodeId: vidClamped, targetPort: 'image_ref' },
        { sourceNodeId: r2, sourcePort: 'image', targetNodeId: vidClamped, targetPort: 'image_ref' },
      ],
    })
    await assert.rejects(enqueueWorkflowRun({
      pool: db.pool, store, providers: flow, userId: USER_ID, projectId: PROJECT_ID, mode: 'dirty',
    }), /不能混接/)
    assert.equal(db.tasks.size, 0)
    assert.equal(captured.length, 0)
    const runRes = await enqueueWorkflowRun({
      pool: db.pool,
      store,
      providers,
      userId: USER_ID,
      projectId: PROJECT_ID,
      mode: 'downstream',
      nodeIds: [r1, r2, f1, fEnd],
    })
    const deps: ExecuteDeps = {
      pool: db.pool,
      providers,
      blobs: db.blobStore,
      systemVoices: async () => [],
    }
    for (const tid of runRes.taskIds) {
      await executeWorkflowNodeTask(deps, db.leaseTask(tid), new AbortController().signal)
    }
    assert.equal(captured.length, 2)
    const refOnlyReq = captured.find((c) => c.prompt === '角色转身微笑')!
    assert.equal(refOnlyReq.op, 'video.from_image')
    assert.deepEqual(refOnlyReq.inputs, [
      { role: 'reference', blobSha: '1'.repeat(64) },
      { role: 'reference', blobSha: '2'.repeat(64) },
    ])
    const clampedReq = captured.find((c) => c.prompt === '推镜过渡')!
    assert.equal(clampedReq.op, 'video.from_image')
    assert.deepEqual(clampedReq.inputs, [
      { role: 'first_frame', blobSha: '3'.repeat(64) },
      { role: 'last_frame', blobSha: '4'.repeat(64) },
      { role: 'reference', blobSha: '1'.repeat(64) },
    ])
  })

  it('OCV5-1530: qa_inspect composites up to 2 image_ref anchors and checks cross-shot consistency', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-qa-anchor-'))
    try {
      const mkPng = async (name: string, r: number) => {
        const p = join(tmp, name)
        const buf = await sharp({
          create: { width: 16, height: 16, channels: 3, background: { r, g: 80, b: 100 } },
        })
          .png()
          .toBuffer()
        await writeFile(p, buf)
        return { p, bytes: buf.length }
      }
      const cand = await mkPng('cand.png', 200)
      const ref1 = await mkPng('ref1.png', 50)
      const ref2 = await mkPng('ref2.png', 100)
      const ref3 = await mkPng('ref3.png', 150)
      const filesBySha = new Map<string, { path: string; bytes: number; mime: string; sha: string }>([
        ['a'.repeat(64), { path: cand.p, bytes: cand.bytes, mime: 'image/png', sha: 'a'.repeat(64) }],
        ['b'.repeat(64), { path: ref1.p, bytes: ref1.bytes, mime: 'image/png', sha: 'b'.repeat(64) }],
        ['c'.repeat(64), { path: ref2.p, bytes: ref2.bytes, mime: 'image/png', sha: 'c'.repeat(64) }],
        ['d'.repeat(64), { path: ref3.p, bytes: ref3.bytes, mime: 'image/png', sha: 'd'.repeat(64) }],
      ])
      const db = createMemoryWorkflowDb({ grokDebited: 12n })
      const store = new StudioWorkflowStore(db.pool)
      const cId = '22222222-0001-4000-8000-000000000001'
      const a1 = '22222222-0002-4000-8000-000000000002'
      const a2 = '22222222-0003-4000-8000-000000000003'
      const a3 = '22222222-0004-4000-8000-000000000004'
      const qaId = '22222222-0005-4000-8000-000000000005'
      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: cId, kind: 'source_asset', label: '待检图', position: { x: 0, y: 0 }, config: { blobSha: 'a'.repeat(64), mediaKind: 'image' } },
          { id: a1, kind: 'source_asset', label: '锚点1', position: { x: 0, y: 120 }, config: { blobSha: 'b'.repeat(64), mediaKind: 'image' } },
          { id: a2, kind: 'source_asset', label: '锚点2', position: { x: 0, y: 240 }, config: { blobSha: 'c'.repeat(64), mediaKind: 'image' } },
          { id: a3, kind: 'source_asset', label: '锚点3', position: { x: 0, y: 360 }, config: { blobSha: 'd'.repeat(64), mediaKind: 'image' } },
          { id: qaId, kind: 'qa_inspect', label: '跨镜质检', position: { x: 300, y: 120 }, config: {} },
        ],
        upsertEdges: [
          { sourceNodeId: cId, sourcePort: 'image', targetNodeId: qaId, targetPort: 'image' },
          { sourceNodeId: a1, sourcePort: 'image', targetNodeId: qaId, targetPort: 'image_ref' },
          { sourceNodeId: a2, sourcePort: 'image', targetNodeId: qaId, targetPort: 'image_ref' },
          { sourceNodeId: a3, sourcePort: 'image', targetNodeId: qaId, targetPort: 'image_ref' },
        ],
      })
      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'downstream',
        nodeIds: [cId, a1, a2, a3],
      })
      let seenInput: GrokRunInput | null = null
      const grok: GrokRunner = async (inp) => {
        seenInput = inp
        return {
          text: JSON.stringify({ passed: true, score: 0.94, issues: [], summary: '角色与光影高度连贯' }),
          model: 'grok-build',
          usage: {
            input_tokens: 200,
            output_tokens: 30,
            reasoning_output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          requestId: inp.requestId,
        }
      }
      await executeWorkflowNodeTask(
        {
          pool: db.pool,
          providers: makeFakeRegistry([]),
          blobs: {
            ...db.blobStore,
            open: async (_u: bigint, sha: string) => filesBySha.get(sha) ?? null,
          } as unknown as StudioBlobStore,
          grok,
          qa: { enabled: true, bibleCandidates: 1, maxCost: async () => 20n },
          systemVoices: async () => [],
        },
        db.leaseTask(runRes.taskIds[0]!),
        new AbortController().signal,
      )
      assert.ok(seenInput)
      const inp = seenInput as GrokRunInput
      assert.match(inp.prompt, /人物身份\/服装一致性/)
      assert.match(inp.prompt, /场景光影连贯性/)
      assert.match(inp.prompt, /衔接跳变/)
      assert.equal(inp.image?.mediaType, 'image/jpeg')
      assert.equal(db.nodes.get(qaId)?.output_data?.anchorCount, 2)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1530: compose_cut forwards grade and applies seamTrimSec to clip #2+ without touching clip #1', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-cut-seam-'))
    try {
      const clip1Path = join(tmp, 'clip1.mp4')
      const clip2Path = join(tmp, 'clip2.mp4')
      await writeFile(clip1Path, Buffer.from('00000018ftypmp42'))
      await writeFile(clip2Path, Buffer.from('00000018ftypmp42'))
      const sha1 = '5'.repeat(64)
      const sha2 = '6'.repeat(64)
      const db = createMemoryWorkflowDb()
      const store = new StudioWorkflowStore(db.pool)
      const v1 = '33333333-0001-4000-8000-000000000001'
      const v2 = '33333333-0002-4000-8000-000000000002'
      const cutId = '33333333-0003-4000-8000-000000000003'
      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: v1, kind: 'source_asset', label: '镜头1', position: { x: 0, y: 0 }, config: { blobSha: sha1, mediaKind: 'video' } },
          { id: v2, kind: 'source_asset', label: '镜头2', position: { x: 0, y: 120 }, config: { blobSha: sha2, mediaKind: 'video' } },
          { id: cutId, kind: 'compose_cut', label: '成片合成', position: { x: 300, y: 60 }, config: { resolution: '1080p', subtitles: 'none', grade: 'film', seamTrimSec: 0.08 } },
        ],
        upsertEdges: [
          { sourceNodeId: v1, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
          { sourceNodeId: v2, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
        ],
      })
      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'downstream',
        nodeIds: [v1, v2],
      })
      let seenSpec: ComposeSpec | null = null
      const fakeCompose: ComposeRunnerLike = {
        configured: () => true,
        prepare: async (jobId) => {
          const inDir = join(tmp, jobId, 'in')
          const outDir = join(tmp, jobId, 'out')
          await mkdir(inDir, { recursive: true })
          await mkdir(outDir, { recursive: true })
          return { inDir, outDir }
        },
        run: async (jobId, op) => {
          if (op.op === 'compose') {
            seenSpec = op.spec
            const finalPath = join(tmp, jobId, 'out', 'final.mp4')
            await writeFile(finalPath, Buffer.from('00000018ftypmp42'))
            return { outputs: [{ name: 'final.mp4', path: finalPath, bytes: 16 }] }
          }
          return {
            outputs: [],
            stdoutJson: { format: { duration: '9.92' }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] },
          }
        },
        cleanup: async () => {},
      }
      await executeWorkflowNodeTask(
        {
          pool: db.pool,
          providers: makeFakeRegistry([]),
          blobs: {
            ...db.blobStore,
            open: async (_u: bigint, sha: string) =>
              sha === sha1
                ? { path: clip1Path, bytes: 16, mime: 'video/mp4', sha }
                : sha === sha2
                  ? { path: clip2Path, bytes: 16, mime: 'video/mp4', sha }
                  : null,
          } as unknown as StudioBlobStore,
          compose: fakeCompose,
          systemVoices: async () => [],
        },
        db.leaseTask(runRes.taskIds[0]!),
        new AbortController().signal,
      )
      assert.ok(seenSpec)
      const spec = seenSpec as ComposeSpec
      assert.equal(spec.grade, 'film')
      assert.equal(spec.clips[0]?.inSec, 0)
      assert.equal(spec.clips[1]?.inSec, 0.08)
      assert.equal(db.nodes.get(cutId)?.output_data?.grade, 'film')
      assert.equal(db.nodes.get(cutId)?.output_data?.seamTrimSec, 0.08)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('binds a generated personal track by owner and id, not cached bytes; no music remains an explicit choice', async () => {
    const node = makeNodeRow(P1_ID, 'source_music', '可选音乐', {
      providerId: 'music-mine', trackId: IMGA_ID, blobSha: 'b'.repeat(64), optional: true,
    })
    const db = createMemoryWorkflowDb({ nodes: [node] })
    const client = await db.pool.connect()
    let available = true
    const pool = {
      ...db.pool,
      connect: async () => ({
        ...client,
        query: async (sql: string, params: unknown[] = []) => {
          if (!sql.includes('AS owned_tracks')) return client.query(sql, params)
          assert.deepEqual(params, [USER_ID, IMGA_ID])
          return { rows: available
            ? [{ title: '已生成曲目', blob_sha: 'a'.repeat(64), mime: 'audio/mpeg', duration_ms: 2700 }]
            : [] }
        },
      }),
    } as unknown as Pool
    const store = new StudioWorkflowStore(pool)
    const run = () => enqueueWorkflowRun({ pool, store, userId: USER_ID, projectId: PROJECT_ID, mode: 'single', nodeId: P1_ID })
    assert.deepEqual((await run()).immediateNodeIds, [P1_ID])
    assert.equal(db.nodes.get(P1_ID)?.output_data?.blobSha, 'a'.repeat(64))
    available = false
    await assert.rejects(run(), { code: 'TRACK_UNAVAILABLE' })
    await store.patchGraph(USER_ID, PROJECT_ID, { upsertNodes: [{ id: P1_ID,
      config: { optional: true, trackId: '', blobSha: '', title: '' } }] })
    await run()
    assert.equal(db.nodes.get(P1_ID)?.output_data?.blobSha, null)
    assert.equal(db.tasks.size, 0)
  })

  it('OCV5-1530: builtin-continuity-series template is a valid DAG with extract-frame, image_ref anchors, and film/seamTrim compose', () => {
    const tpl = BUILTIN_WORKFLOW_TEMPLATES.find((t) => t.id === 'builtin-continuity-series')
    assert.ok(tpl, 'builtin-continuity-series must exist')
    const nodes = tpl.graph.nodes.map((n) => ({ id: n.refId, kind: n.kind }))
    const edges = tpl.graph.edges.map((e) => ({
      sourceNodeId: e.sourceRef,
      sourcePort: e.sourcePort,
      targetNodeId: e.targetRef,
      targetPort: e.targetPort,
    }))
    const check = validateWorkflowDag(nodes, edges)
    assert.equal(check.ok, true)
    assert.ok(tpl.graph.nodes.some((n) => n.kind === 'proc_extract_frame'))
    for (const target of ['vid1', 'vid2']) {
      assert.equal(tpl.graph.edges.some(e => e.targetPort === 'image_ref' && e.targetRef === target), false)
    }
    assert.ok(tpl.graph.edges.some(e => e.targetRef === 'vid2' && e.targetPort === 'image' && e.sourceRef === 'ext1'))
    assert.ok(tpl.graph.edges.some(e => e.sourceRef === 'img_char' && e.targetRef === 'img_shot1'))
    assert.ok(tpl.graph.edges.some((e) => e.targetPort === 'image_ref' && e.targetRef === 'qa1'))
    const cut = tpl.graph.nodes.find((n) => n.kind === 'compose_cut')
    assert.equal(cut?.config.grade, 'film')
    assert.equal(cut?.config.seamTrimSec, 0.08)
  })

  it('OCV5-1546: proc_upscale runs pooled Google Flow AI upscale for flow-image takes and falls back to local FFmpeg on pool errors without swallowing AbortError', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-flow-upscale-'))
    try {
      const imgPath = join(tmp, 'src.png')
      const pngBytes = await sharp({
        create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 120, b: 200 } },
      })
        .png()
        .toBuffer()
      const upscaledPng = await sharp({
        create: { width: 16, height: 16, channels: 3, background: { r: 40, g: 160, b: 220 } },
      })
        .png()
        .toBuffer()
      await writeFile(imgPath, pngBytes)

      const imgSha = 'e'.repeat(64)
      const imgNodeId = 'eeeeeeee-0001-4000-8000-000000000001'
      const upNodeId = 'eeeeeeee-0002-4000-8000-000000000002'
      const srcTakeId = 'eeeeeeee-0003-4000-8000-000000000003'

      const setupGraph = async () => {
        const db = createMemoryWorkflowDb()
        const store = new StudioWorkflowStore(db.pool)
        db.blobs.set(imgSha, { sha: imgSha, mime: 'image/png', bytes: pngBytes })
        db.takes.set(srcTakeId, {
          id: srcTakeId,
          project_id: PROJECT_ID,
          owner_kind: 'bible',
          owner_id: imgNodeId,
          version: 1,
          provider: 'flow-image',
          model: 'nano3',
          op: 'image.generate',
          status: 'succeeded',
          blob_sha: imgSha,
          cost_credits: '10',
          provider_ref: { table: 'flow_media_jobs', id: 'flow-job-img-42' },
          qa: null,
          meta: { workflowNodeId: imgNodeId },
          error_code: null,
          created_at: new Date(),
        })
        await store.patchGraph(USER_ID, PROJECT_ID, {
          upsertNodes: [
            {
              id: imgNodeId,
              kind: 'gen_image',
              label: 'Flow 原图',
              position: { x: 0, y: 0 },
              config: { prompt: '雪山' },
            },
            {
              id: upNodeId,
              kind: 'proc_upscale',
              label: 'Flow 4K 超分',
              position: { x: 300, y: 0 },
              config: { scale: '4k' },
            },
          ],
          upsertEdges: [
            { sourceNodeId: imgNodeId, sourcePort: 'image', targetNodeId: upNodeId, targetPort: 'image' },
          ],
        })
        const imgNode = db.nodes.get(imgNodeId)!
        imgNode.status = 'succeeded'
        imgNode.active_take_id = srcTakeId
        imgNode.output_data = { mediaKind: 'image', blobSha: imgSha, mime: 'image/png', takeId: srcTakeId }
        const runRes = await enqueueWorkflowRun({
          pool: db.pool,
          store,
          userId: USER_ID,
          projectId: PROJECT_ID,
          mode: 'single',
          nodeId: upNodeId,
        })
        const blobs = {
          ...db.blobStore,
          open: async (_u: bigint, sha: string) =>
            sha === imgSha ? { path: imgPath, bytes: pngBytes.length, mime: 'image/png', sha } : null,
        } as unknown as StudioBlobStore
        return { db, blobs, task: db.leaseTask(runRes.taskIds[0]!) }
      }

      const makeFakeCompose = (ops: ComposeOp[]): ComposeRunnerLike => ({
        configured: () => true,
        prepare: async (jobId) => {
          const inDir = join(tmp, jobId, 'in')
          const outDir = join(tmp, jobId, 'out')
          await mkdir(inDir, { recursive: true })
          await mkdir(outDir, { recursive: true })
          return { inDir, outDir }
        },
        run: async (jobId, op) => {
          ops.push(op)
          const outPath = join(tmp, jobId, 'out', 'upscaled.png')
          await writeFile(outPath, upscaledPng)
          return { outputs: [{ name: 'upscaled.png', path: outPath, bytes: upscaledPng.length }] }
        },
        cleanup: async () => {},
      })

      // 1. Flow AI upscale succeeds on flow-image take -> engine='flow', scale='4k', 0 compose calls
      {
        const { db, blobs, task } = await setupGraph()
        const ops: ComposeOp[] = []
        const seenCreative: Array<{ job: unknown; source: unknown; shared?: boolean }> = []
        await executeWorkflowNodeTask(
          {
            pool: db.pool,
            providers: makeFakeRegistry([]),
            blobs,
            compose: makeFakeCompose(ops),
            creative: {
              allowed: () => true,
              capabilities: () => ({
                engine: false,
                edge: true,
                sfx: false,
                upscale: true,
                sharedUpscale: true,
                audioOnly: true,
              }),
              run: async (_uid, job, source, _signal, shared) => {
                seenCreative.push({ job, source, shared })
                return { bytes: upscaledPng, mime: 'image/png' }
              },
            },
            systemVoices: async () => [],
          },
          task,
          new AbortController().signal,
        )
        assert.equal(ops.length, 0)
        assert.equal(seenCreative.length, 1)
        assert.deepEqual(seenCreative[0], {
          job: { kind: 'upscale', sourceId: srcTakeId, scale: '4k' },
          source: { flowJob: 'flow-job-img-42', durationMs: undefined },
          shared: false,
        })
        const out = db.nodes.get(upNodeId)?.output_data
        assert.equal(out?.engine, 'flow')
        assert.equal(out?.scale, '4k')
        assert.equal(out?.mediaKind, 'image')
        assert.equal(db.audioUsage.mine, 0)
        assert.equal(db.project.spent_credits, 20n, 'Flow AI upscale charges 20 credits')
        assert.equal(db.project.reserved_credits, 0n)
        assert.equal(db.wallet.credits, 4980n)
        assert.equal(db.charges.size, 1)
      }

      // 2. Flow pool returns FLOW_UPSCALE_EXPIRED -> seamless fallback to local FFmpeg with fallbackReason
      {
        const { db, blobs, task } = await setupGraph()
        const ops: ComposeOp[] = []
        await executeWorkflowNodeTask(
          {
            pool: db.pool,
            providers: makeFakeRegistry([]),
            blobs,
            compose: makeFakeCompose(ops),
            creative: {
              allowed: () => true,
              capabilities: () => ({
                engine: false,
                edge: true,
                sfx: false,
                upscale: true,
                sharedUpscale: true,
              }),
              run: async () => {
                const err = new Error('upscale expired') as Error & { code: string }
                err.code = 'FLOW_UPSCALE_EXPIRED'
                throw err
              },
            },
            systemVoices: async () => [],
          },
          task,
          new AbortController().signal,
        )
        assert.deepEqual(ops, [{ op: 'upscale', file: 'in.png', mediaKind: 'image', width: 3840, height: 2160 }])
        const out = db.nodes.get(upNodeId)?.output_data
        assert.equal(out?.engine, 'ffmpeg')
        assert.equal(out?.fallbackReason, 'FLOW_UPSCALE_EXPIRED')
        assert.equal(out?.scale, '4k')
        assert.equal(db.project.spent_credits, 0n)
      }

      // 3. User AbortError is never swallowed into local fallback
      {
        const { db, blobs, task } = await setupGraph()
        const ops: ComposeOp[] = []
        const ac = new AbortController()
        await assert.rejects(
          executeWorkflowNodeTask(
            {
              pool: db.pool,
              providers: makeFakeRegistry([]),
              blobs,
              compose: makeFakeCompose(ops),
              creative: {
                allowed: () => true,
                capabilities: () => ({
                  engine: false,
                  edge: true,
                  sfx: false,
                  upscale: true,
                  sharedUpscale: true,
                }),
                run: async () => {
                  const err = new Error('aborted')
                  err.name = 'AbortError'
                  throw err
                },
              },
              systemVoices: async () => [],
            },
            task,
            ac.signal,
          ),
          { name: 'AbortError' },
        )
        assert.equal(ops.length, 0)
      }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1558: streamStudioDirector succeeds through real makeGrokRunner when templated DAG canvas pushes prompt past 8000 chars', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    // Apply built-in multi-shot continuity template (10+ nodes & edges) so workspaceSummary + protocol > 8000 chars.
    await store.applyTemplate(USER_ID, PROJECT_ID, 'builtin-short-film', true)
    // Enrich node configs slightly like a real edited project to guarantee > 8000 chars on round 0.
    const existing = await store.getGraph(USER_ID, PROJECT_ID)
    await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: existing.nodes.map((n, i) => ({
        id: n.id,
        config: {
          ...n.config,
          prompt: `镜头 ${i + 1}：电影级构图、细腻光影层次与大气透视，超高清细节参考说明`,
        },
      })),
    })

    const modelId = STUDIO_CODEX_DIRECTOR
    const snapshot = new ModelCatalogSnapshot({
      entries: [
        {
          entryId: 1,
          modelId,
          engine: 'codex',
          providerId: 'codex',
          upstreamModelId: null,
          contextWindow: 256_000,
          state: 'active',
          lockVersion: 1,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ['xhigh'], codexModelDefault: 'xhigh' },
            ccb: { capabilityZero: false, supportsThinking: false },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
        },
      ],
      aliases: new Map(),
      pricing: new Map([
        [
          modelId,
          {
            modelId,
            displayName: 'Astra',
            inputPerMtok: 250n,
            outputPerMtok: 1500n,
            cacheReadPerMtok: 25n,
            cacheWritePerMtok: 0n,
            multiplier: '1.000',
            visibility: 'public',
            sortOrder: 0,
            defaultEffort: 'xhigh',
          },
        ],
      ]),
      securityEpoch: 1n,
    })

    let seenSystemLen = 0
    let seenPromptLen = 0
    const realRunner = makeGrokRunner({
      getPool: () => db.pool,
      preCheckRedis: new InMemoryPreCheckRedis(),
      pricing: new PricingCache(),
      catalog: { assertFresh: async () => snapshot },
      loadUserModelAuthz: async () => PUBLIC_VISION_AUTHZ,
      hasCodexDirectorAccount: async () => true,
      preCheckWithCostFn: (async (_r: unknown, input: { maxCost: bigint; userId: bigint; requestId: string }) => ({
        maxCost: input.maxCost,
        balance: 10_000n,
        capped: false,
        originalMaxCost: input.maxCost,
        reservation: { userId: String(input.userId), requestId: input.requestId },
      })) as any,
      startInflightJournalFn: (async () => true) as any,
      settleDurableCodexBillingFn: (async () => 'committed') as any,
      abortInflightJournalFn: (async () => true) as any,
      releasePreCheckFn: (async () => {}) as any,
      runCodexDirector: async (inp) => {
        seenSystemLen = inp.system?.length ?? 0
        seenPromptLen = inp.prompt.length
        const reply = '好的，已规划仙侠巨构场景制作工作流。'
        await inp.onDelta?.(reply)
        return {
          text: reply,
          usage: {
            input_tokens: 2400,
            output_tokens: 40,
            reasoning_output_tokens: 10,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }
      },
    })

    const sse = makeFakeSseResponse()
    await streamStudioDirector({
      res: sse.res,
      pool: db.pool,
      store,
      providers: makeFakeRegistry([makeFakeImageProvider('gpt-image')]),
      grok: realRunner,
      catalog: { assertFresh: async () => snapshot },
      userId: USER_ID,
      projectId: PROJECT_ID,
      model: modelId,
      text: '把当前工作流改成仙侠巨构场景制作',
    })

    assert.ok(seenSystemLen > 1_000, `expected non-empty director system prompt, got ${seenSystemLen}`)
    assert.ok(
      seenSystemLen + seenPromptLen > 8_000,
      `expected built director system+prompt > 8000 chars, got ${seenSystemLen + seenPromptLen}`,
    )
    assert.ok(seenSystemLen + seenPromptLen <= masterMaxPromptCharsForContextWindow(256_000))
    const frames = sse.parseEvents()
    const done = frames.at(-1)
    assert.equal(done?.event, 'turn_done')
    assert.equal(done?.data.status, 'done')
    assert.equal(done?.data.error, undefined)
    assert.match(String(done?.data.text), /仙侠巨构场景制作/)
  })

  it('OCV5-1558: buildDirectorPrompt bounds extreme canvases, history, and tool traces within GROK_RUNNER_MAX_PROMPT_CHARS while preserving current instruction and latest tool result', () => {
    const hugeWorkspace = Array.from(
      { length: 220 },
      (_, i) =>
        `- [aaaaaaaa-0000-4000-8000-${String(i).padStart(12, '0')}] (gen_image) 「巨构镜头 ${i + 1}」 status=succeeded config=${JSON.stringify({ prompt: '云海仙山悬浮巨构青铜古殿'.repeat(12) })}`,
    ).join('\n')
    const recentTurns = Array.from({ length: 6 }, (_, i) => ({
      id: `turn-${i}`,
      projectId: PROJECT_ID,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `第 ${i + 1} 轮历史记录：${'细节调整说明'.repeat(120)}`,
      references: [],
      steps: [],
      status: 'done' as const,
      model: STUDIO_CODEX_DIRECTOR,
      costCredits: '0',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }))
    const toolTrace = Array.from({ length: 12 }, (_, i) => ({
      call: { tool: 'inspect_workspace' as const, args: { step: i + 1, note: 'x'.repeat(200) } },
      result: {
        ok: true,
        summary: `工具步骤 ${i + 1} 完成`,
        detail: `工具详情 ${i + 1}：${'画布返回数据'.repeat(180)}`,
      },
    }))

    const userMessage = '把当前工作流改成仙侠巨构场景制作，保留主角锚点并统一电影影调'
    const prompt = buildDirectorPrompt({
      workspaceSummary: hugeWorkspace,
      recentTurns,
      userMessage,
      toolTrace,
      round: 3,
    })

    assert.ok(prompt.length <= GROK_RUNNER_MAX_PROMPT_CHARS, `prompt length ${prompt.length} exceeded cap`)
    assert.ok(prompt.includes(userMessage), 'must preserve current user instruction intact')
    assert.ok(prompt.includes('工具步骤 12 完成'), 'must preserve latest tool trace result')
    assert.ok(prompt.includes('画布状态较长已截断'), 'must mark truncated workspace summary')
  })

  it('OCV5-1559 (a): 100-node canvas with >1000-char prompts and >1200-char brief passes Level 0 100% losslessly with nK edge aliases and inline base64 placeholder', () => {
    const makeId = (i: number) => `bbbbbbbb-0000-4000-8000-${String(i + 1).padStart(12, '0')}`
    const longBriefTail = 'BRIEF_END_MARKER_OCV5_1559_LOSSLESS'
    const longBrief = `${'仙侠巨构世界观总纲与分集美术指导说明。'.repeat(70)}${longBriefTail}`
    assert.ok(longBrief.length > 1_200)

    const inlineB64 = `data:image/png;base64,${'A'.repeat(400)}`
    const nodes: WorkflowNode[] = Array.from({ length: 100 }, (_, i) => {
      const tailMarker = `NODE_${i + 1}_PROMPT_TAIL_MARKER`
      const longPrompt = `${`镜头 ${i + 1} 详尽电影构图、镜头运动、光影色彩与人物微表情指令：`.repeat(40)}${tailMarker}`
      assert.ok(longPrompt.length > 1_000)
      return {
        id: makeId(i),
        projectId: PROJECT_ID,
        kind: i === 0 ? 'source_prompt' : 'gen_image',
        label: `巨构镜头 ${i + 1}`,
        position: { x: (i % 10) * 320, y: Math.floor(i / 10) * 240 },
        config: {
          prompt: longPrompt,
          ...(i === 0 ? { previewDataUrl: inlineB64 } : {}),
        },
        status: 'succeeded',
        stale: false,
        activeTakeId: null,
        outputData: null,
        lastError: null,
        progress: 100,
        progressLabel: '',
        groupId: i % 25 === 0 ? `act-${Math.floor(i / 25) + 1}` : null,
        createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      }
    })
    const edges: WorkflowEdge[] = Array.from({ length: 99 }, (_, i) => ({
      id: `edge-${i + 1}`,
      projectId: PROJECT_ID,
      sourceNodeId: makeId(i),
      sourcePort: i === 0 ? 'text' : 'image',
      targetNodeId: makeId(i + 1),
      targetPort: i === 0 ? 'text' : 'image',
    }))

    const maxChars = masterMaxPromptCharsForContextWindow(256_000)
    const req = buildDirectorRequest({
      workspace: {
        project: {
          title: '百镜仙侠巨构',
          brief: longBrief,
          aspect: '16:9',
          budget_credits: '50000',
          spent_credits: '1200',
          reserved_credits: '0',
        },
        graph: {
          nodes,
          edges,
          timeline: { clips: [], audioTracks: [], subtitles: 'none', resolution: '1080p' },
          directorTurns: [],
        },
        takes: [],
        userId: USER_ID,
        references: [],
      },
      recentTurns: [],
      userMessage: '检查全部 100 个镜头的提示词一致性',
      toolTrace: [],
      round: 0,
      maxChars,
    })

    assert.equal(req.system, buildDirectorSystemPrompt())
    assert.ok(req.system.length + req.prompt.length <= maxChars)
    assert.ok(req.prompt.includes('已用 1200 积分（无项目预算上限）'), 'workspace summary must show spent credits without project budget cap')
    assert.equal(req.prompt.includes('预算='), false, 'workspace summary must not inject legacy budget_credits')
    assert.equal(req.prompt.includes('剩余 '), false, 'workspace summary must not inject remaining budget')
    assert.ok(req.prompt.includes(longBriefTail), 'must keep full >1200-char brief losslessly')
    assert.ok(req.prompt.includes('NODE_1_PROMPT_TAIL_MARKER'), 'must not truncate node 1 >1000-char config at 260 chars')
    assert.ok(req.prompt.includes('NODE_50_PROMPT_TAIL_MARKER'), 'must preserve middle node >1000-char config losslessly')
    assert.ok(req.prompt.includes('NODE_100_PROMPT_TAIL_MARKER'), 'must preserve last node >1000-char config losslessly')
    assert.ok(req.prompt.includes('- n1.text -> n2.text'), 'must compress edges using nK short aliases')
    assert.ok(req.prompt.includes('- n99.image -> n100.image'), 'must compress last edge using nK short aliases')
    assert.equal(req.prompt.includes('activeTake=null'), false, 'must omit zero-info activeTake=null noise')
    assert.ok(req.prompt.includes('group=act-1'), 'must include group when groupId is set')
    assert.ok(req.prompt.includes('<inline-data:image/png;'), 'must replace >256-char inline base64 with placeholder')
    assert.equal(req.prompt.includes('A'.repeat(260)), false, 'raw >256-char base64 payload must not appear')
    assert.equal(
      serializeConfigLossless({ text: '保留全文'.repeat(300), img: inlineB64 }).includes('保留全文'.repeat(300)),
      true,
    )
  })

  it('OCV5-1559 (b): 400 nodes + 400 edges triggering Level 1 preserves 100% node headers, 100% edges, and 100% focus configs while folding non-focus configs with drill-down hint', () => {
    const makeId = (i: number) => `cccccccc-0000-4000-8000-${String(i + 1).padStart(12, '0')}`
    const selectedIdx = 17
    const failedIdx = 203
    const staleIdx = 311
    const touchedIdx = 388

    const nodes: WorkflowNode[] = Array.from({ length: 400 }, (_, i) => {
      const isSpecial =
        i === selectedIdx || i === failedIdx || i === staleIdx || i === touchedIdx
      const tail = `TAIL_N${i + 1}_${isSpecial ? 'FOCUS_MUST_STAY' : 'FOLDABLE_NON_FOCUS'}`
      const prompt = isSpecial
        ? `${`焦点镜头 ${i + 1} 完整细节指令：`.repeat(65)}${tail}`
        : `${`常规镜头 ${i + 1} 画面描述说明：`.repeat(35)}${tail}`
      return {
        id: makeId(i),
        projectId: PROJECT_ID,
        kind: i === 0 ? 'source_prompt' : 'gen_image',
        label: `分镜 ${i + 1}`,
        position: { x: (i % 20) * 300, y: Math.floor(i / 20) * 240 },
        config: { prompt },
        status: i === failedIdx ? 'failed' : 'succeeded',
        stale: i === staleIdx,
        activeTakeId: null,
        outputData: null,
        lastError: i === failedIdx ? 'PROVIDER_TIMEOUT: upstream image render timed out' : null,
        progress: 100,
        progressLabel: '',
        groupId: null,
        createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      }
    })
    const edges: WorkflowEdge[] = Array.from({ length: 400 }, (_, i) => ({
      id: `e400-${i + 1}`,
      projectId: PROJECT_ID,
      sourceNodeId: i < 399 ? makeId(i) : makeId(0),
      sourcePort: i === 0 || i === 399 ? 'text' : 'image',
      targetNodeId: i < 399 ? makeId(i + 1) : makeId(399),
      targetPort: i === 0 || i === 399 ? 'text' : 'image',
    }))

    const focusTakes = [
      {
        id: 'dddddddd-0001-4000-8000-000000000001',
        ownerId: makeId(selectedIdx),
        version: 3,
        status: 'succeeded',
        provider: 'gpt-image',
        model: 'gpt-image-1',
        blobSha: 'abcdef1234567890',
        qa: null,
        meta: null,
      },
    ]

    // Level 0 would be ~260k chars; budget at 128k context window (~163,840 chars) forces Level 1.
    const maxChars = masterMaxPromptCharsForContextWindow(128_000)
    const userMessage = '修复失败节点并优化我选中的 18 号镜头，同时保持全局 400 镜拓扑不变'
    const req = buildDirectorRequest({
      workspace: {
        project: {
          title: '四百镜长篇巨制',
          brief: '超大规模长篇分镜画布测试',
          aspect: '16:9',
          budget_credits: '90000',
          spent_credits: '5000',
          reserved_credits: '0',
        },
        graph: {
          nodes,
          edges,
          timeline: { clips: [], audioTracks: [], subtitles: 'none', resolution: '1080p' },
          directorTurns: [],
        },
        takes: focusTakes,
        userId: USER_ID,
        references: [{ key: `node:${makeId(selectedIdx)}`, kind: 'node', label: '分镜 18', nodeId: makeId(selectedIdx) }],
      },
      recentTurns: [],
      userMessage,
      toolTrace: [
        {
          call: { tool: 'update_node_params', args: { nodeId: `n${touchedIdx + 1}`, aspect: '21:9' } },
          result: { ok: true, summary: '已更新节点参数', targetNodeIds: [makeId(touchedIdx)] },
        },
      ],
      round: 1,
      maxChars,
    })

    assert.ok(
      req.system.length + req.prompt.length <= maxChars,
      `expected Level 1 system+prompt <= ${maxChars}, got ${req.system.length + req.prompt.length}`,
    )
    // 100% of all 400 node base headers preserved
    for (let i = 0; i < 400; i++) {
      assert.ok(
        req.prompt.includes(`- n${i + 1} [${makeId(i)}]`),
        `missing node header for n${i + 1}`,
      )
    }
    // 100% of all 400 edges preserved
    assert.ok(req.prompt.includes('- n1.text -> n2.text'))
    assert.ok(req.prompt.includes('- n200.image -> n201.image'))
    assert.ok(req.prompt.includes('- n399.image -> n400.image'))
    assert.ok(req.prompt.includes('- n1.text -> n400.text'))

    // 100% of focus nodes' full configs & takes preserved
    assert.ok(req.prompt.includes(`TAIL_N${selectedIdx + 1}_FOCUS_MUST_STAY`), 'selected focus config must be lossless')
    assert.ok(req.prompt.includes('v3:dddddddd(succeeded,sha:abcdef1234)'), 'selected focus takes must be preserved')
    assert.ok(req.prompt.includes(`TAIL_N${failedIdx + 1}_FOCUS_MUST_STAY`), 'failed focus config must be lossless')
    assert.ok(req.prompt.includes('PROVIDER_TIMEOUT'), 'failed node error must be preserved')
    assert.ok(req.prompt.includes(`TAIL_N${staleIdx + 1}_FOCUS_MUST_STAY`), 'stale focus config must be lossless')
    assert.ok(req.prompt.includes(`TAIL_N${touchedIdx + 1}_FOCUS_MUST_STAY`), 'tool-touched focus config must be lossless')

    // Non-focus long configs folded with inspect_workspace drill-down hint
    assert.equal(req.prompt.includes('TAIL_N50_FOLDABLE_NON_FOCUS'), false, 'non-focus long config should be folded')
    assert.ok(req.prompt.includes('inspect_workspace'), 'must include inspect_workspace drill-down hint')
    assert.ok(req.prompt.includes(userMessage), 'must preserve current user instruction intact')
  })

  it('OCV5-1559 (c): inspect_workspace drills down losslessly by nK alias, query, kind, and offset/limit with all takes (>4) and edges, and tools accept nK aliases', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const longConfigTail = 'DEEP_DRILLDOWN_TAIL_SENTINEL_1559'
    const longPrompt = `${'超长镜头美术与运镜提示词正文：'.repeat(100)}${longConfigTail}`
    assert.ok(longPrompt.length > 1_500)

    await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [
        { id: P1_ID, kind: 'source_prompt', label: '总剧本', position: { x: 40, y: 60 }, config: { text: '开场旁白' }, groupId: 'act-1' },
        { id: IMGA_ID, kind: 'gen_image', label: '定妆主图', position: { x: 360, y: 60 }, config: { prompt: longPrompt, aspect: '16:9' }, groupId: 'act-1' },
        { id: IMGB_ID, kind: 'gen_image', label: '备选场景图', position: { x: 360, y: 280 }, config: { prompt: '雪山古寺远景' }, groupId: 'act-2' },
        { id: VID1_ID, kind: 'gen_video', label: '主动态镜头', position: { x: 700, y: 60 }, config: { prompt: '缓慢拉远' }, groupId: 'act-1' },
      ],
      upsertEdges: [
        { sourceNodeId: P1_ID, sourcePort: 'text', targetNodeId: IMGA_ID, targetPort: 'text' },
        { sourceNodeId: IMGA_ID, sourcePort: 'image', targetNodeId: VID1_ID, targetPort: 'image' },
      ],
    })

    // Seed 6 takes (> 4!) on IMGA_ID to verify inspect_workspace returns ALL takes without the 4-take cap.
    for (let v = 1; v <= 6; v++) {
      const tid = `eeeeeeee-0000-4000-8000-${String(v).padStart(12, '0')}`
      db.takes.set(tid, {
        id: tid,
        project_id: PROJECT_ID,
        owner_kind: 'node',
        owner_id: IMGA_ID,
        version: v,
        provider: 'gpt-image',
        model: 'gpt-image-1',
        op: 'image',
        status: 'succeeded',
        blob_sha: `sha_${v}_1234567890`,
        cost_credits: '10',
        provider_ref: null,
        qa: { score: 0.8 + v * 0.02 },
        meta: { seed: v },
        error_code: null,
        created_at: new Date(1_700_000_000_000 + v * 1000),
      })
    }

    const graph = await store.getGraph(USER_ID, PROJECT_ID)
    const aliases = buildNodeAliasMap(graph.nodes)
    const imgaAlias = aliases.idToAlias.get(IMGA_ID)!
    const imgbAlias = aliases.idToAlias.get(IMGB_ID)!

    // 1. Drill-down by short alias nodeIds: ['n2']
    const byAlias = await executeDirectorTool(
      { tool: 'inspect_workspace', args: { nodeIds: [imgaAlias] } },
      { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, aliasToId: aliases.aliasToId, idToAlias: aliases.idToAlias },
    )
    assert.equal(byAlias.ok, true)
    assert.ok(byAlias.detail)
    const parsedAlias = JSON.parse(byAlias.detail) as {
      totalMatched: number
      offset: number
      nodes: Array<{
        id: string
        alias: string
        config: { prompt: string }
        takesCount: number
        takes: Array<{ version: number }>
        incomingEdges: Array<{ edge: string }>
        outgoingEdges: Array<{ edge: string }>
      }>
    }
    assert.equal(parsedAlias.totalMatched, 1)
    assert.equal(parsedAlias.offset, 0)
    assert.equal(parsedAlias.nodes.length, 1)
    assert.equal(parsedAlias.nodes[0]!.id, IMGA_ID)
    assert.equal(parsedAlias.nodes[0]!.config.prompt, longPrompt, 'config must be 100% untruncated')
    assert.equal(parsedAlias.nodes[0]!.takesCount, 6, 'must return all 6 takes without 4-take cap')
    assert.equal(parsedAlias.nodes[0]!.takes.length, 6)
    assert.equal(parsedAlias.nodes[0]!.incomingEdges.length, 1)
    assert.equal(parsedAlias.nodes[0]!.outgoingEdges.length, 1)

    // 2. Drill-down by query matching deep tail inside >1500-char config
    const byQuery = await executeDirectorTool(
      { tool: 'inspect_workspace', args: { query: longConfigTail } },
      { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID },
    )
    assert.equal(byQuery.ok, true)
    const parsedQuery = JSON.parse(byQuery.detail!) as { totalMatched: number; nodes: Array<{ id: string }> }
    assert.equal(parsedQuery.totalMatched, 1)
    assert.equal(parsedQuery.nodes[0]!.id, IMGA_ID)

    // 3. Drill-down by kind + offset/limit pagination
    const byKindPage = await executeDirectorTool(
      { tool: 'inspect_workspace', args: { kind: 'gen_image', offset: 1, limit: 1 } },
      { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID },
    )
    assert.equal(byKindPage.ok, true)
    const parsedPage = JSON.parse(byKindPage.detail!) as {
      totalMatched: number
      offset: number
      limit: number
      hasMore: boolean
      nodes: Array<{ id: string }>
    }
    assert.equal(parsedPage.totalMatched, 2)
    assert.equal(parsedPage.offset, 1)
    assert.equal(parsedPage.limit, 1)
    assert.equal(parsedPage.hasMore, false)
    assert.equal(parsedPage.nodes.length, 1)

    // 4. update_node_params & apply_workflow_patch seamlessly resolve nK aliases
    // A valid alias does not make an unsupported aspect valid; the old runner silently
    // changed 21:9 to the project aspect. Verify rejection, then a real supported edit.
    const unsupported = await executeDirectorTool(
      { tool: 'update_node_params', args: { nodeId: imgaAlias, aspect: '21:9' } },
      { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, aliasToId: aliases.aliasToId },
    )
    assert.equal(unsupported.ok, false)
    assert.match(unsupported.summary, /画幅/)
    const updated = await executeDirectorTool(
      { tool: 'update_node_params', args: { nodeId: imgaAlias, aspect: '9:16' } },
      { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, aliasToId: aliases.aliasToId },
    )
    assert.equal(updated.ok, true)
    assert.equal(db.nodes.get(IMGA_ID)?.config.aspect, '9:16')

    const deleted = await executeDirectorTool(
      { tool: 'apply_workflow_patch', args: { deleteNodeIds: [imgbAlias] } },
      { pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, aliasToId: aliases.aliasToId },
    )
    assert.equal(deleted.ok, true)
    assert.equal(db.nodes.has(IMGB_ID), false, 'deleteNodeIds must resolve nK short alias to real UUID')
  })

  it('OCV5-1559 (d): streamStudioDirector runs a full 80-node (>100k chars) canvas losslessly via real makeGrokRunner with 256k contextWindow and separated system/prompt', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const makeId = (i: number) => `ffffffff-0000-4000-8000-${String(i + 1).padStart(12, '0')}`
    const lastTailMarker = 'LARGE_CANVAS_80TH_NODE_LOSSLESS_TAIL'

    await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: Array.from({ length: 80 }, (_, i) => ({
        id: makeId(i),
        kind: i === 0 ? ('source_prompt' as const) : ('gen_image' as const),
        label: `大画布分镜 ${i + 1}`,
        position: { x: (i % 10) * 320, y: Math.floor(i / 10) * 240 },
        config: {
          prompt: `${`第 ${i + 1} 镜电影级光影构图、镜头调度与连贯性参考：`.repeat(55)}${i === 79 ? lastTailMarker : ''}`,
        },
      })),
      upsertEdges: Array.from({ length: 79 }, (_, i) => ({
        sourceNodeId: makeId(i),
        sourcePort: i === 0 ? 'text' : 'image',
        targetNodeId: makeId(i + 1),
        targetPort: i === 0 ? 'text' : 'image',
      })),
    })

    const modelId = STUDIO_CODEX_DIRECTOR
    const snapshot = new ModelCatalogSnapshot({
      entries: [
        {
          entryId: 1,
          modelId,
          engine: 'codex',
          providerId: 'codex',
          upstreamModelId: null,
          contextWindow: 256_000,
          state: 'active',
          lockVersion: 1,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ['xhigh'], codexModelDefault: 'xhigh' },
            ccb: { capabilityZero: false, supportsThinking: false },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
        },
      ],
      aliases: new Map(),
      pricing: new Map([
        [
          modelId,
          {
            modelId,
            displayName: 'Astra',
            inputPerMtok: 250n,
            outputPerMtok: 1500n,
            cacheReadPerMtok: 25n,
            cacheWritePerMtok: 0n,
            multiplier: '1.000',
            visibility: 'public',
            sortOrder: 0,
            defaultEffort: 'xhigh',
          },
        ],
      ]),
      securityEpoch: 1n,
    })

    let seenSystem = ''
    let seenPrompt = ''
    const realRunner = makeGrokRunner({
      getPool: () => db.pool,
      preCheckRedis: new InMemoryPreCheckRedis(),
      pricing: new PricingCache(),
      catalog: { assertFresh: async () => snapshot },
      loadUserModelAuthz: async () => PUBLIC_VISION_AUTHZ,
      hasCodexDirectorAccount: async () => true,
      preCheckWithCostFn: (async (_r: unknown, input: { maxCost: bigint; userId: bigint; requestId: string }) => ({
        maxCost: input.maxCost,
        balance: 10_000n,
        capped: false,
        originalMaxCost: input.maxCost,
        reservation: { userId: String(input.userId), requestId: input.requestId },
      })) as any,
      startInflightJournalFn: (async () => true) as any,
      settleDurableCodexBillingFn: (async () => 'committed') as any,
      abortInflightJournalFn: (async () => true) as any,
      releasePreCheckFn: (async () => {}) as any,
      runCodexDirector: async (inp) => {
        seenSystem = inp.system ?? ''
        seenPrompt = inp.prompt
        const reply = '已完成 80 镜大画布的无损审查。'
        await inp.onDelta?.(reply)
        return {
          text: reply,
          usage: {
            input_tokens: 45_000,
            output_tokens: 60,
            reasoning_output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }
      },
    })

    const sse = makeFakeSseResponse()
    await streamStudioDirector({
      res: sse.res,
      pool: db.pool,
      store,
      providers: makeFakeRegistry([makeFakeImageProvider('gpt-image')]),
      grok: realRunner,
      catalog: { assertFresh: async () => snapshot },
      userId: USER_ID,
      projectId: PROJECT_ID,
      model: modelId,
      text: '完整审阅 80 镜大画布的连贯性',
    })

    assert.equal(seenSystem, buildDirectorSystemPrompt(), 'must send static director protocol via system channel')
    assert.ok(seenPrompt.length > 100_000, `expected >100k-char lossless prompt past legacy 64k cap, got ${seenPrompt.length}`)
    assert.ok(seenSystem.length + seenPrompt.length <= masterMaxPromptCharsForContextWindow(256_000))
    assert.ok(seenPrompt.includes(lastTailMarker), 'must deliver 80th node full prompt losslessly to real makeGrokRunner')
    assert.ok(seenPrompt.includes('- n79.image -> n80.image'), 'must include compressed edge aliases')
    const frames = sse.parseEvents()
    const done = frames.at(-1)
    assert.equal(done?.event, 'turn_done')
    assert.equal(done?.data.status, 'done')
    assert.equal(done?.data.error, undefined)
  })

  it('OCV5-1564/OCV5-1601: DAG runCreativeNode enforces wallet balance pre-check without project budget cap, fixed-credit settlement, and 0-debit release on failure', async () => {
    const emptyProviders = makeFakeRegistry([])
    const ttsId = 'ffffffff-0001-4000-8000-000000000001'
    const musicId = 'ffffffff-0002-4000-8000-000000000002'

    // 1. Insufficient balance (< 10 credits) -> ERR_INSUFFICIENT_CREDITS before upstream creative.run & reserveAudio
    {
      const db = createMemoryWorkflowDb({ userCredits: 5n })
      const store = new StudioWorkflowStore(db.pool)
      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: ttsId, kind: 'gen_tts', label: '配音', position: { x: 0, y: 0 }, config: { text: '穷人配音', channel: 'gemini' } },
        ],
        upsertEdges: [],
      })
      let runCalls = 0
      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        providers: emptyProviders,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: ttsId,
      })
      const task = db.leaseTask(runRes.taskIds[0]!)
      await assert.rejects(
        executeWorkflowNodeTask(
          {
            pool: db.pool,
            providers: emptyProviders,
            blobs: db.blobStore,
            creative: {
              allowed: () => true,
              capabilities: () => ({ sharedAudio: true, audioReady: true, engine: false, edge: true, sfx: false, upscale: false }),
              run: async () => {
                runCalls++
                return { bytes: Buffer.from('wav'), mime: 'audio/wav', durationMs: 1000 }
              },
            },
            systemVoices: async () => [],
          },
          task,
          new AbortController().signal,
        ),
        { code: 'ERR_INSUFFICIENT_CREDITS', retryable: false },
      )
      assert.equal(runCalls, 0, 'must not call upstream creative.run when balance is insufficient')
      assert.equal(db.audioUsage.mine, 0, 'must not burn sharedAudio quota when balance is insufficient')
      assert.equal(db.project.reserved_credits, 0n)
      assert.equal(db.wallet.credits, 5n)
    }

    // 2. OCV5-1601: low project budget_credits (< 20n price) no longer blocks when real wallet has balance;
    //    runs upstream, debits wallet, books spent_credits and releases reserved_credits.
    {
      const db = createMemoryWorkflowDb({ userCredits: 500n, budgetCredits: 15n })
      const store = new StudioWorkflowStore(db.pool)
      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: musicId, kind: 'gen_music', label: '配乐', position: { x: 0, y: 0 }, config: { prompt: '雨夜钢琴', channel: 'flow-music' } },
        ],
        upsertEdges: [],
      })
      let runCalls = 0
      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        providers: emptyProviders,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: musicId,
      })
      const task = db.leaseTask(runRes.taskIds[0]!)
      await executeWorkflowNodeTask(
        {
          pool: db.pool,
          providers: emptyProviders,
          blobs: db.blobStore,
          creative: {
            allowed: () => true,
            capabilities: () => ({
              sharedAudio: true,
              audioReady: true,
              subscriptionMusic: true,
              engine: false,
              edge: true,
              sfx: false,
              upscale: false,
            }),
            run: async () => {
              runCalls++
              return { bytes: Buffer.from('mp3'), mime: 'audio/mpeg', durationMs: 30000 }
            },
          },
          systemVoices: async () => [],
        },
        task,
        new AbortController().signal,
      )
      assert.equal(runCalls, 1)
      assert.equal(db.wallet.credits, 480n)
      assert.equal(db.project.spent_credits, 20n)
      assert.equal(db.project.reserved_credits, 0n)
    }

    // 3. Successful gen_tts (10n) debits wallet, records studio_charges, and books project spent_credits;
    //    Failed gen_music (20n) via failWorkflowNodeTask releases reservation with 0 debit.
    {
      const db = createMemoryWorkflowDb({ userCredits: 50n })
      const store = new StudioWorkflowStore(db.pool)
      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: ttsId, kind: 'gen_tts', label: '配音', position: { x: 0, y: 0 }, config: { text: '测试收费配音', channel: 'gemini' } },
          { id: musicId, kind: 'gen_music', label: '配乐', position: { x: 200, y: 0 }, config: { prompt: '失败配乐', channel: 'flow-music' } },
        ],
        upsertEdges: [],
      })
      const deps: ExecuteDeps = {
        pool: db.pool,
        providers: emptyProviders,
        blobs: db.blobStore,
        creative: {
          allowed: () => true,
          capabilities: () => ({
            sharedAudio: true,
            audioReady: true,
            subscriptionMusic: true,
            engine: false,
            edge: true,
            sfx: false,
            upscale: false,
          }),
          run: async (_uid, job) => {
            if (job.kind === 'music') throw new Error('UPSTREAM_MUSIC_BOOM')
            return { bytes: Buffer.from('wav'), mime: 'audio/wav', durationMs: 1500 }
          },
        },
        systemVoices: async () => [],
      }

      const okRun = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        providers: emptyProviders,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: ttsId,
      })
      const okTask = db.leaseTask(okRun.taskIds[0]!)
      await executeWorkflowNodeTask(deps, okTask, new AbortController().signal)
      assert.equal(db.wallet.credits, 40n)
      assert.equal(db.project.spent_credits, 10n)
      assert.equal(db.project.reserved_credits, 0n)
      assert.equal(db.charges.size, 1)

      const failRun = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        providers: emptyProviders,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: musicId,
      })
      const failTask = db.leaseTask(failRun.taskIds[0]!)
      let caught: unknown
      try {
        await executeWorkflowNodeTask(deps, failTask, new AbortController().signal)
      } catch (err) {
        caught = err
      }
      assert.ok(caught instanceof Error && caught.message === 'UPSTREAM_MUSIC_BOOM')
      assert.equal(db.project.reserved_credits, 20n, 'reserved before failure cleanup')
      await failWorkflowNodeTask(deps, failTask, caught)
      assert.equal(db.project.reserved_credits, 0n, 'reservation released on failure')
      assert.equal(db.wallet.credits, 40n, '0 debit on failure')
      assert.equal(db.project.spent_credits, 10n)
      assert.equal(db.charges.size, 1)
    }
  })
})

describe('OCV5-1604 Media Studio compose_cut engine upgrades', () => {
  it('OCV5-1604 (1): multi-segment gen_tts aligns 1:1 with shot starts or packs sequentially, orders scrambled audio/cues, and auto-offsets merged proc_stt subtitles', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-cut-multi-tts-'))
    try {
      const vidPath = join(tmp, 'clip.mp4')
      const audPath = join(tmp, 'voice.mp3')
      await writeFile(vidPath, Buffer.from('00000018ftypmp42'))
      await writeFile(audPath, Buffer.from('ID3mockaudio'))
      const vSha = '1'.repeat(64)
      const a1Sha = '2'.repeat(64)
      const a2Sha = '3'.repeat(64)
      const a3Sha = '4'.repeat(64)
      const mSha = '5'.repeat(64)

      // Part A: 3 shots + 3 gen_tts + 1 gen_music + 3 proc_stt (scrambled edge order -> 1:1 shot alignment)
      {
        const db = createMemoryWorkflowDb()
        const store = new StudioWorkflowStore(db.pool)
        const v1 = '44444444-0001-4000-8000-000000000001'
        const v2 = '44444444-0002-4000-8000-000000000002'
        const v3 = '44444444-0003-4000-8000-000000000003'
        const tts1 = '44444444-0011-4000-8000-000000000011'
        const tts2 = '44444444-0012-4000-8000-000000000012'
        const tts3 = '44444444-0013-4000-8000-000000000013'
        const bgm = '44444444-0019-4000-8000-000000000019'
        const stt1 = '44444444-0021-4000-8000-000000000021'
        const stt2 = '44444444-0022-4000-8000-000000000022'
        const stt3 = '44444444-0023-4000-8000-000000000023'
        const cutId = '44444444-0099-4000-8000-000000000099'

        await store.patchGraph(USER_ID, PROJECT_ID, {
          upsertNodes: [
            { id: v1, kind: 'gen_video', label: '镜1 视频', position: { x: 0, y: 0 }, config: {} },
            { id: v2, kind: 'gen_video', label: '镜2 视频', position: { x: 0, y: 300 }, config: {} },
            { id: v3, kind: 'gen_video', label: '镜3 视频', position: { x: 0, y: 600 }, config: {} },
            { id: tts1, kind: 'gen_tts', label: '配音1', position: { x: 200, y: 0 }, config: { text: '一' } },
            { id: tts2, kind: 'gen_tts', label: '配音2', position: { x: 200, y: 300 }, config: { text: '二' } },
            { id: tts3, kind: 'gen_tts', label: '配音3', position: { x: 200, y: 600 }, config: { text: '三' } },
            { id: bgm, kind: 'gen_music', label: '氛围配乐', position: { x: 200, y: 900 }, config: { prompt: '钢琴' } },
            { id: stt1, kind: 'proc_stt', label: '字幕1', position: { x: 400, y: 0 }, config: {} },
            { id: stt2, kind: 'proc_stt', label: '字幕2', position: { x: 400, y: 300 }, config: {} },
            { id: stt3, kind: 'proc_stt', label: '字幕3', position: { x: 400, y: 600 }, config: {} },
            { id: cutId, kind: 'compose_cut', label: '成片合成', position: { x: 700, y: 300 }, config: { resolution: '1080p', subtitles: 'burn' } },
          ],
          upsertEdges: [
            { sourceNodeId: v1, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: v2, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: v3, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            // Intentionally scramble audio and cues edge order to verify orderCompositionEdges + multiple cues
            { sourceNodeId: tts3, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
            { sourceNodeId: bgm, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
            { sourceNodeId: tts1, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
            { sourceNodeId: tts2, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
            { sourceNodeId: tts1, sourcePort: 'audio', targetNodeId: stt1, targetPort: 'audio' },
            { sourceNodeId: tts2, sourcePort: 'audio', targetNodeId: stt2, targetPort: 'audio' },
            { sourceNodeId: tts3, sourcePort: 'audio', targetNodeId: stt3, targetPort: 'audio' },
            { sourceNodeId: stt2, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
            { sourceNodeId: stt3, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
            { sourceNodeId: stt1, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
          ],
        })

        // Verify compose_cut.cues accepts multiple incoming edges without overwriting earlier ones
        const cuesEdges = [...db.edges.values()].filter((e) => e.target_node_id === cutId && e.target_port === 'cues')
        assert.equal(cuesEdges.length, 3, 'compose_cut.cues must allow multiple proc_stt edges')

        for (const id of [v1, v2, v3]) {
          const row = db.nodes.get(id)!
          row.status = 'succeeded'
          row.output_data = { mediaKind: 'video', blobSha: vSha, mime: 'video/mp4', durationMs: 5000 }
        }
        const seedAudio = (id: string, blobSha: string, durationMs: number) => {
          const row = db.nodes.get(id)!
          row.status = 'succeeded'
          row.output_data = { mediaKind: 'audio', blobSha, mime: 'audio/mpeg', durationMs }
        }
        seedAudio(tts1, a1Sha, 3200)
        seedAudio(tts2, a2Sha, 4800)
        seedAudio(tts3, a3Sha, 3000)
        seedAudio(bgm, mSha, 30000)

        const seedStt = (id: string, cues: Array<{ startSec: number; endSec: number; text: string }>) => {
          const row = db.nodes.get(id)!
          row.status = 'succeeded'
          row.output_data = { mediaKind: 'cues', cues }
        }
        seedStt(stt1, [{ startSec: 0, endSec: 3.1, text: '第一镜旁白。' }])
        seedStt(stt2, [{ startSec: 0, endSec: 4.7, text: '第二镜旁白。' }])
        seedStt(stt3, [{ startSec: 0, endSec: 2.9, text: '第三镜旁白。' }])

        let seenSpec: ComposeSpec | null = null
        let seenAss = ''
        const fakeCompose: ComposeRunnerLike = {
          configured: () => true,
          prepare: async (jobId) => {
            const inDir = join(tmp, `a-${jobId}`, 'in')
            const outDir = join(tmp, `a-${jobId}`, 'out')
            await mkdir(inDir, { recursive: true })
            await mkdir(outDir, { recursive: true })
            return { inDir, outDir }
          },
          run: async (jobId, op) => {
            if (op.op === 'compose') {
              seenSpec = op.spec
              seenAss = await readFile(join(tmp, `a-${jobId}`, 'in', 'subs.ass'), 'utf8')
              const finalPath = join(tmp, `a-${jobId}`, 'out', 'final.mp4')
              await writeFile(finalPath, Buffer.from('00000018ftypmp42'))
              return { outputs: [{ name: 'final.mp4', path: finalPath, bytes: 16 }] }
            }
            return {
              outputs: [],
              stdoutJson: { format: { duration: '14.3' }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] },
            }
          },
          cleanup: async () => {},
        }

        const runRes = await enqueueWorkflowRun({
          pool: db.pool,
          store,
          userId: USER_ID,
          projectId: PROJECT_ID,
          mode: 'single',
          nodeId: cutId,
        })
        await executeWorkflowNodeTask(
          {
            pool: db.pool,
            providers: makeFakeRegistry([]),
            blobs: {
              ...db.blobStore,
              open: async (_u: bigint, sha: string) =>
                sha === vSha
                  ? { path: vidPath, bytes: 16, mime: 'video/mp4', sha }
                  : { path: audPath, bytes: 12, mime: 'audio/mpeg', sha },
            } as unknown as StudioBlobStore,
            compose: fakeCompose,
            systemVoices: async () => [],
          },
          db.leaseTask(runRes.taskIds[0]!),
          new AbortController().signal,
        )

        assert.ok(seenSpec)
        const spec = seenSpec as ComposeSpec
        // 3 independent 5s clips with 0.35s fade -> clipStartSec = [0, 4.65, 9.3]
        // Voice starts: k=0 -> 0.15 (end 3.35); k=1 -> max(4.8, 3.55) = 4.8 (end 9.6); k=2 -> max(9.45, 9.8) = 9.8
        assert.deepEqual(
          spec.voice?.map((v) => v.startSec),
          [0.15, 4.8, 9.8],
        )
        assert.ok(spec.music, 'BGM should be separated into music track')
        assert.equal(spec.music?.duckDb, 12)
        const dialogues = seenAss.split('\n').filter((l) => l.startsWith('Dialogue:'))
        assert.equal(dialogues.length, 3)
        assert.match(dialogues[0]!, /0:00:00\.15,0:00:03\.25,.*第一镜旁白。/)
        assert.match(dialogues[1]!, /0:00:04\.80,0:00:09\.50,.*第二镜旁白。/)
        assert.match(dialogues[2]!, /0:00:09\.80,0:00:12\.70,.*第三镜旁白。/)
      }

      // Part B: 3 shots + 2 gen_tts -> sequential packing (0, prevEnd + 0.25) + stt2 auto-offset
      {
        const db = createMemoryWorkflowDb()
        const store = new StudioWorkflowStore(db.pool)
        const v1 = '55555555-0001-4000-8000-000000000001'
        const v2 = '55555555-0002-4000-8000-000000000002'
        const v3 = '55555555-0003-4000-8000-000000000003'
        const tts1 = '55555555-0011-4000-8000-000000000011'
        const tts2 = '55555555-0012-4000-8000-000000000012'
        const stt1 = '55555555-0021-4000-8000-000000000021'
        const stt2 = '55555555-0022-4000-8000-000000000022'
        const cutId = '55555555-0099-4000-8000-000000000099'

        await store.patchGraph(USER_ID, PROJECT_ID, {
          upsertNodes: [
            { id: v1, kind: 'gen_video', label: 'S01 视频', position: { x: 0, y: 0 }, config: {} },
            { id: v2, kind: 'gen_video', label: 'S02 视频', position: { x: 0, y: 200 }, config: {} },
            { id: v3, kind: 'gen_video', label: 'S03 视频', position: { x: 0, y: 400 }, config: {} },
            { id: tts1, kind: 'gen_tts', label: 'S01 配音', position: { x: 200, y: 0 }, config: { text: '上' } },
            { id: tts2, kind: 'gen_tts', label: 'S02 配音', position: { x: 200, y: 200 }, config: { text: '下' } },
            { id: stt1, kind: 'proc_stt', label: 'S01 字幕', position: { x: 400, y: 0 }, config: {} },
            { id: stt2, kind: 'proc_stt', label: 'S02 字幕', position: { x: 400, y: 200 }, config: {} },
            { id: cutId, kind: 'compose_cut', label: '成片合成', position: { x: 700, y: 200 }, config: { resolution: '1080p', subtitles: 'burn' } },
          ],
          upsertEdges: [
            { sourceNodeId: v1, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: v2, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: v3, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: tts2, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
            { sourceNodeId: tts1, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
            { sourceNodeId: tts1, sourcePort: 'audio', targetNodeId: stt1, targetPort: 'audio' },
            { sourceNodeId: tts2, sourcePort: 'audio', targetNodeId: stt2, targetPort: 'audio' },
            { sourceNodeId: stt2, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
            { sourceNodeId: stt1, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
          ],
        })

        for (const id of [v1, v2, v3]) {
          const row = db.nodes.get(id)!
          row.status = 'succeeded'
          row.output_data = { mediaKind: 'video', blobSha: vSha, mime: 'video/mp4', durationMs: 5000 }
        }
        db.nodes.get(tts1)!.status = 'succeeded'
        db.nodes.get(tts1)!.output_data = { mediaKind: 'audio', blobSha: a1Sha, mime: 'audio/mpeg', durationMs: 4500 }
        db.nodes.get(tts2)!.status = 'succeeded'
        db.nodes.get(tts2)!.output_data = { mediaKind: 'audio', blobSha: a2Sha, mime: 'audio/mpeg', durationMs: 3000 }
        db.nodes.get(stt1)!.status = 'succeeded'
        db.nodes.get(stt1)!.output_data = { mediaKind: 'cues', cues: [{ startSec: 0, endSec: 4.4, text: '上段解说。' }] }
        db.nodes.get(stt2)!.status = 'succeeded'
        db.nodes.get(stt2)!.output_data = { mediaKind: 'cues', cues: [{ startSec: 0, endSec: 2.8, text: '下段解说。' }] }

        let seenSpec: ComposeSpec | null = null
        let seenAss = ''
        const fakeCompose: ComposeRunnerLike = {
          configured: () => true,
          prepare: async (jobId) => {
            const inDir = join(tmp, `b-${jobId}`, 'in')
            const outDir = join(tmp, `b-${jobId}`, 'out')
            await mkdir(inDir, { recursive: true })
            await mkdir(outDir, { recursive: true })
            return { inDir, outDir }
          },
          run: async (jobId, op) => {
            if (op.op === 'compose') {
              seenSpec = op.spec
              seenAss = await readFile(join(tmp, `b-${jobId}`, 'in', 'subs.ass'), 'utf8')
              const finalPath = join(tmp, `b-${jobId}`, 'out', 'final.mp4')
              await writeFile(finalPath, Buffer.from('00000018ftypmp42'))
              return { outputs: [{ name: 'final.mp4', path: finalPath, bytes: 16 }] }
            }
            return {
              outputs: [],
              stdoutJson: { format: { duration: '14.3' }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] },
            }
          },
          cleanup: async () => {},
        }

        const runRes = await enqueueWorkflowRun({
          pool: db.pool,
          store,
          userId: USER_ID,
          projectId: PROJECT_ID,
          mode: 'single',
          nodeId: cutId,
        })
        await executeWorkflowNodeTask(
          {
            pool: db.pool,
            providers: makeFakeRegistry([]),
            blobs: {
              ...db.blobStore,
              open: async (_u: bigint, sha: string) =>
                sha === vSha
                  ? { path: vidPath, bytes: 16, mime: 'video/mp4', sha }
                  : { path: audPath, bytes: 12, mime: 'audio/mpeg', sha },
            } as unknown as StudioBlobStore,
            compose: fakeCompose,
            systemVoices: async () => [],
          },
          db.leaseTask(runRes.taskIds[0]!),
          new AbortController().signal,
        )

        assert.ok(seenSpec)
        const spec = seenSpec as ComposeSpec
        assert.deepEqual(
          spec.voice?.map((v) => v.startSec),
          [0, 4.75],
        )
        const dialogues = seenAss.split('\n').filter((l) => l.startsWith('Dialogue:'))
        assert.equal(dialogues.length, 2)
        assert.match(dialogues[0]!, /0:00:00\.00,0:00:04\.40,.*上段解说。/)
        assert.match(dialogues[1]!, /0:00:04\.75,0:00:07\.55,.*下段解说。/)
      }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1604 (2): compose_cut splits 251+ char single subtitle cue into short cues without 200-char truncation', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-cut-long-cue-'))
    try {
      const vidPath = join(tmp, 'clip.mp4')
      await writeFile(vidPath, Buffer.from('00000018ftypmp42'))
      const vSha = '7'.repeat(64)
      const tailSentinel = '终章尾字完结。'
      const sentences = Array.from(
        { length: 18 },
        (_, i) => `第${String(i + 1).padStart(2, '0')}段科普镜头展示宇宙演化。`,
      )
      const longText = sentences.join('') + tailSentinel
      assert.ok(longText.length >= 251, `expected >= 251 chars, got ${longText.length}`)

      const db = createMemoryWorkflowDb()
      const store = new StudioWorkflowStore(db.pool)
      const v1 = '66666666-0001-4000-8000-000000000001'
      const sttId = '66666666-0002-4000-8000-000000000002'
      const cutId = '66666666-0003-4000-8000-000000000003'

      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: v1, kind: 'gen_video', label: '长镜头', position: { x: 0, y: 0 }, config: {} },
          { id: sttId, kind: 'proc_stt', label: '字幕识别', position: { x: 200, y: 0 }, config: {} },
          { id: cutId, kind: 'compose_cut', label: '成片合成', position: { x: 400, y: 0 }, config: { resolution: '1080p', subtitles: 'burn' } },
        ],
        upsertEdges: [
          { sourceNodeId: v1, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
          { sourceNodeId: sttId, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
        ],
      })
      db.nodes.get(v1)!.status = 'succeeded'
      db.nodes.get(v1)!.output_data = { mediaKind: 'video', blobSha: vSha, mime: 'video/mp4', durationMs: 60000 }
      db.nodes.get(sttId)!.status = 'succeeded'
      db.nodes.get(sttId)!.output_data = {
        mediaKind: 'cues',
        cues: [{ startSec: 0, endSec: 58, text: longText }],
      }

      let seenAss = ''
      const fakeCompose: ComposeRunnerLike = {
        configured: () => true,
        prepare: async (jobId) => {
          const inDir = join(tmp, jobId, 'in')
          const outDir = join(tmp, jobId, 'out')
          await mkdir(inDir, { recursive: true })
          await mkdir(outDir, { recursive: true })
          return { inDir, outDir }
        },
        run: async (jobId, op) => {
          if (op.op === 'compose') {
            seenAss = await readFile(join(tmp, jobId, 'in', 'subs.ass'), 'utf8')
            const finalPath = join(tmp, jobId, 'out', 'final.mp4')
            await writeFile(finalPath, Buffer.from('00000018ftypmp42'))
            return { outputs: [{ name: 'final.mp4', path: finalPath, bytes: 16 }] }
          }
          return {
            outputs: [],
            stdoutJson: { format: { duration: '60' }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] },
          }
        },
        cleanup: async () => {},
      }

      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: cutId,
      })
      await executeWorkflowNodeTask(
        {
          pool: db.pool,
          providers: makeFakeRegistry([]),
          blobs: {
            ...db.blobStore,
            open: async (_u: bigint, sha: string) => ({ path: vidPath, bytes: 16, mime: 'video/mp4', sha }),
          } as unknown as StudioBlobStore,
          compose: fakeCompose,
          systemVoices: async () => [],
        },
        db.leaseTask(runRes.taskIds[0]!),
        new AbortController().signal,
      )

      const dialogues = seenAss.split('\n').filter((l) => l.startsWith('Dialogue:'))
      assert.ok(dialogues.length >= 15, `expected long cue split into >=15 short dialogues, got ${dialogues.length}`)
      const texts = dialogues.map((line) => line.split(',,').at(-1) ?? '')
      for (const t of texts) {
        assert.ok(t.length <= 24, `expected short subtitle phrase, got length ${t.length}: ${t}`)
      }
      assert.ok(
        texts.join('').includes(tailSentinel),
        'splitting before toAss must preserve tail beyond 200-char MAX_CUE_CHARS',
      )
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1604 (3): compose_cut auto-detects proc_extract_frame relay (through qa_inspect) for 0.08s seam trim + cut seam while auto-fading independent cuts', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-cut-relay-'))
    try {
      const vidPath = join(tmp, 'clip.mp4')
      await writeFile(vidPath, Buffer.from('00000018ftypmp42'))
      const v1Sha = '8'.repeat(64)
      const v2Sha = '9'.repeat(64)
      const v3Sha = 'a'.repeat(64)

      const db = createMemoryWorkflowDb()
      const store = new StudioWorkflowStore(db.pool)
      const v1 = '77777777-0001-4000-8000-000000000001'
      const qa1 = '77777777-0002-4000-8000-000000000002'
      const ext = '77777777-0003-4000-8000-000000000003'
      const v2 = '77777777-0004-4000-8000-000000000004'
      const v3 = '77777777-0005-4000-8000-000000000005'
      const cutId = '77777777-0006-4000-8000-000000000006'

      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: v1, kind: 'gen_video', label: '镜头1', position: { x: 0, y: 0 }, config: {} },
          { id: qa1, kind: 'qa_inspect', label: '质检1', position: { x: 200, y: 0 }, config: {} },
          { id: ext, kind: 'proc_extract_frame', label: '抽尾帧', position: { x: 200, y: 180 }, config: { position: 'last' } },
          { id: v2, kind: 'gen_video', label: '镜头2接力', position: { x: 400, y: 180 }, config: {} },
          { id: v3, kind: 'gen_video', label: '镜头3独立', position: { x: 400, y: 360 }, config: {} },
          { id: cutId, kind: 'compose_cut', label: '成片合成', position: { x: 700, y: 180 }, config: { resolution: '1080p', subtitles: 'none' } },
        ],
        upsertEdges: [
          { sourceNodeId: v1, sourcePort: 'video', targetNodeId: qa1, targetPort: 'video' },
          { sourceNodeId: qa1, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
          { sourceNodeId: v1, sourcePort: 'video', targetNodeId: ext, targetPort: 'video' },
          { sourceNodeId: ext, sourcePort: 'image', targetNodeId: v2, targetPort: 'image' },
          { sourceNodeId: v2, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
          { sourceNodeId: v3, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
        ],
      })

      for (const [id, sha] of [
        [v1, v1Sha],
        [qa1, v1Sha],
        [v2, v2Sha],
        [v3, v3Sha],
      ] as const) {
        const row = db.nodes.get(id)!
        row.status = 'succeeded'
        row.output_data = { mediaKind: 'video', blobSha: sha, mime: 'video/mp4', durationMs: 5000 }
      }
      db.nodes.get(ext)!.status = 'succeeded'
      db.nodes.get(ext)!.output_data = { mediaKind: 'image', blobSha: 'b'.repeat(64), mime: 'image/png' }

      let seenSpec: ComposeSpec | null = null
      const fakeCompose: ComposeRunnerLike = {
        configured: () => true,
        prepare: async (jobId) => {
          const inDir = join(tmp, jobId, 'in')
          const outDir = join(tmp, jobId, 'out')
          await mkdir(inDir, { recursive: true })
          await mkdir(outDir, { recursive: true })
          return { inDir, outDir }
        },
        run: async (jobId, op) => {
          if (op.op === 'compose') {
            seenSpec = op.spec
            const finalPath = join(tmp, jobId, 'out', 'final.mp4')
            await writeFile(finalPath, Buffer.from('00000018ftypmp42'))
            return { outputs: [{ name: 'final.mp4', path: finalPath, bytes: 16 }] }
          }
          return {
            outputs: [],
            stdoutJson: { format: { duration: '14.57' }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] },
          }
        },
        cleanup: async () => {},
      }

      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: cutId,
      })
      await executeWorkflowNodeTask(
        {
          pool: db.pool,
          providers: makeFakeRegistry([]),
          blobs: {
            ...db.blobStore,
            open: async (_u: bigint, sha: string) => ({ path: vidPath, bytes: 16, mime: 'video/mp4', sha }),
          } as unknown as StudioBlobStore,
          compose: fakeCompose,
          systemVoices: async () => [],
        },
        db.leaseTask(runRes.taskIds[0]!),
        new AbortController().signal,
      )

      assert.ok(seenSpec)
      const spec = seenSpec as ComposeSpec
      assert.equal(spec.clips[0]?.inSec, 0)
      assert.equal(spec.clips[1]?.inSec, 0.08, 'relay clip must auto-trim 0.08s')
      assert.equal(spec.clips[1]?.seam, 'cut', 'relay seam must hard-cut')
      assert.equal(spec.clips[2]?.inSec, 0, 'independent clip must not be seam-trimmed')
      assert.equal(spec.clips[2]?.seam, 'fade', 'independent seam must auto-fade')
      assert.deepEqual(spec.transitions, { kind: 'fade', durSec: 0.35 })
      assert.equal(db.nodes.get(cutId)?.output_data?.durationMs, 14570)
      assert.equal(db.nodes.get(cutId)?.output_data?.seamTrimSec, 0.08)

      const built = buildCommand({ op: 'compose', spec })
      const graph = built.argv[built.argv.indexOf('-filter_complex') + 1]!
      assert.match(graph, /\[v0\]\[v1\]concat=n=2:v=1:a=0,fps=24\[x1\]/)
      assert.match(graph, /\[x1\]\[v2\]xfade=transition=fade:duration=0\.35:offset=9\.57\[vcat\]/)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1604 (4): keepVideoAudio preserves native clip audio via take qa.hasAudio cache and probe fallback, with zero clip probes when disabled', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-cut-native-audio-'))
    try {
      const vidPath = join(tmp, 'clip.mp4')
      await writeFile(vidPath, Buffer.from('00000018ftypmp42'))
      const sha1 = 'c'.repeat(64)
      const sha2 = 'd'.repeat(64)
      const sha3 = 'e'.repeat(64)

      const runCase = async (keepVideoAudio: boolean, clipAudioGainDb?: number) => {
        const db = createMemoryWorkflowDb()
        const store = new StudioWorkflowStore(db.pool)
        const v1 = '88888888-0001-4000-8000-000000000001'
        const v2 = '88888888-0002-4000-8000-000000000002'
        const v3 = '88888888-0003-4000-8000-000000000003'
        const cutId = '88888888-0004-4000-8000-000000000004'
        const take1 = '88888888-1001-4000-8000-000000000001'

        await store.patchGraph(USER_ID, PROJECT_ID, {
          upsertNodes: [
            { id: v1, kind: 'gen_video', label: '有声镜头1', position: { x: 0, y: 0 }, config: {} },
            { id: v2, kind: 'gen_video', label: '静音镜头2', position: { x: 0, y: 200 }, config: {} },
            { id: v3, kind: 'gen_video', label: '探测有声镜头3', position: { x: 0, y: 400 }, config: {} },
            {
              id: cutId,
              kind: 'compose_cut',
              label: '成片合成',
              position: { x: 400, y: 200 },
              config: {
                resolution: '1080p',
                subtitles: 'none',
                transition: 'cut',
                keepVideoAudio,
                ...(clipAudioGainDb !== undefined ? { clipAudioGainDb } : {}),
              },
            },
          ],
          upsertEdges: [
            { sourceNodeId: v1, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: v2, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: v3, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
          ],
        })

        // Seed take meta qa.hasAudio=true for v1 so compose_cut reuses it without probing v0.mp4
        db.blobs.set(sha1, { sha: sha1, mime: 'video/mp4', bytes: Buffer.from('00000018ftypmp42') })
        db.takes.set(take1, {
          id: take1,
          project_id: PROJECT_ID,
          owner_kind: 'bible',
          owner_id: v1,
          version: 1,
          provider: 'flow-video',
          model: 'omni-1.2-flash',
          op: 'video.from_text',
          status: 'succeeded',
          blob_sha: sha1,
          cost_credits: '0',
          provider_ref: null,
          qa: null,
          meta: { durationMs: 5000, qa: { hasAudio: true } },
          error_code: null,
          created_at: new Date(),
        })
        db.nodes.get(v1)!.status = 'succeeded'
        db.nodes.get(v1)!.active_take_id = take1
        db.nodes.get(v1)!.output_data = { mediaKind: 'video', blobSha: sha1, mime: 'video/mp4', durationMs: 5000 }
        db.nodes.get(v2)!.status = 'succeeded'
        db.nodes.get(v2)!.output_data = { mediaKind: 'video', blobSha: sha2, mime: 'video/mp4', durationMs: 5000 }
        db.nodes.get(v3)!.status = 'succeeded'
        db.nodes.get(v3)!.output_data = { mediaKind: 'video', blobSha: sha3, mime: 'video/mp4', durationMs: 5000 }

        const captured: { spec: ComposeSpec | null } = { spec: null }
        const probedFiles: string[] = []
        const fakeCompose: ComposeRunnerLike = {
          configured: () => true,
          prepare: async (jobId) => {
            const inDir = join(tmp, `${keepVideoAudio}-${jobId}`, 'in')
            const outDir = join(tmp, `${keepVideoAudio}-${jobId}`, 'out')
            await mkdir(inDir, { recursive: true })
            await mkdir(outDir, { recursive: true })
            return { inDir, outDir }
          },
          run: async (jobId, op) => {
            if (op.op === 'probe') {
              probedFiles.push(op.file)
              if (op.file === 'v1.mp4') {
                return { outputs: [], stdoutJson: { streams: [{ codec_type: 'video' }] } }
              }
              if (op.file === 'v2.mp4') {
                return {
                  outputs: [],
                  stdoutJson: { streams: [{ codec_type: 'video' }, { codec_type: 'audio' }] },
                }
              }
              return {
                outputs: [],
                stdoutJson: {
                  format: { duration: '15' },
                  streams: [{ codec_type: 'video', width: 1920, height: 1080 }, { codec_type: 'audio' }],
                },
              }
            }
            if (op.op === 'compose') {
              captured.spec = op.spec
              const finalPath = join(tmp, `${keepVideoAudio}-${jobId}`, 'out', 'final.mp4')
              await writeFile(finalPath, Buffer.from('00000018ftypmp42'))
              return { outputs: [{ name: 'final.mp4', path: finalPath, bytes: 16 }] }
            }
            return { outputs: [] }
          },
          cleanup: async () => {},
        }

        const runRes = await enqueueWorkflowRun({
          pool: db.pool,
          store,
          userId: USER_ID,
          projectId: PROJECT_ID,
          mode: 'single',
          nodeId: cutId,
        })
        await executeWorkflowNodeTask(
          {
            pool: db.pool,
            providers: makeFakeRegistry([]),
            blobs: {
              ...db.blobStore,
              open: async (_u: bigint, sha: string) => ({ path: vidPath, bytes: 16, mime: 'video/mp4', sha }),
            } as unknown as StudioBlobStore,
            compose: fakeCompose,
            systemVoices: async () => [],
          },
          db.leaseTask(runRes.taskIds[0]!),
          new AbortController().signal,
        )
        if (!captured.spec) throw new Error('expected compose spec')
        return { spec: captured.spec, probedFiles }
      }

      const enabled = await runCase(true, -16)
      assert.deepEqual(
        enabled.probedFiles,
        ['v1.mp4', 'v2.mp4', 'final.mp4'],
        'v0.mp4 has cached qa.hasAudio so only v1.mp4 and v2.mp4 should be probed',
      )
      assert.equal(enabled.spec.clipAudioGainDb, -16)
      assert.equal(enabled.spec.clips[0]?.hasAudio, true)
      assert.equal(enabled.spec.clips[1]?.hasAudio, undefined)
      assert.equal(enabled.spec.clips[2]?.hasAudio, true)
      const built = buildCommand({ op: 'compose', spec: enabled.spec })
      const graph = built.argv[built.argv.indexOf('-filter_complex') + 1]!
      // OCV5-1606: video inputs [0..2] must never be pulled for audio; dedicated -vn inputs [3], [4] are used instead
      assert.doesNotMatch(graph, /\[0:a:0\]/)
      assert.doesNotMatch(graph, /\[1:a:0\]/)
      assert.doesNotMatch(graph, /\[2:a:0\]/)
      assert.equal(built.argv.filter((a) => a === '-vn').length, 2, 'must emit two dedicated -vn inputs for hasAudio clips')
      const vnInputs: string[] = []
      for (let i = 0; i < built.argv.length; i++) {
        if (built.argv[i] === '-vn') {
          const iIdx = built.argv.indexOf('-i', i)
          if (iIdx >= 0 && built.argv[iIdx + 1]) vnInputs.push(built.argv[iIdx + 1]!)
        }
      }
      assert.deepEqual(vnInputs, ['/work/in/v0.mp4', '/work/in/v2.mp4'])
      assert.match(graph, /\[3:a:0\].*volume=-16dB,adelay=0\|0\[ca0\]/)
      assert.match(graph, /\[4:a:0\].*volume=-16dB,adelay=10000\|10000\[ca1\]/)
      assert.match(
        graph,
        /\[ca0\]\[ca1\]amix=inputs=2:normalize=0:dropout_transition=0,apad=whole_dur=15,atrim=end=15\[clipamb\]/,
      )
      assert.match(graph, /aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo\[aout\]/)

      const disabled = await runCase(false, -16)
      assert.deepEqual(disabled.probedFiles, ['final.mp4'], 'disabled keepVideoAudio must not probe clips')
      assert.equal(disabled.spec.clipAudioGainDb, undefined)
      assert.equal(disabled.spec.clips.some((c) => c.hasAudio), false)

      // OCV5-1659 (P1-3): keepVideoAudio allows clipAudioGainDb up to 0 dB, clamps >0 to 0, and defaults omitted to -18
      const zeroDb = await runCase(true, 0)
      assert.equal(zeroDb.spec.clipAudioGainDb, 0)
      const clampedZero = await runCase(true, 6)
      assert.equal(clampedZero.spec.clipAudioGainDb, 0)
      const defaultDb = await runCase(true)
      assert.equal(defaultDb.spec.clipAudioGainDb, -18)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1606: compose_cut applies per-clip timeline transitions (mixed cut/fade + legacy clip0 fallback) and J/L-cut voice/sfx trim & micro-fades', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-wf-cut-jl-'))
    try {
      const vidPath = join(tmp, 'clip.mp4')
      const audPath = join(tmp, 'aud.mp3')
      await writeFile(vidPath, Buffer.from('00000018ftypmp42'))
      await writeFile(audPath, Buffer.from('ID3dummy'))
      const shaV1 = '1'.repeat(64)
      const shaV2 = '2'.repeat(64)
      const shaV3 = '3'.repeat(64)
      const shaA1 = '4'.repeat(64)
      const shaA2 = '5'.repeat(64)

      const runTimelineCase = async (
        measuredDuration:string,
        timelineClips: Array<Record<string, unknown>>,
        timelineAudio: Array<Record<string, unknown>>,
      ) => {
        const db = createMemoryWorkflowDb()
        const store = new StudioWorkflowStore(db.pool)
        const v1 = '99999999-0001-4000-8000-000000000001'
        const v2 = '99999999-0002-4000-8000-000000000002'
        const v3 = '99999999-0003-4000-8000-000000000003'
        const a1 = '99999999-0004-4000-8000-000000000004'
        const a2 = '99999999-0005-4000-8000-000000000005'
        const cutId = '99999999-0006-4000-8000-000000000006'

        await store.patchGraph(USER_ID, PROJECT_ID, {
          upsertNodes: [
            { id: v1, kind: 'gen_video', label: '镜头1', position: { x: 0, y: 0 }, config: {} },
            { id: v2, kind: 'gen_video', label: '镜头2', position: { x: 0, y: 120 }, config: {} },
            { id: v3, kind: 'gen_video', label: '镜头3', position: { x: 0, y: 240 }, config: {} },
            { id: a1, kind: 'gen_tts', label: '旁白1', position: { x: 0, y: 360 }, config: {} },
            { id: a2, kind: 'gen_sfx', label: '音效1', position: { x: 0, y: 480 }, config: {} },
            {
              id: cutId,
              kind: 'compose_cut',
              label: '成片合成',
              position: { x: 400, y: 200 },
              config: { resolution: '1080p', subtitles: 'none', transitionDurSec: 0.35 },
            },
          ],
          upsertEdges: [
            { sourceNodeId: v1, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: v2, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: v3, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
            { sourceNodeId: a1, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
            { sourceNodeId: a2, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
          ],
        })

        for (const [id, sha] of [
          [v1, shaV1],
          [v2, shaV2],
          [v3, shaV3],
        ] as const) {
          const row = db.nodes.get(id)!
          row.status = 'succeeded'
          row.output_data = { mediaKind: 'video', blobSha: sha, mime: 'video/mp4', durationMs: 5000 }
        }
        db.nodes.get(a1)!.status = 'succeeded'
        db.nodes.get(a1)!.output_data = { mediaKind: 'audio', blobSha: shaA1, mime: 'audio/mpeg', durationMs: 4500 }
        db.nodes.get(a2)!.status = 'succeeded'
        db.nodes.get(a2)!.output_data = { mediaKind: 'audio', blobSha: shaA2, mime: 'audio/mpeg', durationMs: 5000 }

        // Persist timeline directly in project settings to verify raw timeline fields including inSec/outSec & optional transition
        await db.pool.query('UPDATE studio_projects SET settings = $2 WHERE id = $1', [
          PROJECT_ID,
          JSON.stringify({
            composeNodeId: cutId,
            clips: timelineClips,
            audioTracks: timelineAudio,
            subtitles: 'none',
            resolution: '1080p',
          }),
        ])

        const captured: { spec: ComposeSpec | null } = { spec: null }
        const fakeCompose: ComposeRunnerLike = {
          configured: () => true,
          prepare: async (jobId) => {
            const inDir = join(tmp, jobId, 'in')
            const outDir = join(tmp, jobId, 'out')
            await mkdir(inDir, { recursive: true })
            await mkdir(outDir, { recursive: true })
            return { inDir, outDir }
          },
          run: async (jobId, op) => {
            if (op.op === 'compose') {
              captured.spec = op.spec
              const finalPath = join(tmp, jobId, 'out', 'final.mp4')
              await writeFile(finalPath, Buffer.from('00000018ftypmp42'))
              return { outputs: [{ name: 'final.mp4', path: finalPath, bytes: 16 }] }
            }
            return {
              outputs: [],
              stdoutJson: { format: { duration: measuredDuration }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] },
            }
          },
          cleanup: async () => {},
        }

        const runRes = await enqueueWorkflowRun({
          pool: db.pool,
          store,
          userId: USER_ID,
          projectId: PROJECT_ID,
          mode: 'single',
          nodeId: cutId,
        })
        await executeWorkflowNodeTask(
          {
            pool: db.pool,
            providers: makeFakeRegistry([]),
            blobs: {
              ...db.blobStore,
              open: async (_u: bigint, sha: string) => ({
                path: sha === shaA1 || sha === shaA2 ? audPath : vidPath,
                bytes: 16,
                mime: sha === shaA1 || sha === shaA2 ? 'audio/mpeg' : 'video/mp4',
                sha,
              }),
            } as unknown as StudioBlobStore,
            compose: fakeCompose,
            systemVoices: async () => [],
          },
          db.leaseTask(runRes.taskIds[0]!),
          new AbortController().signal,
        )
        if (!captured.spec) throw new Error('expected compose spec')
        return { spec: captured.spec, output: db.nodes.get(cutId)?.output_data }
      }

      // Case 1: Mixed per-clip seams (clip1=cut, clip2=dissolve -> fade) + J-cut (starts early at 4.2s before visual cut at 5s)
      // and L-cut (starts at 2.5s and trails past visual cut at 5s using matched durationMs fallback)
      const mixed = await runTimelineCase(
        '14.65', [
          { id: 'c1', nodeId: '99999999-0001-4000-8000-000000000001', label: '镜1', inSec: 0, outSec: 5, durationSec: 5, transition: 'cut' },
          { id: 'c2', nodeId: '99999999-0002-4000-8000-000000000002', label: '镜2', inSec: 0, outSec: 5, durationSec: 5, transition: 'cut' },
          { id: 'c3', nodeId: '99999999-0003-4000-8000-000000000003', label: '镜3', inSec: 0, outSec: 5, durationSec: 5, transition: 'dissolve' },
        ],
        [
          {
            id: 'jcut-voice',
            kind: 'voice',
            nodeId: '99999999-0004-4000-8000-000000000004',
            label: 'J-cut旁白',
            startSec: 4.2,
            durationSec: 4.5,
            inSec: 0.3,
            outSec: 3.8,
            gain: 1,
            fadeInSec: 0.15,
            fadeOutSec: 0.25,
          },
          {
            id: 'lcut-sfx',
            kind: 'sfx',
            nodeId: '99999999-0005-4000-8000-000000000005',
            label: 'L-cut环境音效',
            startSec: 2.5,
            durationSec: 0, // triggers matched.durationMs / 1000 (= 5s) fallback
            gain: 0.8,
            fadeInSec: 0.1,
            fadeOutSec: 0.4,
          },
        ],
      )

      assert.equal(mixed.spec.clips[1]?.seam, 'cut', 'clip 1 must hard-cut per timeline')
      assert.equal(mixed.spec.clips[2]?.seam, 'fade', 'clip 2 dissolve must map to fade seam')
      assert.deepEqual(mixed.spec.transitions, { kind: 'fade', durSec: 0.35 })
      assert.equal(mixed.output?.durationMs, 14650, 'only 1 fade overlap (0.35s) should be subtracted from 15s')

      assert.equal(mixed.spec.voice?.length, 2)
      assert.deepEqual(mixed.spec.voice?.[0], {
        file: 'a0.mp3',
        startSec: 4.2,
        gainDb: 0,
        inSec: 0.3,
        outSec: 3.8,
        durationSec: 4.5,
        fadeInSec: 0.15,
        fadeOutSec: 0.25,
      })
      assert.equal(mixed.spec.voice?.[1]?.startSec, 2.5)
      assert.equal(mixed.spec.voice?.[1]?.durationSec, 5, 'must fall back to matched.durationMs / 1000')
      assert.equal(mixed.spec.voice?.[1]?.fadeInSec, 0.1)
      assert.equal(mixed.spec.voice?.[1]?.fadeOutSec, 0.4)

      const built = buildCommand({ op: 'compose', spec: mixed.spec })
      const graph = built.argv[built.argv.indexOf('-filter_complex') + 1]!
      assert.match(graph, /\[v0\]\[v1\]concat=n=2:v=1:a=0,fps=24\[x1\]/)
      assert.match(graph, /\[x1\]\[v2\]xfade=transition=fade:duration=0\.35:offset=9\.65\[vcat\]/)
      assert.match(
        graph,
        /\[3:a:0\]atrim=start=0\.3:end=3\.8,asetpts=PTS-STARTPTS,aresample=48000,volume=0dB,afade=t=in:st=0:d=0\.15,afade=t=out:st=3\.25:d=0\.25,adelay=4200\|4200\[a0\]/,
      )
      assert.match(
        graph,
        /\[4:a:0\]aresample=48000,volume=-1\.9dB,afade=t=in:st=0:d=0\.1,afade=t=out:st=4\.6:d=0\.4,adelay=2500\|2500\[a1\]/,
      )

      // Case 2: Legacy fallback — clip 0 sets fade while clips 1..2 leave transition undefined
      const legacy = await runTimelineCase(
        '14.30', [
          { id: 'c1', nodeId: '99999999-0001-4000-8000-000000000001', label: '镜1', inSec: 0, outSec: 5, durationSec: 5, transition: 'fade' },
          { id: 'c2', nodeId: '99999999-0002-4000-8000-000000000002', label: '镜2', inSec: 0, outSec: 5, durationSec: 5 },
          { id: 'c3', nodeId: '99999999-0003-4000-8000-000000000003', label: '镜3', inSec: 0, outSec: 5, durationSec: 5 },
        ],
        [],
      )
      assert.equal(legacy.spec.clips[1]?.seam, undefined)
      assert.equal(legacy.spec.clips[2]?.seam, undefined)
      assert.deepEqual(legacy.spec.transitions, { kind: 'fade', durSec: 0.35 })
      assert.equal(legacy.output?.durationMs, 14300, 'legacy clip0 fade applies to both seams (0.7s overlap)')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('OCV5-1739: cues passthrough takes do not duplicate into compose_cut audio/video and numberedLabelRank handles ｜/： delimiters', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'oc-studio-1739-'))
    try {
      const vidPath = join(tmp, 'clip.mp4')
      const audPath = join(tmp, 'voice.mp3')
      await writeFile(vidPath, Buffer.from('00000018ftypmp42'))
      await writeFile(audPath, Buffer.from('ID3fakeaudio'))

      const db = createMemoryWorkflowDb()
      const store = new StudioWorkflowStore(db.pool)
      const v1 = '77777777-0001-4000-8000-000000000001'
      const v2 = '77777777-0002-4000-8000-000000000002'
      const v3 = '77777777-0003-4000-8000-000000000003'
      const tts1 = '77777777-0011-4000-8000-000000000011'
      const tts2 = '77777777-0012-4000-8000-000000000012'
      const tts3 = '77777777-0013-4000-8000-000000000013'
      const stt1 = '77777777-0021-4000-8000-000000000021'
      const stt2 = '77777777-0022-4000-8000-000000000022'
      const stt3 = '77777777-0023-4000-8000-000000000023'
      const sttVid = '77777777-0024-4000-8000-000000000024'
      const cutId = '77777777-0099-4000-8000-000000000099'

      const vSha = '71'.repeat(32)
      const a1Sha = '72'.repeat(32)
      const a2Sha = '73'.repeat(32)
      const a3Sha = '74'.repeat(32)
      const v1Take = '77777777-1001-4000-8000-000000000001'
      const a1Take = '77777777-1011-4000-8000-000000000011'
      const a2Take = '77777777-1012-4000-8000-000000000012'
      const a3Take = '77777777-1013-4000-8000-000000000013'

      // Scramble both edge order AND canvas Y positions so only numberedLabelRank (｜ / | / ： / :)
      // produces deterministic 01 -> 02 -> 03 ordering.
      await store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [
          { id: v1, kind: 'gen_video', label: '镜1 视频', position: { x: 0, y: 0 }, config: {} },
          { id: v2, kind: 'gen_video', label: '镜2 视频', position: { x: 0, y: 200 }, config: {} },
          { id: v3, kind: 'gen_video', label: '镜3 视频', position: { x: 0, y: 400 }, config: {} },
          { id: tts1, kind: 'gen_tts', label: '01｜好奇开场', position: { x: 200, y: 600 }, config: { text: '一' } },
          { id: tts2, kind: 'gen_tts', label: '02｜高空俯冲', position: { x: 200, y: 0 }, config: { text: '二' } },
          { id: tts3, kind: 'gen_tts', label: '03｜遇见白熊', position: { x: 200, y: 300 }, config: { text: '三' } },
          { id: stt1, kind: 'proc_stt', label: '01：字幕', position: { x: 400, y: 600 }, config: {} },
          { id: stt2, kind: 'proc_stt', label: '02|字幕', position: { x: 400, y: 0 }, config: {} },
          { id: stt3, kind: 'proc_stt', label: '03: 字幕', position: { x: 400, y: 300 }, config: {} },
          { id: sttVid, kind: 'proc_stt', label: '视频字幕识别', position: { x: 400, y: 900 }, config: {} },
          { id: cutId, kind: 'compose_cut', label: '成片合成', position: { x: 700, y: 300 }, config: { resolution: '1080p', subtitles: 'burn' } },
        ],
        upsertEdges: [
          { sourceNodeId: v1, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
          { sourceNodeId: v2, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
          { sourceNodeId: v3, sourcePort: 'video', targetNodeId: cutId, targetPort: 'video' },
          { sourceNodeId: tts3, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
          { sourceNodeId: tts1, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
          { sourceNodeId: tts2, sourcePort: 'audio', targetNodeId: cutId, targetPort: 'audio' },
          { sourceNodeId: tts1, sourcePort: 'audio', targetNodeId: stt1, targetPort: 'audio' },
          { sourceNodeId: tts2, sourcePort: 'audio', targetNodeId: stt2, targetPort: 'audio' },
          { sourceNodeId: tts3, sourcePort: 'audio', targetNodeId: stt3, targetPort: 'audio' },
          { sourceNodeId: v1, sourcePort: 'video', targetNodeId: sttVid, targetPort: 'video' },
          { sourceNodeId: stt2, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
          { sourceNodeId: stt3, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
          { sourceNodeId: stt1, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
          { sourceNodeId: sttVid, sourcePort: 'cues', targetNodeId: cutId, targetPort: 'cues' },
        ],
      })

      db.blobs.set(vSha, { sha: vSha, mime: 'video/mp4', bytes: Buffer.from('00000018ftypmp42') })
      db.blobs.set(a1Sha, { sha: a1Sha, mime: 'audio/mpeg', bytes: Buffer.from('ID3fakeaudio') })
      db.blobs.set(a2Sha, { sha: a2Sha, mime: 'audio/mpeg', bytes: Buffer.from('ID3fakeaudio') })
      db.blobs.set(a3Sha, { sha: a3Sha, mime: 'audio/mpeg', bytes: Buffer.from('ID3fakeaudio') })

      const seedTake = (id: string, ownerId: string, blobSha: string, op: string, durationMs: number) => {
        db.takes.set(id, {
          id,
          project_id: PROJECT_ID,
          owner_kind: 'bible',
          owner_id: ownerId,
          version: 1,
          provider: 'test',
          model: 'test',
          op,
          status: 'succeeded',
          blob_sha: blobSha,
          cost_credits: '0',
          provider_ref: null,
          qa: null,
          meta: { durationMs },
          error_code: null,
          created_at: new Date(),
        })
      }
      seedTake(v1Take, v1, vSha, 'video.from_text', 5000)
      seedTake(a1Take, tts1, a1Sha, 'tts.synthesize', 3200)
      seedTake(a2Take, tts2, a2Sha, 'tts.synthesize', 4800)
      seedTake(a3Take, tts3, a3Sha, 'tts.synthesize', 3000)

      for (const id of [v1, v2, v3]) {
        const row = db.nodes.get(id)!
        row.status = 'succeeded'
        if (id === v1) row.active_take_id = v1Take
        row.output_data = { mediaKind: 'video', blobSha: vSha, mime: 'video/mp4', durationMs: 5000 }
      }
      const seedTts = (id: string, takeId: string, blobSha: string, durationMs: number) => {
        const row = db.nodes.get(id)!
        row.status = 'succeeded'
        row.active_take_id = takeId
        row.output_data = { mediaKind: 'audio', blobSha, mime: 'audio/mpeg', durationMs }
      }
      seedTts(tts1, a1Take, a1Sha, 3200)
      seedTts(tts2, a2Take, a2Sha, 4800)
      seedTts(tts3, a3Take, a3Sha, 3000)

      // Runtime proc_stt persists passthroughTakeId in active_take_id (pointing to upstream audio/video take).
      const seedSttWithPassthrough = (
        id: string,
        passthroughTakeId: string,
        cues: Array<{ startSec: number; endSec: number; text: string }>,
      ) => {
        const row = db.nodes.get(id)!
        row.status = 'succeeded'
        row.active_take_id = passthroughTakeId
        row.output_data = { mediaKind: 'cues', cues }
      }
      seedSttWithPassthrough(stt1, a1Take, [{ startSec: 0, endSec: 3.1, text: '第一镜｜好奇。' }])
      seedSttWithPassthrough(stt2, a2Take, [{ startSec: 0, endSec: 4.7, text: '第二镜｜俯冲。' }])
      seedSttWithPassthrough(stt3, a3Take, [{ startSec: 0, endSec: 2.9, text: '第三镜｜白熊。' }])
      seedSttWithPassthrough(sttVid, v1Take, [])

      let seenSpec: ComposeSpec | null = null
      let seenAss = ''
      const fakeCompose: ComposeRunnerLike = {
        configured: () => true,
        prepare: async (jobId) => {
          const inDir = join(tmp, `c-${jobId}`, 'in')
          const outDir = join(tmp, `c-${jobId}`, 'out')
          await mkdir(inDir, { recursive: true })
          await mkdir(outDir, { recursive: true })
          return { inDir, outDir }
        },
        run: async (jobId, op) => {
          if (op.op === 'compose') {
            seenSpec = op.spec
            seenAss = await readFile(join(tmp, `c-${jobId}`, 'in', 'subs.ass'), 'utf8')
            const finalPath = join(tmp, `c-${jobId}`, 'out', 'final.mp4')
            await writeFile(finalPath, Buffer.from('00000018ftypmp42'))
            return { outputs: [{ name: 'final.mp4', path: finalPath, bytes: 16 }] }
          }
          return {
            outputs: [],
            stdoutJson: { format: { duration: '14.3' }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] },
          }
        },
        cleanup: async () => {},
      }

      const runRes = await enqueueWorkflowRun({
        pool: db.pool,
        store,
        userId: USER_ID,
        projectId: PROJECT_ID,
        mode: 'single',
        nodeId: cutId,
      })
      await executeWorkflowNodeTask(
        {
          pool: db.pool,
          providers: makeFakeRegistry([]),
          blobs: {
            ...db.blobStore,
            open: async (_u: bigint, sha: string) =>
              sha === vSha
                ? { path: vidPath, bytes: 16, mime: 'video/mp4', sha }
                : { path: audPath, bytes: 12, mime: 'audio/mpeg', sha },
          } as unknown as StudioBlobStore,
          compose: fakeCompose,
          systemVoices: async () => [],
        },
        db.leaseTask(runRes.taskIds[0]!),
        new AbortController().signal,
      )

      assert.ok(seenSpec)
      const spec = seenSpec as ComposeSpec
      assert.equal(spec.clips.length, 3, 'video passthrough take on proc_stt cues edge must not duplicate into clips')
      assert.equal(spec.voice?.length, 3, 'audio passthrough takes on proc_stt cues edges must not duplicate into voice')
      // Ordered 01 (3.2s) -> 02 (4.8s) -> 03 (3.0s) via numberedLabelRank despite scrambled Y positions & edges:
      // clipStartSec = [0, 4.65, 9.3] -> voice startSec = [0.15, 4.8, 9.8]
      assert.deepEqual(
        spec.voice?.map((v) => v.startSec),
        [0.15, 4.8, 9.8],
      )
      const dialogues = seenAss.split('\n').filter((l) => l.startsWith('Dialogue:'))
      assert.equal(dialogues.length, 3)
      assert.match(dialogues[0]!, /0:00:00\.15,0:00:03\.25,.*第一镜｜好奇。/)
      assert.match(dialogues[1]!, /0:00:04\.80,0:00:09\.50,.*第二镜｜俯冲。/)
      assert.match(dialogues[2]!, /0:00:09\.80,0:00:12\.70,.*第三镜｜白熊。/)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('Studio film editing and execution boundaries', () => {
  it('T09 projects all 17 shots and three separate voice takes without a write, then materializes once', async () => {
    const legacyShots = Array.from({length:17},(_,i)=>({id:'shot-'+i, ordinal:i, spec:{},status:'ready',active_take_id:null}))
    const legacyLines = [1,3,8].map((i)=>({id:'line-'+i,shot_id:'shot-'+i,ordinal:i,text:'句'+i,active_take_id:'voice-'+i}))
    const db=createMemoryWorkflowDb({legacyShots,legacyLines})
    const store=new StudioWorkflowStore(db.pool)
    const graph=await store.getGraph(USER_ID,PROJECT_ID)
    assert.equal(db.sqlLog.some(sql=>/^(INSERT|UPDATE|DELETE)/.test(sql)),false)
    assert.equal(graph.nodes.filter(n=>n.kind==='gen_video').length,17)
    assert.deepEqual(graph.nodes.filter(n=>n.kind==='gen_tts').map(n=>n.activeTakeId),legacyLines.map(l=>l.active_take_id))
    const ids=graph.nodes.map(n=>n.id)
    assert.equal(new Set(ids).size,ids.length)
    for(let i=0;i<2;i++) {
      const result=await store.patchGraph(USER_ID,PROJECT_ID,{expectedNodeIds:ids})
      assert.deepEqual(new Set(result.nodes.map(n=>n.id)),new Set(ids))
    }
  })
  it('T09 dragging one projected node keeps the full film, clearing all nodes does not recreate it', async () => {
    const db = createMemoryWorkflowDb({
      legacyShots: [{ id: 's1', ordinal: 0, spec: {}, status: 'ready', active_take_id: null }],
    })
    const store = new StudioWorkflowStore(db.pool)
    const preview = await store.getGraph(USER_ID, PROJECT_ID)
    const { id, kind } = preview.nodes.find(n => n.kind === 'gen_video')!
    const edited = await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [{ id, kind, position: { x: 11, y: 22 } }],
    })
    assert.deepEqual(new Set(edited.nodes.map(n=>n.id)), new Set(preview.nodes.map(n=>n.id)))
    assert.equal(edited.nodes.find(n=>n.id === id)?.position.x, 11)
    assert.equal(edited.edges.length, preview.edges.length)
    await store.patchGraph(USER_ID, PROJECT_ID, { deleteNodeIds: edited.nodes.map(n=>n.id) })
    assert.equal((await store.getGraph(USER_ID, PROJECT_ID)).nodes.length, 0)
  })
  it('resolves new node names within one patch only, including edges, order and timeline', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const link = { sourceNodeId: 'shot', targetNodeId: 'cut', sourcePort: 'video', targetPort: 'video' }
    const created = await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [
        { id: 'shot', kind: 'gen_video', label: 'shot' },
        { id: 'cut', kind: 'compose_cut', config: { videoOrder: ['shot'] } },
      ],
      upsertEdges: [link],
      timeline: {
        composeNodeId: 'cut', subtitles: 'srt', resolution: '1080p', audioTracks: [],
        clips: [{ id: 'shot-1', nodeId: 'shot', label: 'shot', durationSec: 3, inSec: 0, outSec: 3 }],
      },
    })
    const shot = created.nodes.find(n => n.kind === 'gen_video')!
    const cut = created.nodes.find(n => n.kind === 'compose_cut')!
    assert.match(shot.id, /^[a-f0-9-]{36}$/)
    assert.equal(shot.label, 'shot')
    assert.deepEqual(cut.config.videoOrder, [shot.id])
    assert.equal(created.timeline.clips[0]?.nodeId, shot.id)
    assert.equal(created.timeline.composeNodeId, cut.id)
    assert.equal(created.edges[0]?.targetNodeId, cut.id)
    assert.equal(link.sourceNodeId, 'shot')
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, { upsertEdges: [link] }), /不存在的节点「shot」/)
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [{ id: 'dupe', kind: 'gen_video' }, { id: 'dupe', kind: 'gen_image' }],
    }), /短标识重复/)
    assert.equal(db.tasks.size, 0)
  })

  it('saves a hand timed caption layer as a new revision with route provenance and restores it', async () => {
    const db = createMemoryWorkflowDb()
    const store = new StudioWorkflowStore(db.pool)
    const captionTrack = { cues: [{ startSec: 0, endSec: 1.34, text: '刚好横跨一滴水' }], style: { outline: 0 } }
    const first = await store.patchGraph(USER_ID, PROJECT_ID, {
      upsertNodes: [{ id: CMP_ID, kind: 'compose_cut' }],
      timeline: { composeNodeId: CMP_ID, clips: [], audioTracks: [], captionTrack,
        editedBy: 'user', subtitles: 'burn', resolution: '1080p' },
    }, undefined, 'agent')
    assert.equal(first.timeline.editedBy, 'agent')
    assert.deepEqual(first.timeline.captionTrack, captionTrack)
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, {
      timeline: { ...first.timeline, revisionId: undefined, captionTrack: undefined },
    }), { code: 'STUDIO_REVISION_CHANGED' })
    const second = await store.patchGraph(USER_ID, PROJECT_ID, {
      timeline: { ...first.timeline, captionTrack: undefined },
    }, undefined, 'user')
    assert.notEqual(second.timeline.revisionId, first.timeline.revisionId)
    assert.equal(second.timeline.editedBy, 'user')
    assert.equal(second.timeline.captionTrack, undefined)
    const restored = await store.patchGraph(USER_ID, PROJECT_ID, {
      restoreRevisionId: first.timeline.revisionId, expectedRevisionId: second.timeline.revisionId,
    }, undefined, 'agent')
    assert.deepEqual(restored.timeline.captionTrack, captionTrack)
    assert.equal(restored.timeline.editedBy, 'agent')
  })

  it('imports a master and preview on a new editable branch with project-owned sources, once per revision', async () => {
    const db = createMemoryWorkflowDb()
    db.project.brief = ''
    const master = { id: P1_ID, blob_sha: 'a'.repeat(64), mime: 'video/mp4', name: 'master' }
    const preview = { id: IMGA_ID, blob_sha: 'b'.repeat(64), mime: 'video/mp4', name: 'preview' }
    const video = { id: VID1_ID, blob_sha: 'c'.repeat(64), mime: 'video/mp4', name: 'shot' }
    const audio = { id: IMGB_ID, blob_sha: 'd'.repeat(64), mime: 'audio/wav', name: 'mix' }
    const owned = [master, preview, video, audio]
    const client = await db.pool.connect()
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('SELECT a.id, a.name,')) {
        assert.deepEqual(params.slice(0, 2), [PROJECT_ID, USER_ID])
        assert.match(sql, /a.project_id=\$1 AND a.user_id=\$2/)
        assert.match(sql, /ref_kind='upload'/)
        return { rows: owned.filter(a => (params[2] as string[]).includes(a.id)) }
      }
      if (sql.startsWith('INSERT INTO studio_takes(')) {
        const [id, pid, owner, blob, meta] = params.map(String)
        db.takes.set(id!, { id: id!, project_id: pid!, owner_id: owner!, owner_kind: 'final',
          version: 1, provider: 'upload', model: 'external-master', op: 'import.master', status: 'succeeded',
          blob_sha: blob!, cost_credits: '0', provider_ref: null, qa: null, meta: JSON.parse(meta!),
          error_code: null, created_at: new Date() })
        return { rowCount: 1 }
      }
      if (sql.startsWith('INSERT INTO studio_blob_refs')) {
        assert.deepEqual(params[2], [master.blob_sha, preview.blob_sha])
        assert.equal(params[0], USER_ID)
        for (const sha of params[2] as string[]) db.blobs.set(sha, { sha, bytes: Buffer.from('x'), mime: 'video/mp4' })
        return { rowCount: 2 }
      }
      if (sql.includes("progress_label='已导入母版'")) {
        const row = db.nodes.get(String(params[0]))!
        assert.equal(row.status, 'idle')
        assert.equal(row.kind, 'compose_cut')
        row.status = 'succeeded'
        row.active_take_id = String(params[2])
        row.output_data = JSON.parse(String(params[3]))
        return { rowCount: 1 }
      }
      return client.query(sql, params)
    }
    const pool = { connect: async () => ({ query, release() {} }) } as unknown as Pool
    const store = new StudioWorkflowStore(pool)
    const clip = { assetId: video.id, id: 'a', inSec: 0, outSec: 2, durationSec: 4, label: 'shot' }
    const track = { assetId: audio.id, id: 'm', kind: 'voice' as const, startSec: 0, durationSec: 4, gain: 1, label: 'mix' }
    const captionTrack = { cues: [{ startSec: 1, endSec: 3, text: '回来啦。' }] }
    const input = { importMaster: { masterAssetId: master.id, previewAssetId: preview.id, pinPreviousTakeId: null },
      expectedRevisionId: null, timeline: { clips: [clip, { ...clip, id: 'b', inSec: 2, outSec: 4 }],
      audioTracks: [track], captionTrack, subtitles: 'burn' as const, resolution: 'vertical' as const } }
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, { ...input, expectedRevisionId: undefined }), { code: 'INVALID_PATCH' })
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, { ...input, importMaster: { masterAssetId: CMP_ID } }), { code: 'INVALID_PATCH' })
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, { ...input, importMaster: { masterAssetId: audio.id } }), { code: 'INVALID_PATCH' })
    assert.equal(db.takes.size, 0)
    const saved = await store.patchGraph(USER_ID, PROJECT_ID, input, undefined, 'agent')
    assert.equal(saved.nodes.length, 3)
    assert.equal(saved.edges.length, 2)
    assert.equal(saved.timeline.clips[0]?.nodeId, saved.timeline.clips[1]?.nodeId)
    assert.equal(saved.timeline.clips[1]?.inSec, 2)
    assert.equal(saved.timeline.audioTracks.length, 1)
    assert.deepEqual(saved.timeline.captionTrack, captionTrack)
    assert.equal(saved.finalDelivery?.previewSha, preview.blob_sha)
    assert.equal(saved.finalDelivery?.blobSha, master.blob_sha)
    assert.equal(saved.finalDelivery?.revisionId, saved.timeline.revisionId)
    assert.equal(saved.finalDelivery?.composeNodeId, saved.timeline.composeNodeId)
    assert.equal(db.project.status, 'done')
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, input), { code: 'STUDIO_REVISION_CHANGED' })
    assert.equal(db.takes.size, 1)
    assert.equal(db.tasks.size, 0)
  })

  it('pins a verified final take independently of future edits, not a stale, detached or unrelated file', async () => {
    const cut = makeNodeRow(CMP_ID, 'compose_cut', '成片', {}, 'succeeded')
    const takeId = VID1_ID
    const sha = 'b'.repeat(64)
    const revisionId = P1_ID
    cut.active_take_id = takeId
    cut.output_data = { takeId, blobSha: sha, revisionId }
    const db = createMemoryWorkflowDb({ nodes: [cut] })
    db.project.settings.workflowTimeline = {
      composeNodeId: CMP_ID, revisionId, clips: [], audioTracks: [], clipMode: 'manual',
      subtitles: 'burn', resolution: '1080p', editedBy: 'user',
    }
    const store = new StudioWorkflowStore(db.pool)
    const finalDelivery = { takeId, revisionId, composeNodeId: CMP_ID, previousTakeId: null }
    const pin = () => store.patchGraph(USER_ID, PROJECT_ID, { finalDelivery })
    const conflict = { code: 'STUDIO_REVISION_CHANGED' }
    await assert.rejects(pin(), conflict)
    const take: MemTakeRow = {
      id: takeId, owner_id: CMP_ID, owner_kind: 'final', project_id: PROJECT_ID, version: 2,
      provider: 'compose', model: 'ffmpeg', op: 'compose', status: 'succeeded', blob_sha: sha,
      cost_credits: '0', provider_ref: null, qa: null, meta: { revisionId }, error_code: null, created_at: new Date(),
    }
    db.takes.set(takeId, take)
    await assert.rejects(pin(), conflict)
    db.blobs.set(sha, { sha, mime: 'video/mp4', bytes: Buffer.from('film') })
    take.meta.detached = true
    await assert.rejects(pin(), conflict)
    take.meta.detached = false
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, {
      finalDelivery: { ...finalDelivery, previousTakeId: IMGA_ID },
    }), conflict)
    await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, { finalDelivery, deleteNodeIds: [CMP_ID] }),
      { code: 'INVALID_PATCH' })
    assert.equal(db.project.settings.finalDelivery, undefined)
    const saved = await pin()
    assert.deepEqual(saved.finalDelivery, { takeId, composeNodeId: CMP_ID, revisionId, version: 2, blobSha: sha })
    const count = db.events.length
    assert.deepEqual((await pin()).finalDelivery, saved.finalDelivery)
    assert.equal(db.events.length, count)
    db.nodes.get(CMP_ID)!.stale = true
    await assert.rejects(pin(), conflict)
    assert.deepEqual(db.project.settings.finalDelivery, saved.finalDelivery)
    assert.equal(db.tasks.size, 0)
  })

  it('T11 restores a saved explicit empty timeline as a new revision and refuses stale writes',async()=>{
    const db=createMemoryWorkflowDb()
    const store=new StudioWorkflowStore(db.pool)
    await store.patchGraph(USER_ID,PROJECT_ID,{upsertNodes:[{id:CMP_ID,kind:'compose_cut'}]})
    const initial=await store.patchGraph(USER_ID,PROJECT_ID,{expectedRevisionId:null,timeline:{
      composeNodeId:CMP_ID,clips:[],audioTracks:[],clipMode:'manual',audioMode:'manual',
      keepVideoAudio:false,clipAudioGainDb:-12,exportMode:'timeline',resolution:'vertical',subtitles:'srt'}})
    assert.ok(initial.timeline.revisionId)
    assert.equal(initial.timeline.editedBy,'user')
    const second=await store.patchGraph(USER_ID,PROJECT_ID,{timeline:{...initial.timeline,resolution:'720p'}})
    assert.notEqual(initial.timeline.revisionId,second.timeline.revisionId)
    await assert.rejects(store.patchGraph(USER_ID,PROJECT_ID,{timeline:initial.timeline}),{code:'STUDIO_REVISION_CHANGED'})
    const restored=await store.patchGraph(USER_ID,PROJECT_ID,{
      expectedRevisionId:second.timeline.revisionId,restoreRevisionId:initial.timeline.revisionId})
    assert.equal(restored.timeline.resolution,'vertical')
    assert.equal(restored.timeline.keepVideoAudio,false)
    assert.equal(restored.timeline.audioMode,'manual')
    assert.equal(restored.timeline.clipAudioGainDb,-12)
    assert.equal(restored.cutHistory?.length,3)
    await assert.rejects(enqueueWorkflowRun({pool:db.pool,store,userId:USER_ID,projectId:PROJECT_ID,
      mode:'single',nodeId:CMP_ID,expectedRevisionId:second.timeline.revisionId}),{code:'STUDIO_REVISION_CHANGED'})
    assert.equal(db.tasks.size,0)
    assert.notEqual(initial.timeline.revisionId,restored.timeline.revisionId)
    assert.notEqual(second.timeline.revisionId,restored.timeline.revisionId)
    await assert.rejects(store.patchGraph(USER_ID,PROJECT_ID,{expectedRevisionId:restored.timeline.revisionId,
      restoreRevisionId:IMGA_ID}),{code:'NOT_FOUND'})
    await assert.rejects(store.patchGraph(USER_ID,PROJECT_ID,{timeline:{...restored.timeline,clips:Array(41).fill({})}}),
      {code:'STUDIO_CUT_CAPACITY'})
  })
  it('T15 recognizes an operation replay and rejects an enlarged request with the same key',async()=>{
    const db=createMemoryWorkflowDb()
    const store=new StudioWorkflowStore(db.pool)
    await store.patchGraph(USER_ID,PROJECT_ID,{upsertNodes:[{id:P1_ID,kind:'source_prompt',config:{text:'test'}}]})
    const request={pool:db.pool,store,userId:USER_ID,projectId:PROJECT_ID,mode:'single' as const,nodeId:P1_ID,operationId:IMGA_ID}
    await assert.rejects(enqueueWorkflowRun({...request,receiptOnly:true}),{code:'STUDIO_RECEIPT_MISSING'})
    assert.equal(db.sqlLog.some(q=>q.startsWith('INSERT INTO studio_run_receipts')), false)
    const receipt=await enqueueWorkflowRun(request)
    assert.deepEqual(await enqueueWorkflowRun({...request,receiptOnly:true}),receipt)
    assert.deepEqual(await enqueueWorkflowRun(request),receipt)
    await assert.rejects(enqueueWorkflowRun({...request,mode:'downstream'}),{code:'STUDIO_OPERATION_CHANGED'})
    assert.equal(db.sqlLog.filter(q=>q.startsWith('INSERT INTO studio_run_receipts')).length,1)
  })
  it('T21 runs candidates but does not implicitly choose A or allow charging downstream', async()=>{
    const db=createMemoryWorkflowDb()
    const store=new StudioWorkflowStore(db.pool)
    await store.patchGraph(USER_ID,PROJECT_ID,{upsertNodes:[
      {id:IMGA_ID,kind:'source_prompt',config:{text:'a'}},{id:IMGB_ID,kind:'source_prompt',config:{text:'b'}},
      {id:CMP_ID,kind:'compare_select',config:{selectedSlot:''}},{id:VID1_ID,kind:'gen_video',config:{mode:'t2v'}}],
      upsertEdges:[{sourceNodeId:IMGA_ID,sourcePort:'text',targetNodeId:CMP_ID,targetPort:'in_a'},
        {sourceNodeId:IMGB_ID,sourcePort:'text',targetNodeId:CMP_ID,targetPort:'in_b'},
        {sourceNodeId:CMP_ID,sourcePort:'out',targetNodeId:VID1_ID,targetPort:'text'}]})
    const input={pool:db.pool,store,userId:USER_ID,projectId:PROJECT_ID}
    const receipt=await enqueueWorkflowRun({...input,mode:'dirty'})
    assert.deepEqual(new Set(receipt.immediateNodeIds),new Set([IMGA_ID,IMGB_ID]))
    assert.equal(db.tasks.size,0)
    await assert.rejects(enqueueWorkflowRun({...input,mode:'single',nodeId:VID1_ID}),{code:'STUDIO_SELECTION_REQUIRED'})
    await store.patchGraph(USER_ID,PROJECT_ID,{upsertNodes:[{id:CMP_ID,config:{selectedSlot:'in_b'}}]})
    await enqueueWorkflowRun({...input,mode:'single',nodeId:CMP_ID})
    assert.equal(db.nodes.get(CMP_ID)?.output_data?.sourceNodeId,IMGB_ID)
  })
  it('T05 fingerprints the selected branch and active take, not queue progress or unrelated layout',async()=>{
    const db=createMemoryWorkflowDb()
    const store=new StudioWorkflowStore(db.pool)
    const {nodes,edges}=await store.patchGraph(USER_ID,PROJECT_ID,{upsertNodes:[
      {id:IMGA_ID,kind:'compose_cut'},{id:IMGB_ID,kind:'compose_cut'},{id:VID1_ID,kind:'gen_video'}],
      upsertEdges:[{sourceNodeId:VID1_ID,sourcePort:'video',targetNodeId:IMGB_ID,targetPort:'video'}]})
    assert.throws(()=>resolveExportNode(nodes,undefined),{code:'STUDIO_CUT_REQUIRED'})
    const cut=resolveExportNode(nodes,IMGB_ID)
    const key=()=>cutIdentity(cut,nodes,edges,{},'16:9')
    const before=key()
    nodes.find(n=>n.id===IMGA_ID)!.activeTakeId=P1_ID
    cut.position.x+=150
    cut.progress=76
    assert.equal(key(),before)
    nodes.find(n=>n.id===VID1_ID)!.activeTakeId=P1_ID
    assert.notEqual(key(),before)
    const settings={workflowTimeline:{exportMode:'timeline',resolution:'720p'}}
    const render=renderOptions(cut,settings,{resolution:'vertical',subtitles:'srt'})
    assert.equal((render.settings.workflowTimeline as {resolution:string}).resolution,'vertical')
    assert.equal(settings.workflowTimeline.resolution,'720p')
    assert.equal(render.node.config.editMode,'direct')
  })
})

describe('T21 comparison receipts for downstream runs and export', () => {
  function comparisonFixture() {
    const db = createMemoryWorkflowDb({
      nodes: [
        { ...makeNodeRow(IMGA_ID, 'gen_video', 'A', {}, 'succeeded'),
          active_take_id: IMGA_ID, output_data: { blobSha: 'a' } },
        { ...makeNodeRow(IMGB_ID, 'gen_video', 'B', {}, 'succeeded'),
          active_take_id: IMGB_ID, output_data: { blobSha: 'b' } },
        makeNodeRow(CMP_ID, 'compare_select', '对比', {}),
        makeNodeRow(VID1_ID, 'compose_cut', '成片', {}),
      ],
      edges: [
        makeEdgeRow('e1', IMGA_ID, 'video', CMP_ID, 'in_a'),
        makeEdgeRow('e2', IMGB_ID, 'video', CMP_ID, 'in_b'),
        makeEdgeRow('e3', CMP_ID, 'out', VID1_ID, 'video'),
      ],
    })
    const store = new StudioWorkflowStore(db.pool)
    const run = (nodeId: string) => enqueueWorkflowRun({
      pool: db.pool, store, userId: USER_ID, projectId: PROJECT_ID, mode: 'single', nodeId,
    })
    async function exportKey() {
      const { nodes, edges } = await store.getGraph(USER_ID, PROJECT_ID)
      return cutIdentity(resolveExportNode(nodes, VID1_ID), nodes, edges, {}, '16:9')
    }
    const blocked = async () => {
      await assert.rejects(run(VID1_ID), { code: 'STUDIO_SELECTION_REQUIRED' })
      await assert.rejects(exportKey(), { code: 'STUDIO_SELECTION_REQUIRED' })
      assert.equal(db.tasks.size, 0)
    }
    return { db, run, exportKey, blocked, cmp: db.nodes.get(CMP_ID)! }
  }

  it('requires application after a switch and only reuses a proven legacy A', async () => {
    const { db, run, exportKey, blocked, cmp } = comparisonFixture()
    await assert.rejects(run(CMP_ID), { code: 'STUDIO_SELECTION_REQUIRED' })
    cmp.config = { selectedSlot: 'in_a' }
    await run(CMP_ID)
    cmp.config = {}
    delete cmp.output_data!.sourcePort // legacy output
    const original = await exportKey()
    db.nodes.get(IMGB_ID)!.output_data = { blobSha: 'new-b' }
    assert.equal(await exportKey(), original)
    cmp.config = { selectedSlot: '' }
    await blocked()
    cmp.config = { selectedSlot: 'in_b' }
    await blocked()
    await run(CMP_ID)
    assert.equal(cmp.output_data?.blobSha, 'new-b')
    assert.notEqual(await exportKey(), original)
  })

  it('rejects a rewire, replaced take or media, stale result and failed generation retaining an output', async () => {
    const { db, run, blocked, cmp } = comparisonFixture()
    cmp.config = { selectedSlot: 'in_a' }
    await run(CMP_ID)
    const source = db.nodes.get(IMGA_ID)!
    source.active_take_id = P1_ID
    await blocked()
    source.active_take_id = IMGA_ID
    source.output_data = { blobSha: 'another' }
    await blocked()
    source.output_data = { blobSha: 'a' }
    source.stale = true
    await blocked()
    await assert.rejects(run(CMP_ID), { code: 'STUDIO_SELECTION_REQUIRED' })
    source.stale = false
    source.status = 'failed'
    await blocked()
    await assert.rejects(run(CMP_ID), { code: 'STUDIO_SELECTION_REQUIRED' })
    source.status = 'succeeded'
    Object.assign(db.nodes.get(IMGB_ID)!, { active_take_id: IMGA_ID, output_data: { blobSha: 'a' } })
    db.edges.get('e1')!.source_node_id = IMGB_ID
    db.edges.get('e2')!.source_node_id = IMGA_ID
    await blocked()
  })
})

describe('T25 Studio film feature rollback', () => {
  const paused = { code: 'STUDIO_FEATURE_PAUSED', status: 409 }
  const pause = (...names: string[]) => configRegistry.applyDbSnapshot(
    new Map(names.map(name => [`studio_film_${name}`, { value: false, updatedAt: '2027-01-01T00:00:00Z', updatedBy: null }])),
    configRegistry.getEpoch() + 1n,
  )

  it('allows a leased wave to drain, replays receipts without recharging and rejects fresh alternatives', async () => {
    const db = createMemoryWorkflowDb({
      nodes: [
        makeNodeRow(IMGA_ID, 'gen_image', 'A', { provider: 'mock-a', prompt: 'original' }),
        makeNodeRow(CMP_ID, 'compare_select', '对比', { selectedSlot: 'in_a' }),
      ],
      edges: [makeEdgeRow('e1', IMGA_ID, 'image', CMP_ID, 'in_a')],
    })
    const store = new StudioWorkflowStore(db.pool)
    const providers = makeFakeRegistry([makeFakeImageProvider('mock-a', 12n)])
    const deps: ExecuteDeps = { pool: db.pool, blobs: db.blobStore, providers, systemVoices: async () => [] }
    const request = { pool: db.pool, userId: USER_ID, projectId: PROJECT_ID, store, providers,
      mode: 'downstream' as const, nodeId: IMGA_ID, operationId: VID1_ID }
    const receipt = await enqueueWorkflowRun(request)
    assert.deepEqual(receipt.queuedNodeIds, [IMGA_ID])
    const task = db.leaseTask(receipt.taskIds[0]!)
    try {
      pause('candidates')
      assert.deepEqual(await enqueueWorkflowRun({ ...request, receiptOnly: true }), receipt)
      await executeWorkflowNodeTask(deps, task, new AbortController().signal)
      const follow = [...db.tasks.values()].find(t => t.payload.nodeId === CMP_ID)!
      await executeWorkflowNodeTask(deps, db.leaseTask(follow.id), new AbortController().signal)
      assert.equal(db.nodes.get(CMP_ID)?.active_take_id, db.nodes.get(IMGA_ID)?.active_take_id)
      await assert.rejects(enqueueWorkflowRun({ ...request, mode: 'single', operationId: P1_ID }), paused)
      await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [{ id: CMP_ID, config: { selectedSlot: 'in_b' } }],
      }), paused)
      assert.equal(db.project.spent_credits, 12n)
      assert.equal(db.project.reserved_credits, 0n)
      assert.equal(db.tasks.size, 2)
    } finally {
      pause()
    }
    assert.deepEqual(await enqueueWorkflowRun(request), receipt)
    assert.equal(db.tasks.size, 2)
  })

  it('leaves selected inputs and stored edits readable for direct export; no fresh edit or review', async () => {
    const db = createMemoryWorkflowDb({
      nodes: [
        { ...makeNodeRow(IMGA_ID, 'gen_video', 'A', {}, 'succeeded'), active_take_id: IMGA_ID,
          output_data: { blobSha: 'a' } },
        makeNodeRow(CMP_ID, 'compare_select', '对比', { selectedSlot: 'in_a' }),
        makeNodeRow(VID1_ID, 'compose_cut', '成片', {}),
      ],
      edges: [makeEdgeRow('e1', IMGA_ID, 'video', CMP_ID, 'in_a'),
        makeEdgeRow('e2', CMP_ID, 'out', VID1_ID, 'video')],
    })
    const store = new StudioWorkflowStore(db.pool)
    const ctx = { pool: db.pool, userId: USER_ID, projectId: PROJECT_ID, store }
    await enqueueWorkflowRun({ ...ctx, mode: 'single', nodeId: CMP_ID })
    const saved = await store.patchGraph(USER_ID, PROJECT_ID, { timeline: {
      composeNodeId: VID1_ID, clips: [], audioTracks: [], audioMode: 'manual',
      resolution: '720p', subtitles: 'srt',
    } })
    assert.ok(saved.timeline.revisionId)
    try {
      pause('revisions', 'review', 'candidates')
      const graph = await store.getGraph(USER_ID, PROJECT_ID)
      assert.deepEqual(graph.timeline, saved.timeline)
      assert.equal(graph.cutHistory?.[0]?.revisionId, saved.timeline.revisionId)
      await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, {
        expectedRevisionId: saved.timeline.revisionId, restoreRevisionId: saved.timeline.revisionId,
      }), paused)
      await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, {
        timeline: { ...saved.timeline, editedBy: 'editor_agent' },
      }), paused)
      await assert.rejects(store.patchGraph(USER_ID, PROJECT_ID, {
        upsertNodes: [{ id: P1_ID, kind: 'qa_inspect' }],
      }), paused)
      for (const tool of ['run_editor_agent', 'inspect_video'] as const) {
        const r = await executeDirectorTool({ tool, args: {} }, ctx)
        assert.equal(r.ok, false)
        assert.match(r.summary, /暂时停用/)
      }
      db.nodes.get(VID1_ID)!.config = { editMode: 'ai_always' }
      await assert.rejects(enqueueWorkflowRun({ ...ctx, mode: 'dirty' }), paused)
      assert.equal(db.tasks.size, 0)
      db.nodes.get(VID1_ID)!.config = { editMode: 'direct' }
      const exportRun = await enqueueWorkflowRun({ ...ctx, mode: 'dirty' })
      assert.deepEqual(exportRun.queuedNodeIds, [VID1_ID])
      assert.equal(db.tasks.size, 1)
    } finally {
      pause()
    }
    const next = await store.patchGraph(USER_ID, PROJECT_ID, { timeline: { ...saved.timeline, subtitles: 'none' } })
    assert.notEqual(next.timeline.revisionId, saved.timeline.revisionId)
  })
})
