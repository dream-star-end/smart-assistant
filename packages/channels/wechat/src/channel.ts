// @openclaude/channel-wechat — WeChat (iLink) channel adapter.
//
// iLink (ilinkai.weixin.qq.com) is Tencent's official long-poll bot protocol.
// Unlike 企业微信 (which was the old stub here), iLink lets any personal
// WeChat account register as a bot by scanning a QR code, and exposes a
// simple long-poll API — no domain filing, no callback URL, no corp ID.
//
// Multi-tenant: every OpenClaude user can bind their own WeChat bot. The
// manager fans out N long-poll workers from a single ChannelAdapter.
//
// Entrypoints:
//   - wechatChannelFactory(cfg)              → ChannelAdapter (used by gateway)
//   - startPairing() / resumePairing(key)    → QR scan flow (used by Web UI)

import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import {
  listActiveWechatBindings, updateWechatBindingCursor, updateWechatBindingStatus, upsertWechatBinding,
} from '@openclaude/storage'
import { createWechatChannel, type WechatChannelConfig } from './manager.js'
import { pollPairing, type PairStatus } from './pairing.js'

// Bind operations, not a backend snapshot. A late PG registration must become
// visible to each reconciliation, QR confirmation and worker cursor update.
const store = Object.freeze({
  listActive: listActiveWechatBindings,
  cursor: updateWechatBindingCursor,
  status: updateWechatBindingStatus,
})

export function wechatChannelFactory(cfg: WechatChannelConfig = {}): ChannelAdapter {
  return createWechatChannel(store, cfg)
}

export function resumePairing(userId: string, qrcode: string): Promise<PairStatus> {
  return pollPairing(userId, qrcode, upsertWechatBinding)
}

export {
  type WechatChannelConfig, cancelPairing, startPairing,
  type PairingStart, type PairStatus, createIlinkDirectSession,
  startIlinkDirectScan, type IlinkDirectInbox, type IlinkDirectMessage,
  type IlinkDirectScan, type IlinkDirectSession, type IlinkDirectSessionOptions,
  extractConfirmed, extractIlinkText, fetchIlinkQrcode,
  getIlinkUpdates, ILINK_API_TIMEOUT_MS, ILINK_BASE_URL,
  ILINK_BOT_TYPE, ILINK_CDN_BASE_URL, ILINK_CDN_UPLOAD_MAX_BYTES,
  ILINK_CDN_UPLOAD_TIMEOUT_MS, ILINK_LONG_POLL_TIMEOUT_MS, ILINK_SESSION_EXPIRED,
  ilinkRequest, pollIlinkQrcodeStatus, sendIlinkMedia,
  sendIlinkText, type IlinkConfirmed, type IlinkMediaKind,
  type IlinkQrcode, type IlinkSendMediaInput, type IlinkSendTextOptions,
  decryptIlinkImageBuffer, detectRasterImage, extractIlinkImageAttachments,
  WECHAT_IMAGE_MAX_ATTACHMENTS, WECHAT_IMAGE_MAX_BYTES, type DecryptedWechatImage,
  type RasterImageExtension, type WechatImageAttachment, decryptIlinkMediaBuffer,
  extractIlinkImageAttachmentsCompat, extractIlinkMediaAttachments, legacyIlinkDownloadUrl,
  sanitizeWechatFilename, WECHAT_MEDIA_MAX_ATTACHMENTS, WECHAT_MEDIA_MAX_BYTES,
  type DecryptedWechatMedia, type WechatMediaAttachment, type WechatMediaKind,
  type WechatBinding,
} from './index.js'
