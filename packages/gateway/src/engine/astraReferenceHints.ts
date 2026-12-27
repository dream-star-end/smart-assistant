import { digest } from '../contracts/engineRecallTopic.js'

// No broad text cache. Only machine-like references already observed during
// authorized candidate verification can suggest a file for a *new* live read.
// The scope is the exact Core index path (including the effective agent).
const recent = new Map<string, { until: number; ids: Set<string> }>()
const references = /\b(?:[a-z]{3,12}-\d{3,9}|[a-f0-9]{8,40})\b/gi
function identifiers(text: string) {
  const ids = new Set<string>()
  for (const [id] of text.matchAll(references)) {
    if (/[a-z]/i.test(id) && /\d/.test(id)) ids.add(id.toLowerCase())
    if (ids.size === 8) break
  }
  return ids
}

export function referenceProbe(query: string) {
  const wanted = identifiers(query.slice(0, 320))
  const pending = new Map<string, Set<string>>()
  let scope = ''
  let lookups: string[] = []
  const key = (row: string) => digest(`${scope}\0${row}`)
  const token = (id: string) => digest(`${scope}\0id:${id}`)
  return {
    bind(indexPath: string) {
      scope = indexPath
      lookups = [...wanted].map(token)
    },
    possible(row: string) {
      if (!wanted.size || !recent.size) return false
      const note = recent.get(key(row))
      if (!note || note.until <= Date.now()) return false
      return lookups.some((id) => note.ids.has(id))
    },
    verify(row: string, body: string) {
      const ids = identifiers(body.slice(0, 2048))
      pending.set(key(row), new Set([...ids].map(token)))
      // Project only the caller's own reference after an exact live match.
      // Never expose a body snippet, cached value or model-written annotation.
      return [...wanted].find((id) => ids.has(id))
    },
    // Publish only after the façade has rechecked revocation and eligibility.
    publish() {
      const now = Date.now()
      for (const [k, note] of recent) if (note.until <= now) recent.delete(k)
      for (const [k, ids] of pending) {
        recent.delete(k)
        if (ids.size) recent.set(k, { until: now + 5 * 60_000, ids })
      }
      while (recent.size > 256) recent.delete(recent.keys().next().value!)
    },
  }
}
