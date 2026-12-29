import type { ChatDelivery, DeliveryChecker, DeliveryFile } from '../chatApps/mediaStore.js'
import { HttpError } from './util.js'

// A synthetic path keeps the existing signed media and preview flow, never
// issuing a signature over a mutable file path in a delivery card.
const prefix = '/home/agent/.openclaude/.chat-delivery/'
const generatedPrefix = '/home/agent/.openclaude/generated/'
const ref = (id: string, i: number, file: DeliveryFile) => `${prefix}${id}/${i}/${file.filename}`

function safeGeneratedRelativePath(filePath: string): string | null {
  if (!filePath.startsWith(generatedPrefix)) return null
  const rel = filePath.slice(generatedPrefix.length)
  if (!rel || /[\\\p{Cc}]/u.test(rel)) return null
  const segments = rel.split('/')
  if (segments.length === 0 || segments.length > 31) return null
  if (segments.some((seg) => !seg || seg.startsWith('.') || Buffer.byteLength(seg) > 255))
    return null
  return rel
}

function matchesDeliveryFilename(relPath: string, filename: string): boolean {
  if (filename === relPath) return true
  const base = relPath.slice(relPath.lastIndexOf('/') + 1)
  return filename === base
}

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
  const relPath = file ? safeGeneratedRelativePath(file.path) : null
  if (
    !file?.version ||
    !relPath ||
    ref(id, index, file) !== path ||
    !matchesDeliveryFilename(relPath, file.filename)
  )
    throw new HttpError(409, 'CHAT_DELIVERY_CHANGED', '原件已变化，请回原会话查看。')
  // Relative marker, not the real path: an older gateway refuses it instead
  // of ignoring the version requirement and returning different content.
  return new URLSearchParams({
    path: `chat-delivery/${relPath}`,
    deliveryVersion: file.version,
    deliveryUntil: String(Date.now() + delivery.expiresInMs),
  })
}

export async function deliveryForwardPath(...args: Parameters<typeof deliveryForwardQuery>) {
  const params = await deliveryForwardQuery(...args)
  if (params) return `/api/file?${params.toString()}`
}
