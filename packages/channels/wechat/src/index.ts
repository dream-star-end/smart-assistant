// Transport and QR primitives shared by the broker, direct chat and admin alerts.
// No storage backend is initialized here. The managed channel is assembled in channel.ts.
export type { WechatChannelConfig } from './manager.js'
export {
  cancelPairing,
  startPairing,
  type PairingStart,
  type PairStatus,
} from './pairing.js'
// Direct messages for master-managed bindings, without a gateway-side pairing store.
export {
  createIlinkDirectSession,
  startIlinkDirectScan,
  type IlinkDirectInbox,
  type IlinkDirectMessage,
  type IlinkDirectScan,
  type IlinkDirectSession,
  type IlinkDirectSessionOptions,
} from './iLinkDirect.js'

// iLink low-level API — explicitly re-exported so cross-package consumers
// (commercial admin alert worker & WeChat adapters) go through the package
// boundary instead of deep relative paths. Required by S12a & R2 guardrails.
export {
  extractConfirmed,
  extractIlinkText,
  fetchIlinkQrcode,
  getIlinkUpdates,
  ILINK_API_TIMEOUT_MS,
  ILINK_BASE_URL,
  ILINK_BOT_TYPE,
  ILINK_CDN_BASE_URL,
  ILINK_CDN_UPLOAD_MAX_BYTES,
  ILINK_CDN_UPLOAD_TIMEOUT_MS,
  ILINK_LONG_POLL_TIMEOUT_MS,
  ILINK_SESSION_EXPIRED,
  ilinkRequest,
  pollIlinkQrcodeStatus,
  sendIlinkMedia,
  sendIlinkText,
  type IlinkConfirmed,
  type IlinkMediaKind,
  type IlinkQrcode,
  type IlinkSendMediaInput,
  type IlinkSendTextOptions,
} from './iLink.js'
export {
  decryptIlinkImageBuffer,
  detectRasterImage,
  extractIlinkImageAttachments,
  WECHAT_IMAGE_MAX_ATTACHMENTS,
  WECHAT_IMAGE_MAX_BYTES,
  type DecryptedWechatImage,
  type RasterImageExtension,
  type WechatImageAttachment,
} from './iLinkImage.js'
export {
  decryptIlinkMediaBuffer,
  extractIlinkImageAttachmentsCompat,
  extractIlinkMediaAttachments,
  legacyIlinkDownloadUrl,
  sanitizeWechatFilename,
  WECHAT_MEDIA_MAX_ATTACHMENTS,
  WECHAT_MEDIA_MAX_BYTES,
  type DecryptedWechatMedia,
  type WechatMediaAttachment,
  type WechatMediaKind,
} from './iLinkMedia.js'

// Re-export storage types for convenience in callers
export type { WechatBinding } from '@openclaude/storage'
