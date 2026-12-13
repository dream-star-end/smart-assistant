import { upsertClientSession, verifyClientSessionOwnership } from '@openclaude/storage'
import { ChatHub } from '../chatApps/hub.js'
import { ChatStore } from '../chatApps/store.js'
import { getPool } from '../db/index.js'
import type { CommercialBootstrapContext } from './modules/context.js'

export function personalChatApps(ctx: CommercialBootstrapContext) {
  if (
    ctx.runtimeChannel !== 'v5' ||
    ctx.flavorIdentity.status !== 'ok' ||
    ctx.flavorIdentity.flavor !== 'selfhost'
  )
    return
  const hub = new ChatHub(new ChatStore(getPool()), async (input) => {
    const bridge = ctx.userChatBridge
    if (!bridge?.pairedTurn || !(await input.current())) return '助手暂时无法连接，请稍后重试。'
    const userId = 'c:' + input.uid
    const ownership = await verifyClientSessionOwnership(input.peer, userId)
    if (ownership === 'forbidden') throw new Error('invalid session owner')
    if (ownership === 'not_found') {
      const now = Date.now()
      await upsertClientSession(
        {
          id: input.peer,
          userId,
          agentId: input.agent,
          title: input.title,
          pinned: false,
          messages: [],
          createdAt: now,
          updatedAt: now,
          lastAt: now,
        },
        0,
      )
      if ((await verifyClientSessionOwnership(input.peer, userId)) !== 'owner')
        return '无法打开会话，请重新连接应用。'
    }
    return bridge.pairedTurn({ ...input, uid: BigInt(input.uid) })
  })
  ctx.leaderBundle!.add({
    name: 'personalChatApps',
    domain: 'v5-owned',
    required: false,
    start: () => hub.start(),
  })
  return hub
}
