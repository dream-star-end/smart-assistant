/**
 * OCV5-646: gateway boot recovery stages a SERVICE_RESTART crashed tape built
 * only from inbox fields (text '', no process), because the container never
 * sees the live frames the master journaled for that dispatch. Finalize then
 * projects the stream to tape and pruneProjectedLiveFrames deletes the frames,
 * so another device hydrates only the synthetic error row although the user
 * watched the answer stream. Before such a tape is materialized, fold the
 * dispatch's own live frames into its payload (answer text, thinking, tool
 * steps). Records stay derived from one payload, so record hashes, sidecars
 * and recovery assessment read the same bytes the browser will.
 */
import type { Pool, PoolClient } from "pg";
import { filterMonotonicLiveFramePayloads, liveFrameSeq } from "../dispatch/leftoverFrameFence.js";

/** Above this the fold is skipped and the tape keeps its synthetic row. */
export const SERVICE_RESTART_FOLD_MAX_FRAME_BYTES = 32 * 1024 * 1024;
const TOOL_TEXT_MAX_CHARS = 64 * 1024;
const PROCESS_KEYS = [
  "thinkingText",
  "tools",
  "thinkingSegments",
  "assistantSegments",
  "agentGroups",
  "structuredBlocks",
  "runtimeEvents",
] as const;

export type FoldedRestartTool = {
  blockId: string;
  toolName: string;
  inputJson?: unknown;
  inputPreview: string;
  output: string;
  isError: boolean;
  completed: boolean;
  arrivedAt?: number;
  ts?: number;
  durationMs?: number;
  eventOrdinal?: number;
};

export type FoldedRestartThinkingSegment = {
  index: number;
  text: string;
  ts?: number;
  eventOrdinal?: number;
};

export type FoldedRestartProcess = {
  text: string;
  thinkingText: string;
  tools: FoldedRestartTool[];
  thinkingSegments?: FoldedRestartThinkingSegment[];
  lastEventTs?: number;
};

export type FoldServiceRestartLiveFramesOptions = {
  /** Per-index DB created_at fallback (ms) aligned with `payloads`, used when a frame lacks `ts`. */
  frameCreatedAtMs?: readonly (number | undefined)[];
};

/** Exactly the boot-recovery shape (buildSyntheticCrashedTapePayload). */
export function isSyntheticServiceRestartPayload(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const payload = raw as Record<string, unknown>;
  if (payload.status !== "crashed" || payload.errorCode !== "SERVICE_RESTART" || payload.text !== "") {
    return false;
  }
  return PROCESS_KEYS.every((key) => payload[key] === undefined);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function clip(text: string): string {
  return text.length > TOOL_TEXT_MAX_CHARS ? `${text.slice(0, TOOL_TEXT_MAX_CHARS)}\n…(已截断)` : text;
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    const ms = Math.trunc(value);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) {
      const ms = Number(trimmed);
      return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    const ms = Math.trunc(parsed);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  }
  return undefined;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const n = Math.trunc(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function filterMonotonicEntries(
  payloads: readonly unknown[],
  frameCreatedAtMs?: readonly (number | undefined)[],
): Array<{ payload: unknown; createdAtMs?: number }> {
  if (!frameCreatedAtMs || frameCreatedAtMs.length === 0) {
    return filterMonotonicLiveFramePayloads(payloads).map((payload) => ({ payload }));
  }
  const stamped: Array<{ seq: number; index: number; payload: unknown; createdAtMs?: number }> = [];
  const unstamped: Array<{ payload: unknown; createdAtMs?: number }> = [];
  payloads.forEach((payload, index) => {
    const createdAtMs = parseTimestampMs(frameCreatedAtMs[index]);
    const seq = liveFrameSeq(payload);
    if (seq === null) {
      unstamped.push({ payload, createdAtMs });
      return;
    }
    stamped.push({ seq, index, payload, createdAtMs });
  });
  stamped.sort((a, b) => a.seq - b.seq || a.index - b.index);
  const out: Array<{ payload: unknown; createdAtMs?: number }> = [];
  let last = 0;
  for (const item of stamped) {
    if (item.seq <= last) continue;
    last = item.seq;
    out.push({ payload: item.payload, createdAtMs: item.createdAtMs });
  }
  return unstamped.length === 0 ? out : out.concat(unstamped);
}

/**
 * Folds outbound.message deltas the way the live reducer does: consecutive
 * text (or thinking) blocks of one message concatenate, any other block ends
 * the run. Tool results pair with their tool_use by id. Permission and other
 * control frames are skipped — the live-units reducer gives up on them, and
 * the incident turn (t1134u) had three.
 *
 * Preserves real per-event timestamps (`block.ts` / `frame.ts`, falling back to
 * `client_session_live_frames.created_at`) and monotonic event ordinals so
 * crash materialization keeps true multi-minute turn duration and step timings
 * instead of compressing all records into `createdAt - N + i` (+1ms steps).
 */
export function foldServiceRestartLiveFrames(
  payloads: readonly unknown[],
  options?: FoldServiceRestartLiveFramesOptions,
): FoldedRestartProcess {
  const textRuns: string[] = [];
  const thinkingRuns: Array<{ text: string; ts?: number; eventOrdinal: number }> = [];
  let open: { kind: "text" | "thinking"; messageId: string } | null = null;
  const tools = new Map<string, FoldedRestartTool>();
  let anonymous = 0;
  let nextEventOrdinal = 0;
  let lastEventTs: number | undefined;
  const advanceMonotonicTs = (candidate: number | undefined): number | undefined => {
    if (candidate !== undefined) {
      lastEventTs = lastEventTs !== undefined ? Math.max(candidate, lastEventTs) : candidate;
      return lastEventTs;
    }
    return lastEventTs;
  };

  for (const entry of filterMonotonicEntries(payloads, options?.frameCreatedAtMs)) {
    const payload = entry.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    const frame = payload as Record<string, unknown>;
    const frameTs = parseTimestampMs(frame.ts) ?? entry.createdAtMs;
    if (frame.type !== "outbound.message" || !Array.isArray(frame.blocks)) {
      advanceMonotonicTs(frameTs);
      continue;
    }
    if (frame.blocks.length === 0) {
      advanceMonotonicTs(frameTs);
      continue;
    }
    for (const raw of frame.blocks) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const block = raw as Record<string, unknown>;
      const kind = block.kind;
      if (kind === "thinking") {
        const ts = advanceMonotonicTs(parseTimestampMs(block.ts) ?? frameTs);
        const messageId = str(block.messageId);
        if (open && open.kind === "thinking" && open.messageId === messageId && thinkingRuns.length > 0) {
          thinkingRuns[thinkingRuns.length - 1]!.text += str(block.text);
        } else {
          thinkingRuns.push({
            text: str(block.text),
            ...(ts !== undefined ? { ts } : {}),
            eventOrdinal: nextEventOrdinal++,
          });
          open = { kind: "thinking", messageId };
        }
        continue;
      }
      if (kind === "text") {
        advanceMonotonicTs(parseTimestampMs(block.ts) ?? frameTs);
        const messageId = str(block.messageId);
        if (open && open.kind === "text" && open.messageId === messageId && textRuns.length > 0) {
          textRuns[textRuns.length - 1] += str(block.text);
        } else {
          textRuns.push(str(block.text));
          open = { kind: "text", messageId };
        }
        continue;
      }
      open = null;
      if (kind === "tool_use") {
        const ts = advanceMonotonicTs(
          parseTimestampMs(block.arrivedAt) ?? parseTimestampMs(block.ts) ?? frameTs,
        );
        const blockId = str(block.blockId) || `restart-tool-${++anonymous}`;
        const known = tools.get(blockId);
        if (known) {
          if (block.inputJson !== undefined && block.inputJson !== null) known.inputJson = block.inputJson;
          if (str(block.toolName)) known.toolName = str(block.toolName);
          continue;
        }
        tools.set(blockId, {
          blockId,
          toolName: str(block.toolName) || "unknown",
          ...(block.inputJson !== undefined && block.inputJson !== null ? { inputJson: block.inputJson } : {}),
          inputPreview: str(block.inputPreview),
          output: "",
          isError: false,
          completed: false,
          ...(ts !== undefined ? { arrivedAt: ts } : {}),
          eventOrdinal: nextEventOrdinal++,
        });
        continue;
      }
      if (kind === "tool_result") {
        const ts = advanceMonotonicTs(
          parseTimestampMs(block.completedAt) ?? parseTimestampMs(block.ts) ?? frameTs,
        );
        const blockId = str(block.toolUseBlockId) ||
          str(block.blockId).replace(/:result$/, "") ||
          `restart-tool-${++anonymous}`;
        let tool = tools.get(blockId);
        if (!tool) {
          tool = {
            blockId,
            toolName: str(block.toolName) || "unknown",
            inputPreview: "",
            output: "",
            isError: false,
            completed: false,
            ...(ts !== undefined ? { arrivedAt: ts } : {}),
            eventOrdinal: nextEventOrdinal++,
          };
          tools.set(blockId, tool);
        }
        tool.output = str(block.output) || str(block.preview) || tool.output;
        tool.isError = block.isError === true;
        tool.completed = true;
        if (ts !== undefined) {
          tool.ts = tool.arrivedAt !== undefined ? Math.max(ts, tool.arrivedAt) : ts;
        }
        const explicitDuration = parseNonNegativeInt(block.durationMs);
        if (explicitDuration !== undefined) {
          tool.durationMs = explicitDuration;
        } else if (tool.arrivedAt !== undefined && tool.ts !== undefined) {
          tool.durationMs = Math.max(0, tool.ts - tool.arrivedAt);
        }
        continue;
      }
      advanceMonotonicTs(parseTimestampMs(block.ts) ?? frameTs);
    }
  }
  const join = (list: string[]) => list.filter((text) => text.trim().length > 0).join("\n\n");
  const nonEmptyThinking = thinkingRuns.filter((run) => run.text.trim().length > 0);
  const hasTimestamps = lastEventTs !== undefined;
  const thinkingSegments: FoldedRestartThinkingSegment[] | undefined =
    hasTimestamps && nonEmptyThinking.length > 0
      ? nonEmptyThinking.map((run, index) => ({
          index,
          text: run.text,
          ...(run.ts !== undefined ? { ts: run.ts } : {}),
          eventOrdinal: run.eventOrdinal,
        }))
      : undefined;
  return {
    text: join(textRuns),
    thinkingText: join(nonEmptyThinking.map((run) => run.text)),
    ...(thinkingSegments ? { thinkingSegments } : {}),
    ...(lastEventTs !== undefined ? { lastEventTs } : {}),
    tools: [...tools.values()].map((tool) => {
      const { inputJson, arrivedAt, ts, durationMs, eventOrdinal, ...rest } = tool;
      const keepInput = inputJson !== undefined &&
        (JSON.stringify(inputJson)?.length ?? 0) <= TOOL_TEXT_MAX_CHARS;
      return {
        ...rest,
        ...(keepInput ? { inputJson } : {}),
        inputPreview: clip(rest.inputPreview),
        output: clip(rest.output),
        ...(hasTimestamps
          ? {
              ...(arrivedAt !== undefined ? { arrivedAt } : {}),
              ...(ts !== undefined ? { ts } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(eventOrdinal !== undefined ? { eventOrdinal } : {}),
            }
          : {}),
      };
    }),
  };
}

function findEarliestFoldedTimestamp(folded: FoldedRestartProcess): number | undefined {
  let earliest: number | undefined;
  const consider = (candidate: number | undefined): void => {
    if (candidate === undefined) return;
    earliest = earliest === undefined ? candidate : Math.min(earliest, candidate);
  };
  for (const seg of folded.thinkingSegments ?? []) consider(parseTimestampMs(seg.ts));
  for (const tool of folded.tools) {
    consider(parseTimestampMs(tool.arrivedAt));
    consider(parseTimestampMs(tool.ts));
  }
  consider(parseTimestampMs(folded.lastEventTs));
  return earliest;
}

/** Payload with the folded process, or `raw` itself when nothing applies. */
export function applyServiceRestartFold(
  raw: Record<string, unknown>,
  folded: FoldedRestartProcess,
): Record<string, unknown> {
  if (!folded.text && !folded.thinkingText && folded.tools.length === 0) return raw;
  const rawCreatedAt = parseTimestampMs(raw.createdAt);
  const earliestTs = findEarliestFoldedTimestamp(folded);
  if (earliestTs === undefined) {
    return {
      ...raw,
      text: folded.text,
      ...(folded.thinkingText ? { thinkingText: folded.thinkingText } : {}),
      ...(folded.tools.length > 0 ? { tools: folded.tools } : {}),
    };
  }

  const leadingFallbackTs = rawCreatedAt !== undefined
    ? Math.min(rawCreatedAt, earliestTs)
    : earliestTs;
  const normalizedThinking: Array<{ index: number; text: string; ts: number; eventOrdinal?: number }> =
    (folded.thinkingSegments ?? []).map((seg, index) => ({
      index,
      text: seg.text,
      ts: parseTimestampMs(seg.ts) ?? leadingFallbackTs,
      ...(seg.eventOrdinal !== undefined ? { eventOrdinal: seg.eventOrdinal } : {}),
    }));
  const normalizedTools: FoldedRestartTool[] = folded.tools.map((tool) => ({ ...tool }));

  type TimelineEntry =
    | { kind: "thinking"; ordinal: number; seq: number; target: (typeof normalizedThinking)[number] }
    | { kind: "tool"; ordinal: number; seq: number; target: FoldedRestartTool };
  const timeline: TimelineEntry[] = [];
  let seq = 0;
  for (const seg of normalizedThinking) {
    timeline.push({ kind: "thinking", ordinal: seg.eventOrdinal ?? Number.MAX_SAFE_INTEGER, seq: seq++, target: seg });
  }
  for (const tool of normalizedTools) {
    timeline.push({ kind: "tool", ordinal: tool.eventOrdinal ?? Number.MAX_SAFE_INTEGER, seq: seq++, target: tool });
  }
  timeline.sort((a, b) => a.ordinal - b.ordinal || a.seq - b.seq);

  let cursorTs = leadingFallbackTs;
  let maxEventTs = Math.max(rawCreatedAt ?? 0, parseTimestampMs(folded.lastEventTs) ?? 0);
  for (const entry of timeline) {
    if (entry.kind === "thinking") {
      const ts = Math.max(entry.target.ts, cursorTs);
      entry.target.ts = ts;
      cursorTs = ts;
      if (ts > maxEventTs) maxEventTs = ts;
      continue;
    }
    const tool = entry.target;
    const rawArrivedAt = parseTimestampMs(tool.arrivedAt);
    const arrivedAt = rawArrivedAt !== undefined ? Math.max(rawArrivedAt, cursorTs) : cursorTs;
    tool.arrivedAt = arrivedAt;
    cursorTs = arrivedAt;
    if (arrivedAt > maxEventTs) maxEventTs = arrivedAt;
    const rawCompletedTs = tool.completed ? parseTimestampMs(tool.ts) : undefined;
    if (rawCompletedTs !== undefined) {
      const completedTs = Math.max(rawCompletedTs, arrivedAt);
      tool.ts = completedTs;
      if (tool.durationMs === undefined) {
        tool.durationMs = Math.max(0, completedTs - arrivedAt);
      }
      if (completedTs > maxEventTs) maxEventTs = completedTs;
    } else if (!tool.completed) {
      Reflect.deleteProperty(tool, "ts");
    }
  }

  return {
    ...raw,
    createdAt: maxEventTs,
    text: folded.text,
    ...(normalizedThinking.length > 0
      ? {
          thinkingText: normalizedThinking.map((seg) => seg.text).join(""),
          thinkingSegments: normalizedThinking,
        }
      : folded.thinkingText
        ? { thinkingText: folded.thinkingText }
        : {}),
    ...(normalizedTools.length > 0 ? { tools: normalizedTools } : {}),
  };
}

/**
 * Reads the frames of the tape's own dispatch attempt (header columns, not the
 * payload) and folds them. A journal over the byte cap keeps the synthetic
 * payload; query errors propagate like any other prepare read (retryable).
 *
 * Every prepare runs after this tape's Phase A, and persistGatewayLiveFrame
 * drops frames that reach the dispatch row lock after Phase A committed, so
 * every prepare attempt reads the same frames.
 */
export async function foldSyntheticServiceRestartTape(
  q: Pool | PoolClient,
  tape: { sessionId: string; userId: string; tapeId: string },
  raw: unknown,
): Promise<unknown> {
  if (!isSyntheticServiceRestartPayload(raw)) return raw;
  const header = (
    await q.query<{ dispatch_id: string | null; attempt_no: number | null }>(
      `SELECT dispatch_id::text,attempt_no
         FROM client_session_turn_tapes
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [tape.sessionId, tape.userId, tape.tapeId],
    )
  ).rows[0];
  if (!header?.dispatch_id || header.attempt_no === null) return raw;
  const params = [header.dispatch_id, header.attempt_no, tape.sessionId, tape.userId];
  const size = await q.query<{ bytes: string }>(
    `SELECT COALESCE(SUM(octet_length(f.payload)),0)::text AS bytes
       FROM client_session_live_streams s
       JOIN client_session_live_frames f ON f.stream_key=s.stream_key
      WHERE s.dispatch_id=$1::uuid AND s.attempt_no=$2
        AND s.session_id=$3 AND s.user_id=$4 AND s.source='gateway'`,
    params,
  );
  if (Number(size.rows[0]?.bytes ?? 0) > SERVICE_RESTART_FOLD_MAX_FRAME_BYTES) return raw;
  const rows = (
    await q.query<{ payload: Buffer; created_at?: Date | string | number | null }>(
      `SELECT f.payload, f.created_at
         FROM client_session_live_streams s
         JOIN client_session_live_frames f ON f.stream_key=s.stream_key
        WHERE s.dispatch_id=$1::uuid AND s.attempt_no=$2
          AND s.session_id=$3 AND s.user_id=$4 AND s.source='gateway'
        ORDER BY f.record_id`,
      params,
    )
  ).rows;
  const payloads: unknown[] = [];
  const frameCreatedAtMs: Array<number | undefined> = [];
  for (const row of rows) {
    try {
      payloads.push(JSON.parse(Buffer.from(row.payload).toString("utf8")));
      frameCreatedAtMs.push(parseTimestampMs(row.created_at));
    } catch {
      /* a corrupt frame only loses itself */
    }
  }
  return applyServiceRestartFold(
    raw,
    foldServiceRestartLiveFrames(payloads, { frameCreatedAtMs }),
  );
}
