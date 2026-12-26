/**
 * Personal container only. A receipt journal, never a job store or a billing
 * source. Separate SQLite file so no delegate schema bump or cross-writer lock.
 * Keys are scoped digests; no prompts, CLI ids, outputs, paths or model names.
 */
import { nativeReceiptMode } from './engine/nativeReceiptPolicy.js'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import type { NativeDelegation } from '@openclaude/protocol/teamCards'
import { reconcileNativeUsage, type NativeCoverage } from './nativeUsage.js'

export function nativeKey(...parts: (string | number)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export type ReceiptRow = {
  key: string
  owner: string
  request: string | null
  snapshot: NativeDelegation
  pending: number
}

export class NativeRunIndex {
  private db?: InstanceType<typeof Database>
  constructor(private readonly path: string) {}

  private open(): InstanceType<typeof Database> {
    if (this.db) return this.db
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const db = new Database(this.path, { timeout: 80 })
    try {
      db.pragma('journal_mode = WAL')
      db.exec(`
        CREATE TABLE IF NOT EXISTS native_turn (
          owner TEXT PRIMARY KEY, request TEXT, stop_requested INTEGER NOT NULL DEFAULT 0,
          closed INTEGER NOT NULL DEFAULT 0, parent_tokens INTEGER, touched INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS native_request ON native_turn(request);
        CREATE INDEX IF NOT EXISTS native_age ON native_turn(touched);
        CREATE TABLE IF NOT EXISTS native_receipt (
          key TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES native_turn(owner) ON DELETE CASCADE,
          engine TEXT NOT NULL, revision INTEGER NOT NULL, states TEXT NOT NULL, pending INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS native_owner ON native_receipt(owner);
        CREATE TABLE IF NOT EXISTS native_hold (
          key TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES native_turn(owner) ON DELETE CASCADE,
          engine TEXT NOT NULL, matched INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS native_hold_owner ON native_hold(owner);
        CREATE TABLE IF NOT EXISTS native_meter (
          receipt TEXT NOT NULL REFERENCES native_receipt(key) ON DELETE CASCADE,
          slot INTEGER NOT NULL, tokens INTEGER NOT NULL, PRIMARY KEY(receipt,slot)
        );
      `)
      db.pragma('foreign_keys = ON')
      this.db = db
      return db
    } catch (err) {
      db.close()
      throw err
    }
  }

  /** Consume a one-shot parent before starting its app-server. Even a simple
   * answer with no tool calls must fence retries on a new process/signal.
   * This is NOT a child reservation and must not reduce available slots. */
  claimManaged(owner: string, request: string): boolean {
    const db = this.open()
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM native_turn WHERE owner=? OR request=?').get(owner, request)) return false
      return db.prepare('INSERT INTO native_turn(owner, request, touched) VALUES (?,?,?)')
        .run(owner, request, Date.now()).changes === 1
    }).immediate()
  }

  /** Reserve before returning a hook decision. A journal outage, replay or
   * closed owner must never turn into a best-effort grant. */
  hold(owner: string, request: string, key: string, engine: string, placeholder: boolean,
       expectedCodexHolds?: number): boolean {
    const db = this.open()
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM native_turn WHERE request=? AND owner<>?').get(request, owner)) return false
      // The controlled Codex lane never adopts a previous process's open
      // owner. Check durable vs in-memory claims under the same write lock.
      if (nativeReceiptMode(engine) === 'managed-evidence') {
        const held = db.prepare('SELECT COUNT(*) AS n FROM native_hold WHERE owner=?').get(owner) as { n: number }
        if (held.n !== expectedCodexHolds || held.n >= 2) return false
      }
      const seen = db.prepare('SELECT engine,states FROM native_receipt WHERE key=?').get(key) as
        { engine: string; states: string } | undefined
      if (seen && (!placeholder || seen.engine !== engine || seen.states !== '[]')) return false
      db.prepare('INSERT OR IGNORE INTO native_turn(owner,request,touched) VALUES (?,?,?)')
        .run(owner, request, Date.now())
      db.prepare('UPDATE native_turn SET request=? WHERE owner=? AND request IS NULL AND closed=0 AND stop_requested=0')
        .run(request, owner)
      return db.prepare(`INSERT OR IGNORE INTO native_hold(key,owner,engine,matched)
        SELECT ?,owner,?,EXISTS(SELECT 1 FROM native_receipt WHERE key=? AND owner=? AND engine=?)
        FROM native_turn WHERE owner=? AND request=? AND closed=0 AND stop_requested=0`)
        .run(key, engine, key, owner, engine, owner, request).changes === 1
    }).immediate()
  }

  record({ key, owner, request, snapshot, pending }: ReceiptRow): void {
    const db = this.open()
    db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO native_turn(owner, request, touched) VALUES (?,?,?)')
        .run(owner, request, Date.now())
      if (request) db.prepare('UPDATE native_turn SET request=? WHERE owner=? AND request IS NULL').run(request, owner)
      db.prepare(`INSERT INTO native_receipt(key, owner, engine, revision, states, pending)
        VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
        revision=excluded.revision, states=excluded.states, pending=excluded.pending
        WHERE excluded.revision > native_receipt.revision AND excluded.engine=native_receipt.engine`)
        .run(key, owner, snapshot.engine, snapshot.revision, JSON.stringify(snapshot.members.map(m => m.state)), pending)
      db.prepare('UPDATE native_hold SET matched=1 WHERE key=? AND owner=? AND engine=?')
        .run(key, owner, snapshot.engine)
    })()
  }

  stop(owner: string): void {
    this.open().prepare('UPDATE native_turn SET stop_requested=1 WHERE owner=?').run(owner)
  }

  /** Private side channel for bound children, including receipts received
   * after the parent emitted its result. Never invent a new owner here. */
  evidence(owner: string, key: string, snapshot: NativeDelegation, slot: number, tokens?: number): void {
    if (nativeReceiptMode(snapshot.engine) !== 'managed-evidence' || !snapshot.members[slot]) return
    const db = this.open()
    db.transaction(() => {
      const states = snapshot.members.map(m => m.state)
      const pending = states.filter(s => !['completed', 'failed', 'interrupted'].includes(s)).length
      if (!snapshot.truncated) db.prepare(`UPDATE native_receipt SET revision=?,states=?,pending=?
        WHERE key=? AND owner=? AND engine='codex' AND revision<? AND pending>0`)
        .run(snapshot.revision, JSON.stringify(states), pending, key, owner, snapshot.revision)
      if (tokens && tokens > 0 && Number.isSafeInteger(tokens)) {
        db.prepare(`INSERT INTO native_meter(receipt,slot,tokens)
          SELECT key,?,? FROM native_receipt WHERE key=? AND owner=? AND engine='codex'
          ON CONFLICT(receipt,slot) DO UPDATE SET tokens=MAX(tokens,excluded.tokens)`)
          .run(slot, tokens, key, owner)
      }
    })()
  }

  usage(owner: string, coverage: NativeCoverage = 'unknown') {
    const db = this.open()
    const row = db.prepare('SELECT parent_tokens FROM native_turn WHERE owner=?').get(owner) as
      { parent_tokens: number | null } | undefined
    if (!row) return
    const members = db.prepare(`SELECT m.tokens FROM native_receipt r
      LEFT JOIN json_each(r.states) s ON true
      LEFT JOIN native_meter m ON m.receipt=r.key AND m.slot=s.key
      WHERE r.owner=? UNION ALL SELECT NULL FROM native_hold WHERE owner=? AND matched=0
      UNION ALL SELECT NULL FROM native_receipt WHERE owner=? AND json_array_length(states)>0
        AND pending>(SELECT COUNT(*) FROM json_each(states)
          WHERE value NOT IN ('completed','failed','interrupted'))`).all(owner, owner, owner) as { tokens: number | null }[]
    return reconcileNativeUsage(row.parent_tokens, members.map(m => m.tokens), coverage)
  }

  finish(owner: string, tokens?: number): void {
    const db = this.open()
    // One parent observation per turn, never SUM snapshots. Missing/zero
    // fallback is NULL. Child inclusion is unknown, not an independent debit.
    db.prepare('UPDATE native_turn SET closed=1, parent_tokens=?, touched=? WHERE owner=? AND closed=0')
      .run(tokens && Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null, Date.now(), owner)
    // Only resolved journals expire. Unknown is not a cancellation receipt.
    db.prepare(`DELETE FROM native_turn WHERE owner IN (
      SELECT t.owner FROM native_turn t WHERE closed=1 AND touched < ?
        AND NOT EXISTS (SELECT 1 FROM native_receipt r WHERE r.owner=t.owner AND r.pending>0)
        AND NOT EXISTS (SELECT 1 FROM native_hold h WHERE h.owner=t.owner AND h.matched=0)
      LIMIT 32)`).run(Date.now() - 30 * 86400000)
  }

  recover(request: string) {
    if (!this.db && !existsSync(this.path)) return undefined
    return this.open().prepare(`SELECT t.owner, t.stop_requested, t.parent_tokens,
      COALESCE(SUM(r.pending),0) + (SELECT COUNT(*) FROM native_hold h WHERE h.owner=t.owner AND h.matched=0) pending,
      COUNT(r.key) calls FROM native_turn t LEFT JOIN native_receipt r ON t.owner=r.owner
      WHERE t.request=? GROUP BY t.owner ORDER BY t.touched DESC LIMIT 1`).get(request) as
      { owner: string; stop_requested: number; parent_tokens: number | null; pending: number; calls: number } | undefined
  }

  close(): void {
    this.db?.close()
    this.db = undefined
  }
}
