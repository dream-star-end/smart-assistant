// pgSessionsBackend — master 会话权威六表的 PostgreSQL 实现门面(RFC-v5-sessions-pg)。
// 具体子域存储拆分至 ./sessions/*.ts;本门面负责聚合跨层依赖(PgSessionsDeps)、装配
// PgSessionsBackend 并保持原有全部具名导出与契约零变更。

import { usesNativeFiniteContextEngine } from "@openclaude/protocol/modelHistory";
import type { Pool, PoolClient } from "pg";
import type {
  LosslessTurnTapeFinalizeRequest,
  LosslessTurnTapeVisibleRequest,
} from "@openclaude/protocol";
import {
  sessionPlans,
  type ChatProject,
  type MessageLike,
  type ServerAuthoredAppendResult,
} from "@openclaude/storage/session-plans";
import {
  canonicalPublishedAgentGroupRecordFingerprint, computeGoalTokensUsed,
  isLosslessRuntimeBatchingEnabled, materializeLosslessTurn,
  materializeRootDomainAgentGroupRecord, parseLosslessTurnPayload,
  type LosslessTurnPayload,
} from "./sessions/losslessTurnTapeCore.js";

import {
  configurePgSessionsRuntimeDeps,
  createRuntimePgSessionsBillingDeps,
  createRuntimePgSessionsDispatchDeps,
  createRuntimePgSessionsGoalDeps,
  resetPgSessionsRuntimeDepsForTest,
  type PgSessionsCtx,
  type PgSessionsDeps,
  type PgSessionsRuntimeDeps,
} from "./sessions/deps.js";
import type {
  DirectTapePageHead, LateDelegateRootDecision, LosslessTurnTapeFinalizeResult,
  LosslessTurnTapeStorageFormat, PgSessionsBackend, PgSessionsBackendOptions,
  PreparedLosslessTurnTape, QueryRunner,
} from "./sessions/types.js";
import {
  _createFinalizeSingleflight, _losslessFinalizeSingleflightKey,
  advanceClientTimelineIdentityInTransaction, escapeNulInSessionMessagesJson,
  lookupLeaseCallbackSession, lookupReleaseProject, notifyRecoveryJobTerminals, probeSessionsDb,
  readClientSessionModelId, withTx,
} from "./sessions/sqlHelpers.js";
import {
  appendPromptQueueUserMessageInTransaction as appendPromptQueueUserMessageInTxImpl,
  appendRecoveryGiveUpTerminalCard as appendRecoveryGiveUpTerminalCardImpl,
} from "./sessions/appendCore.js";
import { readCcbNativeRestoreArchive } from "./sessions/pgTapeUsageAndRecordHydrate.js";
import { userVisibleTapeRecord } from "./sessions/pgTapeSanitizeAndEncode.js";
import {
  createPgChatProjectsStore, readPgChatProject as readPgChatProjectImpl,
} from "./sessions/pgChatProjectsStore.js";
import { createPgProjectAssetsStore } from "./sessions/pgProjectAssetsStore.js";
import { createPgWechatBindingsStore } from "./sessions/pgWechatBindingsStore.js";
import { createPgSessionClaimAndMetaStore } from "./sessions/pgSessionClaimAndMetaStore.js";
import { createPgSessionSearchAndBatchStore } from "./sessions/pgSessionSearchAndBatchStore.js";
import {
  loadSettledUsageAttribution, loadUsageAttributionCredits,
  stageUsageCostLocatorInBillingTransaction,
} from "./sessions/pgUsageAttributionReader.js";
import { createPgUsageAggregationStore } from "./sessions/pgUsageAggregationStore.js";
import {
  createPgSessionsGcStore, startSessionsGcSweeper,
} from "./sessions/pgSessionsGcStore.js";
import {
  _resetAutomaticRecoveryReconcileSkipsForTest, createPgAutoRecoveryStore,
} from "./sessions/pgAutoRecoveryStore.js";
import { createPgDispatchAdmissionStore } from "./sessions/pgDispatchAdmissionStore.js";
import {
  _createPhysicalFinalizeAdmission,
  _prepareLosslessTurnTapeOutsideLocks as prepareLosslessTurnTapeOutsideLocksImpl,
  inspectLateDelegateContinuationAgainstRoot as inspectLateDelegateContinuationImpl,
} from "./sessions/pgTurnTapePrepAndInspect.js";
import {
  LOSSLESS_TURN_RECORD_STAGE_BATCH_BYTES, LOSSLESS_TURN_RECORD_STAGE_BATCH_SIZE,
  _losslessTurnRecordStageBatches, _losslessTurnRecordWriteChunks,
  _setPhaseASqlObserver, _stagePreparedLosslessTurnRecords,
  createPgTurnTapeStageStore,
} from "./sessions/pgTurnTapeStageStore.js";
import {
  commitVisibleLosslessTurnPhaseA as commitVisibleLosslessTurnPhaseAImpl,
  createPgTurnTapePhaseAStore,
} from "./sessions/pgTurnTapePhaseAStore.js";
import { createPgTurnTapeFinalizeStore } from "./sessions/pgTurnTapeFinalizeStore.js";
import {
  hydrateDirectTapePage as hydrateDirectTapePageImpl,
} from "./sessions/pgTapeHydrateReader.js";
import { createPgEngineContextReader } from "./sessions/pgEngineContextReader.js";
import { createPgTimelinePageReader } from "./sessions/pgTimelinePageReader.js";
import {
  createPgTapeRecordReader, listTurnTapeRecordsImpl,
} from "./sessions/pgTapeRecordReader.js";
import { createPgSessionReadAndArchiveStore } from "./sessions/pgSessionReadAndArchiveStore.js";

function directTapeHeaderContinuation(
  header: { continuationOfTurnKey: string | null },
): { continuationOfTurnKey: string | null } {
  return { continuationOfTurnKey: header.continuationOfTurnKey };
}

const PG_SESSIONS_DEPS: PgSessionsDeps = {
  storage: sessionPlans,
  lossless: {
    canonicalPublishedAgentGroupRecordFingerprint, computeGoalTokensUsed,
    isLosslessRuntimeBatchingEnabled, materializeLosslessTurn,
    materializeRootDomainAgentGroupRecord, parseLosslessTurnPayload,
  },
  goal: createRuntimePgSessionsGoalDeps(),
  billing: createRuntimePgSessionsBillingDeps(),
  dispatch: createRuntimePgSessionsDispatchDeps(),
  usesNativeFiniteContextEngine,
  continuationOwnerSqlCol: "t.continuation_of_turn_key",
  headerContinuationExtras: directTapeHeaderContinuation,
};

export function readPgChatProject(
  queryable: QueryRunner,
  userId: string,
  id: string,
): Promise<ChatProject | null> {
  return readPgChatProjectImpl(queryable, userId, id, PG_SESSIONS_DEPS);
}

export function appendPromptQueueUserMessageInTransaction(
  client: PoolClient,
  sessionId: string,
  userId: string,
  message: MessageLike & { id: string; role: "user" },
): Promise<ServerAuthoredAppendResult> {
  return appendPromptQueueUserMessageInTxImpl(client, sessionId, userId, message, PG_SESSIONS_DEPS);
}

export function appendRecoveryGiveUpTerminalCard(
  client: PoolClient,
  input: {
    sessionId: string;
    sessionUserId: string;
    rootClientMessageId: string;
    reason: "silent_no_progress" | "retry_exhausted" | "recovery_refused";
  },
): Promise<boolean> {
  return appendRecoveryGiveUpTerminalCardImpl(client, input, PG_SESSIONS_DEPS);
}

export function inspectLateDelegateContinuationAgainstRoot(
  pool: Pool | PoolClient,
  userId: string,
  request: LosslessTurnTapeFinalizeRequest,
  continuationPayload?: LosslessTurnPayload,
): Promise<LateDelegateRootDecision> {
  return inspectLateDelegateContinuationImpl(pool, userId, request, PG_SESSIONS_DEPS, continuationPayload);
}

export function _prepareLosslessTurnTapeOutsideLocks(
  pool: Pool,
  userId: string,
  request: LosslessTurnTapeFinalizeRequest,
  recordStorageFormat: LosslessTurnTapeStorageFormat,
): Promise<PreparedLosslessTurnTape | null> {
  return prepareLosslessTurnTapeOutsideLocksImpl(
    pool, userId, request, recordStorageFormat, PG_SESSIONS_DEPS,
  );
}

export function hydrateDirectTapePage(
  pool: Pool | PoolClient,
  sessionId: string,
  userId: string,
  tapeId: string,
  tapeSha256: string,
  billingAnchorId: string,
  heads: DirectTapePageHead[],
  extras?: { continuationOfTurnKey?: string | null },
): Promise<MessageLike[]> {
  return hydrateDirectTapePageImpl(
    pool, sessionId, userId, tapeId, tapeSha256, billingAnchorId, heads,
    { continuationOfTurnKey: extras?.continuationOfTurnKey },
  );
}

export function commitVisibleLosslessTurnPhaseA(
  pool: Pool,
  userId: string,
  request: LosslessTurnTapeFinalizeRequest | LosslessTurnTapeVisibleRequest,
  options: { enqueueMaterialization?: boolean } = {},
): Promise<LosslessTurnTapeFinalizeResult> {
  return commitVisibleLosslessTurnPhaseAImpl(pool, userId, request, PG_SESSIONS_DEPS, options);
}

export function createPgSessionsBackend(
  pool: Pool,
  options: PgSessionsBackendOptions,
): PgSessionsBackend {
  const ctx: PgSessionsCtx = {
    pool,
    options,
    expectedGeneration: options.expectedGeneration,
    finalizeSingleflight: _createFinalizeSingleflight<LosslessTurnTapeFinalizeResult>(),
    deps: PG_SESSIONS_DEPS,
  };
  const backend: PgSessionsBackend = {
    probeSessionsDb: () => probeSessionsDb(pool, ctx.expectedGeneration),
    ...createPgChatProjectsStore(ctx),
    ...createPgProjectAssetsStore(ctx),
    ...createPgWechatBindingsStore(ctx),
    ...createPgSessionClaimAndMetaStore(ctx),
    ...createPgSessionSearchAndBatchStore(ctx),
    ...createPgUsageAggregationStore(ctx),
    ...createPgSessionsGcStore(ctx),
    ...createPgAutoRecoveryStore(ctx),
    ...createPgDispatchAdmissionStore(ctx),
    ...createPgTurnTapeStageStore(ctx),
    ...createPgTurnTapePhaseAStore(ctx),
    ...createPgTurnTapeFinalizeStore(ctx),
    ...createPgEngineContextReader(ctx),
    ...createPgTimelinePageReader(ctx),
    ...createPgTapeRecordReader(ctx),
    ...createPgSessionReadAndArchiveStore(ctx),
  };
  return backend;
}

export { leftoverFramesToRecoveryRecords } from "./sessionRecoveryEvidence.js";
export type { HydratedRuntimeBatchDescriptor } from "./runtimeBatch.js";
export {
  configurePgSessionsRuntimeDeps,
  resetPgSessionsRuntimeDepsForTest,
  _resetAutomaticRecoveryReconcileSkipsForTest,
  withTx,
  stageUsageCostLocatorInBillingTransaction,
  loadSettledUsageAttribution,
  loadUsageAttributionCredits,
  advanceClientTimelineIdentityInTransaction,
  escapeNulInSessionMessagesJson,
  notifyRecoveryJobTerminals,
  _createFinalizeSingleflight,
  _losslessFinalizeSingleflightKey,
  readCcbNativeRestoreArchive,
  userVisibleTapeRecord,
  _createPhysicalFinalizeAdmission,
  LOSSLESS_TURN_RECORD_STAGE_BATCH_SIZE,
  LOSSLESS_TURN_RECORD_STAGE_BATCH_BYTES,
  _setPhaseASqlObserver,
  _losslessTurnRecordStageBatches,
  _losslessTurnRecordWriteChunks,
  _stagePreparedLosslessTurnRecords,
  listTurnTapeRecordsImpl,
  startSessionsGcSweeper,
  readClientSessionModelId,
  lookupLeaseCallbackSession,
  lookupReleaseProject,
};
export type {
  SettledUsageAttribution,
  AutomaticRecoveryDecision,
  PgSessionsBackendOptions,
  LosslessTurnTapeStageResult,
  LosslessTurnTapeFinalizeResult,
  LosslessTurnTapeStorage,
  AdmitUserTurnInput,
  AdmitUserTurnResult,
  TurnTapeDispatchState,
  TurnTapeStateResult,
  DispatchAdmissionBackend,
  PgSessionsBackend,
  HydratedTapeRow,
  LateDelegateRootDecision,
  TapeRecordPayload,
  TapeRecordPayloadChunk,
  SessionsGcSweeperOptions,
} from "./sessions/types.js";
export type { MessageLike, PgSessionsRuntimeDeps };
