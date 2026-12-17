import type { Pool, PoolClient } from "pg";
import { deleteLiveUnitCheckpoints } from "./liveUnitCheckpoints.js";
import { withTx } from "./liveFrameTransaction.js";

interface RetirementWindow {
  olderThanDays: number;
  batchSize: number;
  maxBatches: number;
  cutoffMs: number;
  streamScanLimit: number;
}

const STRICT_RETIRED_AT_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}(?::?\d{2})?)?$/;

/**
 * Strictly parse `provenance.retired_at` timestamps (ISO-8601 or PG `NOW()::text`)
 * with calendar validation (rejects invalid months/days like Feb 30 or trailing
 * garbage). Returns null for unparseable values — never guesses from updated_at
 * (OCV5-824 N1).
 */
export function parseStrictRetiredAtMs(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = STRICT_RETIRED_AT_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59
  ) {
    return null;
  }
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const tzRaw = match[8];
  let offsetMinutes = 0;
  if (tzRaw && tzRaw !== "Z") {
    const sign = tzRaw[0] === "-" ? -1 : 1;
    const digits = tzRaw.slice(1).replace(":", "");
    const tzH = Number(digits.slice(0, 2));
    const tzM = digits.length === 4 ? Number(digits.slice(2, 4)) : 0;
    if (tzH > 23 || tzM > 59) return null;
    offsetMinutes = sign * (tzH * 60 + tzM);
  }
  const fracMs = match[7] ? Number(match[7].slice(0, 3).padEnd(3, "0")) : 0;
  return check.getTime() + fracMs - offsetMinutes * 60_000;
}

export interface PruneRetiredLiveFramesResult {
  deletedFrames: number;
  prunedStreams: number;
  deletedStreams: number;
  retainedStreams: number;
  skippedInvalidRetiredAt: number;
}

const RETIRED_PRUNE_TAPE_RECOVERABLE_SQL = `(
  s.dispatch_id IS NOT NULL
  AND s.attempt_no IS NOT NULL
  AND s.stream_key = ('dispatch:' || s.dispatch_id::text || ':' || s.attempt_no::text)
  AND EXISTS (
    SELECT 1 FROM turn_dispatches d
     WHERE d.dispatch_id=s.dispatch_id
       AND ('c:' || d.user_id::text)=s.user_id
       AND d.session_id=s.session_id
       AND d.status='terminal'
  )
  AND NOT EXISTS (
    SELECT 1 FROM turn_recovery_jobs rj
     WHERE ('c:' || rj.user_id::text)=s.user_id
       AND rj.session_id=s.session_id
       AND rj.status IN ('queued','leased','sent','forwarded')
       AND (
         s.client_message_id IS NULL
         OR rj.source_client_message_id=s.client_message_id
         OR rj.root_client_message_id=s.client_message_id
         OR rj.dispatch_id=s.dispatch_id
       )
  )
  AND (
    (
      s.tape_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM client_session_turn_tapes t
         WHERE t.session_id=s.session_id
           AND t.user_id=s.user_id
           AND t.tape_id=s.tape_id
           AND t.finalized_at IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM client_session_turn_tape_records r
              WHERE r.session_id=t.session_id
                AND r.user_id=t.user_id
                AND r.tape_id=t.tape_id
                AND COALESCE(r.payload_bytes, octet_length(r.payload)) > 0
           )
           AND NOT EXISTS (
             SELECT 1 FROM client_session_live_frames fr
              WHERE fr.stream_key=s.stream_key
                AND floor(EXTRACT(EPOCH FROM fr.created_at)*1000)::bigint > t.finalized_at
           )
      )
    )
    OR EXISTS (
      SELECT 1 FROM client_session_turn_tapes t
       WHERE t.session_id=s.session_id
         AND t.user_id=s.user_id
         AND t.dispatch_id=s.dispatch_id
         AND t.attempt_no=s.attempt_no
         AND t.finalized_at IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM client_session_turn_tape_records r
            WHERE r.session_id=t.session_id
              AND r.user_id=t.user_id
              AND r.tape_id=t.tape_id
              AND COALESCE(r.payload_bytes, octet_length(r.payload)) > 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM client_session_live_frames fr
            WHERE fr.stream_key=s.stream_key
              AND floor(EXTRACT(EPOCH FROM fr.created_at)*1000)::bigint > t.finalized_at
         )
    )
  )
)`;

export async function pruneRetiredBatches(
  pool: Pool,
  { olderThanDays, batchSize, maxBatches, cutoffMs, streamScanLimit }: RetirementWindow,
): Promise<PruneRetiredLiveFramesResult> {
  const touched = new Set<string>();
  let deletedFrames = 0;
  let deletedStreams = 0;
  let retainedStreams = 0;
  let skippedInvalidRetiredAt = 0;
  let afterStreamKey: string | null = null;
  let frameBatchesUsed = 0;

  for (let scanPage = 0; scanPage < maxBatches; scanPage += 1) {
    const candidates: Array<{
      stream_key: string;
      user_id: string;
      session_id: string;
      retired_at_raw: string | null;
      tape_recoverable: boolean;
    }> = (
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Keyset pages advance from the previous last stream; each scan is LIMIT-bounded.
      // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- One fixed tape-recoverability predicate shared by discovery and recheck under lock.
      await pool.query<{
        stream_key: string;
        user_id: string;
        session_id: string;
        retired_at_raw: string | null;
        tape_recoverable: boolean;
      }>(
        `SELECT s.stream_key,
                s.user_id,
                s.session_id,
                s.provenance->>'retired_at' AS retired_at_raw,
                ${RETIRED_PRUNE_TAPE_RECOVERABLE_SQL} AS tape_recoverable
           FROM client_session_live_streams s
          WHERE s.source='gateway'
            AND s.provenance ? 'retired_at'
            AND s.updated_at < NOW() - ($2::integer * INTERVAL '1 day')
            AND ($3::text IS NULL OR s.stream_key > $3)
          ORDER BY s.stream_key ASC
          LIMIT $1`,
        [streamScanLimit, olderThanDays, afterStreamKey],
      )
    ).rows;
    if (candidates.length === 0) break;
    afterStreamKey = candidates[candidates.length - 1]!.stream_key;

    const groupsBySession = new Map<string, { numericUid: string; sessionId: string; streamKeys: string[] }>();
    for (const row of candidates) {
      const retiredAtMs = parseStrictRetiredAtMs(row.retired_at_raw);
      if (retiredAtMs === null) {
        skippedInvalidRetiredAt += 1;
        continue;
      }
      if (retiredAtMs >= cutoffMs) continue;
      if (row.tape_recoverable !== true) {
        retainedStreams += 1;
        continue;
      }
      const uidMatch = /^c:([1-9][0-9]*)$/.exec(row.user_id);
      if (!uidMatch) {
        retainedStreams += 1;
        continue;
      }
      const groupKey = `${uidMatch[1]}:${row.session_id}`;
      let group = groupsBySession.get(groupKey);
      if (!group) {
        group = { numericUid: uidMatch[1]!, sessionId: row.session_id, streamKeys: [] };
        groupsBySession.set(groupKey, group);
      }
      group.streamKeys.push(row.stream_key);
    }

    for (const group of groupsBySession.values()) {
      if (frameBatchesUsed >= maxBatches) break;
      await withTx(pool, async (client) => {
        // Coordinate strictly with turnRecoveryStore.lockRecoveryRoot / turnControlStore
        // on the exact same session-level advisory xact lock before re-verifying & deleting.
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtextextended(
             'oc_recovery_session:' || $1::text || ':' || $2, 0
           ))`,
          [group.numericUid, group.sessionId],
        );

        const locked = (
          // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- One fixed tape-recoverability predicate shared by discovery and recheck under lock.
          await client.query<{
            stream_key: string;
            retired_at_raw: string | null;
            tape_recoverable: boolean;
          }>(
            `SELECT s.stream_key,
                    s.provenance->>'retired_at' AS retired_at_raw,
                    ${RETIRED_PRUNE_TAPE_RECOVERABLE_SQL} AS tape_recoverable
               FROM client_session_live_streams s
              WHERE s.stream_key = ANY($1::text[])
                AND s.source='gateway'
                AND s.provenance ? 'retired_at'
                AND s.updated_at < NOW() - ($2::integer * INTERVAL '1 day')
              ORDER BY s.stream_key ASC
              FOR UPDATE`,
            [group.streamKeys, olderThanDays],
          )
        ).rows;

        const verifiedKeys: string[] = [];
        for (const row of locked) {
          const retiredAtMs = parseStrictRetiredAtMs(row.retired_at_raw);
          if (retiredAtMs === null) {
            skippedInvalidRetiredAt += 1;
            continue;
          }
          if (retiredAtMs >= cutoffMs) continue;
          if (row.tape_recoverable !== true) {
            retainedStreams += 1;
            continue;
          }
          verifiedKeys.push(row.stream_key);
        }
        if (verifiedKeys.length === 0) return;

        const txTouched = new Set<string>();
        while (frameBatchesUsed < maxBatches) {
          // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Deletes use all verified stream keys and LIMIT; count controls the shared batch budget.
          const res = await client.query<{ stream_key: string }>(
            `DELETE FROM client_session_live_frames
              WHERE record_id IN (
                SELECT f.record_id
                  FROM client_session_live_frames f
                 WHERE f.stream_key = ANY($1::text[])
                 LIMIT $2
              )
              RETURNING stream_key`,
            [verifiedKeys, batchSize],
          );
          const count = res.rowCount ?? 0;
          if (count === 0) break;
          frameBatchesUsed += 1;
          deletedFrames += count;
          for (const r of res.rows) {
            touched.add(r.stream_key);
            txTouched.add(r.stream_key);
          }
          if (count < batchSize) break;
        }
        if (txTouched.size > 0) {
          await deleteLiveUnitCheckpoints(client, [...txTouched]);
        }
        const delStreams = await client.query<{ stream_key: string }>(
          `DELETE FROM client_session_live_streams s
            WHERE s.stream_key = ANY($1::text[])
              AND s.source='gateway'
              AND s.projection_source='live'
              AND s.provenance ? 'retired_at'
              AND NOT EXISTS (
                SELECT 1 FROM client_session_live_frames f
                 WHERE f.stream_key=s.stream_key
              )
            RETURNING s.stream_key`,
          [verifiedKeys],
        );
        deletedStreams += delStreams.rowCount ?? 0;
      });
    }

    if (frameBatchesUsed >= maxBatches || candidates.length < streamScanLimit) break;
  }

  return {
    deletedFrames,
    prunedStreams: touched.size,
    deletedStreams,
    retainedStreams,
    skippedInvalidRetiredAt,
  };
}

interface LegacyRetiredCandidateRow {
  stream_key: string;
  user_id: string;
  session_id: string;
  retired_at_raw: string | null;
  legacy_eligible: boolean;
}

interface LegacyRetiredLockedRow {
  stream_key: string;
  retired_at_raw: string | null;
  legacy_eligible: boolean;
}

async function scanLegacyRetiredCandidates(
  pool: Pool,
  streamScanLimit: number,
  afterStreamKey: string | null,
  deadStreamFallbackDays: number,
  sessionInactiveDays: number,
): Promise<LegacyRetiredCandidateRow[]> {
  return (
    await pool.query<LegacyRetiredCandidateRow>(
      `SELECT s.stream_key,
              s.user_id,
              s.session_id,
              s.provenance->>'retired_at' AS retired_at_raw,
              (
                s.source='gateway'
                AND s.projection_source='live'
                AND s.dispatch_id IS NULL
                AND s.provenance ? 'retired_at'
                AND NOT EXISTS (
                  SELECT 1 FROM turn_dispatches d
                   WHERE d.session_id=s.session_id
                     AND ('c:' || d.user_id::text)=s.user_id
                     AND d.status IN ('accepted','admitted','rejecting')
                )
                AND NOT EXISTS (
                  SELECT 1 FROM turn_recovery_jobs rj
                   WHERE ('c:' || rj.user_id::text)=s.user_id
                     AND rj.session_id=s.session_id
                     AND rj.status IN ('queued','leased','sent','forwarded')
                )
                AND (
                  EXISTS (
                    SELECT 1 FROM client_session_turn_tapes t
                     WHERE t.session_id=s.session_id
                       AND t.user_id=s.user_id
                       AND t.finalized_at IS NOT NULL
                       AND EXISTS (
                         SELECT 1 FROM client_session_turn_tape_records r
                          WHERE r.session_id=t.session_id
                            AND r.user_id=t.user_id
                            AND r.tape_id=t.tape_id
                            AND COALESCE(r.payload_bytes, octet_length(r.payload)) > 0
                       )
                  )
                  OR (
                    COALESCE(
                      (SELECT MAX(fr.created_at) FROM client_session_live_frames fr WHERE fr.stream_key=s.stream_key),
                      s.updated_at
                    ) < NOW() - ($3::integer * INTERVAL '1 day')
                    AND NOT EXISTS (
                      SELECT 1 FROM client_sessions cs
                       WHERE cs.id=s.session_id
                         AND cs.user_id=s.user_id
                         AND GREATEST(cs.last_at, cs.updated_at) >=
                             floor(EXTRACT(EPOCH FROM (NOW() - ($4::integer * INTERVAL '1 day'))) * 1000)::bigint
                    )
                  )
                )
              ) AS legacy_eligible
         FROM client_session_live_streams s
        WHERE s.source='gateway'
          AND s.projection_source='live'
          AND s.dispatch_id IS NULL
          AND s.provenance ? 'retired_at'
          AND ($2::text IS NULL OR s.stream_key > $2)
        ORDER BY s.stream_key ASC
        LIMIT $1`,
      [streamScanLimit, afterStreamKey, deadStreamFallbackDays, sessionInactiveDays],
    )
  ).rows;
}

async function lockLegacyRetiredStreamsInTx(
  client: PoolClient,
  streamKeys: string[],
  deadStreamFallbackDays: number,
  sessionInactiveDays: number,
): Promise<LegacyRetiredLockedRow[]> {
  return (
    await client.query<LegacyRetiredLockedRow>(
      `SELECT s.stream_key,
              s.provenance->>'retired_at' AS retired_at_raw,
              (
                s.source='gateway'
                AND s.projection_source='live'
                AND s.dispatch_id IS NULL
                AND s.provenance ? 'retired_at'
                AND NOT EXISTS (
                  SELECT 1 FROM turn_dispatches d
                   WHERE d.session_id=s.session_id
                     AND ('c:' || d.user_id::text)=s.user_id
                     AND d.status IN ('accepted','admitted','rejecting')
                )
                AND NOT EXISTS (
                  SELECT 1 FROM turn_recovery_jobs rj
                   WHERE ('c:' || rj.user_id::text)=s.user_id
                     AND rj.session_id=s.session_id
                     AND rj.status IN ('queued','leased','sent','forwarded')
                )
                AND (
                  EXISTS (
                    SELECT 1 FROM client_session_turn_tapes t
                     WHERE t.session_id=s.session_id
                       AND t.user_id=s.user_id
                       AND t.finalized_at IS NOT NULL
                       AND EXISTS (
                         SELECT 1 FROM client_session_turn_tape_records r
                          WHERE r.session_id=t.session_id
                            AND r.user_id=t.user_id
                            AND r.tape_id=t.tape_id
                            AND COALESCE(r.payload_bytes, octet_length(r.payload)) > 0
                       )
                  )
                  OR (
                    COALESCE(
                      (SELECT MAX(fr.created_at) FROM client_session_live_frames fr WHERE fr.stream_key=s.stream_key),
                      s.updated_at
                    ) < NOW() - ($2::integer * INTERVAL '1 day')
                    AND NOT EXISTS (
                      SELECT 1 FROM client_sessions cs
                       WHERE cs.id=s.session_id
                         AND cs.user_id=s.user_id
                         AND GREATEST(cs.last_at, cs.updated_at) >=
                             floor(EXTRACT(EPOCH FROM (NOW() - ($3::integer * INTERVAL '1 day'))) * 1000)::bigint
                    )
                  )
                )
              ) AS legacy_eligible
         FROM client_session_live_streams s
        WHERE s.stream_key = ANY($1::text[])
          AND s.source='gateway'
          AND s.projection_source='live'
          AND s.dispatch_id IS NULL
          AND s.provenance ? 'retired_at'
        ORDER BY s.stream_key ASC
        FOR UPDATE`,
      [streamKeys, deadStreamFallbackDays, sessionInactiveDays],
    )
  ).rows;
}

export async function pruneLegacyRetiredBatches(
  pool: Pool,
  { olderThanDays, batchSize, maxBatches, cutoffMs, streamScanLimit, deadStreamFallbackDays, sessionInactiveDays }:
    RetirementWindow & { deadStreamFallbackDays: number; sessionInactiveDays: number },
): Promise<PruneRetiredLiveFramesResult> {
  const touched = new Set<string>();
  let deletedFrames = 0;
  let deletedStreams = 0;
  let retainedStreams = 0;
  let skippedInvalidRetiredAt = 0;
  let afterStreamKey: string | null = null;
  let frameBatchesUsed = 0;

  for (let scanPage = 0; scanPage < maxBatches; scanPage += 1) {
    const candidates = await scanLegacyRetiredCandidates(
      pool,
      streamScanLimit,
      afterStreamKey,
      deadStreamFallbackDays,
      sessionInactiveDays,
    );
    if (candidates.length === 0) break;
    afterStreamKey = candidates[candidates.length - 1]!.stream_key;

    const groupsBySession = new Map<string, { numericUid: string; sessionId: string; streamKeys: string[] }>();
    for (const row of candidates) {
      const retiredAtMs = parseStrictRetiredAtMs(row.retired_at_raw);
      if (retiredAtMs === null) {
        skippedInvalidRetiredAt += 1;
        continue;
      }
      if (retiredAtMs >= cutoffMs) continue;
      if (row.legacy_eligible !== true) {
        retainedStreams += 1;
        continue;
      }
      const uidMatch = /^c:([1-9][0-9]*)$/.exec(row.user_id);
      if (!uidMatch) {
        retainedStreams += 1;
        continue;
      }
      const groupKey = `${uidMatch[1]}:${row.session_id}`;
      let group = groupsBySession.get(groupKey);
      if (!group) {
        group = { numericUid: uidMatch[1]!, sessionId: row.session_id, streamKeys: [] };
        groupsBySession.set(groupKey, group);
      }
      group.streamKeys.push(row.stream_key);
    }

    for (const group of groupsBySession.values()) {
      if (frameBatchesUsed >= maxBatches) break;
      let keepDrainingGroup = true;
      while (keepDrainingGroup && frameBatchesUsed < maxBatches) {
        keepDrainingGroup = false;
        await withTx(pool, async (client) => {
          await client.query(
            `SELECT pg_advisory_xact_lock(hashtextextended(
               'oc_recovery_session:' || $1::text || ':' || $2, 0
             ))`,
            [group.numericUid, group.sessionId],
          );

          const locked = await lockLegacyRetiredStreamsInTx(
            client,
            group.streamKeys,
            deadStreamFallbackDays,
            sessionInactiveDays,
          );

          const verifiedKeys: string[] = [];
          for (const row of locked) {
            const retiredAtMs = parseStrictRetiredAtMs(row.retired_at_raw);
            if (retiredAtMs === null) {
              skippedInvalidRetiredAt += 1;
              continue;
            }
            if (retiredAtMs >= cutoffMs) continue;
            if (row.legacy_eligible !== true) {
              retainedStreams += 1;
              continue;
            }
            verifiedKeys.push(row.stream_key);
          }
          if (verifiedKeys.length === 0) return;

          const res = await client.query<{ stream_key: string }>(
            `DELETE FROM client_session_live_frames
              WHERE record_id IN (
                SELECT f.record_id
                  FROM client_session_live_frames f
                 WHERE f.stream_key = ANY($1::text[])
                 LIMIT $2
              )
              RETURNING stream_key`,
            [verifiedKeys, batchSize],
          );
          const count = res.rowCount ?? 0;
          if (count > 0) {
            frameBatchesUsed += 1;
            deletedFrames += count;
            const txTouched = new Set<string>();
            for (const r of res.rows) {
              touched.add(r.stream_key);
              txTouched.add(r.stream_key);
            }
            if (count < batchSize && txTouched.size > 0) {
              await deleteLiveUnitCheckpoints(client, [...txTouched]);
            }
          }

          if (count === batchSize) {
            // Release advisory xact lock after each 5000-row batch; continue in a fresh tx.
            keepDrainingGroup = true;
            return;
          }

          if (count === 0) {
            await deleteLiveUnitCheckpoints(client, verifiedKeys);
          }
          const delStreams = await client.query<{ stream_key: string }>(
            `DELETE FROM client_session_live_streams s
              WHERE s.stream_key = ANY($1::text[])
                AND s.source='gateway'
                AND s.projection_source='live'
                AND s.dispatch_id IS NULL
                AND s.provenance ? 'retired_at'
                AND NOT EXISTS (
                  SELECT 1 FROM client_session_live_frames f
                   WHERE f.stream_key=s.stream_key
                )
              RETURNING s.stream_key`,
            [verifiedKeys],
          );
          deletedStreams += delStreams.rowCount ?? 0;
        });
      }
    }

    if (frameBatchesUsed >= maxBatches || candidates.length < streamScanLimit) break;
  }

  return {
    deletedFrames,
    prunedStreams: touched.size,
    deletedStreams,
    retainedStreams,
    skippedInvalidRetiredAt,
  };
}
