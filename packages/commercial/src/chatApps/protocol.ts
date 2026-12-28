import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  PERSONAL_CHAT_PLATFORMS as platforms,
  PERSONAL_CHAT_LABELS as labels,
} from '@openclaude/protocol'

export { platforms, labels }
export type Platform = (typeof platforms)[number]
export interface Bot {
  id: string
  secret: string
  sender?: string
  challenge?: string
  cursor?: string
  dmToken?: string
  qqReminders?: boolean
}
export type State = 'connecting' | 'online' | 'retrying' | 'failed'
export type MediaKind = 'image' | 'voice' | 'video' | 'file'
export class MediaTooLarge extends Error {}
export interface InboundMedia {
  kind: MediaKind
  filename?: string
  mimeType?: string
  size?: number
  voiceText?: string
  quoted?: boolean
  textOffset?: number
  download: (signal: AbortSignal, maxBytes: number) => Promise<Buffer>
}
export interface OutboundMedia {
  kind: MediaKind
  filename: string
  mimeType: string
  content: Buffer
}
export interface Incoming {
  media?: InboundMedia[]
  quote?: string
  loadQuote?: (
    signal: AbortSignal,
  ) => Promise<{ text?: string; media?: InboundMedia[] } | undefined>
  sendMedia?: (file: OutboundMedia, signal: AbortSignal) => Promise<void>
  sender: string
  id: string
  text: string
  group?: string
  dmToken?: string
  reply: (text: string) => Promise<void>
  /** Replace the visible body of THIS reply. Reject if not acknowledged. */
  stream?: (text: string, final: boolean) => Promise<void>
  typing?: (active: boolean) => Promise<void> | Promise<false | undefined>
  progress?: () => Promise<void>
}
export interface Channel {
  bot: Bot
  signal: AbortSignal
  state: (state: State) => void
  notify: (fn: (text: string) => Promise<void>) => void
  deliver: (message: Incoming) => Promise<void>
  cursor: (value: string) => Promise<void>
}
export type Adapter = (c: Channel) => Promise<void>
export const hash = (v: string) => createHash('sha256').update(v).digest('hex')
import { InvalidBot } from '../transport/chatApi.js'
export { InvalidBot, post } from '../transport/chatApi.js'
export async function supervise(run: Adapter, channel: Channel) {
  let failures = 0
  while (!channel.signal.aborted) {
    const at = Date.now()
    try {
      channel.state('connecting')
      await run(channel)
    } catch (e) {
      if (channel.signal.aborted) return
      if (e instanceof InvalidBot) {
        channel.state('failed')
        return
      }
    }
    if (channel.signal.aborted) return
    if (Date.now() - at > 90000) failures = 0
    channel.state('retrying')
    await sleep(Math.min(120000, 2000 * 2 ** Math.min(failures++, 6)), undefined, {
      signal: channel.signal,
    }).catch(() => {})
  }
}
