import { warnEdgeCleanup } from './edgeCleanup.js'
import {
  type EdgeSandboxLogSink,
  type EdgeSseStartInfo,
  type EdgeSseStreamCallbacks,
  SITE_DB_MAX_BACKUP_BYTES,
  clampSiteApiTimeoutMs,
} from './edgeSharedTypes.js'
import { validateApiResponseMeta, validateApiResultFrame } from './edgeSseStream.js'
import { SitesError } from './types.js'

const SANDBOX_MAX_IPC_EXTRA_BYTES = 128 * 1024
const SANDBOX_MAX_FETCHES_PER_INVOCATION = 16
const SANDBOX_MAX_PG_CALLS_PER_INVOCATION = 64
const SANDBOX_MAX_STDIO_LOG_BYTES = 16 * 1024
const VALID_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
export const SAFE_SITE_PAY_ORDER_NO_RE = /^[A-Za-z0-9_-]{1,64}$/

export type SandboxRunMode = 'api' | 'db-inspect' | 'db-sql' | 'db-backup' | 'db-restore' | 'probe'

export interface SandboxApiResult {
  status: number
  headers: Record<string, string>
  setCookies?: string[]
  body: Buffer
  streamed?: boolean
}

export interface SandboxFetchRequestPayload {
  url: string
  method: string
  headers: Record<string, string>
  bodyBase64: string
  redirect: 'follow' | 'manual' | 'error'
}

export interface SandboxFetchResultPayload {
  ok: boolean
  status: number
  statusText: string
  url: string
  redirected: boolean
  headers: Record<string, string>
  bodyBase64: string
}

export interface ControlPlaneAiChatArgs {
  controlPlaneOrigin: string
  siteOrigin?: string
  slug: string
  visitorToken: string
  body: Record<string, unknown>
  wantStream: boolean
  signal: AbortSignal
  deadlineMs: number
  onFrame: (frame: Record<string, unknown>) => void
  reqId: number
}

export type SitePayOp = 'createOrder' | 'getOrder' | 'listOrders'
export type SitePgOp = 'query' | 'tx'

export interface ControlPlaneSitePgArgs {
  controlPlaneOrigin: string
  edgeSecret: string
  slug: string
  siteId: string
  op: SitePgOp
  payload: Record<string, unknown>
  signal: AbortSignal
  deadlineMs: number
  onFrame: (frame: Record<string, unknown>) => void
  reqId: number
}

export interface ControlPlaneSitePayArgs {
  controlPlaneOrigin: string
  siteOrigin?: string
  edgeSecret: string
  slug: string
  siteId: string
  contentSha256: string
  edgeRevision: number
  forwardedFor?: string
  rawAuthorization?: string
  op: SitePayOp
  payload: Record<string, unknown>
  signal: AbortSignal
  deadlineMs: number
  onFrame: (frame: Record<string, unknown>) => void
  reqId: number
}

export function writeLengthFrame(stream: NodeJS.WritableStream, obj: unknown): void {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  const hdr = Buffer.allocUnsafe(4)
  hdr.writeUInt32BE(payload.length, 0)
  stream.write(hdr)
  stream.write(payload)
}

export function buildSandboxSpawnSpec(args: {
  mode: SandboxRunMode
  bwrapBin: string
  prlimitBin: string
  bwrapArgs: string[]
  cgDir: string | null
  maxResponseBytes: number
}): { spawnCmd: string; spawnArgs: string[]; maxFrameBytes: number } {
  const cpuSec =
    args.mode === 'api' || args.mode === 'db-backup' || args.mode === 'db-restore' ? 30 : 10
  const fsizeLimit =
    args.mode === 'db-backup' || args.mode === 'db-restore'
      ? SITE_DB_MAX_BACKUP_BYTES + 8 * 1024 * 1024
      : SITE_DB_MAX_BACKUP_BYTES
  const prlimitArgs = [
    `--cpu=${cpuSec}`,
    `--fsize=${fsizeLimit}`,
    '--nofile=256',
    '--',
    args.bwrapBin,
    ...args.bwrapArgs,
  ]
  const spawnCmd = args.cgDir ? '/bin/sh' : args.prlimitBin
  const spawnArgs = args.cgDir
    ? [
        '-c',
        'echo "$$" > "$1/cgroup.procs" && shift && exec "$@"',
        '_',
        args.cgDir,
        args.prlimitBin,
        ...prlimitArgs,
      ]
    : prlimitArgs
  const maxFrameBytes =
    args.mode === 'db-backup'
      ? 1024 * 1024
      : args.mode === 'api'
        ? Math.ceil(args.maxResponseBytes / 3) * 4 + SANDBOX_MAX_IPC_EXTRA_BYTES
        : args.maxResponseBytes + SANDBOX_MAX_IPC_EXTRA_BYTES
  return { spawnCmd, spawnArgs, maxFrameBytes }
}

export interface StdioLogCollector {
  onStdout(chunk: Buffer): void
  onStderr(chunk: Buffer): void
  flush(): void
  getStderrText(): string
}

export function createStdioLogCollector(onLog?: EdgeSandboxLogSink): StdioLogCollector {
  let stderrText = ''
  let stdoutBudget = 0
  let stderrBudget = 0
  let stdoutPending = ''
  let stderrPending = ''

  const emitLines = (stream: 'stdout' | 'stderr', pending: string, flushAll: boolean): string => {
    if (!onLog) return flushAll ? '' : pending
    const parts = pending.split(/\r?\n/)
    const remainder = flushAll ? '' : (parts.pop() ?? '')
    for (const line of parts) {
      const trimmed = line.trim()
      if (trimmed) {
        onLog({ stream, level: stream === 'stderr' ? 'error' : 'info', message: trimmed })
      }
    }
    return remainder
  }

  return {
    onStdout(chunk: Buffer) {
      if (!onLog || stdoutBudget >= SANDBOX_MAX_STDIO_LOG_BYTES) return
      const take = Math.min(chunk.length, SANDBOX_MAX_STDIO_LOG_BYTES - stdoutBudget)
      stdoutBudget += take
      stdoutPending = emitLines('stdout', stdoutPending + chunk.toString('utf8', 0, take), false)
    },
    onStderr(chunk: Buffer) {
      const take = Math.min(chunk.length, Math.max(0, SANDBOX_MAX_STDIO_LOG_BYTES - stderrBudget))
      if (take <= 0) return
      stderrBudget += take
      const text = chunk.toString('utf8', 0, take)
      stderrText += text
      if (onLog) stderrPending = emitLines('stderr', stderrPending + text, false)
    },
    flush() {
      if (stdoutPending) stdoutPending = emitLines('stdout', stdoutPending, true)
      if (stderrPending) stderrPending = emitLines('stderr', stderrPending, true)
    },
    getStderrText() {
      return stderrText
    },
  }
}

export interface SandboxIpcSessionConfig {
  slug: string
  mode: SandboxRunMode
  startedAt: number
  initialDeadlineMs: number
  maxFrameBytes: number
  maxResponseBytes: number
  allowPrivateFetch: boolean
  controlPlaneOrigin?: string
  siteOrigin?: string
  edgeSecret?: string
  siteId?: string
  contentSha256?: string
  edgeRevision?: number
  forwardedFor?: string
  rawAuthorization?: string
  sseCallbacks?: EdgeSseStreamCallbacks
  fetchAbortSignal: AbortSignal
  isSettled(): boolean
  scheduleTimeout(ms: number): void
  sendToChild(frame: Record<string, unknown>): void
  finishResolve(val: unknown): void
  finishReject(err: Error): void
  executeFetch(
    reqPayload: SandboxFetchRequestPayload,
    opts: { allowPrivate: boolean; signal: AbortSignal; deadlineMs: number },
  ): Promise<SandboxFetchResultPayload>
  executeAiChat(args: ControlPlaneAiChatArgs): void
  executeSitePay?: (args: ControlPlaneSitePayArgs) => void
  executeSitePg?: (args: ControlPlaneSitePgArgs) => void
}

export interface SandboxIpcMutableState {
  acc: Buffer
  deadlineMs: number
  fetchCount: number
  pgCount: number
  configApplied: boolean
  sseActive: boolean
  sseStartInfo: EdgeSseStartInfo | null
  sseTotalBytes: number
  sseBufferedChunks: Buffer[]
  backupTotalBytes: number
  backupChunks: Buffer[]
}

function sanitizeOutboundHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof v === 'string' &&
      VALID_HEADER_NAME_RE.test(k) &&
      !v.includes('\r') &&
      !v.includes('\n') &&
      !v.includes('\0')
    ) {
      out[k] = v
    }
  }
  return out
}

function dispatchFetchRequestFrame(
  rec: Record<string, unknown>,
  cfg: SandboxIpcSessionConfig,
  state: SandboxIpcMutableState,
): boolean {
  if (cfg.mode !== 'api') {
    cfg.finishReject(new Error('FETCH_FORBIDDEN_IN_DB_MODE'))
    return false
  }
  const reqId = rec.id
  if (typeof reqId !== 'number' || !Number.isSafeInteger(reqId)) {
    cfg.finishReject(new Error('INVALID_FETCH_ID'))
    return false
  }
  state.fetchCount += 1
  if (state.fetchCount > SANDBOX_MAX_FETCHES_PER_INVOCATION) {
    cfg.sendToChild({
      type: 'fetch_res',
      id: reqId,
      error: `FETCH_QUOTA_EXCEEDED: max ${SANDBOX_MAX_FETCHES_PER_INVOCATION} outbound requests per API call`,
    })
    return true
  }
  const fetchRedirect =
    rec.redirect === 'manual' || rec.redirect === 'error' ? rec.redirect : 'follow'
  void cfg
    .executeFetch(
      {
        url: typeof rec.url === 'string' ? rec.url.slice(0, 4096) : '',
        method: typeof rec.method === 'string' ? rec.method : 'GET',
        headers: sanitizeOutboundHeaders(rec.headers),
        bodyBase64: typeof rec.bodyBase64 === 'string' ? rec.bodyBase64 : '',
        redirect: fetchRedirect,
      },
      {
        allowPrivate: cfg.allowPrivateFetch,
        signal: cfg.fetchAbortSignal,
        deadlineMs: state.deadlineMs,
      },
    )
    .then((res) => cfg.sendToChild({ type: 'fetch_res', id: reqId, ...res }))
    .catch((err) =>
      cfg.sendToChild({
        type: 'fetch_res',
        id: reqId,
        error: (err as Error)?.message || 'fetch failed',
      }),
    )
  return true
}

function dispatchAiChatRequestFrame(
  rec: Record<string, unknown>,
  cfg: SandboxIpcSessionConfig,
  state: SandboxIpcMutableState,
): boolean {
  if (cfg.mode !== 'api') {
    cfg.finishReject(new Error('AI_FORBIDDEN_IN_DB_MODE'))
    return false
  }
  const reqId = rec.id
  if (typeof reqId !== 'number' || !Number.isSafeInteger(reqId)) {
    cfg.finishReject(new Error('INVALID_AI_REQ_ID'))
    return false
  }
  state.fetchCount += 1
  if (state.fetchCount > SANDBOX_MAX_FETCHES_PER_INVOCATION) {
    cfg.sendToChild({ type: 'ai_chat_error', id: reqId, error: 'FETCH_QUOTA_EXCEEDED' })
    return true
  }
  const visitorToken = typeof rec.visitorToken === 'string' ? rec.visitorToken.trim() : ''
  if (!cfg.controlPlaneOrigin) {
    cfg.sendToChild({ type: 'ai_chat_error', id: reqId, error: 'CONTROL_PLANE_UNCONFIGURED' })
    return true
  }
  if (!visitorToken) {
    cfg.sendToChild({ type: 'ai_chat_error', id: reqId, error: 'VISITOR_TOKEN_REQUIRED' })
    return true
  }
  const aiBody =
    rec.body && typeof rec.body === 'object' && !Array.isArray(rec.body)
      ? (rec.body as Record<string, unknown>)
      : {}
  cfg.executeAiChat({
    controlPlaneOrigin: cfg.controlPlaneOrigin,
    siteOrigin: cfg.siteOrigin,
    slug: cfg.slug,
    visitorToken,
    body: aiBody,
    wantStream: Boolean(rec.stream),
    signal: cfg.fetchAbortSignal,
    deadlineMs: state.deadlineMs,
    reqId,
    onFrame: cfg.sendToChild,
  })
  return true
}

export function dispatchPayRequestFrame(
  rec: Record<string, unknown>,
  cfg: SandboxIpcSessionConfig,
  state: SandboxIpcMutableState,
): boolean {
  if (cfg.mode !== 'api') {
    cfg.finishReject(new Error('PAY_FORBIDDEN_IN_DB_MODE'))
    return false
  }
  const reqId = rec.id
  if (typeof reqId !== 'number' || !Number.isSafeInteger(reqId)) {
    cfg.finishReject(new Error('INVALID_PAY_REQ_ID'))
    return false
  }
  state.fetchCount += 1
  if (state.fetchCount > SANDBOX_MAX_FETCHES_PER_INVOCATION) {
    cfg.sendToChild({ type: 'pay_res', id: reqId, error: 'FETCH_QUOTA_EXCEEDED' })
    return true
  }
  const op = rec.op
  if (op !== 'createOrder' && op !== 'getOrder' && op !== 'listOrders') {
    cfg.sendToChild({ type: 'pay_res', id: reqId, error: 'INVALID_PAY_OP' })
    return true
  }
  if (
    !cfg.controlPlaneOrigin ||
    !cfg.edgeSecret ||
    !cfg.executeSitePay ||
    !cfg.siteId ||
    cfg.edgeRevision === undefined ||
    !cfg.contentSha256
  ) {
    cfg.sendToChild({ type: 'pay_res', id: reqId, error: 'SITE_PAY_UNCONFIGURED' })
    return true
  }
  const payload =
    rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
      ? (rec.payload as Record<string, unknown>)
      : {}
  if (op === 'getOrder') {
    const orderNo = typeof payload.orderNo === 'string' ? payload.orderNo.trim() : ''
    if (!SAFE_SITE_PAY_ORDER_NO_RE.test(orderNo)) {
      cfg.sendToChild({ type: 'pay_res', id: reqId, error: 'INVALID_ORDER_NO' })
      return true
    }
  }
  // #10: Always bind visitor identity strictly from parent-captured rawAuthorization on createOrder;
  // untrusted sandbox frames can never omit, downgrade, or substitute another visitor's token.
  const boundAuth = op === 'createOrder' ? cfg.rawAuthorization : undefined
  if (boundAuth && /[\r\n\0]/.test(boundAuth)) {
    cfg.sendToChild({ type: 'pay_res', id: reqId, error: 'INVALID_AUTHORIZATION_HEADER' })
    return true
  }
  cfg.executeSitePay({
    controlPlaneOrigin: cfg.controlPlaneOrigin,
    siteOrigin: cfg.siteOrigin,
    edgeSecret: cfg.edgeSecret,
    slug: cfg.slug,
    siteId: cfg.siteId,
    contentSha256: cfg.contentSha256,
    edgeRevision: cfg.edgeRevision,
    ...(cfg.forwardedFor ? { forwardedFor: cfg.forwardedFor } : {}),
    ...(boundAuth ? { rawAuthorization: boundAuth } : {}),
    op,
    payload,
    signal: cfg.fetchAbortSignal,
    deadlineMs: state.deadlineMs,
    reqId,
    onFrame: cfg.sendToChild,
  })
  return true
}

export function dispatchPgRequestFrame(
  rec: Record<string, unknown>,
  cfg: SandboxIpcSessionConfig,
  state: SandboxIpcMutableState,
): boolean {
  if (cfg.mode !== 'api') {
    cfg.finishReject(new Error('PG_FORBIDDEN_IN_DB_MODE'))
    return false
  }
  const reqId = rec.id
  if (typeof reqId !== 'number' || !Number.isSafeInteger(reqId)) {
    cfg.finishReject(new Error('INVALID_PG_REQ_ID'))
    return false
  }
  state.pgCount += 1
  if (state.pgCount > SANDBOX_MAX_PG_CALLS_PER_INVOCATION) {
    cfg.sendToChild({
      type: 'pg_res',
      id: reqId,
      error: `PG_QUOTA_EXCEEDED: max ${SANDBOX_MAX_PG_CALLS_PER_INVOCATION} queries per API call`,
    })
    return true
  }
  const op = rec.op
  if (op !== 'query' && op !== 'tx') {
    cfg.sendToChild({ type: 'pg_res', id: reqId, error: 'INVALID_PG_OP' })
    return true
  }
  if (!cfg.controlPlaneOrigin || !cfg.edgeSecret || !cfg.executeSitePg || !cfg.siteId) {
    cfg.sendToChild({ type: 'pg_res', id: reqId, error: 'SITE_PG_UNCONFIGURED' })
    return true
  }
  const payload =
    rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
      ? (rec.payload as Record<string, unknown>)
      : {}
  cfg.executeSitePg({
    controlPlaneOrigin: cfg.controlPlaneOrigin,
    edgeSecret: cfg.edgeSecret,
    slug: cfg.slug,
    siteId: cfg.siteId,
    op,
    payload,
    signal: cfg.fetchAbortSignal,
    deadlineMs: state.deadlineMs,
    reqId,
    onFrame: cfg.sendToChild,
  })
  return true
}

function dispatchSseFrame(
  rec: Record<string, unknown>,
  cfg: SandboxIpcSessionConfig,
  state: SandboxIpcMutableState,
): 'handled-continue' | 'handled-stop' | 'unhandled' {
  if (cfg.mode !== 'api') return 'unhandled'
  if (rec.type === 'sse_start') {
    if (state.sseActive) {
      cfg.finishReject(new Error('DUPLICATE_SSE_START'))
      return 'handled-stop'
    }
    state.sseStartInfo = validateApiResponseMeta(rec)
    state.sseActive = true
    cfg.sseCallbacks?.onStart(state.sseStartInfo)
    return 'handled-continue'
  }
  if (rec.type === 'sse_chunk') {
    if (!state.sseActive) {
      cfg.finishReject(new Error('SSE_CHUNK_BEFORE_START'))
      return 'handled-stop'
    }
    const dataBuf =
      typeof rec.dataBase64 === 'string'
        ? Buffer.from(rec.dataBase64, 'base64')
        : typeof rec.data === 'string'
          ? Buffer.from(rec.data, 'utf8')
          : Buffer.alloc(0)
    state.sseTotalBytes += dataBuf.length
    if (state.sseTotalBytes > cfg.maxResponseBytes) {
      cfg.finishReject(new Error('IPC_BODY_TOO_LARGE'))
      return 'handled-stop'
    }
    if (dataBuf.length > 0) {
      if (cfg.sseCallbacks) cfg.sseCallbacks.onChunk(dataBuf)
      else state.sseBufferedChunks.push(dataBuf)
    }
    return 'handled-continue'
  }
  if (rec.type === 'sse_end') {
    if (!state.sseActive || !state.sseStartInfo) {
      cfg.finishReject(new Error('SSE_END_BEFORE_START'))
      return 'handled-stop'
    }
    if (cfg.sseCallbacks) {
      cfg.sseCallbacks.onEnd()
      cfg.finishResolve({
        status: state.sseStartInfo.status,
        headers: state.sseStartInfo.headers,
        setCookies: state.sseStartInfo.setCookies,
        body: Buffer.alloc(0),
        streamed: true,
      })
    } else {
      cfg.finishResolve({
        status: state.sseStartInfo.status,
        headers: state.sseStartInfo.headers,
        setCookies: state.sseStartInfo.setCookies,
        body: Buffer.concat(state.sseBufferedChunks),
        streamed: false,
      })
    }
    return 'handled-stop'
  }
  return 'unhandled'
}

function dispatchDbBackupFrame(
  rec: Record<string, unknown>,
  cfg: SandboxIpcSessionConfig,
  state: SandboxIpcMutableState,
): 'handled-continue' | 'handled-stop' | 'unhandled' {
  if (cfg.mode !== 'db-backup') return 'unhandled'
  if (rec.type === 'db_backup_missing') {
    cfg.finishResolve(null)
    return 'handled-stop'
  }
  if (rec.type === 'db_backup_chunk') {
    const part =
      typeof rec.dataBase64 === 'string' ? Buffer.from(rec.dataBase64, 'base64') : Buffer.alloc(0)
    state.backupTotalBytes += part.length
    if (state.backupTotalBytes > cfg.maxResponseBytes) {
      const limitMiB = Math.max(1, Math.round(cfg.maxResponseBytes / (1024 * 1024)))
      cfg.finishReject(
        new SitesError('INVALID_INPUT', `站点数据库备份超出 ${limitMiB} MiB 大小限制`, 413),
      )
      return 'handled-stop'
    }
    if (part.length > 0) state.backupChunks.push(part)
    return 'handled-continue'
  }
  if (rec.type === 'db_backup_end') {
    cfg.finishResolve(Buffer.concat(state.backupChunks))
    return 'handled-stop'
  }
  return 'unhandled'
}

function dispatchTerminalFrame(
  rec: Record<string, unknown>,
  cfg: SandboxIpcSessionConfig,
): boolean {
  if (rec.type === 'error') {
    const msgText = typeof rec.message === 'string' ? rec.message : 'Sandbox execution error'
    if (cfg.mode === 'api') {
      cfg.finishResolve({
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        setCookies: [],
        body: Buffer.from(JSON.stringify({ error: msgText }), 'utf8'),
      })
    } else if (cfg.mode === 'db-backup') {
      cfg.finishReject(
        rec.code === 'BACKUP_TOO_LARGE'
          ? new SitesError('INVALID_INPUT', msgText, 413)
          : new SitesError('INTERNAL', `SQLite 在线备份失败: ${msgText}`, 500),
      )
    } else if (cfg.mode === 'db-restore') {
      const status = rec.code === 'BACKUP_TOO_LARGE' || rec.code === 'DB_TOO_LARGE' ? 413 : 400
      cfg.finishReject(new SitesError('INVALID_INPUT', msgText, status))
    } else {
      cfg.finishReject(new SitesError('INVALID_INPUT', msgText, 400))
    }
    return true
  }
  if (rec.type === 'result') {
    if (cfg.mode === 'api') {
      cfg.finishResolve(validateApiResultFrame(rec, cfg.maxResponseBytes))
    } else if (!rec.payload || typeof rec.payload !== 'object' || Array.isArray(rec.payload)) {
      cfg.finishReject(new Error('INVALID_DB_IPC_PAYLOAD'))
    } else {
      cfg.finishResolve(rec.payload)
    }
    return true
  }
  return false
}

function dispatchSandboxIpcFrame(
  rec: Record<string, unknown>,
  cfg: SandboxIpcSessionConfig,
  state: SandboxIpcMutableState,
): boolean {
  if (rec.type === 'config' && cfg.mode === 'api' && !state.configApplied) {
    state.configApplied = true
    state.deadlineMs = cfg.startedAt + clampSiteApiTimeoutMs(Number(rec.timeoutMs))
    cfg.scheduleTimeout(state.deadlineMs - Date.now())
    return true
  }
  if (rec.type === 'fetch_req') return dispatchFetchRequestFrame(rec, cfg, state)
  if (rec.type === 'ai_chat_req') return dispatchAiChatRequestFrame(rec, cfg, state)
  if (rec.type === 'pay_req') return dispatchPayRequestFrame(rec, cfg, state)
  if (rec.type === 'pg_req') return dispatchPgRequestFrame(rec, cfg, state)
  const sseRes = dispatchSseFrame(rec, cfg, state)
  if (sseRes !== 'unhandled') return sseRes === 'handled-continue'
  const bakRes = dispatchDbBackupFrame(rec, cfg, state)
  if (bakRes !== 'unhandled') return bakRes === 'handled-continue'
  if (dispatchTerminalFrame(rec, cfg)) return false
  cfg.finishReject(new Error('UNKNOWN_IPC_FRAME_TYPE'))
  return false
}

export interface SandboxIpcSession {
  onData(chunk: Buffer): void
  getActiveSseFallback(): SandboxApiResult | null
}

export function createSandboxIpcSession(cfg: SandboxIpcSessionConfig): SandboxIpcSession {
  const state: SandboxIpcMutableState = {
    acc: Buffer.alloc(0),
    deadlineMs: cfg.initialDeadlineMs,
    fetchCount: 0,
    pgCount: 0,
    configApplied: false,
    sseActive: false,
    sseStartInfo: null,
    sseTotalBytes: 0,
    sseBufferedChunks: [],
    backupTotalBytes: 0,
    backupChunks: [],
  }

  return {
    onData(chunk: Buffer) {
      try {
        if (cfg.isSettled()) return
        if (state.acc.length + chunk.length > cfg.maxFrameBytes + 4) {
          cfg.finishReject(new Error('IPC_FRAME_TOO_LARGE'))
          return
        }
        state.acc = Buffer.concat([state.acc, chunk])
        while (state.acc.length >= 4 && !cfg.isSettled()) {
          const len = state.acc.readUInt32BE(0)
          if (len === 0 || len > cfg.maxFrameBytes) {
            cfg.finishReject(new Error('IPC_FRAME_TOO_LARGE'))
            return
          }
          if (state.acc.length < 4 + len) break
          const rawStr = state.acc.subarray(4, 4 + len).toString('utf8')
          state.acc = state.acc.subarray(4 + len)
          const msg = JSON.parse(rawStr) as unknown
          if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
            cfg.finishReject(new Error('INVALID_IPC_MESSAGE'))
            return
          }
          if (!dispatchSandboxIpcFrame(msg as Record<string, unknown>, cfg, state)) return
        }
      } catch (err) {
        cfg.finishReject(err instanceof Error ? err : new Error(String(err)))
      }
    },
    getActiveSseFallback(): SandboxApiResult | null {
      if (!state.sseActive || !cfg.sseCallbacks) return null
      try {
        cfg.sseCallbacks.onEnd()
      } catch (err) {
        warnEdgeCleanup('sse_end', err)
      }
      return {
        status: state.sseStartInfo?.status ?? 200,
        headers: state.sseStartInfo?.headers ?? {},
        setCookies: state.sseStartInfo?.setCookies ?? [],
        body: Buffer.alloc(0),
        streamed: true,
      }
    },
  }
}
