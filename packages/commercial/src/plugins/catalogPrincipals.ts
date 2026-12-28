import type { Pool } from 'pg'
import { getPool } from '../db/index.js'
import { assertFlavorIdentity } from '../flavor/assertFlavor.js'
import { configurePluginCatalog } from './catalogPolicy.js'

const SEED_AUTHOR_EMAIL = 'connectors-seed-author@system.openclaude'
const SEED_REVIEWER_EMAIL = 'connectors-seed-reviewer@system.openclaude'
const SYSTEM_PASSWORD_SENTINEL = '!openclaude-system-principal:connector-seed:v1!'

/** 幂等建/取系统用户；冲突账号必须逐字段证明就是预置主体，绝不提升/激活既有用户。 */
async function ensureSystemUser(
  email: string,
  role: 'user' | 'admin',
  pool: Pool,
): Promise<number> {
  await pool.query(
    `INSERT INTO users(email, password_hash, email_verified, role, status)
       VALUES ($1, $2, TRUE, $3, 'active')
     ON CONFLICT (email) DO NOTHING`,
    [email, SYSTEM_PASSWORD_SENTINEL, role],
  )
  const r = await pool.query<{
    id: string
    password_hash: string
    email_verified: boolean
    role: string
    status: string
  }>(
    `SELECT id::text AS id, password_hash, email_verified, role, status
       FROM users WHERE email = $1`,
    [email],
  )
  const row = r.rows[0]
  if (
    !row ||
    row.password_hash !== SYSTEM_PASSWORD_SENTINEL ||
    row.email_verified !== true ||
    row.role !== role ||
    row.status !== 'active'
  ) {
    throw new Error(`connector seed service principal collision: ${email}`)
  }
  return Number(row.id)
}

/**
 * 连接器 seed 的两个系统主体(作者 / 审核员,author≠reviewer)。官方市场连接器 seed
 * (`marketplace/seedOfficialConnectors.ts`,OCV5-402)复用同一对主体,不另造信任旁路。
 */
export async function ensureConnectorSeedPrincipals(
  pool: Pool = getPool(),
): Promise<{ author: number; reviewer: number }> {
  configurePluginCatalog(assertFlavorIdentity())
  const author = await ensureSystemUser(SEED_AUTHOR_EMAIL, 'user', pool)
  const reviewer = await ensureSystemUser(SEED_REVIEWER_EMAIL, 'admin', pool)
  return { author, reviewer }
}
