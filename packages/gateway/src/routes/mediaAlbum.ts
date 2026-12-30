import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createLimitRegistry, isRecord, readBoundedJson, sendJson } from '@openclaude/kernel'
import { withUserError } from '@openclaude/protocol'
import { canEmbedMemoryText, isPersonalMemoryRuntime, paths } from '@openclaude/storage'
import type { MediaGardenItem } from '../mediaGarden.js'
import { materializeTrustedImagePath } from '../remotePool/remoteMediaMaterializer.js'

type Album = Pick<typeof import('../mediaGarden.js'), 'readMediaGarden' | 'updateMediaGarden'>
const limits = createLimitRegistry()
const bodyLimit = 'gateway.media_album.note_bytes'
limits.register({
  id: bodyLimit,
  domain: 'gateway.media_album',
  owner: 'gateway',
  value: 4096,
  unit: 'bytes',
  tier: 'L1_protocol',
  onHit: 'fail_loud',
  rationale:
    'Only the album revision, opaque ID and short usage note are accepted, never file data.',
})

const idPattern = /^[a-f0-9]{64}$/
const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
const revision = (item: MediaGardenItem) =>
  hash(
    JSON.stringify([
      item.id,
      item.digest,
      item.version,
      item.preference,
      item.revision,
      item.createdAt,
    ]),
  )

// Avoid echoing absolute paths from legacy titles / task text. Never spread
// internal fields: neither the original nor its hash is a UI file capability.
function caption(text?: string) {
  return text
    ?.replace(/(?:[A-Z]:\\|\/(?:home|root|opt|tmp|run|var|mnt|Users)\/)[^\s，。；）]+/gu, '附件')
    .replace(/[a-f0-9]{64}(?=\.)/gu, '附件')
}

function present(item: MediaGardenItem) {
  return {
    id: item.id,
    revision: revision(item),
    kind: item.kind,
    title: caption(item.title),
    task: caption(item.task),
    createdAt: item.createdAt,
    project: caption(item.project),
    group: item.group ? hash(JSON.stringify([item.project, item.group])) : undefined,
    version: caption(item.version),
    preference: caption(item.preference),
    summary: caption(item.summary),
    preview: item.kind === 'image' && Boolean(item.path && item.digest),
  }
}

export async function albumThumb(
  item: MediaGardenItem,
  roots: readonly string[] = [paths.uploadsDir, paths.generatedDir],
) {
  if (item.kind !== 'image' || !item.path || !item.digest) return
  const image = materializeTrustedImagePath(item.path, { trustedMediaRoots: roots })
  const bytes = Buffer.from(image.data, 'base64')
  if (hash(bytes) !== item.digest) return
  const { default: sharp } = await import('sharp')
  const thumb = await sharp(bytes, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize(360, 300, { fit: 'inside', withoutEnlargement: true })
    .webp()
    .toBuffer()
  return `data:image/webp;base64,${thumb.toString('base64')}`
}

function error(res: ServerResponse, code: number, message: string) {
  sendJson(res, code, withUserError({ error: message }, code))
}

async function previews(res: ServerResponse, request: string, album: Album) {
  const ids = new Set(request.split(','))
  if (ids.size > 12 || [...ids].some((id) => !idPattern.test(id)))
    return error(res, 400, '无效的预览请求。')
  const selected = await album.readMediaGarden([...ids])
  const previews: Record<string, string> = {}
  // Bound decoded images to one at a time. Missing or changed files fall back
  // to a type icon. Never cache bytes beyond this explicit management request.
  for (const item of selected) {
    if (res.destroyed) return
    const thumb = await albumThumb(item).catch(() => undefined)
    if (thumb) previews[item.id] = thumb
  }
  if (Object.keys(previews).length) {
    const current = new Set((await album.readMediaGarden([...ids])).map(revision))
    for (const item of selected) if (!current.has(revision(item))) delete previews[item.id]
  }
  sendJson(res, 200, { previews })
}

async function edit(req: IncomingMessage, res: ServerResponse, album: Album) {
  const body = await readBoundedJson(req, limits.resolve(bodyLimit)).catch(() => null)
  if (
    !isRecord(body) ||
    Object.keys(body).length !== 3 ||
    typeof body.id !== 'string' ||
    !idPattern.test(body.id) ||
    typeof body.revision !== 'string' ||
    !idPattern.test(body.revision)
  )
    return error(res, 400, '无效的修改。')
  const note = body.note
  if (
    note !== null &&
    (typeof note !== 'string' || !note.trim() || note.length > 160 || !canEmbedMemoryText(note))
  ) {
    return error(res, 400, '使用说明应为 1 至 160 个字。')
  }
  const current = (await album.readMediaGarden([body.id])).find((item) => item.id === body.id)
  if (
    !current ||
    revision(current) !== body.revision ||
    !(await album.updateMediaGarden(
      current.id,
      note === null ? null : note.trim(),
      current.revision,
    ))
  ) {
    return error(res, 409, '这条记忆已变化，请刷新后重试。')
  }
  sendJson(res, 200, { ok: true })
}

export async function handleMediaAlbum(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps?: { album: Album; enabled: boolean },
) {
  res.setHeader('Cache-Control', 'private, no-store')
  if (!(deps?.enabled ?? isPersonalMemoryRuntime())) return error(res, 404, '未找到记忆相册。')
  try {
    const album = deps?.album ?? (await import('../mediaGarden.js'))
    if (req.method === 'GET') {
      if (!url.search) {
        const items = (await album.readMediaGarden())
          .filter((item) => idPattern.test(item.id))
          .map(present)
        return sendJson(res, 200, { items })
      }
      const ids = url.searchParams.get('previews')
      if (ids && url.searchParams.size === 1) return await previews(res, ids, album)
      return error(res, 400, '无效的查询。')
    }
    if (req.method !== 'PUT') return error(res, 405, '请求方式不支持。')
    if (url.search) return error(res, 400, '无效的修改。')
    return await edit(req, res, album)
  } catch {
    return error(res, 503, '暂时无法访问记忆相册，请稍后重试。')
  }
}
