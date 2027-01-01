import { createHash } from 'node:crypto'
import { canEmbedMemoryText, isPersonalMemoryRuntime, paths } from '@openclaude/storage'
import { digest, label } from './contracts/engineRecallTopic.js'
import { invalidateMemoryHints } from './engine/memoryPromptPolicy.js'
import { type MediaSource, mediaCatalog, mediaPage, sourceCurrent } from './mediaAuthority.js'
import { mediaNotes } from './mediaNotes.js'
import { managedPendingOwner } from './ocDreamScopeClient.js'
import { materializeTrustedImagePath } from './remotePool/remoteMediaMaterializer.js'

export interface MediaGardenItem {
  id: string
  title: string
  kind: 'image' | 'document' | 'audio' | 'video'
  createdAt: number
  task?: string
  project?: string
  group?: string
  version?: string
  preference?: string
  summary?: string
  revision?: number
  path?: string
  digest?: string
}

function garden() {
  const owner = managedPendingOwner()
  if (owner && isPersonalMemoryRuntime()) return { owner, agent: 'main', manage: true } as const
}

function kind(row: MediaSource): MediaGardenItem['kind'] {
  const prefix = row.mime.split('/')[0]
  return prefix === 'image' || prefix === 'video' || prefix === 'audio' ? prefix : 'document'
}

// One bounded, short-lived locator index for the latest album visit. Never
// cache captions, paths, bytes, notes or authorization. Even a cache hit must
// round-trip to the master for this owner before any thumbnail can be read.
type Locator = Pick<MediaSource, 'id' | 'locator' | 'sessionId'>
let index: { owner: string; locators: Map<string, Locator> } | undefined
let expiry: ReturnType<typeof setTimeout> | undefined

async function selectRows(scope: NonNullable<ReturnType<typeof garden>>, ids?: readonly string[]) {
  if (ids && index?.owner === scope.owner) {
    const selectors = index.locators
    const rows = ids.flatMap((id) => selectors.get(id) ?? [])
    if (rows.length === ids.length) {
      const page = await mediaPage(scope, undefined, { rows })
      if (!page) throw new Error('media scope unavailable')
      return page.sources.filter((row) => ids.includes(row.id))
    }
  }
  const rows = await mediaCatalog(scope)
  const locators = new Map<string, Locator>()
  for (const { id, locator, sessionId } of rows) locators.set(id, { id, locator, sessionId })
  index = { owner: scope.owner, locators }
  clearTimeout(expiry)
  expiry = setTimeout(() => {
    index = undefined
  }, 5 * 60_000)
  expiry.unref()
  return ids ? rows.filter((row) => ids.includes(row.id)) : rows
}

export async function readMediaGarden(ids?: readonly string[]): Promise<MediaGardenItem[]> {
  const scope = garden()
  if (!scope) throw new Error('media scope unavailable')
  const [rows, book] = await Promise.all([selectRows(scope, ids), mediaNotes(scope.owner)])
  const result: MediaGardenItem[] = []
  for (const row of rows) {
    const note = book.get(row)
    if (note.hidden) continue
    const image = kind(row) === 'image'
    result.push({
      revision: note.revision,
      id: row.id,
      title: label(row.name, 120),
      kind: kind(row),
      createdAt: row.at,
      task: label(row.topic, 160),
      project: row.projectName && label(row.projectName, 60),
      group: digest(JSON.stringify([row.chat, row.versionKey || row.id])),
      version: row.latest ? (row.pinned ? '已固定' : '当前版本') : '历史版本',
      preference: note.correction || undefined,
      summary: { upload: '上传的参考资料', output: '交付的作品', project: '项目资料' }[row.source],
      ...(image ? { path: row.path, digest: row.digest } : {}),
    })
  }
  return result.sort((a, b) => b.createdAt - a.createdAt)
}

export async function updateMediaGarden(
  id: string,
  correction: string | null,
  expectedRevision?: number,
): Promise<boolean> {
  const scope = garden()
  if (!scope || !/^[a-f0-9]{64}$/u.test(id)) return false
  if (
    correction !== null &&
    (typeof correction !== 'string' ||
      !correction.trim() ||
      correction.length > 160 ||
      !canEmbedMemoryText(correction))
  )
    return false
  const [rows, book] = await Promise.all([selectRows(scope, [id]), mediaNotes(scope.owner)])
  const source = rows.find((row) => row.id === id)
  if (!source || !(await sourceCurrent(scope, source))) return false
  if (!book.update(source, correction?.trim() ?? null, expectedRevision)) return false
  invalidateMemoryHints(scope.agent)
  return true
}

export async function albumThumb(
  item: MediaGardenItem,
  roots: readonly string[] = [paths.uploadsDir, paths.generatedDir],
) {
  if (item.kind !== 'image' || !item.path || !item.digest) return
  const image = materializeTrustedImagePath(item.path, { trustedMediaRoots: roots })
  const bytes = Buffer.from(image.data, 'base64')
  if (createHash('sha256').update(bytes).digest('hex') !== item.digest) return
  const { default: sharp } = await import('sharp')
  const thumb = await sharp(bytes, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize(360, 300, { fit: 'inside', withoutEnlargement: true })
    .webp()
    .toBuffer()
  return `data:image/webp;base64,${thumb.toString('base64')}`
}
