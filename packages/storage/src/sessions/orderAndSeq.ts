import {
  type MessageLike,
  normalizeAndAssignOrderSeqs,
} from '../sessionRead.js'
export {
  isValidOrderSeq,
  compareMessagesByOrder,
  normalizeAndAssignOrderSeqs,
  deriveOrderSeqsForRead,
  deriveArchivedOrderSeqsForRead,
} from '../sessionRead.js'

const isValidSeq = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const _SEQ_CONTENT_IGNORE_FIELDS = new Set(['_seq', '_orderSeq', 'status'])

function stableStringifyForSeq(v: unknown): string | null {
  try {
    return JSON.stringify(v, (_k, val) => {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const keys = Object.keys(val)
          .sort()
          .filter((k) => !_SEQ_CONTENT_IGNORE_FIELDS.has(k))
        const sorted: Record<string, unknown> = {}
        for (const k of keys) sorted[k] = (val as Record<string, unknown>)[k]
        return sorted
      }
      return val
    })
  } catch {
    return null
  }
}

export function _messageContentEqualForSeq(a: MessageLike, b: MessageLike): boolean {
  const sa = stableStringifyForSeq(a)
  const sb = stableStringifyForSeq(b)
  if (sa === null || sb === null) return false
  return sa === sb
}

const _SEQ_WARN_INTERVAL_MS = 60_000
let _lastSeqWarnAt = 0

export function _warnSeqAnomaly(message: string): void {
  const now = Date.now()
  if (now - _lastSeqWarnAt < _SEQ_WARN_INTERVAL_MS) return
  _lastSeqWarnAt = now
  console.warn(`[sessionsDb._seq] normalizeAndAssignSeqs: ${message}`)
}

function normalizeOldSeqs<T extends MessageLike>(
  oldMsgs: readonly T[],
  currentNextSeq: number,
  onWarn?: (message: string) => void,
): { oldNormalized: Array<T & { _seq: number }>; nextSeq: number } {
  let maxValidSeq = 0
  let anyValidSeq = false
  for (const mm of oldMsgs) {
    const s = mm ? (mm as MessageLike)._seq : undefined
    if (isValidSeq(s)) {
      anyValidSeq = true
      if (s > maxValidSeq) maxValidSeq = s
    }
  }
  if (!anyValidSeq && currentNextSeq <= 1) {
    return {
      oldNormalized: oldMsgs.map(
        (m, idx) => ({ ...(m as object), _seq: idx + 1 }) as T & { _seq: number },
      ),
      nextSeq: oldMsgs.length + 1,
    }
  }
  let alloc = Math.max(currentNextSeq, maxValidSeq + 1)
  const seenSeqs = new Set<number>()
  const duplicateSeqs: number[] = []
  const oldNormalized = oldMsgs.map((m) => {
    const s = m ? (m as MessageLike)._seq : undefined
    if (isValidSeq(s) && !seenSeqs.has(s)) {
      seenSeqs.add(s)
      return m as T & { _seq: number }
    }
    if (isValidSeq(s)) duplicateSeqs.push(s)
    const assigned = alloc++
    seenSeqs.add(assigned)
    return { ...(m as object), _seq: assigned } as T & { _seq: number }
  })
  if (duplicateSeqs.length > 0 && onWarn) {
    const uniq = [...new Set(duplicateSeqs)].sort((a, b) => a - b)
    onWarn(
      `${duplicateSeqs.length} row(s) carried duplicate _seq in oldMsgs (seq ${uniq.join(', ')}); ` +
        `kept first occurrence, reassigned duplicates above ${maxValidSeq}`,
    )
  }
  return { oldNormalized, nextSeq: alloc }
}

function assignFinalSeqs<T extends MessageLike>(
  oldNormalized: ReadonlyArray<T & { _seq: number }>,
  finalMsgs: readonly T[],
  startNextSeq: number,
): { out: T[]; nextSeq: number; maxSeq: number } {
  const oldById = new Map<string, T & { _seq: number }>()
  for (const m of oldNormalized) {
    if (m && typeof m.id === 'string') oldById.set(m.id, m)
  }
  let nextSeq = startNextSeq
  const out: T[] = new Array(finalMsgs.length)
  for (let i = 0; i < finalMsgs.length; i++) {
    const m = finalMsgs[i] as T & { _seq?: number }
    const mId = typeof m?.id === 'string' ? m.id : null
    const old = mId ? oldById.get(mId) : undefined
    if (old && _messageContentEqualForSeq(m, old)) {
      out[i] = m._seq === old._seq ? m : { ...m, _seq: old._seq }
    } else {
      out[i] = { ...m, _seq: nextSeq }
      nextSeq++
    }
  }
  let maxSeq = 0
  for (const m of out) {
    const s = (m as MessageLike)._seq
    if (typeof s === 'number' && s > maxSeq) maxSeq = s
  }
  return { out, nextSeq, maxSeq }
}

export function normalizeAndAssignSeqs<T extends MessageLike>(
  oldMsgs: readonly T[],
  finalMsgs: readonly T[],
  currentNextSeq: number,
  onWarn?: (message: string) => void,
  currentArchivedThroughOrderSeq = 0,
): { messages: T[]; nextSeq: number; maxSeq: number } {
  const { oldNormalized, nextSeq: afterOld } = normalizeOldSeqs(oldMsgs, currentNextSeq, onWarn)
  const { out, nextSeq, maxSeq } = assignFinalSeqs(oldNormalized, finalMsgs, afterOld)
  const ordered = normalizeAndAssignOrderSeqs(
    oldNormalized,
    out,
    currentArchivedThroughOrderSeq,
    onWarn,
  )
  return { messages: ordered.messages, nextSeq, maxSeq }
}

export function hasInvisibleMessageRemoval(
  oldMessages: readonly MessageLike[],
  finalMessages: readonly MessageLike[],
): boolean {
  const remainingById = new Map<string, number>()
  const remainingAnonymous = new Set<MessageLike>()
  for (const message of finalMessages) {
    if (typeof message?.id === 'string') {
      remainingById.set(message.id, (remainingById.get(message.id) ?? 0) + 1)
    } else if (message && typeof message === 'object') {
      remainingAnonymous.add(message)
    }
  }
  for (const message of oldMessages) {
    if (typeof message?.id === 'string') {
      const count = remainingById.get(message.id) ?? 0
      if (count === 0) return true
      remainingById.set(message.id, count - 1)
    } else if (!remainingAnonymous.has(message)) {
      return true
    }
  }
  return false
}

export function hasInvisibleHistoryMutation(
  oldMessages: readonly MessageLike[],
  finalMessages: readonly MessageLike[],
  visibleMessages: readonly MessageLike[],
): boolean {
  if (hasInvisibleMessageRemoval(oldMessages, finalMessages)) return true

  const oldSeqById = new Map<string, number | undefined>()
  for (const message of oldMessages) {
    if (typeof message?.id === 'string' && !oldSeqById.has(message.id)) {
      oldSeqById.set(message.id, typeof message._seq === 'number' ? message._seq : undefined)
    }
  }
  const visibleVersions = new Set<string>()
  const visibleAnonymous = new Set<MessageLike>()
  for (const message of visibleMessages) {
    if (typeof message?.id === 'string' && typeof message._seq === 'number') {
      visibleVersions.add(`${message.id}\u0000${message._seq}`)
    } else if (message && typeof message === 'object') {
      visibleAnonymous.add(message)
    }
  }
  for (const message of finalMessages) {
    if (typeof message?.id === 'string') {
      const oldSeq = oldSeqById.get(message.id)
      const seq = typeof message._seq === 'number' ? message._seq : undefined
      if (oldSeq !== seq && !visibleVersions.has(`${message.id}\u0000${String(seq)}`)) return true
    } else if (!visibleAnonymous.has(message)) {
      return true
    }
  }
  return false
}
