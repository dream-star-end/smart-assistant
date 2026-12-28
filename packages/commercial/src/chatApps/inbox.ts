import { createAlbumQueue } from './album.js'
import {
  channelTurn,
  command,
  type ChatLine,
  type Conversation,
  type ActiveTurn,
} from './channelTurn.js'
import { hash, type Incoming } from './protocol.js'
import type { Row } from './store.js'
import type { ChatBookmark, ChatRuntime } from './taskRecall.js'
import {
  taskCommand,
  taskList,
  needsSelection,
  unknownTask,
  reading,
  stopTurn,
  progress,
} from './taskCommands.js'

function originFor(row: Row, group?: string) {
  return `im${hash(JSON.stringify([row.uid, row.revision, row.agent, group ?? null])).slice(0, 28)}`
}
const conversation = (m: Incoming) => (m.group ? `g:${m.group}` : 'dm')

type Active = ActiveTurn & { sequence: number }
type Queue = ReturnType<typeof createAlbumQueue>
type Memory = Conversation & { expiredPage?: { until: number } }

function selectResult(text: string, list: ChatBookmark[]) {
  const request = taskCommand(text)
  if (request?.action !== 'result') return {}
  if (request.number === undefined && needsSelection(list)) return { hint: taskList(list) }
  const task =
    request.number === undefined ? list[0] : list.find((item) => item.number === request.number)
  if (request.number !== undefined && !task) return { hint: unknownTask }
  return { read: true, task }
}

class Inbox {
  private running = new Map<string, Active>()
  private history = new Map<string, Memory>()
  private working = new Set<Memory>()
  private groupLife = new AbortController()
  private dm: string
  private direct: Queue
  private groups: Queue

  constructor(
    private line: ChatLine,
    private api: ChatRuntime,
  ) {
    const { signal, recall } = line
    this.dm = originFor({ ...line.row(), agent: 'main' })
    recall.bind(this.dm, originFor(line.row()))
    this.direct = this.makeQueue(signal)
    this.groups = this.makeQueue(this.groupSignal())
    signal.addEventListener(
      'abort',
      () => {
        recall.close()
        this.history.clear()
      },
      { once: true },
    )
  }
  private groupSignal() {
    return AbortSignal.any([this.line.signal, this.groupLife.signal])
  }
  private async authorized(m: Incoming) {
    const group = this.groupLife
    return (
      (await this.line.current()) &&
      !this.line.signal.aborted &&
      (!m.group || (!group.signal.aborted && this.line.row().allow_group))
    )
  }
  private async quick(m: Incoming, text: string) {
    if (!(await this.authorized(m))) return
    try {
      await m.reply(text)
      this.line.health.text = 'ok'
      await this.line.replied()
    } catch (error) {
      this.line.health.text = 'failed'
      throw error
    }
  }
  private async execute(m: Incoming, sequence: number) {
    const key = conversation(m)
    const origin = originFor(this.line.row(), m.group)
    const transfer = new AbortController()
    const life = AbortSignal.any([transfer.signal, m.group ? this.groupSignal() : this.line.signal])
    const active: Active = {
      sequence,
      stop: new AbortController(),
      transfer,
      current: async () => !life.aborted && (await this.authorized(m)) && !life.aborted,
    }
    this.running.set(key, active)
    try {
      if (!(await active.current())) return
      const memory = this.history.get(origin) ?? {}
      this.working.add(memory)
      this.history.delete(origin)
      this.history.set(origin, memory)
      if (this.history.size > 32) this.history.delete(this.history.keys().next().value!)
      try {
        await this.respond({ message: m, origin, memory, active, signal: life, line: this.line })
      } finally {
        this.working.delete(memory)
      }
    } catch (error) {
      if (!life.aborted) {
        this.line.health.text = 'failed'
        throw error
      }
    } finally {
      if (this.running.get(key) === active) this.running.delete(key)
    }
  }
  private async respond(work: Parameters<typeof channelTurn>[0] & { memory: Memory }) {
    const { message: m, origin, memory, active, signal, line } = work
    const group = !!m.group
    const list = await line.recall.list(origin, group)
    if (signal.aborted) return
    const result = selectResult(command(m), list)
    if (result.hint) return this.quick(m, result.hint)
    const previous = memory.rest
    const paged = list.find((item) => item.paged)
    const more = reading(m, Boolean(previous || paged || memory.expiredPage))
    if (more && (!previous || previous.until <= Date.now())) {
      const number = paged?.number ? ` ${paged.number}` : ''
      return this.quick(m, `续读时间已过或服务已重连，回复“取结果${number}”重新查看原回答。`)
    }
    const message = more
      ? { ...m, text: '继续阅读', quote: undefined, loadQuote: undefined, media: undefined }
      : result.read
        ? { ...m, text: '取结果' }
        : m
    await channelTurn({ ...work, message, resultTask: result.task })
    if (signal.aborted) return
    const source = more ? paged : (result.task ?? active.task)
    if (previous === memory.rest && !source?.number) return
    memory.expiredPage = undefined
    line.recall.page(origin, group, memory.rest ? source : undefined)
  }
  private makeQueue(lifetime: AbortSignal) {
    return createAlbumQueue(
      lifetime,
      (m, seq) => this.execute(m, seq),
      (m, why) =>
        this.quick(
          m,
          why === 'command'
            ? '上一条消息还在处理中，操作指令不会排队，请稍后再发。'
            : why === 'expired'
              ? '排队时间较长，请重新发送这条消息。'
              : '等待的消息较多，请稍后再发。',
        ),
      (m, pos) => this.quick(m, `已排队，前面还有 ${pos} 条。可回复“查进度”或“停止”。`),
      this.line.row().platform,
    )
  }
  async deliver(m: Incoming) {
    const text = command(m)
    if (text === '/ping') return this.quick(m, '连接正常，我能收到你的消息。')
    if (text === '/help' || text === '渠道帮助')
      return this.quick(
        m,
        '可以直接发图片或文件，也可以紧接着补一句说明。\n查看任务 · 查进度 · 停止 · 取结果（可带任务编号）\n停止不带编号时也清理已排队消息。\n继续阅读 · 补传第 2 件 · 先分析 · 取消补传 · 下一份 · 重发第 2 份 · 重发附件 · 取回上次文件\n私聊暂时无法确认助手时，可回复“重试上条”。',
      )
    if (m.text.trim().length > 12000) return this.quick(m, '消息太长，请拆分后再发送。')
    const queue = m.group ? this.groups : this.direct
    const active = this.running.get(conversation(m))
    const request = taskCommand(text)
    if (!request || (request.action === 'result' && !active)) return queue.enqueue(m)
    const { action, number } = request
    const pending = queue.pending(m)
    const through = action === 'stop' && number === undefined ? queue.capture(m) : 0
    const origin = originFor(this.line.row(), m.group)
    const snapshot = this.line.recall.list(origin, !!m.group)
    const same = () => !m.group || queue === this.groups
    const permitted = async () => (await this.authorized(m)) && same()
    if (!(await permitted())) return
    const tasks = await snapshot
    if (this.line.signal.aborted || !same()) return
    const message =
      action === 'stop'
        ? await stopTurn(this.api, {
            received: active,
            running: this.running.get(conversation(m)),
            through,
            waiting: pending,
            clear: () => queue.clear(m, through),
            authorized: permitted,
            tasks,
            number,
          })
        : await progress(this.line.recall, request, tasks, pending, active)
    if (same()) return this.quick(m, message)
  }
  sweep(now: number) {
    for (const [key, memory] of this.history) {
      if (this.working.has(memory)) continue
      if (memory.rest && memory.rest.until <= now)
        memory.expiredPage = { until: memory.rest.until + 86400000 }
      for (const name of [
        'rest',
        'expiredPage',
        'retry',
        'archive',
        'inbound',
        'routeRetry',
      ] as const)
        if ((memory[name]?.until ?? 0) <= now) memory[name] = undefined
      if (!memory.archive) memory.archivedMessage = undefined
      if (!Object.values(memory).some(Boolean)) this.history.delete(key)
    }
    this.line.recall.sweep(now)
  }
  revokeGroups() {
    this.groupLife.abort()
    this.line.recall.revokeGroups()
    for (const key of this.running.keys()) if (key !== 'dm') this.running.delete(key)
    this.groupLife = new AbortController()
    this.groups = this.makeQueue(this.groupSignal())
    const dm = originFor(this.line.row())
    for (const key of this.history.keys()) if (key !== dm) this.history.delete(key)
  }
  pendingFiles() {
    const archive = this.history.get(originFor(this.line.row()))?.archive
    return archive && archive.until > Date.now() ? (archive.pendingCount ?? 0) : 0
  }
  recovering() {
    const attached = this.running.get('dm')?.task
    return this.line.recall.recovering(this.dm, attached?.pending ? undefined : attached?.message)
  }
  final(peer: string, message: string) {
    this.line.recall.final(peer, message)
  }
}

export function createInbox(line: ChatLine, api: ChatRuntime) {
  return new Inbox(line, api)
}
