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
import { taskStatus, type ChatRuntime } from './taskRecall.js'

function originFor(row: Row, group?: string) {
  return `im${hash(JSON.stringify([row.uid, row.revision, row.agent, group ?? null])).slice(0, 28)}`
}
export function createInbox(line: ChatLine, api: ChatRuntime) {
  const { signal, health, recall, current } = line
  const platform = line.row().platform
  const running = new Map<string, ActiveTurn>()
  const history = new Map<string, Conversation>()
  const working = new Set<Conversation>()
  let groupLife = new AbortController()
  const groupSignal = () => AbortSignal.any([signal, groupLife.signal])
  const conversation = (m: Incoming) => (m.group ? `g:${m.group}` : 'dm')
  const authorized = async (m: Incoming) =>
    (await current()) && (!m.group || line.row().allow_group)
  const quick = async (m: Incoming, text: string) => {
    if (!(await authorized(m))) return
    try {
      await m.reply(text)
      health.text = 'ok'
      await line.replied()
    } catch (error) {
      health.text = 'failed'
      throw error
    }
  }
  async function execute(m: Incoming) {
    const key = conversation(m)
    const origin = originFor(line.row(), m.group)
    const transfer = new AbortController()
    const stop = new AbortController()
    const life = AbortSignal.any([transfer.signal, m.group ? groupSignal() : signal])
    const active: ActiveTurn = {
      stop,
      transfer,
      current: async () => !life.aborted && (await authorized(m)) && !life.aborted,
    }
    running.set(key, active)
    try {
      if (!(await active.current())) return
      const memory = history.get(origin) ?? {}
      working.add(memory)
      history.delete(origin)
      history.set(origin, memory)
      if (history.size > 32) history.delete(history.keys().next().value!)
      try {
        await channelTurn({ line, origin, memory, message: m, active, signal: life })
      } finally {
        working.delete(memory)
      }
    } catch (error) {
      if (!life.aborted) {
        health.text = 'failed'
        throw error
      }
    } finally {
      if (running.get(key) === active) running.delete(key)
    }
  }
  function makeQueue(lifetime: AbortSignal) {
    return createAlbumQueue(
      lifetime,
      execute,
      (m, why) =>
        quick(
          m,
          why === 'command'
            ? '上一条消息还在处理中，操作指令不会排队，请稍后再发。'
            : why === 'expired'
              ? '排队时间较长，请重新发送这条消息。'
              : '等待的消息较多，请稍后再发。',
        ),
      (m, pos) => quick(m, `已排队，前面还有 ${pos} 条。可回复“查进度”或“停止”。`),
      platform,
    )
  }
  const direct = makeQueue(signal)
  let groups = makeQueue(groupSignal())
  async function stopTurn(
    active: ActiveTurn | undefined,
    pending: number,
    origin: string,
    m: Incoming,
  ) {
    const suffix = pending ? `已清除 ${pending} 条排队消息。` : ''
    if (active?.stopping) return `正在停止本轮任务。${suffix}`
    if (active?.finishing) return `正在发送结果。${suffix}`
    if (active && !active.task) {
      active.transfer.abort()
      return `已取消本轮处理。${suffix}`
    }
    if (!active && pending) return suffix
    const task = active?.task ?? (await recall.latest(origin, !!m.group))
    if (!task || (!active && !task.pending)) return `没有正在执行的任务。${suffix}`
    if (active) active.stopping = true
    const submitted = await api.tasks
      ?.stop({ ...task, current: active?.current ?? (() => authorized(m)) })
      .catch(() => false)
    if (!submitted && active) active.stop.abort()
    return (
      (submitted
        ? '停止请求已提交，回复“查进度”确认状态。'
        : active
          ? '正在尝试停止，回复“查进度”确认状态。'
          : '暂未确认停止，请查看任务进度。') + suffix
    )
  }
  async function deliver(m: Incoming) {
    const text = command(m)
    if (text === '/ping') return quick(m, '连接正常，我能收到你的消息。')
    if (text === '/help' || text === '渠道帮助')
      return quick(
        m,
        '可以直接发图片或文件，也可以紧接着补一句说明。\n查进度 · 停止（含本聊天排队消息） · 取结果 · 继续阅读 · 重发附件 · 取回上次文件',
      )
    if (m.text.trim().length > 12000) return quick(m, '消息太长，请拆分后再发送。')
    const queue = m.group ? groups : direct
    const origin = originFor(line.row(), m.group)
    const active = running.get(conversation(m))
    if (['停止', '停止任务', '取消任务', '/stop'].includes(text)) {
      // A short-lived album can leave the queue while authorization awaits.
      // Stop only this conversation, never a replacement binding or group.
      if (!(await authorized(m)) || (m.group && queue !== groups)) return
      return quick(m, await stopTurn(running.get(conversation(m)), queue.clear(m), origin, m))
    }
    if (
      ['查进度', '查看进度', '/status'].includes(text) ||
      (active && ['取结果', '查看结果'].includes(text))
    ) {
      const pending = queue.pending(m)
      const suffix = pending ? `另有 ${pending} 条等待处理。` : ''
      if (active)
        return quick(
          m,
          (active.stopping
            ? '已请求停止，等待任务确认。'
            : active.finishing
              ? '正在发送结果。'
              : '正在处理，结束后会在这里回复。') + suffix,
        )
      if (pending) return quick(m, `已收到 ${pending} 条消息，正在整理。`)
      const task = await recall.latest(origin, !!m.group)
      return quick(
        m,
        task ? taskStatus(await recall.read(task), task.pending) : '当前没有进行中的任务。',
      )
    }
    await queue.enqueue(m)
  }
  function sweep(now: number) {
    for (const [key, memory] of history) {
      if (working.has(memory)) continue
      for (const name of ['rest', 'retry', 'archive', 'caption'] as const)
        if ((memory[name]?.until ?? 0) <= now) memory[name] = undefined
      if (!memory.archive) memory.archivedMessage = undefined
      if (!Object.values(memory).some(Boolean)) history.delete(key)
    }
    recall.sweep(now)
  }
  // Warm recovery never downloads or pushes by itself; it only reinstalls
  // the private pointer for the same owner, binding and agent.
  if (api.bookmarks && line.row().verified_at)
    void recall.latest(originFor(line.row()), false).catch(() => {})
  signal.addEventListener(
    'abort',
    () => {
      recall.close()
      history.clear()
    },
    { once: true },
  )
  function revokeGroups() {
    groupLife.abort()
    recall.revokeGroups()
    groupLife = new AbortController()
    groups = makeQueue(groupSignal())
    const dm = originFor(line.row())
    for (const key of history.keys()) if (key !== dm) history.delete(key)
  }
  return {
    deliver,
    sweep,
    revokeGroups,
    final: (peer: string, message: string) => recall.final(peer, message),
  }
}
