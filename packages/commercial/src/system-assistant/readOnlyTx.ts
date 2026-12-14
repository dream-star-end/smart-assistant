/** Single-connection PostgreSQL `BEGIN READ ONLY` transaction wrapper for L0 read operations. */
import type { Pool } from 'pg'
import type { QueryRunner } from '../db/queries.js'

const SQL_BEGIN_READ_ONLY = 'BEGIN READ ONLY'
const SQL_COMMIT = 'COMMIT'
const SQL_ROLLBACK = 'ROLLBACK'

export type PgReadOnlyPoolLike = Pick<Pool, 'connect'>
export type PgReadOnlySource = PgReadOnlyPoolLike | QueryRunner

/**
 * Distinguish a `pg.Pool` (or pool-like test double with `connect()`) from a checked-out
 * `PoolClient` / standalone `Client` / plain `QueryRunner`.
 *
 * Note: `pg.Client.prototype` also exposes `connect()`, so we explicitly exclude objects with
 * `release()` (checked-out `PoolClient`) or `escapeIdentifier()` (`pg.Client`).
 */
export function isPoolLike(source: unknown): source is PgReadOnlyPoolLike {
  if (source === null || typeof source !== 'object') return false
  const candidate = source as {
    connect?: unknown
    release?: unknown
    escapeIdentifier?: unknown
  }
  return (
    typeof candidate.connect === 'function' &&
    typeof candidate.release !== 'function' &&
    typeof candidate.escapeIdentifier !== 'function'
  )
}

/**
 * Execute a read callback strictly inside a single-connection `BEGIN READ ONLY` transaction when
 * given a `Pool`, or reuse an already-pinned `QueryRunner` / `PoolClient` directly (zero extra
 * `pool.connect()` and no nested `BEGIN` conflict).
 */
export async function withPgReadOnlyTx<T>(
  source: PgReadOnlySource,
  fn: (runner: QueryRunner) => Promise<T>,
): Promise<T> {
  if (!isPoolLike(source)) {
    return fn(source)
  }

  const client = await source.connect()
  let inTx = false
  try {
    await client.query(SQL_BEGIN_READ_ONLY)
    inTx = true
    const result = await fn(client)
    await client.query(SQL_COMMIT)
    inTx = false
    return result
  } catch (err) {
    if (inTx) {
      try {
        await client.query(SQL_ROLLBACK)
      } catch {
        /* ignore rollback failure so the original error propagates */
      }
    }
    throw err
  } finally {
    client.release()
  }
}
