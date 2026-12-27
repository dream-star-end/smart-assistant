import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'

import { extractTurnFailureCode } from './contracts/dispatchFailureCode.js'
export { extractTurnFailureCode }
export {
  ALLOWED_TURN_FAILURE_CODES,
  NORMALIZED_TURN_FAILURE_CODE_RE,
  sanitizeStoredTurnFailureCode,
  type ExtractTurnFailureCodeOptions,
} from './contracts/dispatchFailureCode.js'

/**
 * Inspect `v3-master-retry.d/*.json` before `ackDurable` deletes the staged tape
 * entry so `resolveInboxTerminalAck(dispatchId, attemptNo, 'crashed')` backfills
 * the exact normalized `user_failure_code` even when invoked without inline error args.
 */
export async function readStagedDispatchFailureCode(
  dispatchId: string,
  attemptNo: number,
  retryDir = join(paths.home, 'v3-master-retry.d'),
): Promise<string | undefined> {
  let names: string[]
  try {
    names = await readdir(retryDir)
  } catch {
    return undefined
  }
  const jsonFiles = names.filter((n) => n.endsWith('.json') && !n.includes('.tmp-')).sort()
  for (let i = jsonFiles.length - 1; i >= 0; i -= 1) {
    try {
      const raw = await readFile(join(retryDir, jsonFiles[i]!), 'utf8')
      const parsed = JSON.parse(raw) as {
        payload?: {
          dispatchId?: unknown
          attemptNo?: unknown
          status?: unknown
          errorCode?: unknown
          errorDetail?: unknown
        }
      }
      const p = parsed?.payload
      if (!p || p.dispatchId !== dispatchId || p.attemptNo !== attemptNo) continue
      return extractTurnFailureCode(
        { errorCode: p.errorCode, errorDetail: p.errorDetail },
        { fallbackForCrash: p.status === 'crashed' },
      )
    } catch (err) {
      // Concurrent drain/rename race is harmless; keep scanning remaining staged entries.
      void err
    }
  }
  return undefined
}
