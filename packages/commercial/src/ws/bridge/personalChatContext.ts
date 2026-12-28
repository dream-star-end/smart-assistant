import { PersonalChatContext } from '@openclaude/protocol'
import { Value } from '@sinclair/typebox/value'
import { ChatPeer } from './pairedTurn.js'
import type { UserChatBridgeDeps } from './publicTypes.js'

// The channel adapter, not the user-authored frame (which always looks like a
// Web DM), owns the origin. A Web visit to an existing IM conversation must
// not seed a group runner with a private channel list either.
export function personalChatContext(
  uid: bigint,
  socket: object,
  frame: Record<string, unknown>,
  peerId: string,
  read: UserChatBridgeDeps['channelStates'],
  readHealth?: UserChatBridgeDeps['channelHealth'],
): PersonalChatContext | undefined {
  if (!read || frame.channel !== 'webchat' || (frame.peer as { kind?: unknown })?.kind !== 'dm')
    return
  const source = socket instanceof ChatPeer ? socket.source : undefined
  if (source?.group) return { group: true, platform: source.platform }
  if (
    !source &&
    (socket instanceof ChatPeer ||
      /^im[0-9a-f]{28}$/.test(peerId) ||
      typeof frame.idempotencyKey !== 'string' ||
      !/^(?:webh?|prompt-queue):/.test(frame.idempotencyKey))
  )
    return
  const states = read(uid.toString())
  if (!states) return
  const health = readHealth?.(uid.toString())
  const context = {
    group: false,
    ...(health ? { health } : {}),
    ...(source ? { platform: source.platform } : {}),
    states,
  }
  return Value.Check(PersonalChatContext, context) ? context : undefined
}
