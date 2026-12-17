/** Private forensic projection. Never serialize a runner, event, error, stack,
 * prompt or provider message wholesale. One scope per attempt, not per model. */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:os'
import { isKnownTurnErrorCode, REMOTE_DRIVER_BACKEND } from '@openclaude/protocol'
import { classifyRunError } from '../errorClassify.js'
import type { EngineAdapter, TurnParams } from './engineAdapter.js'
import { engineFailureJournal, type FailureJournal } from './failureJournal.js'

type Stage =
  | 'create' | 'preheat' | 'renew' | 'submit' | 'submitted' | 'stream' | 'runner'
  | 'parse' | 'overflow' | 'exit' | 'retry' | 'remote_terminal' | 'pool'
  | 'summary' | 'summary_rejected' | 'terminal' | 'interrupt' | 'shutdown' | 'finalize'
  | 'idle_timeout' | 'idle_failure' | 'phantom' | 'compact' | 'handoff'

export interface EngineFailure {
  stage: Stage
  error?: unknown
  code?: string
  secondaryCode?: string
  bytes?: number
  exitCode?: number | null
  signal?: string | null
  retry?: number
}

export type RecordEngineFailure = (failure: EngineFailure) => void

interface FailureContext extends Pick<TurnParams,
  'traceId' | 'requestId' | 'turnKey' | 'engineAttempt' | 'timingDispatch'> {
  engineId: string
  remote: boolean
  sessionKey?: string
  operationId?: string
  generation?: string
  expectedStop?: () => boolean
}

const digest = (s?: string) => s ? createHash('sha256').update(s).digest('hex').slice(0, 24) : undefined
const number = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) ? n : undefined
const id = (s?: string) => s && /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(s) ? s : undefined

// Provider text frequently includes argv, HTTP bodies, bearer tokens or model output.
function codeOf(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 96) return undefined
  if (Object.hasOwn(constants.errno, raw) || isKnownTurnErrorCode(raw.toLowerCase())) return raw
  if (/^(?:auth|other|model_authority|remote_native_unavailable|unknown|PREHEAT_DEADLINE|ENGINE_NOT_ENABLED|IDLE_TURN_TIMEOUT|IDLE_TURN_NO_RESULT|NO_RESPONSE|IDLE_TIMEOUT|MODEL_AUTHORITY_EXPIRED|MODEL_CONFIG_CHANGED|STALE_RESUME_ID|MODEL_SWITCH_NATIVE_COMPACTION_(?:UNAVAILABLE|TOO_LARGE))$/.test(raw)) return raw
  if (/^(?:REMOTE|ERR|RUNNER|CC5?|AG|CODEX|PI|ZCODE|GROK|ANTIGRAVITY|ENGINE|TURN|MCP|UND_ERR)_[A-Z0-9_]+$/.test(raw) &&
      !/(?:SECRET|PASSWORD|BEARER|API_KEY|PRIVATE_KEY|COOKIE|CREDENTIALS?_[A-Z0-9]{12})/.test(raw)) return raw
  return undefined
}

function frameLocations(stack: unknown): string[] | undefined {
  if (typeof stack !== 'string') return undefined
  // Node's first line is the untrusted message. Keep source locations only,
  // dropping usernames, directories, function names and code excerpts.
  const frames: string[] = []
  for (const line of stack.slice(0, 8192).split('\n').slice(1, 24)) {
    if (!/^\s+at /.test(line)) continue
    const loc = /[\\/](\w[\w.-]{0,79}\.[cm]?[jt]s:\d{1,8}:\d{1,8})\)?$/.exec(line)
    if (loc) frames.push(loc[1])
    if (frames.length === 6) break
  }
  return frames.length ? frames : undefined
}

function projectCause(err: unknown) {
  const obj = err && typeof err === 'object' ? err as NodeJS.ErrnoException & { status?: unknown; rpcCode?: unknown } : undefined
  const detail = typeof err === 'string' ? err : obj?.message
  const text = typeof detail === 'string' ? detail.slice(0, 4096) : ''
  const status = number(obj?.status)
  const classification = classifyRunError(text).code
  return {
    name: typeof obj?.name === 'string' && /^[A-Z][a-zA-Z]{0,42}(?:Error|Exception)$/.test(obj.name)
      ? obj.name : err instanceof Error ? 'Error' : typeof err,
    code: codeOf(obj?.code) ?? codeOf(text) ?? codeOf(/\bREMOTE_SOCKET_[A-Z0-9_]{1,80}\b/.exec(text)?.[0]),
    errno: number(obj?.errno), rpcCode: number(obj?.rpcCode),
    httpStatus: status && status >= 400 && status <= 599 ? status : undefined,
    classification: classification === 'unknown' ? undefined : classification,
    detailHash: digest(text),
    frames: err instanceof Error ? frameLocations(obj?.stack) : undefined,
  }
}

function causes(error: unknown) {
  const result = []
  const seen = new Set<unknown>()
  while (error != null && result.length < 4 && !seen.has(error)) {
    seen.add(error)
    try {
      result.push(projectCause(error))
      error = error instanceof Error ? error.cause : undefined
    } catch {
      // A throwing getter or proxy is not allowed to mask the original failure.
      result.push({ name: 'unreadable' })
      break
    }
  }
  return result.length ? result : undefined
}

export function createFailureRecorder(
  ctx: FailureContext,
  journal: Pick<FailureJournal, 'append'> = engineFailureJournal,
): RecordEngineFailure {
  let attemptId: string | undefined
  const seen = new Map<Stage, Set<string>>()
  let sequence = 0
  return (failure) => {
    try {
      const { stage, code, signal } = failure
      if (ctx.expectedStop?.() || /^(?:user_cancelled|system_interrupt|service_restart)$/i.test(code ?? '')) return
      const previous = seen.get(stage) ?? new Set<string>()
      // A malformed stream must not crowd out its eventual exit or summary.
      if (previous.size >= (stage === 'parse' ? 1 : 3)) return
      const projection = {
        stage, code: codeOf(code), secondaryCode: codeOf(failure.secondaryCode),
        bytes: number(failure.bytes), exitCode: number(failure.exitCode),
        signal: signal && Object.hasOwn(constants.signals, signal) ? signal : undefined,
        retry: number(failure.retry), causes: causes(failure.error),
      }
      const key = JSON.stringify(projection)
      if (previous.has(key)) return
      previous.add(key)
      seen.set(stage, previous)
      attemptId ??= randomUUID()
      const row = JSON.stringify({
        v: 1, timestampMs: Date.now(), attemptId, seq: ++sequence,
        engine: typeof ctx.engineId === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(ctx.engineId) ? ctx.engineId : 'unknown',
        operationId: id(ctx.operationId),
        generation: ctx.generation && /^[1-9][0-9]{0,15}$/.test(ctx.generation) ? ctx.generation : undefined,
        location: ctx.remote ? 'remote' : 'local',
        traceId: id(ctx.traceId), dispatchId: id(ctx.timingDispatch?.dispatchId),
        dispatchAttempt: number(ctx.timingDispatch?.attemptNo), engineAttempt: number(ctx.engineAttempt),
        sessionHash: digest(ctx.sessionKey), turnHash: digest(ctx.turnKey), requestHash: digest(ctx.requestId),
        ...projection,
      })
      journal.append(`${row}\n`)
    } catch {
      // Best effort side channel. Never become the runner's terminal error.
      return
    }
  }
}

export function runnerFailureRecorder(
  runner: EngineAdapter,
  sessionKey?: string,
  context?: Omit<FailureContext, 'engineId' | 'remote' | 'sessionKey'>,
): RecordEngineFailure {
  return createFailureRecorder({
    ...context, sessionKey, engineId: runner.engineId,
    remote: Boolean(runner.executionBackend) || runner.executionTarget?.kind === 'remote',
    operationId: runner.executionBackend?.operationId,
    generation: runner.executionBackend?.kind === REMOTE_DRIVER_BACKEND ? runner.executionBackend.generation : undefined,
  })
}
