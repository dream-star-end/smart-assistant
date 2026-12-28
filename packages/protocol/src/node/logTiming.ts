/** Node-only public adapter. The shared timing window never imports Node built-ins. */
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { acquireLogTimingWindow, type LogTimingLogger, reportLogTiming } from '../nodeLogTiming.js'

export { type LogTimingLogger, reportLogTiming }

export function startLogTimingReporter(log: LogTimingLogger): () => void {
  return acquireLogTimingWindow(log, monitorEventLoopDelay)
}
