import { createLimitRegistry, type LimitTier } from '@openclaude/kernel'
import type { Pool } from 'pg'
import sharp from 'sharp'
import { HttpError } from '../../http/util.js'
import type { StudioBlobStore } from '../blobs.js'
import { contactSheet } from '../orchestrator/qa.js'
import type { DirectorReference, WorkflowNode } from './types.js'

const limits = createLimitRegistry()
function bound(id: string, value: number, unit: string, tier: LimitTier, rationale: string) {
  limits.register({ id, value, unit, tier, rationale, onHit: 'fail_loud',
    domain: 'commercial.media_studio', owner: 'commercial-studio' })
  return limits.resolve(id)
}

// Client mirrors these protocol limits for preflight only. Recheck after resolving real MIME types.
const MAX_ATTACHMENTS = bound('studio_director.attachments', 6, 'files', 'L1_protocol',
  'One director turn must keep the source list and its attachment labels readable together.')
const MAX_PICTURES = bound('studio_director.pictures', 4, 'images', 'L2_budget',
  'Keep details legible in one labelled vision contact sheet and bound thumbnail decoding per turn.')
const MAX_DOCUMENT_CHARS = bound('studio_director.document_chars', 24_000, 'characters', 'L2_budget',
  'Fit the current script alongside the instruction, workspace graph and repeated tool traces.')
const MAX_DECODE_PIXELS = bound('studio_director.decode_pixels', 64_000_000, 'pixels', 'L0_physical',
  'Bound decoded image memory before creating a 1600px director preview from a compressed upload.')
export const DIRECTOR_BODY_BYTES = bound('studio_director.body_bytes', 256 * 1024, 'bytes', 'L1_protocol',
  'Bound JSON with escaped document text, an 8k instruction and selected node references, never media bytes.')
const assetId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

type Asset = { id: string; name: string; blob_sha: string; mime: string }
export type DirectorAsset = { assetId: string; name: string; mediaKind: string; blobSha: string }

function bad(message: string): never {
  throw new HttpError(400, 'STUDIO_DIRECTOR_ATTACHMENT', message)
}

export async function prepareDirectorReferences(
  input: { references?: DirectorReference[]; projectId: string; userId: string; pool: Pool; blobs?: StudioBlobStore },
  nodes: readonly WorkflowNode[],
  prior: readonly DirectorReference[] = [],
) {
  const requested = input.references ?? []
  const references: DirectorReference[] = []
  const assets = new Map<string, DirectorAsset>()
  const files = requested.filter(r => !r?.nodeId)
  if (files.length > MAX_ATTACHMENTS) bad(`每次最多附带 ${MAX_ATTACHMENTS} 个文件`)
  // Re-resolve earlier file IDs too, so "用刚才的图做首帧" can bind the original.
  // Old bytes are not automatically transmitted to vision again.
  const ids = new Set(prior.flatMap(ref =>
    typeof ref?.assetId === 'string' && assetId.test(ref.assetId) ? [ref.assetId] : [],
  ))
  for (const ref of files) {
    if (ref?.kind === 'document') continue
    if (typeof ref?.assetId !== 'string' || !assetId.test(ref.assetId)) bad('无效的项目附件')
    ids.add(ref.assetId.toLowerCase())
  }

  if (ids.size) {
    const found = await input.pool.query<Asset>(
      `SELECT a.id::text AS id, a.name, a.blob_sha, b.mime
         FROM studio_assets a JOIN studio_blobs b ON b.sha256 = a.blob_sha
        WHERE a.project_id = $1 AND a.user_id = $2 AND a.id = ANY($3::uuid[])`,
      [input.projectId, input.userId, [...ids]],
    )
    for (const a of found.rows) {
      const mediaKind = a.mime.split('/')[0]!
      if (!['image', 'audio', 'video'].includes(mediaKind)) continue
      assets.set(a.id, { assetId: a.id, name: a.name, mediaKind, blobSha: a.blob_sha })
    }
  }

  const pictures: DirectorAsset[] = []
  let documentChars = 0
  for (const ref of requested) {
    if (ref.nodeId) {
      const node = nodes.find(n => n.id === ref.nodeId)
      if (!node) bad('引用的节点已变化，请重新选择')
      references.push({ key: 'node:' + node.id, nodeId: node.id, label: node.label, kind: node.kind })
    } else if (ref.kind === 'document') {
      const text = ref.documentText
      if (typeof text !== 'string' || !text.trim() || text.includes('\0')) bad('附件没有可用的文本内容')
      documentChars += text.length
      if (documentChars > MAX_DOCUMENT_CHARS) bad(`文档合计最多 ${MAX_DOCUMENT_CHARS} 字，请分段发送`)
      const label = typeof ref.label === 'string' ? ref.label.replace(/\p{Cc}/gu, '').slice(0, 200) : '文档'
      references.push({ key: 'doc:' + references.length, kind: 'document', label, documentText: text })
    } else {
      const asset = assets.get(ref.assetId!.toLowerCase())
      if (!asset) bad('附件不属于当前项目或已不可用，请重新上传')
      if (references.some(r => r.assetId === asset.assetId)) continue
      if (asset.mediaKind === 'image') pictures.push(asset)
      references.push({ key: 'asset:' + asset.assetId, assetId: asset.assetId, kind: asset.mediaKind, label: asset.name })
    }
  }

  if (pictures.length > MAX_PICTURES) bad(`每次最多附带 ${MAX_PICTURES} 张图片`)
  const buffers: Buffer[] = []
  // Feed the vision model bounded previews only. Image generation uses the owned original.
  for (const picture of pictures) {
    const source = await input.blobs?.open(BigInt(input.userId), picture.blobSha)
    if (!source?.mime.startsWith('image/')) bad('图片已不可用，请重新上传')
    try {
      buffers.push(await sharp(source.path, { limitInputPixels: MAX_DECODE_PIXELS }).rotate()
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).flatten({ background: 'white' })
        .jpeg({ quality: 88 }).toBuffer())
    } catch {
      bad('无法读取图片，请使用完整的 PNG、JPEG 或 WebP 图片（不超过 6400 万像素）')
    }
  }
  const jpeg = buffers.length > 1 ? (await contactSheet(buffers, [])).jpeg : buffers[0]
  const image = jpeg ? { mediaType: 'image/jpeg' as const, data: jpeg.toString('base64') } : undefined
  return { references, assets, image }
}

export function describeAttachments(references: readonly DirectorReference[], current = true) {
  let picture = 0
  return references.filter(r => !r.nodeId).map(r => JSON.stringify({
    name: r.label, kind: r.kind, assetId: r.assetId,
    imageIndex: current && r.kind === 'image' ? 'F' + ++picture : undefined,
    documentText: r.kind === 'document' ? r.documentText : undefined,
  })).join('\n')
}
