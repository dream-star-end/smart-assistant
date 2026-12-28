import { randomUUID } from 'node:crypto'
import { isAssistantPrimarySessionId, type MediaRef } from '@openclaude/protocol'
import {
  type Adapter,
  type Bot,
  type Incoming,
  type Platform,
  type State,
  hash,
  labels,
  platforms,
} from './protocol.js'
import { type Row, type ChatStore, unseal } from './store.js'
import { begin, type Scan } from './registration.js'
import { qq, wechat } from './personal.js'
import { wecom, dingtalk } from './stream.js'
import { feishu } from './feishu.js'
import { replyTurn } from './replyTurn.js'
import { hasContext, receiveMedia } from './receiveMedia.js'
import { channelPreview, extractArtifacts, type RetryDelivery, sendArtifacts } from './sendMedia.js'
import type { MediaServices } from './mediaStore.js'
import { supervise } from './protocol.js'

interface Live {
  row: Row
  controller: AbortController
  state: State
  busy: boolean
  retries: Map<string, RetryDelivery>
  qqReminders?: boolean
  lastError?: string
  notify?: (text: string) => Promise<void>
}
interface Attempt {
  id: string
  scan: Scan
  until: number
  model: string
  next: number
  waiting: boolean
}
export interface ChatRequest {
  uid: string
  peer: string
  message: string
  agent: string
  model: string
  text: string
  media?: MediaRef[]
  hasContext?: boolean
  onFiles?: (paths: string[]) => void
  onPeer?: (peer: string) => void
  title: string
  group?: boolean
  source?: { platform: Platform; group: boolean }
  onPreview?: (text: string) => void
  signal: AbortSignal
  current: () => Promise<boolean>
}
const adapters: Record<Platform, Adapter> = { wechat, qq, wecom, feishu, dingtalk }
const key = (uid: string, platform: Platform) => `${uid}:${platform}`
export class ChatIssue extends Error {}

export function matchIncoming(bot: Bot, row: Row, incoming: Incoming) {
  const { sender, id, group, text } = incoming
  if (!id || !sender || typeof text !== 'string' || row.paused || sender.length > 256) return false
  if (row.expires_at && row.expires_at.getTime() <= Date.now()) return false
  if (!row.verified_at)
    return !group && !hasContext(incoming) && !!bot.challenge && text.trim() === bot.challenge
  return !!bot.sender && bot.sender === sender && (!group || row.allow_group)
}

export class ChatHub {
  private active = false
  // Retain only a marker for paused bindings, not their secrets or session data.
  private paused = new Set<string>()
  private runs = new Map<string, Live>()
  private attempts = new Map<string, Attempt>()
  private starting = new Map<string, number>()
  private timer?: ReturnType<typeof setInterval>
  constructor(
    private store: ChatStore,
    private dispatch: (input: ChatRequest) => Promise<string>,
    private open = begin,
    private sources = adapters,
    private decode = unseal,
    private media?: MediaServices,
  ) {}
  channelStates(uid: string): Partial<Record<Platform, State | 'paused'>> | undefined {
    if (!this.active) return
    const result: Partial<Record<Platform, State | 'paused'>> = {}
    for (const platform of platforms) {
      const id = key(uid, platform)
      if (this.paused.has(id)) result[platform] = 'paused'
      const run = this.runs.get(id)
      if (
        run?.row.verified_at &&
        !run.controller.signal.aborted &&
        (!run.row.expires_at || +run.row.expires_at > Date.now())
      )
        result[platform] = run.state
    }
    return result
  }
  async start() {
    if (this.active) throw new Error('chat app service already started')
    const rows = await this.store.list()
    this.active = true
    for (const row of rows) this.attach(row)
    this.timer = setInterval(() => {
      const now = Date.now()
      for (const [id, run] of this.runs)
        if (run.row.expires_at && +run.row.expires_at <= now) this.detach(id)
      for (const [id, a] of this.attempts) if (a.until <= now) this.attempts.delete(id)
      for (const [id, t] of this.starting) if (t <= now) this.starting.delete(id)
      void this.store.expire().catch(() => {})
    }, 30000)
    this.timer.unref()
    return { stop: () => this.stop() }
  }
  stop() {
    this.active = false
    clearInterval(this.timer)
    this.paused.clear()
    this.attempts.clear()
    this.starting.clear()
    for (const id of this.runs.keys()) this.detach(id)
  }
  private detach(id: string) {
    this.paused.delete(id)
    this.runs.get(id)?.controller.abort()
    this.runs.delete(id)
  }
  private attach(row: Row) {
    const id = key(row.uid, row.platform)
    this.detach(id)
    if (!this.active) return
    if (row.paused) {
      if (row.verified_at && !row.expires_at) this.paused.add(id)
      return
    }
    const live: Live = {
      row,
      controller: new AbortController(),
      state: 'connecting',
      busy: false,
      retries: new Map(),
    }
    const signal = live.controller.signal
    this.runs.set(id, live)
    let bot: Bot
    try {
      bot = this.decode(row)
      live.qqReminders =
        row.platform === 'qq' && !!row.verified_at && !!bot.sender && bot.qqReminders === true
    } catch {
      live.state = 'failed'
      return
    }
    const recent = new Set<string>()
    // Some clients send an album as a burst of independent callbacks. Keep
    // their reply targets intact and defer downloads until each turn owns
    // the binding. Never queue a plain command/confirmation for later.
    const incomingFiles: Array<() => void> = []
    const current = async () =>
      !signal.aborted && (await this.store.current(row)) && !signal.aborted
    const deliver = async (m: Incoming) => {
      if (signal.aborted || !matchIncoming(bot, live.row, m) || recent.has(m.id)) return
      recent.add(m.id)
      if (recent.size > 256) recent.delete(recent.values().next().value!)
      const reply = async (text: string) => {
        if (!text || !(await current())) return false
        await m.reply(text)
        await this.store.replied(row)
        live.lastError = undefined
        return true
      }
      if (live.busy) {
        if (!live.row.verified_at) return
        if (!m.media?.length || incomingFiles.length >= 4)
          return void (await reply('上一条消息还在处理中，请稍后再发。'))
        await new Promise<void>((resolve) => incomingFiles.push(resolve))
      }
      live.busy = true
      try {
        if (!(await current())) return
        if (!live.row.verified_at) {
          // Neither scanning a QR nor a stranger saying "hello" proves DM ownership.
          if (!(await reply('已收到配对码。回到从简确认连接后，就可以直接在这里找我了。'))) return
          const verified = { ...bot, sender: m.sender, challenge: undefined, dmToken: m.dmToken }
          live.row = await this.store.persist(row, verified, true)
          Object.assign(bot, verified)
          return
        }
        if (!m.group && m.dmToken && m.dmToken !== bot.dmToken) {
          await this.store.persist(live.row, { ...bot, dmToken: m.dmToken }, false)
          bot.dmToken = m.dmToken
        }
        const text = m.text.trim()
        if (!hasContext(m) && text === '/ping')
          return void (await reply('连接正常，我能收到你的消息。'))
        if (text.length > 12000) return void (await reply('消息太长，请拆分后再发送。'))
        const peer = `im${hash(JSON.stringify([row.uid, row.revision, row.agent, m.group ?? null])).slice(0, 28)}`
        const message = `im-${hash(`${row.revision}:${m.id}`).slice(0, 32)}`
        const platform = row.platform
        const delivered = await replyTurn(
          { platform, signal, current },
          m,
          async (preview, drain) => {
            const guard = {
              uid: row.uid,
              current,
              signal,
              progress: (value: string) => {
                if (platform !== 'qq') preview?.(value)
              },
            }
            const contextual = hasContext(m)
            const resending = !contextual && text === '重发附件'
            let delivery = resending ? live.retries.get(peer) : undefined
            let body = ''
            let notice = ''
            if (!resending) {
              const prepared = await receiveMedia(m, guard, this.media)
              if (!prepared || !(await current())) return ''
              if (!prepared.text) return prepared.notice
              notice = prepared.notice
              if (prepared.media?.length)
                guard.progress(`已收到${prepared.media.length}个附件，正在处理…`)
              let routedPeer = ''
              let cards: string[] = []
              const since = Date.now()
              const answer = await this.dispatch({
                uid: row.uid,
                peer,
                message,
                agent: row.agent,
                model: row.model,
                text: prepared.text,
                media: prepared.media,
                hasContext: contextual,
                title: labels[platform] + (m.group ? ' · 群聊' : ' · 私聊'),
                group: Boolean(m.group),
                source: { platform, group: Boolean(m.group) },
                signal,
                current,
                onPeer: (value) => {
                  routedPeer = value
                },
                onFiles: (values) => {
                  cards = values
                },
                onPreview: preview
                  ? (value) => {
                      const visible = channelPreview(value)
                      preview(
                        platform === 'qq' && (notice || visible !== value)
                          ? Array.from(visible).slice(0, 500).join('')
                          : visible,
                      )
                    }
                  : undefined,
              })
              if (!(await current())) return ''
              const output = extractArtifacts(answer, cards)
              body = output.text
              if (output.files.length)
                delivery = {
                  files: output.files,
                  peer: routedPeer,
                  since,
                  until: Date.now() + 900000,
                }
            } else if (!delivery || delivery.until <= Date.now()) {
              live.retries.delete(peer)
              return '没有待重发的附件，或重发时间已过。请在从简原会话查看文件。'
            }
            if (delivery) {
              await drain()
              const result = await sendArtifacts({
                ...guard,
                platform,
                message: m,
                delivery,
                services: this.media,
              })
              if (!result) return ''
              notice = [result.notice, notice].filter(Boolean).join('\n')
              live.retries.delete(peer)
              if (result.retry) {
                live.retries.set(peer, result.retry)
                if (live.retries.size > 32) live.retries.delete(live.retries.keys().next().value!)
              }
            }
            return { body, notice }
          },
        )
        if (delivered) {
          await this.store.replied(row)
          live.lastError = undefined
        }
      } finally {
        const next = incomingFiles.shift()
        if (next) next()
        else live.busy = false
      }
    }
    void supervise(this.sources[row.platform], {
      signal,
      bot,
      state: (s) => {
        live.state = s
        if (s !== 'online') live.notify = undefined
      },
      notify: (fn) => {
        live.notify = fn
      },
      deliver: async (m) => {
        try {
          await deliver(m)
        } catch {
          live.lastError = '上次消息未能完成，请检查机器人权限后再试。'
        }
      },
      cursor: async (value) => {
        if (signal.aborted) return
        await this.store.persist(live.row, { ...bot, cursor: value }, false)
        bot.cursor = value
      },
    })
  }
  onTaskFinal(uid: string, peer: string, message: string) {
    if (!this.active || message.startsWith('im-') || isAssistantPrimarySessionId(peer)) return
    for (const p of Object.keys(adapters) as Platform[]) {
      const run = this.runs.get(key(uid, p))
      if (!run?.row.notify || !run.row.verified_at || !run.notify || run.state !== 'online')
        continue
      const send = async () => {
        if (
          run.controller.signal.aborted ||
          !(await this.store.claimNotice(run.row, peer, message))
        )
          return
        if (!(await this.store.current(run.row)) || run.controller.signal.aborted || !run.notify)
          return
        await run.notify('从简有一项任务已完成，请打开从简查看结果。')
      }
      // The final websocket event can arrive just before the tape commit.
      setTimeout(
        () =>
          void send().catch(() => {
            run.lastError = '未能送达任务提醒。请私聊发送 /ping，或检查平台主动消息权限。'
          }),
        3000,
      ).unref()
    }
  }
  // Retry IDs are supplied by the authenticated container scheduler. Coalesce
  // concurrent retries without storing message bodies or using group targets.
  private readonly deliveries = new Map<string, Promise<boolean>>()
  async sendQqReminder(uid: string, outboundId: string, text: string) {
    const run = this.runs.get(key(uid, 'qq'))
    if (
      !this.active ||
      !run?.row.verified_at ||
      !run.qqReminders ||
      run.state !== 'online' ||
      !run.notify
    )
      return false
    const id = hash(JSON.stringify([uid, run.row.revision, outboundId]))
    const pending = this.deliveries.get(id)
    if (pending) return pending
    const send = async () => {
      if (
        !(await this.store.current(run.row)) ||
        run.controller.signal.aborted ||
        !run.qqReminders ||
        !run.notify
      )
        return false
      try {
        const chars = Array.from(text)
        await run.notify(
          chars.length > 1000 ? `${chars.slice(0, 970).join('')}…（完整内容请在从简查看）` : text,
        )
        return true
      } catch {
        run.lastError = 'QQ 未能接收定时提醒，请检查平台主动消息权限。'
        return false
      }
    }
    const delivery = send()
    this.deliveries.set(id, delivery)
    try {
      const sent = await delivery
      if (!sent) this.deliveries.delete(id)
      else if (this.deliveries.size > 512)
        this.deliveries.delete(this.deliveries.keys().next().value!)
      return sent
    } catch (error) {
      this.deliveries.delete(id)
      throw error
    }
  }
  async sendAssistantPush(uid: string, outboundId: string, text: string): Promise<number> {
    if (!this.active || !outboundId || !text) return 0
    const chars = Array.from(text)
    const truncated =
      chars.length > 1000 ? `${chars.slice(0, 970).join('')}…（完整内容请在从简查看）` : text
    const results = await Promise.all(
      (Object.keys(adapters) as Platform[]).map(async (p): Promise<number> => {
        const run = this.runs.get(key(uid, p))
        if (
          !run?.row.verified_at ||
          run.row.paused ||
          run.state !== 'online' ||
          !run.notify ||
          run.controller.signal.aborted
        ) {
          return 0
        }
        const id = hash(JSON.stringify([uid, run.row.platform, run.row.revision, outboundId]))
        const pending = this.deliveries.get(id)
        if (pending) {
          await pending.catch(() => false)
          return 0
        }
        const send = async () => {
          try {
            if (
              !(await this.store.current(run.row)) ||
              run.controller.signal.aborted ||
              !run.notify
            ) {
              return false
            }
            await run.notify(truncated)
            run.lastError = undefined
            return true
          } catch {
            run.lastError = `${labels[p]} 未能送达助理消息，请私聊发送 /ping，或检查机器人权限。`
            return false
          }
        }
        const delivery = send()
        this.deliveries.set(id, delivery)
        try {
          const sent = await delivery
          if (!sent) {
            this.deliveries.delete(id)
            return 0
          }
          if (this.deliveries.size > 512) {
            this.deliveries.delete(this.deliveries.keys().next().value!)
          }
          return 1
        } catch {
          this.deliveries.delete(id)
          return 0
        }
      }),
    )
    return results.reduce((sum, n) => sum + n, 0)
  }
  async list(uid: string) {
    return Promise.all(
      (await this.store.list(uid)).map(async (row) => {
        const run = this.runs.get(key(uid, row.platform))
        const state = run?.row.revision === row.revision ? run.state : 'connecting'
        return {
          platform: row.platform,
          revision: row.revision,
          agent: row.agent,
          model: row.model,
          group: row.allow_group,
          notify: row.notify,
          ...(row.platform === 'qq' && row.verified_at && !row.paused && state !== 'failed'
            ? { qqReminders: run?.qqReminders === true }
            : {}),
          verified: !!row.verified_at,
          expires: row.expires_at?.getTime(),
          lastReply: row.last_reply,
          state: row.paused ? 'paused' : state,
          error: run?.lastError,
          ...(!row.verified_at && state !== 'failed' ? { code: this.decode(row).challenge } : {}),
        }
      }),
    )
  }
  async change(
    uid: string,
    p: Platform,
    input: {
      action: string
      model: string
      agent: string
      group: boolean
      notify?: boolean
      enabled?: boolean
      id: string
      secret: string
      revision: string
    },
  ) {
    if (!this.active) throw new ChatIssue('服务正在切换，请稍后重试。')
    const k = key(uid, p)
    const { action, model, agent, group, id, secret, revision } = input
    const validModel = /^[a-zA-Z0-9_.-]{1,64}$/.test(model)
    const pending = async (bot: Bot, chosen: string) => {
      if (
        typeof bot.id !== 'string' ||
        typeof bot.secret !== 'string' ||
        !/^[a-zA-Z0-9_@.=-]{2,256}$/.test(bot.id) ||
        !/^\S{8,4096}$/.test(bot.secret)
      )
        throw new ChatIssue('请检查应用 ID 和密钥。')
      const row = await this.store.pending(uid, p, bot, chosen)
      if (!row) throw new ChatIssue('这个应用已有连接。请先断开原连接，或使用新机器人。')
      this.attach(row)
      return { status: 'pending' }
    }
    if (action === 'scan' || action === 'manual') {
      if (this.runs.has(k)) throw new ChatIssue('请先断开现有连接。')
      if (!validModel) throw new ChatIssue('请先在对话中选择可用模型。')
      if ((this.starting.get(k) ?? 0) > Date.now()) throw new ChatIssue('请稍等几秒后重试。')
      this.starting.set(k, Date.now() + 4000)
      this.attempts.delete(k)
      if (action === 'manual' && p !== 'wechat') return pending({ id, secret }, model)
      if (action !== 'scan' || !['wechat', 'qq', 'feishu'].includes(p))
        throw new ChatIssue('当前平台不支持该接入方式。')
      const scan = await this.open(p)
      if (!this.active) throw new ChatIssue('请重新开始。')
      const a = {
        id: randomUUID(),
        scan,
        until: Date.now() + (p === 'feishu' ? 600000 : 120000),
        model,
        next: 0,
        waiting: false,
      }
      this.attempts.set(k, a)
      return { status: 'scan', id: a.id, url: scan.url, interval: scan.interval, expires: a.until }
    }
    const a = this.attempts.get(k)
    if (action === 'cancel') {
      if (a?.id === id) this.attempts.delete(k)
      return { status: 'cancelled' }
    }
    if (action === 'poll') {
      if (!a || a.id !== id || a.until <= Date.now()) return { status: 'expired' }
      if (a.waiting || a.next > Date.now()) return { status: 'wait' }
      a.waiting = true
      a.next = Date.now() + a.scan.interval
      try {
        const result = await a.scan.poll()
        if (this.attempts.get(k) !== a || a.until <= Date.now()) return { status: 'expired' }
        if (result === 'wait') return { status: 'wait', interval: a.scan.interval }
        this.attempts.delete(k)
        if (result === 'expired') return { status: 'expired' }
        return pending(result, a.model)
      } finally {
        a.waiting = false
      }
    }
    if (action === 'reminders') {
      const run = this.runs.get(k)
      if (
        p !== 'qq' ||
        !run?.row.verified_at ||
        run.row.revision !== revision ||
        typeof input.enabled !== 'boolean' ||
        !(await this.store.current(run.row))
      )
        throw new ChatIssue('请先完成 QQ 私聊配对。')
      const bot = this.decode(run.row)
      if (!bot.sender || run.controller.signal.aborted)
        throw new ChatIssue('连接已变化，请刷新后重试。')
      // Consent is encrypted with this binding; re-pairing never inherits it.
      const updated = await this.store.persist(
        run.row,
        { ...bot, qqReminders: input.enabled },
        false,
      )
      run.row = updated
      run.qqReminders = input.enabled
      return { status: 'ok' }
    }
    if (
      !['settings', 'pause', 'resume', 'remove'].includes(action) ||
      !/^[a-f0-9-]{36}$/.test(revision)
    )
      throw new ChatIssue('请重新加载连接。')
    if (action === 'settings' && (!/^[a-zA-Z0-9_-]{1,64}$/.test(agent) || !validModel))
      throw new ChatIssue('请检查助手与模型。')
    if (
      !(await this.store.mutate(
        uid,
        p,
        revision,
        action,
        agent,
        group && ['wecom', 'feishu', 'dingtalk'].includes(p),
        model,
        input.notify === true,
      ))
    )
      throw new ChatIssue('连接已变化，请刷新后重试。')
    this.detach(k)
    const latest = (await this.store.list(uid)).find((r) => r.platform === p)
    if (latest) this.attach(latest)
    return { status: 'ok' }
  }
}
