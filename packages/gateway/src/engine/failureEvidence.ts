/** Private forensic projection. Never serialize a runner, event, error, stack,
 * prompt or provider message wholesale. One scope per attempt, not per model. */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:os'
import { isKnownTurnErrorCode, REMOTE_DRIVER_BACKEND } from '@openclaude/protocol'
import { classifyRunError } from '../execEnv/errorClassify.js'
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
const SECRET_CODE_RE = /(?:SECRET|PASSWORD|BEARER|API_KEY|PRIVATE_KEY|COOKIE|CREDENTIALS?_[A-Z0-9]{12})/
const SAFE_PREFIXED_CODE_RE =
  /^(?:REMOTE|ERR|RUNNER|CC5?|AG|CODEX|PI|ZCODE|GROK|ANTIGRAVITY|ENGINE|TURN|MCP|UND_ERR|UPSTREAM|MODEL|BOX|CURSOR_SAND_BOX|ACCOUNT_POOL|DISPATCH|SINK|LIVENESS|IDLE|AUTOMATIC|TRANSIENT|PROMPT|BODY|PAYLOAD|CONTEXT|RATE|INSUFFICIENT|AUTH|NETWORK|STREAM|SOCKET|SIGNAL|EXIT|HTTP|CONVERSATION)_[A-Z0-9_]+$/
const EMBEDDED_PREFIXED_CODE_RE =
  /\b(?:REMOTE|ERR|RUNNER|CC5?|AG|CODEX|PI|ZCODE|GROK|ANTIGRAVITY|ENGINE|TURN|MCP|UND_ERR|UPSTREAM|MODEL|BOX|CURSOR_SAND_BOX|ACCOUNT_POOL|DISPATCH|SINK|LIVENESS|IDLE|AUTOMATIC|TRANSIENT|PROMPT|BODY|PAYLOAD|CONTEXT|RATE|INSUFFICIENT|AUTH|NETWORK|STREAM|SOCKET|SIGNAL|EXIT|HTTP|CONVERSATION)_[A-Z0-9_]{2,72}\b/g
const EMBEDDED_ERRNO_RE =
  /\b(EAI_AGAIN|E(?:TIMEDOUT|CONNRESET|CONNREFUSED|CONNABORTED|PIPE|NOTFOUND|NETUNREACH|HOSTUNREACH|SOCKETTIMEDOUT|NOENT|ACCES|PERM|BUSY|AGAIN|MFILE|NFILE|NOMEM|NOSPC|ISDIR|NOTDIR))\b/
const HTTP_STATUS_IN_TEXT_RE =
  /(?:unexpected\s+status|API\s+Error:|HTTP\/?\d?(?:\.\d)?|status(?:\s*code)?[\s:=]+|returned\s+status|response\s+status)\s*([45]\d{2})\b/i
const EXIT_CODE_IN_TEXT_RE =
  /(?:\bexit(?:ed)?(?:\s+with)?(?:\s+code)?[\s:=]+(\d{1,3})\b|\(code\s+(\d{1,3})\))/i
const SIGNAL_IN_TEXT_RE =
  /(?:\b(?:terminated\s+by\s+|killed\s+by\s+)?signal[\s:=]+(SIG[A-Z0-9]{2,12})\b|被信号\s*(SIG[A-Z0-9]{2,12})\b)/i

const SEMANTIC_PROSE_RULES: ReadonlyArray<{ readonly re: RegExp; readonly code: string }> = [
  { re: /\bbound\s+codex\s+account\s+is\s+not\s+active\b/i, code: 'CODEX_ACCOUNT_NOT_ACTIVE' },
  { re: /\bno\s+(?:active|available)\s+antigravity\s+account\b/i, code: 'ANTIGRAVITY_NO_ACCOUNT' },
  {
    re: /\b(?:conversation|thread|session)\b[^\n]{0,120}\bnot\s+found\b|\bno\s+conversation\s+found\b/i,
    code: 'STALE_RESUME_ID',
  },
  { re: /\bhit\s+your\s+usage\s+limit\b|\busage[_ ]?limit(?:[_ ]?(?:reached|exceeded))?\b/i, code: 'CODEX_USAGE_LIMIT' },
  { re: /\bengine\s+turn\s+ended\s+without\s+summary\b/i, code: 'RUNNER_NO_SUMMARY' },
  { re: /子进程意外退出|\bprocess\s+exited\s+unexpectedly\b/i, code: 'RUNNER_UNEXPECTED_EXIT' },
  { re: /\bstream\s+(?:ended|closed)\s+(?:unexpectedly|prematurely)\b|\bunexpected\s+eof\b/i, code: 'STREAM_UNEXPECTED_EOF' },
  { re: /\bsocket\s+hang\s+up\b/i, code: 'SOCKET_HANG_UP' },
  { re: /\bfetch\s+failed\b/i, code: 'FETCH_FAILED' },
]

function codeOf(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 96) return undefined
  if (Object.hasOwn(constants.errno, raw) || isKnownTurnErrorCode(raw.toLowerCase())) return raw
  if (/^(?:auth|other|model_authority|remote_native_unavailable|unknown|PREHEAT_DEADLINE|ENGINE_NOT_ENABLED|IDLE_TURN_TIMEOUT|IDLE_TURN_NO_RESULT|NO_RESPONSE|IDLE_TIMEOUT|MODEL_AUTHORITY_EXPIRED|MODEL_CONFIG_CHANGED|STALE_RESUME_ID|MODEL_SWITCH_NATIVE_COMPACTION_(?:UNAVAILABLE|TOO_LARGE)|CONVERSATION_NOT_FOUND)$/.test(raw)) return raw
  if (SAFE_PREFIXED_CODE_RE.test(raw) && !SECRET_CODE_RE.test(raw)) return raw
  return undefined
}

function validHttpStatus(value: unknown): number | undefined {
  const n = number(value)
  return n !== undefined && n >= 400 && n <= 599 ? n : undefined
}

function extractHttpStatus(
  obj: (NodeJS.ErrnoException & { status?: unknown; statusCode?: unknown; httpStatus?: unknown }) | undefined,
  text: string,
): number | undefined {
  const fromObj = validHttpStatus(obj?.status) ?? validHttpStatus(obj?.statusCode) ?? validHttpStatus(obj?.httpStatus)
  if (fromObj !== undefined) return fromObj
  const match = HTTP_STATUS_IN_TEXT_RE.exec(text)
  return match ? validHttpStatus(Number(match[1])) : undefined
}

function extractExitCodeFromText(text: string): number | undefined {
  const match = EXIT_CODE_IN_TEXT_RE.exec(text)
  if (!match) return undefined
  const raw = Number(match[1] ?? match[2])
  return Number.isSafeInteger(raw) && raw >= 0 && raw <= 255 ? raw : undefined
}

function extractSignalFromText(text: string): string | undefined {
  const match = SIGNAL_IN_TEXT_RE.exec(text)
  const raw = (match?.[1] ?? match?.[2])?.toUpperCase()
  return raw && Object.hasOwn(constants.signals, raw) ? raw : undefined
}

function extractEmbeddedCode(text: string): string | undefined {
  EMBEDDED_PREFIXED_CODE_RE.lastIndex = 0
  for (const match of text.matchAll(EMBEDDED_PREFIXED_CODE_RE)) {
    const valid = codeOf(match[0])
    if (valid) return valid
  }
  const errnoMatch = EMBEDDED_ERRNO_RE.exec(text)
  if (errnoMatch) return errnoMatch[1]
  for (const rule of SEMANTIC_PROSE_RULES) {
    if (rule.re.test(text)) return rule.code
  }
  return undefined
}

function buildCauseSignature(parts: {
  code?: string
  httpStatus?: number
  exitCode?: number
  signal?: string
  classification?: string
  errno?: number
  rpcCode?: number
}): string | undefined {
  const tokens: string[] = []
  if (parts.code) tokens.push(parts.code)
  if (parts.httpStatus !== undefined && parts.code !== `HTTP_${parts.httpStatus}`) {
    tokens.push(`http=${parts.httpStatus}`)
  }
  if (parts.signal && parts.code !== `SIGNAL_${parts.signal}`) {
    tokens.push(`sig=${parts.signal}`)
  }
  if (parts.exitCode !== undefined && parts.code !== `EXIT_${parts.exitCode}`) {
    tokens.push(`exit=${parts.exitCode}`)
  }
  if (parts.classification && parts.classification.toUpperCase() !== parts.code) {
    tokens.push(parts.classification)
  }
  if (parts.errno !== undefined) tokens.push(`errno=${parts.errno}`)
  if (parts.rpcCode !== undefined) tokens.push(`rpc=${parts.rpcCode}`)
  return tokens.length ? tokens.join('|').slice(0, 96) : undefined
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

interface ProjectedCause {
  name: string
  code?: string
  errno?: number
  rpcCode?: number
  httpStatus?: number
  exitCode?: number
  signal?: string
  classification?: string
  signature?: string
  detailHash?: string
  frames?: string[]
}

function projectCause(err: unknown): ProjectedCause {
  const obj = err && typeof err === 'object'
    ? err as NodeJS.ErrnoException & { status?: unknown; statusCode?: unknown; httpStatus?: unknown; rpcCode?: unknown }
    : undefined
  const detail = typeof err === 'string' ? err : obj?.message
  const text = typeof detail === 'string' ? detail.slice(0, 4096) : ''
  const httpStatus = extractHttpStatus(obj, text)
  const exitCode = extractExitCodeFromText(text)
  const extractedSignal = extractSignalFromText(text)
  const rawClassification = classifyRunError(text).code
  const classification = rawClassification === 'unknown' ? undefined : rawClassification
  const resolvedCode =
    codeOf(obj?.code) ??
    codeOf(text) ??
    extractEmbeddedCode(text) ??
    (extractedSignal ? `SIGNAL_${extractedSignal}` : undefined) ??
    (exitCode !== undefined ? `EXIT_${exitCode}` : undefined) ??
    (httpStatus !== undefined ? `HTTP_${httpStatus}` : undefined) ??
    (classification ? classification.toUpperCase() : undefined)
  const errno = number(obj?.errno)
  const rpcCode = number(obj?.rpcCode)
  const signature = buildCauseSignature({
    code: resolvedCode,
    httpStatus,
    exitCode,
    signal: extractedSignal,
    classification,
    errno,
    rpcCode,
  })
  return {
    name: typeof obj?.name === 'string' && /^[A-Z][a-zA-Z]{0,42}(?:Error|Exception)$/.test(obj.name)
      ? obj.name
      : err instanceof Error
        ? 'Error'
        : typeof err === 'string' && resolvedCode
          ? 'StringError'
          : typeof err,
    code: resolvedCode,
    errno,
    rpcCode,
    httpStatus,
    exitCode,
    signal: extractedSignal,
    classification,
    signature,
    detailHash: digest(text),
    frames: err instanceof Error ? frameLocations(obj?.stack) : undefined,
  }
}

function causes(error: unknown): ProjectedCause[] | undefined {
  const result: ProjectedCause[] = []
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

function refineSecondaryCode(
  rawSecondary: string | undefined,
  resolvedCode: string | undefined,
  primaryCause: ProjectedCause | undefined,
): string | undefined {
  if (rawSecondary !== 'other' && rawSecondary !== 'unknown') return rawSecondary
  const candidates = [primaryCause?.code, primaryCause?.classification]
  for (const candidate of candidates) {
    if (candidate && candidate.toLowerCase() !== resolvedCode?.toLowerCase()) {
      return candidate
    }
  }
  return resolvedCode ? undefined : rawSecondary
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
      const projectedCauses = causes(failure.error)
      const primaryCause = projectedCauses?.[0]
      const resolvedCode = codeOf(code) ?? primaryCause?.code ?? primaryCause?.classification
      const resolvedSecondary = refineSecondaryCode(
        codeOf(failure.secondaryCode),
        resolvedCode,
        primaryCause,
      )
      const resolvedSignal =
        signal && Object.hasOwn(constants.signals, signal) ? signal : primaryCause?.signal
      const projection = {
        stage,
        code: resolvedCode,
        secondaryCode: resolvedSecondary,
        bytes: number(failure.bytes),
        exitCode: number(failure.exitCode) ?? primaryCause?.exitCode,
        signal: resolvedSignal,
        retry: number(failure.retry),
        causes: projectedCauses,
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
