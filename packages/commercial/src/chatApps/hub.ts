import { pairingWindow } from './pairing.js'
import { ReplyDisconnected, ReplyOutcomeUnknown } from './replyOutcome.js'
import { AssistantPush, uncertain } from './assistantPush.js'
import { WebNotices, webTaskNotice } from './webNotices.js'
import { randomUUID } from 'node:crypto'
import { isAssistantPrimarySessionId, type MediaRef } from '@openclaude/protocol'
import {
  type Adapter,
  type Bot,
  type Incoming,
  type Platform,
  type State,
  hash,
  platforms,
} from './protocol.js'
import { type Row, type ChatStore, unseal } from './store.js'
import { begin, type Scan } from './registration.js'
import { qq, wechat } from './personal.js'
import { wecom, dingtalk } from './stream.js'
import { feishu } from './feishu.js'
import { replyPage } from './chatPages.js'
import { createInbox } from './inbox.js'
import { hasContext } from './receiveMedia.js'
import type { Health } from './channelTurn.js'
import { TaskRecall, type ChatRuntime } from './taskRecall.js'
import type { ChatPendingReason, WebTaskNoticeResult } from './chatTaskTypes.js'
import {
  deliverNotices,
  parseChatPreferences,
  type ChatPreferences,
  quietNow,
  type ChatPushReceipt,
} from './notifications.js'
import type { DeliveryChecker, MediaServices } from './mediaStore.js'
import { supervise } from './protocol.js'

interface Runtime extends ChatRuntime {
  publicOrigin?: string
  sync?: (uid: string) => boolean | undefined
  readSync?: (uid: string) => Promise<boolean | undefined>
  available?: (uid: string, agent: string) => Promise<boolean>
}

interface Live {
  healthAt?: number
  row: Row
  controller: AbortController
  state: State
  health: Health
  inbox?: ReturnType<typeof createInbox>
  changing?: Promise<void>
  patch?: (data: Partial<Bot>, verify?: boolean) => Promise<void>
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
  stopSignal?: AbortSignal
  onRouteUnavailable?: () => true | undefined
  onSubmitted?: () => void
  onPending?: (reason: ChatPendingReason) => void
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
  private readonly cached = new Map<string, ChatPreferences>()
  private readonly notices = new WebNotices()
  private readonly pushes = new AssistantPush()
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
    private runtime: Runtime = {},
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
  channelHealth(uid: string) {
    if (!this.active) return
    type Observations = Health & {
      notify: boolean
      agent?: string
      observedAt?: number
      quiet?: boolean
      sync?: boolean
      route?: 'primary' | 'backup'
    }
    const result: Partial<Record<Platform, Observations>> = {}
    const prefs = this.cached.get(uid)
    const sync = this.runtime.sync?.(uid)
    for (const p of platforms) {
      const run = this.runs.get(key(uid, p))
      if (
        !run?.row.verified_at ||
        run.controller.signal.aborted ||
        run.row.paused ||
        (run.row.expires_at && +run.row.expires_at <= Date.now())
      )
        continue
      const agent = run.row.agent
      result[p] = {
        ...run.health,
        notify: run.row.notify === true,
        ...(run.healthAt ? { observedAt: run.healthAt } : {}),
        ...(sync !== undefined ? { sync } : {}),
        ...(/^[a-zA-Z0-9_-]{1,64}$/.test(agent) ? { agent } : {}),
        ...(prefs ? { quiet: quietNow(prefs) } : {}),
        ...(prefs?.primary === p
          ? { route: 'primary' }
          : prefs?.backup === p
            ? { route: 'backup' }
            : {}),
      }
    }
    return Object.keys(result).length ? result : undefined
  }
  async assistantSync(uid: string) {
    const known = this.runtime.sync?.(uid)
    if (known !== undefined || !this.runtime.readSync) return known
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.runtime.readSync(uid).catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 1200)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  async preferences(uid: string): Promise<ChatPreferences> {
    const prior = this.cached.get(uid)
    const value = (await this.runtime.preferences?.load(uid)) ?? {}
    // A late read must not overwrite a settings change. The cache is display
    // only: actual delivery always checks live preferences.
    if (
      this.active &&
      this.cached.get(uid) === prior &&
      platforms.some((p) => this.runs.has(key(uid, p)))
    )
      this.cached.set(uid, value)
    return value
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
        else run.inbox?.sweep(now)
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
    this.notices.clear()
    this.cached.clear()
    this.paused.clear()
    this.attempts.clear()
    this.starting.clear()
    for (const id of this.runs.keys()) this.detach(id)
  }
  private detach(id: string) {
    this.paused.delete(id)
    const run = this.runs.get(id)
    run?.controller.abort()
    this.runs.delete(id)
    if (run && !platforms.some((p) => this.runs.has(key(run.row.uid, p))))
      this.cached.delete(run.row.uid)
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
      health: row.platform === 'wechat' ? { stream: 'unsupported' } : {},
    }
    live.health = new Proxy(live.health, {
      set(target, prop, value) {
        live.healthAt = Date.now()
        return Reflect.set(target, prop, value)
      },
    })
    const signal = live.controller.signal
    this.runs.set(id, live)
    if (row.verified_at && !this.cached.has(row.uid) && this.runtime.preferences)
      void this.preferences(row.uid).catch(() => {})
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
    const current = async () => {
      if (signal.aborted) return false
      if (live.changing) await live.changing
      const initial = live.row
      const valid = await this.store.current(initial)
      if (signal.aborted) return false
      if (live.changing) await live.changing
      if (initial !== live.row)
        return !signal.aborted && (await this.store.current(live.row)) && !signal.aborted
      return valid && !signal.aborted
    }
    // Cursor advances and DM tokens share one sealed record. Serialize writes
    // but never hold this queue across inference or a long poll.
    let writes = Promise.resolve()
    const patch = (live.patch = (data: Partial<Bot>, verify = false) => {
      const job = writes.then(async () => {
        if (signal.aborted) return
        const updated = await this.store.persist(live.row, { ...bot, ...data }, verify)
        Object.assign(bot, data)
        live.row = verify ? updated : { ...live.row, cipher: updated.cipher, nonce: updated.nonce }
      })
      writes = job.catch(() => {})
      return job
    })
    const recall = new TaskRecall(this.runtime, {
      uid: row.uid,
      platform: row.platform,
      current,
      eligible: () =>
        !signal.aborted && live.state === 'online' && !!live.row.notify && !!live.notify,
      notify: (text) => this.notify(live, text),
    })
    const replied = async () => {
      await this.store.replied(live.row)
      live.lastError = undefined
    }
    const inbox = (live.inbox = createInbox(
      {
        signal,
        health: live.health,
        current,
        dispatch: this.dispatch,
        media: this.media,
        row: () => live.row,
        recall,
        replied,
      },
      this.runtime,
    ))
    const remember = (id: string) => {
      recent.add(id)
      if (recent.size > 256) recent.delete(recent.values().next().value!)
    }
    const pairing = pairingWindow(signal, remember)
    let directOrder = Promise.resolve()
    const deliver = async (m: Incoming) => {
      if (signal.aborted || recent.has(m.id)) return
      if (!matchIncoming(bot, live.row, m)) {
        if (live.row.verified_at || !(await pairing.wait(m, bot.challenge))) return
        if (signal.aborted || !live.row.verified_at || !matchIncoming(bot, live.row, m)) return
      } else remember(m.id)
      if (!live.row.verified_at) {
        return pairing.begin(m, async () => {
          if (!(await current())) return false
          await m.reply('已收到配对码，正在连接。页面会自动更新，显示“已连接”后即可提问。')
          await replied()
          if (!(await current())) return false
          await patch({ sender: m.sender, challenge: undefined, dmToken: m.dmToken }, true)
          if (signal.aborted || !live.row.verified_at) return false
          if (this.runtime.preferences) void this.preferences(row.uid).catch(() => {})
          return true
        })
      }
      if (m.group || (row.platform !== 'wechat' && row.platform !== 'dingtalk'))
        return inbox.deliver(m)
      // Serialize the short DM token check and enqueue, never inference.
      // Otherwise two concurrent current() calls could invert photo and caption.
      let response: Promise<void> | undefined
      const ready = directOrder.then(async () => {
        if (m.dmToken && m.dmToken !== bot.dmToken) {
          if (!(await current())) return
          await patch({ dmToken: m.dmToken })
        }
        if (!signal.aborted) response = inbox.deliver(m)
      })
      directOrder = ready.catch(() => {})
      await ready
      await response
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
        } catch (error) {
          if (signal.aborted) return
          if (!live.row.verified_at)
            live.lastError = '未能确认配对，请检查连接状态并重新发送配对码。'
          else if (uncertain(error)) {
            const why =
              error instanceof ReplyOutcomeUnknown && error.reason === 'disconnected'
                ? '连接中断'
                : '未及时收到平台回执'
            live.lastError = `${why}，送达情况不明。如未收到，请回复“取结果”。`
          } else if (error instanceof ReplyDisconnected || live.state !== 'online')
            live.lastError = '连接已断开，重连后请回复“取结果”。'
          else live.lastError = '上次消息未能完成，请检查会话和机器人权限后重试。'
        }
      },
      cursor: async (value) => {
        if (signal.aborted) return
        await patch({ cursor: value })
      },
    })
  }
  private async notify(run: Live, text: string) {
    if (!run.notify || run.controller.signal.aborted) throw new Error('channel unavailable')
    try {
      await run.notify(text)
      run.health.push = 'ok'
      run.lastError = undefined
    } catch (error) {
      run.health.push = 'failed'
      run.lastError = uncertain(error)
        ? '主动消息送达情况不明，请先在平台内查看。'
        : '主动消息未能送达，请检查机器人权限和会话有效期。'
      throw error
    }
  }
  onTaskFinal(uid: string, peer: string, message: string) {
    if (!this.active) return
    if (message.startsWith('im-')) {
      for (const p of platforms) this.runs.get(key(uid, p))?.inbox?.final(peer, message)
      return
    }
    if (isAssistantPrimarySessionId(peer)) return
    const eligible = new Map<Platform, Live>()
    for (const p of platforms) {
      const run = this.runs.get(key(uid, p))
      if (run?.row.notify && run.row.verified_at) eligible.set(p, run)
    }
    if (!eligible.size) return
    this.notices.schedule(
      uid,
      peer,
      message,
      this.store.noticeState ? () => this.store.noticeState(uid, peer, message) : undefined,
      (id, at) => {
        let loaded: Promise<WebTaskNoticeResult | undefined> | undefined
        const readContent = () =>
          (loaded ??=
            this.runtime.tasks
              ?.readWebNotice?.({ uid, peer, message, group: false })
              .catch(() => undefined) ?? Promise.resolve(undefined))
        const send = (prefs: ChatPreferences) =>
          deliverNotices(prefs, async (p) => {
            const run = eligible.get(p)
            if (
              !run?.row.notify ||
              run.controller.signal.aborted ||
              !run.notify ||
              run.state !== 'online'
            )
              return false
            if (!(await this.store.claimNotice(run.row, peer, message))) return false
            if (!run.row.notify || !(await this.store.current(run.row)) || !run.row.notify)
              return false
            const content = await readContent()
            try {
              await this.notify(
                run,
                webTaskNotice(id, peer, at, this.runtime.publicOrigin, prefs.quiet?.zone, content, p),
              )
              return true
            } catch (error) {
              if (uncertain(error)) throw error
              return false
            }
          })
        return this.runtime.preferences ? this.preferences(uid).then(send) : send({})
      },
    )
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
        await this.notify(run, replyPage(text, '', 'qq', '', false).text)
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
  async sendAssistantPush(
    uid: string,
    outboundId: string,
    text: string,
    kind?: import('./notifications.js').ChatPushKind,
  ): Promise<number> {
    return (await this.sendAssistantPushReceipt(uid, outboundId, text, kind)).delivered
  }
  async sendAssistantPushReceipt(
    uid: string,
    outboundId: string,
    text: string,
    kind?: import('./notifications.js').ChatPushKind,
  ): Promise<ChatPushReceipt> {
    if (!this.active || !outboundId || !text) return { delivered: 0, outcome: 'unavailable' }
    const prefs = await this.preferences(uid).catch(() => undefined)
    if (!prefs) return { delivered: 0, outcome: 'failed' }
    return this.pushes.deliver(
      uid,
      outboundId,
      prefs,
      (p) => {
        const run = this.runs.get(key(uid, p))
        if (
          !run?.row.verified_at ||
          run.row.paused ||
          !run.notify ||
          run.controller.signal.aborted ||
          run.state !== 'online'
        )
          return
        return {
          revision: run.row.revision,
          send: async () => {
            if (!(await this.store.current(run.row)) || run.controller.signal.aborted || !run.notify)
              return false
            const link = this.runtime.publicOrigin
              ? `登录从简查看主助理\n${this.runtime.publicOrigin}/s/web-assistant-primary`
              : ''
            await this.notify(run, replyPage(text, link, p, '', false).text)
            return true
          },
        }
      },
      { bypassQuiet: kind === 'reminder' },
    )
  }
  deliveryChecker(uid: string): DeliveryChecker {
    return this.media?.deliveryChecker?.(uid) ?? (async () => 'missing' as const)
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
          ...(row.verified_at && run?.row.revision === row.revision
            ? {
                health: { ...run.health },
                healthAt: run.healthAt,
                pendingFiles: run.inbox?.pendingFiles(),
                recovering: run.inbox?.recovering(),
              }
            : {}),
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
      preferences?: unknown
      expected?: unknown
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
    if (action === 'preferences') {
      const prefs = parseChatPreferences(input.preferences)
      if (!prefs || !this.runtime.preferences) throw new ChatIssue('请检查通知渠道、时间和时区。')
      const bound = await this.store.list(uid)
      if (
        [prefs.primary, prefs.backup].some(
          (dest) =>
            dest && !bound.some((r) => r.uid === uid && r.platform === dest && r.verified_at),
        )
      )
        throw new ChatIssue('请先配对通知渠道。')
      const expected = parseChatPreferences(input.expected)
      if (!expected || (await this.runtime.preferences.save(uid, prefs, expected)) === false)
        throw new ChatIssue('通知偏好已变化，请刷新后重新确认。')
      this.cached.set(uid, prefs)
      return { status: 'ok' }
    }
    if (action === 'notify') {
      if (
        typeof input.enabled !== 'boolean' ||
        !(await this.store.setNotify(uid, p, revision, input.enabled))
      )
        throw new ChatIssue('连接已变化，请刷新后重试。')
      const run = this.runs.get(k)
      if (run?.row.revision === revision) run.row = { ...run.row, notify: input.enabled }
      return { status: 'ok' }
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
      if (!run.patch) throw new ChatIssue('连接已变化，请刷新后重试。')
      await run.patch({ qqReminders: input.enabled })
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
      action === 'settings' &&
      agent !== 'main' &&
      this.runtime.available &&
      !(await this.runtime.available(uid, agent))
    )
      throw new ChatIssue('原助手不可用，请重新选择可用助手。')
    const run = this.runs.get(k)
    const groups = group && ['wecom', 'feishu', 'dingtalk'].includes(p)
    const expected = input.expected as { agent: string; model: string; group: boolean } | undefined
    if (
      action === 'settings' &&
      expected !== undefined &&
      (!expected ||
        typeof expected.agent !== 'string' ||
        typeof expected.model !== 'string' ||
        typeof expected.group !== 'boolean')
    )
      throw new ChatIssue('设置已变化，请刷新后重新确认。')
    const apply = async () => {
      // Older clients included an explicit notify switch on the settings form.
      // The new form owns only agent/model/group; never snapshot and restore
      // another tab’s consent when that switch is absent.
      const allow = expected ? undefined : input.notify
      if (
        !(await this.store.mutate(
          uid,
          p,
          revision,
          action,
          agent,
          groups,
          model,
          allow,
          action === 'settings' ? expected : undefined,
        ))
      )
        throw new ChatIssue('连接已变化，请刷新后重试。')
      if (
        action === 'settings' &&
        run?.row.revision === revision &&
        !run.controller.signal.aborted
      ) {
        const revoke = run.row.allow_group && !groups
        run.row = { ...run.row, agent, model, allow_group: groups, notify: allow ?? run.row.notify }
        if (revoke) run.inbox?.revokeGroups()
      }
    }
    if (action === 'settings' && run?.row.revision === revision) {
      const change = (run.changing ?? Promise.resolve()).then(apply)
      const settled = (run.changing = change.catch(() => {}))
      try {
        await change
      } finally {
        if (run.changing === settled) run.changing = undefined
      }
      return { status: 'ok' }
    }
    await apply()
    this.detach(k)
    const latest = (await this.store.list(uid)).find((r) => r.platform === p)
    if (latest) this.attach(latest)
    return { status: 'ok' }
  }
}
