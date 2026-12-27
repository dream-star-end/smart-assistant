import { digest } from '../contracts/engineRecallTopic.js'

// No broad text cache. This process-local overlay supplements the writer's
// cold hints after an authorized live read (including hand-edited notes).
// The scope is the exact Core index path (including the effective agent).
const recent = new Map<string, { until: number; ids: Set<string> }>()

export function referenceProbe(query: string, identifiers: (text: string) => Set<string>) {
  const wanted = identifiers(query.slice(0, 320))
  const pending = new Map<string, Set<string>>()
  let scope = ''
  let lookups: string[] = []
  const key = (row: string) => digest(`${scope}\0${row}`)
  const token = (id: string) => digest(`${scope}\0id:${id}`)
  return {
    wanted,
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
