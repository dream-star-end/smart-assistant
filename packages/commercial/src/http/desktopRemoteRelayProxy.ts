/**
 * Master 18445 desktop mTLS proxy bridge for per-lane `remote-relay` Unix sockets.
 *
 * Security invariants:
 * - Served ONLY on master 18445 (egress 18446 strictly 404s in `desktopTlsListener.ts`).
 * - Caller identity (`uid`, `containerDbId`) is verified via device mTLS + `oc-v3` Bearer
 *   by `verifyDesktopIdentity` before reaching these handlers.
 * - Every request verifies lane ownership against `binding.json`:
 *     `String(binding.uid) === String(ctx.uid)` &&
 *     `String(binding.containerDbId) === String(ctx.containerDbId)` &&
 *     `String(binding.operationId).toLowerCase() === ctx.operationId.toLowerCase()`.
 * - Never leaks upstream model credentials; `authorityKeyring` contains ONLY public keys.
 * - Streams `text/event-stream` (SSE) responses unbuffered and aborts upstream on client disconnect.
 */

import { lstat, readFile, readdir } from 'node:fs/promises'
import { type IncomingMessage, type ServerResponse, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import {
  DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS,
  type DesktopRemoteRelayPostPath,
} from './desktopInternalDispatch.js'
import { HttpError, sendJson } from './util.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L0_physical', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'commercial.desktop_remote_relay_proxy', tier, unit, rationale, onHit, owner: 'commercial-http', value }); return _lim.resolve(id) }

const LANE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CONTAINER_ROOT_HEX_RE = /^[a-f0-9]{24}$/
const ALLOWED_POST_SET: ReadonlySet<string> = new Set(DESKTOP_REMOTE_RELAY_ALLOWED_POST_PATHS)
const MAX_BINDING_BYTES = reg('commercial.desktop_remote_relay_proxy.max_binding_bytes', 16 * 1024, 'bytes', 'Maximum size of per-lane binding.json metadata read from disk')
const MAX_KEYRING_BYTES = reg('commercial.desktop_remote_relay_proxy.max_keyring_bytes', 32 * 1024, 'bytes', 'Maximum size of public authorityKeyring payload read from disk')
const MAX_RPC_BODY_BYTES = reg('commercial.desktop_remote_relay_proxy.max_rpc_body_bytes', 16 * 1024 * 1024, 'bytes', 'Maximum HTTP RPC request body proxied to per-lane remote-relay socket')
const DEFAULT_CONTROL_TIMEOUT_MS = reg('commercial.desktop_remote_relay_proxy.default_control_timeout_ms', 120_000, 'ms', 'Default control-plane HTTP RPC timeout to per-lane remote-relay socket', 'L1_protocol')

export interface DesktopRemoteRelayPublicKeyring {
  readonly version: 1
  readonly keyring: string
}

export interface DesktopRemoteRelayBindingContext {
  readonly operationId: string
  readonly uid: number
  readonly containerDbId: string
}

export interface DesktopRemoteRelayRpcContext extends DesktopRemoteRelayBindingContext {
  readonly subPath: DesktopRemoteRelayPostPath
}

export interface DesktopRemoteRelayProxyOptions {
  readonly baseRoot: string
  readonly getAuthorityKeyring?: () => DesktopRemoteRelayPublicKeyring | null
  readonly controlTimeoutMs?: number
}

export interface DesktopRemoteRelayHandlers {
  readonly binding: (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: DesktopRemoteRelayBindingContext,
  ) => Promise<void>
  readonly rpc: (
    req: IncomingMessage,
    res: ServerResponse,
    ctx: DesktopRemoteRelayRpcContext,
  ) => Promise<void>
}

interface ResolvedLaneArtifacts {
  readonly viewDir: string
  readonly laneDir: string
  readonly bindingPath: string
  readonly socketPath: string
}

async function isNonSymlinkDir(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

async function isNonSymlinkFile(filePath: string, maxBytes: number): Promise<boolean> {
  try {
    const st = await lstat(filePath)
    return st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= maxBytes
  } catch {
    return false
  }
}

async function isNonSymlinkSocket(sockPath: string): Promise<boolean> {
  try {
    const st = await lstat(sockPath)
    return st.isSocket() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Locates `<operationId>/binding.json` & `<operationId>/relay.sock` under `baseRoot`,
 * supporting both the direct `<baseRoot>/<operationId>/` layout and the master
 * `RemoteLaneRuntime` per-container layout `<baseRoot>/<24hex>/view/<operationId>/`.
 */
export async function resolveDesktopRemoteRelayLane(
  baseRoot: string,
  operationId: string,
): Promise<ResolvedLaneArtifacts | null> {
  if (!LANE_UUID_RE.test(operationId)) return null
  const normalizedOp = operationId.toLowerCase()

  // 1. Direct layout: <baseRoot>/<operationId>/binding.json
  const directLaneDir = join(baseRoot, normalizedOp)
  const directBinding = join(directLaneDir, 'binding.json')
  if (
    (await isNonSymlinkDir(directLaneDir)) &&
    (await isNonSymlinkFile(directBinding, MAX_BINDING_BYTES))
  ) {
    return {
      viewDir: baseRoot,
      laneDir: directLaneDir,
      bindingPath: directBinding,
      socketPath: join(directLaneDir, 'relay.sock'),
    }
  }

  // 2. Per-container view layout: <baseRoot>/<24hex>/view/<operationId>/binding.json
  let entries: string[]
  try {
    entries = await readdir(baseRoot)
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!CONTAINER_ROOT_HEX_RE.test(entry)) continue
    const containerRoot = join(baseRoot, entry)
    if (!(await isNonSymlinkDir(containerRoot))) continue
    const viewDir = join(containerRoot, 'view')
    if (!(await isNonSymlinkDir(viewDir))) continue
    const laneDir = join(viewDir, normalizedOp)
    const bindingPath = join(laneDir, 'binding.json')
    if (
      (await isNonSymlinkDir(laneDir)) &&
      (await isNonSymlinkFile(bindingPath, MAX_BINDING_BYTES))
    ) {
      return {
        viewDir,
        laneDir,
        bindingPath,
        socketPath: join(laneDir, 'relay.sock'),
      }
    }
  }
  return null
}

async function readBindingJson(bindingPath: string): Promise<Record<string, unknown> | null> {
  if (!(await isNonSymlinkFile(bindingPath, MAX_BINDING_BYTES))) return null
  try {
    const raw = await readFile(bindingPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function isOwnedByDesktop(
  binding: Readonly<Record<string, unknown>>,
  ctx: DesktopRemoteRelayBindingContext,
): boolean {
  const bindingUid = binding.uid
  const bindingContainerDbId = binding.containerDbId
  const bindingOperationId = binding.operationId
  if (
    (typeof bindingUid !== 'string' && typeof bindingUid !== 'number') ||
    (typeof bindingContainerDbId !== 'string' && typeof bindingContainerDbId !== 'number') ||
    typeof bindingOperationId !== 'string'
  ) {
    return false
  }
  return (
    String(bindingUid) === String(ctx.uid) &&
    String(bindingContainerDbId) === String(ctx.containerDbId) &&
    bindingOperationId.toLowerCase() === ctx.operationId.toLowerCase()
  )
}

async function readPublicAuthorityKeyring(
  viewDir: string,
  fallback?: () => DesktopRemoteRelayPublicKeyring | null,
): Promise<DesktopRemoteRelayPublicKeyring | null> {
  for (const filename of ['authority-public.json', 'authority-keyring.json'] as const) {
    const filePath = join(viewDir, filename)
    if (!(await isNonSymlinkFile(filePath, MAX_KEYRING_BYTES))) continue
    try {
      const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'))
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        (parsed as { version?: unknown }).version === 1 &&
        typeof (parsed as { keyring?: unknown }).keyring === 'string' &&
        (parsed as { keyring: string }).keyring.trim().length > 0
      ) {
        return { version: 1, keyring: (parsed as { keyring: string }).keyring }
      }
    } catch {
      // Try next candidate or fallback.
    }
  }
  const fromFallback = fallback?.() ?? null
  if (
    fromFallback &&
    fromFallback.version === 1 &&
    typeof fromFallback.keyring === 'string' &&
    fromFallback.keyring.trim().length > 0
  ) {
    return { version: 1, keyring: fromFallback.keyring }
  }
  return null
}

async function readBoundedRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'remote relay request body too large')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

function proxyPostToRelaySocket(args: {
  req: IncomingMessage
  res: ServerResponse
  socketPath: string
  subPath: DesktopRemoteRelayPostPath
  body: Buffer
  controlTimeoutMs: number
}): Promise<void> {
  const { req, res, socketPath, subPath, body, controlTimeoutMs } = args
  const isStreamPath = subPath === 'stream'

  return new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      resolve()
    }

    const upstreamReq = httpRequest(
      {
        socketPath,
        agent: false,
        method: 'POST',
        path: `/${subPath}`,
        headers: {
          'content-type': 'application/json',
          'content-length': String(body.length),
        },
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502
        const upstreamContentType =
          typeof upstreamRes.headers['content-type'] === 'string'
            ? upstreamRes.headers['content-type']
            : isStreamPath
              ? 'text/event-stream; charset=utf-8'
              : 'application/json'
        const isSse =
          isStreamPath || upstreamContentType.toLowerCase().includes('text/event-stream')

        const outHeaders: Record<string, string> = {
          'content-type': upstreamContentType,
        }
        if (isSse) {
          outHeaders['cache-control'] = 'no-cache, no-transform'
          outHeaders['x-accel-buffering'] = 'no'
        } else if (typeof upstreamRes.headers['content-length'] === 'string') {
          outHeaders['content-length'] = upstreamRes.headers['content-length']
        }

        if (!res.headersSent) {
          res.writeHead(statusCode, outHeaders)
          res.flushHeaders?.()
        }

        const onDrain = (): void => {
          upstreamRes.resume()
        }

        upstreamRes.on('data', (chunk: Buffer) => {
          if (res.destroyed || res.writableEnded) {
            upstreamReq.destroy()
            return
          }
          const ok = res.write(chunk)
          if (!ok) {
            upstreamRes.pause()
            res.once('drain', onDrain)
          }
        })

        upstreamRes.on('end', () => {
          res.removeListener('drain', onDrain)
          if (!res.writableEnded && !res.destroyed) {
            res.end()
          }
          done()
        })

        upstreamRes.on('error', () => {
          res.removeListener('drain', onDrain)
          if (!res.headersSent) {
            sendJson(res, 502, {
              ok: false,
              error: { code: 'REMOTE_RELAY_UPSTREAM_ERROR', message: 'remote relay stream failed' },
            })
          } else if (!res.destroyed) {
            res.destroy()
          }
          done()
        })
      },
    )

    if (isStreamPath) {
      upstreamReq.setTimeout(0)
    } else if (controlTimeoutMs > 0) {
      upstreamReq.setTimeout(controlTimeoutMs, () => {
        upstreamReq.destroy(new Error('REMOTE_RELAY_UPSTREAM_TIMEOUT'))
      })
    }

    const abortUpstream = (): void => {
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy()
      }
      done()
    }

    const onResClose = (): void => {
      if (!res.writableEnded) {
        abortUpstream()
      }
    }

    req.once('aborted', abortUpstream)
    res.once('close', onResClose)

    upstreamReq.on('error', (err) => {
      req.removeListener('aborted', abortUpstream)
      res.removeListener('close', onResClose)
      if (!res.headersSent) {
        const isTimeout = err instanceof Error && err.message === 'REMOTE_RELAY_UPSTREAM_TIMEOUT'
        sendJson(res, isTimeout ? 504 : 502, {
          ok: false,
          error: {
            code: isTimeout ? 'REMOTE_RELAY_TIMEOUT' : 'REMOTE_RELAY_UPSTREAM_ERROR',
            message: isTimeout
              ? 'remote relay request timed out'
              : 'remote relay upstream unavailable',
          },
        })
      } else if (!res.destroyed) {
        res.destroy()
      }
      done()
    })

    upstreamReq.once('close', () => {
      req.removeListener('aborted', abortUpstream)
      res.removeListener('close', onResClose)
    })

    upstreamReq.end(body)
  })
}

export function makeDesktopRemoteRelayHandlers(
  opts: DesktopRemoteRelayProxyOptions,
): DesktopRemoteRelayHandlers {
  const controlTimeoutMs = opts.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS

  return {
    async binding(_req, res, ctx) {
      const lane = await resolveDesktopRemoteRelayLane(opts.baseRoot, ctx.operationId)
      if (!lane) {
        sendJson(res, 404, {
          ok: false,
          error: { code: 'LANE_NOT_FOUND', message: 'remote relay lane not found' },
        })
        return
      }
      const binding = await readBindingJson(lane.bindingPath)
      if (!binding) {
        sendJson(res, 404, {
          ok: false,
          error: { code: 'LANE_NOT_FOUND', message: 'remote relay lane binding not found' },
        })
        return
      }
      if (!isOwnedByDesktop(binding, ctx)) {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'FORBIDDEN', message: 'remote relay lane ownership mismatch' },
        })
        return
      }
      const authorityKeyring = await readPublicAuthorityKeyring(
        lane.viewDir,
        opts.getAuthorityKeyring,
      )
      sendJson(res, 200, {
        ok: true,
        binding,
        authorityKeyring,
      })
    },

    async rpc(req, res, ctx) {
      if (!ALLOWED_POST_SET.has(ctx.subPath)) {
        sendJson(res, 404, {
          ok: false,
          error: { code: 'NOT_FOUND', message: 'not found' },
        })
        return
      }
      const lane = await resolveDesktopRemoteRelayLane(opts.baseRoot, ctx.operationId)
      if (!lane) {
        sendJson(res, 404, {
          ok: false,
          error: { code: 'LANE_NOT_FOUND', message: 'remote relay lane not found' },
        })
        return
      }
      const binding = await readBindingJson(lane.bindingPath)
      if (!binding) {
        sendJson(res, 404, {
          ok: false,
          error: { code: 'LANE_NOT_FOUND', message: 'remote relay lane binding not found' },
        })
        return
      }
      if (!isOwnedByDesktop(binding, ctx)) {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'FORBIDDEN', message: 'remote relay lane ownership mismatch' },
        })
        return
      }
      if (!(await isNonSymlinkSocket(lane.socketPath))) {
        sendJson(res, 404, {
          ok: false,
          error: { code: 'LANE_SOCKET_NOT_FOUND', message: 'remote relay lane socket not found' },
        })
        return
      }
      const body = await readBoundedRequestBody(req, MAX_RPC_BODY_BYTES)
      await proxyPostToRelaySocket({
        req,
        res,
        socketPath: lane.socketPath,
        subPath: ctx.subPath,
        body,
        controlTimeoutMs,
      })
    },
  }
}
