import type { ActiveTurn } from './channelTurn.js'
import { taskStatus, type ChatBookmark, type ChatRuntime, type TaskRecall } from './taskRecall.js'
import type { Incoming } from './protocol.js'

export function taskCommand(text: string) {
  if (text === '查看任务' || text === '任务列表') return { action: 'list', number: undefined }
  const match =
    /^(停止(?:任务)?|取消任务|\/stop|查进度|查看进度|\/status|取结果|查看结果)(?:\s*#?([0-9０-９]+))?$/u.exec(
      text,
    )
  if (!match) return
  const action = match[1]!.includes('结果')
    ? 'result'
    : ['查进度', '查看进度', '/status'].includes(match[1]!)
      ? 'status'
      : 'stop'
  return { action, number: match[2] ? Number(match[2].normalize('NFKC')) : undefined }
}

export const unknownTask = '这个任务编号不存在或已过期。回复“查看任务”查看当前编号。'

function describe(task: ChatBookmark, active?: ActiveTurn) {
  if (active?.task?.message === task.message)
    return active.stopping ? '停止中' : active.finishing ? '发送中' : '处理中'
  if (task.terminal === 'failed') return '未完成'
  if (task.terminal === 'stopped') return '已停止'
  if (task.terminal === 'completed') return task.pending ? '待取回' : '已完成'
  if (task.pending === 'approval') return '待确认'
  if (task.pending === 'disconnected') return '待查收'
  return task.pending ? '待查进度' : '最近结果'
}

// A previously delivered result is still available by number, but should not
// make retrieval of the only newer outstanding task ambiguous.
export function needsSelection(tasks: ChatBookmark[]) {
  return tasks
    .slice(1)
    .some((task) => task.pending && task.terminal !== 'failed' && task.terminal !== 'stopped')
}

export function taskList(tasks: ChatBookmark[], active?: ActiveTurn) {
  const rows = tasks.map((task) => {
    const minutes = Math.max(0, Math.floor((Date.now() - task.since) / 60000))
    const ago =
      minutes === 0
        ? '刚刚'
        : minutes < 60
          ? `${minutes} 分钟前`
          : `${Math.floor(minutes / 60)} 小时前`
    return `${task.number} · ${task.kind ?? '文本'}${task.action ?? '任务'} · ${describe(task, active)} · ${ago}`
  })
  if (active && !active.task?.number) rows.unshift('当前消息 · 处理中')
  if (!rows.length) return '暂无可查询的任务。'
  const n = tasks[0]?.number
  if (n) rows.push(`请带上编号，例如“查进度 ${n}”“取结果 ${n}”或“停止 ${n}”。`)
  return rows.join('\n')
}

type Active = ActiveTurn & { sequence: number }
interface StopSnapshot {
  received?: Active
  running?: Active
  through: number
  waiting: number
  clear: () => number
  authorized: () => Promise<boolean>
  tasks: ChatBookmark[]
  number?: number
}

export async function stopTurn(api: ChatRuntime, snapshot: StopSnapshot) {
  const { received, waiting, number, tasks } = snapshot
  // Selection is tied to what existed at receipt, not what happens to be
  // running when the binding check completes. A captured album may now run.
  const others = tasks.filter(
    (task) => task.pending && !task.terminal && task.message !== received?.task?.message,
  )
  if (number === undefined && others.length + Number(!!received || !!waiting) > 1)
    return taskList(tasks, received)
  const selected = number !== undefined ? tasks.find((task) => task.number === number) : undefined
  if (number !== undefined && !selected) return unknownTask
  return stopSelected(api, snapshot, selected, others[0])
}

function matchingActive({ running, received, number, through }: StopSnapshot) {
  if (running === received || (running && number === undefined && running.sequence <= through))
    return running
}

function cancelLocal(active: ActiveTurn | undefined, suffix: string) {
  if (active?.stopping) return `正在停止本轮任务。${suffix}`
  if (active?.finishing) return `正在发送结果。${suffix}`
  if (active && !active.task) {
    active.transfer.abort()
    return `已取消本轮处理。${suffix}`
  }
}

function stopSelected(
  api: ChatRuntime,
  snapshot: StopSnapshot,
  selected?: ChatBookmark,
  background?: ChatBookmark,
) {
  const { received, waiting, authorized } = snapshot
  const pending = selected ? 0 : snapshot.clear()
  const suffix = pending ? `已清除 ${pending} 条排队消息。` : ''
  const target = !selected || received?.task?.message === selected.message
  const active = target ? matchingActive(snapshot) : undefined
  const local = cancelLocal(active, suffix)
  if (local) return local
  const ended = `原任务已结束。${suffix}`
  if (!active && target && (received || waiting)) {
    if (received?.task?.pending) return stopExact(api, received.task, undefined, authorized, suffix)
    return !received && waiting === pending ? suffix : ended
  }
  const task = active?.task ?? selected ?? background
  if (!task) return `没有正在执行的任务。${suffix}`
  if (!active && (!task.pending || task.terminal)) return ended
  return stopExact(api, task, active, authorized, suffix)
}

async function stopExact(
  api: ChatRuntime,
  task: ChatBookmark,
  active: ActiveTurn | undefined,
  authorized: () => Promise<boolean>,
  suffix: string,
) {
  if (active) active.stopping = true
  const submitted = await api.tasks
    ?.stop({ ...task, current: active?.current ?? authorized })
    .catch(() => false)
  if (!submitted && active) active.stop.abort()
  const check = `回复“查进度${task.number ? ` ${task.number}` : ''}”确认状态。`
  return (
    (submitted ? '停止请求已提交，' : active ? '正在尝试停止，' : '暂未确认停止，') + check + suffix
  )
}

// Parse only sender-authored text. A platform may attach the quoted message
// lazily; never download the quote or run any instructions contained in it.
export function reading(m: Incoming, cursor: boolean) {
  if (m.media?.some((item) => !item.quoted)) return false
  const text = m.text.trim()
  return (
    text === '继续阅读' ||
    (text === '继续' &&
      (cursor || !!m.loadQuote || /回复[“「"]?继续(?:阅读)?[”」"]?查看后文/u.test(m.quote ?? '')))
  )
}

function runningStatus(active: ActiveTurn) {
  if (active.stopping) return '已请求停止，等待任务确认。'
  if (active.finishing) return '正在发送结果。'
  return '正在处理，结束后会在这里回复。'
}

export async function progress(
  recall: TaskRecall,
  { action, number }: NonNullable<ReturnType<typeof taskCommand>>,
  tasks: ChatBookmark[],
  pending: number,
  active?: ActiveTurn,
) {
  const task = number === undefined ? tasks[0] : tasks.find((item) => item.number === number)
  if (number !== undefined && !task) return unknownTask
  const others = tasks.some((item) => item.pending && item.message !== active?.task?.message)
  if (action === 'list' || (number === undefined && (active ? others : needsSelection(tasks))))
    return taskList(tasks, active)
  const suffix = pending ? `另有 ${pending} 条等待处理。` : ''
  if (active && (number === undefined || task?.message === active.task?.message))
    return runningStatus(active) + suffix
  if (action === 'result') return `当前消息还在处理中，稍后回复“取结果 ${number}”。`
  if (pending && number === undefined) return `已收到 ${pending} 条消息，正在整理。`
  return task
    ? taskStatus(await recall.read(task), task.pending, task.number)
    : '当前没有进行中的任务。'
}
