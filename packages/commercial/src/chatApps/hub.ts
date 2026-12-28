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
import type { ChatPendingReason } from './chatTaskTypes.js'
import { deliverNotices, parseChatPreferences, type ChatPreferences } from './notifications.js'
import type { MediaServices } from './mediaStore.js'
import { supervise } from './protocol.js'

interface Live {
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
    private runtime: ChatRuntime = {},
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
    const result: Partial<Record<Platform, Health>> = {}
    for (const p of platforms) {
      const run = this.runs.get(key(uid, p))
      if (run?.row.verified_at && !run.controller.signal.aborted && Object.keys(run.health).length)
        result[p] = { ...run.health }
    }
    return Object.keys(result).length ? result : undefined
  }
  async preferences(uid: string): Promise<ChatPreferences> {
    return this.runtime.preferences?.load(uid) ?? {}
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
      health: row.platform === 'wechat' ? { stream: 'unsupported' } : {},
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
    let pairing = false
    let directOrder = Promise.resolve()
    const deliver = async (m: Incoming) => {
      if (signal.aborted || !matchIncoming(bot, live.row, m) || recent.has(m.id)) return
      recent.add(m.id)
      if (recent.size > 256) recent.delete(recent.values().next().value!)
      if (!live.row.verified_at) {
        if (pairing) return
        pairing = true
        try {
          if (!(await current())) return
          await m.reply('已收到配对码。回到从简确认连接后，就可以直接在这里找我了。')
          await replied()
          await patch({ sender: m.sender, challenge: undefined, dmToken: m.dmToken }, true)
        } finally {
          pairing = false
        }
        return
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
        } catch {
          live.lastError = '上次消息未能完成，请检查机器人权限后再试。'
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
      run.lastError = '主动消息未能送达，请检查机器人权限和会话有效期。'
      throw error
    }
  }
  private readonly noticeClaims = new Set<string>()
  onTaskFinal(uid: string, peer: string, message: string) {
    if (!this.active) return
    if (message.startsWith('im-')) {
      for (const p of platforms) this.runs.get(key(uid, p))?.inbox?.final(peer, message)
      return
    }
    if (isAssistantPrimarySessionId(peer)) return
    if (!platforms.some((p) => this.runs.get(key(uid, p))?.row.notify)) return
    const noticeId = hash(JSON.stringify([uid, peer, message]))
    if (this.noticeClaims.has(noticeId)) return
    this.noticeClaims.add(noticeId)
    if (this.noticeClaims.size > 1024)
      this.noticeClaims.delete(this.noticeClaims.keys().next().value!)
    // A Web terminal event can precede the tape commit.
    setTimeout(() => {
      if (!this.active) return
      void deliverNotices(this.runtime.preferences?.load(uid) ?? {}, async (p) => {
        const run = this.runs.get(key(uid, p))
        if (!run?.row.notify || !run.row.verified_at || !run.notify || run.state !== 'online')
          return false
        if (
          run.controller.signal.aborted ||
          !(await this.store.claimNotice(run.row, peer, message))
        )
          return false
        if (!run.row.notify || !(await this.store.current(run.row)) || !run.row.notify) return false
        try {
          await this.notify(run, '从简有一项任务已完成，请打开从简查看结果。')
          return true
        } catch {
          return false
        }
      }).catch(() => {})
    }, 3000).unref()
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
  async sendAssistantPush(uid: string, outboundId: string, text: string): Promise<number> {
    if (!this.active || !outboundId || !text) return 0
    const truncated = replyPage(text, '', 'qq', '', false).text
    // One logical receipt across preferred and backup destinations. A
    // replay after the primary recovered must not duplicate a backup delivery.
    const preferredId = hash(JSON.stringify([uid, 'preferred', outboundId]))
    const prefs = await this.preferences(uid).catch(() => undefined)
    if (!prefs) return 0
    if (prefs.primary && this.deliveries.has(preferredId)) return 0
    const receipt = deliverNotices(prefs, async (p) => {
      const run = this.runs.get(key(uid, p))
      if (
        !run?.row.verified_at ||
        run.row.paused ||
        run.state !== 'online' ||
        !run.notify ||
        run.controller.signal.aborted
      )
        return false
      const id = hash(JSON.stringify([uid, run.row.platform, run.row.revision, outboundId]))
      const pending = this.deliveries.get(id)
      if (pending) return prefs.primary ? pending.catch(() => false) : false
      const task = (async () => {
        if (!(await this.store.current(run.row))) return false
        await this.notify(run, truncated)
        return true
      })().catch(() => false)
      this.deliveries.set(id, task)
      const sent = await task
      if (!sent) this.deliveries.delete(id)
      else if (this.deliveries.size > 512)
        this.deliveries.delete(this.deliveries.keys().next().value!)
      return sent
    })
    if (prefs.primary) {
      this.deliveries.set(
        preferredId,
        receipt.then((count) => count > 0).catch(() => false),
      )
      if (!(await receipt)) this.deliveries.delete(preferredId)
      if (this.deliveries.size > 512) this.deliveries.delete(this.deliveries.keys().next().value!)
    }
    return receipt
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
            ? { health: { ...run.health } }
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
