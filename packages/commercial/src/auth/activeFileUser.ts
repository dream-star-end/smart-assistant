/**
 * v3 file proxy — `requireUserVerifyDb` helper.
 */

import type { Pool } from 'pg'

export interface VerifiedUser {
  id: string
}

/**
 * `sub` 来自 JWT.sub(PG bigint 的字符串表示)。直接参数化,PG 自己做 bigint 解析。
 */
export async function requireUserVerifyDb(sub: string, pool: Pool): Promise<VerifiedUser | null> {
  const r = await pool.query<{ id: string }>(
    `SELECT id::text AS id
       FROM users
      WHERE id = $1::bigint
        AND role = 'user'
        AND status = 'active'
      LIMIT 1`,
    [sub],
  )
  if (r.rowCount === 0) return null
  return { id: r.rows[0]!.id }
}
