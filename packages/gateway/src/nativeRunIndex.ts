/**
 * Personal container only. A receipt journal, never a job store or a billing
 * source. Separate SQLite file so no delegate schema bump or cross-writer lock.
 * Keys are scoped digests; no prompts, CLI ids, outputs, paths or model names.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import type { NativeDelegation } from '@openclaude/protocol/teamCards'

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
      `)
      db.pragma('foreign_keys = ON')
      this.db = db
      return db
    } catch (err) {
      db.close()
      throw err
    }
  }

  record({ key, owner, request, snapshot, pending }: ReceiptRow): void {
    const db = this.open()
    db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO native_turn(owner, request, touched) VALUES (?,?,?)')
        .run(owner, request, Date.now())
      db.prepare(`INSERT INTO native_receipt(key, owner, engine, revision, states, pending)
        VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
        revision=excluded.revision, states=excluded.states, pending=excluded.pending
        WHERE excluded.revision > native_receipt.revision AND excluded.engine=native_receipt.engine`)
        .run(key, owner, snapshot.engine, snapshot.revision, JSON.stringify(snapshot.members.map(m => m.state)), pending)
    })()
  }

  stop(owner: string): void {
    this.open().prepare('UPDATE native_turn SET stop_requested=1 WHERE owner=?').run(owner)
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
      LIMIT 32)`).run(Date.now() - 30 * 86400000)
  }

  recover(request: string) {
    if (!this.db && !existsSync(this.path)) return undefined
    return this.open().prepare(`SELECT t.owner, t.stop_requested, t.parent_tokens,
      SUM(r.pending) pending, COUNT(*) calls FROM native_turn t JOIN native_receipt r ON t.owner=r.owner
      WHERE t.request=? GROUP BY t.owner ORDER BY t.touched DESC LIMIT 1`).get(request) as
      { owner: string; stop_requested: number; parent_tokens: number | null; pending: number; calls: number } | undefined
  }

  close(): void {
    this.db?.close()
    this.db = undefined
  }
}
