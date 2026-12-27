/**
 * Direct-message-only iLink transport for hosts that own their own pairing,
 * delivery and cursor storage. No gateway binding, workspace or user state.
 */
import { canonicalSenderId } from './canonicalSenderId.js'
import {
  ILINK_SESSION_EXPIRED,
  extractConfirmed,
  extractIlinkText,
  fetchIlinkQrcode,
  getIlinkUpdates,
  pollIlinkQrcodeStatus,
  sendIlinkText,
} from './iLink.js'

export interface IlinkDirectScan {
  readonly url: string
  readonly intervalMs: number
  poll(): Promise<'wait' | 'expired' | { accountId: string; botToken: string }>
}

/** The poll key stays inside this attempt. Confirmation is not proof of DM ownership. */
export async function startIlinkDirectScan(): Promise<IlinkDirectScan> {
  const { qrcode, qrcode_img_content } = await fetchIlinkQrcode()
  return {
    url: qrcode_img_content,
    intervalMs: 1200,
    async poll() {
      const result = await pollIlinkQrcodeStatus(qrcode).catch((error: unknown) => {
        if (error instanceof Error && error.name === 'AbortError') return { status: 'wait' }
        throw error
      })
      const binding = extractConfirmed(result)
      if (binding) return { accountId: binding.account_id, botToken: binding.bot_token }
      return ['expired', 'blocked', 'canceled', 'cancelled'].includes(result?.status)
        ? 'expired'
        : 'wait'
    },
  }
}

export interface IlinkDirectMessage {
  readonly id: string
  readonly senderId: string
  readonly text: string
  readonly contextToken: string
  reply(text: string): Promise<void>
}

export interface IlinkDirectSessionOptions {
  /** Read at use time: the host may commit a new cursor or verify its DM while polling. */
  readonly botToken: string
  readonly cursor?: string
  readonly notificationTarget: { senderId: string; contextToken: string } | null
}

export interface IlinkDirectInbox {
  readonly signal: AbortSignal
  online(): void
  receive(message: IlinkDirectMessage): Promise<void>
  saveCursor(cursor: string): Promise<void>
}

export interface IlinkDirectSession {
  /** Always uses the current host-bound private target, never an arbitrary recipient. */
  notify(text: string): Promise<void>
  run(inbox: IlinkDirectInbox): Promise<'stopped' | 'expired'>
}

/** Keep replies bound to the message's own context, separately from proactive notifications. */
export function createIlinkDirectSession(options: IlinkDirectSessionOptions): IlinkDirectSession {
  async function send(senderId: string, contextToken: string, text: string) {
    const ack = await sendIlinkText(options.botToken, senderId, contextToken, text)
    if (!ack || ack.ret || ack.errcode) throw new Error('ilink rejected')
  }

  return {
    async notify(text) {
      const target = options.notificationTarget
      if (!target?.senderId || !target.contextToken) throw new Error('missing DM')
      await send(target.senderId, target.contextToken, text)
    },
    async run(inbox) {
      while (!inbox.signal.aborted) {
        const response = await getIlinkUpdates(options.botToken, options.cursor ?? '')
        if (inbox.signal.aborted) return 'stopped'
        if ([ILINK_SESSION_EXPIRED, 40001, 40014].some(
          code => response.errcode === code || response.ret === code,
        )) return 'expired'
        if (response.ret || response.errcode) throw new Error('ilink failed')
        inbox.online()
        for (const message of response.msgs ?? []) {
          if (
            typeof message.from_user_id !== 'string' ||
            !message.context_token ||
            message.group_id ||
            message.room_id ||
            message.from_user_id.endsWith('@im.bot')
          ) continue
          const senderId = canonicalSenderId(message.from_user_id)
          if (!/^[A-Za-z0-9_-]+$/.test(senderId)) continue
          const contextToken = message.context_token
          await inbox.receive({
            id: String(message.seq ?? message.message_id ?? message.client_id ?? ''),
            senderId,
            text: extractIlinkText(message),
            contextToken,
            reply: text => send(senderId, contextToken, text),
          })
        }
        if (response.get_updates_buf && response.get_updates_buf !== options.cursor)
          await inbox.saveCursor(String(response.get_updates_buf))
      }
      return 'stopped'
    },
  }
}
