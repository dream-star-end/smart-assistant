import type { CodexNotificationHost } from './codexAppServerNotifications.js'
import { asRecord } from './codexAppServerProtocol.js'

/** Never infer liveness from tool arguments or a pending count. Bind the native
 * start to this process's projected MCP server timeout and to this attempt's
 * completer. Reset, exit, retry and turn completion all drop the completer. */
export function trackCodexMcpWait(
  host: CodexNotificationHost,
  method: 'item/started' | 'item/completed',
  p: Record<string, unknown>,
): 'ignore' | undefined {
  const item = asRecord(p.item)
  if (item.type !== 'mcpToolCall') return
  const turn = host.currentTurnCompleter
  if (!turn || !host.threadId || !host.activeTurnId || host.opts.remote) return
  if (typeof p.threadId === 'string' && p.threadId !== host.threadId) return 'ignore'
  if (p.threadId !== host.threadId || p.turnId !== host.activeTurnId) return

  const { id, server, tool, status } = item
  if (typeof id !== 'string' || !id.trim()) return
  if (method === 'item/completed') {
    turn.mcpDeadlines?.delete(id)
    return
  }
  if (host.emittedToolUseIds.has(id) || host.emittedToolResultIds.has(id)) return 'ignore'
  if (typeof server !== 'string' || typeof tool !== 'string' || !tool.trim() ||
      (status !== undefined && status !== 'inProgress')) return
  const timeout = host.spawnedMcpTimeoutsMs?.get(server)
  if (timeout === undefined || !Number.isSafeInteger(timeout) || timeout <= 0) return

  // Some app-server versions omit the timestamp. Receipt is the latest
  // acceptable start; a future timestamp cannot buy additional time.
  const now = Date.now()
  const start = p.startedAtMs ?? item.startedAtMs ?? now
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start <= 0) return
  const until = Math.min(start, now) + timeout
  if (!Number.isSafeInteger(until)) return
  turn.mcpDeadlines ??= new Map()
  turn.mcpDeadlines.set(id, until)
}
