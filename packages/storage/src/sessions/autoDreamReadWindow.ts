import { setImmediate as yieldToChat } from 'node:timers/promises'
import type { getSessionsDb } from './sqliteHandle.js'

type Db = Awaited<ReturnType<typeof getSessionsDb>>
type Marker = { seq: number; session_id: string; turn_idx: number }
type Address = { id: number; sid: string; idx: number }
type Row = { role: string; content: string }

// FTS5 session_id and turn_idx are UNINDEXED. A separate full synchronous scan
// per turn stalls chat for seconds on a mature volume. Resolve only row numbers
// in bounded slices, without holding a transaction across event-loop yields.
// The returned reader is private to this pass; it does not cache message text.
export async function locateDreamTurns(
  db: Db, rows: Marker[], selected: number[], preview?: { rowBudget: number; signal: AbortSignal; partial: boolean },
) {
  const wanted = new Set(selected)
  const bySeq = new Map<number, Marker>()
  const bySession = new Map<string, Map<number, number[]>>()
  for (const row of rows) {
    if (!wanted.has(row.seq)) continue
    bySeq.set(row.seq, row)
    let turns = bySession.get(row.session_id)
    if (!turns) bySession.set(row.session_id, turns = new Map())
    turns.set(row.turn_idx, [])
  }
  if (!bySeq.size) return () => null
  const end = (db.prepare('SELECT rowid AS id FROM sessions_fts ORDER BY rowid DESC LIMIT 1')
    .get() as { id: number } | undefined)?.id ?? 0
  // better-sqlite3 binds JS numbers as REAL. FTS5 applies REAL bounds
  // after scanning the prefix, turning a page walk into a quadratic scan.
  const page = db.prepare(`SELECT rowid AS id,session_id AS sid,turn_idx AS idx FROM sessions_fts
    WHERE rowid>CAST(? AS INTEGER) AND rowid<=CAST(? AS INTEGER) ORDER BY rowid LIMIT 128`)
  // Only settings previews can stop early. Paid attempts must still
  // independently prove the complete pair, even for very old records.
  let cursor = preview ? Math.max(0, end - preview.rowBudget) : 0
  if (preview && cursor > 0) preview.partial = true
  while (cursor < end) {
    if (preview?.signal.aborted) { preview.partial = true; return () => null }
    const addresses = page.all(cursor, end) as Address[]
    if (!addresses.length) break
    for (const { id, sid, idx } of addresses) {
      const matches = bySession.get(sid)?.get(idx)
      if (matches && matches.length < 3) matches.push(id)
      cursor = id
    }
    if (cursor < end) await yieldToChat()
  }
  // An append while the scan yielded cannot introduce a second pair. A
  // deletion, replacement or reassignment must still pass the live checks.
  const newer = db.prepare('SELECT 1 FROM sessions_fts WHERE rowid>CAST(? AS INTEGER) AND session_id=? AND turn_idx=? LIMIT 1')
  // A settings read may inspect role pairs, never message bodies.
  const pair = db.prepare(`SELECT role,${preview ? "'' AS content" : 'content'} FROM sessions_fts WHERE rowid IN (?,?)
    AND session_id=? AND turn_idx=? ORDER BY rowid`)
  return (seq: number) => {
    const row = bySeq.get(seq)
    if (!row) return null
    const { session_id: sid, turn_idx: idx } = row
    const ids = bySession.get(sid)?.get(idx)
    if (ids?.length !== 2 || newer.get(end, sid, idx)) return null
    const turns = pair.all(ids[0], ids[1], sid, idx) as Row[]
    if (turns.length !== 2 || turns[0]?.role !== 'user' || turns[1]?.role !== 'assistant') return null
    return { user: turns[0].content, assistant: turns[1].content }
  }
}
