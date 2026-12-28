import type { ChatPendingReason, ChatTaskTarget } from './chatTaskTypes.js'

// Closed vocabulary only: an index must not retain the question or file name.
export const taskActions = [
  '翻译',
  '总结',
  '转写',
  '识别',
  '对比',
  '比较',
  '整理',
  '生成',
  '分析',
  '检查',
  '搜索',
  '查询',
  '导出',
  '改写',
  '校对',
] as const

export interface ChatBookmark extends ChatTaskTarget {
  action?: (typeof taskActions)[number]
  since: number
  until: number
  pending?: ChatPendingReason
  number?: number
  kind?: '图片' | '文件' | '语音' | '视频' | '文本'
  paged?: boolean
  terminal?: 'completed' | 'failed' | 'stopped'
}
export interface ChatBookmarks {
  get(origin: string, uid: string): Promise<ChatBookmark | undefined>
  put(origin: string, task: ChatBookmark): Promise<void>
  getAll?(origin: string, uid: string): Promise<ChatBookmark[]>
  putAll?(origin: string, tasks: ChatBookmark[]): Promise<void>
  claim(origin: string, task: ChatBookmark): Promise<boolean>
}

// Always retain the latest submission, its unresolved predecessors, the last
// ordinary result and the reply with a visible "continue reading" footer.
// Never re-number a retained task after another task has been collected.
function prune(tasks: ChatBookmark[], now = Date.now()) {
  const live = tasks.filter((task) => task.until > now)
  const last = live.find(
    (task) => !task.pending && (!task.terminal || task.terminal === 'completed'),
  )
  const pending = live.filter((task) => task.pending).slice(0, 24)
  return live.filter((task, i) => i === 0 || task === last || task.paged || pending.includes(task))
}

export class TaskIndex {
  private lists = new Map<string, ChatBookmark[]>()
  private dm?: string
  private loading?: Promise<ChatBookmark[]>
  private writing?: Promise<void>
  private closed = false
  constructor(
    private uid: string,
    private cache?: ChatBookmarks,
  ) {}

  // Bind the private index to the verified connection, not its selected
  // assistant. The exact dispatch still carries its original peer and message.
  bind(origin: string, legacy: string) {
    this.dm = origin
    if (!this.cache || this.loading || this.lists.has(origin)) return
    const load = async (key: string) => {
      if (this.cache!.getAll) return this.cache!.getAll(key, this.uid)
      const old = await this.cache!.get(key, this.uid)
      return old ? [old] : []
    }
    this.loading = (async () => {
      let tasks = await load(origin)
      // During an upgrade, both the main and currently selected assistant
      // may have a legacy single-task pointer. Never revive it once migrated.
      if (legacy !== origin && !tasks[0]?.number) {
        const old = (await load(legacy))[0]
        if (old && !tasks.some((item) => item.message === old.message))
          tasks = [...tasks, old].sort((a, b) => b.since - a.since)
      }
      if (this.closed) return []
      const restored = prune(tasks.filter((task) => task.uid === this.uid && !task.group))
      for (const [i, task] of restored.entries()) task.number ??= restored.length - i
      this.lists.set(origin, restored)
      return restored
    })()
      .catch(() => [])
      .finally(() => {
        this.loading = undefined
      })
  }

  peek(origin: string, group: boolean) {
    return (this.lists.get(group ? origin : (this.dm ?? origin)) ?? []).filter(
      (task) => !!task.group === group && task.until > Date.now(),
    )
  }

  // Snapshot now, never after another asynchronous authorization. In particular
  // an early Stop awaiting cold-start recovery cannot select a later submission.
  snapshot(origin: string, group: boolean) {
    if (this.closed) return Promise.resolve([])
    if (!group && !this.dm) this.bind(origin, origin)
    if (!group && this.loading && !this.lists.has(this.dm!)) return this.loading
    return Promise.resolve(this.peek(origin, group))
  }

  put(origin: string, task: ChatBookmark) {
    if (this.closed || task.uid !== this.uid) return
    const key = task.group ? origin : (this.dm ?? origin)
    const tasks = this.peek(origin, !!task.group)
    const at = tasks.findIndex((item) => item.message === task.message)
    if (at < 0) {
      task.number = Math.max(0, ...tasks.map((item) => item.number ?? 0)) + 1
      tasks.unshift(task)
    } else {
      task.number = tasks[at]!.number
      tasks[at] = task
    }
    this.save(key, prune(tasks))
    return task.number
  }

  // The page text stays only in RAM. Persist a single opaque pointer so a
  // restart can explain expiration and route back to the right result.
  page(origin: string, group: boolean, source?: ChatBookmark) {
    const message = source?.message
    const tasks = this.peek(origin, group)
    const previous = tasks.find((item) => item.paged)
    if (!tasks.length || previous?.message === message) return
    // Collecting an older long result can remove it from the outstanding
    // set just before this ACK. Pin its number without displacing a newer
    // result or restoring the already-acknowledged notification.
    if (source?.number && source.until > Date.now() && !tasks.some((t) => t.message === message))
      tasks.push({ ...source, pending: undefined, terminal: 'completed' })
    const updated = tasks.map((item) =>
      item.paged || item.message === message ? { ...item, paged: item.message === message } : item,
    )
    this.save(group ? origin : (this.dm ?? origin), prune(updated))
  }

  private save(key: string, tasks: ChatBookmark[]) {
    if (!tasks.length) return
    this.lists.delete(key)
    this.lists.set(key, tasks)
    if (this.lists.size > 33) {
      for (const old of this.lists.keys())
        if (old !== this.dm) {
          this.lists.delete(old)
          break
        }
    }
    const cache = this.cache
    if (!cache || tasks[0]!.group) return
    const write = () =>
      (cache.putAll ? cache.putAll(key, tasks) : cache.put(key, tasks[0]!)).catch(() => {})
    // Submission and settlement may be issued back-to-back on a fast reply.
    // Serialize writes so a delayed restart marker cannot replace the result.
    const next = this.writing ? this.writing.then(write) : write()
    this.writing = next
    void next.finally(() => {
      if (this.writing === next) this.writing = undefined
    })
  }

  sweep(now: number) {
    for (const [key, tasks] of this.lists) {
      const live = prune(tasks, now)
      if (live.length) this.lists.set(key, live)
      else this.lists.delete(key)
    }
  }
  revokeGroups() {
    for (const [key, tasks] of this.lists) if (tasks[0]?.group) this.lists.delete(key)
  }
  close() {
    this.closed = true
    this.lists.clear()
  }
}
