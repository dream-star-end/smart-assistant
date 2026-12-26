import type { Logger, LogContext } from './logger.js'
import { startUploadRetention, stopUploadRetention } from './uploadRetention.js'
import { runStartupUploadTmpCleanup } from './uploadTmpCleanup.js'

/** Boot cleanup is asynchronous and abortable. Only the retention scheduler
 * is long-lived; its own enablement policy is evaluated each time it starts. */
export const gatewayUploadMaintenance = {
  start(input: {
    uploadsDir: string
    includePerUserVolumes: boolean
    shouldAbort: () => boolean
    logger: () => Pick<Logger, 'info' | 'warn'>
  }): void {
    const { logger, uploadsDir, includePerUserVolumes, shouldAbort } = input
    const log = {
      info: (msg: string, ctx?: unknown) => logger().info(msg, ctx as LogContext | undefined),
      warn: (msg: string, ctx?: unknown, err?: unknown) => logger().warn(msg, ctx as LogContext | undefined, err),
    }
    void runStartupUploadTmpCleanup({ uploadsDir, includePerUserVolumes, shouldAbort, log }).catch((err) => {
      logger().warn('upload .tmp orphan cleanup background task failed', undefined, err)
    })
    try {
      startUploadRetention(log)
    } catch (err) {
      logger().warn('upload retention arm failed', undefined, err)
    }
  },

  stop(): void {
    try {
      stopUploadRetention()
    } catch {
      // Best effort; other shutdown steps must still run.
      return
    }
  },
}
