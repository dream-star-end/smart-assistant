import { isAllowedDelegateModel, isCodexManagedProbeModel } from '@openclaude/protocol'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import { resolveMemberDelegationsPerTurn, type DelegateRuntimeHost } from '../delegateRuntime.js'
import { nativeRuns } from '../nativeRuns.js'
import { observeNativeDelegation } from './nativeDelegation.js'

type Fields = Record<string, unknown>
export const CODEX_CONTROL_CLI = '0.177.3'
const systemPath = '/etc/codex/requirements.toml'

// Only delegation can start or wake another worker. Execution permissions,
// tool approvals and sandbox inheritance stay entirely with Codex.
const delegationMatcher = '^collaboration(spawn_agent|followup_task|send_message)$'

/** Check the app-server's effective requirements AND its loaded hooks, not the
 * TOML text. In 0.177.3 on_failure is silently ignored. A failing command
 * without onFailure:block will let the native tool run. */
export function managedSpawnVerified(version: string, command: string, cwd: string,
                                     requirements: unknown, listing: unknown): boolean {
  if (version !== CODEX_CONTROL_CLI || !command || !cwd) return false
  const raw = (requirements as { hooks?: { PreToolUse?: unknown } })?.hooks?.PreToolUse
  if (!Array.isArray(raw) || raw.length !== 1 || raw[0]?.matcher !== delegationMatcher ||
      !Array.isArray(raw[0].hooks) || raw[0].hooks.length !== 1) return false
  const rule = raw[0].hooks[0]
  if (rule?.type !== 'command' || rule.command !== command || rule.async !== false ||
      rule.onFailure !== 'block' || rule.timeoutSec !== 3) return false
  const data = (listing as { data?: unknown })?.data
  if (!Array.isArray(data) || data.length !== 1 || data[0]?.cwd !== cwd || !Array.isArray(data[0].hooks)) return false
  const loaded = data[0].hooks.filter((h: Fields) => h?.eventName === 'preToolUse' &&
    h.matcher === delegationMatcher && h.command === command)
  const h = loaded[0]
  return loaded.length === 1 && h.enabled === true && h.isManaged === true && h.source === 'system' &&
    h.trustStatus === 'managed' && h.sourcePath === systemPath && h.async === false &&
    h.timeoutSec === 3 && h.handlerType === 'command' && h.command === command
}

type Scope = {
  /** Pin the root identity returned by thread/start, not its permission profile. */
  started: { thread: { id: string; parentThreadId: string | null; cliVersion: string; model: string; cwd: string }
    model: string; cwd: string }
  thread: string; turn: string; cwd: string; command: string; version: string
  requirements: unknown; listing: unknown
  /** Gateway-owned live grant for a single explicitly selected isolated turn.
   * Never supplied by the model, a hook payload, or the public effort field. */
  authorized: () => boolean
}

function spawnCall(p: Fields): p is Fields & { tool_use_id: string } {
  if (p.hook_event_name !== 'PreToolUse' || p.tool_name !== 'collaborationspawn_agent' ||
      typeof p.tool_use_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(p.tool_use_id) ||
      'agent_id' in p || 'agent_type' in p) return false
  const a = p.tool_input as Fields
  // No role/model, instructions, forked context, execution target or extensions.
  return !!a && typeof a === 'object' && !Array.isArray(a) && a.fork_turns === 'none' &&
    typeof a.task_name === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(a.task_name) &&
    typeof a.message === 'string' && !!a.message.trim() &&
    Object.keys(a).every(k => k === 'task_name' || k === 'message' || k === 'fork_turns')
}

/** Only for a private per-process managed hook channel. No HTTP route or
 * fallback. This is not a capability grant and does not enable Ultra. */
export function bindCodexManagedAdmission(host: DelegateRuntimeHost, parent: string, scope: Scope) {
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
