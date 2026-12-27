import { isAllowedDelegateModel, isCodexManagedProbeModel } from '@openclaude/protocol'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../contracts/engineCollaboration.js'
import { resolveMemberDelegationsPerTurn } from '../gatewayRuntimeSettings.js'
import type { DelegateRuntimeHost } from '../delegate/runtimeTypes.js'
import { createLogger } from '../logger.js'
import { nativeRuns } from './nativeRuns.js'
import { observeNativeDelegation } from './nativeDelegation.js'
import { spawnCall } from './codexManagedWire.js'

type Fields = Record<string, unknown>
export const CODEX_CONTROL_CLI = '0.180.0'
const log = createLogger({ module: 'codexManagedAdmission' })

// Stable releases >= 0.177.3. Build metadata does not affect precedence.
function supportsManagedHooks(version: string): boolean {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return [major, minor, patch].every(Number.isSafeInteger) &&
    (major > 0 || minor > 177 || (minor === 177 && patch >= 3))
}

const systemPath = '/etc/codex/requirements.toml'

// Only delegation can start or wake another worker. Execution permissions,
// tool approvals and sandbox inheritance stay entirely with Codex.
const delegationMatcher = '^collaboration(spawn_agent|followup_task|send_message)$'

/** Check the app-server's effective requirements AND its loaded hooks, not the
 * TOML text. In 0.177.3+ on_failure is silently ignored. A failing command
 * without onFailure:block will let the native tool run. */
export function managedSpawnVerified(version: string, command: string, cwd: string,
                                     requirements: unknown, listing: unknown): boolean {
  const reject = (reason: string): false => {
    log.warn('codex managed hook verification failed', { reason })
    return false
  }
  if (!supportsManagedHooks(version)) return reject('requires stable CLI >= 0.177.3')
  if (!command || !cwd) return reject('missing command or working directory')
  const raw = (requirements as { hooks?: { PreToolUse?: unknown } })?.hooks?.PreToolUse
  if (!Array.isArray(raw)) return reject('missing PreToolUse requirements')
  const rules = raw.flatMap(group =>
    group?.matcher === delegationMatcher && Array.isArray(group.hooks)
      ? group.hooks.filter((rule: Fields) => rule?.command === command) : [])
  if (rules.length !== 1) return reject('missing or duplicate delegation rule')
  const rule = rules[0]
  if (rule.type !== 'command' || rule.async !== false || rule.onFailure !== 'block' || rule.timeoutSec !== 3) {
    return reject('delegation rule must be synchronous and fail closed with a 3s timeout')
  }
  const data = (listing as { data?: unknown })?.data
  if (!Array.isArray(data)) return reject('missing loaded hooks')
  const loaded = data.flatMap(entry => entry?.cwd === cwd && Array.isArray(entry.hooks)
    ? entry.hooks.filter((h: Fields) => h?.eventName === 'preToolUse' &&
      h.matcher === delegationMatcher && h.command === command) : [])
  if (loaded.length !== 1) return reject('missing or duplicate loaded delegation hook for cwd')
  const h = loaded[0]
  if (h.enabled !== true || h.isManaged !== true || h.source !== 'system' ||
      h.trustStatus !== 'managed' || h.sourcePath !== systemPath || h.async !== false ||
      h.timeoutSec !== 3 || h.handlerType !== 'command') return reject('untrusted or inactive delegation hook')
  return true
}

export type CodexManagedScope = {
  /** Pin the root identity returned by thread/start, not its permission profile. */
  started: { thread: { id: string; parentThreadId: string | null; cliVersion: string; model: string; cwd: string }
    model: string; cwd: string }
  thread: string; turn: string; cwd: string; command: string; version: string
  requirements: unknown; listing: unknown
  /** Gateway-owned live grant for a single explicitly selected isolated turn.
   * Never supplied by the model, a hook payload, or the public effort field. */
  authorized: () => boolean
}

/** Only for a private per-process managed hook channel. No HTTP route or
 * fallback. This is not a capability grant and does not enable Ultra. */
export function bindCodexManagedAdmission(host: DelegateRuntimeHost, parent: string, scope: CodexManagedScope) {
  const { thread, turn, cwd, command, version, requirements, listing, authorized } = scope
  const root = scope.started?.thread
  if (!root || root.id !== thread || root.parentThreadId !== null || root.cliVersion !== version ||
      root.cwd !== cwd || scope.started.cwd !== cwd || root.model !== scope.started.model) return
  const session = host.sessions.getByKey(parent)
  const owner = session?.userId
  const runner = session?.runner
  const model = runner?.model
  const mode = session?._collabModeTurn
  const key = session?._currentTurnKey
  const message = session?._runningClientMessageId
  const agent = session?.agentId
  if (!observeNativeDelegation() || !thread || !turn || !owner || !key || !message ||
      !managedSpawnVerified(version, command, cwd, requirements, listing) ||
      !session || session.sessionKey !== parent || !runner ||
      !isTopLevelInteractiveSessionKey(parent) || !isTopLevelCollabAgent(agent) ||
      (mode !== 'team' && mode !== 'swarm') ||
      !isCodexManagedProbeModel(model) || !isAllowedDelegateModel(model) ||
      root.model !== model) return
  const names = new Set<string>()
  return (p: Fields): boolean => {
    try {
      const guard = host._memberDelegateGuard
      if (!spawnCall(p) || p.session_id !== thread || p.turn_id !== turn || p.model !== model ||
          p.cwd !== cwd || !observeNativeDelegation() || authorized() !== true ||
          host._shuttingDown || session !== host.sessions.getByKey(parent) || session.userId !== owner ||
          session._currentTurnKey !== key || session._runningClientMessageId !== message ||
          session.agentId !== agent || session.sessionKey !== parent || session.parentSessionKey ||
          session._turnReadOnly || session._advisorTurn || session._collabModeTurn !== mode ||
          session.runner !== runner || runner.engineId !== 'codex' || runner.model !== model ||
          runner.executionBackend || !isAllowedDelegateModel(model) || !guard ||
          nativeRuns.stopSignal(parent)?.aborted) return false
      const name = (p.tool_input as { task_name: string }).task_name
      if (names.has(name)) return false
      const ok = nativeRuns.reserve(parent, key, message, 'codex', p.tool_use_id, () => {
        const spent = nativeRuns.capacity(parent).spent
        return spent < 2 && !host._checkDelegateResourceGate({ parentBucketKey: parent }) &&
          guard.countFor(parent) + spent < resolveMemberDelegationsPerTurn()
      })
      if (ok) names.add(name)
      return ok
    } catch { return false }
  }
}
