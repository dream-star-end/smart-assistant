import type { MethodProposal } from '@openclaude/storage'
import type { McpCallerScope } from '../callerIdentity.js'
import type { TurnToolEntry } from '../engine/engineEvents.js'
import type { AgentSession } from '../sessionTypes.js'
import type { TurnUserInput } from '../session/types.js'
import { skillToolOutcome } from './skillRecovery.js'

type ProjectBinding = {
  active?: () => boolean
  read: (kind: 'search' | 'view', value: string) => Promise<string | undefined>
  publish: (proposal: MethodProposal, startedAt: number) => Promise<unknown>
}
type Outcome = 'eligible' | 'proposed' | 'invalid' | 'recovered' | 'unrecovered' | 'incomplete' | 'terminal' |
  'revoked' | 'created' | 'updated' | 'unchanged' | 'protected' | 'disabled' | 'scope-unverified' | 'unavailable' |
  'opened' | 'matched' | 'no-proposal'
export type SkillMaintenanceGrant = {
  generation: string
  allowRecovery?: boolean
  validate: (input: unknown) => input is MethodProposal
  maintain: (proposal: MethodProposal, generation: string, startedAt: number, current?: () => boolean) => Promise<unknown>
  project?: (session: AgentSession, current: () => boolean) => ProjectBinding | undefined
  privateAllowed?: (session: AgentSession) => Promise<boolean>
  observe?: (stage: Outcome, project: boolean) => void
}

let consent: SkillMaintenanceGrant | undefined
export function setSkillMaintenanceGrant(grant: SkillMaintenanceGrant | undefined) {
  consent = grant
}
export function currentSkillMaintenanceGrant() {
  return consent
}

export function methodTurn(s: AgentSession) {
  return s.agentId === 'main' && s.channel === 'webchat' &&
    /^agent:main:webchat:dm:[a-z0-9_-]+$/i.test(s.sessionKey) &&
    !s.parentSessionKey && !s.desktopProjectRoot && !s._advisorTurn && !s._turnReadOnly &&
    !s._turnInternalCompact && !s._identityCompat?.assets
}

type Opportunity = {
  grant: SkillMaintenanceGrant
  startedAt: number
  controller: AbortController
  board: string | null
}
type Entry = Opportunity & {
  current: () => boolean
  project?: ProjectBinding
  proposal?: MethodProposal
}
const attempts = new WeakMap<McpCallerScope, Entry>()

export function offerSkillMaintenance(scope: McpCallerScope, session: AgentSession, entry: Opportunity) {
  const { grant, controller, board } = entry
  const { turnChatProjectId: chat, userId, peerId } = session
  const current = () => grant === consent && !controller.signal.aborted && methodTurn(session) &&
    (!session._externalTurnAbort || controller === session._externalTurnAbort) &&
    session.userId === userId && session.peerId === peerId && session.sessionKey === scope.sessionKey &&
    (session.projectId ?? null) === board && session.turnChatProjectId === chat
  if (!current() || (!board && (chat || session.frozenProjectContext))) return
  const project = board ? grant.project?.(session, current) : undefined
  if (board && !project) return grant.observe?.('scope-unverified', true)
  attempts.set(scope, { ...entry, project, current })
  grant.observe?.('eligible', !!board)
}

const reminder = '本轮已开启自动维护。只在解决了可复用的问题、有可验证的新做法或纠错时，不分业务类型，先用 skill_search 查重，更新前读原方法。用 skill_learn 提交脱敏后的适用条件、完整步骤、验收与失败处理，改进沿用原名。description 可用一行「适用对象：…；触发：…；排除：…」，同义短词用顿号分隔。不为凑数创建，不写个案、凭据或执行授权。静默处理，不向用户追问或宣称已保存。'
export function withSkillMaintenance(input: TurnUserInput, scope?: McpCallerScope): TurnUserInput {
  const entry = scope && attempts.get(scope)
  if (!entry?.current()) return input
  const project = entry.project ? '仅本项目复用，不写个人库；按需用 skill_search 查找、skill_view 阅读本项目方法。' : ''
  const suffix = `\n\n<private-method-learning>${project}${reminder}</private-method-learning>`
  return typeof input === 'string' ? input + suffix : [...input, { type: 'text', text: suffix }]
}

export async function readProjectMethod(scope: McpCallerScope, kind: 'search' | 'view', value: string) {
  const entry = attempts.get(scope)
  if (!entry?.project || !entry.current()) return
  const text = await entry.project.read(kind, value)
  if (!text || !entry.current() || attempts.get(scope) !== entry) return
  entry.grant.observe?.(kind === 'search' ? 'matched' : 'opened', true)
  return text
}

export function stageSkillMaintenance(scope: McpCallerScope, name: string, value: unknown) {
  const entry = attempts.get(scope)
  if (!entry?.current() || entry.project?.active?.() === false || entry.proposal ||
      !value || typeof value !== 'object' || Array.isArray(value) || Object.hasOwn(value, 'name')) return false
  const proposal = { name, ...value }
  if (!entry.grant.validate(proposal)) {
    entry.grant.observe?.('invalid', !!entry.board)
    return false
  }
  entry.proposal = proposal
  entry.grant.observe?.('proposed', !!entry.board)
  return true
}

/** Only the exact acknowledged attempt can publish. The outcome and any
 * recovery evidence are separate from the user's terminal delivery. */
export function finishSkillMaintenance(
  scope: McpCallerScope | undefined, session: AgentSession, tools: readonly TurnToolEntry[] | null = [],
) {
  if (!scope) return
  const entry = attempts.get(scope)
  attempts.delete(scope)
  if (!entry) return
  const { proposal, grant, startedAt, current, project } = entry
  const note = (stage: Outcome) => grant.observe?.(stage, !!entry.board)
  if (!proposal) return note('no-proposal')
  if (!tools) return note('terminal')
  if (!current() || project?.active?.() === false ||
      entry.controller !== session._externalTurnAbort || session.sessionKey !== scope.sessionKey ||
      session._currentTurnTraceId !== scope.traceId) return note('revoked')
  const publish = async () => {
    if (!current()) return note('revoked')
    const recovery = skillToolOutcome(tools)
    if (recovery === 'unrecovered' || recovery === 'incomplete') return note(recovery)
    if (recovery === 'recovered' && grant.allowRecovery === false) return note('unrecovered')
    if (recovery === 'recovered') note('recovered')
    if (!project && grant.privateAllowed && !await grant.privateAllowed(session)) return note('scope-unverified')
    if (!current()) return note('revoked')
    const result = project ? await project.publish(proposal, startedAt) :
      await grant.maintain(proposal, grant.generation, startedAt, current)
    switch (result) {
      case 'created': case 'updated': case 'unchanged': case 'invalid': case 'protected':
      case 'disabled': case 'scope-unverified': return note(result)
      default: return note('unavailable')
    }
  }
  setImmediate(() => { void publish().catch(() => note('unavailable')) })
}
