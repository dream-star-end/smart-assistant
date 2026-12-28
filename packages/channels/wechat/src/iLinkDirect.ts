/**
 * Direct-message-only iLink transport for hosts that own their own pairing,
 * delivery and cursor storage. No gateway binding, workspace or user state.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { canonicalSenderId, toIlinkUserId } from './canonicalSenderId.js'
import { directContent, type IlinkDirectMedia } from './iLinkDirectMedia.js'
import {
  ILINK_SESSION_EXPIRED,
  extractConfirmed,
  fetchIlinkQrcode,
  getIlinkUpdates,
  ilinkRequest,
  pollIlinkQrcodeStatus,
  sendIlinkMedia,
  sendIlinkText,
  type IlinkSendMediaInput,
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
  readonly media?: IlinkDirectMedia[]
  readonly quote?: string
  sendMedia(
    file: Pick<IlinkSendMediaInput, 'kind' | 'filename' | 'mimeType' | 'content'>,
    signal: AbortSignal,
  ): Promise<void>
  readonly contextToken: string
  reply(text: string): Promise<void>
  /** Only for a long wait without a typing ticket. */
  progress(text: string): Promise<void>
  typing(active: boolean): Promise<false | undefined>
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
  /** Opt in only when the verified host can queue a conversation itself. */
  canPipeline?(): boolean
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
  const feedback: { idle?: symbol } = {}
  async function send(senderId: string, contextToken: string, text: string, signal?: AbortSignal) {
    feedback.idle = undefined
    const ack = await sendIlinkText(options.botToken, senderId, contextToken, text, { signal })
    if (!ack || ack.ret || ack.errcode) throw new Error('ilink rejected')
  }

  return {
    async notify(text) {
      const target = options.notificationTarget
      if (!target?.senderId || !target.contextToken) throw new Error('missing DM')
      await send(target.senderId, target.contextToken, text)
    },
    async run(inbox) {
      return runInbox(options, inbox, send, feedback)
    },
  }
}

function directReceiver(
  options: IlinkDirectSessionOptions,
  inbox: IlinkDirectInbox,
  send: (
    senderId: string,
    contextToken: string,
    text: string,
    signal?: AbortSignal,
  ) => Promise<void>,
  feedback: { idle?: symbol },
  signal: AbortSignal,
) {
  const seen = new Set<string>()
  return (message: any, pipeline: boolean) => {
    if (
      !message ||
      typeof message.from_user_id !== 'string' ||
      !message.context_token ||
      message.group_id ||
      message.room_id ||
      message.from_user_id.endsWith('@im.bot')
    )
      return
    const senderId = canonicalSenderId(message.from_user_id)
    if (!/^[A-Za-z0-9_-]+$/.test(senderId)) return
    const contextToken = message.context_token
    const id = String(message.seq ?? message.message_id ?? message.client_id ?? '')
    if (pipeline && id) {
      const key = `${senderId}:${id}`
      if (seen.has(key)) return
      seen.add(key)
      if (seen.size > 256) seen.delete(seen.values().next().value!)
    }
    // No provider quota endpoint. Allow only the latest, otherwise unused
    // inbound context: queue receipts, media, notifications and uncertain
    // writes all suppress the optional progress message. Never retry it.
    const key = Symbol()
    feedback.idle = key
    return inbox.receive({
      id,
      senderId,
      ...directContent(message.item_list, inbox.signal),
      contextToken,
      reply: (text) => send(senderId, contextToken, text),
      async progress(text) {
        if (feedback.idle !== key || signal.aborted) return
        await send(
          senderId,
          contextToken,
          text,
          AbortSignal.any([signal, AbortSignal.timeout(2000)]),
        )
      },
      sendMedia: async ({ kind, filename, mimeType, content }, signal) => {
        feedback.idle = undefined
        const ack = await sendIlinkMedia(options.botToken, senderId, {
          kind,
          filename,
          mimeType,
          content,
          contextToken,
          signal: AbortSignal.any([inbox.signal, signal]),
        })
        if (!ack || ack.ret || ack.errcode) throw new Error('iLink media rejected')
      },
      typing: directTyping(options, inbox.signal, senderId, contextToken),
    })
  }
}

// Poll with a speculative cursor while the previous callback is running.
// The durable cursor is chained to ALL earlier successful deliveries. At most
// one long poll may be open; never use read-ahead to bypass the pairing step.
async function runInbox(
  options: IlinkDirectSessionOptions,
  inbox: IlinkDirectInbox,
  send: (
    senderId: string,
    contextToken: string,
    text: string,
    signal?: AbortSignal,
  ) => Promise<void>,
  feedback: { idle?: symbol },
): Promise<'stopped' | 'expired'> {
  const failed = new AbortController()
  const signal = AbortSignal.any([inbox.signal, failed.signal])
  const receive = directReceiver(options, inbox, send, feedback, signal)
  let cursor = options.cursor ?? ''
  let commit = Promise.resolve()
  let pending = 0
  function reject(error: unknown) {
    failed.abort(error)
  }
  async function poll() {
    const response = await getIlinkUpdates(options.botToken, cursor, signal)
    signal.throwIfAborted()
    if (
      [ILINK_SESSION_EXPIRED, 40001, 40014].some(
        (code) => response.errcode === code || response.ret === code,
      )
    )
      return 'expired'
    if (response.ret || response.errcode) throw new Error('ilink failed')
    inbox.online()
    const next = String(response.get_updates_buf || cursor)
    const pipeline = !!inbox.canPipeline?.()
    const deliveries: Promise<void>[] = []
    for (const message of response.msgs ?? []) {
      const delivery = receive(message, pipeline)
      if (!delivery) continue
      if (!pipeline) await delivery
      else deliveries.push(delivery.catch(reject))
      signal.throwIfAborted()
    }
    const advanced = next !== cursor
    cursor = next
    if (advanced || deliveries.length) {
      pending++
      commit = Promise.all([commit, ...deliveries])
        .then(async () => {
          if (advanced && !signal.aborted) await inbox.saveCursor(next)
        })
        .catch(reject)
        .finally(() => {
          pending--
        })
    }
    if (!pipeline || !advanced || pending >= 8) await commit
    return deliveries.length || (!pipeline && response.msgs?.length) ? 'received' : 'idle'
  }
  let result: 'stopped' | 'expired' = 'stopped'
  try {
    while (!signal.aborted) {
      const start = Date.now()
      const state = await poll()
      if (state === 'expired') {
        result = 'expired'
        break
      }
      // Guard against a provider returning consecutive empty bodies or
      // echoing the same batch instead of holding the long poll.
      const remaining = (state === 'idle' ? 600 : 80) - (Date.now() - start)
      if (remaining > 0 && !signal.aborted) await sleep(remaining, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    if (!inbox.signal.aborted) await commit
  }
  failed.signal.throwIfAborted()
  return result
}

// Do not request a ticket until the host accepts the DM. A ticket belongs to
// this one inbound context, never to a possibly updated notification target.
function directTyping(
  options: IlinkDirectSessionOptions,
  signal: AbortSignal,
  senderId: string,
  contextToken: string,
) {
  const common = {
    ilink_user_id: toIlinkUserId(senderId),
    base_info: { channel_version: 'openclaude-0.0.1' },
  }
  let ticket: string | undefined
  let stopped = false
  let pending: Promise<unknown> | undefined
  async function post(endpoint: string, data: object) {
    const ack = await ilinkRequest(`/ilink/bot/${endpoint}`, {
      method: 'POST',
      token: options.botToken,
      timeoutMs: 2000,
      body: { ...common, ...data },
    })
    if (!ack || ack.ret || ack.errcode) throw new Error('ilink typing rejected')
    return ack
  }

  return async (active: boolean) => {
    if (signal.aborted || stopped) return
    if (!active) {
      stopped = true
      // Cancel a late config lookup immediately. If START is already on the
      // wire, order STOP after it (including a lost ACK), never ahead of it.
      if (!ticket) return
      await pending?.catch(() => {})
      if (!signal.aborted) await post('sendtyping', { typing_ticket: ticket, status: 2 })
      return
    }
    if (!ticket) {
      const ack = await post('getconfig', { context_token: contextToken })
      if (stopped || signal.aborted) return
      if (typeof ack.typing_ticket !== 'string' || !ack.typing_ticket) {
        stopped = true
        return false as const
      }
      ticket = ack.typing_ticket
    }
    pending = post('sendtyping', { typing_ticket: ticket, status: 1 })
    await pending
  }
}
