/**
 * Skill/eval route IO helpers and HTTP JSON body reader extracted from server.ts (OCV5-928).
 * Pure `gateway-interface` module: zero container-scoped value imports.
 */
import type { IncomingMessage } from 'node:http'
import { syncMarketplaceHub } from '@openclaude/storage'
import type { AgentRoutesIo } from './agents.js'
import type { GatewayRouteBuilderHost as Gateway } from '../contracts/gatewayHostPort.js'

export async function syncMarketplaceHubSafe(timeoutMs = 4000): Promise<void> {
  try {
    await syncMarketplaceHub({ timeoutMs })
  } catch (err) {
    // Fail-soft: management reads must still work if marketplace sync is unavailable.
    void err
  }
}

export async function readJsonBodySafe<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const raw = Buffer.concat(chunks).toString('utf-8')
  if (!raw) return {} as T
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new Error('invalid json body')
  }
}

export function buildAgentRoutesIo(
  gw: Gateway,
  overrides: Pick<AgentRoutesIo, 'handleMemoryFile'>,
): AgentRoutesIo {
  return {
    _handleReleaseJobStatus: (...args) => gw._handleReleaseJobStatus(...args),
    _handleSkillEvalGenStart: (...args) => gw._handleSkillEvalGenStart(...args),
    _handleSkillEvalGenStatus: (...args) => gw._handleSkillEvalGenStatus(...args),
    _handleSkillEvalRunStatus: (...args) => gw._handleSkillEvalRunStatus(...args),
    _handleSkillEvalStart: (...args) => gw._handleSkillEvalStart(...args),
    _handleSkillEvalsFile: (...args) => gw._handleSkillEvalsFile(...args),
    _handleSkillTrainComment: (...args) => gw._handleSkillTrainComment(...args),
    _handleSkillTrainDraftItem: (...args) => gw._handleSkillTrainDraftItem(...args),
    _handleSkillTrainDrafts: (...args) => gw._handleSkillTrainDrafts(...args),
    _handleSkillTrainList: (...args) => gw._handleSkillTrainList(...args),
    _handleSkillTrainMerge: (...args) => gw._handleSkillTrainMerge(...args),
    _handleSkillTrainRun: (...args) => gw._handleSkillTrainRun(...args),
    _handleSkillTrainStart: (...args) => gw._handleSkillTrainStart(...args),
    _handleUserSkillFiles: (...args) => gw._handleUserSkillFiles(...args),
    _handleUserSkillHistory: (...args) => gw._handleUserSkillHistory(...args),
    _handleUserSkillRestore: (...args) => gw._handleUserSkillRestore(...args),
    handleAgentItem: (...args) => gw.handleAgentItem(...args),
    handleAgentMessage: (...args) => gw.handleAgentMessage(...args),
    handleAgentsCollection: (...args) => gw.handleAgentsCollection(...args),
    handleAutoDreamOptimizer: (...args) => gw.handleAutoDreamOptimizer(...args),
    handleAutoDreamOptimizerCancel: (...args) => gw.handleAutoDreamOptimizerCancel(...args),
    handleAutoDreamOptimizerProposal: (...args) => gw.handleAutoDreamOptimizerProposal(...args),
    handleAutoDreamReport: (...args) => gw.handleAutoDreamReport(...args),
    handleCollaborationConfig: (...args) => gw.handleCollaborationConfig(...args),
    handleConsultAdvisor: (...args) => gw.handleConsultAdvisor(...args),
    handleDelegateTask: (...args) => gw.handleDelegateTask(...args),
    handleDelegateWait: (...args) => gw.handleDelegateWait(...args),
    handleEngineAskUser: (...args) => gw.handleEngineAskUser(...args),
    handleMemory: (...args) => gw.handleMemory(...args),
    handleLiveBrowserAction: (...args) => gw.handleLiveBrowserAction(...args),
    handleLiveBrowserLive: (...args) => gw.handleLiveBrowserLive(...args),
    handleMemoryFile: overrides.handleMemoryFile,
    handleMemoryUsage: (...args) => gw.handleMemoryUsage(...args),
    handleMemoryContext: (...args) => gw.handleMemoryContext(...args),
    handlePersona: (...args) => gw.handlePersona(...args),
    handleSkillItem: (...args) => gw.handleSkillItem(...args),
    handleSkillsList: (...args) => gw.handleSkillsList(...args),
    handleUserSkillItem: (...args) => gw.handleUserSkillItem(...args),
    handleUserSkillsList: (...args) => gw.handleUserSkillsList(...args),
    sendInternalError: (...args) => gw.sendInternalError(...args),
  }
}
