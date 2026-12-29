import type { ChatMessage } from './model'

/**
 * OCV5-367: wall-clock time of each step in the process timeline.
 *
 * A step's time runs from the end of the step before it (the turn start for
 * the first step) to its own end. It therefore includes the model writing the
 * step as well as running it, and the steps of one turn add up to the turn's
 * duration. A step that ran entirely inside the previous one (parallel tool
 * calls) falls back to its own span.
 *
 * Ends come only from recorded times: a tool's result arrival (`completedAt`,
 * live and in turn tapes), or `ts + durationMs` on tapes written before that
 * was kept; any other row ends where the next row starts. Nothing is invented
 * — a row without a trustworthy time gets no entry and the UI shows nothing.
 */
export type StepTiming =
  | { ms: number; runningSince?: undefined; executionMs?: number }
  | { ms?: undefined; runningSince: number }

/** Clocks further apart than this are not the same turn (or not the same clock). */
const MAX_TURN_SPAN_MS = 24 * 3600_000

function validTime(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** Rows hydrated from the live-units view are stamped at hydrate time, not event time. */
function rowStart(message: ChatMessage): number | undefined {
  if (message._liveUnit === true) return undefined
  return validTime(message.ts)
}

export function toolStillRunning(message: ChatMessage): boolean {
  return message.role === 'tool' && !message._completed && !message.error && !message._isError
}

function toolCompletedEnd(message: ChatMessage): number | null {
  if (message.role !== 'tool' || !message._completed) return null
  const ts = typeof message.ts === 'number' && Number.isFinite(message.ts) && message.ts > 0 ? message.ts : null
  if (typeof message.completedAt === 'number' && Number.isFinite(message.completedAt) && message.completedAt > 0) {
    if (ts !== null && message.completedAt < ts) return null
    return message.completedAt
  }
  if (
    ts !== null &&
    typeof message.durationMs === 'number' &&
    Number.isFinite(message.durationMs) &&
    message.durationMs >= 0
  ) {
    return ts + message.durationMs
  }
  return null
}

/** Same-batch concurrent tool arrival jitter window when `_callUsage.callId` is absent. */
const SAME_WAVE_COSTART_MS = 5_000

/**
 * 界定当前活跃执行波次的起始下标：
 * 1. 出现在更晚的 thinking / plan / assistant 之前的工具已被后续模型步骤取代；
 * 2. 同一连续工具段内：
 *    - `_callUsage.callId` 不同时按新调用批次立即切波；相同则同批不切波；
 *    - 缺失 `callId` 且候选工具在更早已完成工具之后启动时，仅当存在同批共启的在跑并发工具
 *      且候选工具紧随完结到达（`<= SAME_WAVE_COSTART_MS`）才视作同批保留在跑工具，
 *      否则推进波次起点，避免历史悬空工具永久阻止切波。
 */
export function activeToolWaveStart(messages: readonly ChatMessage[]): number {
  let waveStart = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]!.role
    if (role === 'thinking' || role === 'plan' || role === 'assistant') {
      waveStart = i + 1
      break
    }
  }
  let latestCompletedEnd: number | null = null
  let waveCallId: string | null = null
  let waveRunningStartTs: number | null = null
  let waveHasCoStartedCompleted = false
  for (let i = waveStart; i < messages.length; i += 1) {
    const message = messages[i]!
    if (message.role !== 'tool') continue
    const callId = message._callUsage?.callId ?? null
    const ts = typeof message.ts === 'number' && Number.isFinite(message.ts) ? message.ts : null
    const callChanged = waveCallId !== null && callId !== null && callId !== waveCallId
    const sameCall = waveCallId !== null && callId !== null && callId === waveCallId
    const isLateConcurrentSibling =
      !callChanged &&
      (sameCall ||
        (waveRunningStartTs !== null &&
          waveHasCoStartedCompleted &&
          latestCompletedEnd !== null &&
          ts !== null &&
          ts - latestCompletedEnd <= SAME_WAVE_COSTART_MS))
    const serialAfterCompleted =
      !sameCall &&
      latestCompletedEnd !== null &&
      ts !== null &&
      ts > latestCompletedEnd &&
      !isLateConcurrentSibling
    if (callChanged || serialAfterCompleted) {
      waveStart = i
      latestCompletedEnd = null
      waveCallId = callId
      waveRunningStartTs = null
      waveHasCoStartedCompleted = false
    } else if (callId !== null && waveCallId === null) {
      waveCallId = callId
    }
    if (toolStillRunning(message)) {
      if (ts !== null && (waveRunningStartTs === null || ts < waveRunningStartTs)) {
        waveRunningStartTs = ts
      }
    }
    const end = toolCompletedEnd(message)
    if (end !== null) {
      if (
        waveRunningStartTs !== null &&
        ts !== null &&
        Math.abs(ts - waveRunningStartTs) <= SAME_WAVE_COSTART_MS
      ) {
        waveHasCoStartedCompleted = true
      }
      latestCompletedEnd = latestCompletedEnd === null ? end : Math.max(latestCompletedEnd, end)
    }
  }
  return waveStart
}

/** 仅返回当前活跃执行波次内真正在运行的工具，避免历史悬空幽灵工具劫持标题或计时器。 */
export function activeRunningTools(messages: readonly ChatMessage[]): ChatMessage[] {
  const start = activeToolWaveStart(messages)
  const running: ChatMessage[] = []
  for (let i = start; i < messages.length; i += 1) {
    const message = messages[i]!
    if (toolStillRunning(message)) running.push(message)
  }
  return running
}

function ownEnd(message: ChatMessage, start: number): number | undefined {
  const completedAt = validTime(message.completedAt);
  if (completedAt !== undefined && completedAt >= start) return completedAt;
  if (message.role === "tool") {
    // Tapes written before completedAt was kept (OCV5-367): ts is when the card
    // appeared and durationMs starts once the input is complete, so this is a
    // lower bound — long input streaming lands on the next step. Taking the
    // next row's start instead would charge the next model call's wait to this
    // tool, which live timing never does.
    const durationMs = validTime(message.durationMs);
    if (durationMs !== undefined) return start + durationMs;
  }
  return undefined;
}

export function computeStepTimings(
  rows: readonly ChatMessage[],
  opts: { turnStartedAt?: number | null; turnEndedAt?: number | null; active: boolean },
): Map<string, StepTiming> {
  const out = new Map<string, StepTiming>()
  const starts = rows.map(rowStart)
  const firstStart = starts.find((start) => start !== undefined)
  if (firstStart === undefined) return out
  const turnStartedAt = validTime(opts.turnStartedAt)
  let boundary =
    turnStartedAt !== undefined &&
    turnStartedAt <= firstStart &&
    firstStart - turnStartedAt <= MAX_TURN_SPAN_MS
      ? turnStartedAt
      : firstStart
  const turnEndedAt = validTime(opts.turnEndedAt)
  const waveStart = activeToolWaveStart(rows)
  for (let i = 0; i < rows.length; i += 1) {
    const message = rows[i]!
    const start = starts[i]
    if (start === undefined) continue
    let nextStart: number | undefined
    for (let j = i + 1; j < rows.length && nextStart === undefined; j += 1) nextStart = starts[j]
    if (nextStart === undefined && turnEndedAt !== undefined && turnEndedAt >= start)
      nextStart = turnEndedAt
    // Only tools in the active execution wave can still be running. Earlier
    // dangling tools before a newer model step/wave must not tick forever or
    // freeze `boundary` and inflate the following step's duration.
    const running = i >= waveStart && toolStillRunning(message)
    const end = ownEnd(message, start) ?? (message.role === 'tool' || running ? undefined : nextStart)
    if (end === undefined) {
      if (opts.active && (running || (message.role !== 'tool' && nextStart === undefined))) {
        out.set(message.id, { runningSince: Math.min(boundary, start) })
      } else if (message.role === 'tool' && !running && nextStart !== undefined) {
        boundary = Math.max(boundary, nextStart)
      }
      continue
    }
    const ms = end > boundary ? end - boundary : Math.max(0, end - start)
    if (ms <= MAX_TURN_SPAN_MS) {
      // Keep the aggregate wall clock, but do not present model generation
      // before a tool as time spent executing it (#1234). Only the engine's
      // recorded duration proves execution; ts/completedAt may include input streaming.
      const executionMs = message.role === 'tool' && !running &&
        typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) &&
        message.durationMs >= 0 && message.durationMs <= ms
        ? message.durationMs : undefined
      out.set(message.id, { ms, ...(executionMs !== undefined ? { executionMs } : {}) })
    }
    boundary = Math.max(boundary, end)
  }
  return out
}

/** Several rows drawn as one step (a merged thinking group). */
export function combineStepTimings(
  timings: ReadonlyMap<string, StepTiming> | null,
  ids: readonly string[],
): StepTiming | undefined {
  if (!timings || ids.length === 0) return undefined
  if (ids.length === 1) return timings.get(ids[0]!)
  let total = 0
  for (const id of ids) {
    const timing = timings.get(id)
    if (!timing) return undefined
    if (timing.runningSince !== undefined) return { runningSince: timing.runningSince - total }
    total += timing.ms
  }
  return { ms: total }
}

export function stepTimingsSignature(timings: ReadonlyMap<string, StepTiming>): string {
  let sig = ''
  for (const [id, timing] of timings) sig += `${id}:${timing.ms ?? `r${timing.runningSince}`}:${timing.ms !== undefined ? timing.executionMs ?? '' : ''}|`
  return sig
}

/** 0.4 秒 · 12 秒 · 3 分 05 秒 · 1 小时 03 分 */
export function formatStepDuration(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < 10_000) {
    const seconds = (safe / 1000).toFixed(1)
    return seconds === '0.0' ? '<0.1 秒' : `${seconds} 秒`
  }
  const total = Math.floor(safe / 1000)
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes} 分 ${String(total % 60).padStart(2, '0')} 秒`
  return `${Math.floor(minutes / 60)} 小时 ${String(minutes % 60).padStart(2, '0')} 分`
}
