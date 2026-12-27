/** Shared session projections for PostgreSQL and SQLite. Never open a storage backend here. */
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import type { MessageLike } from './sessionReadContext.js'
export { selectEngineContextSuffix, type EngineContextReadOptions, type MessageLike } from './sessionReadContext.js'
export {
  UPLOAD_REFERENCE_MAX_BYTES,
  UPLOAD_REFERENCE_MAX_ROWS,
  UPLOAD_REFERENCE_MAX_MS,
  scanUploadReferenceRows,
  hydrateUploadReferenceMessages,
  type UploadReferenceOptions,
  type UploadReferenceRow,
  type UploadReferenceHydrator,
  type UploadDeferredPayload,
} from './sessionReadUploads.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L1_protocol', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'storage.sessions_types', tier, unit, rationale, onHit, owner: 'storage', value }); return _lim.resolve(id) }

export const SESSION_SEARCH_Q_MAX = reg('storage.sessions_types.session_search_q_max', 200, 'chars', 'Maximum search query string length accepted for session search', 'L1_protocol', 'truncate_with_ref')
export const SESSION_LIST_LIMIT_MAX = reg('storage.sessions_types.session_list_limit_max', 200, 'sessions', 'Maximum page size accepted when listing client sessions', 'L1_protocol', 'paginate')
export const LAST_MESSAGE_PREVIEW_MAX = reg('storage.sessions_types.last_message_preview_max', 80, 'chars', 'Maximum character length for sidebar last-message preview snippet', 'L1_protocol', 'truncate_with_ref')
export const LAST_MESSAGE_PREVIEW_TAIL_MAX = reg('storage.sessions_types.last_message_preview_tail_max', 20, 'messages', 'Maximum trailing messages inspected to extract last-message preview', 'L2_budget', 'truncate_with_ref')
export const MAX_SESSION_BYTES = reg('storage.sessions_types.max_session_bytes', 4 * 1024 * 1024, 'bytes', 'Maximum serialized session JSON payload size before archival spill', 'L0_physical', 'truncate_with_ref')

function stripControlChars(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    const isCtl =
      code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f
    if (!isCtl) out += input[i]
  }
  return out
}

/** Strip code fences, markdown images, HTML tags, line breaks and control chars. */
export function toPlainSessionText(raw: string): string {
  return stripControlChars(
    raw
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[\r\n]+/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

export function toLastMessagePreview(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const plain = toPlainSessionText(raw)
  if (!plain) return undefined
  return plain.length > LAST_MESSAGE_PREVIEW_MAX ? plain.slice(0, LAST_MESSAGE_PREVIEW_MAX) : plain
}

export const isValidOrderSeq = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function tapeOrdinalOf(message: MessageLike): number | null {
  if (typeof message._turnTapeId !== 'string' || message._turnTapeId.length === 0) return null
  if (
    typeof message._turnTapeOrdinal === 'number' &&
    Number.isSafeInteger(message._turnTapeOrdinal) &&
    message._turnTapeOrdinal >= 0
  ) {
    return message._turnTapeOrdinal
  }
  return null
}

/** Stable total order for persisted history. */
export function compareMessagesByOrder(a: MessageLike, b: MessageLike): number {
  const ao = isValidOrderSeq(a?._orderSeq) ? a._orderSeq : Number.MAX_SAFE_INTEGER
  const bo = isValidOrderSeq(b?._orderSeq) ? b._orderSeq : Number.MAX_SAFE_INTEGER
  if (ao !== bo) return ao - bo
  const atape = tapeOrdinalOf(a)
  const btape = tapeOrdinalOf(b)
  const arank = a._turnTapeProcess === true ? 0 : atape !== null ? 1 : 2
  const brank = b._turnTapeProcess === true ? 0 : btape !== null ? 1 : 2
  if (arank !== brank) return arank - brank
  if (atape !== null && btape !== null && atape !== btape) return atape - btape
  const at = typeof a?.ts === 'number' && Number.isFinite(a.ts) ? a.ts : 0
  const bt = typeof b?.ts === 'number' && Number.isFinite(b.ts) ? b.ts : 0
  return at - bt
}

function normalizeOldOrderSeqs<T extends MessageLike>(
  oldMsgs: readonly T[],
  floor: number,
  onWarn?: (message: string) => void,
): { oldById: Map<string, T & { _orderSeq: number }>; nextAlloc: number } {
  let maxExisting = floor
  for (const message of oldMsgs) {
    if (isValidOrderSeq(message?._orderSeq) && message._orderSeq > maxExisting) {
      maxExisting = message._orderSeq
    }
  }
  let alloc = maxExisting + 1
  const seenOld = new Set<number>()
  const duplicateOrderSeqs: number[] = []
  const oldById = new Map<string, T & { _orderSeq: number }>()
  for (const message of oldMsgs) {
    const orderSeq = message?._orderSeq
    let normalized: T & { _orderSeq: number }
    if (isValidOrderSeq(orderSeq) && !seenOld.has(orderSeq)) {
      seenOld.add(orderSeq)
      normalized = message as T & { _orderSeq: number }
    } else {
      if (isValidOrderSeq(orderSeq)) duplicateOrderSeqs.push(orderSeq)
      const assigned = alloc++
      seenOld.add(assigned)
      normalized = { ...message, _orderSeq: assigned } as T & { _orderSeq: number }
    }
    if (typeof normalized?.id === 'string' && !oldById.has(normalized.id)) {
      oldById.set(normalized.id, normalized)
    }
  }
  if (duplicateOrderSeqs.length > 0 && onWarn) {
    const unique = [...new Set(duplicateOrderSeqs)].sort((a, b) => a - b)
    onWarn(
      `${duplicateOrderSeqs.length} row(s) carried duplicate _orderSeq in oldMsgs ` +
        `(order ${unique.join(', ')}); kept first occurrence and reassigned duplicates`,
    )
  }
  return { oldById, nextAlloc: alloc }
}

/** Freeze the independent history-order axis. */
export function normalizeAndAssignOrderSeqs<T extends MessageLike>(
  oldMsgs: readonly T[],
  finalMsgs: readonly T[],
  currentArchivedThroughOrderSeq = 0,
  onWarn?: (message: string) => void,
): { messages: T[]; maxOrderSeq: number } {
  const floor = isValidOrderSeq(currentArchivedThroughOrderSeq)
    ? currentArchivedThroughOrderSeq
    : 0
  const { oldById, nextAlloc } = normalizeOldOrderSeqs(oldMsgs, floor, onWarn)
  let alloc = nextAlloc
  const used = new Set<number>()
  const stamped = finalMsgs.map((message, index) => {
    const old = typeof message?.id === 'string' ? oldById.get(message.id) : undefined
    let orderSeq = old?._orderSeq
    if (!isValidOrderSeq(orderSeq) || used.has(orderSeq)) orderSeq = alloc++
    used.add(orderSeq)
    const value =
      message._orderSeq === orderSeq ? message : ({ ...message, _orderSeq: orderSeq } as T)
    return { value, index }
  })
  stamped.sort((a, b) => compareMessagesByOrder(a.value, b.value) || a.index - b.index)
  let maxOrderSeq = floor
  const messages = stamped.map(({ value }) => {
    if (isValidOrderSeq(value._orderSeq) && value._orderSeq > maxOrderSeq) {
      maxOrderSeq = value._orderSeq
    }
    return value
  })
  return { messages, maxOrderSeq }
}

export function deriveOrderSeqsForRead<T extends MessageLike>(
  messages: readonly T[],
  currentArchivedThroughOrderSeq = 0,
): T[] {
  return normalizeAndAssignOrderSeqs(messages, messages, currentArchivedThroughOrderSeq).messages
}

export function deriveArchivedOrderSeqsForRead<T extends MessageLike>(messages: readonly T[]): T[] {
  return messages
    .map((message) => {
      if (isValidOrderSeq(message?._orderSeq)) return message
      const legacy = message?._seq
      return isValidOrderSeq(legacy) ? ({ ...message, _orderSeq: legacy } as T) : message
    })
    .map((value, index) => ({ value, index }))
    .sort((a, b) => compareMessagesByOrder(a.value, b.value) || a.index - b.index)
    .map(({ value }) => value)
}
