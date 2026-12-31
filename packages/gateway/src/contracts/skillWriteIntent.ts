import {
  currentSkillMaintenanceGrant, offerSkillMaintenance, methodTurn,
  stageSkillMaintenance, readProjectMethod, type SkillMaintenanceGrant,
} from './skillMaintenance.js'
import type { McpCallerScope } from '../callerIdentity.js'
import type { ExtendedInboundMessage } from '../inbound/types.js'
import type { AgentSession } from '../sessionTypes.js'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from './engineCollaboration.js'
import { userSentTurnFrames } from './routeWireFrames.js'

type Intent = {
  name: string | null
  operations: ReadonlySet<'create' | 'update' | 'delete'>
  clientMessageId: string
  frame: ExtendedInboundMessage
  auto?: { board: string | null; grant: SkillMaintenanceGrant; startedAt: number; controller: AbortController }
  attempt?: { scope: McpCallerScope; current: () => boolean }
}

const MAX_SKILL_INTENT_TEXT_CHARS = 8_000 // limit-registered: gateway.skill_write_intent.max_text_chars

// The logical-turn controller is assigned under session.lock, never while queued.
// Neither the prompt nor the reusable MCP connection carries a write grant.
const intents = new WeakMap<AbortController, Intent>()
const spent = new WeakSet<ExtendedInboundMessage>()

function directText(frame: ExtendedInboundMessage, clientMessageId: string) {
  const { text, displayText, recovery } = frame.content
  const isWebchat = frame.channel === 'webchat'
  if (!userSentTurnFrames.has(frame) || frame.peer.kind !== 'dm' ||
      (isWebchat ? !/^(?:webh?|prompt-queue):/.test(frame.idempotencyKey) : /^(?:cron:|sta-cb-|lsc-)/.test(frame.idempotencyKey)) ||
      frame.clientMessageId !== clientMessageId || /^(?:sta-cb-|lsc-|cron-)/.test(clientMessageId) ||
      frame._syntheticBarrierOwner !== undefined || frame._onSyntheticQueued !== undefined ||
      recovery || frame.roundtableHandoff ||
      typeof text !== 'string' || text.length > MAX_SKILL_INTENT_TEXT_CHARS ||
      (displayText != null && displayText !== text)) return
  return text.trim()
}

const NON_INSTRUCTION_RE = /^(?:[“"「]|分析[：:]|建议|如果|假如|假设|不许|不要|别|禁止|切勿|先不|暂不)|(?:[?？]|吗[。！!]?)$|(?:^|[，,。；;\s])(?:不许|不要|禁止|切勿|先不|暂不|如果|假如)(?:保存|新建|创建|更新|修改|删除|移除)/u
const EXPLICIT_SLUG_RE = /(?:个人)?(?:技能|skill)[ ：:]+([a-z0-9][a-z0-9-]{0,63})(?=[\s。！!,，；;]|$)/iu
const CREATE_VERB_RE = /保存|存为|存成|沉淀|新建|创建|生成|写一个|做成|建一个|封装成|\b(?:save|create)\b/iu
const UPDATE_VERB_RE = /更新|修改|补充|改一下|完善|调整|重写|\b(?:update|edit)\b/iu
const DELETE_VERB_RE = /删除|删掉|移除|退役|卸载|\b(?:delete|remove)\b/iu
const SKILL_NOUN_RE = /技能|\bskill\b/iu

function directCommand(frame: ExtendedInboundMessage, clientMessageId: string): Intent | undefined {
  const text = directText(frame, clientMessageId)
  if (!text) return
  // Never authorize project-skill mutations via the personal skill write path.
  if (/项目技能|\bproject\s+skill\b/iu.test(text)) return
  if (NON_INSTRUCTION_RE.test(text)) return
  // Reject suspicious multi-line destructive piggyback (e.g. "保存技能 x\n删除所有").
  if (/\n/.test(text) && /删除所有|delete\s+all/iu.test(text)) return

  // Slash /learn explicitly asks to create or update a reusable personal skill.
  if (/^\/learn(?:\s|$)/i.test(text)) {
    const slugMatch = EXPLICIT_SLUG_RE.exec(text)
    return {
      name: slugMatch ? slugMatch[1]!.toLowerCase() : null,
      operations: new Set(['create', 'update']),
      clientMessageId,
      frame,
    }
  }

  if (!SKILL_NOUN_RE.test(text)) return
  const slugMatch = EXPLICIT_SLUG_RE.exec(text)
  const slug = slugMatch ? slugMatch[1]!.toLowerCase() : null
  const hasDelete = DELETE_VERB_RE.test(text)
  const hasUpdate = UPDATE_VERB_RE.test(text)
  const hasCreate = CREATE_VERB_RE.test(text)

  if (hasDelete && !hasCreate && !hasUpdate) {
    // Bare "删除个人技能" without naming which skill or describing a target stays blocked.
    if (!slug && text.length <= 10) return
    return { name: slug, operations: new Set(['delete']), clientMessageId, frame }
  }
  const ops = new Set<'create' | 'update' | 'delete'>()
  if (hasCreate) ops.add('create')
  if (hasUpdate) ops.add('update')
  if (!ops.size) return
  return { name: slug, operations: ops, clientMessageId, frame }
}

export function bindSkillWriteIntent(session: AgentSession, frame: ExtendedInboundMessage, clientMessageId: string) {
  const turn = session._externalTurnAbort
  if (!turn || turn.signal.aborted || spent.has(frame) || session.peerId !== frame.peer.id ||
      !isTopLevelInteractiveSessionKey(session.sessionKey) || !isTopLevelCollabAgent(session.agentId)) return
  const intent = directCommand(frame, clientMessageId)
  if (intent) {
    intents.set(turn, intent)
    return
  }
  const grant = currentSkillMaintenanceGrant()
  if (!grant || !methodTurn(session) || frame.channel !== 'webchat') return
  const text = directText(frame, clientMessageId)
  if (!text || /(?:不要|不许|禁止|别|勿|不必|无需|先不)(?:自动)?(?:记录|保存|学习|沉淀|记住)|仅(?:此|本)次|do not (?:save|remember|learn)/iu.test(text)) return
  intents.set(turn, {
    name: null, operations: new Set(), clientMessageId, frame,
    auto: { board: session.projectId ?? null, grant, controller: turn, startedAt: Date.now() },
  })
}

function active(session: AgentSession) {
  const turn = session._externalTurnAbort
  if (!turn || turn.signal.aborted || session.parentSessionKey ||
      session._turnReadOnly || session._turnInternalCompact || session._advisorTurn) return
  const intent = intents.get(turn)
  if (!intent || spent.has(intent.frame) || intent.clientMessageId !== session._runningClientMessageId) return
  return intent
}

/** Enroll only the MCP caller actually issued by this live attempt. A retry
 * sharing a logical turn and trace still gets a new caller scope. */
export function bindSkillWriteAttempt(
  session: AgentSession, prior: McpCallerScope | undefined, current: () => boolean,
): McpCallerScope | undefined {
  const intent = active(session)
  if (!intent) return prior
  const scope = prior ?? {
    sessionKey: session.sessionKey, agentId: session.agentId,
    traceId: session._currentTurnTraceId, callers: new Set<string>(),
  }
  intent.attempt = { scope, current }
  if (intent.auto && methodTurn(session)) offerSkillMaintenance(scope, session, intent.auto)
  return scope
}

export async function lookupProjectMethod(
  session: AgentSession, callerHash: string, kind: 'search' | 'view', value: string,
) {
  const intent = active(session)
  const attempt = intent?.attempt
  if (!intent?.auto?.board || !attempt?.scope.callers.has(callerHash) || !attempt.current() ||
      !session._persistActiveTurn || !session._currentTurnKey) return
  const text = await readProjectMethod(attempt.scope, kind, value)
  if (text && active(session)?.attempt === attempt && attempt.current()) return text
}

export function proposeSkillMaintenance(
  session: AgentSession, callerHash: string, name: string, proposal: unknown,
) {
  const intent = active(session)
  if (!intent?.auto || !intent.attempt || !methodTurn(session) ||
      !intent.attempt.scope.callers.has(callerHash) || !intent.attempt.current() ||
      !session._persistActiveTurn || !session._currentTurnKey) return false
  return stageSkillMaintenance(intent.attempt.scope, name, proposal)
}

export function checkSkillWriteIntent(
  session: AgentSession, callerHash: string, name: string, operation: unknown, consume: boolean,
): boolean {
  const intent = active(session)
  if (!intent?.attempt ||
      (operation !== 'create' && operation !== 'update' && operation !== 'delete') ||
      !intent.operations.has(operation) ||
      (intent.name === null ? !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) : intent.name !== name) ||
      !intent.attempt.scope.callers.has(callerHash) || !intent.attempt.current() ||
      !session._persistActiveTurn || !session._currentTurnKey) return false
  if (consume) spent.add(intent.frame)
  return true
}
