import { readRankedTurnContext } from '../contextFacade.js'
import { findTurnFile } from '../localRecallIndex.js'
import { recallPointer } from '../contracts/engineRecallTopic.js'
import type { AgentSession } from '../sessionTypes.js'
import type { TurnUserInput } from '../session/types.js'
import { personalProjectReader } from './projectContinuation.js'

// A hot turn generation and its boot gateway need not share module state.
// The SessionManager instance is the boundary. No process-global user data.
const port = Symbol.for('openclaude.assistant.context.v1')
const projectPort = Symbol.for('openclaude.assistant.projectContinuation.v1')
export interface AssistantTail {
  text: string
  /** A prior-file pointer must never compete with a supplied media block. */
  omitWhenAttached?: boolean
  acknowledge?: () => void
  providedMemoryCount?: number
  withoutMemory?: string
}
export type BriefSession = Pick<
  AgentSession,
  | 'sessionKey'
  | 'userId'
  | 'peerId'
  | 'agentId'
  | 'channel'
  | 'parentSessionKey'
  | 'projectId'
  | 'turnChatProjectId'
  | '_turnInternalCompact'
  | '_turnReadOnly'
  | '_externalTurnAbort'
>
type Read = (session: BriefSession, query: string) => Promise<AssistantTail | undefined>
type Host = { [port]?: Read; [projectPort]?: Read }

export function attachBrief(host: object, read: Read, project = personalProjectReader()) {
  const target: Host = host
  target[port] = read
  target[projectPort] = project
  return () => {
    if (target[port] === read) {
      Reflect.deleteProperty(target, port)
      Reflect.deleteProperty(target, projectPort)
    }
  }
}

export async function readAssistantTail(
  host: object,
  session: BriefSession,
  query: string,
  allowed: boolean,
) {
  if (
    !allowed ||
    !query ||
    session.channel !== 'webchat' ||
    session.parentSessionKey ||
    session._turnInternalCompact ||
    !session.userId
  )
    return
  // Project turns never fall through to the personal office, even if no
  // project reader was installed (including a previous gateway generation).
  if (session.projectId || session.turnChatProjectId) {
    const project = (host as Host)[projectPort]
    if (!project || session._turnReadOnly) return
    const hint = await project(session, query)
    return (host as Host)[projectPort] === project ? hint : undefined
  }
  const reader = (host as Host)[port]
  if (reader) return reader(session, query)
}

// Do not mutate the user's message or the replay tape. Keep media blocks intact.
export function withAssistantTail<T extends TurnUserInput>(input: T, tail?: AssistantTail): T {
  if (!tail?.text) return input
  if (tail.omitWhenAttached && Array.isArray(input) && input.some(block => block.type !== 'text')) return input
  return (
    typeof input === 'string' ? tail.text + input : [{ type: 'text', text: tail.text }, ...input]
  ) as T
}

/** The authority still performs the access, identity, scan and post-read
 * revocation checks. Mirror MemoryDir.renderForInjectionReadonly, but check
 * expiry only for strong candidates instead of serially opening every note. */
export async function readTurnRecallIndex(
  sessionId: string, query: string, semantic?: { file?: string },
  find: typeof findTurnFile = findTurnFile,
) {
  const context = await readRankedTurnContext(sessionId, recallPointer, query.slice(0, 320), semantic, find)
  return context?.status === 'ready'
    ? context.sources.find(source => source.kind === 'core-index')?.content ?? null
    : null
}
