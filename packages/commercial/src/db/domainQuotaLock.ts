import { SystemOperationRejected } from '../types/systemOperationRejected.js'
import { query, type QueryRunner } from './queries.js'

export const REMOTE_MCP_QUOTA_LOCK_DOMAIN = 'remote-mcp'

export function hasControlChar(s: string, allowWhitespace: boolean): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const n = s.charCodeAt(i)
    if (n === 127) return true
    if (n < 32 && (!allowWhitespace || (n !== 9 && n !== 10 && n !== 13))) return true
  }
  return false
}

/**
 * Acquire a transaction-scoped PG advisory lock for quota serialization (P0 v2.1 §3.5 Stage 6).
 * Shared across HTTP handlers and Agent `withPgActionReceipt` transactions using the same domain/key.
 */
export async function acquireDomainQuotaLock(
  runner: QueryRunner,
  domain: string,
  key: string,
): Promise<void> {
  if (
    typeof domain !== 'string' ||
    domain.length === 0 ||
    domain.length > 128 ||
    hasControlChar(domain, false) ||
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > 256 ||
    hasControlChar(key, false)
  ) {
    throw new SystemOperationRejected('INVALID_INPUT')
  }
  await query(
    "SELECT pg_advisory_xact_lock(hashtextextended('oc-quota:' || $1 || ':' || $2, 6100329))",
    [domain, key],
    runner,
  )
}
