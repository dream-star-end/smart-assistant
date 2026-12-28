import type {
  ChatPendingReason,
  ChatTasks,
  ChatTaskResult,
  ChatTaskTarget,
} from './chatTaskTypes.js'
import { type ChatPreferenceAccess, quietNow } from './notifications.js'
import type { Platform } from './protocol.js'

export interface ChatBookmark extends ChatTaskTarget {
  since: number
  until: number
  pending?: ChatPendingReason
}
export interface ChatBookmarks {
  get(origin: string, uid: string): Promise<ChatBookmark | undefined>
  put(origin: string, task: ChatBookmark): Promise<void>
  claim(origin: string, task: ChatBookmark): Promise<boolean>
}
export interface ChatRuntime {
  tasks?: ChatTasks
  bookmarks?: ChatBookmarks
  preferences?: ChatPreferenceAccess
}

export function taskStatus(result: ChatTaskResult | undefined, reason?: ChatPendingReason) {
  let label = '暂时查不到任务状态，请稍后再试。'
  if (result?.state === 'completed') label = '任务已完成，回复“取结果”查看。'
  else if (result?.state === 'failed') label = '这次任务未完成，请在从简查看原因。'
  else if (result?.state === 'stopped') label = '任务已停止。'
  else if (
    result?.state === 'approval' ||
    (reason === 'approval' && (!result || result.state === 'unknown'))
  )
    label = '这一步需要在从简确认。确认后可回复“取结果”。'
  else if (result?.state === 'running' || reason === 'timeout')
    label = '任务仍在处理，可回复“查进度”或“取结果”。'
  else if (reason === 'disconnected') label = '消息连接中断，可稍后回复“查进度”或“取结果”。'
  return result?.url ? `${label}\n${result.url}` : label
}

export interface TaskLine {
  uid: string
  platform: Platform
  eligible: () => boolean
  current: () => Promise<boolean>
  notify: (text: string) => Promise<void>
}

// Keep only opaque, owner-scoped pointers for background work. The master
// must re-check session ownership and the exact dispatch on every lookup.
export class TaskRecall {
  private last = new Map<string, ChatBookmark>()
  private pending = new Map<
    string,
    { origin: string; task: ChatBookmark; probeAt: number; busy: boolean }
  >()
  private closed = false
  constructor(
    private api: ChatRuntime,
    private line: TaskLine,
  ) {}
  close() {
    this.closed = true
    this.last.clear()
    this.pending.clear()
  }
  revokeGroups() {
    for (const [key, task] of this.last) if (task.group) this.last.delete(key)
  }
  // An abrupt service restart can interrupt the wait for the final frame.
  // Persist the pointer on submission but do not notify while the local
  // transport is still attached. Normal completion replaces this marker.
  submitted(origin: string, task: ChatBookmark) {
    if (this.closed || task.group) return
    void this.api.bookmarks?.put(origin, { ...task, pending: 'disconnected' }).catch(() => {})
  }
  remember(origin: string, task: ChatBookmark) {
    if (this.closed) return
    this.last.delete(origin)
    this.last.set(origin, task)
    if (this.last.size > 32) this.last.delete(this.last.keys().next().value!)
    if (!task.group) {
      void this.api.bookmarks?.put(origin, task).catch(() => {})
      if (task.pending) this.track(origin, task)
    }
  }
  private track(origin: string, task: ChatBookmark) {
    if (this.closed || this.pending.has(task.message)) return
    this.pending.set(task.message, { origin, task, probeAt: Date.now() + 10000, busy: false })
    if (this.pending.size > 24) this.pending.delete(this.pending.keys().next().value!)
  }
  async latest(origin: string, group: boolean) {
    if (this.closed) return
    let task = this.last.get(origin)
    if (!task && !group) {
      task = await this.api.bookmarks?.get(origin, this.line.uid).catch(() => undefined)
      if (this.closed) return
      const newer = this.last.get(origin)
      if (newer) return newer.until > Date.now() ? newer : undefined
      if (task?.pending) this.track(origin, task)
    }
    if (task && task.uid === this.line.uid && !!task.group === group && task.until > Date.now())
      return task
  }
  collected(origin: string, task: ChatBookmark) {
    this.pending.delete(task.message)
    if (!this.last.has(origin) || this.last.get(origin)?.message === task.message)
      this.remember(origin, { ...task, pending: undefined })
  }
  async read(task: ChatBookmark) {
    const result = await this.api.tasks?.read(task).catch(() => undefined)
    if (result && task.group) return { ...result, url: undefined }
    return result
  }
  final(peer: string, message: string) {
    const item = this.pending.get(message)
    if (item && peer === item.task.peer) item.probeAt = 0
  }
  sweep(now: number) {
    for (const [key, item] of this.last) if (item.until <= now) this.last.delete(key)
    for (const [key, item] of this.pending) {
      if (item.task.until <= now) {
        this.pending.delete(key)
        continue
      }
      if (item.busy || item.probeAt > now || !this.line.eligible()) continue
      item.busy = true
      item.probeAt = now + Math.min(300000, Math.max(30000, (now - item.task.since) / 8))
      void this.finish(item.origin, item.task)
        .catch(() => {})
        .finally(() => {
          item.busy = false
        })
      break
    }
  }
  private async finish(origin: string, task: ChatBookmark) {
    const result = await this.read(task)
    if (!result || !['completed', 'failed', 'stopped'].includes(result.state)) return
    if (!this.line.eligible() || !(await this.line.current())) return
    const prefs = await this.api.preferences?.load(this.line.uid)
    if (prefs && quietNow(prefs)) return
    if (this.pending.get(task.message)?.task !== task) return
    if (this.api.bookmarks && !(await this.api.bookmarks.claim(origin, task))) {
      this.pending.delete(task.message)
      return
    }
    if (this.pending.get(task.message)?.task !== task) return
    this.pending.delete(task.message)
    if (this.closed || !this.line.eligible() || !(await this.line.current())) return
    // An older task must not instruct the owner to fetch a different result.
    const latest = await this.latest(origin, false)
    const text =
      latest?.message === task.message
        ? taskStatus(result)
        : `此前的任务已结束，请在从简查看。${result.url ? `\n${result.url}` : ''}`
    if (!this.closed && this.line.eligible()) await this.line.notify(text)
  }
}
