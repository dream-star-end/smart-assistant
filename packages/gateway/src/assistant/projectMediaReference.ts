import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  PROJECT_ASSET_CONTAINER_PREFIXES, PROJECT_ASSET_PINNED_INJECT_MAX, PROJECT_ASSET_URL_RE,
  digestFromProjectAssetUrl, inferMediaMimeFromPath, normalizeMediaMime,
  parseProjectAssetContainerPath, paths, type ProjectAsset,
} from '@openclaude/storage'
import { isFileAllowed, MIME_MAP } from '../gatewayFilePolicy.js'
import type { AssistantTail } from './contextPort.js'

const locations = { image: '原图', pdf: '整份 PDF', audio: '整段音频', video: '整段视频' }
type Media = keyof typeof locations

// Match a direct, singular reference, never a keyword in a quotation, attached
// file description, a second instruction, or a request for a new asset.
const previous = /^(?:请|请帮我|帮我|麻烦)?(?:继续|接着|再)(?:修改|编辑|调整|优化|处理|分析|整理|总结|剪辑|转写|改|修|剪|用|看)?(?:一下)?(?:本项目|当前项目|这个项目)?(?:里|中)?(?:的)?(?:(?:之前|上次|上回)(?:的)?(?:那一?[张幅份段个])?|那一?[张幅份段个])\s*(图片?|照片|海报|PDF|录音|音频|视频|影片)(?:吧)?[。！!]?$/iu

export function requestedMedia(text: string): Media | undefined {
  const noun = previous.exec(text)?.[1]?.toLowerCase()
  if (!noun) return
  if (noun === 'pdf') return 'pdf'
  if (noun === '音频' || noun === '录音') return 'audio'
  if (noun === '视频' || noun === '影片') return 'video'
  return 'image'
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
  return { id: asset.id, updated: asset.updatedAt, path, digest, size: asset.sizeBytes }
}

function select(proof: unknown, kind: Media, chat: string) {
  if (!proof || typeof proof !== 'object') return
  const { pinnedAssets: assets, assetsRevision } = proof as { pinnedAssets?: ProjectAsset[]; assetsRevision?: number }
  // A full page could hide another matching file. Count before checking
  // availability so a stale hit cannot silently redirect to a different one.
  if (!Array.isArray(assets) || assets.length >= PROJECT_ASSET_PINNED_INJECT_MAX || !Number.isSafeInteger(assetsRevision)) return
  const matches = assets.filter(a =>
    typeOf(normalizeMediaMime(a.mime ?? '')) === kind ||
    typeOf(fromExtension(a.containerPath ?? a.url ?? a.name)) === kind)
  if (matches.length !== 1) return
  const file = original(matches[0]!, kind, chat)
  return file && { ...file, assetsRevision }
}

/** Owner-scoped project endpoint only, never global media search. File bytes
 * stay local. A second master proof fences unpins and moves during hashing. */
export async function locatePinnedMedia(
  kind: Media, chat: string, turn: AbortSignal, current: () => boolean,
  read: (signal: AbortSignal) => Promise<unknown>,
): Promise<AssistantTail | undefined> {
  const signal = AbortSignal.any([turn, AbortSignal.timeout(150)])
  const valid = () => !signal.aborted && current()
  const source = select(await read(signal), kind, chat)
  if (!source || !valid() || await realpath(source.path) !== source.path) return
  const file = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!valid() || !before.isFile() || !before.size || (source.size != null && Number(before.size) !== source.size)) return
    const hash = createHash('sha256')
    const stream = file.createReadStream({ signal, autoClose: false, end: Number(before.size) - 1 })
    for await (const chunk of stream) hash.update(chunk)
    if (!valid() || hash.digest('hex') !== source.digest) return
    const fresh = select(await read(signal), kind, chat)
    if (!valid() || JSON.stringify(fresh) !== JSON.stringify(source)) return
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
