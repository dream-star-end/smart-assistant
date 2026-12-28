/** Outbound envelopes and upload policy only. Loading this entry must not
 * initialize pairing, polling workers or a storage backend. */
import { createLimitRegistry } from '@openclaude/kernel'
import { randomBytes } from 'node:crypto'
import { prepareIlinkUpload } from './iLinkMediaCodec.js'
import { requestIlinkJson, uploadIlinkEncryptedToCdn, type RequestOpts } from './iLinkWire.js'
import { toIlinkUserId } from './iLinkIdentity.js'

const deadlines = createLimitRegistry()
deadlines.register({
  id: 'wechat.ilink.api_timeout_ms', domain: 'wechat.ilink', tier: 'L2_budget', unit: 'ms',
  rationale: 'Bound ordinary JSON requests independently of long polling; the polling caller supplies its own deadline.',
  onHit: 'fail_loud', owner: 'channel-wechat', tunable: false, value: 15_000,
})
deadlines.register({
  id: 'wechat.ilink.upload_timeout_ms', domain: 'wechat.ilink', tier: 'L2_budget', unit: 'ms',
  rationale: 'Allow a longer transfer window for encrypted CDN uploads than for the JSON message acknowledgement.',
  onHit: 'fail_loud', owner: 'channel-wechat', tunable: false, value: 30_000,
})
export const ILINK_API_TIMEOUT_MS = deadlines.resolve('wechat.ilink.api_timeout_ms')
export const ILINK_CDN_UPLOAD_TIMEOUT_MS = deadlines.resolve('wechat.ilink.upload_timeout_ms')
export const ILINK_CDN_UPLOAD_MAX_BYTES = 100 * 1024 * 1024

/** Bot and CDN deadlines are channel policy; long polls override the JSON default. */
export function ilinkRequest(endpoint: string, opts: RequestOpts): ReturnType<typeof requestIlinkJson> {
  return requestIlinkJson(endpoint, opts, ILINK_API_TIMEOUT_MS)
}

export type IlinkMediaKind = 'image' | 'video' | 'file' | 'voice'

export interface IlinkSendMediaInput {
  kind: IlinkMediaKind
  filename: string
  content: Buffer
  contextToken: string
  signal?: AbortSignal
  /** Optional stable iLink message id for retry idempotency. */
  clientId?: string
  /** Optional stable iLink message id for the caption text send. */
  captionClientId?: string
  caption?: string
  mimeType?: string
  voiceEncodeType?: number
}

export interface IlinkSendTextOptions {
  signal?: AbortSignal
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

export async function sendIlinkText(
  token: string,
  toUserId: string,
  contextToken: string,
  text: string,
  opts: IlinkSendTextOptions = {},
): ReturnType<typeof requestIlinkJson> {
  // Boundary: 上游(broker / outboxWorker / manager)按 canonical base64url
  // 形态持有 senderId,iLink wire 要求 "<canonical>@im.wechat";幂等,
  // 已是 wire 形态时不重复加后缀。
  const wireToUserId = toIlinkUserId(toUserId)
  const clientId = opts.clientId?.trim() || randomIlinkClientId()
  return ilinkRequest('/ilink/bot/sendmessage', {
    method: 'POST',
    token,
    signal: opts.signal,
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
): ReturnType<typeof requestIlinkJson> {
  const wireToUserId = toIlinkUserId(toUserId)
  input.signal?.throwIfAborted()
  const kind = normalizeOutboundMediaKind(input.kind, input.filename)
  const uploaded = await uploadIlinkMedia(token, wireToUserId, kind, input.content, input.signal)
  if (input.caption?.trim()) {
    await sendIlinkText(token, wireToUserId, input.contextToken, input.caption.trim(), {
      clientId: input.captionClientId,
      signal: input.signal,
    })
  }
  return sendIlinkMediaRef(token, wireToUserId, input.contextToken, {
    kind,
    filename: input.filename,
    uploaded,
    clientId: input.clientId,
    signal: input.signal,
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
    signal?: AbortSignal
    clientId?: string
    voiceEncodeType?: number
  },
): ReturnType<typeof requestIlinkJson> {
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
    signal: args.signal,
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
  signal?: AbortSignal,
): Promise<IlinkUploadedMedia> {
  if (plaintext.length <= 0) throw new Error('empty iLink media upload')
  if (plaintext.length > ILINK_CDN_UPLOAD_MAX_BYTES) {
    throw new Error('iLink media upload exceeds size limit')
  }
  const { aesKeyHex, encrypted, filekey, md5 } = prepareIlinkUpload(plaintext)
  const upload = await ilinkRequest('/ilink/bot/getuploadurl', {
    method: 'POST',
    token,
    signal,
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
  const downloadEncryptedQueryParam = await uploadIlinkEncryptedToCdn(
    upload, filekey, encrypted, ILINK_CDN_UPLOAD_TIMEOUT_MS, signal,
  )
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
