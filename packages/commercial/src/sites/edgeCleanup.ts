import { constants } from 'node:os'
import { rootLogger } from '../logging/logger.js'

type CleanupOperation =
  | 'site_data' | 'data_fd' | 'sqlite_stage' | 'sqlite_probe'
  | 'cgroup' | 'process_group' | 'child'
  | 'stdio' | 'realtime_client' | 'sse_end'

/** Keep teardown best-effort. Never include paths, site data or callback error text. */
export function warnEdgeCleanup(operation: CleanupOperation, err: unknown): void {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (operation === 'stdio' || operation === 'realtime_client' || operation === 'sse_end') {
    if (code === 'EPIPE' || code === 'ECONNRESET' || code === 'ERR_STREAM_DESTROYED' ||
        code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ERR_STREAM_WRITE_AFTER_END') return
  } else if (code === 'ENOENT' || code === 'ESRCH') {
    return
  }
  // Expose OS error categories only, never an arbitrary code set by a callback.
  rootLogger.warn('sites_edge_cleanup_failed', {
    operation,
    code: typeof code === 'string' && Object.hasOwn(constants.errno, code) ? code : 'OTHER',
  })
}
