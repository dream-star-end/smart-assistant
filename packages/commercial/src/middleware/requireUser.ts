import type { Pool } from 'pg'

export { requireUserVerifyDb, type VerifiedUser } from '../auth/activeFileUser.js'

export type VerifiedAccount = { id: string; role: 'user' | 'admin' }

export async function requireActiveAccountVerifyDb(
  sub: string,
  allowedRoles: readonly ('user' | 'admin')[],
  pool: Pool,
): Promise<VerifiedAccount | null> {
  if (allowedRoles.length === 0) return null
  const r = await pool.query<{ id: string; role: string }>(
    `SELECT id::text AS id, role
       FROM users
      WHERE id = $1::bigint
        AND role = ANY($2::text[])
        AND status = 'active'
      LIMIT 1`,
    [sub, allowedRoles],
  )
  if (r.rowCount === 0) return null
  const row = r.rows[0]!
  // 运行时收窄(防 DB 类型漂移)
  if (row.role !== 'user' && row.role !== 'admin') return null
  return { id: row.id, role: row.role }
}
