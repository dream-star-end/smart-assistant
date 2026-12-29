import { basename } from 'node:path'
import type { CoreMemoryDocument } from './coreMemorySemanticShared.js'

const zhSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

/**
 * Extract archive lookup evidence without overly narrow synthetic regexes.
 * - Specific IDs (camelCase or alphanumeric tokens >= 5 chars) still require
 *   presence when absent from live candidates.
 * - Natural-language ASCII/Han queries (including punctuation, spaces,
 *   lowercase identifiers like postgresql/redis/stripe_webhook) delegate
 *   relevance scoring to memoryArchive's scoreArchivedCandidate.
 */
export function archiveEvidence(
  query: string,
  candidates?: readonly CoreMemoryDocument[],
): { requiredTerms: string[]; requireNamedTerm?: boolean } | undefined {
  const normalized = query.normalize('NFKC').trim()
  if (!normalized || normalized.length > 240) return
  const parts = normalized.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*|\p{Script=Han}+/giu) ?? []
  if (!parts.length) return
  const keys = [
    ...new Set(
      parts
        .filter(
          word =>
            word.length >= 5 &&
            (/[a-z][A-Z]/.test(word) || (/[a-z]/i.test(word) && /[0-9]/.test(word))),
        )
        .map(word => word.toLowerCase()),
    ),
  ]
  if (!candidates) return keys.length ? { requiredTerms: keys } : undefined

  // Segment Han runs into meaningful words (>=2 chars) while keeping ASCII/ID tokens intact.
  const terms: string[] = []
  const seen = new Set<string>()
  const push = (t: string) => {
    const low = t.toLowerCase()
    if (!seen.has(low)) {
      seen.add(low)
      terms.push(low)
    }
  }
  for (const part of parts) {
    if (/\p{Script=Han}/u.test(part)) {
      const segs = [...zhSegmenter.segment(part)]
        .filter(seg => seg.isWordLike && seg.segment.length >= 2)
        .map(seg => seg.segment)
      if (segs.length) segs.forEach(push)
      else if (part.length >= 2) push(part)
    } else if (part.length >= 2) {
      push(part)
    }
  }
  if (!terms.length) return

  if (keys.length) {
    for (const doc of candidates) {
      const text = (basename(doc.path) + '\n' + doc.content).normalize('NFKC').toLowerCase()
      if (keys.some(key => text.includes(key))) return
    }
    return { requiredTerms: terms }
  }

  // If an active document already matches all extracted query terms, keep live results.
  for (const doc of candidates) {
    const text = (basename(doc.path) + '\n' + doc.content).normalize('NFKC').toLowerCase()
    if (terms.every(term => text.includes(term))) return
  }
  return { requiredTerms: terms }
}
