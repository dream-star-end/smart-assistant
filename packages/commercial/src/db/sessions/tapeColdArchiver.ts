import type { Pool } from 'pg'
import { createLimitRegistry, type LimitOnHit, type LimitTier } from '@openclaude/kernel'
import { configRegistry } from '../../configRegistry/index.js'
import {
  type TapeColdBlobStore,
  decodeColdCasEnvelope,
  decodeTapePayload,
  encodeColdCasEnvelope,
  parseColdCasBlobRef,
} from '../tapePayloadCodec.js'
import { sha256Bytes, withTx } from './sqlHelpers.js'

const _lim = createLimitRegistry()
const reg = (id: string, value: number, unit: string, rationale: string, tier: LimitTier = 'L2_budget', onHit: LimitOnHit = 'fail_loud') => { _lim.register({ id, domain: 'commercial.tape_cold_archiver', tier, unit, rationale, onHit, owner: 'commercial-db', value }); return _lim.resolve(id) }

export const DEFAULT_TAPE_COLD_ARCHIVE_INTERVAL_MS = 6 * 60 * 60 * 1000
export const MIN_TAPE_COLD_ARCHIVE_INTERVAL_MS = 60_000
export const DEFAULT_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS = 30
export const MIN_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS = 1
export const MAX_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS = reg('commercial.tape_cold_archiver.max_older_than_days', 3650, 'days', 'Maximum configurable cold-archive retention age ceiling (10 years)')
export const DEFAULT_TAPE_COLD_ARCHIVE_BATCH_TAPES = 50
export const MAX_TAPE_COLD_ARCHIVE_BATCH_TAPES = reg('commercial.tape_cold_archiver.max_batch_tapes', 500, 'tapes', 'Maximum turn tapes archived per cold-archive batch to bound DB transactions')
export const DEFAULT_TAPE_COLD_ARCHIVE_MAX_CONSECUTIVE_FAILURES = 5
export const DEFAULT_TAPE_COLD_VACUUM_WATERMARK_ROWS = reg('commercial.tape_cold_archiver.default_vacuum_watermark_rows', 10_000, 'rows', 'Default archived-row watermark triggering out-of-transaction VACUUM ANALYZE', 'L2_budget', 'backpressure')
export const MAX_TAPE_COLD_VACUUM_WATERMARK_ROWS = reg('commercial.tape_cold_archiver.max_vacuum_watermark_rows', 10_000_000, 'rows', 'Maximum configurable archived-row watermark before VACUUM ANALYZE')

export interface TapeColdVacuumWatermarkInfo {
  readonly archivedRecordsSinceLastVacuum: number
  readonly thresholdRows: number
}

export type TapeColdVacuumWatermarkHook = (
  pool: Pool,
  info: TapeColdVacuumWatermarkInfo,
) => Promise<void>

export interface ArchiveColdTurnTapesOptions {
  store: TapeColdBlobStore
  olderThanDays?: number
  batchTapes?: number
  maxConsecutiveFailures?: number
  nowMs?: number
  vacuumWatermarkRows?: number
  onVacuumWatermark?: TapeColdVacuumWatermarkHook
  onError?: (err: unknown) => void
}

export interface ArchiveColdTurnTapesResult {
  archivedTapes: number
  archivedRecords: number
  reclaimedPayloadBytes: number
  skippedRecords: number
}

export interface TapeColdArchiverSchedulerOptions {
  pool: Pool
  store: TapeColdBlobStore
  enabled?: boolean
  intervalMs?: number
  olderThanDays?: number
  batchTapes?: number
  vacuumWatermarkRows?: number
  onVacuumWatermark?: TapeColdVacuumWatermarkHook
  runOnStart?: boolean
  onError?: (err: unknown) => void
  archiveFn?: (
    pool: Pool,
    options: ArchiveColdTurnTapesOptions,
  ) => Promise<ArchiveColdTurnTapesResult>
}

export interface TapeColdArchiverHandle {
  stop(): void
  runNow(): Promise<ArchiveColdTurnTapesResult>
}

const EMPTY_RESULT: ArchiveColdTurnTapesResult = {
  archivedTapes: 0,
  archivedRecords: 0,
  reclaimedPayloadBytes: 0,
  skippedRecords: 0,
}

function clampPositiveInt(
  value: string | number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = Number(value)
  if (!Number.isSafeInteger(raw) || raw < min) return fallback
  return Math.min(max, raw)
}

export function resolveTapeColdArchiveEnabled(envValue?: string): boolean {
  if (envValue === undefined) {
    return configRegistry.get<boolean>('commercial_tape_cold_archive_enabled')
  }
  if (!envValue) return false
  const trimmed = envValue.trim().toLowerCase()
  return trimmed === '1' || trimmed === 'true'
}

export function resolveTapeColdArchiveIntervalMs(envValue?: string | number): number {
  if (envValue === undefined) {
    return clampPositiveInt(
      configRegistry.get<number>('commercial_tape_cold_archive_interval_ms'),
      DEFAULT_TAPE_COLD_ARCHIVE_INTERVAL_MS,
      MIN_TAPE_COLD_ARCHIVE_INTERVAL_MS,
      30 * 24 * 60 * 60 * 1000,
    )
  }
  return clampPositiveInt(
    envValue,
    DEFAULT_TAPE_COLD_ARCHIVE_INTERVAL_MS,
    MIN_TAPE_COLD_ARCHIVE_INTERVAL_MS,
    30 * 24 * 60 * 60 * 1000,
  )
}

export function resolveTapeColdArchiveOlderThanDays(envValue?: string | number): number {
  if (envValue === undefined) {
    return clampPositiveInt(
      configRegistry.get<number>('commercial_tape_cold_archive_older_than_days'),
      DEFAULT_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS,
      MIN_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS,
      MAX_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS,
    )
  }
  return clampPositiveInt(
    envValue,
    DEFAULT_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS,
    MIN_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS,
    MAX_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS,
  )
}

export function resolveTapeColdArchiveBatchTapes(envValue?: string | number): number {
  if (envValue === undefined) {
    return clampPositiveInt(
      configRegistry.get<number>('commercial_tape_cold_archive_batch_tapes'),
      DEFAULT_TAPE_COLD_ARCHIVE_BATCH_TAPES,
      1,
      MAX_TAPE_COLD_ARCHIVE_BATCH_TAPES,
    )
  }
  return clampPositiveInt(
    envValue,
    DEFAULT_TAPE_COLD_ARCHIVE_BATCH_TAPES,
    1,
    MAX_TAPE_COLD_ARCHIVE_BATCH_TAPES,
  )
}

export function resolveTapeColdVacuumWatermarkRows(envValue?: string | number): number {
  const candidate =
    envValue === undefined
      ? configRegistry.get<number>('commercial_tape_cold_vacuum_watermark_rows')
      : envValue
  if (candidate === '' || candidate === undefined) {
    return DEFAULT_TAPE_COLD_VACUUM_WATERMARK_ROWS
  }
  const raw = Number(candidate)
  if (!Number.isSafeInteger(raw) || raw < 0) {
    return DEFAULT_TAPE_COLD_VACUUM_WATERMARK_ROWS
  }
  return Math.min(MAX_TAPE_COLD_VACUUM_WATERMARK_ROWS, raw)
}

/**
 * Non-transactional `VACUUM (ANALYZE)` executed strictly outside `BEGIN..COMMIT`
 * after cold-archived inline bytea columns cross the configured watermark.
 */
export async function runColdTapeRecordsVacuumAnalyze(pool: Pool): Promise<void> {
  if (typeof pool.query !== 'function') return
  await pool.query('VACUUM (ANALYZE) client_session_turn_tape_records')
}

interface ColdCandidateTapeRow {
  session_id: string
  user_id: string
  tape_id: string
}

export interface ColdCandidateRecordRow {
  ordinal: number
  content_sha256: string
  payload: Buffer
  payload_encoding: string
  visible_payload: Buffer | null
  visible_payload_encoding: string
  visible_content_sha256: string | null
}

interface VerifiedColdOffload {
  ordinal: number
  coldBlobRef: string
  rawPayloadBytes: number
  rawVisibleBytes: number | null
  reclaimedBytes: number
}

/** Copy only. No database writes or read-path changes; also used by the isolated drill. */
export async function prepareAndVerifyRecordOffload(
  record: ColdCandidateRecordRow,
  store: TapeColdBlobStore,
): Promise<VerifiedColdOffload> {
  const rawPayload = decodeTapePayload(record.payload, record.payload_encoding)
  if (sha256Bytes(rawPayload) !== record.content_sha256) {
    throw new Error(
      `[tapeColdArchiver] source payload SHA-256 mismatch at ordinal=${record.ordinal}`,
    )
  }
  let rawVisible: Buffer | null = null
  if (record.visible_payload !== null) {
    rawVisible = decodeTapePayload(record.visible_payload, record.visible_payload_encoding)
    if (
      record.visible_content_sha256 !== null &&
      sha256Bytes(rawVisible) !== record.visible_content_sha256
    ) {
      throw new Error(
        `[tapeColdArchiver] source visible_payload SHA-256 mismatch at ordinal=${record.ordinal}`,
      )
    }
  }
  const envelope = encodeColdCasEnvelope({
    payload: rawPayload,
    payloadSha256: record.content_sha256,
    visiblePayload: rawVisible,
    visibleContentSha256: record.visible_content_sha256,
  })
  const stored = await store.storePhysicalObject(envelope)
  // Verify the pointer we would actually persist, not just a separate receipt hash.
  if (parseColdCasBlobRef(stored.storageUri) !== stored.sha256 ||
      stored.sha256 !== sha256Bytes(envelope) || stored.sizeBytes !== envelope.length) {
    throw new Error(`[tapeColdArchiver] invalid CAS receipt at ordinal=${record.ordinal}`)
  }
  const targetVerifier = (
    store as TapeColdBlobStore & {
      verifyTargetPhysicalObject?: (sha256: string) => Promise<Buffer | null>
    }
  ).verifyTargetPhysicalObject
  const readBack =
    typeof targetVerifier === 'function'
      ? await targetVerifier.call(store, stored.sha256)
      : await store.readPhysicalObject(stored.sha256)
  if (!readBack) {
    throw new Error(`[tapeColdArchiver] CAS read-back missing for ${stored.sha256}`)
  }
  if (sha256Bytes(readBack) !== stored.sha256) {
    throw new Error(`[tapeColdArchiver] CAS read-back SHA-256 mismatch for ${stored.sha256}`)
  }
  const decoded = decodeColdCasEnvelope(readBack)
  if (decoded.payloadSha256 !== record.content_sha256 ||
      !decoded.payload.equals(rawPayload) ||
      (rawVisible === null ? decoded.visiblePayload !== null : !decoded.visiblePayload?.equals(rawVisible))) {
    throw new Error(`[tapeColdArchiver] CAS envelope payload hash mismatch for ${stored.sha256}`)
  }
  const reclaimedBytes =
    record.payload.length + (record.visible_payload ? record.visible_payload.length : 0)
  return {
    ordinal: record.ordinal,
    coldBlobRef: stored.storageUri,
    rawPayloadBytes: rawPayload.length,
    rawVisibleBytes: rawVisible ? rawVisible.length : null,
    reclaimedBytes,
  }
}

/**
 * Offload finalized cold turn tape records (older than olderThanDays, default 30d)
 * into CAS, verify SHA-256 read-back, and then replace large inline bytea columns
 * with empty placeholder + cold_blob_ref + 'cold_cas' encoding inside a short tx.
 */
async function archiveSingleColdTape(
  pool: Pool,
  tape: ColdCandidateTapeRow,
  options: ArchiveColdTurnTapesOptions,
): Promise<{ archivedRecords: number; reclaimedPayloadBytes: number; skippedRecords: number }> {
  const records = (
    await pool.query<ColdCandidateRecordRow>(
      `SELECT ordinal, content_sha256, payload, payload_encoding,
              visible_payload, visible_payload_encoding, visible_content_sha256
         FROM client_session_turn_tape_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
          AND payload_encoding <> 'cold_cas'
          AND (octet_length(payload) > 0 OR visible_payload IS NOT NULL)
        ORDER BY ordinal`,
      [tape.session_id, tape.user_id, tape.tape_id],
    )
  ).rows
  if (records.length === 0) {
    return { archivedRecords: 0, reclaimedPayloadBytes: 0, skippedRecords: 0 }
  }

  const skippedRecords = 0
  const verified: VerifiedColdOffload[] = []
  for (const rec of records) {
    try {
      verified.push(await prepareAndVerifyRecordOffload(rec, options.store))
    } catch (err) {
      // A partially readable target is not evidence that this tape can be recovered.
      options.onError?.(err)
      return { archivedRecords: 0, reclaimedPayloadBytes: 0, skippedRecords: records.length }
    }
  }

  let tapeArchived = 0
  let reclaimedPayloadBytes = 0
  await withTx(pool, async (client) => {
    const lockRow = (
      await client.query<{ finalized_at: string | null }>(
        `SELECT finalized_at::text
           FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
          FOR UPDATE`,
        [tape.session_id, tape.user_id, tape.tape_id],
      )
    ).rows[0]
    if (!lockRow || lockRow.finalized_at === null) return

    const ordinals = verified.map((v) => v.ordinal)
    const coldBlobRefs = verified.map((v) => v.coldBlobRef)
    const rawPayloadBytes = verified.map((v) => v.rawPayloadBytes)
    const rawVisibleBytes = verified.map((v) => v.rawVisibleBytes)
    const reclaimedByOrdinal = new Map(verified.map((v) => [v.ordinal, v.reclaimedBytes]))

    const res = await client.query<{ ordinal: number }>(
      `UPDATE client_session_turn_tape_records AS r
          SET cold_blob_ref = v.cold_blob_ref,
              payload = ''::bytea,
              payload_encoding = 'cold_cas',
              visible_payload = NULL,
              visible_payload_encoding = 'cold_cas',
              payload_bytes = COALESCE(r.payload_bytes, v.raw_payload_bytes),
              visible_payload_bytes = COALESCE(r.visible_payload_bytes, v.raw_visible_bytes)
         FROM unnest($4::int[], $5::text[], $6::int[], $7::int[])
              AS v(ordinal, cold_blob_ref, raw_payload_bytes, raw_visible_bytes)
        WHERE r.session_id = $1
          AND r.user_id = $2
          AND r.tape_id = $3
          AND r.ordinal = v.ordinal
          AND r.payload_encoding <> 'cold_cas'
        RETURNING r.ordinal`,
      [
        tape.session_id,
        tape.user_id,
        tape.tape_id,
        ordinals,
        coldBlobRefs,
        rawPayloadBytes,
        rawVisibleBytes,
      ],
    )
    tapeArchived = res.rowCount ?? 0
    for (const row of res.rows) {
      reclaimedPayloadBytes += reclaimedByOrdinal.get(row.ordinal) ?? 0
    }
  })

  return { archivedRecords: tapeArchived, reclaimedPayloadBytes, skippedRecords }
}

export async function archiveColdTurnTapes(
  pool: Pool,
  options: ArchiveColdTurnTapesOptions,
): Promise<ArchiveColdTurnTapesResult> {
  const olderThanDays = resolveTapeColdArchiveOlderThanDays(options.olderThanDays)
  const batchTapes = resolveTapeColdArchiveBatchTapes(options.batchTapes)
  const maxConsecutiveFailures = clampPositiveInt(
    options.maxConsecutiveFailures,
    DEFAULT_TAPE_COLD_ARCHIVE_MAX_CONSECUTIVE_FAILURES,
    1,
    MAX_TAPE_COLD_ARCHIVE_BATCH_TAPES,
  )
  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs = nowMs - olderThanDays * 24 * 60 * 60 * 1000

  const candidateTapes = (
    await pool.query<ColdCandidateTapeRow>(
      `SELECT t.session_id, t.user_id, t.tape_id
         FROM client_session_turn_tapes t
        WHERE t.finalized_at IS NOT NULL
          AND t.finalized_at < $1::bigint
          AND EXISTS (
            SELECT 1
              FROM client_session_turn_tape_records r
             WHERE r.session_id=t.session_id
               AND r.user_id=t.user_id
               AND r.tape_id=t.tape_id
               AND r.payload_encoding <> 'cold_cas'
               AND (octet_length(r.payload) > 0 OR r.visible_payload IS NOT NULL)
          )
        ORDER BY t.finalized_at ASC
        LIMIT $2`,
      [cutoffMs, batchTapes],
    )
  ).rows

  let archivedTapes = 0
  let archivedRecords = 0
  let reclaimedPayloadBytes = 0
  let skippedRecords = 0
  let consecutiveFailures = 0

  for (const tape of candidateTapes) {
    const res = await archiveSingleColdTape(pool, tape, options)
    skippedRecords += res.skippedRecords
    if (res.skippedRecords > 0) {
      consecutiveFailures += 1
      if (consecutiveFailures >= maxConsecutiveFailures) break
      continue
    }
    consecutiveFailures = 0
    if (res.archivedRecords > 0) {
      archivedTapes += 1
      archivedRecords += res.archivedRecords
      reclaimedPayloadBytes += res.reclaimedPayloadBytes
    }
  }

  if (
    options.vacuumWatermarkRows !== undefined &&
    options.vacuumWatermarkRows > 0 &&
    archivedRecords >= options.vacuumWatermarkRows
  ) {
    const vacuumHook = options.onVacuumWatermark ?? runColdTapeRecordsVacuumAnalyze
    try {
      await vacuumHook(pool, {
        archivedRecordsSinceLastVacuum: archivedRecords,
        thresholdRows: options.vacuumWatermarkRows,
      })
    } catch (err) {
      options.onError?.(err)
    }
  }

  return {
    archivedTapes,
    archivedRecords,
    reclaimedPayloadBytes,
    skippedRecords,
  }
}

function defaultOnError(err: unknown): void {
  console.warn('[tapeColdArchiver] tick failed:', err)
}

export function startTapeColdArchiver(
  opts: TapeColdArchiverSchedulerOptions,
): TapeColdArchiverHandle {
  const enabled = opts.enabled ?? resolveTapeColdArchiveEnabled()
  if (!enabled) {
    return {
      stop() {},
      runNow: async () => ({ ...EMPTY_RESULT }),
    }
  }

  const intervalMs = resolveTapeColdArchiveIntervalMs(opts.intervalMs)
  const olderThanDays = resolveTapeColdArchiveOlderThanDays(opts.olderThanDays)
  const batchTapes = resolveTapeColdArchiveBatchTapes(opts.batchTapes)
  const vacuumWatermarkRows = resolveTapeColdVacuumWatermarkRows(opts.vacuumWatermarkRows)
  const onVacuumWatermark = opts.onVacuumWatermark ?? runColdTapeRecordsVacuumAnalyze
  const archiveFn = opts.archiveFn ?? archiveColdTurnTapes
  const onError = opts.onError ?? defaultOnError
  const runOnStart = opts.runOnStart ?? false

  let stopped = false
  let running = false
  let archivedRecordsSinceLastVacuum = 0

  async function runOneTick(): Promise<ArchiveColdTurnTapesResult> {
    if (stopped || running) return { ...EMPTY_RESULT }
    running = true
    try {
      const res = await archiveFn(opts.pool, {
        store: opts.store,
        olderThanDays,
        batchTapes,
        vacuumWatermarkRows: 0,
        onError,
      })
      if (vacuumWatermarkRows > 0 && res.archivedRecords > 0) {
        archivedRecordsSinceLastVacuum += res.archivedRecords
        if (archivedRecordsSinceLastVacuum >= vacuumWatermarkRows) {
          const pending = archivedRecordsSinceLastVacuum
          archivedRecordsSinceLastVacuum = 0
          try {
            await onVacuumWatermark(opts.pool, {
              archivedRecordsSinceLastVacuum: pending,
              thresholdRows: vacuumWatermarkRows,
            })
          } catch (err) {
            onError(err)
          }
        }
      }
      return res
    } catch (err) {
      onError(err)
      return { ...EMPTY_RESULT }
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => {
    if (!stopped) void runOneTick()
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()

  if (runOnStart) void runOneTick()

  return {
    stop() {
      stopped = true
      clearInterval(timer)
    },
    runNow: runOneTick,
  }
}
