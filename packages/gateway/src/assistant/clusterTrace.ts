import { randomUUID } from 'node:crypto'
import type {
  ClusterNodeRunDetail,
  ClusterNodeRunSummary,
  ClusterRunStatus,
  ClusterRunStep,
  ClusterRunTriggerKind,
} from '@openclaude/protocol'
import type { SessionStreamEvent } from '../engine/engineEvents.js'
import { AssistantError } from '../contracts/assistantErrors.js'
import {
  CLUSTER_RUNS_SCHEMA_SQL,
  MAX_NODE_RUNS,
  MAX_RUN_ERROR_CHARS,
  MAX_RUN_INPUT_SUMMARY_CHARS,
  MAX_RUN_OUTPUT_PREVIEW_CHARS,
  MAX_RUN_OUTPUT_TEXT_CHARS,
  MAX_RUN_PROMPT_PREVIEW_CHARS,
  MAX_RUN_STEPS,
  MAX_RUN_STEP_TEXT_CHARS,
  MAX_RUN_SUMMARY_CHARS,
  appendRunStepRow,
  completeNodeRunRow,
  createNodeRunRow,
  deleteNodeRunRows,
  generateClusterRunId,
  getNodeRunDetailRow,
  listNodeRunRows,
  rebindNodeRunJobRow,
  redactTraceText,
  updateNodeRunProgressRow,
  type CompleteNodeRunInput,
  type CreateNodeRunInput,
  type UpdateNodeRunProgressInput,
} from './clusterRunsStore.js'

export {
  CLUSTER_RUNS_SCHEMA_SQL,
  MAX_NODE_RUNS,
  MAX_RUN_ERROR_CHARS,
  MAX_RUN_INPUT_SUMMARY_CHARS,
  MAX_RUN_OUTPUT_PREVIEW_CHARS,
  MAX_RUN_OUTPUT_TEXT_CHARS,
  MAX_RUN_PROMPT_PREVIEW_CHARS,
  MAX_RUN_STEPS,
  MAX_RUN_STEP_TEXT_CHARS,
  MAX_RUN_SUMMARY_CHARS,
  appendRunStepRow,
  completeNodeRunRow,
  createNodeRunRow,
  deleteNodeRunRows,
  generateClusterRunId,
  getNodeRunDetailRow,
  listNodeRunRows,
  rebindNodeRunJobRow,
  redactTraceText,
  updateNodeRunProgressRow,
  type CompleteNodeRunInput,
  type CreateNodeRunInput,
  type UpdateNodeRunProgressInput,
}

export const MAX_TRACKED_TRACE_JOBS = 256 // limit-registered: assistant.cluster-trace-max-jobs
export const CLUSTER_TRACE_FLUSH_THROTTLE_MS = 1_000 // limit-registered: assistant.cluster-trace-flush-throttle-ms

export interface ClusterTraceEventMeta {
  readonly model?: string
  readonly nowMs?: number
}

export type ClusterJobTraceListener = (
  jobId: string,
  event: SessionStreamEvent,
  meta?: ClusterTraceEventMeta,
) => void

const trackedJobs = new Map<string, ClusterJobTraceListener | null>()
let globalTraceListener: ClusterJobTraceListener | null = null

export function setClusterJobTraceListener(listener: ClusterJobTraceListener | null): () => void {
  globalTraceListener = listener
  return () => {
    if (globalTraceListener === listener) globalTraceListener = null
  }
}

export function trackClusterTraceJob(jobId: string, listener?: ClusterJobTraceListener): void {
  const key = jobId.trim()
  if (!key) return
  if (trackedJobs.has(key)) {
    trackedJobs.delete(key)
  } else if (trackedJobs.size >= MAX_TRACKED_TRACE_JOBS) {
    const oldest = trackedJobs.keys().next().value
    if (oldest !== undefined) trackedJobs.delete(oldest)
  }
  trackedJobs.set(key, listener ?? null)
}

export function untrackClusterTraceJob(jobId: string): void {
  const key = jobId.trim()
  if (!key) return
  trackedJobs.delete(key)
}

export function emitClusterStreamEventForJob(
  jobId: string | undefined,
  event: SessionStreamEvent,
  meta?: ClusterTraceEventMeta,
): void {
  if (!jobId) return
  const perJobListener = trackedJobs.get(jobId)
  if (perJobListener === undefined) return
  const target = perJobListener ?? globalTraceListener
  if (!target) return
  try {
    target(jobId, event, meta)
  } catch {
    // Trace collection must never disrupt delegate turn execution.
  }
}

function safeJsonPreview(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return redactTraceText(value, maxChars)
  try {
    return redactTraceText(JSON.stringify(value), maxChars)
  } catch {
    return redactTraceText(String(value), maxChars)
  }
}

function appendBoundedText(prev: string | undefined, chunk: string, maxChars: number): string {
  return redactTraceText(`${prev ?? ''}${chunk}`, maxChars)
}

function formatPlanBlockText(block: {
  text?: string
  explanation?: string
  steps?: Array<{ step: string; status: string }>
}): string {
  const parts: string[] = []
  if (block.explanation?.trim()) parts.push(block.explanation.trim())
  if (block.text?.trim()) parts.push(block.text.trim())
  if (Array.isArray(block.steps)) {
    for (const s of block.steps) parts.push(`- [${s.status}] ${s.step}`)
  }
  return redactTraceText(parts.join('\n'), MAX_RUN_STEP_TEXT_CHARS)
}

function onlyFailedTools(steps: readonly ClusterRunStep[]): boolean {
  const tools = steps.filter(step => step.kind === 'tool')
  return tools.length > 0 && tools.every(step => step.status === 'error')
}

export class ClusterRunTraceAccumulator {
  private readonly steps: ClusterRunStep[] = []
  private readonly toolIndexByCallId = new Map<string, number>()
  private sawToolSuccess = false
  model: string | null
  inputTokens?: number
  outputTokens?: number
  outputTextBuf = ''
  dirty = false
  lastFlushAt: number

  constructor(
    readonly runId: string,
    readonly userId: string,
    readonly nodeId: string,
    initialModel: string | null,
    startedAt: number,
  ) {
    this.model = initialModel
    this.lastFlushAt = startedAt
  }

  getSteps(): readonly ClusterRunStep[] {
    return this.steps.map((s) => ({ ...s }))
  }

  getToolCount(): number {
    let count = 0
    for (const step of this.steps) if (step.kind === 'tool') count += 1
    return count
  }

  allToolsFailed(): boolean {
    return !this.sawToolSuccess && onlyFailedTools(this.steps)
  }

  private pushStep(step: ClusterRunStep): boolean {
    if (this.steps.length >= MAX_RUN_STEPS) return false
    this.steps.push(step)
    this.dirty = true
    return true
  }

  appendManualStep(input: Omit<ClusterRunStep, 'id'>): ClusterRunStep | null {
    const step: ClusterRunStep = {
      id: `step-${randomUUID().slice(0, 8)}`,
      ...input,
      ...(input.text !== undefined ? { text: redactTraceText(input.text, MAX_RUN_STEP_TEXT_CHARS) } : {}),
      ...(input.inputSummary !== undefined
        ? { inputSummary: redactTraceText(input.inputSummary, MAX_RUN_INPUT_SUMMARY_CHARS) }
        : {}),
      ...(input.outputPreview !== undefined
        ? { outputPreview: redactTraceText(input.outputPreview, MAX_RUN_OUTPUT_PREVIEW_CHARS) }
        : {}),
    }
    return this.pushStep(step) ? step : null
  }

  appendMilestoneStep(hint: string, nowMs: number): boolean {
    const cleaned = redactTraceText(hint.trim(), 120)
    if (!cleaned || this.steps.some((s) => s.kind === 'system' && s.label === cleaned)) return false
    return this.pushStep({
      id: `step-${randomUUID().slice(0, 8)}`,
      kind: 'system',
      at: nowMs,
      label: cleaned,
      status: 'done',
    })
  }

  private handleTextOrThinking(kind: 'thinking' | 'text', text: string, nowMs: number): boolean {
    if (!text) return false
    if (kind === 'text' && this.outputTextBuf.length < MAX_RUN_OUTPUT_TEXT_CHARS) {
      this.outputTextBuf = appendBoundedText(this.outputTextBuf, text, MAX_RUN_OUTPUT_TEXT_CHARS)
    }
    const last = this.steps[this.steps.length - 1]
    if (last && last.kind === kind) {
      this.steps[this.steps.length - 1] = {
        ...last,
        finishedAt: nowMs,
        text: appendBoundedText(last.text, text, MAX_RUN_STEP_TEXT_CHARS),
      }
      this.dirty = true
      return true
    }
    return this.pushStep({
      id: `step-${randomUUID().slice(0, 8)}`,
      kind,
      at: nowMs,
      label: kind === 'thinking' ? '思考分析' : '输出回复',
      status: 'done',
      text: redactTraceText(text, MAX_RUN_STEP_TEXT_CHARS),
    })
  }

  private handleToolUse(
    block: { blockId?: string; toolName: string; summary?: string; inputPreview?: string; inputJson?: unknown },
    nowMs: number,
  ): boolean {
    const callId = block.blockId?.trim() || undefined
    const rawInput =
      block.summary ??
      block.inputPreview ??
      (block.inputJson !== undefined ? safeJsonPreview(block.inputJson, MAX_RUN_INPUT_SUMMARY_CHARS) : '')
    const inputSummary = rawInput ? redactTraceText(rawInput, MAX_RUN_INPUT_SUMMARY_CHARS) : undefined
    if (callId) {
      const existingIdx = this.toolIndexByCallId.get(callId)
      if (existingIdx !== undefined) {
        const prev = this.steps[existingIdx]!
        this.steps[existingIdx] = {
          ...prev,
          toolName: block.toolName || prev.toolName,
          label: `调用工具 ${block.toolName || prev.toolName || ''}`.trim(),
          ...(inputSummary ? { inputSummary } : {}),
        }
        this.dirty = true
        return true
      }
    }
    const idx = this.steps.length
    const pushed = this.pushStep({
      id: `step-${randomUUID().slice(0, 8)}`,
      kind: 'tool',
      at: nowMs,
      label: `调用工具 ${block.toolName}`,
      status: 'running',
      ...(callId ? { toolCallId: callId } : {}),
      toolName: block.toolName,
      ...(inputSummary ? { inputSummary } : {}),
    })
    if (pushed && callId) this.toolIndexByCallId.set(callId, idx)
    return pushed
  }

  private handleToolResult(
    block: {
      blockId?: string
      toolUseBlockId?: string
      toolName: string
      isError: boolean
      output?: string
      outputJson?: unknown
      preview?: string
    },
    nowMs: number,
  ): boolean {
    const callId = block.toolUseBlockId?.trim() || block.blockId?.trim() || undefined
    const rawPreview =
      block.preview ??
      block.output ??
      (block.outputJson !== undefined ? safeJsonPreview(block.outputJson, MAX_RUN_OUTPUT_PREVIEW_CHARS) : '')
    const outputPreview = rawPreview ? redactTraceText(rawPreview, MAX_RUN_OUTPUT_PREVIEW_CHARS) : undefined
    const status: 'done' | 'error' = block.isError ? 'error' : 'done'
    // A retry can succeed after the retained step list has filled up.
    if (!block.isError) this.sawToolSuccess = true

    let matchIdx = callId ? this.toolIndexByCallId.get(callId) : undefined
    if (matchIdx === undefined) {
      for (let i = this.steps.length - 1; i >= 0; i--) {
        const candidate = this.steps[i]!
        if (candidate.kind === 'tool' && candidate.status === 'running' && candidate.toolName === block.toolName) {
          matchIdx = i
          break
        }
      }
    }
    if (matchIdx !== undefined) {
      const prev = this.steps[matchIdx]!
      this.steps[matchIdx] = {
        ...prev,
        status,
        finishedAt: nowMs,
        ...(outputPreview !== undefined ? { outputPreview } : {}),
      }
      this.dirty = true
      return true
    }
    return this.pushStep({
      id: `step-${randomUUID().slice(0, 8)}`,
      kind: 'tool',
      at: nowMs,
      finishedAt: nowMs,
      label: `调用工具 ${block.toolName}`,
      status,
      ...(callId ? { toolCallId: callId } : {}),
      toolName: block.toolName,
      ...(outputPreview !== undefined ? { outputPreview } : {}),
    })
  }

  consumeStreamEvent(event: SessionStreamEvent, meta?: ClusterTraceEventMeta): boolean {
    const nowMs = meta?.nowMs ?? Date.now()
    let changed = false
    const nextModel = meta?.model?.trim()
    if (nextModel && nextModel !== this.model) {
      this.model = nextModel
      this.dirty = true
      changed = true
    }
    if (event.kind === 'usage') {
      if (typeof event.usage.inputTokens === 'number') this.inputTokens = event.usage.inputTokens
      if (typeof event.usage.outputTokens === 'number') this.outputTokens = event.usage.outputTokens
      this.dirty = true
      return true
    }
    if (event.kind === 'final') {
      if (typeof event.meta?.inputTokens === 'number') this.inputTokens = event.meta.inputTokens
      if (typeof event.meta?.outputTokens === 'number') this.outputTokens = event.meta.outputTokens
      this.dirty = true
      return true
    }
    if (event.kind === 'error') {
      return (
        this.pushStep({
          id: `step-${randomUUID().slice(0, 8)}`,
          kind: 'error',
          at: nowMs,
          label: '执行异常',
          status: 'error',
          text: redactTraceText(event.error, MAX_RUN_STEP_TEXT_CHARS),
        }) || changed
      )
    }
    if (event.kind !== 'block') return changed
    const block = event.block
    if (block.kind === 'thinking') return this.handleTextOrThinking('thinking', block.text, nowMs) || changed
    if (block.kind === 'text') return this.handleTextOrThinking('text', block.text, nowMs) || changed
    if (block.kind === 'plan') {
      const planText = formatPlanBlockText(block)
      if (!planText) return changed
      const last = this.steps[this.steps.length - 1]
      if (last && last.kind === 'plan') {
        this.steps[this.steps.length - 1] = { ...last, finishedAt: nowMs, text: planText }
        this.dirty = true
        return true
      }
      return (
        this.pushStep({
          id: `step-${randomUUID().slice(0, 8)}`,
          kind: 'plan',
          at: nowMs,
          label: '执行计划',
          status: 'done',
          text: planText,
        }) || changed
      )
    }
    if (block.kind === 'tool_use') return this.handleToolUse(block, nowMs) || changed
    if (block.kind === 'tool_result') return this.handleToolResult(block, nowMs) || changed
    return changed
  }

  overlaySummary(summary: ClusterNodeRunSummary): ClusterNodeRunSummary {
    return {
      ...summary,
      model: this.model ?? summary.model,
      stepCount: this.steps.length,
      toolCount: this.getToolCount(),
      ...(this.inputTokens !== undefined ? { inputTokens: this.inputTokens } : {}),
      ...(this.outputTokens !== undefined ? { outputTokens: this.outputTokens } : {}),
    }
  }

  overlayDetail(detail: ClusterNodeRunDetail): ClusterNodeRunDetail {
    return {
      ...this.overlaySummary(detail),
      promptPreview: detail.promptPreview,
      outputText: this.outputTextBuf || detail.outputText,
      steps: this.getSteps(),
    }
  }
}

export interface ClusterTraceManagerStorePort {
  getNodeRunDetail(userId: string, nodeId: string, runId: string): ClusterNodeRunDetail
  createNodeRun(userId: string, input: Omit<CreateNodeRunInput, 'startedAt'> & { startedAt?: number }): ClusterNodeRunDetail
  updateNodeRunProgress(userId: string, runId: string, input: Omit<UpdateNodeRunProgressInput, 'nowMs'> & { nowMs?: number }): void
  appendRunStep(userId: string, runId: string, step: Omit<ClusterRunStep, 'id'>, nowMs?: number): ClusterRunStep | undefined
  completeNodeRun(userId: string, runId: string, input: Omit<CompleteNodeRunInput, 'finishedAt'> & { finishedAt?: number }): ClusterNodeRunDetail | undefined
}

export class ClusterTraceManager {
  private readonly byJob = new Map<string, ClusterRunTraceAccumulator>()
  private readonly byRunId = new Map<string, ClusterRunTraceAccumulator>()

  constructor(
    private readonly store: ClusterTraceManagerStorePort,
    private readonly now: () => number,
    private readonly emitPush?: (userId: string, jobId?: string) => void,
  ) {}

  startRun(input: {
    userId: string
    nodeId: string
    jobId: string
    sessionKey?: string | null
    triggerKind: ClusterRunTriggerKind
    triggerReason: string
    promptPreview: string
    model: string | null
    nowMs: number
  }): string {
    const runId = generateClusterRunId()
    this.store.createNodeRun(input.userId, {
      runId,
      nodeId: input.nodeId,
      jobId: input.jobId,
      sessionKey: input.sessionKey ?? null,
      triggerKind: input.triggerKind,
      triggerReason: input.triggerReason,
      promptPreview: redactTraceText(input.promptPreview, MAX_RUN_PROMPT_PREVIEW_CHARS),
      model: input.model,
      status: 'running',
      startedAt: input.nowMs,
    })
    const acc = new ClusterRunTraceAccumulator(runId, input.userId, input.nodeId, input.model, input.nowMs)
    this.byJob.set(input.jobId, acc)
    this.byRunId.set(runId, acc)
    trackClusterTraceJob(input.jobId, (jid, ev, meta) => this.onStreamEvent(jid, ev, meta))
    return runId
  }

  private flushProgress(acc: ClusterRunTraceAccumulator, jobId: string, nowMs: number): void {
    this.store.updateNodeRunProgress(acc.userId, acc.runId, {
      steps: acc.getSteps(),
      model: acc.model,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      outputText: acc.outputTextBuf || undefined,
      nowMs,
    })
    acc.lastFlushAt = nowMs
    acc.dirty = false
    this.emitPush?.(acc.userId, jobId)
  }

  onStreamEvent(jobId: string, event: SessionStreamEvent, meta?: ClusterTraceEventMeta): void {
    const acc = this.byJob.get(jobId)
    if (!acc) return
    const nowMs = meta?.nowMs ?? this.now()
    if (!acc.consumeStreamEvent(event, { ...meta, nowMs })) return
    if (nowMs - acc.lastFlushAt >= CLUSTER_TRACE_FLUSH_THROTTLE_MS) {
      this.flushProgress(acc, jobId, nowMs)
    }
  }

  onMilestone(userId: string, jobId: string, fallbackRunId: string | null | undefined, hint: string, nowMs: number): void {
    const acc = this.byJob.get(jobId)
    if (acc) {
      if (acc.appendMilestoneStep(hint, nowMs)) {
        this.store.updateNodeRunProgress(userId, acc.runId, { steps: acc.getSteps(), nowMs })
      }
      return
    }
    if (fallbackRunId) {
      this.store.appendRunStep(userId, fallbackRunId, {
        kind: 'system', at: nowMs, label: hint.slice(0, 120), status: 'done',
      }, nowMs)
    }
  }

  onSteer(userId: string, activeRunId: string | null | undefined, message: string, nowMs: number): void {
    if (!activeRunId) return
    const step = {
      kind: 'steer' as const,
      at: nowMs,
      label: '人工插话纠偏',
      status: 'done' as const,
      text: redactTraceText(message, MAX_RUN_STEP_TEXT_CHARS),
    }
    const acc = this.byRunId.get(activeRunId)
    if (acc) {
      acc.appendManualStep(step)
      this.store.updateNodeRunProgress(userId, acc.runId, { steps: acc.getSteps(), nowMs })
    } else {
      this.store.appendRunStep(userId, activeRunId, step, nowMs)
    }
  }

  rebindJob(oldJobId: string, newJobId: string): void {
    const acc = this.byJob.get(oldJobId)
    untrackClusterTraceJob(oldJobId)
    if (!acc) return
    this.byJob.delete(oldJobId)
    this.byJob.set(newJobId, acc)
    trackClusterTraceJob(newJobId, (jid, ev, meta) => this.onStreamEvent(jid, ev, meta))
  }

  allToolsFailed(userId: string, nodeId: string, jobId: string, runId?: string | null): boolean {
    if (!runId) return false
    const acc = this.byJob.get(jobId)
    if (acc) return acc.runId === runId && acc.allToolsFailed()
    // Reconciliation after restart: never infer failure from a truncated or unrelated trace.
    try {
      const run = this.store.getNodeRunDetail(userId, nodeId, runId)
      return run.jobId === jobId && run.steps.length < MAX_RUN_STEPS && onlyFailedTools(run.steps)
    } catch (err) {
      if (err instanceof AssistantError && err.code === 'CLUSTER_RUN_NOT_FOUND') return false
      throw err
    }
  }

  // The caller releases only after commit: reconciliation needs even unflushed
  // evidence if an inbox write rolls back the entire terminal transaction.
  releaseJob(jobId: string): void {
    untrackClusterTraceJob(jobId)
    const acc = this.byJob.get(jobId)
    if (!acc) return
    this.byJob.delete(jobId)
    this.byRunId.delete(acc.runId)
  }

  completeJob(input: {
    userId: string
    jobId: string
    fallbackRunId?: string | null
    status: Exclude<ClusterRunStatus, 'running'>
    summary: string
    succeeded: boolean
    nowMs: number
  }): { runId?: string; finalModel?: string } {
    const acc = this.byJob.get(input.jobId)
    const runId = acc?.runId ?? input.fallbackRunId ?? undefined
    const finalModel = acc?.model ?? undefined
    if (runId) {
      const outputText =
        acc?.outputTextBuf ||
        (input.succeeded ? redactTraceText(input.summary, MAX_RUN_OUTPUT_TEXT_CHARS) : null)
      this.store.completeNodeRun(input.userId, runId, {
        status: input.status,
        finishedAt: input.nowMs,
        summary: input.summary,
        outputText,
        error: input.succeeded ? null : input.summary,
        model: finalModel,
        inputTokens: acc?.inputTokens,
        outputTokens: acc?.outputTokens,
        steps: acc?.getSteps(),
      })
    }
    return { ...(runId ? { runId } : {}), ...(finalModel ? { finalModel } : {}) }
  }

  overlaySummary(run: ClusterNodeRunSummary): ClusterNodeRunSummary {
    const live = run.status === 'running' ? this.byRunId.get(run.runId) : undefined
    return live ? live.overlaySummary(run) : run
  }

  overlayDetail(run: ClusterNodeRunDetail): ClusterNodeRunDetail {
    const live = run.status === 'running' ? this.byRunId.get(run.runId) : undefined
    return live ? live.overlayDetail(run) : run
  }

  stop(): void {
    for (const jobId of this.byJob.keys()) untrackClusterTraceJob(jobId)
    this.byJob.clear()
    this.byRunId.clear()
  }
}
