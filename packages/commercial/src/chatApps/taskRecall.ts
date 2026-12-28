import type { ChatPendingReason, ChatTasks, ChatTaskResult } from './chatTaskTypes.js'
import { type ChatPreferenceAccess, quietNow } from './notifications.js'
import type { Platform } from './protocol.js'
import { TaskIndex, type ChatBookmark, type ChatBookmarks } from './taskIndex.js'

export type { ChatBookmark, ChatBookmarks } from './taskIndex.js'
export interface ChatRuntime {
  tasks?: ChatTasks
  bookmarks?: ChatBookmarks
  preferences?: ChatPreferenceAccess
}

export function taskStatus(
  result: ChatTaskResult | undefined,
  reason?: ChatPendingReason,
  number?: number,
) {
  const suffix = number ? ` ${number}` : ''
  let label = '暂时查不到任务状态，请稍后再试。'
  if (result?.state === 'completed') label = `任务已完成，回复“取结果${suffix}”查看。`
  else if (result?.state === 'failed') label = '这次任务未完成，请在从简查看原因。'
  else if (result?.state === 'stopped') label = '任务已停止。'
  else if (
    result?.state === 'approval' ||
    (reason === 'approval' && (!result || result.state === 'unknown'))
  )
    label = `这一步需要在从简确认。确认后可回复“取结果${suffix}”。`
  else if (result?.state === 'running' || reason === 'timeout')
    label = `任务仍在处理，可回复“查进度${suffix}”或“取结果${suffix}”。`
  else if (reason === 'disconnected')
    label = `消息连接中断，可稍后回复“查进度${suffix}”或“取结果${suffix}”。`
  if (number) label = `任务 ${number}｜${label}`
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
  private index: TaskIndex
  private pending = new Map<
    string,
    { origin: string; task: ChatBookmark; probeAt: number; busy: boolean }
  >()
  private closed = false
  private dm?: string
  constructor(
    private api: ChatRuntime,
    private line: TaskLine,
  ) {
    this.index = new TaskIndex(line.uid, api.bookmarks)
  }

  bind(origin: string, previous: string) {
    this.dm = origin
    this.index.bind(origin, previous)
    void this.list(origin, false).then((tasks) => {
      for (const task of tasks) if (task.pending) this.track(origin, task)
    })
  }
  close() {
    this.closed = true
    this.index.close()
    this.pending.clear()
  }
  revokeGroups() {
    this.index.revokeGroups()
  }
  // Commit the restart marker on submission, but never notify while the
  // transport is still attached. Derive the exact same number on settlement.
  submitted(origin: string, task: ChatBookmark) {
    task.number = this.index.put(origin, { ...task, pending: 'disconnected' })
  }
  remember(origin: string, task: ChatBookmark) {
    if (this.closed) return
    this.index.put(origin, task)
    if (!task.group && task.pending) this.track(origin, task)
  }
  undelivered(origin: string, task: ChatBookmark) {
    if (!task.number || task.pending || this.closed) return
    this.remember(origin, { ...task, pending: 'disconnected' })
  }
  private track(origin: string, task: ChatBookmark) {
    if (this.closed || this.pending.has(task.message)) return
    this.pending.set(task.message, { origin, task, probeAt: Date.now() + 10000, busy: false })
    if (this.pending.size > 24) this.pending.delete(this.pending.keys().next().value!)
  }
  list(origin: string, group: boolean) {
    return this.index.snapshot(origin, group)
  }
  recovering(origin: string, attached?: string) {
    return this.index
      .peek(origin, false)
      .some(
        (task) =>
          task.message !== attached &&
          task.pending &&
          task.terminal !== 'failed' &&
          task.terminal !== 'stopped',
      )
  }
  async latest(origin: string, group: boolean) {
    return (await this.list(origin, group))[0]
  }
  page(origin: string, group: boolean, source?: ChatBookmark) {
    this.index.page(origin, group, source)
  }
  collected(origin: string, task: ChatBookmark) {
    this.pending.delete(task.message)
    if (this.index.peek(origin, !!task.group).some((item) => item.message === task.message))
      this.remember(origin, { ...task, pending: undefined, terminal: 'completed' })
  }
  async read(task: ChatBookmark) {
    const result = await this.api.tasks?.read(task).catch(() => undefined)
    if (result?.state === 'completed' || result?.state === 'failed' || result?.state === 'stopped')
      task.terminal = result.state
    if (result && task.group) return { ...result, url: undefined }
    return result
  }
  final(peer: string, message: string) {
    const item = this.pending.get(message)
    if (item && peer === item.task.peer) item.probeAt = 0
  }
  sweep(now: number) {
    this.index.sweep(now)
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
  private async canNotify() {
    return !this.closed && this.line.eligible() && (await this.line.current())
  }
  private async finish(origin: string, task: ChatBookmark) {
    const result = await this.read(task)
    if (
      !result ||
      (result.state !== 'completed' && result.state !== 'failed' && result.state !== 'stopped')
    )
      return
    if (!(await this.canNotify())) return
    const prefs = await this.api.preferences?.load(this.line.uid)
    if (prefs && quietNow(prefs)) return
    if (this.pending.get(task.message)?.task !== task) return
    const item = this.index.peek(origin, false).find((t) => t.message === task.message)
    if (!item?.pending) {
      this.pending.delete(task.message)
      return
    }
    this.index.put(origin, { ...item, terminal: result.state })
    if (this.api.bookmarks && !(await this.api.bookmarks.claim(this.dm ?? origin, task))) {
      this.pending.delete(task.message)
      return
    }
    if (this.pending.get(task.message)?.task !== task) return
    if (!(await this.canNotify())) return
    if (this.pending.get(task.message)?.task !== task) return
    this.pending.delete(task.message)
    // Pin even an older completion to its original task. Never push the body.
    if (!this.closed && this.line.eligible())
      await this.line.notify(taskStatus(result, undefined, task.number))
  }
}
