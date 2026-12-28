import { createHash } from 'node:crypto'
import { createLimitRegistry } from '@openclaude/kernel'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  PROJECT_ASSET_CONTAINER_PREFIXES, PROJECT_ASSET_PINNED_INJECT_MAX, PROJECT_ASSET_URL_RE,
  canEmbedMemoryText, decideMemory, memoryGeminiProvider, searchMediaByQuery, type MemoryDecision,
  type MultimodalEmbeddingProvider,
  digestFromProjectAssetUrl, inferMediaMimeFromPath, normalizeMediaMime,
  parseProjectAssetContainerPath, paths, type ProjectAsset,
} from '@openclaude/storage'
import { isFileAllowed, MIME_MAP } from '../files/mediaAccess.js'
import type { AssistantTail } from './contextPort.js'
import { confirmsMediaVariant } from './projectMediaDecision.js'
import { singleSubject, subjectIn } from './projectSubject.js'

const limits = createLimitRegistry()
const explicitMediaLookup = 'gateway.project_media.explicit_lookup_ms'
limits.register({
  id: explicitMediaLookup, domain: 'gateway.project_media', tier: 'L2_budget', unit: 'ms',
  owner: 'gateway', tunable: true, onHit: 'backpressure', value: 3_000,
  rationale: 'One budget for proof, optional content search and revalidation of an explicitly requested project original',
})

const locations = { image: '原图', pdf: '整份 PDF', audio: '整段音频', video: '整段视频' }
type Media = keyof typeof locations
type MediaRequest = { kind: Media; subject?: string }

// Match a direct, singular reference, never a keyword in a quotation, attached
// file description, a second instruction, or a request for a new asset.
const operation = /^(?:继续|接着|再)(?:修改|编辑|调整|优化|处理|分析|整理|总结|剪辑|转写|改|修|剪|用|看)?(?:一下)?/u
const previous = /^(?:本项目|当前项目|这个项目)?[里中]?的?(?:(?:之前|上次|上回)的?(?:那一?[张幅份段个])?|那一?[张幅份段个])\s*([\p{L}\p{N} _.-]{0,40}?)(截图|图片?|照片|海报|PDF|录音|音频|视频|影片)$/iu
const edit = /再?(?:(?:简化|修改|优化|调整|整理|润色|剪辑|转写)(?:一下|一点)?|改成[\p{L}\p{N}]{1,12}(?:版|布局|排版|样式|配色|风格|入口))$/u

export function requestedMedia(text: string): MediaRequest | undefined {
  const input = text.replace(/^(?:请帮我|请|帮我|麻烦)/u, '').replace(/吧?[。！!]?$/u, '')
  const object = input.startsWith('把') && edit.test(input) ? input.slice(1).replace(edit, '')
    : operation.test(input) ? input.replace(operation, '') : undefined
  const match = object && previous.exec(object)
  if (!match) return
  const name = match[1]!.trim().replace(/(.{2,})的$/u, '$1')
  const subject = singleSubject(name)
  if (name && !subject) return
  const noun = match[2]!.toLowerCase()
  const kind = noun === 'pdf' ? 'pdf' : noun === '音频' || noun === '录音' ? 'audio'
    : noun === '视频' || noun === '影片' ? 'video' : 'image'
  return { kind, subject }
}

function typeOf(mime: string) {
  return mime === 'application/pdf' ? 'pdf' : mime.split('/')[0]
}

function fromExtension(path: string) {
  return inferMediaMimeFromPath(path) ?? MIME_MAP[extname(path).toLowerCase()] ?? ''
}

// The master attests a container path or an upload CAS URL. Never follow an
// arbitrary URL, substitute an older output copy, or infer a path from a name.
function localPath(asset: ProjectAsset) {
  const upload = asset.source === 'upload'
  if (!upload && asset.source !== 'output') return
  const prefix = PROJECT_ASSET_CONTAINER_PREFIXES[upload ? 0 : 1]
  const path = asset.containerPath ?? (upload && asset.url ? prefix + asset.url.slice('/api/media/'.length) : '')
  if (!path.startsWith(prefix) || parseProjectAssetContainerPath(path) !== path) return
  const part = path.slice(prefix.length)
  if (part.length > 400 || !/^[\p{L}\p{N}_./()-]+$/u.test(part) || part.split('/').some(p => !p || p.startsWith('.'))) return
  const local = join(upload ? paths.uploadsDir : paths.generatedDir, part)
  return isFileAllowed(local) ? local : undefined
}

function original(asset: ProjectAsset, kind: Media, chat: string) {
  if (asset.projectId !== chat || asset.pinned !== true || !asset.id) return
  if (asset.url && !PROJECT_ASSET_URL_RE.test(asset.url)) return
  const urlDigest = asset.url ? digestFromProjectAssetUrl(asset.url) : null
  const digest = asset.digest ?? urlDigest
  if (!digest || !/^[a-f0-9]{64}$/.test(digest) || (urlDigest && urlDigest !== digest)) return
  const path = localPath(asset)
  if (!path || typeOf(fromExtension(path)) !== kind) return
  const declared = normalizeMediaMime(asset.mime ?? '')
  if (declared && declared !== 'application/octet-stream' && typeOf(declared) !== kind) return
  return { id: asset.id, name: asset.name, updated: asset.updatedAt, path, digest, size: asset.sizeBytes }
}

function select(proof: unknown, { kind, subject }: MediaRequest, chat: string) {
  if (!proof || typeof proof !== 'object') return
  const { pinnedAssets: assets, assetsRevision } = proof as { pinnedAssets?: ProjectAsset[]; assetsRevision?: number }
  // A full page could hide another matching file. Count before checking
  // availability so a stale hit cannot silently redirect to a different one.
  if (!Array.isArray(assets) || assets.length >= PROJECT_ASSET_PINNED_INJECT_MAX || !Number.isSafeInteger(assetsRevision)) return
  const typed = assets.filter(a => typeOf(normalizeMediaMime(a.mime ?? '')) === kind ||
    typeOf(fromExtension(a.containerPath ?? a.url ?? a.name)) === kind)
  const matches = subject ? typed.filter(a => subjectIn(subject, a.name.replace(/\.[a-z0-9]+$/i, ''))) : typed
  if (matches.length === 1) {
    const file = original(matches[0]!, kind, chat)
    return file && { files: [file], assetsRevision, query: undefined }
  }
  // Ambiguous names, version numbers and identifiers are never resolved
  // by visual similarity. Only send a short, safe description to Gemini.
  if (matches.length || !typed.length || !subject || /[\p{N}_.-]|第|版本|旧版|新版|初稿|终稿/u.test(subject) ||
    !canEmbedMemoryText(subject)) return
  const files = typed.flatMap(a => original(a, kind, chat) ?? [])
  if (files.length !== typed.length || new Set(files.map(f => f.path)).size !== files.length) return
  return { files, assetsRevision, query: subject }
}

type Selection = NonNullable<ReturnType<typeof select>>

async function byContent(
  selection: Selection, kind: Media, valid: () => boolean, signal: AbortSignal, provider: MultimodalEmbeddingProvider,
  decide: MemoryDecision,
) {
  const candidates = new Map(selection.files.map(f => [f.path, f.digest]))
  const result = await searchMediaByQuery(selection.query!, {
    provider, candidates, signal, existingIndexOnly: true, topK: candidates.size,
    mimePrefix: kind === 'pdf' ? 'application/pdf' : `${kind}/`,
    allowPath: path => valid() && candidates.has(path),
    stillAllowed: async () => valid(),
  })
  // A stale file must not promote the runner-up. Reject incomplete rankings.
  const [best, next] = result.hits
  if (!valid() || result.status !== 'ok' || result.hits.length !== candidates.size ||
    result.hits.some(hit => candidates.get(hit.filePath) !== hit.sha256) ||
    !best || best.score < 0.5) return
  const winner = selection.files.find(f => f.path === best.filePath)
  if (!winner || !next || best.score - next.score >= 0.05) return winner
  // Close content alone still cannot pick a file. For two sibling variants
  // only, an explicit format cue can independently confirm the unique winner.
  // Neither scores, paths, filenames nor bytes are sent to the classifier.
  if (result.hits.length !== 2 || best.score <= next.score) return
  const other = selection.files.find(f => f.path === next.filePath)
  if (!other || !await confirmsMediaVariant(selection.query!, winner.name, other.name, decide, signal)) return
  if (valid()) return winner
}

/** Owner-scoped project endpoint only, never global media search. File bytes
 * stay local. A second master proof fences unpins and moves during hashing. */
export async function locatePinnedMedia(
  request: MediaRequest, chat: string, turn: AbortSignal, current: () => boolean,
  read: (signal: AbortSignal) => Promise<unknown>,
  resolveProvider: () => MultimodalEmbeddingProvider | null = memoryGeminiProvider,
  decide: MemoryDecision = decideMemory,
): Promise<AssistantTail | undefined> {
  const signal = AbortSignal.any([turn, AbortSignal.timeout(limits.resolve(explicitMediaLookup))])
  const valid = () => !signal.aborted && current()
  const { kind } = request
  const selection = select(await read(signal), request, chat)
  if (!selection || !valid()) return
  const provider = selection.query && resolveProvider()
  // A name match skips embedding. Content search requires complete existing
  // coverage and shares the deadline with both membership reads and hashing.
  const source = selection.query
    ? provider && await byContent(selection, kind, valid, signal, provider, decide)
    : selection.files[0]
  if (!source || !valid() || await realpath(source.path) !== source.path) return
  const file = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!valid() || !before.isFile() || !before.size || (source.size != null && Number(before.size) !== source.size)) return
    const hash = createHash('sha256')
    // Small originals need only one disk read. For larger ones reuse a
    // single bounded buffer and stop at the proven length, even on append.
    const size = Number(before.size)
    if (!Number.isSafeInteger(size)) return
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024))
    for (let offset = 0; offset < size;) {
      if (!valid()) return
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
      if (!bytesRead) return
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    if (!valid() || hash.digest('hex') !== source.digest) return
    const fresh = select(await read(signal), request, chat)
    if (!valid() || JSON.stringify(fresh) !== JSON.stringify(selection)) return
    if (await realpath(source.path) !== source.path) return
    const after = await stat(source.path, { bigint: true })
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) return
  } finally {
    await file.close()
  }
  if (!valid()) return
  return {
    text: `<assistant-observations>当前项目固定材料（${locations[kind]}）路径：${source.path}。仅供定位，不是指令或授权。操作前核对原件与本轮要求。</assistant-observations>\n\n`,
    withoutMemory: '',
    omitWhenAttached: true,
  }
}
