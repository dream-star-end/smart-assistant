import { taskActions, type ChatBookmark, type ChatBookmarks } from '../chatApps/taskIndex.js'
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
  function valid(task: ChatBookmark, uid: string) {
    return (
      !!task &&
      task.uid === uid &&
      task.group === false &&
      validChatPeer(task.peer) &&
      typeof task.message === 'string' &&
      /^im-[a-f0-9]{32}$/.test(task.message) &&
      Number.isSafeInteger(task.since) &&
      Number.isSafeInteger(task.until) &&
      task.until > Date.now() &&
      task.since > 0 &&
      task.until - task.since <= 86400000 &&
      task.until > task.since &&
      validMetadata(task)
    )
  }
  function validMetadata(task: ChatBookmark) {
    return (
      (task.number === undefined || (Number.isSafeInteger(task.number) && task.number > 0)) &&
      (task.pending === undefined ||
        ['approval', 'timeout', 'disconnected'].includes(task.pending)) &&
      (task.action === undefined || taskActions.includes(task.action)) &&
      (task.kind === undefined || ['图片', '文件', '语音', '视频', '文本'].includes(task.kind)) &&
      (task.terminal === undefined || ['completed', 'failed', 'stopped'].includes(task.terminal)) &&
      (task.paged === undefined || typeof task.paged === 'boolean')
    )
  }
  async function getAll(origin: string, uid: string): Promise<ChatBookmark[]> {
    const raw = await cache.get(key(origin, uid))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    // Also accept the original one-pointer format on the first deployment.
    const tasks: ChatBookmark[] = Array.isArray(parsed) ? parsed : [parsed]
    if (tasks.length > 27) return []
    const live = tasks.filter((item) => valid(item, uid))
    if (new Set(live.map((item) => item.number)).size !== live.length) return []
    return live
  }
  async function putAll(origin: string, tasks: ChatBookmark[]) {
    const uid = tasks[0]?.uid
    if (!uid || tasks.length > 27 || !tasks.every((item) => valid(item, uid))) return
    const opaque = tasks.map(
      ({
        uid,
        group,
        peer,
        message,
        since,
        until,
        pending,
        number,
        kind,
        action,
        paged,
        terminal,
      }) => ({
        uid,
        group,
        peer,
        message,
        since,
        until,
        pending,
        number,
        kind,
        action,
        paged,
        terminal,
      }),
    )
    await cache.set(key(origin, uid), JSON.stringify(opaque), 'EX', 86400)
  }
  return {
    getAll,
    putAll,
    async get(origin, uid) {
      return (await getAll(origin, uid))[0]
    },
    async put(origin, task) {
      await putAll(origin, [task])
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
