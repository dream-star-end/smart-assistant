import type { ChatBookmark, ChatBookmarks } from '../chatApps/taskRecall.js'
import { validChatPeer } from './chatDeliveryLink.js'

interface Cache {
  get(key: string): Promise<string | null>
  set(key: string, value: string, expiry: 'EX', seconds: number): Promise<unknown>
  set(key: string, value: string, expiry: 'EX', seconds: number, condition: 'NX'): Promise<unknown>
}

// Origin embeds the binding revision and owner. No prompt, result, attachment
// name, platform identifier or credential is persisted here.
export function createTaskBookmarks(cache: Cache): ChatBookmarks {
  const key = (origin: string, uid: string) => `chat-apps:last:${uid}:${origin}`
  return {
    async get(origin, uid) {
      const raw = await cache.get(key(origin, uid))
      if (!raw) return
      const task: ChatBookmark = JSON.parse(raw)
      if (
        !task ||
        task.uid !== uid ||
        task.group !== false ||
        !validChatPeer(task.peer) ||
        !/^im-[a-f0-9]{32}$/.test(task.message) ||
        !Number.isSafeInteger(task.since) ||
        !Number.isSafeInteger(task.until) ||
        task.until <= Date.now() ||
        task.since <= 0 ||
        task.until - task.since > 86400000 ||
        task.until <= task.since
      )
        return
      return task
    },
    async put(origin, task) {
      if (task.group !== false || !validChatPeer(task.peer)) return
      await cache.set(key(origin, task.uid), JSON.stringify(task), 'EX', 86400)
    },
    async claim(origin, task) {
      return (
        (await cache.set(
          `${key(origin, task.uid)}:notified:${task.message}`,
          '1',
          'EX',
          86400,
          'NX',
        )) === 'OK'
      )
    },
  }
}
