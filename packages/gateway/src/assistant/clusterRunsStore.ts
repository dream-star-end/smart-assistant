import { randomBytes, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  ClusterNodeRunDetail,
  ClusterNodeRunSummary,
  ClusterRunStatus,
  ClusterRunStep,
  ClusterRunTriggerKind,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'

export const MAX_RUN_STEPS = 80 // limit-registered: assistant.cluster-run-max-steps
export const MAX_NODE_RUNS = 30 // limit-registered: assistant.cluster-node-max-runs
export const MAX_RUN_INPUT_SUMMARY_CHARS = 500 // limit-registered: assistant.cluster-run-input-summary-chars
export const MAX_RUN_OUTPUT_PREVIEW_CHARS = 800 // limit-registered: assistant.cluster-run-output-preview-chars
export const MAX_RUN_STEP_TEXT_CHARS = 2_000 // limit-registered: assistant.cluster-run-step-text-chars
export const MAX_RUN_OUTPUT_TEXT_CHARS = 16_000 // limit-registered: assistant.cluster-run-output-text-chars
export const MAX_RUN_PROMPT_PREVIEW_CHARS = 2_000 // limit-registered: assistant.cluster-run-prompt-preview-chars
export const MAX_RUN_SUMMARY_CHARS = 2_000 // limit-registered: assistant.cluster-run-summary-chars
export const MAX_RUN_ERROR_CHARS = 1_000 // limit-registered: assistant.cluster-run-error-chars

const WHSEC_RE = /whsec_[a-zA-Z0-9_-]+/g
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi
const INLINE_SECRET_KV_RE =
  /\b(api[_-]?key|secret|token|password|passwd|authorization)\s*[:=]\s*(['"]?)([^\s'",;}\]]{4,})\2/gi

export function generateClusterRunId(): string {
  return `crun_${randomBytes(4).toString('hex')}`
}

export function redactTraceText(raw: string, maxChars: number): string {
  if (!raw) return ''
  let out = raw.replace(WHSEC_RE, '[REDACTED]')
  out = out.replace(BEARER_RE, 'Bearer [REDACTED]')
  out = out.replace(INLINE_SECRET_KV_RE, (_m, k: string) => `${k}=[REDACTED]`)
  if (out.length <= maxChars) return out
  return `${out.slice(0, Math.max(0, maxChars - 1))}…`
}

export const CLUSTER_RUNS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS assistant_cluster_runs (
    user_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    job_id TEXT,
    session_key TEXT,
    trigger_kind TEXT NOT NULL,
    trigger_reason TEXT NOT NULL,
    prompt_preview TEXT,
    model TEXT,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    duration_ms INTEGER,
    summary TEXT,
    output_text TEXT,
    error TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    steps_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, run_id)
  );
  CREATE INDEX IF NOT EXISTS assistant_cluster_runs_node_started
    ON assistant_cluster_runs(user_id, node_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS assistant_cluster_runs_job
    ON assistant_cluster_runs(job_id) WHERE job_id IS NOT NULL;
`

const RUN_COLUMNS = `user_id AS userId, run_id AS runId, node_id AS nodeId, job_id AS jobId,
  session_key AS sessionKey, trigger_kind AS triggerKind, trigger_reason AS triggerReason,
  prompt_preview AS promptPreview, model, status, started_at AS startedAt,
  finished_at AS finishedAt, duration_ms AS durationMs, summary, output_text AS outputText,
  error, input_tokens AS inputTokens, output_tokens AS outputTokens,
  steps_json AS stepsJson, updated_at AS updatedAt`

interface RawRunRow {
  userId: string
  runId: string
  nodeId: string
  jobId: string | null
  sessionKey: string | null
  triggerKind: ClusterRunTriggerKind
  triggerReason: string
  promptPreview: string | null
  model: string | null
  status: ClusterRunStatus
  startedAt: number
  finishedAt: number | null
  durationMs: number | null
  summary: string | null
  outputText: string | null
  error: string | null
  inputTokens: number | null
  outputTokens: number | null
  stepsJson: string
  updatedAt: number
}

function safeParseSteps(raw: string): ClusterRunStep[] {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as ClusterRunStep[]) : []
  } catch {
    return []
  }
}

function decodeRunSummary(row: RawRunRow): { summary: ClusterNodeRunSummary; steps: ClusterRunStep[] } {
  const steps = safeParseSteps(row.stepsJson)
  let toolCount = 0
  for (const step of steps) {
    if (step.kind === 'tool') toolCount += 1
  }
  const summary: ClusterNodeRunSummary = {
    runId: row.runId,
    nodeId: row.nodeId,
    jobId: row.jobId,
    sessionKey: row.sessionKey,
    triggerKind: row.triggerKind,
    triggerReason: row.triggerReason,
    model: row.model,
    status: row.status,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    durationMs: row.durationMs,
    stepCount: steps.length,
    toolCount,
    summary: row.summary,
    error: row.error,
    ...(row.inputTokens !== null ? { inputTokens: row.inputTokens } : {}),
    ...(row.outputTokens !== null ? { outputTokens: row.outputTokens } : {}),
  }
  return { summary, steps }
}

function decodeRunDetail(row: RawRunRow): ClusterNodeRunDetail {
  const { summary, steps } = decodeRunSummary(row)
  return { ...summary, promptPreview: row.promptPreview, outputText: row.outputText, steps }
}

export interface CreateNodeRunInput {
  readonly runId?: string
  readonly nodeId: string
  readonly jobId: string | null
  readonly sessionKey?: string | null
  readonly triggerKind: ClusterRunTriggerKind
  readonly triggerReason: string
  readonly promptPreview?: string | null
  readonly model?: string | null
  readonly status?: ClusterRunStatus
  readonly startedAt: number
  readonly steps?: readonly ClusterRunStep[]
}

export interface UpdateNodeRunProgressInput {
  readonly steps?: readonly ClusterRunStep[]
  readonly model?: string | null
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly sessionKey?: string | null
  readonly outputText?: string | null
  readonly nowMs: number
}

export interface CompleteNodeRunInput {
  readonly status: Exclude<ClusterRunStatus, 'running'>
  readonly finishedAt: number
  readonly summary?: string | null
  readonly outputText?: string | null
  readonly error?: string | null
  readonly model?: string | null
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly steps?: readonly ClusterRunStep[]
}

export function createNodeRunRow(
  db: Database.Database,
  userId: string,
  input: CreateNodeRunInput,
): ClusterNodeRunDetail {
  const runId = input.runId ?? generateClusterRunId()
  const promptPreview = input.promptPreview
    ? redactTraceText(input.promptPreview, MAX_RUN_PROMPT_PREVIEW_CHARS)
    : null
  const steps = (input.steps ?? []).slice(0, MAX_RUN_STEPS)
  db.prepare(
    `INSERT INTO assistant_cluster_runs (
      user_id, run_id, node_id, job_id, session_key, trigger_kind, trigger_reason,
      prompt_preview, model, status, started_at, finished_at, duration_ms,
      summary, output_text, error, input_tokens, output_tokens, steps_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
  ).run(
    userId, runId, input.nodeId, input.jobId, input.sessionKey ?? null, input.triggerKind,
    input.triggerReason.slice(0, 400), promptPreview, input.model ?? null, input.status ?? 'running',
    input.startedAt, JSON.stringify(steps), input.startedAt,
  )
  db.prepare(
    `DELETE FROM assistant_cluster_runs
     WHERE user_id=? AND node_id=? AND rowid NOT IN (
       SELECT rowid FROM assistant_cluster_runs
       WHERE user_id=? AND node_id=? ORDER BY started_at DESC, rowid DESC LIMIT ?
     )`,
  ).run(userId, input.nodeId, userId, input.nodeId, MAX_NODE_RUNS)
  const row = db
    .prepare<[string, string], RawRunRow>(
      `SELECT ${RUN_COLUMNS} FROM assistant_cluster_runs WHERE user_id=? AND run_id=?`,
    )
    .get(userId, runId)!
  return decodeRunDetail(row)
}

export function updateNodeRunProgressRow(
  db: Database.Database,
  userId: string,
  runId: string,
  input: UpdateNodeRunProgressInput,
): void {
  const existing = db
    .prepare<[string, string], RawRunRow>(
      `SELECT ${RUN_COLUMNS} FROM assistant_cluster_runs WHERE user_id=? AND run_id=?`,
    )
    .get(userId, runId)
  if (!existing) return
  const nextStepsJson =
    input.steps !== undefined ? JSON.stringify(input.steps.slice(0, MAX_RUN_STEPS)) : existing.stepsJson
  const nextOutputText =
    input.outputText !== undefined
      ? input.outputText === null
        ? null
        : redactTraceText(input.outputText, MAX_RUN_OUTPUT_TEXT_CHARS)
      : existing.outputText
  db.prepare(
    `UPDATE assistant_cluster_runs
     SET steps_json=?, model=?, input_tokens=?, output_tokens=?, session_key=?, output_text=?, updated_at=?
     WHERE user_id=? AND run_id=?`,
  ).run(
    nextStepsJson,
    input.model !== undefined ? input.model : existing.model,
    input.inputTokens !== undefined ? input.inputTokens : existing.inputTokens,
    input.outputTokens !== undefined ? input.outputTokens : existing.outputTokens,
    input.sessionKey !== undefined ? input.sessionKey : existing.sessionKey,
    nextOutputText,
    input.nowMs,
    userId,
    runId,
  )
}

export function appendRunStepRow(
  db: Database.Database,
  userId: string,
  runId: string,
  step: Omit<ClusterRunStep, 'id'> & { readonly id?: string },
  nowMs: number,
): ClusterRunStep | undefined {
  const existing = db
    .prepare<[string, string], { stepsJson: string }>(
      'SELECT steps_json AS stepsJson FROM assistant_cluster_runs WHERE user_id=? AND run_id=?',
    )
    .get(userId, runId)
  if (!existing) return undefined
  const steps = safeParseSteps(existing.stepsJson)
  if (steps.length >= MAX_RUN_STEPS) return undefined
  const entry: ClusterRunStep = {
    ...step,
    id: step.id ?? `step-${randomUUID().slice(0, 8)}`,
    ...(step.text !== undefined ? { text: redactTraceText(step.text, MAX_RUN_STEP_TEXT_CHARS) } : {}),
    ...(step.inputSummary !== undefined
      ? { inputSummary: redactTraceText(step.inputSummary, MAX_RUN_INPUT_SUMMARY_CHARS) }
      : {}),
    ...(step.outputPreview !== undefined
      ? { outputPreview: redactTraceText(step.outputPreview, MAX_RUN_OUTPUT_PREVIEW_CHARS) }
      : {}),
  }
  steps.push(entry)
  db.prepare('UPDATE assistant_cluster_runs SET steps_json=?, updated_at=? WHERE user_id=? AND run_id=?').run(
    JSON.stringify(steps), nowMs, userId, runId,
  )
  return entry
}

export function completeNodeRunRow(
  db: Database.Database,
  userId: string,
  runId: string,
  input: CompleteNodeRunInput,
): ClusterNodeRunDetail | undefined {
  const existing = db
    .prepare<[string, string], RawRunRow>(
      `SELECT ${RUN_COLUMNS} FROM assistant_cluster_runs WHERE user_id=? AND run_id=?`,
    )
    .get(userId, runId)
  if (!existing) return undefined
  const durationMs = Math.max(0, input.finishedAt - existing.startedAt)
  const summary =
    input.summary !== undefined
      ? input.summary === null
        ? null
        : redactTraceText(input.summary, MAX_RUN_SUMMARY_CHARS)
      : existing.summary
  const outputText =
    input.outputText !== undefined
      ? input.outputText === null
        ? null
        : redactTraceText(input.outputText, MAX_RUN_OUTPUT_TEXT_CHARS)
      : existing.outputText
  const error =
    input.error !== undefined
      ? input.error === null
        ? null
        : redactTraceText(input.error, MAX_RUN_ERROR_CHARS)
      : existing.error
  const stepsJson =
    input.steps !== undefined ? JSON.stringify(input.steps.slice(0, MAX_RUN_STEPS)) : existing.stepsJson
  db.prepare(
    `UPDATE assistant_cluster_runs
     SET status=?, finished_at=?, duration_ms=?, summary=?, output_text=?, error=?,
         model=?, input_tokens=?, output_tokens=?, steps_json=?, updated_at=?
     WHERE user_id=? AND run_id=?`,
  ).run(
    input.status,
    input.finishedAt,
    durationMs,
    summary,
    outputText,
    error,
    input.model !== undefined ? input.model : existing.model,
    input.inputTokens !== undefined ? input.inputTokens : existing.inputTokens,
    input.outputTokens !== undefined ? input.outputTokens : existing.outputTokens,
    stepsJson,
    input.finishedAt,
    userId,
    runId,
  )
  const updated = db
    .prepare<[string, string], RawRunRow>(
      `SELECT ${RUN_COLUMNS} FROM assistant_cluster_runs WHERE user_id=? AND run_id=?`,
    )
    .get(userId, runId)
  return updated ? decodeRunDetail(updated) : undefined
}

export function rebindNodeRunJobRow(
  db: Database.Database,
  userId: string,
  runId: string,
  newJobId: string,
  nowMs: number,
): void {
  db.prepare('UPDATE assistant_cluster_runs SET job_id=?, updated_at=? WHERE user_id=? AND run_id=?').run(
    newJobId, nowMs, userId, runId,
  )
}

export function listNodeRunRows(
  db: Database.Database,
  userId: string,
  nodeId: string,
  limit = 10,
): ClusterNodeRunSummary[] {
  const clamped = Math.max(1, Math.min(MAX_NODE_RUNS, Math.floor(limit)))
  const rows = db
    .prepare<[string, string, number], RawRunRow>(
      `SELECT ${RUN_COLUMNS} FROM assistant_cluster_runs
       WHERE user_id=? AND node_id=? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    )
    .all(userId, nodeId, clamped)
  return rows.map((row) => decodeRunSummary(row).summary)
}

export function getNodeRunDetailRow(
  db: Database.Database,
  userId: string,
  nodeId: string,
  runId: string,
): ClusterNodeRunDetail {
  const row =
    runId === 'latest'
      ? db
          .prepare<[string, string], RawRunRow>(
            `SELECT ${RUN_COLUMNS} FROM assistant_cluster_runs
             WHERE user_id=? AND node_id=? ORDER BY started_at DESC, rowid DESC LIMIT 1`,
          )
          .get(userId, nodeId)
      : db
          .prepare<[string, string, string], RawRunRow>(
            `SELECT ${RUN_COLUMNS} FROM assistant_cluster_runs
             WHERE user_id=? AND node_id=? AND run_id=? LIMIT 1`,
          )
          .get(userId, nodeId, runId)
  if (!row) throw new AssistantError(404, 'CLUSTER_RUN_NOT_FOUND')
  return decodeRunDetail(row)
}

export function deleteNodeRunRows(db: Database.Database, userId: string, nodeId: string): void {
  db.prepare('DELETE FROM assistant_cluster_runs WHERE user_id=? AND node_id=?').run(userId, nodeId)
}
