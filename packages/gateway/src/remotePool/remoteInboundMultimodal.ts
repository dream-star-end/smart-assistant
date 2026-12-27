/**
 * Builds the `TurnParams['input']` payload for inbound user messages (OCV5-893 B1).
 *
 * - For `remote-driver-v4` turns (`remote_pool` — Antigravity, Codex, CC) that include
 *   saved image attachments (`kind === 'image'`), preserves structured content blocks
 *   `[{ type: 'text', text }, { type: 'image', path, mimeType? }, ...]` so
 *   `RemoteContainerLane` materializes the trusted container paths into inline base64
 *   image blocks before dispatching to the remote driver (and fails closed when
 *   `supportsVision === false`, never silently dropping images).
 * - For local container turns (non-`remote-driver-v4`) or turns without saved images,
 *   returns `finalText` unchanged as a plain string (zero regression).
 */
import {
  isRemoteDriverExecutionBackend,
  modelHistorySemanticRole,
  type RemoteExecutionBackend,
} from '@openclaude/protocol'
import {
  latestEngineAssistantIndex,
  trimTrailingCurrentUserMessages,
} from '../contracts/historyWindow.js'
import {
  REMOTE_DRIVER_CONTRACT,
  isVisionTransportSupportedForDriver,
} from './driverContract.js'
import { normalizeDeclaredImageMime } from './remoteMediaMaterializer.js'

export interface InboundSavedMediaLike {
  readonly kind: string
  readonly path: string
  readonly mimeType?: string
  readonly name?: string
  readonly sizeHint?: string
}

export type RemoteInboundTurnBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; path: string; mimeType?: string; optional?: true }

export type InboundTurnSubmitPayload =
  | string
  | Array<{ type: string; [key: string]: unknown }>

export interface HistoricalRemoteImageRef {
  readonly path: string
  readonly mimeType?: string
}

export const DEFAULT_REMOTE_IMAGE_ONLY_TEXT = '请查看用户附带的图片并结合上下文回答。'
export const MAX_HISTORICAL_REMOTE_IMAGES = 4
export const DEFAULT_HISTORICAL_IMAGE_USER_TURNS = 2

const API_MEDIA_URL_PREFIX = '/api/media/'
const TRUSTED_UPLOADS_PREFIX = '/home/agent/.openclaude/uploads/'
const TRUSTED_GENERATED_PREFIX = '/home/agent/.openclaude/generated/'
const SAFE_MEDIA_FILENAME_RE = /^[A-Za-z0-9._@+=,-]{1,180}$/
const TRUSTED_HISTORY_IMAGE_PATH_RE =
  /\/home\/agent\/\.openclaude\/(?:uploads|generated)\/[A-Za-z0-9._@+=,-]{1,180}/g
const SUPPORTED_REMOTE_IMAGE_MIMES = new Set<string>(
  REMOTE_DRIVER_CONTRACT.media.supportedImageMimes,
)
const ALLOWED_REMOTE_IMAGE_EXTS = new Set<string>(REMOTE_DRIVER_CONTRACT.media.allowedMediaExts)

function hasWhitespaceOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return /\s/.test(value)
}

function trustedHistoryMediaPath(raw: string): string | null {
  const path = raw.trim()
  if (!path || path.includes('..') || hasWhitespaceOrControlChar(path)) return null
  for (const prefix of [TRUSTED_UPLOADS_PREFIX, TRUSTED_GENERATED_PREFIX]) {
    if (!path.startsWith(prefix)) continue
    const rest = path.slice(prefix.length)
    if (SAFE_MEDIA_FILENAME_RE.test(rest) && !rest.includes('..')) return path
  }
  return null
}

function trustedHistoryPathFromApiUrl(url: string): string | null {
  if (!url.startsWith(API_MEDIA_URL_PREFIX)) return null
  const raw = url.slice(API_MEDIA_URL_PREFIX.length).split(/[?#]/, 1)[0] ?? ''
  let filename: string
  try {
    filename = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (!SAFE_MEDIA_FILENAME_RE.test(filename) || filename.includes('..')) return null
  return trustedHistoryMediaPath(TRUSTED_UPLOADS_PREFIX + filename)
}

function hasAllowedImageExt(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.')
  if (dot < 0) return false
  return ALLOWED_REMOTE_IMAGE_EXTS.has(filePath.slice(dot).toLowerCase())
}

function extractImageRefsFromHistoryMessage(msg: Record<string, unknown>): HistoricalRemoteImageRef[] {
  const out: HistoricalRemoteImageRef[] = []
  if (Array.isArray(msg._media)) {
    for (const rawItem of msg._media) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
      const item = rawItem as Record<string, unknown>
      if (item.hidden === true || item.kind !== 'image') continue
      const path =
        (typeof item.path === 'string' ? trustedHistoryMediaPath(item.path) : null) ??
        (typeof item.url === 'string' ? trustedHistoryPathFromApiUrl(item.url) : null)
      if (!path) continue
      const rawMime = typeof item.mimeType === 'string' ? item.mimeType.trim() : ''
      if (rawMime) {
        const normalized = normalizeDeclaredImageMime(rawMime)
        if (!SUPPORTED_REMOTE_IMAGE_MIMES.has(normalized)) continue
        out.push({ path, mimeType: normalized })
      } else {
        out.push({ path })
      }
    }
  }
  if (out.length > 0) return out
  // Fallback for local storage engine-context rows where media attachments were
  // already projected into text/modelText lines without a structured `_media` array.
  const textParts = [
    typeof msg._modelText === 'string' ? msg._modelText : '',
    typeof msg.text === 'string' ? msg.text : '',
  ].filter(Boolean)
  for (const part of textParts) {
    TRUSTED_HISTORY_IMAGE_PATH_RE.lastIndex = 0
    for (const match of part.matchAll(TRUSTED_HISTORY_IMAGE_PATH_RE)) {
      const candidate = trustedHistoryMediaPath(match[0])
      if (candidate && hasAllowedImageExt(candidate)) {
        out.push({ path: candidate })
      }
    }
  }
  return out
}

export function collectRecentHistoricalRemoteImages(
  messages: readonly unknown[],
  currentUserText: string,
  opts?: {
    readonly maxRecentUserTurns?: number
    readonly maxImages?: number
  },
): HistoricalRemoteImageRef[] {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const maxRecentUserTurns = opts?.maxRecentUserTurns ?? DEFAULT_HISTORICAL_IMAGE_USER_TURNS
  const maxImages = opts?.maxImages ?? MAX_HISTORICAL_REMOTE_IMAGES
  if (maxImages <= 0) return []

  const trimmed = trimTrailingCurrentUserMessages([...messages], currentUserText)
  if (trimmed.length === 0) return []

  const lastAssistantIdx = latestEngineAssistantIndex(trimmed)
  const selectedUserMessages: Record<string, unknown>[] = []
  let answeredUserTurnsKept = 0
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const raw = trimmed[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const msg = raw as Record<string, unknown>
    if (msg.system === true) continue
    if (modelHistorySemanticRole(msg) !== 'user') continue
    if (i > lastAssistantIdx) {
      // Always include trailing unanswered user turns (e.g. failed prior turn before runner switch).
      selectedUserMessages.push(msg)
      continue
    }
    if (answeredUserTurnsKept < maxRecentUserTurns) {
      selectedUserMessages.push(msg)
      answeredUserTurnsKept += 1
    } else {
      break
    }
  }
  selectedUserMessages.reverse()

  const deduped = new Map<string, HistoricalRemoteImageRef>()
  for (const msg of selectedUserMessages) {
    for (const ref of extractImageRefsFromHistoryMessage(msg)) {
      if (deduped.has(ref.path)) {
        deduped.delete(ref.path)
      }
      deduped.set(ref.path, ref)
    }
  }
  const ordered = [...deduped.values()]
  return ordered.length > maxImages ? ordered.slice(-maxImages) : ordered
}

export function isRemoteVisionCarryoverEligible(input: {
  readonly executionBackend?: RemoteExecutionBackend | null
  readonly supportsVision?: boolean
  readonly runnerMultimodalInput?: 'native' | 'text-only'
}): boolean {
  if (!isRemoteDriverExecutionBackend(input.executionBackend)) return false
  if (
    !isVisionTransportSupportedForDriver(
      input.executionBackend.driverId,
      input.executionBackend.authorityEngine,
    )
  ) {
    return false
  }
  if (typeof input.supportsVision === 'boolean') {
    return input.supportsVision
  }
  return input.runnerMultimodalInput === 'native'
}

export function attachHistoricalRemoteImagesToPayload(input: {
  readonly payload: InboundTurnSubmitPayload
  readonly historyMessages: readonly unknown[]
  readonly currentUserText: string
  readonly executionBackend?: RemoteExecutionBackend | null
  readonly supportsVision?: boolean
  readonly runnerMultimodalInput?: 'native' | 'text-only'
  readonly maxRecentUserTurns?: number
  readonly maxImages?: number
}): InboundTurnSubmitPayload {
  if (
    !isRemoteVisionCarryoverEligible({
      executionBackend: input.executionBackend,
      supportsVision: input.supportsVision,
      runnerMultimodalInput: input.runnerMultimodalInput,
    })
  ) {
    return input.payload
  }

  const existingPaths = new Set<string>()
  let existingImageCount = 0
  if (Array.isArray(input.payload)) {
    for (const block of input.payload) {
      if (block.type === 'image' || block.type === 'image_ref' || block.type === 'blob_ref') {
        existingImageCount += 1
        if (typeof block.path === 'string' && block.path.trim()) {
          existingPaths.add(block.path.trim())
        }
      }
    }
  }

  const maxPerTurn = REMOTE_DRIVER_CONTRACT.media.maxImagesPerTurn
  const requestedCap = input.maxImages ?? MAX_HISTORICAL_REMOTE_IMAGES
  const availableSlots = Math.min(requestedCap, Math.max(0, maxPerTurn - existingImageCount))
  if (availableSlots <= 0) return input.payload

  const candidates = collectRecentHistoricalRemoteImages(
    input.historyMessages,
    input.currentUserText,
    {
      maxRecentUserTurns: input.maxRecentUserTurns,
      maxImages: availableSlots + existingPaths.size,
    },
  ).filter((img) => !existingPaths.has(img.path))
  if (candidates.length === 0) return input.payload

  const selected = candidates.length > availableSlots ? candidates.slice(-availableSlots) : candidates
  const optionalBlocks: RemoteInboundTurnBlock[] = selected.map((img) => ({
    type: 'image',
    path: img.path,
    ...(img.mimeType ? { mimeType: img.mimeType } : {}),
    optional: true,
  }))

  if (typeof input.payload === 'string') {
    return [{ type: 'text', text: input.payload }, ...optionalBlocks]
  }
  return [...input.payload, ...optionalBlocks]
}

export function buildRemoteInboundTurnPayload(input: {
  readonly finalText: string
  readonly savedMedia?: readonly InboundSavedMediaLike[]
  readonly executionBackend?: RemoteExecutionBackend | null
}): InboundTurnSubmitPayload {
  if (!isRemoteDriverExecutionBackend(input.executionBackend)) {
    return input.finalText
  }
  const images = (input.savedMedia ?? []).filter(
    (m) => m.kind === 'image' && typeof m.path === 'string' && m.path.trim().length > 0,
  )
  if (images.length === 0) {
    return input.finalText
  }
  const textBody =
    input.finalText.trim().length > 0 ? input.finalText : DEFAULT_REMOTE_IMAGE_ONLY_TEXT
  const blocks: RemoteInboundTurnBlock[] = [{ type: 'text', text: textBody }]
  for (const img of images) {
    const cleanMime = typeof img.mimeType === 'string' ? img.mimeType.trim() : ''
    blocks.push({
      type: 'image',
      path: img.path.trim(),
      ...(cleanMime ? { mimeType: cleanMime } : {}),
    })
  }
  return blocks
}
