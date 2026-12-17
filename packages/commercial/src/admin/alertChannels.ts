/**
 * T-63 — admin 告警通道 CRUD(目前只有 ilink_wechat,预留多 channel_type)。
 *
 * iLink bot_token 使用 AES-256-GCM 加密后存 DB:
 *   - encrypt() 返 {ciphertext, nonce},nonce 每次 random → 同 token 多次加密密文不同
 *   - 明文永不落库,也不返回给前端;只有 ilinkAlertWorker 在 long-poll / send 时解密
 *   - 审计写 admin_audit,不记录明文或密文,只记 id + label + account_id
 *
 * Activation 状态机:
 *   pending (扫码成功,bot_token 已存) →
 *     收到 admin 给 bot 的第一条入站消息(context_token 被 worker 持久化) → active
 *     session expired / long-poll 连错 → error
 *     admin 禁用 → disabled
 */

import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { query, tx, type QueryRunner } from '../db/queries.js'
import { encrypt, decrypt, AeadError } from '../crypto/aead.js'
import { loadKmsKey } from '../crypto/keys.js'
import { writeAdminAudit } from './audit.js'

export type ChannelType = 'ilink_wechat' | 'telegram' | 'wecom_bot' | 'wecom_aibot'
export type Severity = 'info' | 'warning' | 'critical'
export type ActivationStatus = 'pending' | 'active' | 'disabled' | 'error'

export interface AlertChannelRow {
  id: string
  admin_id: string
  channel_type: ChannelType
  label: string
  enabled: boolean
  severity_min: Severity
  event_types: string[]
  /** iLink bot 身份 */
  ilink_account_id: string | null
  /** 扫码者的 wechat ilink_user_id */
  ilink_login_user_id: string | null
  /** 告警接收端(一般等于 ilink_login_user_id) */
  target_sender_id: string | null
  activation_status: ActivationStatus
  last_inbound_at: string | null
  last_send_at: string | null
  last_error: string | null
  /** 是否已捕获 context_token(用于 UI 显示"可发送") */
  has_context_token: boolean
  /** Telegram chat_id(数字或 @username);non-telegram 行为 null */
  tg_chat_id: string | null
  /** WeCom aibot BotID(非密);non-aibot 行为 null */
  aibot_bot_id: string | null
  /** WeCom aibot 已学习的推送目标 chatid;未绑定 / non-aibot 行为 null */
  aibot_chat_id: string | null
  /** WeCom aibot 已学习的推送目标会话类型 single|group;未绑定 / non-aibot 行为 null */
  aibot_chat_type: string | null
  created_at: string
  updated_at: string
}

export class ChannelNotFoundError extends Error {
  constructor(id: string | number | bigint) {
    super(`alert channel not found: ${id}`)
    this.name = 'ChannelNotFoundError'
  }
}

/** 解密后给 worker 用的完整 secrets;调用后 token.fill(0) 风险由调用方自理。 */
export interface ChannelSecrets {
  botToken: string
  contextToken: string | null
  getUpdatesBuf: string
  targetSenderId: string | null
  ilinkAccountId: string | null
  /** Telegram 通道有值;iLink 通道为 null。 */
  tgChatId: string | null
  /** WeCom aibot BotID(非密);non-aibot 通道为 null。 */
  aibotBotId: string | null
  /** WeCom aibot 已学习推送目标 chatid;未绑定 / non-aibot 通道为 null。 */
  aibotChatId: string | null
  /** WeCom aibot 已学习推送目标会话类型 single|group;未绑定 / non-aibot 通道为 null。 */
  aibotChatType: string | null
}

const LABEL_RE = /^[\p{L}\p{N} _./:()\-]{1,64}$/u
const EVENT_TYPE_RE = /^[a-z][a-z0-9_]*\.[a-z0-9_]+$/

function normalizeEventTypes(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new RangeError('event_types must be array')
  const out: string[] = []
  for (const x of raw) {
    if (typeof x !== 'string') throw new RangeError('event_types item must be string')
    if (!EVENT_TYPE_RE.test(x)) throw new RangeError(`invalid event_type: ${x}`)
    out.push(x)
  }
  // 去重保持顺序
  return Array.from(new Set(out))
}

function validateSeverity(s: unknown): Severity {
  if (s !== 'info' && s !== 'warning' && s !== 'critical') {
    throw new RangeError('severity_min must be info|warning|critical')
  }
  return s
}

function validateLabel(s: unknown): string {
  if (typeof s !== 'string') throw new RangeError('label must be string')
  const t = s.trim()
  if (!LABEL_RE.test(t)) throw new RangeError('label must be 1-64 unicode chars')
  return t
}

function rowToView(r: Record<string, unknown>): AlertChannelRow {
  let events: string[] = []
  if (Array.isArray(r.event_types)) events = r.event_types as string[]
  return {
    id: String(r.id),
    admin_id: String(r.admin_id),
    channel_type: r.channel_type as ChannelType,
    label: r.label as string,
    enabled: r.enabled as boolean,
    severity_min: r.severity_min as Severity,
    event_types: events,
    ilink_account_id: (r.ilink_account_id as string | null) ?? null,
    ilink_login_user_id: (r.ilink_login_user_id as string | null) ?? null,
    target_sender_id: (r.target_sender_id as string | null) ?? null,
    activation_status: r.activation_status as ActivationStatus,
    last_inbound_at: r.last_inbound_at ? (r.last_inbound_at as Date).toISOString() : null,
    last_send_at: r.last_send_at ? (r.last_send_at as Date).toISOString() : null,
    last_error: (r.last_error as string | null) ?? null,
    has_context_token: Boolean(r.has_context_token),
    tg_chat_id: (r.tg_chat_id as string | null) ?? null,
    aibot_bot_id: (r.aibot_bot_id as string | null) ?? null,
    aibot_chat_id: (r.aibot_chat_id as string | null) ?? null,
    aibot_chat_type: (r.aibot_chat_type as string | null) ?? null,
    created_at: (r.created_at as Date).toISOString(),
    updated_at: (r.updated_at as Date).toISOString(),
  }
}

const SELECT_COLUMNS = `
  id::text AS id,
  admin_id::text AS admin_id,
  channel_type,
  label,
  enabled,
  severity_min,
  COALESCE(event_types, '[]'::jsonb) AS event_types,
  ilink_account_id,
  ilink_login_user_id,
  target_sender_id,
  activation_status,
  last_inbound_at,
  last_send_at,
  last_error,
  (context_token IS NOT NULL AND length(context_token) > 0) AS has_context_token,
  tg_chat_id,
  aibot_bot_id,
  aibot_chat_id,
  aibot_chat_type,
  created_at,
  updated_at
`

// ─── CRUD ─────────────────────────────────────────────────────────────

/** 列出所有通道(admin UI 用;不分 admin,超管能看全部以便运维协作)。 */
export async function listAlertChannels(): Promise<AlertChannelRow[]> {
  const r = await query<Record<string, unknown>>(
    // ORDER BY admin_alert_channels.id —— SELECT_COLUMNS 含 \`id::text AS id\`,
    // qualify 列名避免按 text 排(channels 行数现在虽小,同型 bug 一律封死)。
    `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels ORDER BY admin_alert_channels.id DESC`,
  )
  return r.rows.map(rowToView)
}

export async function getAlertChannel(
  id: string | number | bigint,
): Promise<AlertChannelRow | null> {
  const r = await query<Record<string, unknown>>(
    `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels WHERE id = $1`,
    [String(id)],
  )
  return r.rows.length === 0 ? null : rowToView(r.rows[0])
}

export interface CreateIlinkChannelInput {
  adminId: bigint | number | string
  label: string
  botToken: string
  ilinkAccountId: string
  ilinkLoginUserId: string
  /** 默认 = ilinkLoginUserId(告警发回给扫码者自己) */
  targetSenderId?: string
  severityMin?: Severity
  eventTypes?: string[]
  ip?: string | null
  userAgent?: string | null
}

/**
 * 扫码成功后落库:AEAD 加密 bot_token,通道先进 pending 态,
 * 等 ilinkAlertWorker 第一次收到入站消息再转 active。
 */
export async function createIlinkChannel(input: CreateIlinkChannelInput): Promise<AlertChannelRow> {
  const label = validateLabel(input.label)
  const severity = validateSeverity(input.severityMin ?? 'warning')
  const events = normalizeEventTypes(input.eventTypes ?? [])
  if (!input.botToken || input.botToken.length < 8) {
    throw new RangeError('botToken invalid')
  }
  if (!input.ilinkAccountId || !input.ilinkLoginUserId) {
    throw new RangeError('ilink ids missing')
  }
  const target = input.targetSenderId ?? input.ilinkLoginUserId

  const kmsKey = loadKmsKey()
  const enc = encrypt(input.botToken, kmsKey)
  kmsKey.fill(0)

  return tx(async (client: PoolClient) => {
    // 2026-04-23 Codex FAIL finding #2:前端 /ilink/poll 在多 tab / 重复点击
    // 场景下会并发走到这里,同一 (admin, bot account, wechat user) 被多插几份
    // 通道。依靠 idx_aac_ilink_identity partial unique 去重,拿到 0 行说明已
    // 存在 → 回读返回(不额外再写 audit,避免每次重复扫码都刷一条 audit)。
    // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- Only the fixed SELECT_COLUMNS allowlist is returned, never credential columns.
    const ins = await client.query<Record<string, unknown>>(
      `INSERT INTO admin_alert_channels(
         admin_id, channel_type, label, enabled, severity_min, event_types,
         bot_token_enc, bot_token_nonce,
         ilink_account_id, ilink_login_user_id, target_sender_id,
         activation_status,
         updated_by
       ) VALUES (
         $1::bigint, 'ilink_wechat', $2, TRUE, $3, $4::jsonb,
         $5, $6,
         $7, $8, $9,
         'pending',
         $1::bigint
       )
       ON CONFLICT (admin_id, ilink_account_id, ilink_login_user_id)
         WHERE channel_type = 'ilink_wechat'
           AND ilink_account_id IS NOT NULL
           AND ilink_login_user_id IS NOT NULL
         DO NOTHING
       RETURNING ${SELECT_COLUMNS}`,
      [
        String(input.adminId),
        label,
        severity,
        JSON.stringify(events),
        enc.ciphertext,
        enc.nonce,
        input.ilinkAccountId,
        input.ilinkLoginUserId,
        target,
      ],
    )

    if (ins.rows.length === 0) {
      // 并发重复扫码 → 返回已存在的那条
      // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- SELECT_COLUMNS is a fixed redacted projection shared by all channel reads.
      const existing = await client.query<Record<string, unknown>>(
        `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels
          WHERE admin_id = $1::bigint
            AND channel_type = 'ilink_wechat'
            AND ilink_account_id = $2
            AND ilink_login_user_id = $3`,
        [String(input.adminId), input.ilinkAccountId, input.ilinkLoginUserId],
      )
      if (existing.rows.length === 0) {
        // 概率极低,但要打回可追溯错误
        throw new Error('alert channel upsert conflicted but cannot find existing row')
      }
      return rowToView(existing.rows[0])
    }

    const row = rowToView(ins.rows[0])
    await writeAdminAudit(client, {
      adminId: input.adminId,
      action: 'alert_channel.create',
      target: `channel:${row.id}`,
      after: {
        channel_type: row.channel_type,
        label: row.label,
        severity_min: row.severity_min,
        event_types: row.event_types,
        ilink_account_id: row.ilink_account_id,
      },
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    })
    return row
  })
}

// ─── Telegram channel creation ────────────────────────────────────────

/**
 * Telegram chat_id 验证。允许:
 *   - `-?\d{1,32}`     用户 / 群组 / supergroup / channel 数字 ID(可负)
 *   - `@[A-Za-z0-9_]{3,32}` 公开 channel/bot username
 * 不限制数字位数严格上限,Telegram 未来可能扩,正则给 32 位上限够用。
 */
const TG_CHAT_ID_RE = /^(?:-?\d{1,32}|@[A-Za-z0-9_]{3,32})$/

/**
 * Telegram bot token 形如 `<digits>:<base64ish>` 长度通常 45+ 字符。
 * 我们只做最低限度检查,真正的合法性靠 Telegram API 401/404 反馈。
 */
export function validateTgBotToken(s: unknown): string {
  if (typeof s !== 'string') throw new RangeError('bot_token must be string')
  const t = s.trim()
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(t)) {
    throw new RangeError("bot_token format invalid (expected '<digits>:<token>')")
  }
  return t
}

export function validateTgChatId(s: unknown): string {
  if (typeof s !== 'string') throw new RangeError('chat_id must be string')
  const t = s.trim()
  if (!TG_CHAT_ID_RE.test(t))
    throw new RangeError('chat_id format invalid (expected -?digits or @username)')
  return t
}

export interface CreateTelegramChannelInput {
  adminId: bigint | number | string
  label: string
  botToken: string
  chatId: string
  severityMin?: Severity
  eventTypes?: string[]
  ip?: string | null
  userAgent?: string | null
}

/**
 * 落库一条 Telegram 通道。无扫码 / 无 inbound 流程,activation_status 直接 = 'active'。
 * bot_token AES-GCM 加密入 bot_token_enc / nonce(同 iLink 共享密钥),chat_id 明文。
 *
 * 并发幂等:同 (admin_id, tg_chat_id) 命中 partial unique idx_aac_tg_identity → 返回已有行(不重复 audit)。
 */
export async function createTelegramChannel(
  input: CreateTelegramChannelInput,
): Promise<AlertChannelRow> {
  const label = validateLabel(input.label)
  const severity = validateSeverity(input.severityMin ?? 'warning')
  const events = normalizeEventTypes(input.eventTypes ?? [])
  const botToken = validateTgBotToken(input.botToken)
  const chatId = validateTgChatId(input.chatId)

  const kmsKey = loadKmsKey()
  const enc = encrypt(botToken, kmsKey)
  kmsKey.fill(0)

  return tx(async (client: PoolClient) => {
    // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- Only the fixed SELECT_COLUMNS allowlist is returned, never credential columns.
    const ins = await client.query<Record<string, unknown>>(
      `INSERT INTO admin_alert_channels(
         admin_id, channel_type, label, enabled, severity_min, event_types,
         bot_token_enc, bot_token_nonce,
         tg_chat_id,
         activation_status,
         updated_by
       ) VALUES (
         $1::bigint, 'telegram', $2, TRUE, $3, $4::jsonb,
         $5, $6,
         $7,
         'active',
         $1::bigint
       )
       ON CONFLICT (admin_id, tg_chat_id)
         WHERE channel_type = 'telegram'
           AND tg_chat_id IS NOT NULL
         DO NOTHING
       RETURNING ${SELECT_COLUMNS}`,
      [
        String(input.adminId),
        label,
        severity,
        JSON.stringify(events),
        enc.ciphertext,
        enc.nonce,
        chatId,
      ],
    )

    if (ins.rows.length === 0) {
      // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- SELECT_COLUMNS is a fixed redacted projection shared by all channel reads.
      const existing = await client.query<Record<string, unknown>>(
        `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels
          WHERE admin_id = $1::bigint
            AND channel_type = 'telegram'
            AND tg_chat_id = $2`,
        [String(input.adminId), chatId],
      )
      if (existing.rows.length === 0) {
        throw new Error('telegram channel upsert conflicted but cannot find existing row')
      }
      return rowToView(existing.rows[0])
    }

    const row = rowToView(ins.rows[0])
    await writeAdminAudit(client, {
      adminId: input.adminId,
      action: 'alert_channel.create',
      target: `channel:${row.id}`,
      after: {
        channel_type: row.channel_type,
        label: row.label,
        severity_min: row.severity_min,
        event_types: row.event_types,
        tg_chat_id: row.tg_chat_id,
      },
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    })
    return row
  })
}

// ─── WeCom(企业微信群机器人)channel creation ───────────────────────

/**
 * 解析企业微信群机器人 webhook key。宽容处理(boss 直接粘整条 URL 也要能用):
 *   - 整条 URL(https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=XXX)→ 抽 key 参数
 *   - 裸 "key=XXX" / "?key=XXX" 片段(没带协议)→ 正则抽 XXX
 *   - 裸 key → 直接用
 * 企微 key 是 uuid-ish(hex + 连字符);放宽为 [A-Za-z0-9._-]{16,128},真正合法性
 * 靠企微 webhook 的 errcode=93000 反馈。
 */
export function validateWecomWebhook(s: unknown): string {
  if (typeof s !== 'string') throw new RangeError('webhook must be string')
  let raw = s.trim()
  if (raw.length === 0) throw new RangeError('webhook required')
  if (/^https?:\/\//i.test(raw)) {
    let u: URL
    try {
      u = new URL(raw)
    } catch {
      throw new RangeError('webhook URL invalid')
    }
    const key = u.searchParams.get('key')
    if (!key) throw new RangeError('webhook URL missing key param')
    raw = key.trim()
  } else {
    // 没带协议但粘了 "key=xxx" 片段(如 "?key=abc" 或 "send?key=abc")
    const m = raw.match(/[?&]?key=([^&\s]+)/)
    if (m) raw = m[1].trim()
  }
  if (!/^[A-Za-z0-9._-]{16,128}$/.test(raw)) {
    throw new RangeError('webhook key format invalid')
  }
  return raw
}

/** webhook key 的 SHA-256 hex 指纹(非密、不可逆),仅用于同 admin 幂等去重。 */
function wecomKeyFingerprint(webhookKey: string): string {
  return createHash('sha256').update(webhookKey, 'utf8').digest('hex')
}

export interface CreateWecomChannelInput {
  adminId: bigint | number | string
  label: string
  /** 整条 webhook URL 或裸 key(validateWecomWebhook 归一化)。 */
  webhook: string
  severityMin?: Severity
  eventTypes?: string[]
  ip?: string | null
  userAgent?: string | null
}

/**
 * 落库一条 WeCom 群机器人通道。无扫码 / 无 inbound,activation_status 直接 = 'active'。
 * webhook key AES-GCM 加密入 bot_token_enc / nonce(同 iLink/telegram 共享密钥);
 * wecom_key_fp = SHA-256(key) 供幂等去重。iLink/telegram 专属字段强制 NULL。
 *
 * 并发幂等:同 (admin_id, wecom_key_fp) 命中 partial unique idx_aac_wecom_identity →
 * 返回已有行(不重复 audit)。防 admin 多 tab / 重复点击提交同一 webhook 多插几份。
 */
export async function createWecomChannel(
  input: CreateWecomChannelInput,
): Promise<AlertChannelRow> {
  const label = validateLabel(input.label)
  const severity = validateSeverity(input.severityMin ?? 'warning')
  const events = normalizeEventTypes(input.eventTypes ?? [])
  const webhookKey = validateWecomWebhook(input.webhook)
  const fp = wecomKeyFingerprint(webhookKey)

  const kmsKey = loadKmsKey()
  const enc = encrypt(webhookKey, kmsKey)
  kmsKey.fill(0)

  return tx(async (client: PoolClient) => {
    // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- Only the fixed SELECT_COLUMNS allowlist is returned, never credential columns.
    const ins = await client.query<Record<string, unknown>>(
      `INSERT INTO admin_alert_channels(
         admin_id, channel_type, label, enabled, severity_min, event_types,
         bot_token_enc, bot_token_nonce,
         wecom_key_fp,
         activation_status,
         updated_by
       ) VALUES (
         $1::bigint, 'wecom_bot', $2, TRUE, $3, $4::jsonb,
         $5, $6,
         $7,
         'active',
         $1::bigint
       )
       ON CONFLICT (admin_id, wecom_key_fp)
         WHERE channel_type = 'wecom_bot' AND wecom_key_fp IS NOT NULL
         DO NOTHING
       RETURNING ${SELECT_COLUMNS}`,
      [
        String(input.adminId),
        label,
        severity,
        JSON.stringify(events),
        enc.ciphertext,
        enc.nonce,
        fp,
      ],
    )

    if (ins.rows.length === 0) {
      // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- SELECT_COLUMNS is a fixed redacted projection shared by all channel reads.
      const existing = await client.query<Record<string, unknown>>(
        `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels
          WHERE admin_id = $1::bigint
            AND channel_type = 'wecom_bot'
            AND wecom_key_fp = $2`,
        [String(input.adminId), fp],
      )
      if (existing.rows.length === 0) {
        throw new Error('wecom channel upsert conflicted but cannot find existing row')
      }
      return rowToView(existing.rows[0])
    }

    const row = rowToView(ins.rows[0])
    await writeAdminAudit(client, {
      adminId: input.adminId,
      action: 'alert_channel.create',
      target: `channel:${row.id}`,
      after: {
        channel_type: row.channel_type,
        label: row.label,
        severity_min: row.severity_min,
        event_types: row.event_types,
      },
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    })
    return row
  })
}

// ─── WeCom 智能机器人(aibot 长连接)channel creation ────────────────────

/**
 * 校验 WeCom aibot BotID(非机密,机器人唯一标识)。BotID 是机器人管理后台生成的
 * 标识串;放宽为 [A-Za-z0-9._-]{6,128},真正合法性靠订阅帧鉴权(errcode)反馈。
 */
export function validateAibotBotId(s: unknown): string {
  if (typeof s !== 'string') throw new RangeError('botid must be string')
  const t = s.trim()
  if (!/^[A-Za-z0-9._-]{6,128}$/.test(t)) {
    throw new RangeError('botid format invalid (6..128 of [A-Za-z0-9._-])')
  }
  return t
}

/**
 * 校验 WeCom aibot 长连接专用 Secret(机密,AEAD 加密落库)。放宽为
 * [A-Za-z0-9._-]{16,256},真正合法性靠订阅帧鉴权(errcode!=0)反馈。
 */
export function validateAibotSecret(s: unknown): string {
  if (typeof s !== 'string') throw new RangeError('secret must be string')
  const t = s.trim()
  if (!/^[A-Za-z0-9._-]{16,256}$/.test(t)) {
    throw new RangeError('secret format invalid (16..256 of [A-Za-z0-9._-])')
  }
  return t
}

export interface CreateWecomAibotChannelInput {
  adminId: bigint | number | string
  label: string
  /** 机器人 BotID(非密)。 */
  botId: string
  /** 长连接专用 Secret(机密,AEAD 加密落库)。 */
  secret: string
  severityMin?: Severity
  eventTypes?: string[]
  ip?: string | null
  userAgent?: string | null
}

/**
 * 落库一条 WeCom aibot 长连接通道。无扫码 / 无 webhook,activation_status 直接 = 'active'
 * (配置齐全即 active;推送目标 chatid 运行时由连接管理器学习后 UPDATE 回写,与 activation
 * 正交)。Secret AEAD 加密入 bot_token_enc / nonce(共享 KMS 密钥);BotID 非密明文存
 * aibot_bot_id。iLink/telegram/wecom_bot 专属字段(含 wecom_key_fp)强制 NULL。
 *
 * 并发/重复幂等:同 BotID 命中**全局** partial unique idx_aac_wecom_aibot_identity →
 * 返回已有行(不重复 audit)。全局唯一(非 per-admin)物理保证「一机器人一连接」。
 */
export async function createWecomAibotChannel(
  input: CreateWecomAibotChannelInput,
): Promise<AlertChannelRow> {
  const label = validateLabel(input.label)
  const severity = validateSeverity(input.severityMin ?? 'warning')
  const events = normalizeEventTypes(input.eventTypes ?? [])
  const botId = validateAibotBotId(input.botId)
  const secret = validateAibotSecret(input.secret)

  const kmsKey = loadKmsKey()
  const enc = encrypt(secret, kmsKey)
  kmsKey.fill(0)

  return tx(async (client: PoolClient) => {
    // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- Only the fixed SELECT_COLUMNS allowlist is returned, never credential columns.
    const ins = await client.query<Record<string, unknown>>(
      `INSERT INTO admin_alert_channels(
         admin_id, channel_type, label, enabled, severity_min, event_types,
         bot_token_enc, bot_token_nonce,
         aibot_bot_id,
         activation_status,
         updated_by
       ) VALUES (
         $1::bigint, 'wecom_aibot', $2, TRUE, $3, $4::jsonb,
         $5, $6,
         $7,
         'active',
         $1::bigint
       )
       ON CONFLICT (aibot_bot_id)
         WHERE channel_type = 'wecom_aibot' AND aibot_bot_id IS NOT NULL
         DO NOTHING
       RETURNING ${SELECT_COLUMNS}`,
      [
        String(input.adminId),
        label,
        severity,
        JSON.stringify(events),
        enc.ciphertext,
        enc.nonce,
        botId,
      ],
    )

    if (ins.rows.length === 0) {
      // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- SELECT_COLUMNS is a fixed redacted projection shared by all channel reads.
      const existing = await client.query<Record<string, unknown>>(
        `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels
          WHERE channel_type = 'wecom_aibot'
            AND aibot_bot_id = $1`,
        [botId],
      )
      if (existing.rows.length === 0) {
        throw new Error('wecom aibot channel upsert conflicted but cannot find existing row')
      }
      return rowToView(existing.rows[0])
    }

    const row = rowToView(ins.rows[0])
    await writeAdminAudit(client, {
      adminId: input.adminId,
      action: 'alert_channel.create',
      target: `channel:${row.id}`,
      after: {
        channel_type: row.channel_type,
        label: row.label,
        severity_min: row.severity_min,
        event_types: row.event_types,
        aibot_bot_id: row.aibot_bot_id,
      },
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    })
    return row
  })
}

/**
 * 连接管理器收到 aibot_msg_callback 后学习 / 更新推送目标绑定:写 aibot_chat_id +
 * aibot_chat_type,刷新 last_inbound_at,清 last_error。activation 恢复语义同
 * updateChannelInbound(pending/error→active,不动 disabled)。
 * 返回被更新的行数(0 = 通道已删,连接管理器应据此收敛该连接)。
 */
export async function updateAibotBinding(
  id: string | number | bigint,
  input: { chatId: string; chatType: 'single' | 'group' },
): Promise<number> {
  const r = await query(
    `UPDATE admin_alert_channels SET
       aibot_chat_id = $2,
       aibot_chat_type = $3,
       last_inbound_at = NOW(),
       activation_status = CASE
         WHEN activation_status IN ('pending', 'error') THEN 'active'
         ELSE activation_status
       END,
       last_error = NULL,
       updated_at = NOW()
     WHERE id = $1 AND channel_type = 'wecom_aibot'`,
    [String(id), input.chatId, input.chatType],
  )
  return r.rowCount ?? 0
}

async function lockChannel(client: PoolClient, id: string | bigint | number) {
  // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- SELECT_COLUMNS is the fixed public projection; the token stays in PG.
  return client.query<Record<string, unknown>>(
    `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels WHERE id = $1::bigint FOR UPDATE`,
    [String(id)],
  )
}

export interface PatchAlertChannelInput {
  adminId: bigint | number | string
  id: string | number | bigint
  label?: string
  enabled?: boolean
  severityMin?: Severity
  eventTypes?: string[]
  ip?: string | null
  userAgent?: string | null
}

/** PATCH 可改字段:label / enabled / severity_min / event_types。不能改 iLink 身份字段。 */
export async function patchAlertChannel(input: PatchAlertChannelInput): Promise<AlertChannelRow> {
  const after: Record<string, unknown> = {}
  if (input.label !== undefined) after.label = validateLabel(input.label)
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new RangeError('enabled must be boolean')
    after.enabled = input.enabled
  }
  if (input.severityMin !== undefined) after.severity_min = validateSeverity(input.severityMin)
  if (input.eventTypes !== undefined) after.event_types = normalizeEventTypes(input.eventTypes)
  if (Object.keys(after).length === 0) {
    const existing = await getAlertChannel(input.id)
    if (!existing) throw new ChannelNotFoundError(input.id)
    return existing
  }

  return tx(async (client: PoolClient) => {
    const before = await lockChannel(client, input.id)
    if (before.rows.length === 0) throw new ChannelNotFoundError(input.id)
    const beforeView = rowToView(before.rows[0])

    // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- Fixed redacted RETURNING list; all patch values and IDs are bound.
    const upd = await client.query<Record<string, unknown>>(
      `UPDATE admin_alert_channels SET
         label = COALESCE($1, label), enabled = COALESCE($2, enabled),
         severity_min = COALESCE($3, severity_min), event_types = COALESCE($4::jsonb, event_types),
         updated_by = $5::bigint, updated_at = NOW()
       WHERE id = $6::bigint RETURNING ${SELECT_COLUMNS}`,
      [after.label, after.enabled, after.severity_min, JSON.stringify(after.event_types),
        String(input.adminId), String(input.id)],
    )
    const row = rowToView(upd.rows[0])

    await writeAdminAudit(client, {
      adminId: input.adminId,
      action: 'alert_channel.patch',
      target: `channel:${row.id}`,
      before: {
        label: beforeView.label,
        enabled: beforeView.enabled,
        severity_min: beforeView.severity_min,
        event_types: beforeView.event_types,
      },
      after,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    })
    return row
  })
}

export async function deleteAlertChannel(
  adminId: bigint | number | string,
  id: string | number | bigint,
  ip?: string | null,
  userAgent?: string | null,
): Promise<void> {
  await tx(async (client: PoolClient) => {
    const before = await lockChannel(client, id)
    if (before.rows.length === 0) throw new ChannelNotFoundError(id)
    const beforeView = rowToView(before.rows[0])
    await client.query('DELETE FROM admin_alert_channels WHERE id = $1', [String(id)])
    await writeAdminAudit(client, {
      adminId,
      action: 'alert_channel.delete',
      target: `channel:${id}`,
      before: {
        label: beforeView.label,
        channel_type: beforeView.channel_type,
        ilink_account_id: beforeView.ilink_account_id,
      },
      ip: ip ?? null,
      userAgent: userAgent ?? null,
    })
  })
}

// ─── worker-facing helpers(不对外暴露) ──────────────────────────────

/**
 * 取解密后的完整 secrets。**仅 ilinkAlertWorker / adminAlerts(test send)调用。**
 * 返回的 botToken 用完应由调用方 fill(0)(或至少不传出边界)。
 */
export async function loadChannelSecrets(
  id: string | number | bigint,
  runner: QueryRunner = undefined as unknown as QueryRunner,
): Promise<ChannelSecrets | null> {
  const r = await (runner ?? { query: query as any }).query<{
    bot_token_enc: Buffer | null
    bot_token_nonce: Buffer | null
    context_token: string | null
    get_updates_buf: string | null
    target_sender_id: string | null
    ilink_account_id: string | null
    tg_chat_id: string | null
    aibot_bot_id: string | null
    aibot_chat_id: string | null
    aibot_chat_type: string | null
  }>(
    `SELECT bot_token_enc, bot_token_nonce,
            context_token, get_updates_buf, target_sender_id, ilink_account_id,
            tg_chat_id, aibot_bot_id, aibot_chat_id, aibot_chat_type
       FROM admin_alert_channels WHERE id = $1`,
    [String(id)],
  )
  if (r.rows.length === 0) return null
  const row = r.rows[0]
  if (!row.bot_token_enc || !row.bot_token_nonce) return null

  const kmsKey = loadKmsKey()
  let botToken: string
  try {
    botToken = decrypt(row.bot_token_enc, row.bot_token_nonce, kmsKey)
  } catch (err) {
    kmsKey.fill(0)
    if (err instanceof AeadError) return null // key 换了或被 tamper,worker 会降级
    throw err
  }
  kmsKey.fill(0)
  return {
    botToken,
    contextToken: row.context_token ?? null,
    getUpdatesBuf: row.get_updates_buf ?? '',
    targetSenderId: row.target_sender_id ?? null,
    ilinkAccountId: row.ilink_account_id ?? null,
    tgChatId: row.tg_chat_id ?? null,
    aibotBotId: row.aibot_bot_id ?? null,
    aibotChatId: row.aibot_chat_id ?? null,
    aibotChatType: row.aibot_chat_type ?? null,
  }
}

/** worker 收到新入站:更新 context_token + get_updates_buf + last_inbound_at + 激活。 */
export async function updateChannelInbound(
  id: string | number | bigint,
  input: { contextToken: string; getUpdatesBuf: string; senderId?: string | null },
): Promise<void> {
  await query(
    `UPDATE admin_alert_channels SET
       context_token = $2,
       get_updates_buf = $3,
       target_sender_id = COALESCE($4, target_sender_id),
       last_inbound_at = NOW(),
       activation_status = CASE
         WHEN activation_status IN ('pending', 'error') THEN 'active'
         ELSE activation_status
       END,
       last_error = NULL,
       updated_at = NOW()
     WHERE id = $1`,
    [String(id), input.contextToken, input.getUpdatesBuf, input.senderId ?? null],
  )
}

/** worker 只刷 get_updates_buf(没 inbound 时,长轮询超时也要持久化 buf)。 */
export async function updateChannelBuf(
  id: string | number | bigint,
  getUpdatesBuf: string,
): Promise<void> {
  await query(
    'UPDATE admin_alert_channels SET get_updates_buf = $2, updated_at = NOW() WHERE id = $1',
    [String(id), getUpdatesBuf],
  )
}

/** worker 发送成功:更新 last_send_at,清 last_error。 */
export async function markChannelSendSuccess(id: string | number | bigint): Promise<void> {
  await query(
    `UPDATE admin_alert_channels SET
       last_send_at = NOW(),
       last_error = NULL,
       activation_status = CASE
         WHEN activation_status IN ('pending', 'error') THEN 'active'
         ELSE activation_status
       END,
       updated_at = NOW()
     WHERE id = $1`,
    [String(id)],
  )
}

/**
 * worker 发送失败 / session expired:标记 last_error,必要时降级状态。
 *
 * kind:
 *  - undefined (默认) = transient 错误,只写 last_error,不动 activation_status
 *  - 'session_expired' = iLink errcode=-14,降级 error 并清 iLink 专属字段
 *    (context_token / get_updates_buf),让 admin 重新激活
 *  - 'permanent' = Telegram 401/403/404 / bad chat_id 等不可恢复错误,
 *    直接降级 error,不动 iLink 字段(telegram 行本就没有)
 */
export async function markChannelError(
  id: string | number | bigint,
  err: string,
  kind?: 'session_expired' | 'permanent',
): Promise<void> {
  if (kind === 'session_expired') {
    // session_expired (iLink errcode=-14) 有两种触发:
    //   1. context_token 过期 → 清 context_token 即可,bot_token 仍能 long-poll
    //   2. get_updates_buf (cursor) 过期 → 带旧 cursor 再 poll 会立刻再次 -14
    // 无法区分是哪种,保险起见两个都清。否则 admin 重新激活 (error→pending)
    // 后 worker 再次 getUpdates 会立刻再收 -14,再次降级 error,rebind 无效。
    await query(
      `UPDATE admin_alert_channels SET
         last_error = $2,
         activation_status = 'error',
         context_token = NULL,
         get_updates_buf = '',
         updated_at = NOW()
       WHERE id = $1`,
      [String(id), err.slice(0, 500)],
    )
  } else if (kind === 'permanent') {
    await query(
      `UPDATE admin_alert_channels SET
         last_error = $2,
         activation_status = 'error',
         updated_at = NOW()
       WHERE id = $1`,
      [String(id), err.slice(0, 500)],
    )
  } else {
    await query(
      `UPDATE admin_alert_channels SET
         last_error = $2,
         updated_at = NOW()
       WHERE id = $1`,
      [String(id), err.slice(0, 500)],
    )
  }
}

export interface ReactivateChannelInput {
  id: string | number | bigint
  adminId: bigint | number | string
  ip?: string | null
  userAgent?: string | null
}

export type ReactivateOutcome =
  /** 本次把 activation_status=error 推回 pending,worker 下轮 tick 会重新 long-poll */
  | 'reactivated'
  /** 已经是 active/pending,无操作 */
  | 'already_active'
  | 'already_pending'
  /** disabled (enabled=false),必须先启用 */
  | 'disabled'
  /** 通道不存在 */
  | 'not_found'

export interface ReactivateChannelResult {
  outcome: ReactivateOutcome
  channel: AlertChannelRow | null
}

/**
 * 把 activation_status='error' 的通道推回 pending —— 让 ilinkAlertWorker
 * 下轮 tick 重新 long-poll。**不换 bot_token**:
 *   - 大多数 session_expired 只是 context_token / get_updates_buf 过期,
 *     bot_token 本身还能用;重新 long-poll 一条 inbound 就能自动升级 active
 *     (updateChannelInbound 的 CASE 把 pending/error 都翻成 active)。
 *   - 如果 bot_token 真被 revoke,worker 会再次 markChannelError 降 error,
 *     此时 admin 才需要删掉通道重新扫码。
 *
 * 只对 activation_status='error' 生效;active/pending/disabled 都不改,只返
 * 相应 outcome。caller(HTTP handler)根据 outcome 发 toast。
 *
 * 幂等 —— tx + FOR UPDATE,多 tab 同时点不会重入。
 */
export async function reactivateChannel(
  input: ReactivateChannelInput,
): Promise<ReactivateChannelResult> {
  return tx(async (client: PoolClient) => {
    const sel = await lockChannel(client, input.id)
    if (sel.rows.length === 0) {
      return { outcome: 'not_found', channel: null }
    }
    const cur = rowToView(sel.rows[0])
    if (!cur.enabled) {
      return { outcome: 'disabled', channel: cur }
    }
    if (cur.activation_status === 'active') {
      return { outcome: 'already_active', channel: cur }
    }
    if (cur.activation_status === 'pending') {
      return { outcome: 'already_pending', channel: cur }
    }
    // 到这只剩 'error'(schema check 保证集合)
    // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- Only the fixed SELECT_COLUMNS allowlist is returned, never credential columns.
    const upd = await client.query<Record<string, unknown>>(
      `UPDATE admin_alert_channels SET
         activation_status = 'pending',
         last_error = NULL,
         updated_at = NOW(),
         updated_by = $2::bigint
       WHERE id = $1::bigint
         AND activation_status = 'error'
       RETURNING ${SELECT_COLUMNS}`,
      [String(input.id), String(input.adminId)],
    )
    if (upd.rows.length === 0) {
      // 并发窗口:另一 tx 已改走;重读返回当前状态
      // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- SELECT_COLUMNS is a fixed redacted projection shared by all channel reads.
      const re = await client.query<Record<string, unknown>>(
        `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels WHERE id = $1::bigint`,
        [String(input.id)],
      )
      const again = rowToView(re.rows[0])
      return {
        outcome: again.activation_status === 'pending' ? 'already_pending' : 'already_active',
        channel: again,
      }
    }
    const row = rowToView(upd.rows[0])
    await writeAdminAudit(client, {
      adminId: input.adminId,
      action: 'alert_channel.reactivate',
      target: `channel:${row.id}`,
      after: {
        previous_status: 'error',
        new_status: 'pending',
        label: row.label,
      },
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    })
    return { outcome: 'reactivated', channel: row }
  })
}

/** dispatcher / worker 扫:enabled + activation_status=active 的通道。 */
export async function listDispatchableChannels(): Promise<AlertChannelRow[]> {
  const r = await query<Record<string, unknown>>(
    `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels
      WHERE enabled = TRUE AND activation_status IN ('active', 'pending')
      ORDER BY id`,
  )
  return r.rows.map(rowToView)
}
