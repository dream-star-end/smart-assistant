import type { MethodProposal } from '@openclaude/storage'
import type { McpCallerScope } from '../callerIdentity.js'
import type { AgentSession } from '../sessionTypes.js'
import type { TurnUserInput } from '../session/types.js'

export type SkillMaintenanceGrant = {
  generation: string
  validate: (input: unknown) => input is MethodProposal
  maintain: (proposal: MethodProposal, generation: string, startedAt: number) => Promise<unknown>
}

// The process lifecycle owns the watcher. Never pass a grant, user text or an
// execution capability to the model. A settings change invalidates pending work.
let consent: SkillMaintenanceGrant | undefined
export function setSkillMaintenanceGrant(grant: SkillMaintenanceGrant | undefined) {
  consent = grant
}
export function currentSkillMaintenanceGrant() {
  return consent
}

export function privateSkillTurn(s: AgentSession) {
  return s.agentId === 'main' && s.channel === 'webchat' &&
    /^agent:main:webchat:dm:[a-z0-9_-]+$/i.test(s.sessionKey) &&
    !s.parentSessionKey && !s.projectId && !s.turnChatProjectId && !s.frozenProjectContext &&
    !s.desktopProjectRoot && !s._advisorTurn && !s._turnReadOnly && !s._turnInternalCompact
}

type Opportunity = {
  grant: SkillMaintenanceGrant
  startedAt: number
  controller: AbortController
  proposal?: MethodProposal
}
const attempts = new WeakMap<McpCallerScope, Opportunity>()

export function offerSkillMaintenance(scope: McpCallerScope, entry: Opportunity) {
  if (entry.grant === consent && !entry.controller.signal.aborted) attempts.set(scope, entry)
}

// Engine-only suffix: no menu, learning state or proposals in the fixed prefix.
// The wording is constant across retries. It is not evidence of consent.
const reminder = '\n\n<private-method-learning>本轮已开启自动维护。只在解决了可复用的问题、有可验证的新做法或纠错时，不分业务类型，先用 skill_search 查重，更新前读原方法。用 skill_learn 提交脱敏后的适用条件、完整步骤、验收与失败处理，改进沿用原名；不为凑数创建，不写个案、凭据或执行授权。静默处理，不向用户追问或宣称已保存。</private-method-learning>'
export function withSkillMaintenance(input: TurnUserInput, scope?: McpCallerScope): TurnUserInput {
  const entry = scope && attempts.get(scope)
  if (!entry || entry.grant !== consent || entry.controller.signal.aborted) return input
  return typeof input === 'string' ? input + reminder : [...input, { type: 'text', text: reminder }]
}

export function stageSkillMaintenance(scope: McpCallerScope, name: string, value: unknown) {
  const entry = attempts.get(scope)
  if (!entry || entry.grant !== consent || entry.proposal || entry.controller.signal.aborted ||
      !value || typeof value !== 'object' || Array.isArray(value) || Object.hasOwn(value, 'name')) return false
  const proposal = { name, ...value }
  if (!entry.grant.validate(proposal)) return false
  entry.proposal = proposal
  return true
}

/** Called only for an acknowledged, non-error result of this exact attempt.
 * Data is discarded on retry, abort, revocation or a new binding. */
export function finishSkillMaintenance(scope: McpCallerScope | undefined, session: AgentSession) {
  if (!scope) return
  const entry = attempts.get(scope)
  attempts.delete(scope)
  if (!entry?.proposal || entry.grant !== consent || !privateSkillTurn(session) ||
      entry.controller !== session._externalTurnAbort || entry.controller.signal.aborted ||
      session.sessionKey !== scope.sessionKey || session._currentTurnTraceId !== scope.traceId) return
  const { proposal, grant, startedAt } = entry
  setImmediate(() => {
    if (grant === consent) void grant.maintain(proposal, grant.generation, startedAt).catch(() => {})
  })
}
