/**
 * v3 commercial container-local Codex relay.
 *
 * Codex CLI uses Authorization for its upstream OpenAI/Codex token, while the
 * master internal listener uses Authorization for oc-v3 container identity.
 * Therefore the CLI must first call this loopback-only container gateway
 * endpoint.  The container gateway moves the upstream Authorization into a
 * private header and authenticates to master with OPENCLAUDE_V3_CONTAINER_TOKEN.
 */

import { masterRequestSettings } from './settings/containerRuntime.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'

import { sendJson } from '@openclaude/kernel'
import { CODEX_RELAY_PREFIX, TRACE_ID_HEADER } from '@openclaude/protocol'

import { codexRelayTrace } from './telemetry/relayBindings.js'
import { codexRelayEvidence } from './relayReceipt/codexRelayEvidence.js'
import { CODEX_REPLAY_HEADER, noteCodexReplay } from './relayReceipt/codexReplayReceipt.js'

export const V3_CODEX_RELAY_PREFIX = CODEX_RELAY_PREFIX
export const V3_CODEX_UPSTREAM_AUTH_HEADER = 'x-openclaude-upstream-authorization'

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

export interface V3CodexRelayConfig {
  masterBaseUrl: string
  containerToken: string
}

type FetchLike = (
  input: string,
  init: RequestInit & { duplex?: 'half' },
) => Promise<Response>

export function readV3CodexRelayConfig(
  env: NodeJS.ProcessEnv = masterRequestSettings(),
): V3CodexRelayConfig | null {
  const base = env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
  const token = env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim()
  if (!base || !token) return null
  return {
    masterBaseUrl: base.replace(/\/+$/, ''),
    containerToken: token,
  }
}

import { isLoopbackRemoteAddress } from './contracts/skillLocalRelay.js'
export { isLoopbackRemoteAddress } from './contracts/skillLocalRelay.js'

function appendHeader(headers: Headers, key: string, value: string | string[] | undefined): void {
  if (value === undefined) return
  if (Array.isArray(value)) {
    for (const v of value) headers.append(key, v)
    return
  }
  headers.set(key, value)
}

function buildForwardHeaders(req: IncomingMessage, containerToken: string): Headers {
  const headers = new Headers()
  const upstreamAuthorization = req.headers.authorization
  for (const [rawKey, rawValue] of Object.entries(req.headers)) {
    const key = rawKey.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(key)) continue
    if (key === 'host' || key === 'content-length') continue
    if (key === 'authorization') continue
    // Never trust a caller-supplied private header; overwrite it below from
    // the original Authorization value observed on this loopback request.
    if (key === V3_CODEX_UPSTREAM_AUTH_HEADER || key === CODEX_REPLAY_HEADER) continue
    // The turn trace comes only from the registry below (OCV5-580), never from the caller.
    if (key === TRACE_ID_HEADER) continue
    appendHeader(headers, rawKey, rawValue)
  }
  const traceId = codexRelayTrace(req.headers['x-codex-turn-metadata'])
  if (traceId) headers.set(TRACE_ID_HEADER, traceId)
  headers.set('authorization', `Bearer ${containerToken}`)
  if (typeof upstreamAuthorization === 'string' && upstreamAuthorization.trim().length > 0) {
    headers.set(V3_CODEX_UPSTREAM_AUTH_HEADER, upstreamAuthorization)
  }
  return headers
}

function copyResponseHeaders(from: Headers, res: ServerResponse): void {
  from.forEach((value, rawKey) => {
    const key = rawKey.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(key)) return
    if (key === 'content-length' || key === CODEX_REPLAY_HEADER) return
    res.setHeader(rawKey, value)
  })
}

function closeIfHeadersAlreadySent(res: ServerResponse, err: unknown): boolean {
  if (res.writableEnded) return true
  if (!res.headersSent) return false
  res.destroy(err instanceof Error ? err : undefined)
  return true
}

export async function handleV3CodexRelayLocal(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: V3CodexRelayConfig,
  opts: { fetchImpl?: FetchLike } = {},
): Promise<void> {
  if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
    sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'codex relay is loopback-only' } })
    return
  }
  const rawUrl = req.url ?? '/'
  const parsed = new URL(rawUrl, 'http://local')
  // Do not let URL normalization turn dot segments, a fragment, or an
  // absolute request target into a canonical, authorized plugin read.
  const pluginPath = V3_CODEX_RELAY_PREFIX + '/backend-api/codex/ps/plugins/'
  if (!parsed.pathname.startsWith(V3_CODEX_RELAY_PREFIX) ||
      (parsed.pathname.startsWith(pluginPath) && rawUrl !== parsed.pathname + parsed.search)) {
    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown codex relay path' } })
    return
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  req.once('aborted', abort)
  res.once('close', abort)

  const fetchImpl = opts.fetchImpl ?? (fetch as FetchLike)
  const target = `${cfg.masterBaseUrl}${parsed.pathname}${parsed.search}`
  const track = req.method === 'POST' && parsed.pathname.endsWith('/responses')
  let linked = false
  try {
    const upstream = await fetchImpl(target, {
      method: req.method ?? 'GET',
      headers: buildForwardHeaders(req, cfg.containerToken),
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : (req as unknown as BodyInit),
      duplex: 'half',
      signal: controller.signal,
    })
    res.statusCode = upstream.status
    if (track) {
      const suffix = parsed.pathname.slice(V3_CODEX_RELAY_PREFIX.length)
      if ((suffix === '/backend-api/codex/responses' || /^\/route\/[a-f0-9]{64}\/responses$/.test(suffix)) &&
          upstream.headers.get(CODEX_REPLAY_HEADER) === '1') {
        noteCodexReplay(req.headers['x-codex-turn-metadata'])
      }
      linked = true
      codexRelayEvidence.observe(req.headers, upstream.headers.get('x-openclaude-relay-request-id'))
    }
    copyResponseHeaders(upstream.headers, res)
    if (!upstream.body) {
      res.end()
      return
    }
    await new Promise<void>((resolve, reject) => {
      const body = Readable.fromWeb(upstream.body as any)
      body.on('error', reject)
      res.on('error', reject)
      res.on('finish', resolve)
      body.pipe(res)
    })
  } catch (err) {
    if (controller.signal.aborted) return
    if (closeIfHeadersAlreadySent(res, err)) return
    sendJson(res, 502, {
      error: {
        code: 'CODEX_RELAY_FAILED',
        message: err instanceof Error ? err.message : String(err),
      },
    })
  } finally {
    if (track && !linked) codexRelayEvidence.observe(req.headers, null)
    req.off('aborted', abort)
    res.off('close', abort)
  }
}
