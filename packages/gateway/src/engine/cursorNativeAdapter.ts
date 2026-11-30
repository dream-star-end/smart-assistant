import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { Readable } from 'node:stream'
import {
  CURSOR_ENGINE_MODELS,
  DEFAULT_CURSOR_ENGINE_MODEL,
  type GoalStateSnapshot,
  type OutboundContentBlock,
  synthesizeEmptyFailedToolPreview,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { ExecutionTarget } from '../remoteTarget.js'
import type {
  EngineAdapter,
  EngineCapabilities,
  EngineTurnRun,
  TurnParams,
} from './engineAdapter.js'
import type {
  EngineExternalBillingEvent,
  PartialSnapshot,
  TurnSummary,
  TurnToolEntry,
} from './engineEvents.js'
import { engineSessionId } from './engineSessionId.js'
import type { EngineCreateOpts } from './registry.js'
import { BINARY_BLOCK_OMITTED_NOTICE, countBinaryInputBlocks } from './promptInput.js'
import { createLogger } from '../logger.js'
import { detachChildStdio, killProcessGroup } from '../processGroupShutdown.js'
import { formatPresentOptionsFence } from './presentOptions.js'
import {
  CURSOR_MAX_TURN_PAYLOAD_BYTES,
  getCursorNativeHostDeps,
  tryGetCursorNativeHostDeps,
} from './cursorResumeId.js'
import {
  assistantContentBlocksOf,
  assistantTextOf,
  recordOf,
  textOf,
  usageOf,
  type CursorEvent,
} from './cursorStreamParser.js'
import {
  cursorToolKindOf,
  rawToolIdOf,
  shellIoOf,
  toolFailed,
  toolInputOf,
  toolNameOf,
  toolOutputOf,
} from './cursorToolNormalizer.js'
import {
  CursorPendingKeepaliveSupervisor,
  keepaliveNow,
  shutdownCursorProcess,
} from './cursorProcessSupervisor.js'
import {
  EMPTY_SIGNALS,
  REQUEST_ID_RE,
  buildDurableBillingEvent,
  buildExternalBillingEvent,
  buildTurnSummary,
  closeContentSegments,
  createTurnCtx,
  emitTurnTerminalEvents,
  emitTurnTextBlock,
  nextFallbackToolId,
  safeToolId,
  snapshotOf,
  type TurnCtx,
} from './cursorTurnState.js'

const log = createLogger({ module: 'cursorAdapter' })

const STREAM_TEXT_TYPES = new Set(['text', 'assistant_delta'])
const STREAM_THINKING_TYPES = new Set(['thinking', 'thought', 'thinking_delta'])
const STREAM_TOOL_START_TYPES = new Set(['tool_use', 'tool_start'])
const STREAM_TOOL_RESULT_TYPES = new Set(['tool_result', 'tool_call_update', 'tool_end'])

function streamDeltaTextOf(event: CursorEvent, includeMessage: boolean): unknown {
  if (event.text !== undefined) return event.text
  if (includeMessage && event.message !== undefined) return event.message
  if (event.content !== undefined) return event.content
  return event.delta
}

export class CursorAdapter extends EventEmitter implements EngineAdapter {
  readonly engineId = 'cursor'
  readonly capabilities: EngineCapabilities = {
    billingMode: 'external',
    supportsEffort: false,
    resumeKind: 'cursor-session',
    needsServerRequestId: true,
    historyMode: 'native-resume',
    maxPromptBytes: CURSOR_MAX_TURN_PAYLOAD_BYTES,
    permissionModel: 'forced-unattended',
    emitsCallUsage: false,
    emitsToolInputDeltas: false,
    supportsNativeCompact: false,
    multimodalInput: 'text-only',
  }

  private readonly opts: EngineCreateOpts
  private readonly stableEngineSessionId: string
  private readonly keepalive: CursorPendingKeepaliveSupervisor
  private active: TurnCtx | null = null
  private currentModel: string | undefined
  private currentEffort: string | undefined
  private currentToolsets: string[] | undefined
  private target: ExecutionTarget = { kind: 'local' }
  private drain: Promise<void> = Promise.resolve()
  private readonly ownedContextDirs = new Set<string>()
  private nativeId: string | null
  lastActivityAt = 0
  private platformGoal: GoalStateSnapshot | null = null

  constructor(opts: EngineCreateOpts) {
    super()
    this.opts = { ...opts }
    this.stableEngineSessionId = engineSessionId(opts.sessionKey)
    this.nativeId = opts.resumeSessionId ?? null
    this.setModel(opts.model)
    this.currentToolsets = opts.agentToolsets
    this.keepalive = new CursorPendingKeepaliveSupervisor(
      opts.sessionKey,
      () => {
        const ctx = this.active
        if (!ctx) return null
        return {
          terminal: ctx.terminal,
          abandoned: ctx.abandoned,
          startedAt: ctx.startedAt,
          proc: ctx.proc,
          pending: ctx.pending,
          startedTools: ctx.startedTools,
          tools: ctx.tools,
          onEvent: (event) => ctx.params.onEvent(event),
        }
      },
      () => {
        this.lastActivityAt = Date.now()
        this.emit('activity')
      },
    )
    if (opts.permissionMode && opts.permissionMode !== 'bypassPermissions') {
      log.warn('cursor engine is forced-unattended; requested permissionMode is ignored', {
        sessionKey: opts.sessionKey,
        permissionMode: opts.permissionMode,
      })
    }
  }

  start(): Promise<void> { return Promise.resolve() }

  submitTurn(params: TurnParams): EngineTurnRun {
    this.keepalive.stop()
    let resolve!: (value: TurnSummary | null) => void
    const summary = new Promise<TurnSummary | null>((r) => { resolve = r })
    const ctx = createTurnCtx(params, resolve)
    this.active = ctx
    this.lastActivityAt = Date.now()
    this.drain = new Promise((r) => { ctx.resolveDrain = r })
    const submitted = this.spawnTurn(ctx).catch((err) => {
      if (!ctx.abandoned) {
        this.keepalive.stop()
        this.cleanupContextDir(ctx)
        if (!ctx.terminal) this.finish(ctx, String(err))
        if (this.active === ctx) this.active = null
      }
      ctx.resolveDrain?.()
      ctx.resolveDrain = null
      throw err
    })
    return {
      submitted,
      summary,
      end: () => this.forceEnd(ctx),
      getPartialSnapshot: () => snapshotOf(ctx),
      getPhantomSignals: () => ({ ...EMPTY_SIGNALS }),
      get finalized() { return ctx.terminal },
      get pendingToolCalls() { return ctx.pending.size },
    }
  }

  private cleanupContextDir(ctx: TurnCtx): void {
    const contextDir = ctx.contextDir
    const revokeBrokerHook = ctx.revokeBrokerHook
    ctx.contextDir = null
    ctx.revokeBrokerHook = null
    tryGetCursorNativeHostDeps()?.cleanupContextDir(
      contextDir,
      revokeBrokerHook,
      this.ownedContextDirs,
    )
  }

  private emitOmittedBinaryNotice(ctx: TurnCtx): void {
    const omitted = countBinaryInputBlocks(ctx.params.input)
    if (omitted === 0) return
    log.warn('binary input blocks omitted from text-only cursor prompt', {
      sessionKey: this.opts.sessionKey,
      omitted,
    })
    emitTurnTextBlock(ctx, 'text', BINARY_BLOCK_OMITTED_NOTICE)
    ctx.assistantSegmentClosed = true
  }

  private async spawnTurn(ctx: TurnCtx): Promise<void> {
    this.emitOmittedBinaryNotice(ctx)
    const host = getCursorNativeHostDeps()
    try {
      const launch = await host.prepareTurnLaunch({
        opts: this.opts,
        params: ctx.params,
        engineId: this.engineId,
        currentModel: this.currentModel,
        nativeId: this.nativeId,
        platformGoal: this.platformGoal,
        ownedContextDirs: this.ownedContextDirs,
        onTurnEvent: (event) => { if (!ctx.terminal) ctx.params.onEvent(event) },
        setContextDir: (dir) => { ctx.contextDir = dir },
        setRevokeBrokerHook: (revoke) => { ctx.revokeBrokerHook = revoke },
        setNativeId: (id) => { this.nativeId = id },
      })
      ctx.promptInputsKey = launch.promptInputsKey
      ctx.elidedPlatformContext = launch.elidedPlatformContext

      const proc = spawn(launch.bin, launch.args, {
        cwd: launch.discoveryCwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        env: launch.env,
      })
      ctx.proc = proc
      if (ctx.abandoned) {
        killProcessGroup(proc, 'SIGKILL')
        detachChildStdio(proc)
        try { proc.unref() } catch (err) { void err }
        this.keepalive.stop()
        this.cleanupContextDir(ctx)
        return
      }
      this.emit('spawn', { resumed: launch.resumeId !== null })
      this.attachProcessHandlers(ctx, proc)
    } catch (err) {
      this.cleanupContextDir(ctx)
      throw err
    }
  }

  private attachProcessHandlers(
    ctx: TurnCtx,
    proc: ChildProcessByStdio<null, Readable, Readable>,
  ): void {
    let buffer = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      this.lastActivityAt = Date.now()
      this.emit('activity')
      buffer += chunk
      for (;;) {
        const n = buffer.indexOf('\n')
        if (n < 0) break
        const line = buffer.slice(0, n).trim()
        buffer = buffer.slice(n + 1)
        if (line) this.handleLine(ctx, line)
      }
    })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk: string) => {
      this.lastActivityAt = Date.now()
      this.emit('activity')
      if (ctx.stderr.length < 32768) ctx.stderr += chunk.slice(0, 32768 - ctx.stderr.length)
    })
    proc.once('error', (err) => {
      if (ctx.abandoned) return
      this.keepalive.stop()
      this.cleanupContextDir(ctx)
      if (!ctx.terminal) this.finish(ctx, String(err))
      this.emit('error', err)
    })
    proc.once('close', (code, signal) => {
      this.handleProcessClose(ctx, buffer, code, signal)
    })
  }

  private handleProcessClose(
    ctx: TurnCtx,
    trailingBuffer: string,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (ctx.abandoned) return
    this.keepalive.stop()
    ctx.procClosed = true
    if (trailingBuffer.trim()) this.handleLine(ctx, trailingBuffer.trim())
    this.flushPendingAssistant(ctx, false)
    this.cleanupContextDir(ctx)
    ctx.resolveDrain?.()
    ctx.resolveDrain = null
    if (!ctx.terminal) {
      let detail = ctx.resultSeen
        ? ctx.resultDetail
        : ctx.error || ctx.stderr.trim() || `Cursor CLI exited with code ${String(code)}`
      if (ctx.resultSeen && code !== 0 && !detail) {
        detail = ctx.stderr.trim() || `Cursor CLI exited with code ${String(code)}`
      }
      this.finish(ctx, detail)
    }
    this.emit('exit', { code, signal, crashed: !ctx.interrupted && code !== 0 })
    if (this.active === ctx) this.active = null
  }

  private handleAssistantEvent(ctx: TurnCtx, event: CursorEvent): void {
    const blocks = assistantContentBlocksOf(event)
    if (blocks.some((block) => block.kind === 'thinking')) {
      const textBlocks = blocks.filter((block) => block.kind === 'text')
      const aggregatedText = textBlocks.map((block) => block.text).join('')
      const skipText =
        textBlocks.length > 0 &&
        Boolean(ctx.assistantPartialText) &&
        aggregatedText === ctx.assistantPartialText
      for (const block of blocks) {
        if (block.kind === 'text' && skipText) continue
        emitTurnTextBlock(ctx, block.kind, block.text, block.kind === 'text')
      }
      if (textBlocks.length > 0) {
        ctx.assistantPartialText = ''
        ctx.pendingAssistantText = null
      }
      return
    }
    const value = assistantTextOf(event)
    if (!value) return
    const partialDelta =
      recordOf(event.message) !== null &&
      typeof event.timestamp_ms === 'number' &&
      event.model_call_id === undefined
    if (partialDelta && value === ctx.assistantPartialText && ctx.assistantPartialText) {
      ctx.pendingAssistantText = value
    } else if (partialDelta) {
      ctx.assistantPartialText += value
      emitTurnTextBlock(ctx, 'text', value)
    } else {
      if (value !== ctx.assistantPartialText) emitTurnTextBlock(ctx, 'text', value, true)
      ctx.assistantPartialText = ''
    }
  }

  private handleToolCallEvent(ctx: TurnCtx, event: CursorEvent): void {
    if (cursorToolKindOf(event) === 'getMcpToolsToolCall') return
    if (textOf(event.subtype).toLowerCase() === 'completed') this.toolResult(ctx, event)
    else this.toolStart(ctx, event)
  }

  private handleResultEvent(ctx: TurnCtx, event: CursorEvent): void {
    const failed =
      event.is_error === true ||
      ['error', 'failed', 'failure'].includes(textOf(event.subtype).toLowerCase())
    ctx.resultSeen = true
    ctx.resultDetail = failed
      ? textOf(event.error ?? event.result ?? event.message) || ctx.error || 'Cursor CLI error'
      : ctx.error
  }

  private updateSessionIdFromEvent(ctx: TurnCtx, event: CursorEvent): void {
    const sid = typeof event.session_id === 'string' ? event.session_id : ''
    if (!sid) return
    if (sid !== this.nativeId) this.nativeId = sid
    if (!ctx.sessionIdEmitted) {
      ctx.sessionIdEmitted = true
      this.emit('session_id', sid)
    }
  }

  private handleErrorEvent(ctx: TurnCtx, event: CursorEvent): void {
    if (ctx.creditExhausted) return
    ctx.error = textOf(event.message ?? event.error ?? event.data) || 'Cursor CLI error'
  }

  private dispatchStreamEvent(ctx: TurnCtx, type: string, event: CursorEvent): void {
    if (type === 'assistant') { this.handleAssistantEvent(ctx, event); return }
    if (STREAM_TEXT_TYPES.has(type)) {
      emitTurnTextBlock(ctx, 'text', streamDeltaTextOf(event, false))
      return
    }
    if (STREAM_THINKING_TYPES.has(type)) {
      emitTurnTextBlock(ctx, 'thinking', streamDeltaTextOf(event, true))
      return
    }
    if (type === 'tool_call') { this.handleToolCallEvent(ctx, event); return }
    if (STREAM_TOOL_START_TYPES.has(type)) { this.toolStart(ctx, event); return }
    if (STREAM_TOOL_RESULT_TYPES.has(type)) { this.toolResult(ctx, event); return }
    if (type === 'error') { this.handleErrorEvent(ctx, event); return }
    if (type === 'result') this.handleResultEvent(ctx, event)
  }

  private handleLine(ctx: TurnCtx, line: string): void {
    let event: CursorEvent
    try {
      event = JSON.parse(line) as CursorEvent
    } catch (err) {
      this.emit('parse_error', { line, err })
      return
    }
    this.updateSessionIdFromEvent(ctx, event)
    const type = textOf(event.type).toLowerCase()
    const reported = usageOf(event)
    if (reported) {
      ctx.usage = reported
      void this.maybeAbortForCredits(ctx)
    }
    const aggregateBoundary =
      type === 'retry' ||
      (type === 'interaction_query' && textOf(event.subtype).toLowerCase() === 'request')
    this.flushPendingAssistant(ctx, aggregateBoundary)
    this.dispatchStreamEvent(ctx, type, event)
  }

  private flushPendingAssistant(ctx: TurnCtx, aggregateBoundary: boolean): void {
    const value = ctx.pendingAssistantText
    if (value === null) return
    ctx.pendingAssistantText = null
    if (aggregateBoundary) {
      ctx.assistantPartialText = ''
      return
    }
    ctx.assistantPartialText += value
    emitTurnTextBlock(ctx, 'text', value)
  }

  private toolStart(ctx: TurnCtx, event: CursorEvent, rawIdOverride?: string): void {
    const rawId = rawIdOverride ?? (rawToolIdOf(event) || nextFallbackToolId(ctx))
    const id = safeToolId(ctx, rawId)
    const name = toolNameOf(event)
    const input = toolInputOf(event)
    if (ctx.tools.has(id) || ctx.silentToolIds.has(id)) return
    this.flushPendingAssistant(ctx, false)
    if (name === 'PresentOptions') {
      ctx.silentToolIds.add(id)
      ctx.presentOptionsCount += 1
      if (ctx.presentOptionsCount <= 4) {
        const fence = formatPresentOptionsFence(input)
        if (fence) emitTurnTextBlock(ctx, 'text', fence.endsWith('\n') ? fence : `${fence}\n`, true)
      }
      return
    }
    closeContentSegments(ctx)
    const now = Date.now()
    const tool: TurnToolEntry = {
      toolUseId: id, blockId: id, toolName: name,
      inputJson: structuredClone(input), inputPreview: textOf(input).slice(0, 500),
      output: '', completed: false, isError: false, durationMs: 0, ts: now, arrivedAt: now,
      eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
    }
    ctx.tools.set(id, tool)
    ctx.pending.add(id)
    ctx.startedTools.set(id, keepaliveNow())
    ctx.params.toolUseIdToName.set(id, name)
    const block: OutboundContentBlock = {
      kind: 'tool_use', blockId: id, toolName: name,
      inputJson: structuredClone(input), inputPreview: tool.inputPreview, partial: false,
    }
    ctx.params.onEvent({ kind: 'block', block })
    ctx.params.onEvent({
      kind: 'tool_use_detected',
      tool: { name, id, input: recordOf(structuredClone(input)) ?? {} },
    })
    this.keepalive.ensureStarted()
  }

  private toolResult(ctx: TurnCtx, event: CursorEvent): void {
    const rawId = rawToolIdOf(event) || nextFallbackToolId(ctx)
    const id = safeToolId(ctx, rawId)
    if (!ctx.tools.has(id) && !ctx.silentToolIds.has(id)) this.toolStart(ctx, event, rawId)
    if (ctx.silentToolIds.delete(id)) return
    const tool = ctx.tools.get(id)
    if (!tool || tool.completed) return
    const { output, outputJson } = toolOutputOf(event)
    const isError = toolFailed(event)
    let preview = output.slice(0, 500)
    if (isError && !preview.trim()) {
      preview = synthesizeEmptyFailedToolPreview({
        toolName: tool.toolName,
        engine: 'cursor',
        taskId: textOf(recordOf(tool.inputJson)?.task_id),
        status: textOf(event.status || 'failed') || 'failed',
      })
    }
    const terminationReason = isError ? ('tool_error' as const) : undefined
    const exitCode = cursorToolKindOf(event) === 'shellToolCall' ? shellIoOf(event).exitCode : undefined
    const now = Date.now()
    Object.assign(tool, {
      output: preview || output, outputJson: structuredClone(outputJson),
      completed: true, isError, durationMs: now - (ctx.startedTools.get(id) ?? now), ts: now,
    })
    ctx.pending.delete(id)
    if (ctx.pending.size === 0) this.keepalive.stop()
    ctx.params.onEvent({
      kind: 'block',
      block: {
        kind: 'tool_result', toolUseBlockId: id, toolName: tool.toolName,
        isError, output: preview || output, outputJson: structuredClone(outputJson), preview,
      },
    })
    ctx.params.onEvent({
      kind: 'tool_result_detected',
      result: {
        toolUseId: id, toolName: tool.toolName, preview, isError,
        durationMs: tool.durationMs, inputPreview: tool.inputPreview,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(terminationReason ? { terminationReason } : {}),
      },
    })
  }

  private abortTurnForCredits(ctx: TurnCtx, detail: string): void {
    if (ctx.terminal || ctx.creditExhausted) return
    ctx.creditExhausted = true
    ctx.error = detail
    if (ctx.proc && !ctx.proc.killed) killProcessGroup(ctx.proc, 'SIGINT')
  }

  private async maybeAbortForCredits(ctx: TurnCtx): Promise<void> {
    if (ctx.creditExhausted || ctx.terminal) return
    const budget = ctx.params.creditBudgetFen
    if (budget === undefined || !ctx.usage) return
    const host = tryGetCursorNativeHostDeps()
    if (!host) return
    const check = await host.checkCreditBudget({
      modelId: this.currentModel,
      usage: {
        inputTokens: ctx.usage.input_tokens ?? 0,
        outputTokens: ctx.usage.output_tokens ?? 0,
        cacheReadTokens: ctx.usage.cache_read_input_tokens ?? 0,
        cacheCreationTokens: ctx.usage.cache_creation_input_tokens ?? 0,
      },
      budgetFen: budget,
    })
    if (this.active !== ctx || ctx.terminal || ctx.creditExhausted) return
    if (check.abort) this.abortTurnForCredits(ctx, check.detail)
  }

  private finish(ctx: TurnCtx, detail: string | null): void {
    this.keepalive.stop()
    if (ctx.terminal) return
    ctx.terminal = true
    const host = getCursorNativeHostDeps()
    const formatted = host.formatTurnFailure({
      detail, creditExhausted: ctx.creditExhausted, interrupted: ctx.interrupted,
      sessionId: this.opts.sessionId, sessionKey: this.opts.sessionKey,
      traceId: ctx.params.traceId, requestId: ctx.params.requestId,
    })
    const status: EngineExternalBillingEvent['status'] = ctx.creditExhausted
      ? 'success'
      : formatted.cls ? 'unavailable' : detail ? 'error' : 'success'
    if (ctx.params.requestId && REQUEST_ID_RE.test(ctx.params.requestId)) {
      const durationMs = Date.now() - ctx.startedAt
      this.emit(
        'external_billing',
        buildExternalBillingEvent(ctx, this.opts, status, formatted.cls, formatted.errorClass, detail, durationMs),
      )
      this.emit('billing', buildDurableBillingEvent(ctx, this.stableEngineSessionId, status, durationMs))
    }
    emitTurnTerminalEvents(ctx, formatted.safeDetail, formatted.errorClass, formatted.creditExhaustedDetail, detail)
    const shouldPersistEnvelope =
      !ctx.creditExhausted && !detail && !ctx.interrupted && !ctx.abandoned &&
      !ctx.elidedPlatformContext && Boolean(this.nativeId) && Boolean(ctx.promptInputsKey)
    if (shouldPersistEnvelope) {
      host.writeResumedEnvelopeState({
        sessionKey: this.opts.sessionKey, resumeId: this.nativeId!,
        inputsKey: ctx.promptInputsKey!, updatedAt: Date.now(),
      })
    }
    ctx.params.sessionTotals.turns += 1
    ctx.resolve(buildTurnSummary(ctx, formatted.safeDetail, formatted.errorClass, detail))
  }

  private forceEnd(ctx: TurnCtx): void {
    this.keepalive.stop()
    if (ctx.terminal) return
    ctx.terminal = true
    ctx.resolve(null)
    if (!ctx.proc || ctx.proc.killed) {
      this.cleanupContextDir(ctx)
      return
    }
    killProcessGroup(ctx.proc, 'SIGTERM')
  }

  interrupt(): boolean {
    this.keepalive.stop()
    const c = this.active
    if (!c?.proc || c.proc.killed) return false
    c.interrupted = true
    killProcessGroup(c.proc, 'SIGINT')
    return true
  }

  async shutdown(): Promise<void> {
    this.keepalive.stop()
    const ctx = this.active
    if (!ctx) return
    if (ctx.procClosed) {
      this.cleanupContextDir(ctx)
      await this.waitForOutputDrain()
      return
    }
    await shutdownCursorProcess({
      sessionKey: this.opts.sessionKey,
      closeBarrier: this.drain,
      getProc: () => ctx.proc,
      abandonTurn: (proc, detail) => this.abandonTurn(ctx, proc, detail),
    })
  }

  private abandonTurn(
    ctx: TurnCtx,
    proc: ChildProcessByStdio<null, Readable, Readable> | null,
    detail: string,
  ): void {
    ctx.abandoned = true
    this.keepalive.stop()
    if (proc) detachChildStdio(proc)
    this.cleanupContextDir(ctx)
    if (!ctx.terminal) this.finish(ctx, detail)
    ctx.resolveDrain?.()
    ctx.resolveDrain = null
    if (this.active === ctx) this.active = null
    if (proc) {
      try { proc.unref() } catch (err) { void err }
    }
  }

  waitForOutputDrain(): Promise<void> { return this.drain }
  get nativeSessionId(): string | null { return this.nativeId }
  clearSessionId(): void {
    this.nativeId = null
    tryGetCursorNativeHostDeps()?.clearResumedEnvelopeState(this.opts.sessionKey)
  }
  setResumeSessionId(sessionId: string): void { this.nativeId = sessionId }
  setModel(model: string | undefined): void {
    const selected = model ?? DEFAULT_CURSOR_ENGINE_MODEL
    if (!CURSOR_ENGINE_MODELS.some((entry) => entry.id === selected)) {
      throw new Error(`Cursor model '${selected}' is not allowlisted`)
    }
    this.currentModel = selected
  }
  get model(): string | undefined { return this.currentModel }
  setEffortLevel(level: string | undefined): void {
    if (level !== undefined && level !== this.currentEffort) {
      log.warn('cursor engine has no reasoning-effort knob; effort level stashed and ignored', {
        sessionKey: this.opts.sessionKey, effortLevel: level,
      })
    }
    this.currentEffort = level
  }
  get effortLevel(): string | undefined { return this.currentEffort }
  setTraceId(_traceId: string | undefined): void {}
  setGoalState(goal: GoalStateSnapshot | null): Promise<void> {
    this.platformGoal = goal ? structuredClone(goal) : null
    return Promise.resolve()
  }
  getPlatformGoalForTest(): GoalStateSnapshot | null { return this.platformGoal }
  updateConfig(config: OpenClaudeConfig): void { this.opts.config = config }
  setToolsets(toolsets: string[] | undefined): void { this.currentToolsets = toolsets }
  get toolsets(): string[] | undefined { return this.currentToolsets }
  setExecutionTarget(target: ExecutionTarget): void {
    if (target.kind !== 'local') throw new Error('Cursor engine supports local execution only')
    this.target = target
  }
  get executionTarget(): ExecutionTarget { return this.target }
  sendPermissionResponse(): boolean { return false }
  getPartialSnapshot(): PartialSnapshot { return snapshotOf(this.active) }
  get pendingToolCalls(): number { return this.active?.pending.size ?? 0 }
  get isRunning(): boolean {
    return Boolean(this.active?.proc && !this.active.proc.killed && !this.active.terminal)
  }
  getBoundRepoBinding(): null { return null }
}
