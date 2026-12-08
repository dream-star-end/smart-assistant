import { createHash } from "node:crypto";
import {
  type LiveFrameInput,
  type SessionSnapshot,
  type LiveUnitState,
  type LiveUnitsPage,
  type ReduceLiveFramesOptions,
  type ServeLiveUnitsOptions,
  assembleLiveUnitsFromState,
  continueReduceLiveFrames,
  fallbackLiveUnitsPage,
  reduceLiveFrames,
  streamGenerationFromLineage,
} from "@openclaude/protocol";
import type { Pool, PoolClient } from "pg";
import {
  DISPATCH_LEASE_TTL_MS,
  touchDispatchLeaseOnLiveFrame,
} from "../dispatch/turnDispatchStore.js";
import {
  LIVE_UNIT_CHECKPOINT_STATEMENT_TIMEOUT_MS,
  deleteLiveUnitCheckpoints,
  isLiveUnitCheckpointDegraded,
  loadOpenDispatchLiveUnitCheckpoint,
  markLiveUnitCheckpointDegraded,
  scheduleLiveUnitCheckpoint,
  upsertLiveUnitCheckpoint,
} from "./liveUnitCheckpoints.js";
import { decodeTapePayloadAsync } from "./tapePayloadCodec.js";

export const LIVE_UNITS_READ_MAX_ROWS = 4_000;
export const LIVE_UNITS_READ_MAX_BYTES = 8 * 1024 * 1024;

/** OCV5-57 audit r1 B3: in-process producer fence + terminal cache. */
export const PRODUCER_FENCE_TTL_MS = 6 * 60 * 60_000;
export const PRODUCER_FENCE_CAP = 4096;
const PRODUCER_FENCE_LOG_EVERY_MS = 30_000;

type ProducerFenceEntry = { expiresAtMs: number };
const producerFences = new Map<string, ProducerFenceEntry>();
let producerFenceDropCount = 0;
let lastProducerFenceDropLogMs = 0;

function fenceKeyDispatch(dispatchId: string): string {
  return `d:${dispatchId}`;
}
function fenceKeyCmid(sessionId: string, clientMessageId: string): string {
  return `c:${sessionId}:${clientMessageId}`;
}

function pruneProducerFences(nowMs: number): void {
  for (const [key, entry] of producerFences) {
    if (entry.expiresAtMs <= nowMs) producerFences.delete(key);
  }
  while (producerFences.size > PRODUCER_FENCE_CAP) {
    const oldest = producerFences.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    producerFences.delete(oldest);
  }
}

export function registerProducerFence(input: {
  dispatchId: string;
  sessionId: string;
  clientMessageId: string;
  nowMs?: number;
}): void {
  const nowMs = input.nowMs ?? Date.now();
  pruneProducerFences(nowMs);
  const entry = { expiresAtMs: nowMs + PRODUCER_FENCE_TTL_MS };
  const keys = [fenceKeyDispatch(input.dispatchId)];
  if (input.sessionId && input.clientMessageId) {
    keys.push(fenceKeyCmid(input.sessionId, input.clientMessageId));
  }
  for (const key of keys) {
    producerFences.delete(key);
    producerFences.set(key, entry);
  }
  pruneProducerFences(nowMs);
}

export function isProducerFenced(input: {
  dispatchId?: string | null;
  sessionId?: string | null;
  clientMessageId?: string | null;
  nowMs?: number;
}): boolean {
  const nowMs = input.nowMs ?? Date.now();
  const keys: string[] = [];
  if (input.dispatchId) keys.push(fenceKeyDispatch(input.dispatchId));
  if (input.sessionId && input.clientMessageId) {
    keys.push(fenceKeyCmid(input.sessionId, input.clientMessageId));
  }
  for (const key of keys) {
    const entry = producerFences.get(key);
    if (!entry) continue;
    if (entry.expiresAtMs <= nowMs) {
      producerFences.delete(key);
      continue;
    }
    producerFences.delete(key);
    producerFences.set(key, entry);
    return true;
  }
  return false;
}

export function shouldForwardLiveFrameToBrowser(input: {
  dispatchId?: string | null;
  sessionId?: string | null;
  clientMessageId?: string | null;
}): boolean {
  return !isProducerFenced(input);
}

export function noteProducerFenceDrop(source: string): void {
  producerFenceDropCount += 1;
  const nowMs = Date.now();
  if (nowMs - lastProducerFenceDropLogMs < PRODUCER_FENCE_LOG_EVERY_MS) return;
  lastProducerFenceDropLogMs = nowMs;
  console.warn(
    `[producer-fence] dropped leftover frames source=${source} count=${producerFenceDropCount}`,
  );
}

export function resetProducerFenceForTests(): void {
  producerFences.clear();
  producerFenceDropCount = 0;
  lastProducerFenceDropLogMs = 0;
}

export function producerFenceSizeForTests(): number {
  return producerFences.size;
}

export function producerFenceDropCountForTests(): number {
  return producerFenceDropCount;
}


export interface PersistGatewayLiveFrameInput {
  uid: bigint;
  sessionId: string;
  clientMessageId: string | null;
  agentContainerId: number;
  sessionKey: string;
  frameSeq: number;
  payload: string;
}

export interface ClientSessionLiveFrame {
  recordId: string;
  streamKey: string;
  source: "gateway" | "rollout_import";
  clientMessageId: string | null;
  payload: unknown;
}

export interface ClientSessionLiveFramePage {
  snapshot?: SessionSnapshot | null;
  frames: ClientSessionLiveFrame[];
  nextCursor: string | null;
  hasMore: boolean;
  /** True when this page starts after earlier frames on the current open dispatch. */
  hasMoreBefore: boolean;
  streamClientMessageIds: string[];
  hasTapeProjection: boolean;
  /** tape 投影版本水位(tape 投影流计数,单调递增)。见 readClientSessionLiveFrames。 */
  tapeProjectionVersion: number;
}

export type ReadClientSessionLiveFramesOptions = {
  /** Opt-in last-page read. after=0 still pages forward unless this is set. */
  seekTail?: boolean;
  readSnapshot?: (client: PoolClient) => Promise<SessionSnapshot | null>;
};

/** Hot GET live-frames only reads live streams of in-flight dispatches. */
const OPEN_DISPATCH_STREAM_SQL = `s.projection_source='live'
            AND EXISTS (
              SELECT 1
                FROM turn_dispatches d
               WHERE d.session_id=s.session_id
                 AND d.status IN ('accepted','admitted','rejecting')
                 AND s.stream_key LIKE 'dispatch:' || d.dispatch_id::text || ':%'
            )`;

function sha256(payload: Buffer): string {
  return createHash("sha256").update(payload).digest("hex");
}

function hasPgUnsafeJsonString(value: unknown): boolean {
  if (typeof value === "string") {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code === 0) return true;
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          continue;
        }
        return true;
      }
      if (code >= 0xdc00 && code <= 0xdfff) return true;
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(hasPgUnsafeJsonString);
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (hasPgUnsafeJsonString(k) || hasPgUnsafeJsonString(v)) return true;
    }
  }
  return false;
}

function toPgSafeJsonString(value: unknown): string | null {
  try {
    if (hasPgUnsafeJsonString(value)) return null;
    const serialized = JSON.stringify(value);
    if (!serialized || serialized.includes("\\u0000")) return null;
    return serialized;
  } catch {
    return null;
  }
}

export interface LiveStreamFactPointers {
  isStatus: boolean;
  statusJson: string | null;
  isUsage: boolean;
  usageJson: string | null;
}

/**
 * Extract PG-JSONB-safe latest turn_status / turn_usage pointer snapshots from
 * one outbound wire payload. Fast-paths out via substring probe so ordinary
 * text/tool delta frames incur zero JSON.parse overhead. Payloads containing
 * NUL or lone surrogates still set `isStatus`/`isUsage = true` with `null` JSON
 * so `persistGatewayLiveFrame` advances `latest_turn_*_seq` and invalidates any
 * older cached JSONB pointer (B5 freshness).
 */
export function extractSafeLiveStreamFactPointers(
  payloadStr: string,
  frameSeq: number,
): LiveStreamFactPointers {
  const maybeStatus = payloadStr.includes('"outbound.turn_status"');
  const maybeUsage = payloadStr.includes('"outbound.turn_usage"');
  if (!maybeStatus && !maybeUsage) {
    return { isStatus: false, statusJson: null, isUsage: false, usageJson: null };
  }
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(payloadStr) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { isStatus: false, statusJson: null, isUsage: false, usageJson: null };
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return { isStatus: false, statusJson: null, isUsage: false, usageJson: null };
  }
  if (parsed.type === "outbound.turn_status") {
    const statusPayload: Record<string, unknown> = {
      frameSeq,
      type: "outbound.turn_status",
      status: parsed.status ?? null,
    };
    if (parsed.retry !== undefined) statusPayload.retry = parsed.retry;
    if (parsed.detail !== undefined) statusPayload.detail = parsed.detail;
    return {
      isStatus: true,
      statusJson: toPgSafeJsonString(statusPayload),
      isUsage: false,
      usageJson: null,
    };
  }
  if (
    parsed.type === "outbound.turn_usage" &&
    parsed.usage !== null &&
    typeof parsed.usage === "object" &&
    !Array.isArray(parsed.usage)
  ) {
    return {
      isStatus: false,
      statusJson: null,
      isUsage: true,
      usageJson: toPgSafeJsonString({ frameSeq, usage: parsed.usage }),
    };
  }
  return { isStatus: false, statusJson: null, isUsage: false, usageJson: null };
}

/**
 * Retrying the same live-frame journal write cannot resolve an identity or
 * immutable-payload conflict. The bridge duck-types this exact flag so these
 * permanent conflicts do not poison the outbound ordering barrier or close
 * the browser socket.
 */
export class LiveFramePermanentConflictError extends Error {
  readonly liveFramePermanentConflict = true as const;

  constructor(message: string) {
    super(message);
    this.name = "LiveFramePermanentConflictError";
  }
}

async function withTx<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  beginSql = "BEGIN",
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(beginSql);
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

/**
 * Persist one exact stamped container frame before it is eligible for browser
 * delivery.  The bridge serializes calls per container/session namespace;
 * this transaction additionally makes cross-tab duplicate writers strictly
 * idempotent and rejects same-identity/different-payload corruption.
 */
export async function persistGatewayLiveFrame(
  pool: Pool,
  input: PersistGatewayLiveFrameInput,
): Promise<void> {
  if (!Number.isSafeInteger(input.agentContainerId) || input.agentContainerId <= 0) {
    throw new TypeError("invalid agentContainerId");
  }
  if (!Number.isSafeInteger(input.frameSeq) || input.frameSeq <= 0) {
    throw new TypeError("invalid frameSeq");
  }
  if (isProducerFenced({
    sessionId: input.sessionId,
    clientMessageId: input.clientMessageId,
  })) {
    noteProducerFenceDrop("persist-memory");
    return;
  }
  const payload = Buffer.from(input.payload, "utf8");
  const payloadSha256 = sha256(payload);
  const sessionUserId = `c:${input.uid.toString()}`;
  const factPointers = extractSafeLiveStreamFactPointers(input.payload, input.frameSeq);

  const persisted = await retryOnSerializationFailure(() => withTx(pool, async (client) => {
    // Lock the dispatch row BEFORE reading tape state, in a SEPARATE statement:
    // finalizeLosslessTurnTape takes the same row lock (see
    // convergeDispatchOnFinalize), and READ COMMITTED takes a per-statement
    // snapshot — the tape probe below runs only after the lock is ours, so a
    // finalize that committed while we waited is guaranteed visible. Folding
    // both into one statement would keep the stale pre-wait snapshot.
    const dispatch = input.clientMessageId === null
      ? null
      : (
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
            [input.uid.toString(), input.sessionId, input.clientMessageId],
          )
        ).rows[0] ?? null;
    if (
      dispatch !== null &&
      dispatch.producer_fenced_at != null &&
      input.clientMessageId !== null
    ) {
      registerProducerFence({
        dispatchId: dispatch.dispatch_id,
        sessionId: input.sessionId,
        clientMessageId: input.clientMessageId,
      });
      noteProducerFenceDrop("persist-pg");
      return { streamKey: `dispatch:${dispatch.dispatch_id}:${dispatch.attempt_no}`, live: false };
    }
    const streamKey = dispatch
      ? `dispatch:${dispatch.dispatch_id}:${dispatch.attempt_no}`
      : `legacy:${input.agentContainerId}:${input.sessionKey}`;
    // Any finalized tape (completed/interrupted/crashed) is the authoritative
    // projection for this stream. A turn whose only frame arrives AFTER its
    // tape finalized (crash before first live frame, then the terminal error
    // frame) must not mint a permanent orphan live stream.
    const finalizedTape = dispatch
      ? (
          await client.query<{ tape_id: string; status: string; tape_sha256: string }>(
            `SELECT tape_id,status,tape_sha256
               FROM client_session_turn_tapes
              WHERE dispatch_id=$1::uuid AND attempt_no=$2 AND finalized_at IS NOT NULL
              ORDER BY finalized_at DESC, tape_id DESC LIMIT 1`,
            [dispatch.dispatch_id, dispatch.attempt_no],
          )
        ).rows[0] ?? null
      : null;
    // OCV5-646: the master folds this stream into a boot-recovery
    // SERVICE_RESTART tape at prepare. Phase A of that tape commits under this
    // same dispatch row lock, so a frame that reaches here after it would make
    // two prepare attempts fold different frames (immutable record identity
    // conflict on retry). The turn is already terminal; drop it.
    if (dispatch && finalizedTape === null) {
      const restartCut = await client.query(
        `SELECT 1 FROM client_session_turn_tapes
          WHERE dispatch_id=$1::uuid AND attempt_no=$2 AND finalized_at IS NULL
            AND visible_at IS NOT NULL AND status='crashed'
            AND visible_head->>'errorCode'='SERVICE_RESTART'
          LIMIT 1`,
        [dispatch.dispatch_id, dispatch.attempt_no],
      );
      if ((restartCut.rowCount ?? 0) > 0) return { streamKey, live: false };
    }

    const stream = await client.query(
      `INSERT INTO client_session_live_streams
         (stream_key,session_id,user_id,client_message_id,dispatch_id,attempt_no,
          agent_container_id,source,projection_source,terminal_status,tape_id,tape_sha256,
          latest_turn_status_json,latest_turn_usage_json,
          latest_turn_status_seq,latest_turn_usage_seq)
       VALUES (
         $1,$2,$3,$4,$5::uuid,$6,$7,'gateway',
         $8,$9,$10,$11,$12::jsonb,$13::jsonb,
         CASE WHEN $15::boolean THEN $14::bigint ELSE 0 END,
         CASE WHEN $16::boolean THEN $14::bigint ELSE 0 END
       )
       ON CONFLICT (stream_key) DO UPDATE SET
         updated_at=NOW(),
         provenance=CASE
           WHEN EXCLUDED.dispatch_id IS NULL
             THEN client_session_live_streams.provenance - 'retired_at'
           ELSE client_session_live_streams.provenance
         END,
         client_message_id=CASE
           WHEN EXCLUDED.dispatch_id IS NULL
             THEN COALESCE(EXCLUDED.client_message_id,client_session_live_streams.client_message_id)
           ELSE client_session_live_streams.client_message_id
         END,
         latest_turn_status_json=CASE
           WHEN $15::boolean
             AND (
               client_session_live_streams.latest_turn_status_seq IS NULL
               OR client_session_live_streams.latest_turn_status_seq <= $14::bigint
             )
             THEN EXCLUDED.latest_turn_status_json
           ELSE client_session_live_streams.latest_turn_status_json
         END,
         latest_turn_status_seq=CASE
           WHEN $15::boolean
             AND (
               client_session_live_streams.latest_turn_status_seq IS NULL
               OR client_session_live_streams.latest_turn_status_seq <= $14::bigint
             )
             THEN $14::bigint
           ELSE client_session_live_streams.latest_turn_status_seq
         END,
         latest_turn_usage_json=CASE
           WHEN $16::boolean
             AND (
               client_session_live_streams.latest_turn_usage_seq IS NULL
               OR client_session_live_streams.latest_turn_usage_seq <= $14::bigint
             )
             THEN EXCLUDED.latest_turn_usage_json
           ELSE client_session_live_streams.latest_turn_usage_json
         END,
         latest_turn_usage_seq=CASE
           WHEN $16::boolean
             AND (
               client_session_live_streams.latest_turn_usage_seq IS NULL
               OR client_session_live_streams.latest_turn_usage_seq <= $14::bigint
             )
             THEN $14::bigint
           ELSE client_session_live_streams.latest_turn_usage_seq
         END
       WHERE client_session_live_streams.session_id=EXCLUDED.session_id
         AND client_session_live_streams.user_id=EXCLUDED.user_id
         AND client_session_live_streams.agent_container_id IS NOT DISTINCT FROM EXCLUDED.agent_container_id
         AND client_session_live_streams.source='gateway'
         AND (
           (
             EXCLUDED.dispatch_id IS NULL
             AND EXCLUDED.attempt_no IS NULL
             AND client_session_live_streams.dispatch_id IS NULL
             AND client_session_live_streams.attempt_no IS NULL
           )
           OR
           (
             EXCLUDED.dispatch_id IS NOT NULL
             AND client_session_live_streams.client_message_id IS NOT DISTINCT FROM EXCLUDED.client_message_id
             AND client_session_live_streams.dispatch_id IS NOT DISTINCT FROM EXCLUDED.dispatch_id
             AND client_session_live_streams.attempt_no IS NOT DISTINCT FROM EXCLUDED.attempt_no
           )
         )
       RETURNING stream_key`,
      [
        streamKey,
        input.sessionId,
        sessionUserId,
        input.clientMessageId,
        dispatch?.dispatch_id ?? null,
        dispatch?.attempt_no ?? null,
        input.agentContainerId,
        finalizedTape ? "tape" : "live",
        finalizedTape?.status ?? null,
        finalizedTape?.tape_id ?? null,
        finalizedTape?.tape_sha256 ?? null,
        factPointers.statusJson,
        factPointers.usageJson,
        input.frameSeq,
        factPointers.isStatus,
        factPointers.isUsage,
      ],
    );
    if ((stream.rowCount ?? 0) !== 1) {
      throw new LiveFramePermanentConflictError("live frame stream identity conflict");
    }

    type StoredGatewayFrame = {
      stream_key: string;
      payload_sha256: string;
      payload: Buffer;
    };
    const insertOrReadExisting = async (storageSessionKey: string): Promise<StoredGatewayFrame | null> => {
      const inserted = await client.query(
        `INSERT INTO client_session_live_frames
           (stream_key,source,agent_container_id,session_key,frame_seq,payload,payload_sha256)
         VALUES ($1,'gateway',$2,$3,$4,$5,$6)
         ON CONFLICT (agent_container_id,session_key,frame_seq)
           WHERE source='gateway' DO NOTHING
         RETURNING record_id`,
        [streamKey, input.agentContainerId, storageSessionKey, input.frameSeq, payload, payloadSha256],
      );
      if ((inserted.rowCount ?? 0) === 1) return null;

      return (
        await client.query<StoredGatewayFrame>(
          `SELECT stream_key,payload_sha256,payload
             FROM client_session_live_frames
            WHERE source='gateway' AND agent_container_id=$1 AND session_key=$2 AND frame_seq=$3
            FOR UPDATE`,
          [input.agentContainerId, storageSessionKey, input.frameSeq],
        )
      ).rows[0] ?? null;
    };
    const matchesCurrentFrame = (existing: StoredGatewayFrame | null): boolean =>
      existing !== null &&
      existing.stream_key === streamKey &&
      existing.payload_sha256 === payloadSha256 &&
      Buffer.from(existing.payload).equals(payload);

    const finish = async (): Promise<{ streamKey: string; live: boolean }> => {
      if (dispatch !== null && input.clientMessageId !== null) {
        await touchDispatchLeaseOnLiveFrame(client, {
          userId: input.uid,
          sessionId: input.sessionId,
          clientMessageId: input.clientMessageId,
          leaseTtlMs: DISPATCH_LEASE_TTL_MS,
        });
      }
      return { streamKey, live: finalizedTape == null };
    };

    const existing = await insertOrReadExisting(input.sessionKey);
    if (existing === null || matchesCurrentFrame(existing)) {
      return await finish();
    }
    if (existing.stream_key === streamKey) {
      throw new LiveFramePermanentConflictError("live frame immutable payload conflict");
    }

    // A destroyed gateway session can later reuse the same wire session key
    // after its outbound frame sequence restarts. Keep the first generation's
    // legacy identity, but namespace a later distinct stream (including a
    // server-authored stream without a dispatch) so one stale generation cannot
    // poison every subsequent frame on the user's shared WebSocket.
    const storageSessionKey = `v2:${JSON.stringify([input.sessionKey, streamKey])}`;
    const namespacedExisting = await insertOrReadExisting(storageSessionKey);
    if (namespacedExisting !== null && !matchesCurrentFrame(namespacedExisting)) {
      throw new LiveFramePermanentConflictError("live frame immutable payload conflict");
    }
    return await finish();
  }));
  // Reduce is a derived cache. Never await it on the persist stack; never run
  // it inside the frame transaction. Failures must not surface to the caller.
  scheduleLiveUnitCheckpoint(pool, {
    sessionId: input.sessionId,
    userId: sessionUserId,
    streamKey: persisted.streamKey,
    live: persisted.live,
  });
}

/** Hello catch-up byte budget. Matches fan-out `DEFAULT_MAX_BUFFERED_BYTES`. */
export const HELLO_LIVE_CATCHUP_MAX_BYTES = 4 * 1024 * 1024;
const WS_OPEN = 1;

export interface ReadOpenDispatchLiveFramePayloadsInput {
  uid: bigint;
  sessionId: string;
  afterFrameSeq: number;
  limit?: number;
  /** Cumulative payload-byte cap for this reconnect. Defaults to 4 MiB. */
  maxBytes?: number;
}

/** Hello catch-up row. Oversize sentinels never carry payload bytes. */
export type LiveCatchupReadItem =
  | { kind: "payload"; payload: string }
  | { kind: "oversize"; frameSeq: number; nbytes: number };

/**
 * Decide whether this reconnect WS can take one more catch-up payload.
 * `backpressure` means close only this socket and stop this catch-up —
 * never tear down the rest of the bridge.
 */
export function liveCatchupSendDecision(
  readyState: number,
  bufferedAmount: number,
  payloadBytes: number,
  maxBufferedBytes: number,
): "send" | "stop" | "backpressure" {
  if (readyState !== WS_OPEN) return "stop";
  const payload = Number.isSafeInteger(payloadBytes) && payloadBytes >= 0 ? payloadBytes : 0;
  const buffered = Number.isSafeInteger(bufferedAmount) && bufferedAmount >= 0 ? bufferedAmount : 0;
  const budget = Number.isSafeInteger(maxBufferedBytes) && maxBufferedBytes > 0
    ? maxBufferedBytes
    : HELLO_LIVE_CATCHUP_MAX_BYTES;
  if (buffered + payload > budget) return "backpressure";
  return "send";
}

/** Head frames scanned for engine-ready evidence; startup emits only a few. */
const OPEN_DISPATCH_READY_SCAN_FRAMES = 16;
/** Startup frames are tiny; anything larger is content and counts as evidence. */
const OPEN_DISPATCH_READY_SCAN_MAX_FRAME_BYTES = 4096;

function isStartupOnlyLiveFrame(payload: Buffer): boolean {
  try {
    const frame = JSON.parse(payload.toString("utf8")) as { type?: unknown; status?: unknown };
    if (frame.type === "sys.context_rebuilt") return true;
    return frame.type === "outbound.turn_status" &&
      (frame.status === "engine_starting" || frame.status === "engine_resuming");
  } catch {
    return false;
  }
}

/**
 * INC-20261028-STALE-ENGINE-STARTING — does the persisted head of one open
 * dispatch's live stream prove the engine got past startup? Any frame other
 * than context_rebuilt / engine_starting / engine_resuming is evidence. The
 * caller scopes the dispatch to uid+session (getDispatchByLogicalKey).
 */
export async function readOpenDispatchEngineReady(
  q: Pick<Pool, "query">,
  input: { dispatchId: string; attemptNo: number },
): Promise<boolean> {
  const res = await q.query<{ payload: Buffer | null }>(
    `/* open-dispatch-engine-ready */
     SELECT CASE WHEN octet_length(f.payload) <= $2 THEN f.payload END AS payload
       FROM client_session_live_frames f
      WHERE f.stream_key = $1
      ORDER BY f.frame_seq ASC
      LIMIT $3`,
    [
      `dispatch:${input.dispatchId}:${input.attemptNo}`,
      OPEN_DISPATCH_READY_SCAN_MAX_FRAME_BYTES,
      OPEN_DISPATCH_READY_SCAN_FRAMES,
    ],
  );
  return res.rows.some((row) => row.payload == null || !isStartupOnlyLiveFrame(row.payload));
}

/**
 * Hello/reconnect catch-up: exact stamped payloads for the current open
 * dispatch of one uid+session, after the client's wire frameSeq cursor.
 * Missing/non-positive cursor starts at the stream head. Isolation is the
 * query predicate (user_id + session_id + open dispatch stream key) — never
 * returns another user's or another session's frames.
 */
export async function readOpenDispatchLiveFramePayloadsAfterSeq(
  q: Pick<Pool, "query">,
  input: ReadOpenDispatchLiveFramePayloadsInput,
): Promise<LiveCatchupReadItem[]> {
  const after = Number.isSafeInteger(input.afterFrameSeq) && input.afterFrameSeq > 0
    ? input.afterFrameSeq
    : 0;
  const limit = Number.isSafeInteger(input.limit)
    ? Math.max(1, Math.min(500, Math.trunc(input.limit as number)))
    : 500;
  const maxBytes = Number.isSafeInteger(input.maxBytes) && (input.maxBytes as number) > 0
    ? Math.trunc(input.maxBytes as number)
    : HELLO_LIVE_CATCHUP_MAX_BYTES;
  const sessionUserId = `c:${input.uid.toString()}`;
  // Metadata CTE reads octet_length only so a 500-row LIMIT cannot materialize
  // hundreds of MiB of payload. Payload is joined only for rows whose cumulative
  // bytes still sit at or under the budget. The first overflowing row comes back
  // as metadata (frame_seq + nbytes) with payload NULL so this reconnect can
  // fail-closed without ever loading the oversize bytes.
  const res = await q.query<{
    payload: Buffer | null;
    frame_seq: string | number;
    nbytes: string | number;
  }>(
    `WITH candidates AS (
       SELECT f.stream_key, f.frame_seq, octet_length(f.payload) AS nbytes
         FROM client_session_live_streams s
         JOIN client_session_live_frames f ON f.stream_key = s.stream_key
        WHERE s.session_id = $2
          AND s.user_id = $3
          AND s.projection_source = 'live'
          AND EXISTS (
            SELECT 1
              FROM turn_dispatches d
             WHERE d.user_id = $1
               AND d.session_id = s.session_id
               AND d.status IN ('accepted', 'admitted')
               AND d.terminal_at IS NULL
               AND s.stream_key LIKE 'dispatch:' || d.dispatch_id::text || ':%'
          )
          AND f.frame_seq > $4
        ORDER BY f.frame_seq ASC
        LIMIT $5
     ), picked AS (
       SELECT stream_key, frame_seq, nbytes,
              SUM(nbytes) OVER (ORDER BY frame_seq ASC) AS cum_bytes
         FROM candidates
     )
     SELECT p.frame_seq, p.nbytes, f.payload
       FROM picked p
       LEFT JOIN client_session_live_frames f
         ON f.stream_key = p.stream_key
        AND f.frame_seq = p.frame_seq
        AND p.cum_bytes <= $6
      WHERE p.cum_bytes <= $6
         OR p.frame_seq = (
              SELECT MIN(p2.frame_seq) FROM picked p2 WHERE p2.cum_bytes > $6
            )
      ORDER BY p.frame_seq ASC`,
    [input.uid.toString(), input.sessionId, sessionUserId, after, limit, maxBytes],
  );
  const out: LiveCatchupReadItem[] = [];
  for (const row of res.rows) {
    if (row.payload == null) {
      const frameSeq = Number(row.frame_seq);
      const nbytes = Number(row.nbytes);
      out.push({
        kind: "oversize",
        frameSeq: Number.isSafeInteger(frameSeq) ? frameSeq : 0,
        nbytes: Number.isSafeInteger(nbytes) ? nbytes : 0,
      });
      continue;
    }
    out.push({ kind: "payload", payload: Buffer.from(row.payload).toString("utf8") });
  }
  return out;
}


/**
 * Self-heal only the retry-safe serialization failures. The dispatch-row lock
 * taken by persistGatewayLiveFrame opposes the finalize transaction's
 * session→dispatch order, and turnDispatchReconciler locks dispatch→session,
 * so an occasional 40P01/40001 abort is expected and harmless to retry: every
 * statement in the frame transaction is idempotent (ON CONFLICT / FOR UPDATE
 * re-read). All other errors propagate untouched.
 */
async function retryOnSerializationFailure<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if ((code !== "40P01" && code !== "40001") || attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

export async function readClientSessionLiveFrames(
  pool: Pool,
  sessionId: string,
  userId: string,
  afterRecordId = 0,
  limit = 200,
  options?: ReadClientSessionLiveFramesOptions,
): Promise<ClientSessionLiveFramePage | null> {
  const cursor = Number.isSafeInteger(afterRecordId) && afterRecordId >= 0 ? afterRecordId : 0;
  const pageSize = Number.isSafeInteger(limit) ? Math.max(1, Math.min(500, limit)) : 200;
  const wantTail = options?.seekTail === true;
  return withTx(pool, async (client) => {
    const session = await client.query(
      "SELECT 1 FROM client_sessions WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL",
      [sessionId, userId],
    );
    if ((session.rowCount ?? 0) !== 1) return null;

    const streams = await client.query<{
      client_message_id: string | null;
      projection_source: "live" | "tape";
      retired: boolean;
      superseded_by_completed_tape: boolean;
      tape_projection_version: string | number;
      open_dispatch: boolean;
    }>(
      `SELECT client_message_id,projection_source,
              (provenance ? 'retired_at') AS retired,
              (
                client_message_id IS NOT NULL
                AND EXISTS (
                  SELECT 1
                    FROM client_session_turn_tapes t
                   WHERE t.session_id=client_session_live_streams.session_id
                     AND t.user_id=client_session_live_streams.user_id
                     AND t.client_message_id=client_session_live_streams.client_message_id
                     AND t.status='completed'
                     AND t.finalized_at IS NOT NULL
                )
              ) AS superseded_by_completed_tape,
              COUNT(*) FILTER (WHERE projection_source='tape')
                OVER ()::text AS tape_projection_version,
              EXISTS (
                SELECT 1
                  FROM turn_dispatches d
                 WHERE d.session_id=client_session_live_streams.session_id
                   AND d.status IN ('accepted','admitted','rejecting')
                   AND client_session_live_streams.stream_key
                     LIKE 'dispatch:' || d.dispatch_id::text || ':%'
              ) AS open_dispatch
         FROM client_session_live_streams
        WHERE session_id=$1 AND user_id=$2
        ORDER BY created_at,stream_key`,
      [sessionId, userId],
    );
    const streamClientMessageIds = [...new Set(
      streams.rows
        .filter((row) =>
          row.projection_source === "live"
          && !row.retired
          && !row.superseded_by_completed_tape
          && row.open_dispatch
        )
        .map((row) => row.client_message_id)
        .filter((value): value is string => typeof value === "string" && value.length > 0),
    )];

    // Hot path never reads leftover legacy:*, tapeless cmid-less streams, or
    // taped old live journals. Only the current accepted/admitted/rejecting
    // dispatch's dispatch:<id>:% stream. No in-flight dispatch → empty page;
    // the browser already has history from GET /api/sessions tape.
    // after=0 pages that dispatch forward from the stream head. seekTail is
    // opt-in only; a raw tail page is not a renderable snapshot.
    const seekTail = wantTail;

    const rows = (
      await client.query<{
        record_id: string;
        stream_key: string;
        source: "gateway" | "rollout_import";
        client_message_id: string | null;
        payload: Buffer;
      }>(
        seekTail
          ? `SELECT record_id::text,stream_key,source,client_message_id,payload
               FROM (
                 SELECT f.record_id,f.stream_key,f.source,s.client_message_id,f.payload
                   FROM client_session_live_streams s
                   JOIN client_session_live_frames f ON f.stream_key=s.stream_key
                  WHERE s.user_id=$2 AND s.session_id=$1
                    AND ${OPEN_DISPATCH_STREAM_SQL}
                  ORDER BY f.record_id DESC
                  LIMIT $3
               ) tail
              ORDER BY record_id`
          : `SELECT f.record_id::text,f.stream_key,f.source,s.client_message_id,f.payload
               FROM client_session_live_streams s
               CROSS JOIN LATERAL (
                 SELECT fr.record_id,fr.stream_key,fr.source,fr.payload
                   FROM client_session_live_frames fr
                  WHERE fr.stream_key=s.stream_key
                    AND fr.record_id>$3::bigint
                  ORDER BY fr.record_id
                  LIMIT $4
               ) f
              WHERE s.user_id=$2 AND s.session_id=$1
                AND ${OPEN_DISPATCH_STREAM_SQL}
              ORDER BY f.record_id
              LIMIT $4`,
        seekTail
          ? [sessionId, userId, pageSize + 1]
          : [sessionId, userId, cursor, pageSize + 1],
      )
    ).rows;
    let hasMore = false;
    let hasMoreBefore = false;
    let page = rows;
    if (seekTail) {
      hasMore = false;
      if (rows.length > pageSize) {
        hasMoreBefore = true;
        page = rows.slice(1);
      }
    } else {
      hasMore = rows.length > pageSize;
      page = hasMore ? rows.slice(0, pageSize) : rows;
      if (cursor > 0) {
        const older = await client.query(
          `SELECT 1
             FROM client_session_live_streams s
             JOIN client_session_live_frames fr ON fr.stream_key=s.stream_key
            WHERE s.user_id=$2 AND s.session_id=$1
              AND ${OPEN_DISPATCH_STREAM_SQL}
              AND fr.record_id<=$3::bigint
            LIMIT 1`,
          [sessionId, userId, cursor],
        );
        hasMoreBefore = (older.rowCount ?? 0) > 0;
      }
    }
    const frames = page.map((row): ClientSessionLiveFrame => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(row.payload).toString("utf8"));
      } catch {
        throw new Error(`durable live frame payload is not JSON: ${row.record_id}`);
      }
      return {
        recordId: row.record_id,
        streamKey: row.stream_key,
        source: row.source,
        clientMessageId: row.client_message_id,
        payload: parsed,
      };
    });
    const versionRaw = streams.rows[0]?.tape_projection_version;
    const tapeProjectionVersion =
      typeof versionRaw === "number" && Number.isSafeInteger(versionRaw) && versionRaw >= 0
        ? versionRaw
        : Number.parseInt(String(versionRaw ?? "0"), 10) || 0;
    return {
      frames,
      hasMore,
      hasMoreBefore,
      nextCursor: frames.length > 0 ? frames[frames.length - 1]!.recordId : null,
      streamClientMessageIds,
      hasTapeProjection: streams.rows.some((row) => row.projection_source === "tape"),
      // tape 投影版本水位 = 当前 tape 投影流计数,单调递增(完成只增不减)。
      // 客户端据此识别"两次水合之间发生的 live→tape 切换"(含断连期间完成的
      // turn),一次性布尔标记对那种场景是盲的(codex 审计 blocker)。
      tapeProjectionVersion,
      ...(options?.readSnapshot ? { snapshot: await options.readSnapshot(client) } : {}),
    };
  }, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
}

export type ReadClientSessionLiveUnitsOptions = ServeLiveUnitsOptions & {
  deadlineMs?: number;
  maxReadRows?: number;
  maxReadBytes?: number;
};

function parseLiveFrameRow(row: {
  record_id: string;
  stream_key: string;
  client_message_id: string | null;
  payload: Buffer;
  payload_sha256?: string | null;
}): LiveFrameInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(row.payload).toString("utf8"));
  } catch {
    throw new Error(`durable live frame payload is not JSON: ${row.record_id}`);
  }
  return {
    recordId: row.record_id,
    streamKey: row.stream_key,
    clientMessageId: row.client_message_id,
    payload: parsed,
    ...(row.payload_sha256 ? { payloadSha256: row.payload_sha256 } : {}),
  };
}

async function readOpenDispatchStreamMeta(
  client: PoolClient,
  sessionId: string,
  userId: string,
): Promise<{
  streamClientMessageIds: string[];
  openDispatch: boolean;
  hasTapeProjection: boolean;
  tapeProjectionVersion: number;
  streamGeneration: number;
  lineage: string[];
  currentStreamKeys: string[];
} | null> {
  const session = await client.query(
    "SELECT 1 FROM client_sessions WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL",
    [sessionId, userId],
  );
  if ((session.rowCount ?? 0) !== 1) return null;
  const streams = await client.query<{
    stream_key: string;
    client_message_id: string | null;
    projection_source: "live" | "tape";
    retired: boolean;
    superseded_by_completed_tape: boolean;
    tape_projection_version: string | number;
    open_dispatch: boolean;
  }>(
    `SELECT stream_key,client_message_id,projection_source,
            (provenance ? 'retired_at') AS retired,
            (
              client_message_id IS NOT NULL
              AND EXISTS (
                SELECT 1
                  FROM client_session_turn_tapes t
                 WHERE t.session_id=client_session_live_streams.session_id
                   AND t.user_id=client_session_live_streams.user_id
                   AND t.client_message_id=client_session_live_streams.client_message_id
                   AND t.status='completed'
                   AND t.finalized_at IS NOT NULL
              )
            ) AS superseded_by_completed_tape,
            COUNT(*) FILTER (WHERE projection_source='tape')
              OVER ()::text AS tape_projection_version,
            EXISTS (
              SELECT 1
                FROM turn_dispatches d
               WHERE d.session_id=client_session_live_streams.session_id
                 AND d.status IN ('accepted','admitted','rejecting')
                 AND client_session_live_streams.stream_key
                   LIKE 'dispatch:' || d.dispatch_id::text || ':%'
            ) AS open_dispatch
       FROM client_session_live_streams
      WHERE session_id=$1 AND user_id=$2
      ORDER BY created_at,stream_key`,
    [sessionId, userId],
  );
  const streamClientMessageIds = [...new Set(
    streams.rows
      .filter((row) =>
        row.projection_source === "live"
        && !row.retired
        && !row.superseded_by_completed_tape
        && row.open_dispatch
      )
      .map((row) => row.client_message_id)
      .filter((value): value is string => typeof value === "string" && value.length > 0),
  )];
  const versionRaw = streams.rows[0]?.tape_projection_version;
  const tapeProjectionVersion =
    typeof versionRaw === "number" && Number.isSafeInteger(versionRaw) && versionRaw >= 0
      ? versionRaw
      : Number.parseInt(String(versionRaw ?? "0"), 10) || 0;
  const lineage = streams.rows.map((row) => row.stream_key);
  const currentStreamKeys = streams.rows
    .filter((row) =>
      row.projection_source === "live"
      && !row.retired
      && !row.superseded_by_completed_tape
      && row.open_dispatch,
    )
    .map((row) => row.stream_key);
  return {
    streamClientMessageIds,
    openDispatch: streams.rows.some((row) => row.open_dispatch),
    hasTapeProjection: streams.rows.some((row) => row.projection_source === "tape"),
    tapeProjectionVersion,
    streamGeneration: streamGenerationFromLineage(lineage, currentStreamKeys),
    lineage,
    currentStreamKeys,
  };
}

/**
 * Fold live frames using the session-complete stream_key lineage even when
 * this snapshot has no checkpoint and only contains a later stream.
 */
export function reduceLiveJournal(
  frames: LiveFrameInput[],
  opts: ReduceLiveFramesOptions & {
    lineage?: string[];
    checkpointState?: LiveUnitState | null;
  } = {},
): ReturnType<typeof reduceLiveFrames> {
  const lineage = opts.lineage ?? [];
  if (opts.checkpointState) {
    return continueReduceLiveFrames({
      ...opts.checkpointState,
      streamKeyLineage: opts.checkpointState.streamKeyLineage?.length
        ? opts.checkpointState.streamKeyLineage
        : lineage,
    }, frames, opts);
  }
  return reduceLiveFrames(frames, { ...opts, streamKeyLineage: lineage });
}

/**
 * Query-time reduce of the current open-dispatch live journal into renderable
 * units. Catch-up is a second query after the snapshot (not optional): WS does
 * not replay frames persisted before subscribe, so resume.frameSeq is only
 * minted after this extra scan reaches the true tail.
 */
export async function readClientSessionLiveUnits(
  pool: Pool,
  sessionId: string,
  userId: string,
  options?: ReadClientSessionLiveUnitsOptions,
): Promise<LiveUnitsPage | null> {
  const maxReadRows = Math.max(1, options?.maxReadRows ?? LIVE_UNITS_READ_MAX_ROWS);
  const maxReadBytes = Math.max(1024, options?.maxReadBytes ?? LIVE_UNITS_READ_MAX_BYTES);

  type BoundedFrameRow = {
    record_id: string;
    stream_key: string;
    client_message_id: string | null;
    payload: Buffer | null;
    payload_sha256: string | null;
    nbytes?: string | number | null;
    rn?: string | number | null;
  };

  const queryBoundedOpenFrames = async (
    client: PoolClient,
    afterRecordId: string,
    rowBudget: number,
    byteBudget: number,
  ): Promise<BoundedFrameRow[]> => {
    const safeRowBudget = Math.max(0, rowBudget);
    const safeByteBudget = Math.max(0, byteBudget);
    return (
      await client.query<BoundedFrameRow>(
        `WITH candidates AS (
           SELECT f.record_id, f.stream_key, s.client_message_id, f.payload_sha256,
                  octet_length(f.payload) AS nbytes,
                  ROW_NUMBER() OVER (ORDER BY f.record_id ASC) AS rn
             FROM client_session_live_streams s
             JOIN client_session_live_frames f ON f.stream_key = s.stream_key
            WHERE s.user_id = $2
              AND s.session_id = $1
              AND ${OPEN_DISPATCH_STREAM_SQL}
              AND f.record_id > $3::bigint
            ORDER BY f.record_id ASC
            LIMIT $4
         ), picked AS (
           SELECT record_id, stream_key, client_message_id, payload_sha256, nbytes, rn,
                  SUM(nbytes) OVER (ORDER BY record_id ASC) AS cum_bytes
             FROM candidates
         )
         SELECT p.record_id::text, p.stream_key, p.client_message_id, p.payload_sha256, p.nbytes, p.rn,
                CASE WHEN p.rn <= $5 AND p.cum_bytes <= $6 THEN f.payload ELSE NULL END AS payload
           FROM picked p
           LEFT JOIN client_session_live_frames f
             ON f.record_id = p.record_id
            AND p.rn <= $5
            AND p.cum_bytes <= $6
          WHERE (p.rn <= $5 AND p.cum_bytes <= $6)
             OR (p.rn <= $5 AND p.record_id = (
                  SELECT MIN(p2.record_id) FROM picked p2 WHERE p2.rn <= $5 AND p2.cum_bytes > $6
                ))
             OR p.rn = $4
          ORDER BY p.record_id ASC`,
        [sessionId, userId, afterRecordId, safeRowBudget + 1, safeRowBudget, safeByteBudget],
      )
    ).rows;
  };

  const parseBoundedRows = (
    rows: BoundedFrameRow[],
    rowBudget: number,
    initialBytes: number,
  ): { ok: true; frames: LiveFrameInput[]; totalBytes: number } | { ok: false; reason: "budget" | "parse_error" } => {
    if (rows.length > rowBudget) return { ok: false, reason: "budget" };
    let totalBytes = initialBytes;
    for (const row of rows) {
      if ((row.rn != null && Number(row.rn) > rowBudget) || row.payload == null) {
        return { ok: false, reason: "budget" };
      }
      const rowBytes =
        row.nbytes != null && Number.isFinite(Number(row.nbytes))
          ? Number(row.nbytes)
          : Buffer.isBuffer(row.payload)
            ? row.payload.byteLength
            : Buffer.byteLength(String(row.payload), "utf8");
      totalBytes += rowBytes;
      if (totalBytes > maxReadBytes) return { ok: false, reason: "budget" };
    }
    const frames: LiveFrameInput[] = [];
    for (const row of rows) {
      try {
        frames.push(parseLiveFrameRow({
          record_id: row.record_id,
          stream_key: row.stream_key,
          client_message_id: row.client_message_id,
          payload: row.payload!,
          payload_sha256: row.payload_sha256,
        }));
      } catch {
        return { ok: false, reason: "parse_error" };
      }
    }
    return { ok: true, frames, totalBytes };
  };

  const snapshot = await withTx(pool, async (client) => {
    await client.query(`SET LOCAL statement_timeout = '${LIVE_UNIT_CHECKPOINT_STATEMENT_TIMEOUT_MS}'`);
    const meta = await readOpenDispatchStreamMeta(client, sessionId, userId);
    if (!meta) return null;
    const singleStreamKey = meta.currentStreamKeys.length === 1 ? meta.currentStreamKeys[0]! : null;
    if (meta.streamClientMessageIds.length === 0) {
      return {
        meta,
        singleStreamKey,
        degradedReason: null as "fallback" | "budget" | "parse_error" | null,
        frames: [] as LiveFrameInput[],
        totalBytes: 0,
        checkpoint: null as Awaited<ReturnType<typeof loadOpenDispatchLiveUnitCheckpoint>>,
      };
    }
    // Only use per-stream degraded circuit-breaker and per-stream checkpoint when there
    // is a single active open stream. Multi-open-stream sessions bypass single-stream
    // checkpoints and rebuild from record 0 under the shared budget so one stream's
    // checkpoint can never shadow an earlier sibling stream (OCV5-819 B8).
    if (singleStreamKey !== null && isLiveUnitCheckpointDegraded(singleStreamKey)) {
      return {
        meta,
        singleStreamKey,
        degradedReason: "fallback" as const,
        frames: [] as LiveFrameInput[],
        totalBytes: 0,
        checkpoint: null as Awaited<ReturnType<typeof loadOpenDispatchLiveUnitCheckpoint>>,
      };
    }
    const checkpoint = singleStreamKey !== null
      ? await loadOpenDispatchLiveUnitCheckpoint(
          client,
          sessionId,
          userId,
          OPEN_DISPATCH_STREAM_SQL,
        )
      : null;
    const matchedCheckpoint =
      checkpoint && checkpoint.streamKey === singleStreamKey ? checkpoint : null;
    const afterRecordId = matchedCheckpoint ? matchedCheckpoint.state.throughRecordId : "0";
    const rows = await queryBoundedOpenFrames(client, afterRecordId, maxReadRows, maxReadBytes);
    const parsed = parseBoundedRows(rows, maxReadRows, 0);
    if (!parsed.ok) {
      return {
        meta,
        singleStreamKey,
        degradedReason: parsed.reason,
        frames: [] as LiveFrameInput[],
        totalBytes: 0,
        checkpoint: matchedCheckpoint,
      };
    }
    return {
      meta,
      singleStreamKey,
      degradedReason: null as "fallback" | "budget" | "parse_error" | null,
      frames: parsed.frames,
      totalBytes: parsed.totalBytes,
      checkpoint: matchedCheckpoint,
    };
  }, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  if (!snapshot) return null;
  if (snapshot.degradedReason !== null) {
    if (snapshot.singleStreamKey !== null) {
      markLiveUnitCheckpointDegraded(snapshot.singleStreamKey, snapshot.degradedReason);
    }
    return fallbackLiveUnitsPage(snapshot.meta);
  }
  const lastRecordId = snapshot.frames.length > 0
    ? snapshot.frames[snapshot.frames.length - 1]!.recordId
    : snapshot.checkpoint?.state.throughRecordId ?? "0";
  const remainingRows = Math.max(0, maxReadRows - snapshot.frames.length);
  const remainingBytes = Math.max(0, maxReadBytes - snapshot.totalBytes);
  const catchUpResult = await withTx(pool, async (client) => {
    if (snapshot.meta.streamClientMessageIds.length === 0) {
      return { ok: true as const, frames: [] as LiveFrameInput[], streamSetChanged: false };
    }
    await client.query(`SET LOCAL statement_timeout = '${LIVE_UNIT_CHECKPOINT_STATEMENT_TIMEOUT_MS}'`);
    const rows = await queryBoundedOpenFrames(client, lastRecordId, remainingRows, remainingBytes);
    const parsed = parseBoundedRows(rows, remainingRows, snapshot.totalBytes);
    if (!parsed.ok) return { ok: false as const, reason: parsed.reason };
    // B8: Detect if a new open stream appeared between the snapshot tx and catch-up tx.
    const knownStreams = new Set(snapshot.meta.currentStreamKeys);
    const streamSetChanged = parsed.frames.some((f) => !knownStreams.has(f.streamKey));
    return { ok: true as const, frames: parsed.frames, streamSetChanged };
  }, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  if (!catchUpResult.ok) {
    if (snapshot.singleStreamKey !== null) {
      markLiveUnitCheckpointDegraded(snapshot.singleStreamKey, catchUpResult.reason);
    }
    return fallbackLiveUnitsPage(snapshot.meta);
  }
  if (catchUpResult.streamSetChanged) {
    // Active open-stream set changed mid-GET: fail closed without minting a stale resume
    // cursor or polluting single-stream A's checkpoint with sibling stream B's units (OCV5-819 B8).
    return fallbackLiveUnitsPage(snapshot.meta);
  }
  const catchUp = catchUpResult.frames;

  const opts = options ?? {};
  const reduced = reduceLiveJournal(snapshot.frames, {
    ...opts,
    lineage: snapshot.meta.lineage ?? [],
    checkpointState: snapshot.checkpoint?.state ?? null,
  });
  if (!reduced.ok) {
    if (snapshot.singleStreamKey !== null) {
      markLiveUnitCheckpointDegraded(snapshot.singleStreamKey, "fallback");
    }
    return fallbackLiveUnitsPage(snapshot.meta);
  }
  const page = assembleLiveUnitsFromState(reduced.state, snapshot.meta, opts, catchUp);
  if (page.degraded !== false) {
    if (snapshot.singleStreamKey !== null) {
      markLiveUnitCheckpointDegraded(snapshot.singleStreamKey, "fallback");
    }
  } else if (
    snapshot.singleStreamKey !== null &&
    (snapshot.frames.length > 0 || catchUp.length > 0) &&
    snapshot.frames.every((f) => f.streamKey === snapshot.singleStreamKey) &&
    catchUp.every((f) => f.streamKey === snapshot.singleStreamKey)
  ) {
    // Only backfill single-stream checkpoints when every folded frame belongs strictly to
    // that single stream and new frames actually advanced state (OCV5-819 B8/NB3).
    const forCache = catchUp.length === 0
      ? reduced
      : continueReduceLiveFrames(reduced.state, catchUp, opts);
    if (forCache.ok) {
      const cacheState = forCache.state;
      const targetStreamKey = snapshot.singleStreamKey;
      setImmediate(() => {
        void upsertLiveUnitCheckpoint(pool, {
          streamKey: targetStreamKey,
          sessionId,
          userId,
          state: cacheState,
        }).catch(() => {
          /* cache only — never block the GET stack on fold/stringify */
        });
      });
    }
  }
  return page;
}

export async function readLiveOrTapeFramePayload(
  pool: Pool,
  sessionId: string,
  userId: string,
  ref: { recordId?: string | null; sha256?: string | null },
): Promise<{ source: "live" | "tape"; payload: unknown; sha256?: string } | null> {
  return withTx(pool, async (client) => {
    const session = await client.query(
      "SELECT 1 FROM client_sessions WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL",
      [sessionId, userId],
    );
    if ((session.rowCount ?? 0) !== 1) return null;
    if (ref.recordId && /^\d+$/.test(ref.recordId)) {
      const live = await client.query<{ payload: Buffer; payload_sha256: string }>(
        `SELECT f.payload,f.payload_sha256
           FROM client_session_live_frames f
           JOIN client_session_live_streams s ON s.stream_key=f.stream_key
          WHERE s.session_id=$1 AND s.user_id=$2 AND f.record_id=$3::bigint
          LIMIT 1`,
        [sessionId, userId, ref.recordId],
      );
      const row = live.rows[0];
      if (row) {
        return {
          source: "live" as const,
          payload: JSON.parse(Buffer.from(row.payload).toString("utf8")),
          sha256: row.payload_sha256,
        };
      }
    }
    if (ref.sha256 && /^[a-f0-9]{64}$/i.test(ref.sha256)) {
      const tape = await client.query<{
        payload: Buffer;
        payload_encoding?: string | null;
        cold_blob_ref?: string | null;
        content_sha256: string;
      }>(
        `SELECT payload,payload_encoding,cold_blob_ref,content_sha256
           FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND content_sha256=$3
          LIMIT 1`,
        [sessionId, userId, ref.sha256.toLowerCase()],
      );
      const row = tape.rows[0];
      if (row) {
        const decoded = await decodeTapePayloadAsync(row.payload, row.payload_encoding, {
          coldBlobRef: row.cold_blob_ref,
          field: "payload",
        });
        return {
          source: "tape" as const,
          payload: JSON.parse(decoded.toString("utf8")),
          sha256: row.content_sha256,
        };
      }
    }
    return null;
  }, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
}

export async function reconcileLiveStreamWithFinalTape(
  client: PoolClient,
  input: {
    dispatchId: string;
    status: string;
    tapeId: string;
    tapeSha256: string;
  },
): Promise<void> {
  // Every caller runs inside finalizeLosslessTurnTape with the tape row and its
  // records already durable, so all three terminal statuses
  // (completed/interrupted/crashed) project to tape — interrupted tapes carry
  // the same authoritative records and replaying their live frames on every
  // cold-start journal hydration is pure waste (0201's original comment kept
  // abnormal turns on live; records became the authority for them since).
  await client.query(
    `UPDATE client_session_live_streams
        SET terminal_status=$2,
            projection_source='tape',
            tape_id=$3,
            tape_sha256=$4,
            updated_at=NOW()
      WHERE dispatch_id=$1::uuid AND source='gateway'`,
    [input.dispatchId, input.status, input.tapeId, input.tapeSha256],
  );
  await deleteLiveUnitCheckpoints(client, (
    await client.query<{ stream_key: string }>(
      `SELECT stream_key FROM client_session_live_streams
        WHERE dispatch_id=$1::uuid AND source='gateway'`,
      [input.dispatchId],
    )
  ).rows.map((row) => row.stream_key));
}

/**
 * One-shot, idempotent convergence of gateway live streams whose dispatch
 * already has a finalized tape. Rows written before the unconditional
 * projection fix keep `projection_source='live'` forever because nothing
 * re-runs their finalize transaction; every cold-start journal hydration
 * would keep replaying them. Covers both shapes: streams that got
 * terminal_status+tape_id from the old CASE reconcile but stayed live, and
 * tape_id-less orphans whose tape finalized only after their last frame.
 * Backfills tape identity so the rows stay introspectable. Strictly scoped:
 * a finalized tape per (dispatch_id, attempt_no) is the single authority —
 * in-flight turns (no tape yet), tapeless dead streams and rollout imports
 * are never touched.
 */
export async function convergeFinalizedTapeLiveStreams(pool: Pool): Promise<{ converged: number }> {
  const byDispatch = await pool.query(
    `UPDATE client_session_live_streams s
        SET projection_source='tape',
            terminal_status=t.status,
            tape_id=t.tape_id,
            tape_sha256=t.tape_sha256,
            updated_at=NOW()
       FROM turn_dispatches d
       JOIN client_session_turn_tapes t
         ON t.dispatch_id=d.dispatch_id AND t.attempt_no=d.attempt_no
        AND t.finalized_at IS NOT NULL
      WHERE s.dispatch_id=d.dispatch_id AND s.attempt_no=d.attempt_no
        AND s.source='gateway' AND s.projection_source='live'
      RETURNING s.stream_key`,
  );
  // Leftover legacy:* journals keep projection_source='live' after their
  // client_message_id already has a completed tape (no dispatch_id, so the
  // statement above never sees them). Cold-start hydrate then replays stale
  // outbound.error onto finished sessions. Flip those rows to tape so the
  // live read path and prune can treat the tape as authority.
  const byCompletedCmid = await pool.query(
    `UPDATE client_session_live_streams s
        SET projection_source='tape',
            terminal_status=t.status,
            tape_id=t.tape_id,
            tape_sha256=t.tape_sha256,
            updated_at=NOW()
       FROM (
         SELECT DISTINCT ON (session_id, user_id, client_message_id)
                session_id, user_id, client_message_id, status, tape_id, tape_sha256
           FROM client_session_turn_tapes
          WHERE status='completed'
            AND finalized_at IS NOT NULL
            AND client_message_id IS NOT NULL
          ORDER BY session_id, user_id, client_message_id, finalized_at DESC
       ) t
      WHERE s.session_id=t.session_id
        AND s.user_id=t.user_id
        AND s.client_message_id=t.client_message_id
        AND s.source='gateway'
        AND s.projection_source='live'
      RETURNING s.stream_key`,
  );
  const keys = [
    ...byDispatch.rows.map((row: { stream_key: string }) => row.stream_key),
    ...byCompletedCmid.rows.map((row: { stream_key: string }) => row.stream_key),
  ];
  if (keys.length > 0) await deleteLiveUnitCheckpoints(pool, keys);
  return { converged: (byDispatch.rowCount ?? 0) + (byCompletedCmid.rowCount ?? 0) };
}

export async function importRolloutLiveFrames(
  pool: Pool,
  input: {
    uid: bigint;
    sessionId: string;
    clientMessageId: string;
    dispatchId: string;
    attemptNo: number;
    rolloutSha256: string;
    provenance: Record<string, unknown>;
    payloads: string[];
  },
): Promise<{ inserted: number; idempotent: number }> {
  const streamKey = `import:${input.rolloutSha256}`;
  return withTx(pool, async (client) => {
    const dispatch = await client.query(
      `SELECT 1 FROM turn_dispatches
        WHERE dispatch_id=$1::uuid AND attempt_no=$2 AND user_id=$3
          AND session_id=$4 AND client_message_id=$5
          AND status='terminal' AND outcome='crashed'
        FOR UPDATE`,
      [
        input.dispatchId,
        input.attemptNo,
        input.uid.toString(),
        input.sessionId,
        input.clientMessageId,
      ],
    );
    if ((dispatch.rowCount ?? 0) !== 1) {
      throw new Error("rollout import dispatch identity is not an authoritative crash");
    }
    const stream = await client.query(
      `INSERT INTO client_session_live_streams
         (stream_key,session_id,user_id,client_message_id,dispatch_id,attempt_no,
          source,projection_source,terminal_status,import_sha256,provenance)
       VALUES ($1,$2,$3,$4,$5::uuid,$6,'rollout_import','live','crashed',$7,$8::jsonb)
       ON CONFLICT (stream_key) DO UPDATE SET updated_at=NOW()
       WHERE client_session_live_streams.session_id=EXCLUDED.session_id
         AND client_session_live_streams.user_id=EXCLUDED.user_id
         AND client_session_live_streams.client_message_id=EXCLUDED.client_message_id
         AND client_session_live_streams.dispatch_id=EXCLUDED.dispatch_id
         AND client_session_live_streams.attempt_no=EXCLUDED.attempt_no
         AND client_session_live_streams.source='rollout_import'
         AND client_session_live_streams.import_sha256=EXCLUDED.import_sha256
         AND client_session_live_streams.provenance=EXCLUDED.provenance
       RETURNING stream_key`,
      [
        streamKey,
        input.sessionId,
        `c:${input.uid.toString()}`,
        input.clientMessageId,
        input.dispatchId,
        input.attemptNo,
        input.rolloutSha256,
        JSON.stringify(input.provenance),
      ],
    );
    if ((stream.rowCount ?? 0) !== 1) throw new Error("rollout import stream identity conflict");

    let inserted = 0;
    let idempotent = 0;
    for (let index = 0; index < input.payloads.length; index++) {
      const payload = Buffer.from(input.payloads[index]!, "utf8");
      const digest = sha256(payload);
      const ordinal = index + 1;
      const write = await client.query(
        `INSERT INTO client_session_live_frames
           (stream_key,source,session_key,import_ordinal,payload,payload_sha256)
         VALUES ($1,'rollout_import',$2,$3,$4,$5)
         ON CONFLICT (stream_key,import_ordinal)
           WHERE source='rollout_import' DO NOTHING
         RETURNING record_id`,
        [streamKey, `rollout:${input.rolloutSha256}`, ordinal, payload, digest],
      );
      if ((write.rowCount ?? 0) === 1) {
        inserted += 1;
        continue;
      }
      const existing = (
        await client.query<{ payload: Buffer; payload_sha256: string }>(
          `SELECT payload,payload_sha256 FROM client_session_live_frames
            WHERE stream_key=$1 AND source='rollout_import' AND import_ordinal=$2
            FOR UPDATE`,
          [streamKey, ordinal],
        )
      ).rows[0];
      if (
        !existing || existing.payload_sha256 !== digest ||
        !Buffer.from(existing.payload).equals(payload)
      ) {
        throw new Error(`rollout import immutable payload conflict at ordinal ${ordinal}`);
      }
      idempotent += 1;
    }
    const count = await client.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM client_session_live_frames WHERE stream_key=$1",
      [streamKey],
    );
    if (Number(count.rows[0]?.count ?? -1) !== input.payloads.length) {
      throw new Error("rollout import row-count mismatch");
    }
    return { inserted, idempotent };
  });
}

const DEFAULT_PRUNE_BATCH_SIZE = 5000;
const DEFAULT_RETIRE_MIN_AGE_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_EMPTY_TAPE_FALLBACK_OLDER_THAN_DAYS = 14;
export const DEFAULT_LEGACY_RETIRED_PRUNE_OLDER_THAN_DAYS = 14;
export const MIN_LEGACY_RETIRED_PRUNE_OLDER_THAN_DAYS = 1;
export const MAX_LEGACY_RETIRED_PRUNE_OLDER_THAN_DAYS = 365;
export const DEFAULT_LEGACY_DEAD_STREAM_FALLBACK_DAYS = 30;
export const DEFAULT_LEGACY_DEAD_SESSION_INACTIVE_DAYS = 7;

function asPositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) return fallback;
  return Math.min(max, value);
}

/**
 * Delete frames that belong to tape-projected streams whose tape records
 * actually exist, OR stale (>14d) empty tape-projected gateway streams whose
 * dispatch is already terminal with no in-flight recovery jobs (OCV5-1145
 * blind spot B fallback). Read paths only fetch projection_source='live', so
 * these frames are unreachable; recent tapeless tape streams are still kept
 * to prevent data loss during in-flight recovery.
 * Batched to avoid a long table lock. Idempotent.
 */
export async function pruneProjectedLiveFrames(
  pool: Pool,
  options?: {
    batchSize?: number;
    maxBatches?: number;
    emptyTapeFallbackOlderThanDays?: number;
  },
): Promise<{ deletedFrames: number; prunedStreams: number }> {
  const batchSize = asPositiveInt(options?.batchSize, DEFAULT_PRUNE_BATCH_SIZE, 20_000);
  const maxBatches = options?.maxBatches === undefined
    ? Number.POSITIVE_INFINITY
    : asPositiveInt(options.maxBatches, 1, 1_000_000);
  const emptyTapeFallbackDays = asPositiveInt(
    options?.emptyTapeFallbackOlderThanDays,
    DEFAULT_EMPTY_TAPE_FALLBACK_OLDER_THAN_DAYS,
    365,
  );
  const touched = new Set<string>();
  let deletedFrames = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const result = await pool.query<{ stream_key: string }>(
      `DELETE FROM client_session_live_frames
        WHERE record_id IN (
          SELECT f.record_id
            FROM client_session_live_frames f
            JOIN client_session_live_streams s ON s.stream_key=f.stream_key
           WHERE s.projection_source='tape'
             AND s.tape_id IS NOT NULL
             AND (
               EXISTS (
                 SELECT 1
                   FROM client_session_turn_tape_records r
                  WHERE r.session_id=s.session_id
                    AND r.user_id=s.user_id
                    AND r.tape_id=s.tape_id
               )
               OR (
                 s.source='gateway'
                 AND s.updated_at < NOW() - ($2::integer * INTERVAL '1 day')
                 AND (
                   s.dispatch_id IS NULL
                   OR EXISTS (
                     SELECT 1 FROM turn_dispatches d
                      WHERE d.dispatch_id=s.dispatch_id
                        AND ('c:' || d.user_id::text)=s.user_id
                        AND d.session_id=s.session_id
                        AND d.status='terminal'
                   )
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
                        OR (s.dispatch_id IS NOT NULL AND rj.dispatch_id=s.dispatch_id)
                      )
                 )
               )
             )
           LIMIT $1
        )
        RETURNING stream_key`,
      [batchSize, emptyTapeFallbackDays],
    );
    const count = result.rowCount ?? 0;
    if (count === 0) break;
    deletedFrames += count;
    for (const row of result.rows) touched.add(row.stream_key);
  }
  if (touched.size > 0) {
    const touchedKeys = [...touched];
    await deleteLiveUnitCheckpoints(pool, touchedKeys);
    // Clean up empty stale tapeless tape-projected stream rows once all their frames are drained.
    await pool.query(
      `DELETE FROM client_session_live_streams s
        WHERE s.stream_key = ANY($1::text[])
          AND s.source='gateway'
          AND s.projection_source='tape'
          AND s.tape_id IS NOT NULL
          AND s.updated_at < NOW() - ($2::integer * INTERVAL '1 day')
          AND NOT EXISTS (
            SELECT 1 FROM client_session_turn_tape_records r
             WHERE r.session_id=s.session_id
               AND r.user_id=s.user_id
               AND r.tape_id=s.tape_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM client_session_live_frames f
             WHERE f.stream_key=s.stream_key
          )
          AND (
            s.dispatch_id IS NULL
            OR EXISTS (
              SELECT 1 FROM turn_dispatches d
               WHERE d.dispatch_id=s.dispatch_id
                 AND ('c:' || d.user_id::text)=s.user_id
                 AND d.session_id=s.session_id
                 AND d.status='terminal'
            )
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
                 OR (s.dispatch_id IS NOT NULL AND rj.dispatch_id=s.dispatch_id)
               )
          )`,
      [touchedKeys, emptyTapeFallbackDays],
    );
  }
  return { deletedFrames, prunedStreams: touched.size };
}

/**
 * Retire live streams that cannot produce more frames so hydration stops
 * treating them as in-flight. Does not change projection_source: flipping
 * them to tape with a null tape_id would inflate hasTapeProjection /
 * tapeProjectionVersion. Retirement is a provenance.retired_at stamp
 * (no DDL — aurora already occupies 0219; a new column would force a 0220
 * gap and a migrate-before-code deploy order).
 *
 * Retirement is hygiene, not the open-session hot path. GET live-frames now
 * only returns the current in-flight dispatch:* stream; retired leftover and
 * terminal live journals stay in the table (no prune) for cold audit.
 *
 * Eligible, all required:
 *   - source='gateway' (never rollout_import)
 *   - projection_source='live' and not already retired
 *   - updated_at older than minAgeMs (default 2h)
 *   - either dispatch_id IS NULL (legacy:* never seen by converge), or the
 *     dispatch is terminal / manual_reconcile
 * Never touches accepted/admitted/rejecting dispatches, including an
 * in-flight accepted turn even if its lease has expired.
 */
export async function retireDeadLiveStreams(
  pool: Pool,
  options?: { minAgeMs?: number },
): Promise<{ retired: number }> {
  const minAgeMs = asPositiveInt(
    options?.minAgeMs,
    DEFAULT_RETIRE_MIN_AGE_MS,
    365 * 24 * 60 * 60 * 1000,
  );
  const aged = await pool.query<{ stream_key: string }>(
    `UPDATE client_session_live_streams s
        SET provenance = s.provenance || jsonb_build_object('retired_at', NOW()::text),
            terminal_status = COALESCE(
              s.terminal_status,
              (
                SELECT CASE
                  WHEN d.outcome IN ('completed','interrupted','crashed') THEN d.outcome
                  ELSE 'interrupted'
                END
                  FROM turn_dispatches d
                 WHERE d.dispatch_id=s.dispatch_id
              ),
              'interrupted'
            ),
            updated_at = NOW()
      WHERE s.source='gateway'
        AND s.projection_source='live'
        AND NOT (s.provenance ? 'retired_at')
        AND s.updated_at < NOW() - ($1::bigint * INTERVAL '1 millisecond')
        AND (
          s.dispatch_id IS NULL
          OR EXISTS (
            SELECT 1 FROM turn_dispatches d
             WHERE d.dispatch_id=s.dispatch_id
               AND d.status IN ('terminal','manual_reconcile')
          )
        )
      RETURNING s.stream_key`,
    [minAgeMs],
  );
  // Leftover legacy journals (no cmid, no dispatch) never converge. Retire
  // them immediately when the session has no in-flight dispatch — do not
  // wait for the scheduler minAge floor.
  const leftover = await pool.query<{ stream_key: string }>(
    `UPDATE client_session_live_streams s
        SET provenance = s.provenance || jsonb_build_object('retired_at', NOW()::text)
      WHERE s.client_message_id IS NULL
        AND s.dispatch_id IS NULL
        AND s.source='gateway'
        AND s.projection_source='live'
        AND NOT (s.provenance ? 'retired_at')
        AND NOT EXISTS (
          SELECT 1 FROM turn_dispatches d
           WHERE d.session_id=s.session_id
             AND d.status IN ('accepted','admitted','rejecting')
        )
      RETURNING s.stream_key`,
  );
  return { retired: (aged.rowCount ?? 0) + (leftover.rowCount ?? 0) };
}

export const DEFAULT_RETIRED_PRUNE_OLDER_THAN_DAYS = 7;
export const MIN_RETIRED_PRUNE_OLDER_THAN_DAYS = 1;
export const MAX_RETIRED_PRUNE_OLDER_THAN_DAYS = 365;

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

/**
 * Safely prune retired gateway live streams and their frames ONLY when:
 *   1. The stream has immutable single-turn dispatch identity
 *      (`dispatch:<dispatch_id>:<attempt_no>`). Reusable `legacy:*` streams
 *      without per-turn identity are NEVER deleted and are counted in
 *      `retainedStreams`.
 *   2. Inside a destructive transaction holding the exact same session-level
 *      `pg_advisory_xact_lock('oc_recovery_session:' || uid || ':' || sessionId)`
 *      as `turnRecoveryStore.lockRecoveryRoot`, we lock the stream row(s)
 *      `FOR UPDATE` and atomically re-verify terminal dispatch status, absence
 *      of active `turn_recovery_jobs`, and an authoritative finalized non-empty
 *      tape replica before deleting frames, checkpoints, and the empty stream
 *      (OCV5-824 B2 + N1).
 */
export async function pruneRetiredLiveFrames(
  pool: Pool,
  options?: { olderThanDays?: number; batchSize?: number; maxBatches?: number; nowMs?: number },
): Promise<PruneRetiredLiveFramesResult> {
  const olderThanDays = asPositiveInt(
    options?.olderThanDays,
    DEFAULT_RETIRED_PRUNE_OLDER_THAN_DAYS,
    MAX_RETIRED_PRUNE_OLDER_THAN_DAYS,
  );
  const batchSize = asPositiveInt(options?.batchSize, DEFAULT_PRUNE_BATCH_SIZE, 20_000);
  const maxBatches = options?.maxBatches === undefined
    ? Number.POSITIVE_INFINITY
    : asPositiveInt(options.maxBatches, 1, 1_000_000);
  const cutoffMs = (options?.nowMs ?? Date.now()) - olderThanDays * 24 * 60 * 60 * 1000;
  const streamScanLimit = Math.min(batchSize, 2000);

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

/**
 * Safely prune retired legacy gateway live streams (`dispatch_id IS NULL`,
 * `projection_source='live'`, `provenance ? 'retired_at'`) that `pruneRetiredLiveFrames`
 * intentionally skips (OCV5-1145 blind spot A).
 *
 * Eligibility:
 *   1. `parseStrictRetiredAtMs(provenance.retired_at)` is strictly valid and older
 *      than `olderThanDays` (default 14d). Never guesses from `updated_at`.
 *   2. No in-flight `turn_dispatches` or `turn_recovery_jobs` on the session.
 *   3. Either the session already has a finalized non-empty tape replica, OR the
 *      stream's latest frame (or `updated_at` if empty) is older than
 *      `deadStreamFallbackDays` (default 30d) AND the session has had no activity
 *      for `sessionInactiveDays` (default 7d).
 *   4. Deletes at most `batchSize` (default 5000) frames per short transaction while
 *      holding `pg_advisory_xact_lock('oc_recovery_session:' || uid || ':' || sessionId)`
 *      so locks are released after every single batch.
 */
export async function pruneLegacyRetiredLiveFrames(
  pool: Pool,
  options?: {
    olderThanDays?: number;
    deadStreamFallbackDays?: number;
    sessionInactiveDays?: number;
    batchSize?: number;
    maxBatches?: number;
    nowMs?: number;
  },
): Promise<PruneRetiredLiveFramesResult> {
  const olderThanDays = asPositiveInt(
    options?.olderThanDays,
    DEFAULT_LEGACY_RETIRED_PRUNE_OLDER_THAN_DAYS,
    MAX_LEGACY_RETIRED_PRUNE_OLDER_THAN_DAYS,
  );
  const deadStreamFallbackDays = asPositiveInt(
    options?.deadStreamFallbackDays,
    DEFAULT_LEGACY_DEAD_STREAM_FALLBACK_DAYS,
    MAX_LEGACY_RETIRED_PRUNE_OLDER_THAN_DAYS,
  );
  const sessionInactiveDays = asPositiveInt(
    options?.sessionInactiveDays,
    DEFAULT_LEGACY_DEAD_SESSION_INACTIVE_DAYS,
    MAX_LEGACY_RETIRED_PRUNE_OLDER_THAN_DAYS,
  );
  const batchSize = asPositiveInt(options?.batchSize, DEFAULT_PRUNE_BATCH_SIZE, 20_000);
  const maxBatches = options?.maxBatches === undefined
    ? Number.POSITIVE_INFINITY
    : asPositiveInt(options.maxBatches, 1, 1_000_000);
  const cutoffMs = (options?.nowMs ?? Date.now()) - olderThanDays * 24 * 60 * 60 * 1000;
  const streamScanLimit = Math.min(batchSize, 2000);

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
