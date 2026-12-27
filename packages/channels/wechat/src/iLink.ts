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

import { randomBytes } from 'node:crypto'
import { prepareIlinkUpload } from './iLinkMediaCodec.js'
import { requestIlinkJson, uploadIlinkEncryptedToCdn, type RequestOpts } from './iLinkWire.js'

export { ILINK_BASE_URL, ILINK_CDN_BASE_URL } from './iLinkWire.js'

import { toIlinkUserId } from './canonicalSenderId.js'

export const ILINK_BOT_TYPE = '3'
export const ILINK_API_TIMEOUT_MS = 15_000
export const ILINK_CDN_UPLOAD_TIMEOUT_MS = 30_000
export const ILINK_LONG_POLL_TIMEOUT_MS = 35_000
export const ILINK_SESSION_EXPIRED = -14
export const ILINK_CDN_UPLOAD_MAX_BYTES = 100 * 1024 * 1024

/** Bot and CDN deadlines are channel policy; long polls override the JSON default. */
export function ilinkRequest(endpoint: string, opts: RequestOpts): Promise<any> {
  return requestIlinkJson(endpoint, opts, ILINK_API_TIMEOUT_MS)
}

export type IlinkMediaKind = 'image' | 'video' | 'file' | 'voice'

export interface IlinkSendMediaInput {
  kind: IlinkMediaKind
  filename: string
  content: Buffer
  contextToken: string
  /** Optional stable iLink message id for retry idempotency. */
  clientId?: string
  /** Optional stable iLink message id for the caption text send. */
  captionClientId?: string
  caption?: string
  mimeType?: string
  voiceEncodeType?: number
}

export interface IlinkSendTextOptions {
  /** Optional stable iLink message id for retry idempotency. */
  clientId?: string
}

interface IlinkUploadedMedia {
  downloadEncryptedQueryParam: string
  aesKeyHex: string
  rawBytes: number
  encryptedBytes: number
  md5: string
}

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

export async function getIlinkUpdates(token: string, getUpdatesBuf: string): Promise<any> {
  return ilinkRequest('/ilink/bot/getupdates', {
    method: 'POST',
    token,
    timeoutMs: ILINK_LONG_POLL_TIMEOUT_MS + 5_000,
    body: {
      get_updates_buf: getUpdatesBuf,
      base_info: { channel_version: 'openclaude-0.0.1' },
    },
  })
}

export async function sendIlinkText(
  token: string,
  toUserId: string,
  contextToken: string,
  text: string,
  opts: IlinkSendTextOptions = {},
): Promise<any> {
  // Boundary: 上游(broker / outboxWorker / manager)按 canonical base64url
  // 形态持有 senderId,iLink wire 要求 "<canonical>@im.wechat";幂等,
  // 已是 wire 形态时不重复加后缀。
  const wireToUserId = toIlinkUserId(toUserId)
  const clientId = opts.clientId?.trim() || randomIlinkClientId()
  return ilinkRequest('/ilink/bot/sendmessage', {
    method: 'POST',
    token,
    body: {
      msg: {
        from_user_id: '',
        to_user_id: wireToUserId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [{ type: 1, text_item: { text } }],
      },
      base_info: { channel_version: 'openclaude-0.0.1' },
    },
  })
}

export async function sendIlinkMedia(
  token: string,
  toUserId: string,
  input: IlinkSendMediaInput,
): Promise<any> {
  const wireToUserId = toIlinkUserId(toUserId)
  const kind = normalizeOutboundMediaKind(input.kind, input.filename)
  const uploaded = await uploadIlinkMedia(token, wireToUserId, kind, input.content)
  if (input.caption?.trim()) {
    await sendIlinkText(token, wireToUserId, input.contextToken, input.caption.trim(), {
      clientId: input.captionClientId,
    })
  }
  return sendIlinkMediaRef(token, wireToUserId, input.contextToken, {
    kind,
    filename: input.filename,
    uploaded,
    clientId: input.clientId,
    voiceEncodeType: input.voiceEncodeType ?? inferVoiceEncodeType(input.filename, input.mimeType),
  })
}

async function sendIlinkMediaRef(
  token: string,
  wireToUserId: string,
  contextToken: string,
  args: {
    kind: IlinkMediaKind
    filename: string
    uploaded: IlinkUploadedMedia
    clientId?: string
    voiceEncodeType?: number
  },
): Promise<any> {
  const clientId = args.clientId?.trim() || randomIlinkClientId()
  const media = {
    encrypt_query_param: args.uploaded.downloadEncryptedQueryParam,
    // iLink media refs use base64(hex-string) in Tencent/openclaw examples.
    aes_key: Buffer.from(args.uploaded.aesKeyHex, 'utf8').toString('base64'),
    encrypt_type: 1,
  }
  const item =
    args.kind === 'image'
      ? {
          type: 2,
          image_item: { media, mid_size: args.uploaded.encryptedBytes },
        }
      : args.kind === 'video'
        ? {
            type: 5,
            video_item: { media, video_size: args.uploaded.encryptedBytes },
          }
        : args.kind === 'voice'
          ? {
              type: 3,
              voice_item: {
                media,
                encode_type: args.voiceEncodeType ?? 7,
              },
            }
          : {
              type: 4,
              file_item: {
                media,
                file_name: safeIlinkFilename(args.filename),
                md5: args.uploaded.md5,
                len: String(args.uploaded.rawBytes),
              },
            }

  return ilinkRequest('/ilink/bot/sendmessage', {
    method: 'POST',
    token,
    body: {
      msg: {
        from_user_id: '',
        to_user_id: wireToUserId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        context_token: contextToken,
        item_list: [item],
      },
      base_info: { channel_version: 'openclaude-0.0.1' },
    },
  })
}

async function uploadIlinkMedia(
  token: string,
  wireToUserId: string,
  kind: IlinkMediaKind,
  plaintext: Buffer,
): Promise<IlinkUploadedMedia> {
  if (plaintext.length <= 0) throw new Error('empty iLink media upload')
  if (plaintext.length > ILINK_CDN_UPLOAD_MAX_BYTES) {
    throw new Error('iLink media upload exceeds size limit')
  }
  const { aesKeyHex, encrypted, filekey, md5 } = prepareIlinkUpload(plaintext)
  const upload = await ilinkRequest('/ilink/bot/getuploadurl', {
    method: 'POST',
    token,
    body: {
      filekey,
      media_type: uploadMediaType(kind),
      to_user_id: wireToUserId,
      rawsize: plaintext.length,
      rawfilemd5: md5,
      filesize: encrypted.length,
      no_need_thumb: true,
      aeskey: aesKeyHex,
      base_info: { channel_version: 'openclaude-0.0.1' },
    },
  })
  const downloadEncryptedQueryParam = await uploadIlinkEncryptedToCdn(upload, filekey, encrypted, ILINK_CDN_UPLOAD_TIMEOUT_MS)
  return {
    downloadEncryptedQueryParam,
    aesKeyHex,
    rawBytes: plaintext.length,
    encryptedBytes: encrypted.length,
    md5,
  }
}

function uploadMediaType(kind: IlinkMediaKind): number {
  if (kind === 'image') return 1
  if (kind === 'video') return 2
  if (kind === 'file') return 3
  return 4
}

function normalizeOutboundMediaKind(kind: IlinkMediaKind, filename: string): IlinkMediaKind {
  if (kind !== 'voice') return kind
  return inferVoiceEncodeType(filename) ? 'voice' : 'file'
}

function inferVoiceEncodeType(filename: string, mimeType?: string): number | undefined {
  const ext = filename.toLowerCase().split('.').pop() ?? ''
  if (ext === 'silk') return 6
  if (ext === 'mp3' || mimeType === 'audio/mpeg') return 7
  if (ext === 'wav' || mimeType === 'audio/wav') return 1
  if (ext === 'amr') return 5
  if (ext === 'ogg' || ext === 'oga') return 8
  return undefined
}

function safeIlinkFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop()?.trim() || 'file'
  return base.length > 120 ? base.slice(0, 120) : base
}

function randomIlinkClientId(): string {
  return `cid-${Date.now()}-${randomBytes(4).toString('hex')}`
}

/** Extract a plain-text string from an inbound msg.item_list. */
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
