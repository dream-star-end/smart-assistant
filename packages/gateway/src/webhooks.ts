/**
 * Webhook Automation — let external events drive agents.
 *
 * Webhooks are defined in ~/.openclaude/webhooks.yaml:
 *
 *   webhooks:
 *     - id: github-push
 *       label: "GitHub Push"
 *       description: "Summarize push events"
 *       secret: "whsec_xxx"          # HMAC-SHA256 / secret 验证 (可选)
 *       requireSignature: false
 *       agent: main
 *       prompt: |
 *         收到 GitHub push 事件:
 *         仓库: {{repository.full_name}}
 *         分支: {{ref}}
 *         提交数: {{commits.length}}
 *         请简要总结这次推送。
 *       deliver: webchat
 *       enabled: true
 *
 * Endpoint: POST /api/webhooks/:id
 * The raw JSON payload is available as template variables via dot-path.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { paths } from '@openclaude/storage'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { eventBus, createEvent } from './eventBus.js'

export type WebhookDeliverTarget = 'local' | 'webchat' | 'telegram'

export interface WebhookDef {
  id: string
  label?: string
  description?: string
  secret?: string // HMAC-SHA256 / Bearer / X-Webhook-Secret verification secret
  requireSignature?: boolean
  agent: string
  prompt: string // template with {{dot.path}} placeholders
  deliver?: WebhookDeliverTarget
  enabled?: boolean
  createdAt?: number
  updatedAt?: number
  // Persisted execution status
  fireCount?: number
  lastFiredAt?: number
  lastStatus?: 'ok' | 'error'
  lastError?: string
}

export type WebhookWithEndpoint = WebhookDef & {
  endpoint: string
  hasSecret?: boolean
  secretPreview?: string
}

export type WebhookPublicItem = Omit<WebhookWithEndpoint, 'secret'> & {
  hasSecret: boolean
  secretPreview?: string
}

export interface WebhookLogEntry {
  id: string
  timestamp: number
  status: 'ok' | 'error'
  durationMs: number
  payloadSummary: string
  error?: string
  sessionId?: string
  isTest?: boolean
}

export const MAX_WEBHOOK_LOGS = 20

const SENSITIVE_KEY_RE = /secret|token|password|passwd|authorization|api[_-]?key|signature/i
const WHSEC_TOKEN_RE = /whsec_[a-zA-Z0-9_-]+/g
const MAX_PAYLOAD_SUMMARY_LEN = 240

function generateWebhookLogId(): string {
  return `whlog_${randomBytes(6).toString('hex')}`
}

function sanitizeLogText(text: string, knownSecret?: string): string {
  let out = text
  if (knownSecret && knownSecret.length >= 4) {
    out = out.split(knownSecret).join('[REDACTED]')
  }
  out = out.replace(WHSEC_TOKEN_RE, '[REDACTED]')
  return out
}

function redactPayloadValue(value: unknown, knownSecret?: string, depth = 0): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizeLogText(value, knownSecret)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (depth >= 4) return '[...]'
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => redactPayloadValue(item, knownSecret, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 24) {
        out['...'] = 'truncated'
        break
      }
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactPayloadValue(v, knownSecret, depth + 1)
      count += 1
    }
    return out
  }
  return sanitizeLogText(String(value), knownSecret)
}

export function summarizeWebhookPayload(payload: unknown, knownSecret?: string): string {
  if (payload === undefined || payload === null) return '{}'
  let raw: string
  if (typeof payload === 'string') {
    const trimmed = payload.trim()
    if (!trimmed) return '{}'
    try {
      const parsed = JSON.parse(trimmed)
      raw = JSON.stringify(redactPayloadValue(parsed, knownSecret))
    } catch {
      raw = sanitizeLogText(trimmed, knownSecret)
    }
  } else {
    try {
      raw = JSON.stringify(redactPayloadValue(payload, knownSecret))
    } catch {
      raw = sanitizeLogText(String(payload), knownSecret)
    }
  }
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (normalized.length <= MAX_PAYLOAD_SUMMARY_LEN) return normalized
  return `${normalized.slice(0, MAX_PAYLOAD_SUMMARY_LEN)}…`
}

export interface WebhookCreateInput {
  id?: string
  label?: string
  description?: string
  secret?: string
  requireSignature?: boolean
  agent?: string
  prompt: string
  deliver?: WebhookDeliverTarget
  enabled?: boolean
}

export interface WebhookUpdatePatch {
  label?: string
  description?: string
  agent?: string
  prompt?: string
  deliver?: WebhookDeliverTarget
  enabled?: boolean
  requireSignature?: boolean
  rotateSecret?: boolean
}

export interface WebhookAuthHeaders {
  signature?: string
  secretHeader?: string
  authorization?: string
}

export interface WebhookFile {
  webhooks: WebhookDef[]
}

export class WebhookValidationError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'WebhookValidationError'
    this.status = status
  }
}

export const WEBHOOK_ID_RE = /^[a-zA-Z0-9_-]{2,64}$/
const VALID_DELIVER_TARGETS = new Set<WebhookDeliverTarget>(['local', 'webchat', 'telegram'])

const DEFAULT_WEBHOOK_FILE = `${paths.home}/webhooks.yaml`

function generateWebhookId(): string {
  return `wh_${randomBytes(6).toString('hex')}`
}

function generateWebhookSecret(): string {
  return `whsec_${randomBytes(16).toString('hex')}`
}

async function ensureWebhookFile(filePath: string): Promise<WebhookFile> {
  try {
    if (existsSync(filePath)) {
      const raw = await readFile(filePath, 'utf-8')
      const parsed = parseYaml(raw) as WebhookFile | null | undefined
      if (parsed === null || parsed === undefined) return { webhooks: [] }
      if (typeof parsed !== 'object' || (parsed.webhooks !== undefined && !Array.isArray(parsed.webhooks))) {
        throw new Error('webhooks 字段格式非法')
      }
      return { webhooks: parsed.webhooks ?? [] }
    }
  } catch (err) {
    // 文件存在但读/解析失败(损坏 YAML/权限):**不能**静默当空文件覆写 —— 那会把用户
    // 已配置的 webhooks 全部清零且无任何痕迹。抛出让本次操作失败可见,由人修文件。
    throw new Error(
      `webhooks.yaml 存在但无法读取/解析(拒绝覆写以免丢配置): ${(err as Error)?.message ?? String(err)}`,
    )
  }
  const file: WebhookFile = { webhooks: [] }
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, stringifyYaml(file))
  return file
}

/**
 * Resolve {{dot.path}} template variables against a JSON payload.
 * Supports nested paths like {{repository.owner.login}} and {{commits.length}}.
 */
export function resolveTemplate(template: string, payload: unknown): string {
  return template.replace(/\{\{([^}]+)\}\}/g, (_, path: string) => {
    const parts = path.trim().split('.')
    let val: any = payload
    for (const p of parts) {
      if (val == null) return `{{${path}}}`
      val = val[p]
    }
    if (val === undefined || val === null) return `{{${path}}}`
    if (typeof val === 'object') return JSON.stringify(val)
    return String(val)
  })
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

/**
 * Verify HMAC-SHA256 signature (GitHub-style: `sha256=<hex>`).
 */
function verifySignature(secret: string, body: string, signature: string): boolean {
  const expected = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
  return constantTimeEqual(expected, signature)
}

function extractBearerSecret(authorization?: string): string | undefined {
  if (!authorization) return undefined
  const m = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  return m ? m[1]!.trim() : undefined
}

export function maskWebhookSecret(secret?: string): string | undefined {
  if (!secret) return undefined
  const prefixLen = Math.min(secret.startsWith('whsec_') ? 10 : 6, Math.max(0, secret.length - 4))
  if (prefixLen <= 0) return '••••••••'
  return `${secret.slice(0, prefixLen)}••••`
}

export function redactWebhookSecret(w: WebhookWithEndpoint | WebhookPublicItem): WebhookPublicItem {
  const { secret, ...rest } = w as WebhookWithEndpoint
  const hasSecret =
    typeof secret === 'string' && secret.length > 0 ? true : Boolean(w.hasSecret)
  const secretPreview =
    typeof secret === 'string' && secret.length > 0
      ? maskWebhookSecret(secret)
      : w.secretPreview
  return {
    ...rest,
    hasSecret,
    ...(secretPreview ? { secretPreview } : {}),
  }
}

function withEndpoint(w: WebhookDef): WebhookWithEndpoint {
  const hasSecret = typeof w.secret === 'string' && w.secret.length > 0
  const secretPreview = hasSecret ? maskWebhookSecret(w.secret) : undefined
  return {
    ...w,
    endpoint: `/api/webhooks/${w.id}`,
    hasSecret,
    ...(secretPreview ? { secretPreview } : {}),
  }
}

function sanitizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export class WebhookRouter {
  private webhooks: WebhookDef[] = []
  private logsByWebhook = new Map<string, WebhookLogEntry[]>()
  private latestLogIdByWebhook = new Map<string, string>()
  private readonly filePath: string

  constructor(filePath: string = DEFAULT_WEBHOOK_FILE) {
    this.filePath = filePath
  }

  private get logsFilePath(): string {
    return `${this.filePath}.logs.json`
  }

  async load(): Promise<void> {
    const file = await ensureWebhookFile(this.filePath)
    this.webhooks = file.webhooks ?? []
    await this._loadLogs()
  }

  /** Return up to MAX_WEBHOOK_LOGS recent trigger logs for a webhook (newest first). */
  getLogs(id: string): WebhookLogEntry[] {
    const entries = this.logsByWebhook.get(id)
    if (!entries || entries.length === 0) return []
    return entries.map((entry) => ({ ...entry }))
  }

  /** Get a webhook by ID, including disabled webhooks. */
  get(id: string): WebhookDef | null {
    return this.webhooks.find((w) => w.id === id) ?? null
  }

  /** Find an enabled webhook by ID, returns null if not found or disabled. */
  find(id: string): WebhookDef | null {
    const wh = this.webhooks.find((w) => w.id === id)
    if (!wh || wh.enabled === false) return null
    return wh
  }

  /** Create a new webhook with validation and sensible defaults. */
  async create(input: WebhookCreateInput): Promise<WebhookWithEndpoint> {
    if (!input || typeof input !== 'object') {
      throw new WebhookValidationError(400, 'invalid webhook payload')
    }
    if (typeof input.prompt !== 'string' || input.prompt.trim().length === 0) {
      throw new WebhookValidationError(400, 'prompt is required')
    }

    let id: string
    if (input.id !== undefined && input.id !== '') {
      if (typeof input.id !== 'string' || !WEBHOOK_ID_RE.test(input.id)) {
        throw new WebhookValidationError(400, 'invalid webhook id (must match /^[a-zA-Z0-9_-]{2,64}$/)')
      }
      if (this.webhooks.some((w) => w.id === input.id)) {
        throw new WebhookValidationError(409, 'webhook id already exists')
      }
      id = input.id
    } else {
      id = generateWebhookId()
      while (this.webhooks.some((w) => w.id === id)) {
        id = generateWebhookId()
      }
    }

    const deliver: WebhookDeliverTarget = input.deliver ?? 'webchat'
    if (!VALID_DELIVER_TARGETS.has(deliver)) {
      throw new WebhookValidationError(400, 'invalid deliver target')
    }

    const agent =
      typeof input.agent === 'string' && input.agent.trim().length > 0 ? input.agent.trim() : 'main'
    const secret =
      typeof input.secret === 'string' && input.secret.trim().length > 0
        ? input.secret.trim()
        : generateWebhookSecret()
    const now = Date.now()

    const wh: WebhookDef = {
      id,
      ...(sanitizeOptionalText(input.label) ? { label: sanitizeOptionalText(input.label) } : {}),
      ...(sanitizeOptionalText(input.description)
        ? { description: sanitizeOptionalText(input.description) }
        : {}),
      secret,
      requireSignature: input.requireSignature ?? false,
      agent,
      prompt: input.prompt,
      deliver,
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
      fireCount: 0,
    }

    this.webhooks.push(wh)
    await this._save()
    return withEndpoint(wh)
  }

  /** Update an existing webhook by ID. Returns null if not found. */
  async update(id: string, patch: WebhookUpdatePatch): Promise<WebhookWithEndpoint | null> {
    const wh = this.webhooks.find((w) => w.id === id)
    if (!wh) return null
    if (!patch || typeof patch !== 'object') {
      throw new WebhookValidationError(400, 'invalid update payload')
    }

    if (patch.prompt !== undefined) {
      if (typeof patch.prompt !== 'string' || patch.prompt.trim().length === 0) {
        throw new WebhookValidationError(400, 'prompt cannot be empty')
      }
      wh.prompt = patch.prompt
    }

    if (patch.deliver !== undefined) {
      if (!VALID_DELIVER_TARGETS.has(patch.deliver)) {
        throw new WebhookValidationError(400, 'invalid deliver target')
      }
      wh.deliver = patch.deliver
    }

    if (patch.agent !== undefined) {
      if (typeof patch.agent !== 'string' || patch.agent.trim().length === 0) {
        throw new WebhookValidationError(400, 'agent cannot be empty')
      }
      wh.agent = patch.agent.trim()
    }

    if (patch.label !== undefined) {
      const next = sanitizeOptionalText(patch.label)
      if (next) wh.label = next
      else delete wh.label
    }

    if (patch.description !== undefined) {
      const next = sanitizeOptionalText(patch.description)
      if (next) wh.description = next
      else delete wh.description
    }

    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        throw new WebhookValidationError(400, 'enabled must be a boolean')
      }
      wh.enabled = patch.enabled
    }

    if (patch.requireSignature !== undefined) {
      if (typeof patch.requireSignature !== 'boolean') {
        throw new WebhookValidationError(400, 'requireSignature must be a boolean')
      }
      wh.requireSignature = patch.requireSignature
    }

    if (patch.rotateSecret === true) {
      wh.secret = generateWebhookSecret()
    }

    wh.updatedAt = Date.now()
    await this._save()
    return withEndpoint(wh)
  }

  /** Record async execution outcome (ok / error) and persist silently. */
  async recordExecutionResult(
    id: string,
    status: 'ok' | 'error',
    error?: string,
    opts?: { durationMs?: number; sessionId?: string },
  ): Promise<void> {
    const wh = this.webhooks.find((w) => w.id === id)
    if (!wh) return
    const safeError =
      status === 'error'
        ? sanitizeLogText(error ? error.slice(0, 500) : 'execution failed', wh.secret)
        : undefined
    wh.lastStatus = status
    if (status === 'error') {
      wh.lastError = safeError
    } else {
      delete wh.lastError
    }
    const entries = this.logsByWebhook.get(id)
    const latestId = this.latestLogIdByWebhook.get(id)
    const target =
      (latestId ? entries?.find((entry) => entry.id === latestId) : undefined) ?? entries?.[0]
    if (target) {
      target.status = status
      target.durationMs =
        typeof opts?.durationMs === 'number' && Number.isFinite(opts.durationMs)
          ? Math.max(0, Math.round(opts.durationMs))
          : Math.max(target.durationMs, Date.now() - target.timestamp)
      if (status === 'error') {
        target.error = safeError
      } else {
        target.error = undefined
      }
      if (opts?.sessionId) {
        target.sessionId = opts.sessionId
      }
    } else {
      this._pushLog(id, {
        id: generateWebhookLogId(),
        timestamp: Date.now(),
        status,
        durationMs:
          typeof opts?.durationMs === 'number' && Number.isFinite(opts.durationMs)
            ? Math.max(0, Math.round(opts.durationMs))
            : 0,
        payloadSummary: '{}',
        ...(status === 'error' && safeError ? { error: safeError } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
      })
    }
    try {
      await this._save()
    } catch {
      // Silent fault tolerance on execution status persistence
    }
    await this._saveLogsSilent()
  }

  /**
   * Process an incoming webhook request.
   * Backward compatible with `process(wh, rawBody, sig?: string)` and also
   * supports `{ signature?, secretHeader?, authorization? }`.
   * Returns { ok, error? } — the actual agent execution is async.
   */
  async process(
    webhook: WebhookDef,
    rawBody: string,
    headersOrSig?: string | WebhookAuthHeaders,
  ): Promise<{ ok: boolean; error?: string }> {
    const startedAt = Date.now()
    const authHeaders: WebhookAuthHeaders =
      typeof headersOrSig === 'string' ? { signature: headersOrSig } : (headersOrSig ?? {})

    // Signature / secret verification policy:
    // - requireSignature === false → skip (relies on master unforgeable ingress token)
    // - requireSignature === true OR (requireSignature === undefined && Boolean(webhook.secret)) → verify
    const mustVerify =
      webhook.requireSignature === true ||
      (webhook.requireSignature === undefined && Boolean(webhook.secret))

    if (mustVerify) {
      const sig = authHeaders.signature?.trim() || ''
      const secretHeader = authHeaders.secretHeader?.trim() || ''
      const bearerSecret = extractBearerSecret(authHeaders.authorization) || ''

      if (!sig && !secretHeader && !bearerSecret) {
        this._pushLog(webhook.id, {
          id: generateWebhookLogId(),
          timestamp: startedAt,
          status: 'error',
          durationMs: Math.max(0, Date.now() - startedAt),
          payloadSummary: summarizeWebhookPayload(rawBody, webhook.secret),
          error: 'missing signature',
        })
        await this._saveLogsSilent()
        return { ok: false, error: 'missing signature' }
      }
      if (!webhook.secret) {
        this._pushLog(webhook.id, {
          id: generateWebhookLogId(),
          timestamp: startedAt,
          status: 'error',
          durationMs: Math.max(0, Date.now() - startedAt),
          payloadSummary: summarizeWebhookPayload(rawBody, webhook.secret),
          error: 'invalid signature',
        })
        await this._saveLogsSilent()
        return { ok: false, error: 'invalid signature' }
      }
      const sigOk = sig ? verifySignature(webhook.secret, rawBody, sig) : false
      const headerOk = secretHeader ? constantTimeEqual(webhook.secret, secretHeader) : false
      const bearerOk = bearerSecret ? constantTimeEqual(webhook.secret, bearerSecret) : false
      if (!sigOk && !headerOk && !bearerOk) {
        this._pushLog(webhook.id, {
          id: generateWebhookLogId(),
          timestamp: startedAt,
          status: 'error',
          durationMs: Math.max(0, Date.now() - startedAt),
          payloadSummary: summarizeWebhookPayload(rawBody, webhook.secret),
          error: 'invalid signature',
        })
        await this._saveLogsSilent()
        return { ok: false, error: 'invalid signature' }
      }
    }

    // Parse payload
    let payload: unknown
    if (!rawBody.trim()) {
      payload = {}
    } else {
      try {
        payload = JSON.parse(rawBody)
      } catch {
        payload = { raw: rawBody }
      }
    }

    // Resolve template
    const resolvedPrompt = resolveTemplate(webhook.prompt, payload)

    // Emit event (gatewayLifecycle.ts listens and routes to agent)
    eventBus.emit('webhook.received', createEvent('webhook.received', webhook.agent, {
      webhookId: webhook.id,
      payload: {
        resolvedPrompt,
        rawPayload: payload,
        deliver: webhook.deliver ?? 'webchat',
      },
    }))

    webhook.fireCount = (webhook.fireCount ?? 0) + 1
    webhook.lastFiredAt = Date.now()
    webhook.lastStatus = 'ok'
    delete webhook.lastError

    const logId = generateWebhookLogId()
    this._pushLog(webhook.id, {
      id: logId,
      timestamp: startedAt,
      status: 'ok',
      durationMs: Math.max(0, Date.now() - startedAt),
      payloadSummary: summarizeWebhookPayload(payload, webhook.secret),
    })
    this.latestLogIdByWebhook.set(webhook.id, logId)

    try {
      await this._save()
    } catch {
      // Persistence failure should not fail an already-dispatched trigger
    }
    await this._saveLogsSilent()

    return { ok: true }
  }

  /**
   * Manually trigger a webhook for testing (bypasses signature check and works even if disabled).
   */
  async test(
    id: string,
    payload?: unknown,
  ): Promise<
    { ok: true; webhook: WebhookWithEndpoint } | { ok: false; error: string; notFound?: boolean }
  > {
    const startedAt = Date.now()
    const wh = this.get(id)
    if (!wh) {
      return { ok: false, error: 'webhook not found', notFound: true }
    }

    const effectivePayload =
      payload !== undefined
        ? payload
        : {
            event: 'test',
            message: '来自 OpenClaude 的测试事件',
            timestamp: new Date().toISOString(),
          }

    const resolvedPrompt = resolveTemplate(wh.prompt, effectivePayload)

    eventBus.emit('webhook.received', createEvent('webhook.received', wh.agent, {
      webhookId: wh.id,
      payload: {
        resolvedPrompt,
        rawPayload: effectivePayload,
        deliver: wh.deliver ?? 'webchat',
        isTest: true,
      },
    }))

    wh.fireCount = (wh.fireCount ?? 0) + 1
    wh.lastFiredAt = Date.now()
    wh.lastStatus = 'ok'
    delete wh.lastError

    const logId = generateWebhookLogId()
    this._pushLog(wh.id, {
      id: logId,
      timestamp: startedAt,
      status: 'ok',
      durationMs: Math.max(0, Date.now() - startedAt),
      payloadSummary: summarizeWebhookPayload(effectivePayload, wh.secret),
      isTest: true,
    })
    this.latestLogIdByWebhook.set(wh.id, logId)

    await this._save()
    await this._saveLogsSilent()
    return { ok: true, webhook: withEndpoint(wh) }
  }

  /** List all webhooks with status info (never returns plaintext secret). */
  list(): WebhookPublicItem[] {
    return this.webhooks.map((w) => redactWebhookSecret(withEndpoint(w)))
  }

  /** Add or replace a webhook. */
  async add(webhook: WebhookDef): Promise<void> {
    this.webhooks = this.webhooks.filter((w) => w.id !== webhook.id)
    this.webhooks.push(webhook)
    await this._save()
  }

  /** Remove a webhook by ID. */
  async remove(id: string): Promise<boolean> {
    const before = this.webhooks.length
    this.webhooks = this.webhooks.filter((w) => w.id !== id)
    if (this.webhooks.length === before) return false
    this.logsByWebhook.delete(id)
    this.latestLogIdByWebhook.delete(id)
    await this._save()
    await this._saveLogsSilent()
    return true
  }

  private _pushLog(webhookId: string, entry: WebhookLogEntry): void {
    const list = this.logsByWebhook.get(webhookId) ?? []
    list.unshift(entry)
    if (list.length > MAX_WEBHOOK_LOGS) {
      list.length = MAX_WEBHOOK_LOGS
    }
    this.logsByWebhook.set(webhookId, list)
  }

  private async _loadLogs(): Promise<void> {
    this.logsByWebhook.clear()
    this.latestLogIdByWebhook.clear()
    if (!existsSync(this.logsFilePath)) return
    try {
      const raw = await readFile(this.logsFilePath, 'utf-8')
      const parsed = JSON.parse(raw) as { logs?: Record<string, unknown> } | null
      const map = parsed && typeof parsed === 'object' ? parsed.logs : null
      if (!map || typeof map !== 'object') return
      for (const [whId, items] of Object.entries(map)) {
        if (!Array.isArray(items)) continue
        const valid: WebhookLogEntry[] = []
        for (const item of items) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Partial<WebhookLogEntry>
          if (typeof rec.id !== 'string' || typeof rec.timestamp !== 'number') continue
          valid.push({
            id: rec.id,
            timestamp: rec.timestamp,
            status: rec.status === 'error' ? 'error' : 'ok',
            durationMs:
              typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs)
                ? Math.max(0, rec.durationMs)
                : 0,
            payloadSummary:
              typeof rec.payloadSummary === 'string'
                ? sanitizeLogText(rec.payloadSummary)
                : '{}',
            ...(typeof rec.error === 'string' && rec.error
              ? { error: sanitizeLogText(rec.error) }
              : {}),
            ...(typeof rec.sessionId === 'string' && rec.sessionId
              ? { sessionId: rec.sessionId }
              : {}),
            ...(rec.isTest === true ? { isTest: true } : {}),
          })
          if (valid.length >= MAX_WEBHOOK_LOGS) break
        }
        if (valid.length > 0) {
          this.logsByWebhook.set(whId, valid)
        }
      }
    } catch {
      // Corrupt or unreadable logs sidecar must never block webhooks.yaml startup
    }
  }

  private async _saveLogsSilent(): Promise<void> {
    try {
      await mkdir(dirname(this.logsFilePath), { recursive: true })
      const serialized: Record<string, WebhookLogEntry[]> = {}
      for (const [whId, entries] of this.logsByWebhook.entries()) {
        if (entries.length > 0) serialized[whId] = entries.slice(0, MAX_WEBHOOK_LOGS)
      }
      await writeFile(this.logsFilePath, JSON.stringify({ version: 1, logs: serialized }, null, 2))
    } catch {
      // Silent fault tolerance for log sidecar persistence
    }
  }

  private async _save(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    await writeFile(this.filePath, stringifyYaml({ webhooks: this.webhooks }))
  }
}
