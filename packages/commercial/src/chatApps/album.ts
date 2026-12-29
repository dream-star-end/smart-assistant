import { parseQuickConfirmationCommand } from './assistantBridge.js'
import { taskCommand } from './taskCommands.js'
import { deliveryCommand } from './deliveryQueue.js'
import type { Incoming, Platform } from './protocol.js'

type MessageKey = Pick<Incoming, 'sender' | 'group'>
type BusyReason = 'overflow' | 'expired' | 'command'
interface Batch {
  sequence: number
  sealed?: boolean
  message: Incoming
  done: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
  collecting?: ReturnType<typeof setTimeout>
  announce?: ReturnType<typeof setTimeout>
  deadline?: ReturnType<typeof setTimeout>
}
interface Lane {
  key: string
  waiting: Batch[]
  running: boolean
}

function key(m: MessageKey) {
  return JSON.stringify([m.sender, m.group ?? null])
}

function control(text: string) {
  const value = text.trim()
  return (
    value.startsWith('/') ||
    !!taskCommand(value) ||
    !!deliveryCommand(value) ||
    parseQuickConfirmationCommand(value) !== null ||
    /^(?:(?:停止(?:任务)?|取消任务|查看任务|任务列表|查看进度|查进度|继续|继续阅读|取结果|查看结果|取回上次文件|重发附件|下一份|先分析|取消补传|按顺序补传|重试上条|单独查看|同意|拒绝|通过|批准|确认执行|帮我确认)(?:\s*#?\s*(?:第\s*\d+\s*(?:份(?:附件)?|件|个)?|[0-9a-f]{4,8}|\d{1,6}))?|(?:补传|重发)\s*第\s*\d+\s*(?:份(?:附件)?|件))[。！!.]?$/iu.test(
      value,
    )
  )
}

function independent(m: Incoming) {
  return !!(m.quote || m.loadQuote || m.media?.some((item) => item.quoted || item.voiceText))
}

function albumKind(m: Incoming) {
  if (m.text.trim() || independent(m)) return
  const kind = m.media?.[0]?.kind
  if ((kind === 'file' || kind === 'image') && m.media?.every((item) => item.kind === kind))
    return kind
}

function append(batch: Batch, next: Incoming) {
  const media = batch.message.media!
  if (independent(next)) return false
  if (next.media?.length) {
    if (albumKind(next) !== media[0]!.kind || media.length + next.media.length > 5) return false
  } else if (!next.text.trim() || next.text.length > 12_000 || next.text.startsWith('[语音转写]')) {
    return false
  }
  // The newest callback carries the correct passive response target and
  // context token. Never copy the attachment descriptors: downloads enrich them.
  batch.message = { ...next, media: media.concat(next.media ?? []) }
  return true
}

function stopTimers(batch: Batch) {
  clearTimeout(batch.collecting)
  clearTimeout(batch.announce)
  clearTimeout(batch.deadline)
}

function assignment(lane: Lane, m: Incoming, tail?: Batch) {
  // A single just-arrived file can be explicitly assigned to one missing slot.
  // Never attach a command to a queued or ambiguous album.
  return (
    !lane.running &&
    lane.waiting.length === 1 &&
    tail?.collecting &&
    !tail.sealed &&
    tail.message.media?.length === 1 &&
    !m.media?.length &&
    !independent(m) &&
    /^补传\s*第\s*\d+\s*件$/u.test(m.text.trim())
  )
}

function createPump(
  lanes: Map<string, Lane>,
  signal: AbortSignal,
  run: (message: Incoming, sequence: number) => Promise<void>,
  busy: (message: Incoming, reason: BusyReason) => Promise<void>,
  queued?: (message: Incoming, position: number) => Promise<void>,
  platform?: Platform,
) {
  function pump(lane: Lane) {
    if (lane.running || signal.aborted) return
    const next = lane.waiting[0]
    if (!next) {
      lanes.delete(lane.key)
      return
    }
    if (next.collecting) return
    lane.waiting.shift()
    stopTimers(next)
    lane.running = true
    void execute(lane, next)
  }

  async function execute(lane: Lane, batch: Batch) {
    try {
      await run(batch.message, batch.sequence)
      batch.resolve()
    } catch (error) {
      batch.reject(error)
    } finally {
      lane.running = false
      pump(lane)
    }
  }

  function ready(lane: Lane, batch: Batch) {
    clearTimeout(batch.collecting)
    batch.collecting = undefined
    pump(lane)
    if (!queued || !lane.waiting.includes(batch)) return
    // A quick preceding response should not leave a stale "queued" bubble.
    batch.announce = setTimeout(() => {
      const index = lane.waiting.indexOf(batch)
      if (signal.aborted || index === -1) return
      // QQ's passive reply budget must accommodate a queued receipt instead of typing.
      if (platform === 'qq') batch.message = { ...batch.message, typing: undefined }
      void queued(batch.message, index + 1).catch(() => {})
    }, 350)
  }

  function expire(lane: Lane, batch: Batch) {
    const index = lane.waiting.indexOf(batch)
    if (signal.aborted || index === -1) return
    lane.waiting.splice(index, 1)
    stopTimers(batch)
    void busy(batch.message, 'expired').then(batch.resolve, batch.reject)
    pump(lane)
  }

  return { pump, ready, expire }
}

/** One queue per verified binding. The caller match-checks and deduplicates
 * BEFORE enqueue, and rechecks the current binding before all effects. */
export function createAlbumQueue(
  signal: AbortSignal,
  run: (message: Incoming, sequence: number) => Promise<void>,
  busy: (message: Incoming, reason: BusyReason) => Promise<void>,
  queued?: (message: Incoming, position: number) => Promise<void>,
  platform?: Platform,
) {
  const lanes = new Map<string, Lane>()

  const { pump, ready, expire } = createPump(lanes, signal, run, busy, queued, platform)
  let sequence = 0

  // An album that arrived after Stop must not be folded into an older batch.
  // Keep the timer: that older batch may start while authorization is in flight.
  function capture(m: MessageKey) {
    const tail = lanes.get(key(m))?.waiting.at(-1)
    if (tail) tail.sealed = true
    return tail?.sequence ?? 0
  }

  function clear(m: MessageKey, through = Number.POSITIVE_INFINITY) {
    const lane = lanes.get(key(m))
    if (!lane) return 0
    const count = lane.waiting.filter((item) => item.sequence <= through).length
    const pending = lane.waiting.splice(0, count)
    for (const batch of pending) {
      stopTimers(batch)
      batch.resolve()
    }
    pump(lane)
    return pending.length
  }
  signal.addEventListener(
    'abort',
    () => {
      for (const lane of lanes.values()) {
        const first = lane.waiting[0]
        if (first) clear(first.message)
      }
    },
    { once: true },
  )

  async function enqueue(m: Incoming) {
    if (signal.aborted) return
    const id = key(m)
    let lane = lanes.get(id)
    if (!lane) {
      if (lanes.size >= 12) return busy(m, 'overflow')
      lane = { key: id, waiting: [], running: false }
      lanes.set(id, lane)
    }
    // A queued confirmation could apply to a different pending action by
    // the time it is run. Never treat commands as captions, either.
    const tail = lane.waiting.at(-1)
    if ((lane.running || lane.waiting.length) && control(m.text) && !assignment(lane, m, tail))
      return busy(m, 'command')
    if (tail?.collecting && !tail.sealed && append(tail, m)) {
      if (m.text.trim()) ready(lane, tail)
      return tail.done
    }
    // One in progress (possibly still collecting) and four waiting turns.
    if (lane.waiting.length + Number(lane.running) >= 5) return busy(m, 'overflow')
    let resolve!: () => void
    let reject!: (error: unknown) => void
    const done = new Promise<void>((ok, fail) => {
      resolve = ok
      reject = fail
    })
    const batch: Batch = { sequence: ++sequence, message: m, done, resolve, reject }
    lane.waiting.push(batch)
    batch.deadline = setTimeout(() => expire(lane, batch), 300_000)
    if (albumKind(m)) batch.collecting = setTimeout(() => ready(lane, batch), 1000)
    else ready(lane, batch)
    return done
  }

  return {
    enqueue,
    capture,
    pending: (m: MessageKey) => lanes.get(key(m))?.waiting.length ?? 0,
    clear,
  }
}
