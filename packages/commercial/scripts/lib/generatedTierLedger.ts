import type { PoolClient, Pool } from 'pg'
import { parseGcsVersion } from '../../src/agent-sandbox/coldGeneratedStore.js'
import { tryAcquireUserLifecycleLock } from '../../src/agent-sandbox/v3supervisor/namingAndLocks.js'
import type { ColdReceipt } from './generatedTierFile.js'

// Keep remote transfers outside lifecycle transactions. Never archive a file
// from a stale host after a move, or a user with a running container/turn.
export async function volumeIdle(db: Pick<PoolClient, 'query'>, uid: number, host: string) {
  const result = await db.query<{ allowed: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM agent_containers WHERE user_id=$1 AND state='active')
       AND NOT EXISTS (SELECT 1 FROM turn_dispatches
              WHERE user_id=$1 AND terminal_at IS NULL)
       AND (SELECT host_uuid=$2::uuid FROM agent_containers
              WHERE user_id=$1 AND runtime_kind='docker' AND runtime_channel='v5'
                AND state='vanished' AND container_internal_id IS NOT NULL
              ORDER BY id DESC LIMIT 1)
     ) AS allowed`,
    [String(uid), host],
  )
  return result.rows[0]?.allowed === true
}

export type LoadBackupOptions = {
  onlyNew?: boolean
  allowGcsBucket?: string
}

export async function loadBackup(
  db: Pool,
  uid: number,
  rel: string,
  onlyNewOrOpts: boolean | LoadBackupOptions = false,
): Promise<ColdReceipt | 'pinned' | null> {
  const opts: LoadBackupOptions =
    typeof onlyNewOrOpts === 'boolean' ? { onlyNew: onlyNewOrOpts } : onlyNewOrOpts
  const r = await db.query<{
    state: string
    sha256: string
    cold_blob_ref: string
    size_bytes: string
    orig_mtime_ms: string
    cooling: boolean
  }>(
    `SELECT state, sha256, cold_blob_ref, size_bytes, orig_mtime_ms,
            coalesce(rehydrated_at > now() - interval '30 days', false) AS cooling
       FROM cold_volume_files WHERE user_id=$1 AND rel_path=$2`,
    [String(uid), rel],
  )
  const row = r.rows[0]
  if (!row) return null
  // GCS copy mode never supersedes any existing ledger entry, even a
  // rehydrated legacy file past cooldown. Avoid uploading an orphan on conflict.
  if (opts.onlyNew) return 'pinned'
  if (opts.allowGcsBucket) {
    const parsed = parseGcsVersion(row.cold_blob_ref)
    if (row.cooling || row.state !== 'backed_up' || !parsed || parsed.bucket !== opts.allowGcsBucket)
      return 'pinned'
    return {
      uid,
      relPath: rel,
      sha256: row.sha256,
      ref: row.cold_blob_ref,
      size: Number(row.size_bytes),
      mtimeMs: Number(row.orig_mtime_ms),
    }
  }
  if (row.cooling || row.state === 'archived' || !/^ocv1:[0-9a-f]{64}$/.test(row.cold_blob_ref))
    return 'pinned'
  return row.state === 'backed_up'
    ? {
        uid,
        relPath: rel,
        sha256: row.sha256,
        ref: row.cold_blob_ref,
        size: Number(row.size_bytes),
        mtimeMs: Number(row.orig_mtime_ms),
      }
    : null
}

async function transaction(
  pool: Pool,
  uid: number,
  host: string,
  apply: (tx: PoolClient) => Promise<boolean>,
) {
  const tx = await pool.connect()
  let open = false
  try {
    await tx.query('BEGIN')
    open = true
    await tx.query("SET LOCAL lock_timeout = '500ms'")
    await tx.query("SET LOCAL statement_timeout = '3s'")
    if (
      !(await tryAcquireUserLifecycleLock(tx, uid)) ||
      !(await volumeIdle(tx, uid, host)) ||
      !(await apply(tx))
    )
      return false
    await tx.query('COMMIT')
    open = false
    return true
  } finally {
    let failed = false
    if (open)
      await tx.query('ROLLBACK').catch(() => {
        failed = true
      })
    tx.release(failed)
  }
}

export async function saveBackup(pool: Pool, host: string, record: ColdReceipt) {
  return transaction(pool, record.uid, host, async (tx) => {
    const res = await tx.query(
      `INSERT INTO cold_volume_files
       (user_id,rel_path,sha256,size_bytes,orig_mtime_ms,cold_blob_ref,state,archived_at)
       VALUES ($1,$2,$3,$4,$5,$6,'backed_up',now())
       ON CONFLICT (user_id,rel_path) DO UPDATE SET
         sha256=EXCLUDED.sha256,size_bytes=EXCLUDED.size_bytes,
         orig_mtime_ms=EXCLUDED.orig_mtime_ms,cold_blob_ref=EXCLUDED.cold_blob_ref,
         state='backed_up', archived_at=now()
       WHERE cold_volume_files.state IN ('backed_up','rehydrated')
         AND cold_volume_files.cold_blob_ref LIKE 'ocv1:%'
          AND cold_volume_files.cold_blob_ref NOT LIKE 'ocv1:gcs:%'
          AND EXCLUDED.cold_blob_ref NOT LIKE 'ocv1:gcs:%'
         AND (cold_volume_files.rehydrated_at IS NULL OR
              cold_volume_files.rehydrated_at <= now()-interval '30 days')`,
      [String(record.uid), record.relPath, record.sha256, record.size, record.mtimeMs, record.ref],
    )
    return res.rowCount === 1
  })
}

export async function promoteBackup(
  pool: Pool,
  host: string,
  r: ColdReceipt,
  detach: () => Promise<void>,
  opts?: { allowGcsBucket?: string },
) {
  // Default-closed for GCS refs unless the caller explicitly authorizes the
  // exact matching commercial GCS bucket (Stage 3 release policy).
  if (r.ref.startsWith('ocv1:gcs:')) {
    const parsed = parseGcsVersion(r.ref)
    if (!opts?.allowGcsBucket || !parsed || parsed.bucket !== opts.allowGcsBucket) return false
  }
  return transaction(pool, r.uid, host, async (tx) => {
    const result = await tx.query(
      `UPDATE cold_volume_files SET state='archived',archived_at=now(),rehydrated_at=NULL
       WHERE user_id=$1 AND rel_path=$2 AND sha256=$3 AND size_bytes=$4
         AND orig_mtime_ms=$5 AND cold_blob_ref=$6 AND state='backed_up'
         AND archived_at <= now()-interval '24 hours'
         AND (rehydrated_at IS NULL OR rehydrated_at <= now()-interval '30 days')`,
      [String(r.uid), r.relPath, r.sha256, r.size, r.mtimeMs, r.ref],
    )
    if (result.rowCount !== 1) return false
    await detach()
    return true
  })
}
