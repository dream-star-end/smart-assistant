import { readRankedTurnContext } from '../contextFacade.js'
import { recallPointer } from '../contracts/engineRecallTopic.js'
import type { AgentSession } from '../sessionTypes.js'
import type { TurnUserInput } from '../session/types.js'

// A hot turn generation and its boot gateway need not share module state.
// The SessionManager instance is the boundary. No process-global user data.
const port = Symbol.for('openclaude.assistant.context.v1')
export interface AssistantTail {
  text: string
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
>
type Read = (session: BriefSession, query: string) => Promise<AssistantTail | undefined>
type Host = { [port]?: Read }

export function attachBrief(host: object, read: Read) {
  const target: Host = host
  target[port] = read
  return () => {
    if (target[port] === read) delete target[port]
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
    session.projectId ||
    session.turnChatProjectId ||
    session._turnInternalCompact ||
    !session.userId
  )
    return
  const reader = (host as Host)[port]
  if (reader) return reader(session, query)
}

// Do not mutate the user's message or the replay tape. Keep media blocks intact.
export function withAssistantTail<T extends TurnUserInput>(input: T, tail?: AssistantTail): T {
  if (!tail?.text) return input
  return (
    typeof input === 'string' ? tail.text + input : [{ type: 'text', text: tail.text }, ...input]
  ) as T
}

/** The authority still performs the access, identity, scan and post-read
 * revocation checks. Mirror MemoryDir.renderForInjectionReadonly, but check
 * expiry only for strong candidates instead of serially opening every note. */
export async function readTurnRecallIndex(sessionId: string, query: string) {
  const context = await readRankedTurnContext(sessionId, recallPointer, query.slice(0, 320))
  return context?.status === 'ready'
    ? context.sources.find(source => source.kind === 'core-index')?.content ?? null
    : null
}
