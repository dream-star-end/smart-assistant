// iLink (ilinkai.weixin.qq.com) message and media operations.
//
// Ported from the standalone POC at /opt/openclaude/wechat-ilink-poc/poc.ts.
// Protocol reference: DeepScientist connector/weixin_support.py.
//
// Endpoints covered by this module:
//   GET  /ilink/bot/get_bot_qrcode?bot_type=3     → {qrcode, qrcode_img_content}
//   GET  /ilink/bot/get_qrcode_status?qrcode=X    → long-poll; eventually
//         {bot_token, ilink_bot_id, ilink_user_id, status:"confirmed"}
//   POST /ilink/bot/getupdates                    → long-poll inbound events
//   POST /ilink/bot/sendmessage                   → reply via context_token
//
// The server validates Authorization: Bearer <bot_token> only. No client-side
// identity. One bot_token == one long-poll worker.

export { ILINK_BASE_URL, ILINK_CDN_BASE_URL } from './iLinkWire.js'

import { ilinkRequest } from './iLinkSend.js'
export {
  ilinkRequest, sendIlinkText, sendIlinkMedia,
  ILINK_API_TIMEOUT_MS, ILINK_CDN_UPLOAD_TIMEOUT_MS, ILINK_CDN_UPLOAD_MAX_BYTES,
  type IlinkMediaKind, type IlinkSendMediaInput, type IlinkSendTextOptions,
} from './iLinkSend.js'

export const ILINK_BOT_TYPE = '3'
export const ILINK_LONG_POLL_TIMEOUT_MS = 35_000
export const ILINK_SESSION_EXPIRED = -14
export interface IlinkQrcode {
  qrcode: string // long opaque key (used to poll status)
  qrcode_img_content: string // liteapp.weixin.qq.com URL to render as QR
}

export interface IlinkConfirmed {
  bot_token: string
  account_id: string // mapped from ilink_bot_id
  login_user_id: string // mapped from ilink_user_id
  /** Optional token needed to proactively send the first bound-user message. */
  context_token?: string
}

export async function fetchIlinkQrcode(): Promise<IlinkQrcode> {
  const resp = await ilinkRequest('/ilink/bot/get_bot_qrcode', {
    method: 'GET',
    query: { bot_type: ILINK_BOT_TYPE },
  })
  if (!resp?.qrcode || !resp?.qrcode_img_content) {
    throw new Error(`Unexpected qrcode response: ${JSON.stringify(resp).slice(0, 300)}`)
  }
  return { qrcode: String(resp.qrcode), qrcode_img_content: String(resp.qrcode_img_content) }
}

/** One long-poll call; server blocks up to ~35s. Returns raw JSON. */
export async function pollIlinkQrcodeStatus(qrcode: string): Promise<any> {
  return ilinkRequest('/ilink/bot/get_qrcode_status', {
    method: 'GET',
    query: { qrcode },
    timeoutMs: ILINK_LONG_POLL_TIMEOUT_MS + 2_000,
  })
}

/** Returns null unless the QR is confirmed. */
export function extractConfirmed(resp: any): IlinkConfirmed | null {
  const botToken = String(resp?.bot_token || '')
  const accountId = String(resp?.ilink_bot_id || resp?.account_id || '')
  const loginUserId = String(resp?.ilink_user_id || resp?.login_user_id || '')
  const status = String(resp?.status || '').toLowerCase()
  if (!botToken || !accountId || status !== 'confirmed') return null
  const contextToken = extractOptionalString(
    resp?.context_token,
    resp?.contextToken,
    resp?.login_context_token,
    resp?.msg?.context_token,
  )
  return {
    bot_token: botToken,
    account_id: accountId,
    login_user_id: loginUserId,
    ...(contextToken ? { context_token: contextToken } : {}),
  }
}

function extractOptionalString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

export async function getIlinkUpdates(token: string, getUpdatesBuf: string, signal?: AbortSignal): Promise<any> {
  return ilinkRequest('/ilink/bot/getupdates', {
    method: 'POST',
    token,
    signal,
    timeoutMs: ILINK_LONG_POLL_TIMEOUT_MS + 5_000,
    body: {
      get_updates_buf: getUpdatesBuf,
      base_info: { channel_version: 'openclaude-0.0.1' },
    },
  })
}

export function extractIlinkText(msg: any): string {
  const items = Array.isArray(msg?.item_list) ? msg.item_list : []
  for (const item of items) {
    if (Number(item?.type) === 1 && typeof item?.text_item?.text === 'string') {
      const t = item.text_item.text.trim()
      if (t) return t
    }
    if (Number(item?.type) === 3 && typeof item?.voice_item?.text === 'string') {
      const t = item.voice_item.text.trim()
      if (t) return t
    }
  }
  return ''
}
