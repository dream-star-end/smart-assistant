import type { FeedbackEvent } from './taskFeedbackLedger.js'
import type { Goal } from './taskMemoryIntent.js'

const day = 86_400_000
const values = { match: 0.12, adopt: 0.21, approve: 0.5, correct: -1, rework: -0.38, misuse: -0.56 }
const explicit = (row: FeedbackEvent) => row.signal === 'approve' || row.signal === 'correct'

/** Only reorder already eligible candidates. One long chat cannot crowd out
 * independent tasks. A correction resets earlier inferred successes; later
 * unconfirmed matches cannot override it. Positive inferences need corroboration. */
export function feedbackScores(records: FeedbackEvent[], stage: Goal['stage'], now: number) {
  const notes = new Map<string, FeedbackEvent[]>()
  for (const row of records) {
    if (row.at > now || row.at <= now - 90 * day || row.stage !== stage) continue
    const group = notes.get(row.note) ?? []
    group.push(row)
    notes.set(row.note, group)
  }
  const weights = new Map<string, number>()
  for (const [note, history] of notes) {
    history.sort((a, b) => b.at - a.at || values[a.signal] - values[b.signal])
    const decisive = history.find(explicit)
    const weight = (e: FeedbackEvent) => values[e.signal] * 2 ** (-(now - e.at) / (day * (explicit(e) ? 45 : 21)))
    const independent = new Set<string>()
    let total = decisive ? weight(decisive) : 0
    let inferred = 0
    let support = 0
    for (const row of history) {
      if (decisive && row.at <= decisive.at) break
      if (independent.has(row.session)) continue
      independent.add(row.session)
      if (values[row.signal] < 0) total += weight(row)
      else { inferred += weight(row); support++ }
      if (independent.size >= 6) break
    }
    if (support >= 2 && !decisive && total === 0) total = inferred
    weights.set(note, Math.max(-1, Math.min(0.5, total)))
  }
  return weights
}
