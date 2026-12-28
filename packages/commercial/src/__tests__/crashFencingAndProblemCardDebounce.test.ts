/**
 * OCV5-995 / OCV5-996 regression suite:
 *   1. Dead docker container immediate crash fencing on RUNNER_CRASHED / reconciler / receipt /
 *      repeated admission not_accepted, blocking re-bind and bypassing the 5.8-minute wait loop.
 *   2. Replacement container provisioning, failover endpoint/carrier resolution, and immediate
 *      recovery_job convergence once the replacement container completes the turn.
 *   3. `remote_native_unavailable` problem_card debounce/merge (DB friction + WS error frame)
 *      within the crash-recovery window, and closing to `recovered` upon completion.
 */

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { WebSocket } from "ws";
import type { MessageLike } from "@openclaude/storage";
import { installDispatchJournal } from "../billing/finalizeJournalReconciler.js";
import { resetPool, setPoolOverride } from "../db/index.js";
import type { QueryRunner } from "../db/queries.js";
import type { PgSessionsDeps } from "../db/sessions/deps.js";
import { scheduleAutomaticRecoveryForFinalizedTurn } from "../db/sessions/pgAutoRecoveryPolicy.js";
import {
  _resetContainerStopFenceForTest,
  clearContainerCrashFence,
  getContainerCrashFenceInfo,
  isContainerCrashFenced,
  isContainerStopFenced,
  isContainerStopTainted,
  isRemoteCarrierFault,
  isRemotePoolModelId,
  markContainerCrashFenced,
} from "../dispatch/containerStopFence.js";
import { resolveDispatchEndpoint } from "../dispatch/resolveDispatchEndpoint.js";
import { lockActiveContainerForDispatch } from "../dispatch/turnDispatchAdmitHelpers.js";
import { runReconcileTick } from "../dispatch/turnDispatchReconciler.js";
import { admitDispatch } from "../dispatch/turnDispatchStore.js";
import {
  CRASH_FENCE_RECOVERY_WAIT_MAX_MS,
  fenceCrashedDockerContainerForTurn,
  hasCrashFencedDueRecoveryCarrier,
  listDueRecoveryCarrierContainers,
  releaseRecoveryForTransportWait,
  settleRecoveryJobForTape,
  type AutomaticRecoveryJobInput,
} from "../dispatch/turnRecoveryStore.js";
import {
  REMOTE_NATIVE_PROBLEM_CARD_MERGE_WINDOW_MS,
  extractSessionIdFromProblemCardCorrelation,
  isRemoteNativeProblemCard,
  productFrictionEventKey,
  recordProductFrictionEvent,
  transitionRecentRemoteNativeProblemCardRecovered,
} from "../productFriction/events.js";
import { resolveContainerLinkEndpoint } from "../ws/containerLinkEndpoint.js";
import { handleTurnDispatchReceipt } from "../ws/turnDispatchReceipt.js";
import { RemoteUpstreamPerformanceTracker } from "../ws/turnPerformance.js";
import {
  _resetRemoteNativeErrorFrameDebounceForTest,
  clearRemoteNativeErrorFrameDebounce,
  recordOrDebounceRemoteNativeErrorFrame,
  sendErrorFrame,
} from "../ws/userErrorFrames.js";

installDispatchJournal();

afterEach(() => {
  _resetContainerStopFenceForTest();
  _resetRemoteNativeErrorFrameDebounceForTest();
});

// ── 1. Immediate crash fencing on RUNNER_CRASHED & dead-container guards ────

describe("OCV5-995 dead container crash fencing", () => {
  test("RUNNER_CRASHED in scheduleAutomaticRecoveryForFinalizedTurn immediately fences docker container 7439", async () => {
    const enqueued: AutomaticRecoveryJobInput[] = [];
    const client = {
      async query(sql: string) {
        if (sql.includes("FROM turn_dispatches d")) {
          return { rows: [{ agent_container_id: "7439", runtime_kind: "docker" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PoolClient;
    const deps = {
      dispatch: {
        async cancelPendingPermissionPromptsForTurn() { return 0; },
        async settleStopControlsForTurn() { return 0; },
        async settleRecoveryJobForTape() { return []; },
        fenceCrashedDockerContainerForTurn,
        async enqueueAutomaticRecoveryJob(_c: PoolClient, input: AutomaticRecoveryJobInput) {
          enqueued.push(input);
          return true;
        },
        async pauseSilentRecoveryLineage() { return []; },
      },
    } as unknown as PgSessionsDeps;

    const userMsg: MessageLike = {
      id: "m-ocv5-995-root",
      role: "user",
      text: "run local task",
      ts: 1_796_000_000_000,
      _routing: { model: "claude-sonnet-4-6", effortLevel: "high" },
    };

    await scheduleAutomaticRecoveryForFinalizedTurn(
      client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: "sess-995-crash",
        clientMessageId: "m-ocv5-995-root",
        tapeSha256: "a".repeat(64),
        currentMessages: [userMsg],
        turn: {
          payload: {
            clientMessageId: "m-ocv5-995-root",
            status: "crashed",
            errorCode: "RUNNER_CRASHED",
            agentId: "main",
            turnKey: "b".repeat(64),
          },
          records: [],
        },
      },
      deps,
    );

    assert.equal(isContainerCrashFenced(7439), true);
    assert.equal(isContainerStopFenced(7439), true);
    assert.equal(isContainerStopTainted(7439), false);
    assert.equal(getContainerCrashFenceInfo(7439)?.reason, "runner_crashed");
  });

  test("RUNNER_CRASHED never fences desktop virtual containers", async () => {
    const client = {
      async query(sql: string) {
        if (sql.includes("FROM turn_dispatches d")) {
          return { rows: [{ agent_container_id: "9001", runtime_kind: "desktop" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PoolClient;
    const deps = {
      dispatch: {
        async cancelPendingPermissionPromptsForTurn() { return 0; },
        async settleStopControlsForTurn() { return 0; },
        async settleRecoveryJobForTape() { return []; },
        fenceCrashedDockerContainerForTurn,
        async enqueueAutomaticRecoveryJob() { return true; },
        async pauseSilentRecoveryLineage() { return []; },
      },
    } as unknown as PgSessionsDeps;

    await scheduleAutomaticRecoveryForFinalizedTurn(
      client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: "sess-995-desktop",
        clientMessageId: "m-ocv5-995-desk",
        tapeSha256: "a".repeat(64),
        currentMessages: [],
        turn: {
          payload: {
            clientMessageId: "m-ocv5-995-desk",
            status: "crashed",
            errorCode: "RUNNER_CRASHED",
            agentId: "main",
            turnKey: "b".repeat(64),
          },
          records: [],
        },
      },
      deps,
    );

    assert.equal(isContainerCrashFenced(9001), false);
    assert.equal(isContainerStopFenced(9001), false);
  });

  test("crash-fenced container 7439 is immediately refused by lockActiveContainerForDispatch, admitDispatch, and resolveContainerLinkEndpoint", async () => {
    markContainerCrashFenced(7439, "runner_crashed");

    const activeRowClient = {
      async query(sql: string) {
        if (sql.includes("FROM agent_containers")) {
          return {
            rows: [
              {
                state: "active",
                runtime_kind: "docker",
                update_required: false,
                bound_ip: "172.30.0.10",
                port: 18789,
                host_uuid: null,
                host_name: "self",
                container_internal_id: "cid-7439",
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PoolClient;

    const locked = await lockActiveContainerForDispatch(activeRowClient, 7439, "docker");
    assert.deepEqual(locked, { kind: "retiring", containerId: 7439 });
    assert.equal(isContainerStopTainted(7439), false, "crash fence must not be coerced to stop-taint");

    const admitRes = await admitDispatch(activeRowClient, {
      dispatchId: "11111111-1111-4111-8111-111111111111",
      userId: 3n,
      sessionId: "sess-995",
      clientMessageId: "m-995-next",
      agentId: "main",
      model: "antigravity-gemini-4-neon-remote",
      requestHash: "h1",
      billingRequestId: "br-1",
      ownerId: "bridge-1",
      anchorSeq: 1n,
      agentContainerId: 7439,
      runtimeKind: "docker",
    });
    assert.deepEqual(admitRes, { kind: "retiring_container", containerId: 7439 });

    const linkEndpoint = await resolveContainerLinkEndpoint(activeRowClient, "v5", 3n, 7439);
    assert.equal(linkEndpoint, null, "container link must treat crash-fenced container as vanished");
  });

  test("handleTurnDispatchReceipt fences docker container on terminal crashed receipt", () => {
    const handled = handleTurnDispatchReceipt(
      JSON.stringify({
        type: "outbound.control.turn_dispatch_receipt",
        dispatchId: "22222222-2222-4222-8222-222222222222",
        attemptNo: 1,
        sessionId: "sess-995",
        clientMessageId: "m-995-rcpt",
        state: "terminal",
        outcome: "crashed",
      }),
      {
        pool: null,
        uid: 3n,
        agentContainerId: 7439,
        runtimeKind: "docker",
        admittedDispatches: new Map(),
        enrichmentDispatches: new Map(),
        claimEnrichmentTerminalization: () => true,
        acceptEnrichmentReceipt: () => true,
        dropAdmittedDispatch: () => {},
        settleCronOriginClaim: () => {},
        hasCronOriginClaim: () => false,
        noteDispatchStreamFrame: () => {},
        broadcast: () => {},
        warn: () => {},
      },
    );
    assert.equal(handled, true);
    assert.equal(isContainerCrashFenced(7439), true);
    assert.equal(getContainerCrashFenceInfo(7439)?.reason, "receipt_crashed");
  });

  test("reconciler bypasses 5-minute rejectMinAge wait for expired admitted dispatch bound to crash-fenced 7439", async () => {
    markContainerCrashFenced(7439, "runner_crashed");
    const nowMs = Date.now();
    // Only 15 seconds old (far below the 5-minute DISPATCH_REJECT_MIN_AGE_MS = 300_000ms)
    const youngAdmittedRow = {
      trace_id: "60500000000000000000000000000099",
      dispatch_id: "33333333-3333-4333-8333-333333333333",
      user_id: "3",
      session_id: "sess-995-fast",
      client_message_id: "m-995-fast",
      agent_id: "main",
      model: "antigravity-gemini-4-neon-remote",
      request_hash: "hash-fast",
      billing_request_id: "br-fast",
      attempt_no: 1,
      status: "admitted",
      outcome: null,
      failure_code: null,
      conflict_reason: null,
      resolution: null,
      resolved_at: null,
      client_notified: false,
      owner_id: "bridge-old",
      lease_epoch: "1",
      lease_until: new Date(nowMs - 5_000),
      anchor_seq: "7",
      admitted_at: new Date(nowMs - 15_000),
      accepted_at: null,
      terminal_at: null,
      last_attempt_at: new Date(nowMs - 15_000),
      visible_head: null,
      visible_at: null,
      producer_fenced_at: null,
      shutdown_ctx: null,
      agent_container_id: "7439",
      runtime_kind: "docker",
    };

    let casRejectingCalled = false;
    let casTerminalCalled = false;
    const fakePool = {
      async query(sql: string) {
        if (sql.includes("FROM turn_dispatches d") && sql.includes("LEFT JOIN client_sessions")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("status = 'admitted'") && sql.includes("lease_until <")) {
          return { rows: [youngAdmittedRow], rowCount: 1 };
        }
        if (sql.includes("SET status = 'rejecting'")) {
          casRejectingCalled = true;
          return { rows: [{ ...youngAdmittedRow, status: "rejecting", lease_epoch: "2" }], rowCount: 1 };
        }
        if (sql.includes("SET status = 'terminal'")) {
          casTerminalCalled = true;
          return {
            rows: [{ ...youngAdmittedRow, status: "terminal", outcome: "not_accepted", failure_code: "DISPATCH_NOT_ACCEPTED" }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        return {
          query: fakePool.query,
          release: () => {},
        };
      },
    } as unknown as Pool;

    const rejectIfAbsentCalls: Array<number | null | undefined> = [];
    const counts = await runReconcileTick({
      pool: fakePool,
      now: () => nowMs,
      rejectMinAgeMs: 300_000,
      container: {
        rejectIfAbsent: async (id) => {
          rejectIfAbsentCalls.push(id.agentContainerId);
          return { kind: "ok", state: "rejected" };
        },
        getDispatchState: async () => ({ kind: "ok", state: "absent" }),
      },
    });

    assert.equal(casRejectingCalled, true, "young admitted dispatch on fenced container must enter rejecting immediately");
    assert.equal(rejectIfAbsentCalls.length, 1);
    assert.equal(casTerminalCalled, true);
    assert.equal(counts.rejectedTerminal, 1);
  });

  test("reconciler branch ② fences docker container when getDispatchState reports terminal crashed", async () => {
    const nowMs = Date.now();
    const acceptedRow = {
      trace_id: "60500000000000000000000000000100",
      dispatch_id: "44444444-4444-4444-8444-444444444444",
      user_id: "3",
      session_id: "sess-995-acc",
      client_message_id: "m-995-acc",
      agent_id: "main",
      model: "claude-sonnet-4-6",
      request_hash: "hash-acc",
      billing_request_id: "br-acc",
      attempt_no: 1,
      status: "accepted",
      outcome: null,
      failure_code: null,
      conflict_reason: null,
      resolution: null,
      resolved_at: null,
      client_notified: false,
      owner_id: "bridge-1",
      lease_epoch: "1",
      lease_until: null,
      anchor_seq: "8",
      admitted_at: new Date(nowMs - 60_000),
      accepted_at: new Date(nowMs - 55_000),
      terminal_at: null,
      last_attempt_at: new Date(nowMs - 55_000),
      visible_head: null,
      visible_at: null,
      producer_fenced_at: null,
      shutdown_ctx: null,
      agent_container_id: "7439",
      runtime_kind: "docker",
    };

    const fakePool = {
      async query(sql: string) {
        if (sql.includes("status = 'accepted'") && sql.includes("ORDER BY")) {
          return { rows: [acceptedRow], rowCount: 1 };
        }
        if (sql.includes("SET status = 'terminal'")) {
          return { rows: [{ ...acceptedRow, status: "terminal", outcome: "executed_error" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        return {
          query: fakePool.query,
          release: () => {},
        };
      },
    } as unknown as Pool;

    await runReconcileTick({
      pool: fakePool,
      now: () => nowMs,
      container: {
        rejectIfAbsent: async () => ({ kind: "ok", state: "absent" }),
        getDispatchState: async () => ({ kind: "ok", state: "terminal", outcome: "crashed" }),
      },
    });

    assert.equal(isContainerCrashFenced(7439), true);
    assert.equal(getContainerCrashFenceInfo(7439)?.reason, "reconciler_crashed");
  });

  test("OCV5-1050: REMOTE_HOST_CONTROL_FAILED / REMOTE_RELAY_FENCED / remote carrier turns NEVER crash-fence healthy local docker containers", async () => {
    assert.equal(isRemoteCarrierFault("REMOTE_HOST_CONTROL_FAILED"), true);
    assert.equal(isRemoteCarrierFault("REMOTE_RELAY_FENCED"), true);
    assert.equal(isRemoteCarrierFault("lane failed: REMOTE_LANE_CLOSED"), true);
    assert.equal(isRemoteCarrierFault("remote_native_unavailable"), true);
    assert.equal(isRemoteCarrierFault("RUNNER_CRASHED", "子进程异常退出 (code 1)"), false);
    assert.equal(isRemotePoolModelId("antigravity-gemini-4-neon-remote"), true);
    assert.equal(isRemotePoolModelId("claude-sonnet-4-6"), false);

    const makeDeps = () =>
      ({
        dispatch: {
          async cancelPendingPermissionPromptsForTurn() { return 0; },
          async settleStopControlsForTurn() { return 0; },
          async settleRecoveryJobForTape() { return []; },
          fenceCrashedDockerContainerForTurn,
          async enqueueAutomaticRecoveryJob() { return true; },
          async pauseSilentRecoveryLineage() { return []; },
        },
      }) as unknown as PgSessionsDeps;

    // 1) Finalized turn with REMOTE_HOST_CONTROL_FAILED in payload.errorDetail must not fence
    let dispatchQueried = false;
    await scheduleAutomaticRecoveryForFinalizedTurn(
      {
        async query(sql: string) {
          if (sql.includes("FROM turn_dispatches d")) {
            dispatchQueried = true;
            return { rows: [{ agent_container_id: "7453", runtime_kind: "docker", model: "antigravity-gemini-4-neon-remote" }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as PoolClient,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: "sess-1050-host-ctl",
        clientMessageId: "m-1050-host-ctl",
        tapeSha256: "a".repeat(64),
        currentMessages: [],
        turn: {
          payload: {
            clientMessageId: "m-1050-host-ctl",
            status: "crashed",
            errorCode: "RUNNER_CRASHED",
            errorDetail: "REMOTE_HOST_CONTROL_FAILED",
            agentId: "main",
            turnKey: "b".repeat(64),
          },
          records: [],
        },
      },
      makeDeps(),
    );
    assert.equal(dispatchQueried, false, "remote errorDetail short-circuits before DB lookup");
    assert.equal(isContainerCrashFenced(7453), false);

    // 2) Finalized turn with REMOTE_RELAY_FENCED in error record payload must not fence
    await scheduleAutomaticRecoveryForFinalizedTurn(
      {
        async query(sql: string) {
          if (sql.includes("FROM turn_dispatches d")) {
            return { rows: [{ agent_container_id: "7454", runtime_kind: "docker", model: "claude-sonnet-4-6" }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as PoolClient,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: "sess-1050-relay",
        clientMessageId: "m-1050-relay",
        tapeSha256: "a".repeat(64),
        currentMessages: [],
        turn: {
          payload: {
            clientMessageId: "m-1050-relay",
            status: "crashed",
            errorCode: "RUNNER_CRASHED",
            agentId: "main",
            turnKey: "b".repeat(64),
          },
          records: [
            {
              payload: {
                id: "err-1",
                role: "assistant",
                text: "REMOTE_RELAY_FENCED",
                ts: 1,
                _isError: true,
                _errorCode: "RUNNER_CRASHED",
                _errorDetail: "REMOTE_RELAY_FENCED",
              },
            },
          ],
        },
      },
      makeDeps(),
    );
    assert.equal(isContainerCrashFenced(7454), false);

    // 3) Remote-driver-v4 journal (is_remote_carrier=true) without REMOTE_* errorDetail must not fence
    await scheduleAutomaticRecoveryForFinalizedTurn(
      {
        async query(sql: string) {
          if (sql.includes("FROM turn_dispatches d")) {
            return {
              rows: [{
                agent_container_id: "7455",
                runtime_kind: "docker",
                model: "antigravity-gemini-4-neon-remote",
                is_remote_carrier: true,
                has_local_journal: false,
              }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as PoolClient,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: "sess-1050-v4",
        clientMessageId: "m-1050-v4",
        tapeSha256: "a".repeat(64),
        currentMessages: [],
        turn: {
          payload: {
            clientMessageId: "m-1050-v4",
            status: "crashed",
            errorCode: "RUNNER_CRASHED",
            agentId: "main",
            turnKey: "b".repeat(64),
          },
          records: [],
        },
      },
      makeDeps(),
    );
    assert.equal(isContainerCrashFenced(7455), false);

    // 4) Local fallback of a -remote model (has_local_journal=true, is_remote_carrier=false, local error) STILL fences
    await scheduleAutomaticRecoveryForFinalizedTurn(
      {
        async query(sql: string) {
          if (sql.includes("FROM turn_dispatches d")) {
            return {
              rows: [{
                agent_container_id: "7456",
                runtime_kind: "docker",
                model: "antigravity-gemini-4-neon-remote",
                is_remote_carrier: false,
                has_local_journal: true,
              }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as PoolClient,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: "sess-1050-local-fb",
        clientMessageId: "m-1050-local-fb",
        tapeSha256: "a".repeat(64),
        currentMessages: [],
        turn: {
          payload: {
            clientMessageId: "m-1050-local-fb",
            status: "crashed",
            errorCode: "RUNNER_CRASHED",
            errorDetail: "子进程异常退出 (code 137)",
            agentId: "main",
            turnKey: "b".repeat(64),
          },
          records: [],
        },
      },
      makeDeps(),
    );
    assert.equal(isContainerCrashFenced(7456), true);

    // 5) handleTurnDispatchReceipt ignores remote terminal crashed receipts (tracked remote turn, even after outbound.message settled)
    const tracker = new RemoteUpstreamPerformanceTracker();
    tracker.begin({
      traceId: "a".repeat(32),
      clientMessageId: "m-1050-rcpt-remote",
      sessionId: "sess-1050-rcpt",
      requestId: "req-1050-1",
      dispatchId: "66666666-6666-4666-8666-666666666666",
      userId: 3n,
      model: "antigravity-gemini-4-neon-remote",
      startedAtMs: 1_000,
    });
    tracker.observeOutboundFrame(
      {
        type: "outbound.message",
        traceId: "a".repeat(32),
        clientMessageId: "m-1050-rcpt-remote",
        peer: { id: "sess-1050-rcpt" },
        isFinal: true,
        isError: true,
        errorCode: "runner_crashed",
      },
      undefined,
      undefined,
      2_000,
    );
    assert.equal(
      tracker.isTrackedRemoteTurn({
        clientMessageId: "m-1050-rcpt-remote",
        dispatchId: "66666666-6666-4666-8666-666666666666",
      }),
      true,
    );

    handleTurnDispatchReceipt(
      JSON.stringify({
        type: "outbound.control.turn_dispatch_receipt",
        dispatchId: "66666666-6666-4666-8666-666666666666",
        attemptNo: 1,
        sessionId: "sess-1050-rcpt",
        clientMessageId: "m-1050-rcpt-remote",
        state: "terminal",
        outcome: "crashed",
        userFailureCode: "RUNNER_CRASHED",
      }),
      {
        pool: null,
        uid: 3n,
        agentContainerId: 7457,
        runtimeKind: "docker",
        isRemoteExecution: (ref) => tracker.isTrackedRemoteTurn(ref),
        admittedDispatches: new Map(),
        enrichmentDispatches: new Map(),
        claimEnrichmentTerminalization: () => true,
        acceptEnrichmentReceipt: () => true,
        dropAdmittedDispatch: () => {},
        settleCronOriginClaim: () => {},
        hasCronOriginClaim: () => false,
        noteDispatchStreamFrame: () => {},
        broadcast: () => {},
        warn: () => {},
      },
    );
    assert.equal(isContainerCrashFenced(7457), false, "tracked remote turn receipt must not fence local container");

    // 6) handleTurnDispatchReceipt with PG lookup after reconnect skips remote dispatch and fences local dispatch
    handleTurnDispatchReceipt(
      JSON.stringify({
        type: "outbound.control.turn_dispatch_receipt",
        dispatchId: "77777777-7777-4777-8777-777777777777",
        attemptNo: 1,
        sessionId: "sess-1050-rcpt-pg",
        clientMessageId: "m-1050-rcpt-pg-remote",
        state: "terminal",
        outcome: "crashed",
      }),
      {
        pool: {
          async query() {
            return { rows: [{ model: "antigravity-gemini-4-neon-remote", is_remote_carrier: true, has_local_journal: false }], rowCount: 1 };
          },
        } as unknown as Pool,
        uid: 3n,
        agentContainerId: 7458,
        runtimeKind: "docker",
        admittedDispatches: new Map(),
        enrichmentDispatches: new Map(),
        claimEnrichmentTerminalization: () => true,
        acceptEnrichmentReceipt: () => true,
        dropAdmittedDispatch: () => {},
        settleCronOriginClaim: () => {},
        hasCronOriginClaim: () => false,
        noteDispatchStreamFrame: () => {},
        broadcast: () => {},
        warn: () => {},
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(isContainerCrashFenced(7458), false, "PG-attributed remote dispatch receipt must not fence");

    handleTurnDispatchReceipt(
      JSON.stringify({
        type: "outbound.control.turn_dispatch_receipt",
        dispatchId: "88888888-8888-4888-8888-888888888888",
        attemptNo: 1,
        sessionId: "sess-1050-rcpt-pg-local",
        clientMessageId: "m-1050-rcpt-pg-local",
        state: "terminal",
        outcome: "crashed",
      }),
      {
        pool: {
          async query() {
            return { rows: [{ model: "claude-sonnet-4-6", is_remote_carrier: false, has_local_journal: true }], rowCount: 1 };
          },
        } as unknown as Pool,
        uid: 3n,
        agentContainerId: 7459,
        runtimeKind: "docker",
        admittedDispatches: new Map(),
        enrichmentDispatches: new Map(),
        claimEnrichmentTerminalization: () => true,
        acceptEnrichmentReceipt: () => true,
        dropAdmittedDispatch: () => {},
        settleCronOriginClaim: () => {},
        hasCronOriginClaim: () => false,
        noteDispatchStreamFrame: () => {},
        broadcast: () => {},
        warn: () => {},
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(isContainerCrashFenced(7459), true, "PG-attributed local dispatch crashed receipt must still fence");

    // 7) Reconciler branch ② must NOT crash-fence local container for a remote-pool dispatch
    const nowMs = Date.now();
    const remoteAcceptedRow = {
      trace_id: "60500000000000000000000000000105",
      dispatch_id: "99999999-9999-4999-8999-999999999999",
      user_id: "3",
      session_id: "sess-1050-reconciler",
      client_message_id: "m-1050-reconciler",
      agent_id: "main",
      model: "antigravity-gemini-4-neon-remote",
      request_hash: "hash-rec-1050",
      billing_request_id: "br-rec-1050",
      attempt_no: 1,
      status: "accepted",
      outcome: null,
      failure_code: null,
      conflict_reason: null,
      resolution: null,
      resolved_at: null,
      client_notified: false,
      owner_id: "bridge-1",
      lease_epoch: "1",
      lease_until: null,
      anchor_seq: "9",
      admitted_at: new Date(nowMs - 60_000),
      accepted_at: new Date(nowMs - 55_000),
      terminal_at: null,
      last_attempt_at: new Date(nowMs - 55_000),
      visible_head: null,
      visible_at: null,
      producer_fenced_at: null,
      shutdown_ctx: null,
      agent_container_id: "7460",
      runtime_kind: "docker",
    };
    const fakePool = {
      async query(sql: string) {
        if (sql.includes("status = 'accepted'") && sql.includes("ORDER BY")) {
          return { rows: [remoteAcceptedRow], rowCount: 1 };
        }
        if (sql.includes("WHERE d.dispatch_id = $1::uuid")) {
          return {
            rows: [{ model: "antigravity-gemini-4-neon-remote", is_remote_carrier: true, has_local_journal: false }],
            rowCount: 1,
          };
        }
        if (sql.includes("SET status = 'terminal'")) {
          return { rows: [{ ...remoteAcceptedRow, status: "terminal", outcome: "executed_error" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        return { query: fakePool.query, release: () => {} };
      },
    } as unknown as Pool;

    await runReconcileTick({
      pool: fakePool,
      now: () => nowMs,
      container: {
        rejectIfAbsent: async () => ({ kind: "ok", state: "absent" }),
        getDispatchState: async () => ({ kind: "ok", state: "terminal", outcome: "crashed" }),
      },
    });
    assert.equal(isContainerCrashFenced(7460), false, "reconciler must not crash-fence local container on remote-carrier turn crash");
  });
});

// ── 2. Replacement container provisioning, failover, and fast job convergence ─

describe("OCV5-995 replacement provisioning and recovery job convergence", () => {
  test("listDueRecoveryCarrierContainers excludes crash-fenced 7439 and passes fenced IDs to SQL so replacement 7440 is selected", async () => {
    markContainerCrashFenced(7439, "runner_crashed");
    const capturedParams: unknown[][] = [];
    const capturedSqls: string[] = [];
    const q = {
      async query(sql: string, params?: unknown[]) {
        capturedSqls.push(sql);
        capturedParams.push(params ?? []);
        return { rows: [{ container_id: 7439 }, { container_id: 7440 }], rowCount: 2 };
      },
    } as unknown as PoolClient;

    const carriers = await listDueRecoveryCarrierContainers(q, 3n, "v5");
    assert.deepEqual(carriers, [{ container_id: 7440 }]);
    assert.match(capturedSqls[0]!, /update_required = false/);
    assert.match(capturedSqls[0]!, /id = ANY\(\$3::bigint\[\]\)/);
    assert.deepEqual(capturedParams[0]![2], ["7439"]);

    const blocked = await hasCrashFencedDueRecoveryCarrier(
      {
        async query() {
          return { rows: [{ ok: 1 }], rowCount: 1 };
        },
      } as unknown as PoolClient,
      3n,
      "v5",
    );
    assert.equal(blocked, true);
  });

  test("resolveDispatchEndpoint skips crash-fenced 7439 even when still active in DB and routes to replacement 7440", async () => {
    markContainerCrashFenced(7439, "runner_crashed");
    const fakePool = {
      async query(sql: string) {
        if (sql.includes("WHERE ac.id = $1")) {
          return {
            rows: [
              {
                id: "7439",
                state: "active",
                bound_ip: "172.30.0.10",
                port: 18789,
                host_name: "self",
                runtime_kind: "docker",
                update_required: false,
              },
            ],
            rowCount: 1,
          };
        }
        // Fallback query returns 7439 first (newer updated_at) and 7440 second
        return {
          rows: [
            { id: "7439", bound_ip: "172.30.0.10", port: 18789, host_name: "self" },
            { id: "7440", bound_ip: "172.30.0.20", port: 18789, host_name: "self" },
          ],
          rowCount: 2,
        };
      },
      async end() {},
    } as unknown as Pool;

    setPoolOverride(fakePool);
    try {
      const ep = await resolveDispatchEndpoint({
        uid: 3n,
        dispatchId: "55555555-5555-4555-8555-555555555555",
        attemptNo: 1,
        sessionId: "sess-995-ep",
        clientMessageId: "m-995-ep",
        agentContainerId: 7439,
        runtimeKind: "docker",
      });
      assert.deepEqual(ep, { host: "172.30.0.20", port: 18789, containerId: 7440 });
    } finally {
      await resetPool();
    }
  });

  test("releaseRecoveryForTransportWait caps backoff to <= 5s when waiting for crash-fenced replacement", async () => {
    const delays: number[] = [];
    const pool = {
      async query(_sql: string, params?: unknown[]) {
        delays.push(Number(params?.[3]));
        return { rows: [], rowCount: 1 };
      },
    } as unknown as Pool;

    await releaseRecoveryForTransportWait(
      pool,
      { jobId: "j-1", leaseOwner: "o-1", leaseEpoch: 1, transportWaitAttempt: 8 },
      0,
      CRASH_FENCE_RECOVERY_WAIT_MAX_MS,
    );
    assert.equal(delays[0], CRASH_FENCE_RECOVERY_WAIT_MAX_MS);
  });

  test("settleRecoveryJobForTape immediately settles queued and superseded open recovery jobs on completed turn", async () => {
    let capturedSql = "";
    let capturedParams: unknown[] = [];
    const q = {
      async query(sql: string, params?: unknown[]) {
        capturedSql = sql;
        capturedParams = params ?? [];
        return {
          rows: [
            {
              root_client_message_id: "m-root-995",
              error_code: "admission_restart_unexecuted",
              semantic_recovery_attempt: 2,
              status: "completed",
              pause_reason: null,
            },
          ],
          rowCount: 1,
        };
      },
    } as unknown as PoolClient;

    const settled = await settleRecoveryJobForTape(q, {
      userId: 3n,
      sessionId: "sess-995",
      clientMessageId: "m-new-turn-on-7440",
      outcome: "completed",
    });

    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.status, "completed");
    assert.match(capturedSql, /status IN \('queued','leased','sent','forwarded'\)/);
    assert.match(capturedSql, /\$4='completed' AND source_client_message_id<>\$3/);
    assert.match(capturedSql, /lease_owner=NULL/);
    assert.equal(capturedParams[3], "completed");
  });
});

// ── 3. OCV5-996: remote_native_unavailable problem_card debounce & merge ────

describe("OCV5-996 remote_native_unavailable problem_card debounce and merge", () => {
  test("merges 5 repeated remote_native_unavailable problem_cards across retries into 1 row with attempts=5 and recovers cleanly", async () => {
    type StoredCard = {
      event_key: string;
      user_id: string | null;
      surface: string;
      stage: string;
      code: string;
      outcome: string;
      attempts: number;
      trace_id: string | null;
      session_id: string | null;
      presentation: string | null;
      path: string | null;
      reason: string | null;
      recovered_at: Date | null;
      updated_at: Date;
    };
    const rows = new Map<string, StoredCard>();
    let nowMs = 1_796_000_000_000;

    const runner: QueryRunner = {
      async query(sql: string, params?: unknown[]) {
        const p = params ?? [];
        if (sql.includes("WITH target AS")) {
          const surface = String(p[0]);
          const sessionId = String(p[1]);
          const userId = p[2] == null ? null : String(p[2]);
          const eventKey = String(p[3]);
          const outcome = String(p[4]);
          const attempts = Number(p[5]);
          const traceId = p[12] == null ? null : String(p[12]);
          const presentation = p[13] == null ? null : String(p[13]);
          const path = p[14] == null ? null : String(p[14]);
          const windowMs = Number(p[15]);
          const reason = p[16] == null ? null : String(p[16]);

          const candidates = [...rows.values()]
            .filter(
              (r) =>
                r.surface === surface &&
                r.stage === "problem_card" &&
                r.code.toLowerCase() === "remote_native_unavailable" &&
                r.session_id === sessionId &&
                (r.outcome === "pending" || r.outcome === "failed") &&
                (userId === null || r.user_id === null || r.user_id === userId) &&
                (r.event_key === eventKey || nowMs - r.updated_at.getTime() <= windowMs),
            )
            .sort((a, b) => {
              const aExact = a.event_key === eventKey ? 1 : 0;
              const bExact = b.event_key === eventKey ? 1 : 0;
              if (aExact !== bExact) return bExact - aExact;
              return b.updated_at.getTime() - a.updated_at.getTime();
            });
          const hit = candidates[0];
          if (!hit) return { rows: [], rowCount: 0, command: "UPDATE", oid: 0, fields: [] };
          const nextOutcome =
            hit.outcome === "pending"
              ? outcome
              : hit.outcome === "failed" &&
                  ["recovered", "succeeded", "abandoned", "cancelled"].includes(outcome)
                ? outcome
                : hit.outcome;
          hit.outcome = nextOutcome;
          hit.attempts = Math.min(32, Math.max(outcome === "failed" ? hit.attempts + 1 : hit.attempts, attempts));
          hit.trace_id = traceId ?? hit.trace_id;
          hit.presentation = presentation ?? hit.presentation;
          hit.path = path ?? hit.path;
          hit.reason = reason ?? hit.reason;
          if (outcome === "recovered" || outcome === "succeeded") {
            hit.recovered_at = hit.recovered_at ?? new Date(nowMs);
          }
          hit.updated_at = new Date(nowMs);
          return { rows: [], rowCount: 1, command: "UPDATE", oid: 0, fields: [] };
        }
        if (sql.includes("INSERT INTO product_friction_events")) {
          const key = String(p[0]);
          rows.set(key, {
            event_key: key,
            user_id: p[1] == null ? null : String(p[1]),
            surface: String(p[2]),
            stage: String(p[3]),
            code: String(p[4]),
            outcome: String(p[5]),
            attempts: Number(p[6]),
            trace_id: p[13] == null ? null : String(p[13]),
            session_id: p[14] == null ? null : String(p[14]),
            presentation: p[21] == null ? null : String(p[21]),
            path: p[22] == null ? null : String(p[22]),
            reason: p[23] == null ? null : String(p[23]),
            recovered_at: p[5] === "recovered" ? new Date(nowMs) : null,
            updated_at: new Date(nowMs),
          });
          return { rows: [], rowCount: 1, command: "INSERT", oid: 0, fields: [] };
        }
        if (sql.includes("UPDATE product_friction_events") && sql.includes("SET outcome = 'recovered'")) {
          const sessionId = String(p[0]);
          const userId = p[1] == null ? null : String(p[1]);
          const windowMs = Number(p[2]);
          let updated = 0;
          for (const r of rows.values()) {
            if (
              r.stage === "problem_card" &&
              r.code.toLowerCase() === "remote_native_unavailable" &&
              r.session_id === sessionId &&
              (r.outcome === "pending" || r.outcome === "failed") &&
              (userId === null || r.user_id === null || r.user_id === userId) &&
              nowMs - r.updated_at.getTime() <= windowMs
            ) {
              r.outcome = "recovered";
              r.recovered_at = r.recovered_at ?? new Date(nowMs);
              r.updated_at = new Date(nowMs);
              updated++;
            }
          }
          return { rows: [], rowCount: updated, command: "UPDATE", oid: 0, fields: [] };
        }
        return { rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] };
      },
    };

    assert.equal(isRemoteNativeProblemCard({ stage: "problem_card", code: "remote_native_unavailable" }), true);
    assert.equal(extractSessionIdFromProblemCardCorrelation("sess996:m-root-1"), "sess996");

    // 5 consecutive failures over 5 minutes with different attempt cmids on the same session
    for (let i = 1; i <= 5; i++) {
      nowMs += 60_000;
      await recordProductFrictionEvent(
        {
          correlation: `sess996:m-attempt-${i}`,
          userId: 3n,
          surface: "chat",
          stage: "problem_card",
          code: "remote_native_unavailable",
          outcome: "failed",
          attempts: 1,
          traceId: `trace-${i}`,
          sessionId: "sess996",
          presentation: "red",
          path: "immediate",
          reason: "remote_native_binding_rejected",
        },
        runner,
      );
    }

    assert.equal(rows.size, 1, "5 repeated remote_native_unavailable cards in window must merge into 1 row");
    const firstKey = productFrictionEventKey({
      correlation: "sess996:m-attempt-1",
      surface: "chat",
      stage: "problem_card",
    });
    const merged = rows.get(firstKey)!;
    assert.equal(merged.attempts, 5);
    assert.equal(merged.outcome, "failed");
    assert.equal(merged.trace_id, "trace-5");

    // A separate session is NOT merged into sess996
    await recordProductFrictionEvent(
      {
        correlation: "sessOther:m-1",
        userId: 3n,
        surface: "chat",
        stage: "problem_card",
        code: "remote_native_unavailable",
        outcome: "failed",
        sessionId: "sessOther",
        presentation: "red",
      },
      runner,
    );
    assert.equal(rows.size, 2);

    // Recovery completes on container 7440 -> closes sess996 card as recovered
    nowMs += 120_000;
    const closed = await transitionRecentRemoteNativeProblemCardRecovered(
      { sessionId: "sess996", userId: 3n },
      runner,
    );
    assert.equal(closed, true);
    assert.equal(merged.outcome, "recovered");
    assert.ok(merged.recovered_at instanceof Date);

    // After recovery + new crash window, a brand-new incident creates a fresh card
    nowMs += REMOTE_NATIVE_PROBLEM_CARD_MERGE_WINDOW_MS + 60_000;
    await recordProductFrictionEvent(
      {
        correlation: "sess996:m-new-incident",
        userId: 3n,
        surface: "chat",
        stage: "problem_card",
        code: "remote_native_unavailable",
        outcome: "failed",
        sessionId: "sess996",
        presentation: "red",
      },
      runner,
    );
    assert.equal(rows.size, 3);
  });

  test("sendErrorFrame debounces repeated REMOTE_NATIVE_UNAVAILABLE frames during automatic recovery on same session+root", () => {
    const sent: string[] = [];
    const fakeWs = {
      readyState: WebSocket.OPEN,
      send(payload: string) {
        sent.push(payload);
      },
    } as unknown as WebSocket;

    // 1st automatic recovery failure emits the single problem card frame
    sendErrorFrame(fakeWs, "REMOTE_NATIVE_UNAVAILABLE", "remote node unavailable", {
      peerId: "sess-996-ws",
      clientMessageId: "m-rec-1",
      isAutomaticRecovery: true,
      recoveryRootClientMessageId: "m-root-996",
    });
    // Retries 2..5 within the 10-minute crash window are debounced (no duplicate red cards)
    for (let i = 2; i <= 5; i++) {
      sendErrorFrame(fakeWs, "REMOTE_NATIVE_UNAVAILABLE", "remote node unavailable", {
        peerId: "sess-996-ws",
        clientMessageId: `m-rec-${i}`,
        isAutomaticRecovery: true,
        recoveryRootClientMessageId: "m-root-996",
      });
    }
    assert.equal(sent.length, 1, "only 1 red card frame emitted across 5 automatic retries");

    // Verify debounce state recorded 5 attempts and 4 suppressed
    const peek = recordOrDebounceRemoteNativeErrorFrame({
      sessionId: "sess-996-ws",
      rootClientMessageId: "m-root-996",
      isAutomaticRecovery: true,
    });
    assert.equal(peek.emit, false);
    assert.equal(peek.attempts, 6);
    assert.equal(peek.suppressedCount, 5);

    // Once replacement container 7440 accepts a turn, debounce resets for future incidents
    clearRemoteNativeErrorFrameDebounce("sess-996-ws");
    sendErrorFrame(fakeWs, "REMOTE_NATIVE_UNAVAILABLE", "remote node unavailable", {
      peerId: "sess-996-ws",
      clientMessageId: "m-future-1",
      isAutomaticRecovery: true,
      recoveryRootClientMessageId: "m-future-root",
    });
    assert.equal(sent.length, 2);
    clearContainerCrashFence(7439);
  });
});
