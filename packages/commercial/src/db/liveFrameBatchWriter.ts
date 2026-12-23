import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  DISPATCH_LEASE_TTL_MS,
  touchDispatchLeaseOnLiveFrame,
} from "../dispatch/turnDispatchStore.js";
import {
  LiveFramePermanentConflictError,
  type PersistGatewayLiveFrameInput,
  extractSafeLiveStreamFactPointers,
  isProducerFenced,
  noteProducerFenceDrop,
  persistGatewayLiveFrame,
  registerProducerFence,
} from "./liveTurnFrames.js";
import { scheduleLiveUnitCheckpoint } from "./liveUnitCheckpoints.js";

/**
 * Thrown when a batch cannot take the single-transaction UNNEST fast-path
 * (e.g., cross-stream, non-monotonic frameSeq, terminal frame, legacy no-dispatch
 * stream, or stream-key namespace collision) so `_OutboundPersistQueueCoordinator`
 * falls back losslessly to per-frame `persistGatewayLiveFrame`.
 */
export class LiveFrameBatchFallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveFrameBatchFallbackError";
  }
}

interface PreparedBatchFrame {
  readonly frameSeq: number;
  readonly payload: Buffer;
  readonly payloadSha256: string;
}

interface BatchFactPointers {
  readonly hasStatus: boolean;
  readonly statusJson: string | null;
  readonly statusSeq: number;
  readonly hasUsage: boolean;
  readonly usageJson: string | null;
  readonly usageSeq: number;
}

function sha256(payload: Buffer): string {
  return createHash("sha256").update(payload).digest("hex");
}

function isTerminalFramePayload(payload: string): boolean {
  if (!payload.includes('"isFinal"') && !payload.includes('"outbound.error"')) {
    return false;
  }
  try {
    const parsed = JSON.parse(payload) as { type?: unknown; isFinal?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    return parsed.type === "outbound.error" || parsed.isFinal === true;
  } catch {
    return false;
  }
}

async function withTx<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
    throw error;
  } finally {
    client.release();
  }
}

async function retryOnSerializationFailure<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if ((code !== "40P01" && code !== "40001") || attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
  throw new Error("unreachable");
}

function validateAndPrepareBatch(
  inputs: readonly PersistGatewayLiveFrameInput[],
): {
  first: PersistGatewayLiveFrameInput;
  clientMessageId: string;
  frames: PreparedBatchFrame[];
  factPointers: BatchFactPointers;
} {
  const first = inputs[0]!;
  let hasStatus = false;
  let statusJson: string | null = null;
  let statusSeq = 0;
  let hasUsage = false;
  let usageJson: string | null = null;
  let usageSeq = 0;
  const frames: PreparedBatchFrame[] = [];

  for (let i = 0; i < inputs.length; i += 1) {
    const item = inputs[i]!;
    if (!Number.isSafeInteger(item.agentContainerId) || item.agentContainerId <= 0) {
      throw new TypeError("invalid agentContainerId");
    }
    if (!Number.isSafeInteger(item.frameSeq) || item.frameSeq <= 0) {
      throw new TypeError("invalid frameSeq");
    }
    if (
      item.uid !== first.uid ||
      item.sessionId !== first.sessionId ||
      item.agentContainerId !== first.agentContainerId ||
      item.sessionKey !== first.sessionKey ||
      item.clientMessageId === null ||
      item.clientMessageId !== first.clientMessageId
    ) {
      throw new LiveFrameBatchFallbackError(
        "live frame batch requires homogeneous stream identity and non-null clientMessageId",
      );
    }
    if (i > 0 && item.frameSeq <= inputs[i - 1]!.frameSeq) {
      throw new LiveFrameBatchFallbackError("live frame batch requires strictly increasing frameSeq");
    }
    if (isTerminalFramePayload(item.payload)) {
      throw new LiveFrameBatchFallbackError("live frame batch excludes terminal frames");
    }
    const ptr = extractSafeLiveStreamFactPointers(item.payload, item.frameSeq);
    if (ptr.isStatus) {
      hasStatus = true;
      statusJson = ptr.statusJson;
      statusSeq = item.frameSeq;
    }
    if (ptr.isUsage) {
      hasUsage = true;
      usageJson = ptr.usageJson;
      usageSeq = item.frameSeq;
    }
    const payload = Buffer.from(item.payload, "utf8");
    frames.push({
      frameSeq: item.frameSeq,
      payload,
      payloadSha256: sha256(payload),
    });
  }

  return {
    first,
    clientMessageId: first.clientMessageId!,
    frames,
    factPointers: { hasStatus, statusJson, statusSeq, hasUsage, usageJson, usageSeq },
  };
}

/**
 * Persist a contiguous, strictly-increasing, non-terminal batch of outbound
 * frames belonging to the same open dispatch stream inside a single PG
 * transaction using parameterized `UNNEST`.
 *
 * Cross-stream, terminal, legacy (`clientMessageId === null`), or conflicting
 * batches throw so `_OutboundPersistQueueCoordinator` falls back losslessly to
 * single-item `persistGatewayLiveFrame` in FIFO order.
 */
export async function persistGatewayLiveFrameBatch(
  pool: Pool,
  inputs: readonly PersistGatewayLiveFrameInput[],
): Promise<void> {
  if (inputs.length === 0) return;
  if (inputs.length === 1) {
    await persistGatewayLiveFrame(pool, inputs[0]!);
    return;
  }

  const { first, clientMessageId, frames, factPointers } = validateAndPrepareBatch(inputs);

  if (isProducerFenced({ sessionId: first.sessionId, clientMessageId })) {
    noteProducerFenceDrop("persist-memory");
    return;
  }

  const sessionUserId = `c:${first.uid.toString()}`;
  const persisted = await retryOnSerializationFailure(() => withTx(pool, async (client) => {
    const dispatch = (
      await client.query<{
        dispatch_id: string;
        attempt_no: number;
        status: string;
        producer_fenced_at: Date | null;
      }>(
        `SELECT dispatch_id::text,attempt_no,status,producer_fenced_at
           FROM turn_dispatches
          WHERE user_id=$1 AND session_id=$2 AND client_message_id=$3
          FOR UPDATE`,
        [first.uid.toString(), first.sessionId, clientMessageId],
      )
    ).rows[0] ?? null;

    if (dispatch === null) {
      throw new LiveFrameBatchFallbackError(
        "live frame batch requires existing turn_dispatch row; falling back to single-frame writer",
      );
    }

    const streamKey = `dispatch:${dispatch.dispatch_id}:${dispatch.attempt_no}`;
    if (dispatch.producer_fenced_at != null) {
      registerProducerFence({ dispatchId: dispatch.dispatch_id, sessionId: first.sessionId, clientMessageId });
      noteProducerFenceDrop("persist-pg");
      return { streamKey, live: false, checkpoint: false };
    }

    const finalizedTape = (
      await client.query<{ tape_id: string; status: string; tape_sha256: string }>(
        `SELECT tape_id,status,tape_sha256
           FROM client_session_turn_tapes
          WHERE dispatch_id=$1::uuid AND attempt_no=$2 AND finalized_at IS NOT NULL
          ORDER BY finalized_at DESC, tape_id DESC LIMIT 1`,
        [dispatch.dispatch_id, dispatch.attempt_no],
      )
    ).rows[0] ?? null;

    if (finalizedTape === null) {
      const restartCut = await client.query(
        `SELECT 1 FROM client_session_turn_tapes
          WHERE dispatch_id=$1::uuid AND attempt_no=$2 AND finalized_at IS NULL
            AND visible_at IS NOT NULL AND status='crashed'
            AND visible_head->>'errorCode'='SERVICE_RESTART'
          LIMIT 1`,
        [dispatch.dispatch_id, dispatch.attempt_no],
      );
      if ((restartCut.rowCount ?? 0) > 0) {
        return { streamKey, live: false, checkpoint: false };
      }
    }

    const stream = await client.query(
      `INSERT INTO client_session_live_streams
         (stream_key,session_id,user_id,client_message_id,dispatch_id,attempt_no,
          agent_container_id,source,projection_source,terminal_status,tape_id,tape_sha256,
          latest_turn_status_json,latest_turn_usage_json,latest_turn_status_seq,latest_turn_usage_seq)
       VALUES (
         $1,$2,$3,$4,$5::uuid,$6,$7,'gateway',$8,$9,$10,$11,$12::jsonb,$13::jsonb,
         CASE WHEN $16::boolean THEN $14::bigint ELSE 0 END,
         CASE WHEN $17::boolean THEN $15::bigint ELSE 0 END
       )
       ON CONFLICT (stream_key) DO UPDATE SET
         updated_at=NOW(),
         latest_turn_status_json=CASE
           WHEN $16::boolean AND (client_session_live_streams.latest_turn_status_seq IS NULL OR client_session_live_streams.latest_turn_status_seq <= $14::bigint)
             THEN EXCLUDED.latest_turn_status_json
           ELSE client_session_live_streams.latest_turn_status_json
         END,
         latest_turn_status_seq=CASE
           WHEN $16::boolean AND (client_session_live_streams.latest_turn_status_seq IS NULL OR client_session_live_streams.latest_turn_status_seq <= $14::bigint)
             THEN $14::bigint
           ELSE client_session_live_streams.latest_turn_status_seq
         END,
         latest_turn_usage_json=CASE
           WHEN $17::boolean AND (client_session_live_streams.latest_turn_usage_seq IS NULL OR client_session_live_streams.latest_turn_usage_seq <= $15::bigint)
             THEN EXCLUDED.latest_turn_usage_json
           ELSE client_session_live_streams.latest_turn_usage_json
         END,
         latest_turn_usage_seq=CASE
           WHEN $17::boolean AND (client_session_live_streams.latest_turn_usage_seq IS NULL OR client_session_live_streams.latest_turn_usage_seq <= $15::bigint)
             THEN $15::bigint
           ELSE client_session_live_streams.latest_turn_usage_seq
         END
       WHERE client_session_live_streams.session_id=EXCLUDED.session_id
         AND client_session_live_streams.user_id=EXCLUDED.user_id
         AND client_session_live_streams.agent_container_id IS NOT DISTINCT FROM EXCLUDED.agent_container_id
         AND client_session_live_streams.source='gateway'
         AND client_session_live_streams.client_message_id IS NOT DISTINCT FROM EXCLUDED.client_message_id
         AND client_session_live_streams.dispatch_id IS NOT DISTINCT FROM EXCLUDED.dispatch_id
         AND client_session_live_streams.attempt_no IS NOT DISTINCT FROM EXCLUDED.attempt_no
       RETURNING stream_key`,
      [
        streamKey, first.sessionId, sessionUserId, clientMessageId,
        dispatch.dispatch_id, dispatch.attempt_no, first.agentContainerId,
        finalizedTape ? "tape" : "live", finalizedTape?.status ?? null,
        finalizedTape?.tape_id ?? null, finalizedTape?.tape_sha256 ?? null,
        factPointers.statusJson, factPointers.usageJson,
        factPointers.statusSeq, factPointers.usageSeq,
        factPointers.hasStatus, factPointers.hasUsage,
      ],
    );
    if ((stream.rowCount ?? 0) !== 1) {
      throw new LiveFramePermanentConflictError("live frame stream identity conflict");
    }

    const inserted = await client.query<{ frame_seq: string | number }>(
      `INSERT INTO client_session_live_frames
         (stream_key,source,agent_container_id,session_key,frame_seq,payload,payload_sha256)
       SELECT $1::text,'gateway',$2::bigint,$3::text,u.frame_seq,u.payload,u.payload_sha256
       FROM UNNEST($4::bigint[],$5::bytea[],$6::text[]) AS u(frame_seq,payload,payload_sha256)
       ON CONFLICT (agent_container_id,session_key,frame_seq) WHERE source='gateway' DO NOTHING
       RETURNING frame_seq`,
      [
        streamKey, first.agentContainerId, first.sessionKey,
        frames.map((f) => f.frameSeq), frames.map((f) => f.payload), frames.map((f) => f.payloadSha256),
      ],
    );

    if ((inserted.rowCount ?? 0) < frames.length) {
      const insertedSeqs = new Set(inserted.rows.map((r) => String(r.frame_seq)));
      const missingSeqs = frames.filter((f) => !insertedSeqs.has(String(f.frameSeq))).map((f) => f.frameSeq);
      const existingRows = (
        await client.query<{ frame_seq: string | number; stream_key: string; payload_sha256: string; payload: Buffer }>(
          `SELECT frame_seq,stream_key,payload_sha256,payload
             FROM client_session_live_frames
            WHERE source='gateway' AND agent_container_id=$1::bigint AND session_key=$2::text
              AND frame_seq = ANY($3::bigint[])
            FOR UPDATE`,
          [first.agentContainerId, first.sessionKey, missingSeqs],
        )
      ).rows;
      const existingBySeq = new Map(existingRows.map((row) => [String(row.frame_seq), row]));
      for (const frame of frames) {
        if (insertedSeqs.has(String(frame.frameSeq))) continue;
        const existing = existingBySeq.get(String(frame.frameSeq));
        if (!existing) throw new LiveFrameBatchFallbackError("missing conflicting live frame row");
        if (existing.stream_key !== streamKey) throw new LiveFrameBatchFallbackError("live frame stream key collision");
        if (existing.payload_sha256 !== frame.payloadSha256 || !Buffer.from(existing.payload).equals(frame.payload)) {
          throw new LiveFramePermanentConflictError("live frame immutable payload conflict");
        }
      }
    }

    await touchDispatchLeaseOnLiveFrame(client, {
      userId: first.uid,
      sessionId: first.sessionId,
      clientMessageId,
      leaseTtlMs: DISPATCH_LEASE_TTL_MS,
    });
    return { streamKey, live: finalizedTape == null, checkpoint: true };
  }));

  if (persisted.checkpoint) {
    scheduleLiveUnitCheckpoint(pool, {
      sessionId: first.sessionId,
      userId: sessionUserId,
      streamKey: persisted.streamKey,
      live: persisted.live,
    });
  }
}
