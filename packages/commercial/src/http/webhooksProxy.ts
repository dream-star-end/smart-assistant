/**
 * Public webhook ingress proxy + stateless `ingressPath` response decorator.
 *
 * Security invariants:
 *   1. Every public ingress URL carries an unforgeable 128-bit HMAC token
 *      derived from `bridgeSecret` using domain separation (`oc-webhook-ingress-v1`):
 *        `POST /api/webhooks/in/:uid/:id/:token`
 *   2. `:uid`, `:id`, and `:token` are validated in constant time BEFORE any
 *      database query or container wake-up (DoS / enumeration resistance).
 *   3. Account status is verified against PG (`requireActiveAccountVerifyDb`)
 *      before waking or forwarding to the user's container.
 *   4. Request body is capped at 512 KiB; only an explicit header allowlist
 *      (including webhook signature/secret headers) is forwarded via bridge HMAC.
 */

import { CLUSTER_WEBHOOK_ID_PREFIX } from '@openclaude/protocol'
import { timingSafeBufEqual, hmacSha256BufUtf8, hmacSha256HexUtf8 } from '../crypto/digest.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ContainerUnreadyError } from '../types/containerErrors.js'
import {
  ContainerInternalRequestError,
  requestUserContainerInternal,
  type ContainerInternalClientDeps,
} from './containerInternalClient.js'
import type { CommercialWebhookIngressDeps } from './routes/routeContext.js'
import type { CommercialHttpDeps, RequestContext } from './routes/shared.js'
import { requireActiveAccountVerifyDb } from './requireUser.js'
import { sendError } from './util.js'

const WEBHOOK_INGRESS_KDF_DOMAIN = 'oc-webhook-ingress-v1'
export const WEBHOOK_INGRESS_PREFIX = '/api/webhooks/in/'
const WEBHOOK_INGRESS_PATH_RE = /^\/api\/webhooks\/in\/([^/]+)\/([^/]+)\/([^/]+)$/
const POSITIVE_UID_RE = /^[1-9]\d{0,15}$/
const WEBHOOK_ID_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,64}$/
const HEX_TOKEN_32_RE = /^[0-9a-f]{32}$/

const MAX_WEBHOOK_INGRESS_BODY_BYTES = 512 * 1024
const FORWARD_INGRESS_HEADERS = new Set([
  'content-type',
  'x-hub-signature-256',
  'x-signature',
  'x-webhook-secret',
  'authorization',
  'user-agent',
  'x-request-id',
])

class WebhookIngressBodyTooLargeError extends Error {}

export type { CommercialWebhookIngressDeps }

export function isPublicWebhookIngressPath(pathname: string): boolean {
  return pathname.startsWith(WEBHOOK_INGRESS_PREFIX)
}

/**
 * Derive a 32-hex-char (128-bit) unforgeable ingress token for `(uid, webhookId)`.
 */
export function computeWebhookIngressToken(
  bridgeSecret: string,
  uid: string | number | bigint,
  webhookId: string,
): string {
  const derivedKey = hmacSha256BufUtf8(Buffer.from(bridgeSecret, 'utf8'), WEBHOOK_INGRESS_KDF_DOMAIN)
  return hmacSha256HexUtf8(derivedKey, `${String(uid)}:${webhookId}`)
    .slice(0, 32)
}

/**
 * Constant-time verification of a 32-hex-char webhook ingress token.
 */
export function verifyWebhookIngressToken(
  bridgeSecret: string,
  uid: string | number | bigint,
  webhookId: string,
  token: string,
): boolean {
  if (!bridgeSecret || typeof token !== 'string' || !HEX_TOKEN_32_RE.test(token)) {
    return false
  }
  const expected = computeWebhookIngressToken(bridgeSecret, uid, webhookId)
  const expectedBuf = Buffer.from(expected, 'utf8')
  const actualBuf = Buffer.from(token, 'utf8')
  if (expectedBuf.length !== actualBuf.length) return false
  return timingSafeBufEqual(expectedBuf, actualBuf)
}

export function webhookIngressPath(
  bridgeSecret: string,
  uid: string | number | bigint,
  webhookId: string,
): string {
  const token = computeWebhookIngressToken(bridgeSecret, uid, webhookId)
  return `/api/webhooks/in/${String(uid)}/${webhookId}/${token}`
}

function attachIngressPathToItem(
  item: unknown,
  bridgeSecret: string,
  uid: string | number | bigint,
): unknown {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item
  const rec = item as Record<string, unknown>
  if (typeof rec.id !== 'string' || !WEBHOOK_ID_SEGMENT_RE.test(rec.id)) return item
  return {
    ...rec,
    ingressPath: webhookIngressPath(bridgeSecret, uid, rec.id),
  }
}

/**
 * Statelessly inject `ingressPath` into container `/api/webhooks` JSON responses
 * (`{ webhooks: [...] }` or `{ webhook: {...} }`) without modifying other fields.
 * Returns `rawBody` untouched if parsing fails or the payload shape does not match.
 */
export function decorateWebhookProxyJson(
  rawBody: Buffer,
  bridgeSecret: string,
  uid: string | number | bigint,
): Buffer
export function decorateWebhookProxyJson(
  rawBody: string,
  bridgeSecret: string,
  uid: string | number | bigint,
): string
export function decorateWebhookProxyJson(
  rawBody: Buffer | string,
  bridgeSecret: string,
  uid: string | number | bigint,
): Buffer | string {
  if (!bridgeSecret) return rawBody
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return rawBody
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return rawBody
  }

  const obj = parsed as Record<string, unknown>
  let changed = false
  const out: Record<string, unknown> = { ...obj }

  if (Array.isArray(obj.webhooks)) {
    out.webhooks = obj.webhooks.map((item) => attachIngressPathToItem(item, bridgeSecret, uid))
    changed = true
  }
  if (obj.webhook && typeof obj.webhook === 'object' && !Array.isArray(obj.webhook)) {
    out.webhook = attachIngressPathToItem(obj.webhook, bridgeSecret, uid)
    changed = true
  }

  if (!changed) return rawBody
  const serialized = JSON.stringify(out)
  return Buffer.isBuffer(rawBody) ? Buffer.from(serialized, 'utf8') : serialized
}

function attachClusterWebhookIngressPath(
  webhookObj: unknown,
  bridgeSecret: string,
  uid: string | number | bigint,
): { value: unknown; changed: boolean } {
  if (!webhookObj || typeof webhookObj !== 'object' || Array.isArray(webhookObj)) {
    return { value: webhookObj, changed: false }
  }
  const rec = webhookObj as Record<string, unknown>
  if (typeof rec.hookId !== 'string' || !WEBHOOK_ID_SEGMENT_RE.test(rec.hookId)) {
    return { value: webhookObj, changed: false }
  }
  return {
    value: { ...rec, ingressPath: webhookIngressPath(bridgeSecret, uid, rec.hookId) },
    changed: true,
  }
}

function decorateClusterNodes(
  nodes: unknown[],
  bridgeSecret: string,
  uid: string | number | bigint,
): { value: unknown[]; changed: boolean } {
  let changed = false
  const next = nodes.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const node = item as Record<string, unknown>
    const decorated = attachClusterWebhookIngressPath(node.webhook, bridgeSecret, uid)
    if (!decorated.changed) return item
    changed = true
    return { ...node, webhook: decorated.value }
  })
  return { value: changed ? next : nodes, changed }
}

/**
 * Statelessly inject `ingressPath` into container `/api/assistant/cluster*` JSON responses
 * for top-level `webhook`, `nodes[].webhook`, and `snapshot.nodes[].webhook` without mutating
 * unrelated fields. Returns `rawBody` untouched when no cluster webhook hookId is present.
 */
export function decorateClusterWebhookProxyJson(
  rawBody: Buffer,
  bridgeSecret: string,
  uid: string | number | bigint,
): Buffer
export function decorateClusterWebhookProxyJson(
  rawBody: string,
  bridgeSecret: string,
  uid: string | number | bigint,
): string
export function decorateClusterWebhookProxyJson(
  rawBody: Buffer | string,
  bridgeSecret: string,
  uid: string | number | bigint,
): Buffer | string {
  if (!bridgeSecret) return rawBody
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return rawBody
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawBody

  const obj = parsed as Record<string, unknown>
  let changed = false
  const out: Record<string, unknown> = { ...obj }

  if (obj.webhook !== undefined) {
    const decorated = attachClusterWebhookIngressPath(obj.webhook, bridgeSecret, uid)
    if (decorated.changed) {
      out.webhook = decorated.value
      changed = true
    }
  }
  if (Array.isArray(obj.nodes)) {
    const decorated = decorateClusterNodes(obj.nodes, bridgeSecret, uid)
    if (decorated.changed) {
      out.nodes = decorated.value
      changed = true
    }
  }
  if (obj.snapshot && typeof obj.snapshot === 'object' && !Array.isArray(obj.snapshot)) {
    const snap = obj.snapshot as Record<string, unknown>
    if (Array.isArray(snap.nodes)) {
      const decorated = decorateClusterNodes(snap.nodes, bridgeSecret, uid)
      if (decorated.changed) {
        out.snapshot = { ...snap, nodes: decorated.value }
        changed = true
      }
    }
  }

  if (!changed) return rawBody
  const serialized = JSON.stringify(out)
  return Buffer.isBuffer(rawBody) ? Buffer.from(serialized, 'utf8') : serialized
}

async function readRawBodyCapped(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new WebhookIngressBodyTooLargeError(`request body exceeds ${maxBytes} bytes`)
    }
    chunks.push(buf)
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total)
}

function collectForwardHeaders(
  req: IncomingMessage,
  requestId: string,
): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase()
    if (!FORWARD_INGRESS_HEADERS.has(lower)) continue
    if (v === undefined) continue
    const value = Array.isArray(v) ? v.join(', ') : String(v)
    if (/[\r\n]/.test(value)) continue
    headers[lower] = value
  }
  if (!headers['x-request-id']) {
    headers['x-request-id'] = requestId
  }
  return headers
}

/**
 * Public unauthenticated (HMAC-capability-authorized) webhook ingress handler:
 *   `POST /api/webhooks/in/:uid/:id/:token`
 */
export async function handlePublicWebhookIngress(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  if ((req.method ?? '').toUpperCase() !== 'POST') {
    sendError(res, 405, 'METHOD_NOT_ALLOWED', 'POST required', ctx.requestId, undefined, {
      Allow: 'POST',
    })
    return
  }

  const pathname = new URL(req.url ?? '/', 'http://x.invalid').pathname
  const match = WEBHOOK_INGRESS_PATH_RE.exec(pathname)
  if (!match) {
    sendError(res, 404, 'NOT_FOUND', 'webhook ingress path not found', ctx.requestId)
    return
  }

  const uidStr = match[1]!
  const webhookId = match[2]!
  const token = match[3]!
  if (!POSITIVE_UID_RE.test(uidStr) || !WEBHOOK_ID_SEGMENT_RE.test(webhookId)) {
    sendError(res, 404, 'NOT_FOUND', 'invalid webhook ingress path', ctx.requestId)
    return
  }

  const uid = BigInt(uidStr)
  if (uid <= 0n || uid > BigInt(Number.MAX_SAFE_INTEGER)) {
    sendError(res, 404, 'NOT_FOUND', 'invalid webhook ingress uid', ctx.requestId)
    return
  }

  if (!deps.bridgeSecret || !deps.v3Supervisor) {
    sendError(res, 503, 'WEBHOOK_INGRESS_UNAVAILABLE', 'webhook ingress unavailable', ctx.requestId)
    return
  }

  // Step 1: Verify unforgeable HMAC token BEFORE touching DB or waking container.
  if (!verifyWebhookIngressToken(deps.bridgeSecret, uidStr, webhookId, token)) {
    ctx.log.warn('webhook_ingress_invalid_token', { uid: uidStr, webhookId })
    sendError(res, 403, 'INVALID_WEBHOOK_TOKEN', 'invalid webhook ingress token', ctx.requestId)
    return
  }

  // Step 2: Verify user account is active in DB.
  const active = deps.verifyActiveAccount
    ? await deps.verifyActiveAccount(uidStr)
    : Boolean(await requireActiveAccountVerifyDb(uidStr, ['user', 'admin'], deps.v3Supervisor.pool))
  if (!active) {
    ctx.log.warn('webhook_ingress_user_inactive', { uid: uidStr, webhookId })
    sendError(res, 403, 'FORBIDDEN', 'user account not active', ctx.requestId)
    return
  }

  // Step 3: Read raw body with strict 512KB cap before waking container.
  let rawBody: Buffer
  try {
    rawBody = await readRawBodyCapped(req, MAX_WEBHOOK_INGRESS_BODY_BYTES)
  } catch (err) {
    if (err instanceof WebhookIngressBodyTooLargeError) {
      sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'request body too large', ctx.requestId)
      return
    }
    ctx.log.warn('webhook_ingress_body_read_failed', {
      uid: uidStr,
      webhookId,
      error: (err as Error)?.message ?? String(err),
    })
    sendError(res, 400, 'REQUEST_BODY_READ_FAILED', 'request body could not be read', ctx.requestId)
    return
  }

  // Step 4: Ensure user's container is running.
  if (deps.ensureContainerReady) {
    try {
      await deps.ensureContainerReady(uid)
    } catch (err) {
      if (err instanceof ContainerUnreadyError) {
        sendError(
          res,
          503,
          'CONTAINER_UNREADY',
          `container not ready: ${err.reason}`,
          ctx.requestId,
          undefined,
          { 'Retry-After': err.retryAfterSec },
        )
        return
      }
      throw err
    }
  }

  // Step 5: Forward to user's container webhook endpoint with bridge HMAC + allowlisted headers.
  const targetPath = webhookId.startsWith(CLUSTER_WEBHOOK_ID_PREFIX)
    ? `/api/assistant/cluster/webhooks/${webhookId}`
    : `/api/webhooks/${webhookId}`
  const clientDeps: ContainerInternalClientDeps = {
    v3: deps.v3Supervisor,
    bridgeSecret: deps.bridgeSecret,
    selfHostId: deps.v3Supervisor.selfHostId,
    ...deps.webhookIngressRouteDeps?.containerClientOverrides,
  }
  const forwardHeaders = collectForwardHeaders(req, ctx.requestId)

  try {
    const resp = await requestUserContainerInternal(clientDeps, {
      uid,
      method: 'POST',
      pathAndQuery: targetPath,
      headers: forwardHeaders,
      body: rawBody,
      maxResponseBytes: 2 * 1024 * 1024,
    })

    const outHeaders: Record<string, string> = {
      'Cache-Control': 'no-store',
      'Content-Length': String(resp.body.length),
    }
    const ct = resp.headers['content-type']
    if (ct) outHeaders['Content-Type'] = ct
    res.writeHead(resp.status, outHeaders)
    res.end(resp.body)
  } catch (err) {
    if (err instanceof ContainerInternalRequestError) {
      sendError(res, err.httpStatus, err.code, err.message, ctx.requestId)
      return
    }
    throw err
  }
}
