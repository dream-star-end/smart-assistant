import { randomBytes } from 'node:crypto'
import { basename } from 'node:path'
import { isAssistantPrimarySessionId, normalizeAssistantCanonicalUid } from '@openclaude/protocol'
import { verifyClientSessionOwnership } from '@openclaude/storage'
import type { ChatDelivery, DeliveryFile as FileRef } from '../chatApps/mediaStore.js'
import { configuredPublicOrigin, wechatSessionBase } from '../configRegistry/publicOrigins.js'
import { UID_RE } from '../configRegistry/specs/helpers.js'
import { isMediaFilenameAllowed } from '../middleware/mediaSign.js'
import { MASTER_USER_PREFIX } from '../wechat/userIds.js'

const ttlSeconds = 24 * 60 * 60
type Cache = {
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>
  get(key: string): Promise<string | null>
}

export function chatPublicOrigin(env: NodeJS.ProcessEnv) {
  for (const raw of [
    configuredPublicOrigin(env),
    wechatSessionBase('', env),
    env.COMMERCIAL_BASE_URL,
  ]) {
    if (!raw) continue
    try {
      const url = new URL(raw)
      if (url.protocol === 'https:' && !url.username && !url.password) return url.origin
    } catch {
      // Never substitute an HTTP request host, bot-supplied URL or default domain.
    }
  }
}

export function validChatPeer(peer: unknown): peer is string {
  return (
    typeof peer === 'string' &&
    (/^im[0-9a-f]{28}$/.test(peer) ||
      (isAssistantPrimarySessionId(peer) && /^[A-Za-z0-9_-]{15,64}$/.test(peer)))
  )
}

function isSafeDeliverySubpath(root: string, rel: string): boolean {
  if (!rel || rel.length > 380 || rel.includes('\\') || rel.includes('..')) return false
  if (root === 'uploads') return !rel.includes('/') && !rel.startsWith('.') && isMediaFilenameAllowed(rel)
  const parts = rel.split('/')
  if (parts.length < 1 || parts.length > 6) return false
  return parts.every((seg) => !seg.startsWith('.') && isMediaFilenameAllowed(seg))
}

function cleanFiles(input: unknown): FileRef[] | undefined {
  if (!Array.isArray(input) || !input.length || input.length > 20) return
  const files: FileRef[] = []
  for (const item of input) {
    const path = item?.path
    const m =
      typeof path === 'string' &&
      /^\/home\/agent\/\.openclaude\/(generated|uploads)\/(.+)$/u.exec(path)
    const root = m ? m[1] : ''
    const rel = m ? m[2] : ''
    const filename = item?.filename
    if (
      !rel ||
      !isSafeDeliverySubpath(root, rel) ||
      !isMediaFilenameAllowed(filename) ||
      !filename.trim() ||
      filename.startsWith('.')
    )
      return
    const { version } = item
    if (
      version !== undefined &&
      (typeof version !== 'string' ||
        version.length > 100 ||
        !/^\d+:\d+(?:\.\d+)?:\d+(?:\.\d+)?(?::\d+)?$/.test(version) ||
        root !== 'generated' ||
        basename(rel) !== filename)
    )
      return
    files.push(version === undefined ? { path, filename } : { path, filename, version })
  }
  return files
}

function key(uid: string, id: string) {
  return `chat-apps:delivery:${uid}:${id}`
}

// Bound queueing during Redis reconnects. Never hold a channel reply open for a cache outage.
async function bounded<T>(op: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      op,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('delivery lookup timed out')), 1500)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Owner-only deep link for a private reply. Its opaque id is not a download credential. */
export function createChatDeliveryLink(
  ctx: { env: NodeJS.ProcessEnv; redis?: Cache },
  verify: typeof verifyClientSessionOwnership = verifyClientSessionOwnership,
) {
  const base = chatPublicOrigin(ctx.env)
  return async (input: { uid: string; peer: string; files: readonly FileRef[] }): Promise<
    string | undefined
  > => {
    const uid = normalizeAssistantCanonicalUid(input.uid)
    const { peer } = input
    const files = cleanFiles(input.files)
    if (!base || !UID_RE.test(uid) || !validChatPeer(peer) || !files) return
    if ((await bounded(verify(peer, MASTER_USER_PREFIX + uid)).catch(() => null)) !== 'owner')
      return
    const session = isAssistantPrimarySessionId(peer) ? undefined : `${base}/s/${peer}`
    if (!ctx.redis) return session
    const id = randomBytes(16).toString('hex')
    const entry = JSON.stringify({ peer, files, expiresAt: Date.now() + ttlSeconds * 1000 })
    try {
      if ((await bounded(ctx.redis.set(key(uid, id), entry, 'EX', ttlSeconds))) === 'OK') {
        return `${session ?? `${base}/`}?delivery=${id}`
      }
    } catch {
      // A normal session link remains useful and can only be opened after login.
    }
    return session
  }
}

export async function readChatDelivery(
  redis: Pick<Cache, 'get'>,
  userId: string,
  id: string,
  verify: typeof verifyClientSessionOwnership = verifyClientSessionOwnership,
): Promise<ChatDelivery | undefined> {
  const uid = normalizeAssistantCanonicalUid(userId)
  if (!UID_RE.test(uid) || !/^[0-9a-f]{32}$/.test(id)) return
  const raw = await bounded(redis.get(key(uid, id)))
  if (!raw) return
  const { peer, files: refs, expiresAt } = JSON.parse(raw) ?? {}
  const files = cleanFiles(refs)
  if (!validChatPeer(peer) || !files || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())
    return
  if ((await bounded(verify(peer, MASTER_USER_PREFIX + uid))) !== 'owner') return
  const expiresInMs = expiresAt - Date.now()
  if (expiresInMs > 0 && expiresInMs <= ttlSeconds * 1000)
    return {
      files,
      expiresInMs,
      sessionPath: isAssistantPrimarySessionId(peer) ? '/s/web-assistant-primary' : `/s/${peer}`,
    }
}
