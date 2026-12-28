import type { ChatDelivery, DeliveryChecker, DeliveryFile } from '../chatApps/mediaStore.js'
import { HttpError } from './util.js'

// A synthetic path keeps the existing signed media and preview flow, never
// issuing a signature over a mutable file path in a delivery card.
const prefix = '/home/agent/.openclaude/.chat-delivery/'
const ref = (id: string, i: number, file: DeliveryFile) => `${prefix}${id}/${i}/${file.filename}`

export async function publicChatDelivery(
  id: string,
  delivery: ChatDelivery,
  check: DeliveryChecker,
) {
  const until = Date.now() + delivery.expiresInMs
  const files = []
  for (const [i, file] of delivery.files.entries()) {
    const unavailable = await check(file)
    files.push({ path: ref(id, i, file), filename: file.filename, unavailable })
  }
  return { files, sessionPath: delivery.sessionPath, expiresInMs: Math.max(0, until - Date.now()) }
}

export async function deliveryForwardQuery(
  path: string,
  uid: string,
  read?: (uid: string, id: string) => Promise<ChatDelivery | undefined>,
) {
  if (!path.startsWith(prefix)) return
  const match = /^([a-f0-9]{32})\/(\d{1,2})\//.exec(path.slice(prefix.length))
  const id = match?.[1]
  const index = Number(match?.[2])
  const delivery = id && (await read?.(uid, id))
  if (!id || !delivery || delivery.expiresInMs <= 0)
    throw new HttpError(410, 'GONE', '领取链接已失效，请回原会话查看。')
  const file = delivery.files[index]
  if (
    !file?.version ||
    ref(id, index, file) !== path ||
    file.path !== `/home/agent/.openclaude/generated/${file.filename}`
  )
    throw new HttpError(409, 'CHAT_DELIVERY_CHANGED', '原件已变化，请回原会话查看。')
  // Relative marker, not the real path: an older gateway refuses it instead
  // of ignoring the version requirement and returning different content.
  return new URLSearchParams({
    path: `chat-delivery/${file.filename}`,
    deliveryVersion: file.version,
    deliveryUntil: String(Date.now() + delivery.expiresInMs),
  })
}

export async function deliveryForwardPath(...args: Parameters<typeof deliveryForwardQuery>) {
  const params = await deliveryForwardQuery(...args)
  if (params) return `/api/file?${params.toString()}`
}
