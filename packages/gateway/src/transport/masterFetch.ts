import { CODEX_RELAY_PREFIX, PROJECT_CONTEXT_PATH } from '@openclaude/protocol'
/** Web Fetch wire formats. Resolve the endpoint at each call site, keep
 * cancellation alive through consumption, and do not buffer the response. */
import { createReadStream } from 'node:fs'
import { basename } from 'node:path'

type MasterEndpoint = { masterBaseUrl: string; containerToken: string }

export type ImageEditRelayFetch = (url: string, init: RequestInit) => Promise<Response>

/** One delivery attempt. The caller owns job idempotency, cancellation and retries. */
export function postAnnotatedImageEdit(
  ep: MasterEndpoint & { body: string },
  imageEditJobId: string,
  signal?: AbortSignal,
  request: ImageEditRelayFetch = fetch,
): Promise<Response> {
  return request(`${ep.masterBaseUrl}${CODEX_RELAY_PREFIX}/backend-api/codex/images/annotated-edits`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ep.containerToken}`,
      'content-type': 'application/json',
      'x-openclaude-image-job': imageEditJobId,
    },
    body: ep.body,
    signal,
  })
}

export function submitOcrStream(
  ep: MasterEndpoint, file: string, size: number, mime: string,
  options: { mode: string; fallback: number },
) {
  return fetch(`${ep.masterBaseUrl}/v3/ocr/submit`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ep.containerToken}`,
      'content-type': mime,
      'content-length': String(size),
      'x-ocr-filename': basename(file),
      'x-ocr-mode': options.mode,
      'x-ocr-fallback': String(options.fallback),
    },
    body: createReadStream(file) as unknown as BodyInit,
    duplex: 'half',
    signal: AbortSignal.timeout(60 * 60_000),
  } as RequestInit & { duplex: 'half' })
}

export function postOcrTicket(
  ep: MasterEndpoint,
  request: { operation: 'status' | 'cancel'; ticket: string } |
    { operation: 'result'; ticket: string; format: string },
) {
  const { operation, ticket } = request
  const payload = operation === 'result' ? { ticket, format: request.format } : { ticket }
  return fetch(`${ep.masterBaseUrl}/v3/ocr/${operation}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ep.containerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(operation === 'result' ? 60 * 60_000 : 30_000),
  })
}

export function postResearch(
  ep: MasterEndpoint, request: { path: string; json: unknown } | { mime: string; bytes: Buffer },
  signal: AbortSignal,
) {
  const blob = 'bytes' in request
  return fetch(`${ep.masterBaseUrl}/v3/research/${blob ? 'blob' : request.path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ep.containerToken}`,
      'content-type': blob ? request.mime : 'application/json',
    },
    body: blob ? new Uint8Array(request.bytes) : JSON.stringify(request.json ?? {}),
    signal,
  })
}

type CliOperation =
  | { service: 'market'; token?: string; method: 'GET' | 'POST' }
  | { service: 'skills'; method: 'GET' | 'POST' }
  | { service: 'tasks'; token: string; method: 'GET' | 'POST' | 'DELETE' | 'PATCH' }

/** Local skill requests never carry a bearer. The marketplace can target
 * either a local endpoint or the Master and historically omits falsy bodies. */
export function sendCliJson(url: string, op: CliOperation, body: unknown, signal: AbortSignal) {
  const hasBody = op.service === 'market' ? Boolean(body) : body !== undefined
  const headers: Record<string, string> = {}
  if (op.service === 'market' && op.token) headers.Authorization = `Bearer ${op.token}`
  if (op.service === 'tasks') headers.authorization = `Bearer ${op.token}`
  if (hasBody) headers['content-type'] = 'application/json'
  return fetch(url, {
    method: op.method,
    headers,
    body: hasBody ? JSON.stringify(body) : undefined,
    signal,
  })
}

export function postSearch(ep: MasterEndpoint, path: string, query: string, timeoutMs: number) {
  return fetch(`${ep.masterBaseUrl}${path}`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${ep.containerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query }),
  })
}

export function postVision(
  ep: MasterEndpoint,
  request: { catalogHeader: string; catalogToken: string } | { path: string },
  body: unknown,
  signal: AbortSignal,
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${ep.containerToken}`,
  }
  if ('catalogHeader' in request) {
    headers['anthropic-version'] = '2023-06-01'
    headers[request.catalogHeader] = request.catalogToken
  }
  const path = 'path' in request ? request.path : '/v1/messages'
  return fetch(`${ep.masterBaseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal })
}

export function postCodexRefresh(base: string, token: string, params: unknown) {
  return fetch(`${base.replace(/\/+$/, '')}/internal/v3/codex/token-refresh`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(params ?? {}),
  })
}

export function readRelayEvents(base: string, after: number, token: string, signal: AbortSignal) {
  return fetch(`${base}/events?after=${after}`, {
    method: 'GET', headers: { authorization: `Bearer ${token}` }, signal,
  })
}

/** Ask the master for live project membership. Never follow an origin change. */
export async function readProjectMembership(
  baseUrl: string, bearer: string, peer: string, signal: AbortSignal,
): Promise<unknown> {
  const url = `${baseUrl.replace(/\/+$/, '') + PROJECT_CONTEXT_PATH}?sessionId=${encodeURIComponent(peer)}`
  const response = await fetch(url, { signal, redirect: 'error', headers: { authorization: `Bearer ${bearer}` } })
  return response.ok ? response.json() : null
}
