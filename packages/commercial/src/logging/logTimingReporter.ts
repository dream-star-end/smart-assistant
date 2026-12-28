/** Commercial and egress use the same process window as an embedded gateway. */
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { acquireLogTimingWindow, type LogTimingLogger, reportLogTiming } from '@openclaude/protocol/logTimingWindow'

export { type LogTimingLogger, reportLogTiming }

export function startLogTimingReporter(log: LogTimingLogger): () => void {
  return acquireLogTimingWindow(log, monitorEventLoopDelay)
}
