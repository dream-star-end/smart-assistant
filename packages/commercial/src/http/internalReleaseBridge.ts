/** Host-owned release control bridge for isolated Agent containers.
 *
 * The handler is intentionally narrow: it authenticates the container, checks
 * a host-side UID allowlist, then invokes the fixed oc-lease CLI with a typed
 * argv list. It never accepts a shell command, a DB path, or deploy arguments.
 */
import { releaseAllowedUids, releaseBridgeEnabled, releaseCliSetting } from '../configRegistry/releaseRuntime.js'
import { spawn } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isRecord, readBoundedJson } from '@openclaude/kernel'
import {
  RELEASE_BRIDGE_RIDE_PATH,
  RELEASE_BRIDGE_STATUS_PATH,
  type ReleaseBridgeStatusResponse,
  type ReleaseRideRequest,
} from '@openclaude/protocol'
import {
  ContainerIdentityError,
  type ContainerIdentityRepo,
  makeContainerRequestVerifier,
} from '../auth/containerIdentity.js'
import {
  HttpError,
  REQUEST_ID_HEADER,
  ensureRequestId,
  sendError,
  sendJson,
  setSecurityHeaders,
} from './util.js'

const MAX_BODY_BYTES = 64 * 1024 // limit-registered: commercial.release_bridge.max_body_bytes
const MAX_OUTPUT_BYTES = 64 * 1024 // limit-registered: commercial.release_bridge.max_output_bytes
const DEFAULT_TIMEOUT_MS = 20_000 // limit-registered: commercial.release_bridge.default_timeout_ms
const SHA_RE = /^[0-9a-f]{40}$/
const SESSION_RE = /^agent:[A-Za-z0-9_-]{1,64}:webchat:dm:[A-Za-z0-9_-]{1,128}$/
const TICKET_RE = /^[A-Z0-9]+-[0-9]+$/

export interface InternalReleaseBridgeDeps {
  identityRepo: ContainerIdentityRepo
  env?: NodeJS.ProcessEnv
  cliPath?: string
  timeoutMs?: number
  runCli?: (
    args: string[],
    timeoutMs: number,
  ) => Promise<{ code: number; stdout: string; stderr: string }>
}

export type InternalReleaseBridgeHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { hostUuid: string; boundIp: string },
) => Promise<void>

function allowedUid(env: NodeJS.ProcessEnv | undefined, uid: number): boolean {
  const raw = releaseAllowedUids(env)
  if (!raw) return false
  return raw
    .split(',')
    .map((v) => v.trim())
    .some((v) => v === String(uid))
}

function normalizeString(value: unknown, max = 256): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.length <= max ? trimmed : undefined
}

function parseRideBody(body: Record<string, unknown>): ReleaseRideRequest {
  if (body.resource !== 'deploy:selfhost' || body.mode !== 'ride') {
    throw new HttpError(400, 'BAD_REQUEST', 'release bridge only accepts deploy:selfhost ride')
  }
  const sha = normalizeString(body.sha, 40)
  const pr = body.pr === undefined ? undefined : Number(body.pr)
  if ((sha ? 1 : 0) + (pr === undefined ? 0 : 1) !== 1) {
    throw new HttpError(400, 'BAD_REQUEST', 'exactly one of sha or pr is required')
  }
  if (sha && !SHA_RE.test(sha))
    throw new HttpError(400, 'BAD_REQUEST', 'sha must be 40 lowercase hex characters')
  if (pr !== undefined && (!Number.isSafeInteger(pr) || pr < 1 || pr > 999_999_999)) {
    throw new HttpError(400, 'BAD_REQUEST', 'pr must be a positive integer')
  }
  const lane = body.lane === undefined ? undefined : body.lane
  if (lane !== undefined && lane !== 'auto' && lane !== 'fast' && lane !== 'full') {
    throw new HttpError(400, 'BAD_REQUEST', 'lane must be auto, fast, or full')
  }
  const autoMerge = body.autoMerge === undefined ? undefined : body.autoMerge
  if (autoMerge !== undefined && typeof autoMerge !== 'boolean') {
    throw new HttpError(400, 'BAD_REQUEST', 'autoMerge must be boolean')
  }
  if (autoMerge === true && pr === undefined) {
    throw new HttpError(400, 'BAD_REQUEST', 'autoMerge requires pr')
  }
  const mergeMethod = body.mergeMethod === undefined ? undefined : body.mergeMethod
  if (
    mergeMethod !== undefined &&
    mergeMethod !== 'squash' &&
    mergeMethod !== 'merge' &&
    mergeMethod !== 'rebase'
  ) {
    throw new HttpError(400, 'BAD_REQUEST', 'mergeMethod is invalid')
  }
  const lockHead = normalizeString(body.lockHead, 40)
  if (lockHead && !SHA_RE.test(lockHead))
    throw new HttpError(400, 'BAD_REQUEST', 'lockHead is invalid')
  if (
    (mergeMethod !== undefined || lockHead !== undefined) &&
    (pr === undefined || autoMerge !== true)
  ) {
    throw new HttpError(400, 'BAD_REQUEST', 'mergeMethod/lockHead require pr + autoMerge')
  }
  const ticket = normalizeString(body.ticket, 96)
  if (ticket && !TICKET_RE.test(ticket))
    throw new HttpError(400, 'BAD_REQUEST', 'ticket is invalid')
  const callback = body.callback === undefined ? 'auto' : body.callback
  if (callback !== 'auto' && callback !== 'none')
    throw new HttpError(400, 'BAD_REQUEST', 'callback is invalid')
  const callbackSession = normalizeString(body.callbackSession, 256)
  if (callbackSession && !SESSION_RE.test(callbackSession)) {
    throw new HttpError(400, 'BAD_REQUEST', 'callbackSession is invalid')
  }
  // Never let the host process environment implicitly choose the callback
  // destination for an untrusted container request.
  if (callback === 'auto' && !callbackSession) {
    throw new HttpError(400, 'BAD_REQUEST', 'callback=auto requires callbackSession')
  }
  const onSuccess = body.onSuccess === undefined ? undefined : body.onSuccess
  if (onSuccess !== undefined && onSuccess !== 'notice' && onSuccess !== 'verify') {
    throw new HttpError(400, 'BAD_REQUEST', 'onSuccess is invalid')
  }
  if (onSuccess !== undefined && callback !== 'auto') {
    throw new HttpError(400, 'BAD_REQUEST', 'onSuccess requires callback=auto')
  }
  return {
    resource: 'deploy:selfhost',
    mode: 'ride',
    ...(sha ? { sha } : { pr }),
    ...(lane ? { lane } : {}),
    ...(autoMerge !== undefined ? { autoMerge } : {}),
    ...(mergeMethod ? { mergeMethod } : {}),
    ...(lockHead ? { lockHead } : {}),
    ...(ticket ? { ticket } : {}),
    callback,
    ...(callbackSession ? { callbackSession } : {}),
    ...(onSuccess ? { onSuccess } : {}),
  }
}

function cliArgsForRide(request: ReleaseRideRequest, uid: number): string[] {
  const args = [
    'register',
    '--resource',
    request.resource,
    '--mode',
    request.mode,
    '--uid',
    String(uid),
  ]
  if (request.sha) args.push('--sha', request.sha)
  else args.push('--pr', String(request.pr))
  if (request.lane) args.push('--lane', request.lane)
  if (request.autoMerge) args.push('--auto-merge')
  if (request.mergeMethod) args.push('--merge-method', request.mergeMethod)
  if (request.lockHead) args.push('--lock-head', request.lockHead)
  if (request.ticket) args.push('--ticket', request.ticket)
  if (request.callback) args.push('--callback', request.callback)
  if (request.callbackSession) args.push('--callback-session', request.callbackSession)
  if (request.onSuccess) args.push('--on-success', request.onSuccess)
  return args
}

async function defaultRunCli(
  cliPath: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv | undefined,
) {
  return await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(cliPath, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Without an explicit override Node inherits the host environment at spawn.
      ...(env === undefined ? {} : { env }),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout = `${stdout}${chunk}`.slice(-MAX_OUTPUT_BYTES)
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr = `${stderr}${chunk}`.slice(-MAX_OUTPUT_BYTES)
    })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new HttpError(504, 'RELEASE_BRIDGE_TIMEOUT', 'host lease command timed out'))
    }, timeoutMs)
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(new HttpError(503, 'RELEASE_BRIDGE_UNAVAILABLE', err.message.slice(0, 240)))
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

function receiptFromOutput(output: string): { leaseId?: string; lane?: 'auto' | 'fast' | 'full' } {
  const id = /lease\s+([A-Za-z0-9_-]{4,128})\s+已登记/i.exec(output)?.[1]
  const lane = /\blane=(auto|fast|full)\b/.exec(output)?.[1] as 'auto' | 'fast' | 'full' | undefined
  return { ...(id ? { leaseId: id } : {}), ...(lane ? { lane } : {}) }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body: unknown
  try {
    body = await readBoundedJson(req, MAX_BODY_BYTES, { emptyValue: {} })
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', 'request body must be valid JSON')
  }
  if (!isRecord(body)) throw new HttpError(400, 'BAD_REQUEST', 'request body must be an object')
  return body
}

export function makeInternalReleaseBridgeHandler(
  deps: InternalReleaseBridgeDeps,
): InternalReleaseBridgeHandler {
  const env = deps.env
  const cliPath =
    deps.cliPath ?? releaseCliSetting(env) ?? '/opt/openclaude/scripts/oc-lease.sh'
  const runCli = deps.runCli ?? ((args, timeoutMs) => defaultRunCli(cliPath, args, timeoutMs, env))
  const verifyRequest = makeContainerRequestVerifier(deps.identityRepo)
  return async (req, res, ctx) => {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)
    const url = new URL(req.url ?? '/', 'http://release.invalid')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    try {
      if (!releaseBridgeEnabled(env)) {
        throw new HttpError(404, 'NOT_FOUND', 'release bridge disabled')
      }
      const identity = await verifyRequest(req, ctx).catch((err) => {
        if (err instanceof ContainerIdentityError)
          throw new HttpError(401, 'UNAUTHORIZED', 'container identity verification failed')
        throw err
      })
      if (!allowedUid(env, identity.userId))
        throw new HttpError(403, 'FORBIDDEN', 'release bridge is not enabled for this user')
      const method = (req.method ?? 'GET').toUpperCase()
      if (path === RELEASE_BRIDGE_RIDE_PATH) {
        if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'POST only')
        const request = parseRideBody(await readBody(req))
        const result = await runCli(
          cliArgsForRide(request, identity.userId),
          deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        )
        const output = `${result.stdout}\n${result.stderr}`.trim().slice(-MAX_OUTPUT_BYTES)
        if (result.code !== 0)
          throw new HttpError(
            409,
            'RELEASE_BRIDGE_REJECTED',
            output || 'lease registration rejected',
          )
        sendJson(res, 200, { ok: true, ...receiptFromOutput(result.stdout), output })
        return
      }
      if (path === RELEASE_BRIDGE_STATUS_PATH) {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'GET only')
        const args = ['status', '--json']
        const resource = url.searchParams.get('resource')
        const id = url.searchParams.get('id')
        if (!id) throw new HttpError(400, 'BAD_REQUEST', 'id is required')
        if (resource) {
          if (resource !== 'deploy:selfhost')
            throw new HttpError(400, 'BAD_REQUEST', 'resource is invalid')
          args.push('--resource', resource)
        }
        if (!/^[A-Za-z0-9_-]{4,128}$/.test(id))
          throw new HttpError(400, 'BAD_REQUEST', 'id is invalid')
        args.push('--id', id, '--uid', String(identity.userId))
        const result = await runCli(args, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
        if (result.code !== 0)
          throw new HttpError(503, 'RELEASE_BRIDGE_UNAVAILABLE', result.stderr.slice(-400))
        let parsed: unknown
        try {
          parsed = JSON.parse(result.stdout)
        } catch {
          throw new HttpError(502, 'RELEASE_BRIDGE_BAD_RESPONSE', 'lease status was not JSON')
        }
        if (!isRecord(parsed))
          throw new HttpError(502, 'RELEASE_BRIDGE_BAD_RESPONSE', 'lease status shape invalid')
        const response = {
          ok: true,
          leases: Array.isArray(parsed.leases) ? parsed.leases : [],
          prLeases: Array.isArray(parsed.pr_leases) ? parsed.pr_leases : [],
          // The bridge is per-lease. Train/outbox are host-global projections
          // and must never cross the container/user boundary.
          trains: [],
          outboxPending: [],
        } satisfies ReleaseBridgeStatusResponse
        sendJson(res, 200, response)
        return
      }
      throw new HttpError(404, 'NOT_FOUND', 'release bridge route not found')
    } catch (err) {
      const httpErr =
        err instanceof HttpError ? err : new HttpError(500, 'INTERNAL', 'release bridge failed')
      sendError(res, httpErr.status, httpErr.code, httpErr.message, requestId)
    }
  }
}
