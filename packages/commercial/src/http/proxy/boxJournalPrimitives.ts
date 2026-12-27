/**
 * Foundational error, advisory lock, usage evidence, and core type contracts
 * for the Box durable journal.
 *
 * Extracted from `boxDurableJournal.ts` to break the 7-file cycle between
 * `boxDurableJournal` and its companion modules (`boxIdleChain`,
 * `boxJournalFailure`, `boxStoredToolHandoff`, `boxToolChainClose`,
 * `boxToolResumeClaim`, `boxToolRollover`).
 */
import type { PoolClient } from "pg";
import type { BoxUsageEvidence } from "../../billing/boxJournalEvidence.js";
import type { BoxCallFingerprint } from "./boxCallFingerprint.js";
import type { BoxNativePointer } from "./boxNativePointer.js";
import type { BoxReplayMessagePointer } from "./boxReplayMessageFile.js";
import type { BoxToolUseDigest } from "./boxToolInputHash.js";
import type { BoxMatchedToolResult } from "./boxToolResultMatcher.js";
import type { ProxyBody } from "./shared.js";

export class BoxDurableJournalError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BoxDurableJournalError";
  }
}

export type { BoxUsageEvidence } from "../../billing/boxJournalEvidence.js";

export function validUsageEvidence(value: unknown): value is BoxUsageEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const usage = value as Record<string, unknown>;
  const keys = ["cacheReadTokens", "cacheWriteTokens", "inputTokens", "outputTokens"];
  return (
    Object.keys(usage).length === keys.length &&
    keys.every(
      (key) => Object.hasOwn(usage, key) && Number.isSafeInteger(usage[key]) && Number(usage[key]) >= 0,
    )
  );
}

export interface BoxJournalAdmission {
  requestId: string;
  uid: bigint;
  accountId: bigint;
  model: string;
  fingerprint: BoxCallFingerprint;
  /** Live callers provide the original body so the alias is derived and
   * checked here, never accepted as an unrelated caller-supplied hash. */
  canonicalBody?: ProxyBody;
  /** New calls with a private Message writer must never terminalize/clean
   * without a same-round capsule pointer. Old in-flight rows omit this. */
  replayRequired?: boolean;
  runNonce: string;
  leaseEpoch: string;
  invocationMode?: "text" | "detached_tool";
  /** Hash of model-affecting context actually launched in the detached CLI. */
  contextHash?: string;
  detachedRunnerHash?: string;
  catalogHash?: string;
  /** Exact upstream CLI model already selected by the authenticated Box route.
   * Required only for newly detached text runs, not legacy text capsules. */
  upstreamModel?: string;
  /** Optional completed-turn native cache claim, never inferred from body hash. */
  nativeClaim?: {
    ownerRequestId: string;
    pointer: BoxNativePointer;
    upstreamModel: string;
  };
  /** First native invocation mints an opaque Claude UUID in its own run cwd. */
  nativeStart?: {
    sessionId: string;
    cliCwd: string;
    /** The build that writes the transcript; absent where native resume is unverified. */
    cliVersion?: BoxNativePointer["cliVersion"];
    /** OCV5-383: the prompt layout this run stages the transcript with. */
    promptLayout?: BoxNativePointer["promptLayout"];
  };
}

export interface BoxToolResumeClaim {
  readonly ownerRequestId: string;
  readonly accountId: bigint;
  readonly runNonce: string;
  readonly leaseEpoch: string;
  readonly spoolOffset: number;
  readonly roundNo: number;
  readonly detachedRunnerHash: string;
  readonly catalogHash: string;
  readonly durableRevision: string;
  readonly results: readonly BoxMatchedToolResult[];
  readonly toolUses: readonly BoxToolUseDigest[];
  /** OCV5-328: hidden calls of the owner's message the CLI answers itself. */
  readonly rejectedToolUses?: readonly { id: string; name: string }[];
  readonly nativeSessionId?: string;
  readonly nativeCliCwd?: string;
  /** The build that wrote the native transcript; absent for chains admitted before it was recorded. */
  readonly nativeCliVersion?: BoxNativePointer["cliVersion"];
  /** OCV5-383: layout the transcript was staged with; absent = legacy (or unrecorded). */
  readonly nativePromptLayout?: BoxNativePointer["promptLayout"];
}

/** A matched HTTP request is observable, never permission to launch it again. */
export interface BoxReplayIdentity {
  readonly requestId: string;
  readonly rootRequestId: string;
  readonly uid: bigint;
  readonly accountId: bigint;
  readonly runNonce: string;
  readonly leaseEpoch: string;
  readonly invocationMode: "text" | "detached_tool";
  readonly state: string;
  readonly roundNo: number;
  readonly spoolOffset: number;
  readonly rootLaunchPermit: boolean;
  readonly messagePointer?: BoxReplayMessagePointer;
  readonly detachedRunnerHash?: string;
  readonly catalogHash?: string;
  readonly upstreamModel?: string;
  readonly resultHashes?: readonly {
    modelToolUseId: string;
    contentHash: string;
    isError: boolean;
  }[];
  /** Immediate previous owner's stored tool digests. Omitted unless that
   * handoff matches this row's catalog, round, runner, and spool offset. */
  readonly priorToolUses?: readonly BoxToolUseDigest[];
  /** OCV5-328: that same handoff's hidden calls, answered by the CLI itself. */
  readonly priorRejectedToolUses?: readonly { id: string; name: string }[];
  /** CLI session stored on the admitted root run. Not the outer CCB session. */
  readonly nativeSessionId?: string;
}

export interface BoxExpiredCloseResult {
  readonly action: "closed" | "would_close" | "already_closed";
  readonly shape: "unbilled_leaf" | "billed_handoff";
  readonly priorBoxState: string;
  readonly ancestors: number;
}

export async function lock(client: PoolClient, keys: string[]): Promise<void> {
  const sorted = [...keys].sort();
  if (sorted.length > 8) {
    throw new BoxDurableJournalError("BOX_ADVISORY_LOCK_KEY_LIMIT");
  }
  for (let i = 0; i < 8; i++) {
    if (i >= sorted.length) break;
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [sorted[i]]);
  }
}

/** Every multi-row transition and resume uses the session advisory lock
 * before taking any row lock. The later FOR UPDATE must revalidate this peek. */
export async function lockChainSession(
  client: PoolClient,
  uid: bigint,
  requestId: string,
): Promise<string> {
  const found = await client.query<{ session_id: string }>(
    `SELECT ctx->>'boxSessionId' AS session_id FROM request_finalize_journal
      WHERE request_id=$1 AND user_id=$2`,
    [requestId, uid.toString()],
  );
  const sessionId = found.rows[0]?.session_id;
  if (
    found.rowCount !== 1 ||
    typeof sessionId !== "string" ||
    !/^[A-Za-z0-9._:-]{1,256}$/.test(sessionId)
  ) {
    throw new BoxDurableJournalError("BOX_TOOL_CHAIN_INVALID");
  }
  await lock(client, [`box:session:${uid}:${sessionId}`]);
  return sessionId;
}
