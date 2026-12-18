import { codexTransportModelId, parsePersistentLimits, type ServiceTier } from '@openclaude/protocol'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'
import { asRecord } from './codexAppServerProtocol.js'
import { managedProcessFor } from './codexManagedTurn.js'
import type { CodexTurnExecutionHost } from './codexTurnExecution.js'
import { isPersistentTurn } from './engineAdapter.js'
import { supportsLocalPersistent } from './nativeAdmission.js'

const UNAVAILABLE = 'CODEX_PERSISTENT_UNAVAILABLE: 当前 Codex 未声明支持持续模式，本轮未启动。'

/** Validate the actual runner, not just the original inbound frame. */
export function assertPersistentContext(host: CodexTurnExecutionHost, tier: ServiceTier | null): void {
  const { opts, currentCollabAgentPolicy: policy } = host
  if (host.platformGoal?.status === 'active') {
    throw new Error('请先暂停或清除当前目标，再使用持续模式。')
  }
  if (!isPersistentTurn(policy) || !parsePersistentLimits(policy.limits) ||
      !supportsLocalPersistent(opts.model) || tier != null || host.conversationMode !== 'default' ||
      host.advisorReadOnly || opts.remote || opts.hermeticNoTools || opts.structuredOutputSchema ||
      (opts.delegationDepth ?? 0) !== 0 || managedProcessFor(host) ||
      !isTopLevelInteractiveSessionKey(opts.sessionKey) || !isTopLevelCollabAgent(opts.agentId) ||
      isRegisteredAssistantOrchestrator(opts.sessionKey)) {
    throw new Error('持续模式仅适用于标准速度的本地 Astra 主对话，请检查模型、模式和预算。')
  }
}

/** Check every attempt on the attached app-server. 400K/1M share the base
 * transport slug; a hidden, conflicting or incomplete catalog is not a grant. */
export async function verifyPersistentCatalog(host: CodexTurnExecutionHost, signal: AbortSignal): Promise<void> {
  const model = codexTransportModelId(host.opts.model)
  if (!model) throw new Error(UNAVAILABLE)
  const check = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const seen = new Set<string>()
  let cursor: string | undefined
  let found = false
  for (let page = 0; page < 10; page++) {
    const result = asRecord(await host.sendRequest('model/list', { limit: 100, includeHidden: true, cursor }, check)
      .catch(err => {
        if (check.aborted && !signal.aborted) {
          throw new Error('CODEX_PERSISTENT_UNAVAILABLE: 核验持续模式支持情况超时，本轮未启动。')
        }
        throw err
      }))
    if (check.aborted || !Array.isArray(result.data)) break
    for (const entry of result.data) {
      const row = asRecord(entry)
      if (row.id !== model && row.model !== model) continue
      if (found || row.id !== model || row.model !== model || row.hidden !== false ||
          !Array.isArray(row.supportedReasoningEfforts) ||
          !row.supportedReasoningEfforts.some(option => asRecord(option).reasoningEffort === 'persistent')) {
        throw new Error(UNAVAILABLE)
      }
      found = true
    }
    const next = result.nextCursor
    if (next == null && found) return
    if (typeof next !== 'string' || !next || seen.has(next)) break
    seen.add(next)
    cursor = next
  }
  throw new Error(UNAVAILABLE)
}

/** Codex 0.177.3 selects native timers and persistence from this effort.
 * collaborationMode takes precedence. No CLI feature, agent or permission
 * change, no persisted runner default and no hand-written Responses payload. */
export function persistentTurnParams(params: Record<string, unknown>, model: string | undefined) {
  const mode = asRecord(params.collaborationMode)
  const settings = asRecord(mode.settings)
  if (mode.mode !== 'default' || params.serviceTierForTurn !== 'default' ||
      !model || params.model !== codexTransportModelId(model) || settings.model !== params.model) {
    throw new Error('CODEX_PERSISTENT_TURN_MISMATCH')
  }
  return { ...params, effort: 'persistent', collaborationMode: {
    ...mode, settings: { ...settings, reasoning_effort: 'persistent' },
  } }
}
