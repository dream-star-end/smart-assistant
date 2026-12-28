import { basename } from 'node:path'
import type { CoreMemoryDocument } from './coreMemorySemanticShared.js'

/**
 * Without a live candidate, retain fuzzy topic search but never match only
 * a fragment of a specifically requested ID. To displace an unconfirmed
 * semantic neighbour, demand both an absent subject and independent archive
 * evidence for every term. An ordinary paraphrase must not trigger extra I/O.
 */
export function archiveEvidence(
  query: string,
  candidates?: readonly CoreMemoryDocument[],
): { requiredTerms: string[]; requireNamedTerm?: boolean } | undefined {
  const normalized = query.normalize('NFKC').trim()
  if (normalized.length > 160 || /\.md$/i.test(normalized)) return
  // Unsupported scripts must not silently disappear in a competition.
  if (/[\p{L}\p{N}]/u.test(normalized.replace(/[a-z0-9\p{Script=Han}]/giu, ''))) return
  const parts = normalized.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*|\p{Script=Han}+/giu) ?? []
  if (!parts.length || parts.length > 12) return
  const terms = [...new Set(parts.map(word => word.toLowerCase()))]
  const keys = parts.filter(word => word.length >= 5 &&
    (/[a-z][A-Z]/.test(word) || (/[a-z]/i.test(word) && /[0-9]/.test(word))),
  ).map(word => word.toLowerCase())
  if (!candidates) return keys.length ? { requiredTerms: keys } : undefined

  // A lowercased name must also appear as a distinct name in the archive,
  // not merely as a long generic word. Accept only contiguous Han phrases.
  let requireNamedTerm = false
  if (!keys.length && terms.length > 1) {
    keys.push(...terms.filter(word => /^[a-z]{12,}$/.test(word)))
    requireNamedTerm = true
  }
  if (!keys.length) {
    if (parts.length !== 1 || !/^\p{Script=Han}{6,}$/u.test(normalized)) return
    keys.push(terms[0]!)
  }
  // Check all authorized documents, not just the visible page. Weak evidence
  // about the same subject is sufficient to keep the current result.
  for (const doc of candidates) {
    const text = (basename(doc.path) + '\n' + doc.content).normalize('NFKC').toLowerCase()
    if (keys.some(key => text.includes(key))) return
  }
  return { requiredTerms: terms, requireNamedTerm }
}
