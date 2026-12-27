// Shared subscription projection for alert delivery and administrative reads.
// No secrets, channel mutation, key loading or admin-specific side effects.
import { query } from './queries.js'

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

export function rowToView(r: Record<string, unknown>): AlertChannelRow {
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

export const SELECT_COLUMNS = `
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

/** dispatcher / worker 扫:enabled + activation_status=active 的通道。 */
export async function listDispatchableChannels(): Promise<AlertChannelRow[]> {
  const r = await query<Record<string, unknown>>(
    `SELECT ${SELECT_COLUMNS} FROM admin_alert_channels
      WHERE enabled = TRUE AND activation_status IN ('active', 'pending')
      ORDER BY id`,
  )
  return r.rows.map(rowToView)
}
