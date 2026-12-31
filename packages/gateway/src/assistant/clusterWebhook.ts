import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type Database from 'better-sqlite3'
import {
  CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS,
  CLUSTER_WEBHOOK_ID_PREFIX,
  CLUSTER_WEBHOOK_MAX_COOLDOWN_SECONDS,
  type AssistantClusterSnapshot,
  type ClusterNode,
  type ClusterNodeWebhookInfo,
  type ConfigureClusterNodeWebhookRequest,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import { maskWebhookSecret } from '../contracts/webhookProjection.js'
import { equalWireBytes, webhookMacHex } from '../transportIntegrity.js'

export const CLUSTER_WEBHOOK_MAX_BODY_BYTES = 64 * 1024 // limit-registered: assistant.cluster-webhook-max-body-bytes
export const CLUSTER_WEBHOOK_MAX_TEMPLATE_CHARS = 4_000 // limit-registered: assistant.cluster-webhook-max-template-chars
export const CLUSTER_WEBHOOK_DEDUPE_TTL_MS = 5 * 60_000 // limit-registered: assistant.cluster-webhook-dedupe-ttl-ms
export const CLUSTER_WEBHOOK_DEDUPE_MAX_ENTRIES = 1_000 // limit-registered: assistant.cluster-webhook-dedupe-max-entries
export const CLUSTER_WEBHOOK_MAX_PROMPT_CHARS = 4_000 // limit-registered: assistant.cluster-webhook-max-prompt-chars
export const CLUSTER_WEBHOOK_MAX_PREVIEW_CHARS = 240 // limit-registered: assistant.cluster-webhook-max-preview-chars
export const CLUSTER_WEBHOOK_REDACT_MAX_DEPTH = 4 // limit-registered: assistant.cluster-webhook-redact-max-depth
export const CLUSTER_WEBHOOK_REDACT_MAX_KEYS = 24 // limit-registered: assistant.cluster-webhook-redact-max-keys
export const CLUSTER_WEBHOOK_REDACT_MAX_ITEMS = 12 // limit-registered: assistant.cluster-webhook-redact-max-items
export const CLUSTER_WEBHOOK_MAX_DEDUPE_KEY_CHARS = 128 // limit-registered: assistant.cluster-webhook-max-dedupe-key-chars

const SENSITIVE_KEY_RE = /secret|token|password|passwd|authorization|api[_-]?key|signature/i
const WHSEC_TOKEN_RE = /whsec_[a-zA-Z0-9_-]+/g
const BEARER_VALUE_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi
const FORBIDDEN_TEMPLATE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const CLUSTER_WEBHOOK_SELECT_COLUMNS = `webhook_enabled AS webhookEnabled,
  webhook_id AS webhookId, webhook_secret AS webhookSecret,
  webhook_require_signature AS webhookRequireSignature,
  webhook_prompt_template AS webhookPromptTemplate,
  webhook_cooldown_sec AS webhookCooldownSec,
  webhook_fire_count AS webhookFireCount,
  webhook_last_fired_at AS webhookLastFiredAt,
  webhook_last_status AS webhookLastStatus,
  webhook_last_error AS webhookLastError`

export const CLUSTER_WEBHOOK_NODE_MIGRATIONS: ReadonlyArray<readonly [string, string]> = [
  ['webhook_enabled', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_enabled INTEGER NOT NULL DEFAULT 0'],
  ['webhook_id', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_id TEXT'],
  ['webhook_secret', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_secret TEXT'],
  [
    'webhook_require_signature',
    'ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_require_signature INTEGER NOT NULL DEFAULT 0',
  ],
  [
    'webhook_prompt_template',
    "ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_prompt_template TEXT NOT NULL DEFAULT ''",
  ],
  [
    'webhook_cooldown_sec',
    `ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_cooldown_sec INTEGER NOT NULL DEFAULT ${CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS}`,
  ],
  ['webhook_fire_count', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_fire_count INTEGER NOT NULL DEFAULT 0'],
  ['webhook_last_fired_at', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_last_fired_at INTEGER'],
  ['webhook_last_status', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_last_status TEXT'],
  ['webhook_last_error', 'ALTER TABLE assistant_cluster_nodes ADD COLUMN webhook_last_error TEXT'],
]

export const CLUSTER_WEBHOOK_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS assistant_cluster_nodes_webhook_id
    ON assistant_cluster_nodes(webhook_id) WHERE webhook_id IS NOT NULL;
`

export interface ClusterNodeWebhookRawRow {
  webhookEnabled: number
  webhookId: string | null
  webhookSecret: string | null
  webhookRequireSignature: number
  webhookPromptTemplate: string
  webhookCooldownSec: number
  webhookFireCount: number
  webhookLastFiredAt: number | null
  webhookLastStatus: string | null
  webhookLastError: string | null
}

export interface ClusterWebhookAuthHeaders {
  readonly signature?: string
  readonly secretHeader?: string
  readonly authorization?: string
}

export interface ClusterWebhookIngressInput {
  readonly hookId: string
  readonly rawBody: string
  readonly headers: ClusterWebhookAuthHeaders
  readonly bridgeVerified: boolean
}

export interface ClusterWebhookIngressResult {
  readonly ok: true
  readonly nodeId: string
  readonly deduplicated?: boolean
  readonly jobId?: string
  readonly runId?: string
  readonly approvalPending?: boolean
  readonly confirmationId?: string
}

export function generateClusterWebhookId(): string {
  return `${CLUSTER_WEBHOOK_ID_PREFIX}${randomBytes(6).toString('hex')}`
}

export function generateClusterWebhookSecret(): string {
  return `whsec_${randomBytes(16).toString('hex')}`
}

export function decodeNodeWebhook(row: ClusterNodeWebhookRawRow): ClusterNodeWebhookInfo | null {
  if (!row.webhookId) return null
  const hasSecret = typeof row.webhookSecret === 'string' && row.webhookSecret.length > 0
  const secretPreview = hasSecret ? maskWebhookSecret(row.webhookSecret!) : undefined
  const lastStatus =
    row.webhookLastStatus === 'ok' ||
    row.webhookLastStatus === 'error' ||
    row.webhookLastStatus === 'blocked'
      ? row.webhookLastStatus
      : undefined
  return {
    enabled: row.webhookEnabled === 1,
    hookId: row.webhookId,
    endpoint: `/api/assistant/cluster/webhooks/${row.webhookId}`,
    requireSignature: row.webhookRequireSignature === 1,
    promptTemplate: row.webhookPromptTemplate ?? '',
    cooldownSeconds: Number.isInteger(row.webhookCooldownSec)
      ? row.webhookCooldownSec
      : CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS,
    hasSecret,
    ...(secretPreview ? { secretPreview } : {}),
    fireCount: row.webhookFireCount ?? 0,
    lastFiredAt: row.webhookLastFiredAt ?? null,
    ...(lastStatus ? { lastStatus } : {}),
    ...(row.webhookLastError ? { lastError: row.webhookLastError } : {}),
  }
}

export function normalizeConfigureWebhookInput(
  raw: ConfigureClusterNodeWebhookRequest,
): ConfigureClusterNodeWebhookRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AssistantError(400, 'INVALID_BODY')
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new AssistantError(400, 'INVALID_WEBHOOK_ENABLED')
  }
  if (raw.requireSignature !== undefined && typeof raw.requireSignature !== 'boolean') {
    throw new AssistantError(400, 'INVALID_WEBHOOK_REQUIRE_SIGNATURE')
  }
  if (raw.rotateSecret !== undefined && typeof raw.rotateSecret !== 'boolean') {
    throw new AssistantError(400, 'INVALID_WEBHOOK_ROTATE_SECRET')
  }
  if (raw.promptTemplate !== undefined) {
    if (
      typeof raw.promptTemplate !== 'string' ||
      raw.promptTemplate.includes('\0') ||
      raw.promptTemplate.length > CLUSTER_WEBHOOK_MAX_TEMPLATE_CHARS
    ) {
      throw new AssistantError(400, 'INVALID_WEBHOOK_TEMPLATE')
    }
  }
  if (raw.cooldownSeconds !== undefined) {
    if (
      typeof raw.cooldownSeconds !== 'number' ||
      !Number.isInteger(raw.cooldownSeconds) ||
      raw.cooldownSeconds < 0 ||
      raw.cooldownSeconds > CLUSTER_WEBHOOK_MAX_COOLDOWN_SECONDS
    ) {
      throw new AssistantError(400, 'INVALID_WEBHOOK_COOLDOWN')
    }
  }
  return {
    ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
    ...(raw.requireSignature !== undefined ? { requireSignature: raw.requireSignature } : {}),
    ...(raw.promptTemplate !== undefined ? { promptTemplate: raw.promptTemplate } : {}),
    ...(raw.cooldownSeconds !== undefined ? { cooldownSeconds: raw.cooldownSeconds } : {}),
    ...(raw.rotateSecret !== undefined ? { rotateSecret: raw.rotateSecret } : {}),
  }
}

function headerFirst(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed || undefined
}

export function extractClusterWebhookAuthHeaders(
  headers: IncomingMessage['headers'],
): ClusterWebhookAuthHeaders {
  const signature = headerFirst(headers['x-hub-signature-256'] ?? headers['x-signature'])
  const secretHeader = headerFirst(headers['x-webhook-secret'])
  const authorization = headerFirst(headers.authorization)
  return {
    ...(signature ? { signature } : {}),
    ...(secretHeader ? { secretHeader } : {}),
    ...(authorization ? { authorization } : {}),
  }
}

function constantTimeEqualString(left: string, right: string): boolean {
  return equalWireBytes(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

function extractBearerSecret(authorization?: string): string | undefined {
  if (!authorization) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  return match ? match[1]!.trim() : undefined
}

export function verifyClusterWebhookAuth(
  secret: string | null | undefined,
  rawBody: string,
  headers: ClusterWebhookAuthHeaders,
): boolean {
  if (!secret) return false
  const secretHeader = headers.secretHeader?.trim() ?? ''
  const bearerSecret = extractBearerSecret(headers.authorization) ?? ''
  const signature = headers.signature?.trim() ?? ''
  if (!secretHeader && !bearerSecret && !signature) return false

  if (secretHeader && constantTimeEqualString(secret, secretHeader)) return true
  if (bearerSecret && constantTimeEqualString(secret, bearerSecret)) return true
  if (signature) {
    const expected = `sha256=${webhookMacHex(secret, rawBody)}`
    if (constantTimeEqualString(expected, signature.toLowerCase())) return true
  }
  return false
}

export function sanitizeWebhookText(text: string, knownSecret?: string): string {
  let out = text
  if (knownSecret && knownSecret.length >= 4) {
    out = out.split(knownSecret).join('[REDACTED]')
  }
  out = out.replace(WHSEC_TOKEN_RE, '[REDACTED]')
  out = out.replace(BEARER_VALUE_RE, 'Bearer [REDACTED]')
  return out
}

export function redactWebhookPayloadValue(
  value: unknown,
  knownSecret?: string,
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizeWebhookText(value, knownSecret)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (depth >= CLUSTER_WEBHOOK_REDACT_MAX_DEPTH) return '[...]'
  if (Array.isArray(value)) {
    return value
      .slice(0, CLUSTER_WEBHOOK_REDACT_MAX_ITEMS)
      .map((item) => redactWebhookPayloadValue(item, knownSecret, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_TEMPLATE_KEYS.has(k)) continue
      if (count >= CLUSTER_WEBHOOK_REDACT_MAX_KEYS) {
        out['...'] = 'truncated'
        break
      }
      out[k] = SENSITIVE_KEY_RE.test(k)
        ? '[REDACTED]'
        : redactWebhookPayloadValue(v, knownSecret, depth + 1)
      count += 1
    }
    return out
  }
  return sanitizeWebhookText(String(value), knownSecret)
}

export function parseClusterWebhookPayload(rawBody: string): unknown {
  const trimmed = rawBody.trim()
  if (!trimmed) return {}
  try {
    return JSON.parse(trimmed)
  } catch {
    return { raw: rawBody }
  }
}

export function extractWebhookDedupeKey(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const rec = payload as Record<string, unknown>
  const candidate =
    typeof rec.dedupeKey === 'string'
      ? rec.dedupeKey
      : typeof rec.idempotencyKey === 'string'
        ? rec.idempotencyKey
        : undefined
  if (!candidate || candidate.includes('\0')) return undefined
  const trimmed = candidate.trim()
  if (!trimmed || trimmed.length > CLUSTER_WEBHOOK_MAX_DEDUPE_KEY_CHARS) return undefined
  return trimmed
}

function lookupTemplatePath(payload: unknown, rawPath: string): { found: boolean; value: unknown } {
  const parts = rawPath
    .trim()
    .split('.')
    .filter((p) => p.length > 0)
  if (parts.length === 0) return { found: false, value: undefined }
  let cur: unknown = payload
  for (const part of parts) {
    if (FORBIDDEN_TEMPLATE_KEYS.has(part)) return { found: false, value: undefined }
    if (cur === null || cur === undefined) return { found: false, value: undefined }
    if (Array.isArray(cur)) {
      if (part === 'length') {
        cur = cur.length
        continue
      }
      if (/^\d+$/.test(part) && Object.prototype.hasOwnProperty.call(cur, part)) {
        cur = cur[Number(part)]
        continue
      }
      return { found: false, value: undefined }
    }
    if (typeof cur === 'string') {
      if (part === 'length') {
        cur = cur.length
        continue
      }
      return { found: false, value: undefined }
    }
    if (typeof cur !== 'object') return { found: false, value: undefined }
    if (!Object.prototype.hasOwnProperty.call(cur, part)) {
      return { found: false, value: undefined }
    }
    cur = (cur as Record<string, unknown>)[part]
  }
  return { found: cur !== undefined && cur !== null, value: cur }
}

export function renderClusterWebhookTemplate(template: string, payload: unknown): string {
  return template.replace(/\{\{([^}]+)\}\}/g, (fullMatch, pathExpr: string) => {
    const trimmed = pathExpr.trim()
    if (!trimmed) return fullMatch
    const parts = trimmed.split('.')
    if (parts.some((p) => FORBIDDEN_TEMPLATE_KEYS.has(p.trim()))) return ''
    const { found, value } = lookupTemplatePath(payload, trimmed)
    if (!found) return fullMatch
    if (typeof value === 'object') return JSON.stringify(value)
    return String(value)
  })
}

export function summarizeClusterWebhookPayload(payload: unknown, knownSecret?: string): string {
  const safe = redactWebhookPayloadValue(payload, knownSecret)
  let raw: string
  try {
    raw = typeof safe === 'string' ? safe : JSON.stringify(safe)
  } catch {
    raw = sanitizeWebhookText(String(safe), knownSecret)
  }
  const normalized = raw.replace(/\s+/g, ' ').trim() || '{}'
  if (normalized.length <= CLUSTER_WEBHOOK_MAX_PREVIEW_CHARS) return normalized
  return `${normalized.slice(0, CLUSTER_WEBHOOK_MAX_PREVIEW_CHARS)}…`
}

export function buildClusterWebhookWakePrompt(opts: {
  promptTemplate: string
  payload: unknown
  knownSecret?: string
  isTest?: boolean
}): { prompt: string; payloadPreview: string } {
  const safePayload = redactWebhookPayloadValue(opts.payload, opts.knownSecret)
  const payloadPreview = summarizeClusterWebhookPayload(safePayload, opts.knownSecret)
  const trimmedTemplate = opts.promptTemplate.trim()
  let prompt: string
  if (trimmedTemplate) {
    prompt = sanitizeWebhookText(
      renderClusterWebhookTemplate(trimmedTemplate, safePayload),
      opts.knownSecret,
    )
  } else {
    let serialized: string
    try {
      serialized = JSON.stringify(safePayload, null, 2)
    } catch {
      serialized = payloadPreview
    }
    const label = opts.isTest ? '[外部 Webhook 测试事件]' : '[外部 Webhook 事件]'
    prompt = `${label}\n事件载荷：\n${serialized}\n\n请结合当前岗位职责判断是否需要处理或向上下游汇报；若无需行动仅回复 HEARTBEAT_OK。`
  }
  if (prompt.length > CLUSTER_WEBHOOK_MAX_PROMPT_CHARS) {
    prompt = `${prompt.slice(0, CLUSTER_WEBHOOK_MAX_PROMPT_CHARS - 1)}…`
  }
  return { prompt, payloadPreview }
}

export class ClusterWebhookDedupeCache {
  private readonly entries = new Map<string, number>()

  constructor(
    private readonly ttlMs = CLUSTER_WEBHOOK_DEDUPE_TTL_MS,
    private readonly maxEntries = CLUSTER_WEBHOOK_DEDUPE_MAX_ENTRIES,
  ) {}

  private pruneExpired(nowMs: number): void {
    for (const [key, ts] of this.entries) {
      if (nowMs - ts >= this.ttlMs) {
        this.entries.delete(key)
      } else {
        break
      }
    }
  }

  has(key: string, nowMs: number): boolean {
    const ts = this.entries.get(key)
    if (ts === undefined) return false
    if (nowMs - ts >= this.ttlMs) {
      this.entries.delete(key)
      return false
    }
    // Refresh LRU order
    this.entries.delete(key)
    this.entries.set(key, ts)
    return true
  }

  record(key: string, nowMs: number): void {
    this.pruneExpired(nowMs)
    if (this.entries.has(key)) {
      this.entries.delete(key)
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(key, nowMs)
  }

  clear(): void {
    this.entries.clear()
  }
}

export function configureNodeWebhookRow(
  db: Database.Database,
  userId: string,
  nodeId: string,
  existing: ClusterNodeWebhookRawRow,
  rawInput: ConfigureClusterNodeWebhookRequest,
  nowMs: number,
): { hookId: string; secret?: string } {
  const input = normalizeConfigureWebhookInput(rawInput)
  const isFirstCreate = !existing.webhookId
  let hookId = existing.webhookId ?? generateClusterWebhookId()
  if (isFirstCreate) {
    while (
      db
        .prepare<[string], { n: number }>(
          'SELECT count(*) AS n FROM assistant_cluster_nodes WHERE webhook_id=?',
        )
        .get(hookId)!.n > 0
    ) {
      hookId = generateClusterWebhookId()
    }
  }

  const shouldIssueSecret = isFirstCreate || input.rotateSecret === true || !existing.webhookSecret
  const nextSecret = shouldIssueSecret ? generateClusterWebhookSecret() : existing.webhookSecret!
  const nextEnabled =
    input.enabled !== undefined ? (input.enabled ? 1 : 0) : isFirstCreate ? 1 : existing.webhookEnabled
  const nextRequireSignature =
    input.requireSignature !== undefined
      ? input.requireSignature
        ? 1
        : 0
      : existing.webhookRequireSignature
  const nextTemplate =
    input.promptTemplate !== undefined ? input.promptTemplate : existing.webhookPromptTemplate
  const nextCooldown =
    input.cooldownSeconds !== undefined
      ? input.cooldownSeconds
      : isFirstCreate
        ? CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS
        : existing.webhookCooldownSec

  db.prepare(
    `UPDATE assistant_cluster_nodes
     SET webhook_enabled=?, webhook_id=?, webhook_secret=?, webhook_require_signature=?,
         webhook_prompt_template=?, webhook_cooldown_sec=?, updated_at=?
     WHERE user_id=? AND id=?`,
  ).run(
    nextEnabled,
    hookId,
    nextSecret,
    nextRequireSignature,
    nextTemplate,
    nextCooldown,
    nowMs,
    userId,
    nodeId,
  )

  return { hookId, ...(shouldIssueSecret ? { secret: nextSecret } : {}) }
}

export function deleteNodeWebhookRow(
  db: Database.Database,
  userId: string,
  nodeId: string,
  nowMs: number,
): void {
  db.prepare(
    `UPDATE assistant_cluster_nodes
     SET webhook_enabled=0, webhook_id=NULL, webhook_secret=NULL,
         webhook_require_signature=0, webhook_prompt_template='',
         webhook_cooldown_sec=?, webhook_fire_count=0,
         webhook_last_fired_at=NULL, webhook_last_status=NULL,
         webhook_last_error=NULL, updated_at=?
     WHERE user_id=? AND id=?`,
  ).run(CLUSTER_WEBHOOK_DEFAULT_COOLDOWN_SECONDS, nowMs, userId, nodeId)
}

export interface RecordNodeWebhookOutcomeInput {
  readonly status: 'ok' | 'error' | 'blocked'
  readonly error?: string | null
  readonly incrementFireCount?: boolean
  readonly updateLastFiredAt?: boolean
  readonly knownSecret?: string
  readonly nowMs: number
}

export function recordNodeWebhookOutcomeRow(
  db: Database.Database,
  userId: string,
  nodeId: string,
  input: RecordNodeWebhookOutcomeInput,
): void {
  const safeError =
    input.status === 'ok' || !input.error
      ? null
      : sanitizeWebhookText(input.error.slice(0, 400), input.knownSecret)
  const fireInc = input.incrementFireCount ? 1 : 0
  const lastFired = input.updateLastFiredAt ? input.nowMs : null
  db.prepare(
    `UPDATE assistant_cluster_nodes
     SET webhook_fire_count = webhook_fire_count + ?,
         webhook_last_fired_at = COALESCE(?, webhook_last_fired_at),
         webhook_last_status = ?,
         webhook_last_error = ?,
         updated_at = ?
     WHERE user_id=? AND id=?`,
  ).run(fireInc, lastFired, input.status, safeError, input.nowMs, userId, nodeId)
}

export interface ClusterWebhookFlowDeps {
  readonly findNodeByWebhookId: (
    hookId: string,
  ) => { userId: string; node: ClusterNode; secret: string | null } | undefined
  readonly getNodeWithSecret: (
    userId: string,
    nodeId: string,
  ) => { node: ClusterNode; secret: string | null } | undefined
  readonly recordNodeWebhookOutcome: (
    userId: string,
    nodeId: string,
    input: Omit<RecordNodeWebhookOutcomeInput, 'nowMs'> & { nowMs?: number },
  ) => void
  readonly appendNodeLog: (
    userId: string,
    nodeId: string,
    kind: 'webhook',
    text: string,
    nowMs: number,
  ) => void
  readonly appendGuardrailEvent: (userId: string, nodeId: string, label: string, nowMs: number) => void
  readonly wakeNode: (
    userId: string,
    nodeId: string,
    input: { prompt: string; reason: string; triggerKind: 'webhook' },
  ) => Promise<{
    jobId?: string
    runId?: string
    approvalPending?: boolean
    confirmationId?: string
    reply?: string
  }>
  readonly getSnapshot: (userId: string) => AssistantClusterSnapshot
  readonly emitPush?: (userId: string, jobId?: string) => void
  readonly dedupeCache: ClusterWebhookDedupeCache
  readonly now: () => number
}

export async function runClusterWebhookIngress(
  deps: ClusterWebhookFlowDeps,
  input: ClusterWebhookIngressInput,
): Promise<ClusterWebhookIngressResult> {
  const found = deps.findNodeByWebhookId(input.hookId)
  if (!found) {
    if (!input.bridgeVerified) throw new AssistantError(403, 'INVALID_WEBHOOK_SECRET')
    throw new AssistantError(404, 'CLUSTER_WEBHOOK_NOT_FOUND')
  }
  const { userId, node, secret } = found
  const webhook = node.webhook
  const mustVerify = !input.bridgeVerified || webhook?.requireSignature === true
  if (mustVerify && !verifyClusterWebhookAuth(secret, input.rawBody, input.headers)) {
    throw new AssistantError(403, 'INVALID_WEBHOOK_SECRET')
  }
  if (!webhook || !webhook.enabled) {
    throw new AssistantError(404, 'CLUSTER_WEBHOOK_DISABLED')
  }

  const nowMs = deps.now()
  const payload = parseClusterWebhookPayload(input.rawBody)
  const dedupeKey = extractWebhookDedupeKey(payload)
  const cacheKey = dedupeKey ? `${userId}:${node.id}:${dedupeKey}` : undefined
  if (cacheKey && deps.dedupeCache.has(cacheKey, nowMs)) {
    return { ok: true, deduplicated: true, nodeId: node.id }
  }

  if (
    webhook.cooldownSeconds > 0 &&
    webhook.lastFiredAt !== null &&
    nowMs - webhook.lastFiredAt < webhook.cooldownSeconds * 1000
  ) {
    const remainSec = Math.max(
      1,
      Math.ceil((webhook.cooldownSeconds * 1000 - (nowMs - webhook.lastFiredAt)) / 1000),
    )
    const reason = `Webhook 冷却期未满（剩余约 ${remainSec} 秒）`
    deps.recordNodeWebhookOutcome(userId, node.id, {
      status: 'blocked',
      error: reason,
      knownSecret: secret ?? undefined,
      nowMs,
    })
    deps.appendGuardrailEvent(
      userId,
      node.id,
      `${node.name} Webhook 触发被冷却护栏拦截（${reason}）`,
      nowMs,
    )
    deps.emitPush?.(userId)
    throw new AssistantError(429, 'CLUSTER_WEBHOOK_COOLDOWN')
  }

  const { prompt, payloadPreview } = buildClusterWebhookWakePrompt({
    promptTemplate: webhook.promptTemplate,
    payload,
    knownSecret: secret ?? undefined,
  })
  let wakeRes: Awaited<ReturnType<ClusterWebhookFlowDeps['wakeNode']>>
  try {
    wakeRes = await deps.wakeNode(userId, node.id, {
      prompt,
      reason: `Webhook 事件唤醒：${payloadPreview.slice(0, 80)}`,
      triggerKind: 'webhook',
    })
  } catch (err) {
    const isBlocked = err instanceof AssistantError && (err.status === 409 || err.status === 429)
    deps.recordNodeWebhookOutcome(userId, node.id, {
      status: isBlocked ? 'blocked' : 'error',
      error: err instanceof Error ? err.message : String(err),
      knownSecret: secret ?? undefined,
      nowMs,
    })
    deps.emitPush?.(userId)
    throw err
  }

  if (cacheKey) deps.dedupeCache.record(cacheKey, nowMs)
  deps.recordNodeWebhookOutcome(userId, node.id, {
    status: 'ok',
    incrementFireCount: true,
    updateLastFiredAt: true,
    nowMs,
  })
  deps.appendNodeLog(userId, node.id, 'webhook', `Webhook 触发：${payloadPreview}`, nowMs)
  deps.emitPush?.(userId, wakeRes.jobId)
  return {
    ok: true,
    nodeId: node.id,
    ...(wakeRes.jobId ? { jobId: wakeRes.jobId } : {}),
    ...(wakeRes.runId ? { runId: wakeRes.runId } : {}),
    ...(wakeRes.approvalPending ? { approvalPending: true } : {}),
    ...(wakeRes.confirmationId ? { confirmationId: wakeRes.confirmationId } : {}),
  }
}

export interface ClusterWebhookTestResult {
  readonly ok: true
  readonly jobId?: string
  readonly runId?: string
  readonly approvalPending?: boolean
  readonly confirmationId?: string
  readonly reply?: string
  readonly snapshot: AssistantClusterSnapshot
}

export async function runClusterWebhookTest(
  deps: ClusterWebhookFlowDeps,
  userId: string,
  nodeId: string,
  payload?: unknown,
): Promise<ClusterWebhookTestResult> {
  const found = deps.getNodeWithSecret(userId, nodeId)
  if (!found) throw new AssistantError(404, 'CLUSTER_NODE_NOT_FOUND')
  const { node, secret } = found
  if (!node.webhook) throw new AssistantError(400, 'CLUSTER_WEBHOOK_NOT_CONFIGURED')

  const nowMs = deps.now()
  const effectivePayload =
    payload !== undefined
      ? payload
      : {
          event: 'test',
          source: 'cluster_webhook_test',
          nodeId: node.id,
          nodeName: node.name,
          timestamp: new Date(nowMs).toISOString(),
        }
  const { prompt, payloadPreview } = buildClusterWebhookWakePrompt({
    promptTemplate: node.webhook.promptTemplate,
    payload: effectivePayload,
    knownSecret: secret ?? undefined,
    isTest: true,
  })
  let wakeRes: Awaited<ReturnType<ClusterWebhookFlowDeps['wakeNode']>>
  try {
    wakeRes = await deps.wakeNode(userId, node.id, {
      prompt,
      reason: `Webhook 测试触发：${payloadPreview.slice(0, 80)}`,
      triggerKind: 'webhook',
    })
  } catch (err) {
    const isBlocked = err instanceof AssistantError && (err.status === 409 || err.status === 429)
    deps.recordNodeWebhookOutcome(userId, node.id, {
      status: isBlocked ? 'blocked' : 'error',
      error: err instanceof Error ? err.message : String(err),
      knownSecret: secret ?? undefined,
      nowMs,
    })
    deps.emitPush?.(userId)
    throw err
  }

  deps.recordNodeWebhookOutcome(userId, node.id, {
    status: 'ok',
    incrementFireCount: true,
    updateLastFiredAt: true,
    nowMs,
  })
  deps.appendNodeLog(userId, node.id, 'webhook', `Webhook 测试事件：${payloadPreview}`, nowMs)
  deps.emitPush?.(userId, wakeRes.jobId)
  return {
    ok: true,
    ...(wakeRes.jobId ? { jobId: wakeRes.jobId } : {}),
    ...(wakeRes.runId ? { runId: wakeRes.runId } : {}),
    ...(wakeRes.approvalPending ? { approvalPending: true } : {}),
    ...(wakeRes.confirmationId ? { confirmationId: wakeRes.confirmationId } : {}),
    ...(wakeRes.reply ? { reply: wakeRes.reply } : {}),
    snapshot: deps.getSnapshot(userId),
  }
}
