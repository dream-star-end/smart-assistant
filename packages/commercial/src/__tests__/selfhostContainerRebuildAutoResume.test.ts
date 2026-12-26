import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { turnRecoveryIdentity } from "@openclaude/protocol";
import * as storagePkg from "@openclaude/storage";
import type { MessageLike } from "@openclaude/storage";
import { resolveConfirmedContainerRebuildAutoResumeEnabled } from "../bootstrap/v5WorkersBootstrap.js";
import type { PgSessionsCtx, PgSessionsDeps } from "../db/sessions/deps.js";
import { scheduleAutomaticRecoveryForFinalizedTurn } from "../db/sessions/pgAutoRecoveryPolicy.js";
import { createPgDispatchAdmissionStore } from "../db/sessions/pgDispatchAdmissionStore.js";
import { validateAndPrepareRecoveryMessage } from "../db/sessions/pgDispatchRecoveryValidator.js";
import type { AdmitUserTurnInput } from "../db/sessions/types.js";
import { fenceCrashedDockerContainerForTurn, type AutomaticRecoveryJobInput } from "../dispatch/turnRecoveryStore.js";

const SESSION_ID = "webocv51004rebuild";
const CLIENT_MSG_ID = "m-ocv5-1004-source";
const TURN_KEY = "b".repeat(64);
const TAPE_SHA = "c".repeat(64);

type ContainerEvidenceRow = {
  agent_container_id: number | null;
  runtime_kind: string | null;
  container_state: string | null;
  container_status: string | null;
  has_replacement_docker_container: boolean;
};

function makeFakeClient(opts: {
  containerRow?: ContainerEvidenceRow | null;
  hasSuccessfulUsage?: boolean;
  leftoverPayloads?: unknown[];
  sessionMessages?: MessageLike[];
  finalizedTape?: {
    tape_id: string;
    status: string;
    waive_reason: string | null;
    turn_key: string | null;
  } | null;
  tapeRecords?: MessageLike[];
  terminalDispatch?: { outcome: string; failure_code: string | null } | null;
}) {
  const queries: string[] = [];
  const client = {
    async query(sql: string) {
      queries.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("UPDATE client_sessions")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM client_sessions") && sql.includes("FOR UPDATE")) {
        if (!opts.sessionMessages) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              messages: JSON.stringify(opts.sessionMessages),
              deleted_at: null,
              next_seq: 2,
              archived_through_seq: 0,
              archived_count: 0,
              workspace_mode: "isolated_v1",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM client_session_turn_tapes")) {
        return opts.finalizedTape
          ? { rows: [opts.finalizedTape], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM client_session_live_streams")) {
        const rows = (opts.leftoverPayloads ?? []).map((payload) => ({
          payload: Buffer.from(JSON.stringify(payload), "utf8"),
        }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("FROM usage_records")) {
        return opts.hasSuccessfulUsage
          ? { rows: [{ "?column?": 1 }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM turn_dispatches d") && sql.includes("LEFT JOIN agent_containers ac")) {
        return opts.containerRow
          ? { rows: [opts.containerRow], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM turn_dispatches") && sql.includes("status='terminal'")) {
        return opts.terminalDispatch
          ? { rows: [opts.terminalDispatch], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM client_session_turn_tape_records")) {
        const rows = (opts.tapeRecords ?? []).map((payload) => ({
          payload: Buffer.from(JSON.stringify(payload), "utf8"),
          payload_encoding: "raw",
          cold_blob_ref: null,
        }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  } as unknown as PoolClient;
  return { client, queries };
}

function makeFakeDeps() {
  const enqueued: AutomaticRecoveryJobInput[] = [];
  const paused: unknown[] = [];
  const deps = {
    dispatch: {
      async cancelPendingPermissionPromptsForTurn() {
        return 0;
      },
      async settleStopControlsForTurn() {
        return 0;
      },
      async settleRecoveryJobForTape() {
        return [];
      },
      fenceCrashedDockerContainerForTurn,
      async enqueueAutomaticRecoveryJob(_client: PoolClient, input: AutomaticRecoveryJobInput) {
        enqueued.push(input);
        return { jobId: "job-1004" };
      },
      async pauseSilentRecoveryLineage(_client: PoolClient, input: unknown) {
        paused.push(input);
        return [];
      },
    },
  } as unknown as PgSessionsDeps;
  return { deps, enqueued, paused };
}

function makeSourceUserMessage(overrides: Record<string, unknown> = {}): MessageLike {
  return {
    id: CLIENT_MSG_ID,
    role: "user",
    text: "请帮我继续完成重构",
    _modelText: "请帮我继续完成重构",
    ts: 1_796_000_000_000,
    _routing: { model: "antigravity-gemini-4-neon", effortLevel: "high", swarmMode: false },
    ...overrides,
  } as MessageLike;
}

describe("OCV5-1004 selfhost confirmed container-rebuild auto-resume", () => {
  test("resolveConfirmedContainerRebuildAutoResumeEnabled only enables selfhost v5 unless disabled by env", () => {
    const selfhostOk = { status: "ok" as const, flavor: "selfhost" as const };
    const commercialOk = { status: "ok" as const, flavor: "commercial" as const };
    const invalid = { status: "error" as const, flavor: "selfhost" as const };

    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(selfhostOk, "v5", {}), true);
    assert.equal(
      resolveConfirmedContainerRebuildAutoResumeEnabled(selfhostOk, "v5", {
        OC_SELFHOST_CONTAINER_REBUILD_AUTO_RESUME: "1",
      }),
      true,
    );
    assert.equal(
      resolveConfirmedContainerRebuildAutoResumeEnabled(selfhostOk, "v5", {
        OC_SELFHOST_CONTAINER_REBUILD_AUTO_RESUME: "0",
      }),
      false,
    );
    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(selfhostOk, "v3", {}), false);
    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(commercialOk, "v5", {}), false);
    assert.equal(resolveConfirmedContainerRebuildAutoResumeEnabled(invalid, "v5", {}), false);
  });

  test("Persistent never auto-resumes after a container rebuild", async () => {
    const { client } = makeFakeClient({
      containerRow: {
        agent_container_id: 7446, runtime_kind: "docker", container_state: "vanished",
        container_status: "stopped", has_replacement_docker_container: true,
      },
      hasSuccessfulUsage: true,
    });
    const { deps, enqueued } = makeFakeDeps();
    const result = await scheduleAutomaticRecoveryForFinalizedTurn(client, {
      uid: 3n, sessionUserId: "c:3", sessionId: SESSION_ID, clientMessageId: CLIENT_MSG_ID,
      tapeSha256: TAPE_SHA, allowConfirmedContainerRebuildAutoResume: true,
      currentMessages: [makeSourceUserMessage({ _routing: {
        model: "gpt-6.3-astra", effortLevel: "persistent",
      } })],
      turn: {
        payload: { clientMessageId: CLIENT_MSG_ID, status: "interrupted", errorCode: "SERVICE_RESTART", agentId: "main", turnKey: TURN_KEY },
        records: [{ payload: { role: "thinking", text: "分析代码" } as MessageLike }],
      },
    }, deps);
    assert.equal(result.decision?.scheduled, false);
    assert.equal(result.decision?.reason, "not_recoverable");
    assert.equal(enqueued.length, 0);
  });

  test("schedules checkpoint auto-resume when selfhost flag is ON and docker container is vanished despite in-flight tools and progress", async () => {
    const { client } = makeFakeClient({
      containerRow: {
        agent_container_id: 7446,
        runtime_kind: "docker",
        container_state: "vanished",
        container_status: "provisioning",
        has_replacement_docker_container: true,
      },
      hasSuccessfulUsage: true,
    });
    const { deps, enqueued } = makeFakeDeps();

    const result = await scheduleAutomaticRecoveryForFinalizedTurn(
      client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: SESSION_ID,
        clientMessageId: CLIENT_MSG_ID,
        tapeSha256: TAPE_SHA,
        currentMessages: [makeSourceUserMessage()],
        allowConfirmedContainerRebuildAutoResume: true,
        turn: {
          payload: {
            clientMessageId: CLIENT_MSG_ID,
            status: "interrupted",
            errorCode: "SERVICE_RESTART",
            agentId: "main",
            turnKey: TURN_KEY,
          },
          records: [
            { payload: { role: "thinking", text: "分析代码" } as MessageLike },
            {
              payload: {
                role: "tool",
                toolName: "Bash",
                _completed: false,
                partial: true,
              } as MessageLike,
            },
            {
              payload: {
                role: "assistant",
                text: "正在执行脚本",
                _errorCode: "SERVICE_RESTART",
                _isError: true,
              } as MessageLike,
            },
          ],
        },
      },
      deps,
    );

    assert.equal(result.decision?.scheduled, true);
    if (result.decision?.scheduled) {
      assert.equal(result.decision.mode, "checkpoint");
      assert.equal(result.decision.attempt, 1);
    }
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0]!.recoveryMode, "checkpoint");
    const content = enqueued[0]!.request.content as Record<string, unknown>;
    assert.match(String(content.text), /继续完成刚才因临时异常中断的任务/);
  });

  test("schedules replay for zero-progress synthetic SERVICE_RESTART after confirmed rebuild, and checkpoint when upstream usage exists", async () => {
    const vanishedRow: ContainerEvidenceRow = {
      agent_container_id: 7446,
      runtime_kind: "docker",
      container_state: "vanished",
      container_status: "removed",
      has_replacement_docker_container: true,
    };
    const bareRecords = [
      {
        payload: {
          role: "assistant",
          text: "",
          _errorCode: "SERVICE_RESTART",
          _isError: true,
        } as MessageLike,
      },
    ];

    // Zero progress + zero upstream usage -> replay original user prompt
    const zeroCase = makeFakeClient({ containerRow: vanishedRow, hasSuccessfulUsage: false });
    const zeroDeps = makeFakeDeps();
    const zeroRes = await scheduleAutomaticRecoveryForFinalizedTurn(
      zeroCase.client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: SESSION_ID,
        clientMessageId: CLIENT_MSG_ID,
        tapeSha256: TAPE_SHA,
        currentMessages: [makeSourceUserMessage()],
        allowConfirmedContainerRebuildAutoResume: true,
        turn: {
          payload: {
            clientMessageId: CLIENT_MSG_ID,
            status: "crashed",
            errorCode: "SERVICE_RESTART",
            agentId: "main",
            turnKey: TURN_KEY,
          },
          records: bareRecords,
        },
      },
      zeroDeps.deps,
    );
    assert.equal(zeroRes.decision?.scheduled, true);
    if (zeroRes.decision?.scheduled) assert.equal(zeroRes.decision.mode, "replay");
    assert.equal(zeroDeps.enqueued[0]!.recoveryMode, "replay");
    assert.equal(
      (zeroDeps.enqueued[0]!.request.content as Record<string, unknown>).text,
      "请帮我继续完成重构",
    );

    // Zero live frames BUT upstream usage already recorded -> checkpoint continuation (do not blindly replay)
    const usageCase = makeFakeClient({ containerRow: vanishedRow, hasSuccessfulUsage: true });
    const usageDeps = makeFakeDeps();
    const usageRes = await scheduleAutomaticRecoveryForFinalizedTurn(
      usageCase.client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: SESSION_ID,
        clientMessageId: CLIENT_MSG_ID,
        tapeSha256: TAPE_SHA,
        currentMessages: [makeSourceUserMessage()],
        allowConfirmedContainerRebuildAutoResume: true,
        turn: {
          payload: {
            clientMessageId: CLIENT_MSG_ID,
            status: "crashed",
            errorCode: "SERVICE_RESTART",
            agentId: "main",
            turnKey: TURN_KEY,
          },
          records: bareRecords,
        },
      },
      usageDeps.deps,
    );
    assert.equal(usageRes.decision?.scheduled, true);
    if (usageRes.decision?.scheduled) assert.equal(usageRes.decision.mode, "checkpoint");
    assert.equal(usageDeps.enqueued[0]!.recoveryMode, "checkpoint");
  });

  test("preserves OCV5-241 protection when owning docker container is still active and not replaced", async () => {
    const { client } = makeFakeClient({
      containerRow: {
        agent_container_id: 7447,
        runtime_kind: "docker",
        container_state: "active",
        container_status: "running",
        has_replacement_docker_container: false,
      },
      hasSuccessfulUsage: true,
    });
    const { deps, enqueued } = makeFakeDeps();

    const result = await scheduleAutomaticRecoveryForFinalizedTurn(
      client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: SESSION_ID,
        clientMessageId: CLIENT_MSG_ID,
        tapeSha256: TAPE_SHA,
        currentMessages: [makeSourceUserMessage()],
        allowConfirmedContainerRebuildAutoResume: true,
        turn: {
          payload: {
            clientMessageId: CLIENT_MSG_ID,
            status: "interrupted",
            errorCode: "SERVICE_RESTART",
            agentId: "main",
            turnKey: TURN_KEY,
          },
          records: [
            { payload: { role: "assistant", text: "已经输出内容", _errorCode: "SERVICE_RESTART", _isError: true } as MessageLike },
          ],
        },
      },
      deps,
    );

    assert.equal(result.decision?.scheduled, false);
    if (result.decision && !result.decision.scheduled) {
      assert.equal(result.decision.reason, "checkpoint_unsafe");
    }
    assert.equal(enqueued.length, 0);
  });

  test("stays fail-closed when commercial default (flag OFF) even if docker container is vanished", async () => {
    const { client } = makeFakeClient({
      containerRow: {
        agent_container_id: 7446,
        runtime_kind: "docker",
        container_state: "vanished",
        container_status: "removed",
        has_replacement_docker_container: true,
      },
      hasSuccessfulUsage: true,
    });
    const { deps, enqueued } = makeFakeDeps();

    const result = await scheduleAutomaticRecoveryForFinalizedTurn(
      client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: SESSION_ID,
        clientMessageId: CLIENT_MSG_ID,
        tapeSha256: TAPE_SHA,
        currentMessages: [makeSourceUserMessage()],
        allowConfirmedContainerRebuildAutoResume: false,
        turn: {
          payload: {
            clientMessageId: CLIENT_MSG_ID,
            status: "interrupted",
            errorCode: "SERVICE_RESTART",
            agentId: "main",
            turnKey: TURN_KEY,
          },
          records: [
            { payload: { role: "assistant", text: "已经输出内容", _errorCode: "SERVICE_RESTART", _isError: true } as MessageLike },
          ],
        },
      },
      deps,
    );

    assert.equal(result.decision?.scheduled, false);
    if (result.decision && !result.decision.scheduled) {
      assert.equal(result.decision.reason, "checkpoint_unsafe");
    }
    assert.equal(enqueued.length, 0);
  });

  test("rejects non-docker carriers and unbound dispatches (fail-closed)", async () => {
    for (const containerRow of [
      {
        agent_container_id: 901,
        runtime_kind: "desktop",
        container_state: "vanished",
        container_status: "stopped",
        has_replacement_docker_container: true,
      },
      {
        agent_container_id: null,
        runtime_kind: "docker",
        container_state: null,
        container_status: null,
        has_replacement_docker_container: true,
      },
    ] as ContainerEvidenceRow[]) {
      const { client } = makeFakeClient({ containerRow, hasSuccessfulUsage: true });
      const { deps, enqueued } = makeFakeDeps();
      const result = await scheduleAutomaticRecoveryForFinalizedTurn(
        client,
        {
          uid: 3n,
          sessionUserId: "c:3",
          sessionId: SESSION_ID,
          clientMessageId: CLIENT_MSG_ID,
          tapeSha256: TAPE_SHA,
          currentMessages: [makeSourceUserMessage()],
          allowConfirmedContainerRebuildAutoResume: true,
          turn: {
            payload: {
              clientMessageId: CLIENT_MSG_ID,
              status: "interrupted",
              errorCode: "SERVICE_RESTART",
              agentId: "main",
              turnKey: TURN_KEY,
            },
            records: [
              { payload: { role: "assistant", text: "已有输出", _errorCode: "SERVICE_RESTART", _isError: true } as MessageLike },
            ],
          },
        },
        deps,
      );
      assert.equal(result.decision?.scheduled, false);
      assert.equal(enqueued.length, 0);
    }
  });

  test("still pauses after 2 consecutive zero-progress SERVICE_RESTART attempts (loop guardrail)", async () => {
    const { client } = makeFakeClient({
      containerRow: {
        agent_container_id: 7446,
        runtime_kind: "docker",
        container_state: "vanished",
        container_status: "removed",
        has_replacement_docker_container: true,
      },
      hasSuccessfulUsage: false,
    });
    const { deps, enqueued, paused } = makeFakeDeps();

    const result = await scheduleAutomaticRecoveryForFinalizedTurn(
      client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: SESSION_ID,
        clientMessageId: CLIENT_MSG_ID,
        tapeSha256: TAPE_SHA,
        currentMessages: [
          makeSourceUserMessage({
            _automaticRecovery: true,
            _automaticRecoveryAttempt: 2,
            _automaticRecoveryRootClientMessageId: "m-root-0",
          }),
        ],
        allowConfirmedContainerRebuildAutoResume: true,
        turn: {
          payload: {
            clientMessageId: CLIENT_MSG_ID,
            status: "crashed",
            errorCode: "SERVICE_RESTART",
            agentId: "main",
            turnKey: TURN_KEY,
          },
          records: [
            { payload: { role: "assistant", text: "", _errorCode: "SERVICE_RESTART", _isError: true } as MessageLike },
          ],
        },
      },
      deps,
    );

    assert.equal(result.decision?.scheduled, false);
    if (result.decision && !result.decision.scheduled) {
      assert.equal(result.decision.reason, "silent_no_progress");
    }
    assert.equal(enqueued.length, 0);
    assert.equal(paused.length, 1);
  });

  test("admits scheduled checkpoint auto-resume through admitUserTurn after confirmed docker container rebuild (OCV5-1503)", async () => {
    const vanishedRow: ContainerEvidenceRow = {
      agent_container_id: 7915,
      runtime_kind: "docker",
      container_state: "vanished",
      container_status: "provisioning",
      has_replacement_docker_container: true,
    };
    const tapeRecords: MessageLike[] = [
      { role: "thinking", text: "分析代码与运行单测" } as MessageLike,
      {
        role: "tool",
        toolName: "mcp__openclaude-memory__oc_bash",
        _completed: false,
        partial: true,
      } as MessageLike,
      {
        role: "assistant",
        text: "任务因服务重启中断，此前已生成的过程已完整保留",
        _errorCode: "SERVICE_RESTART",
        _isError: true,
      } as MessageLike,
    ];
    const sourceMsg = makeSourceUserMessage();
    const { client: schedClient } = makeFakeClient({
      containerRow: vanishedRow,
      hasSuccessfulUsage: true,
    });
    const { deps: schedDeps, enqueued } = makeFakeDeps();
    const scheduled = await scheduleAutomaticRecoveryForFinalizedTurn(
      schedClient,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: SESSION_ID,
        clientMessageId: CLIENT_MSG_ID,
        tapeSha256: TAPE_SHA,
        currentMessages: [sourceMsg],
        allowConfirmedContainerRebuildAutoResume: true,
        turn: {
          payload: {
            clientMessageId: CLIENT_MSG_ID,
            status: "crashed",
            errorCode: "SERVICE_RESTART",
            agentId: "main",
            turnKey: TURN_KEY,
          },
          records: tapeRecords.map((payload) => ({ payload })),
        },
      },
      schedDeps,
    );
    assert.equal(scheduled.decision?.scheduled, true);
    assert.equal(enqueued.length, 1);
    const req = enqueued[0]!.request;
    const reqContent = req.content as {
      text: string;
      recovery: NonNullable<AdmitUserTurnInput["recovery"]>;
    };
    const recoveryClientMessageId = String(req.clientMessageId);

    const buildAdmitInput = (): AdmitUserTurnInput => ({
      uid: 3n,
      sessionUserId: "c:3",
      sessionId: SESSION_ID,
      clientMessageId: recoveryClientMessageId,
      agentId: "main",
      model: "antigravity-gemini-4-neon-remote",
      dispatchId: "11111111-1111-4111-8111-111111111111",
      requestHash: "d".repeat(64),
      billingRequestId: "bill-ocv5-1503-1",
      ownerId: "owner-selfhost-b",
      message: {
        id: recoveryClientMessageId,
        role: "user",
        text: reqContent.text,
        ts: 1_797_837_240_000,
      } as MessageLike & { id: string },
      recovery: reqContent.recovery,
    });

    const makeAdmissionStore = (allowConfirmedContainerRebuildAutoResume: boolean, containerRow: ContainerEvidenceRow) => {
      const fake = makeFakeClient({
        containerRow,
        hasSuccessfulUsage: true,
        sessionMessages: [sourceMsg],
        finalizedTape: {
          tape_id: "tape-ocv5-1503",
          status: "crashed",
          waive_reason: null,
          turn_key: TURN_KEY,
        },
        tapeRecords,
        terminalDispatch: { outcome: "crashed", failure_code: "SERVICE_RESTART" },
      });
      const admittedCalls: unknown[] = [];
      const ctx = {
        pool: {
          async connect() {
            return fake.client;
          },
        } as unknown as Pool,
        options: {
          expectedGeneration: 1,
          allowConfirmedContainerRebuildAutoResume,
        },
        expectedGeneration: 1,
        finalizeSingleflight: () => {
          throw new Error("unused");
        },
        deps: {
          storage: storagePkg,
          dispatch: {
            async admitDispatch(_client: PoolClient, args: unknown) {
              admittedCalls.push(args);
              return {
                kind: "admitted" as const,
                takeover: false,
                dispatch: {
                  dispatchId: "11111111-1111-4111-8111-111111111111",
                  userId: 3n,
                  sessionId: SESSION_ID,
                  clientMessageId: recoveryClientMessageId,
                  agentId: "main",
                  model: "antigravity-gemini-4-neon-remote",
                  requestHash: "d".repeat(64),
                  billingRequestId: "bill-ocv5-1503-1",
                  attemptNo: 1,
                  status: "admitted" as const,
                  outcome: null,
                  failureCode: null,
                  conflictReason: null,
                  resolution: null,
                  resolvedAt: null,
                  clientNotified: false,
                  ownerId: "owner-selfhost-b",
                  leaseEpoch: 1,
                  leaseUntil: new Date(Date.now() + 30_000),
                  anchorSeq: 2n,
                  admittedAt: new Date(),
                  acceptedAt: null,
                  terminalAt: null,
                  lastAttemptAt: null,
                },
              };
            },
          },
        } as unknown as PgSessionsDeps,
      } as unknown as PgSessionsCtx;
      return { store: createPgDispatchAdmissionStore(ctx), queries: fake.queries, admittedCalls };
    };

    // 1) Selfhost flag ON + vanished docker container -> admitted
    const allowed = makeAdmissionStore(true, vanishedRow);
    const allowedRes = await allowed.store.admitUserTurn(buildAdmitInput());
    assert.equal(allowedRes.kind, "admitted");
    assert.equal(allowed.admittedCalls.length, 1);

    // 2) Commercial default (flag OFF) -> fail-closed automatic_checkpoint_unsafe without querying agent_containers
    const commercial = makeAdmissionStore(false, vanishedRow);
    const commercialRes = await commercial.store.admitUserTurn(buildAdmitInput());
    assert.deepEqual(commercialRes, {
      kind: "recovery_conflict",
      reason: "automatic_checkpoint_unsafe",
    });
    assert.equal(commercial.admittedCalls.length, 0);
    assert.equal(
      commercial.queries.some((sql) => sql.includes("LEFT JOIN agent_containers ac")),
      false,
    );

    // 3) Selfhost flag ON + owning docker container STILL active -> OCV5-241 protection still rejects at admission
    const activeContainer = makeAdmissionStore(true, {
      agent_container_id: 7915,
      runtime_kind: "docker",
      container_state: "active",
      container_status: "running",
      has_replacement_docker_container: false,
    });
    const activeRes = await activeContainer.store.admitUserTurn(buildAdmitInput());
    assert.deepEqual(activeRes, {
      kind: "recovery_conflict",
      reason: "automatic_checkpoint_unsafe",
    });
    assert.equal(activeContainer.admittedCalls.length, 0);

    // OCV5-1624: the same checkpoint is still available for an explicit manual
    // continuation. No automatic policy or rebuild override may leak into it.
    const manual = buildAdmitInput();
    const identity = turnRecoveryIdentity(SESSION_ID, CLIENT_MSG_ID);
    manual.clientMessageId = identity.clientMessageId;
    manual.message.id = identity.clientMessageId;
    manual.recovery = { automatic: false, sourceClientMessageId: CLIENT_MSG_ID, mode: "checkpoint" };
    const manualRes = await activeContainer.store.admitUserTurn(manual);
    assert.equal(manualRes.kind, "admitted");
    assert.equal(activeContainer.admittedCalls.length, 1);
    assert.equal(
      activeContainer.queries.filter((sql) => sql.includes("LEFT JOIN agent_containers ac")).length,
      1,
      "only the automatic request must read rebuild evidence",
    );
  });

  test("aligns admission mode validation with scheduling for usage-only checkpoint and zero-progress replay after confirmed rebuild (OCV5-1503)", async () => {
    const vanishedRow: ContainerEvidenceRow = {
      agent_container_id: 7915,
      runtime_kind: "docker",
      container_state: "vanished",
      container_status: "removed",
      has_replacement_docker_container: true,
    };
    const bareRecords: MessageLike[] = [
      {
        role: "assistant",
        text: "",
        _errorCode: "SERVICE_RESTART",
        _isError: true,
      } as MessageLike,
    ];

    // Case A: bare synthetic tape + upstream usage -> scheduling picks checkpoint -> admission accepts checkpoint & rejects replay
    const usageSource = makeSourceUserMessage();
    const usageSchedClient = makeFakeClient({ containerRow: vanishedRow, hasSuccessfulUsage: true });
    const usageDeps = makeFakeDeps();
    const usageSched = await scheduleAutomaticRecoveryForFinalizedTurn(
      usageSchedClient.client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: SESSION_ID,
        clientMessageId: CLIENT_MSG_ID,
        tapeSha256: TAPE_SHA,
        currentMessages: [usageSource],
        allowConfirmedContainerRebuildAutoResume: true,
        turn: {
          payload: {
            clientMessageId: CLIENT_MSG_ID,
            status: "crashed",
            errorCode: "SERVICE_RESTART",
            agentId: "main",
            turnKey: TURN_KEY,
          },
          records: bareRecords.map((payload) => ({ payload })),
        },
      },
      usageDeps.deps,
    );
    assert.equal(usageSched.decision?.scheduled, true);
    assert.equal(usageDeps.enqueued[0]!.recoveryMode, "checkpoint");
    const usageReq = usageDeps.enqueued[0]!.request;
    const usageRecovery = (usageReq.content as { recovery: NonNullable<AdmitUserTurnInput["recovery"]> }).recovery;
    const usageCmid = String(usageReq.clientMessageId);

    const makeValidateInput = (
      cmid: string,
      recovery: NonNullable<AdmitUserTurnInput["recovery"]>,
    ): AdmitUserTurnInput => ({
      uid: 3n,
      sessionUserId: "c:3",
      sessionId: SESSION_ID,
      clientMessageId: cmid,
      agentId: "main",
      model: "antigravity-gemini-4-neon-remote",
      dispatchId: "22222222-2222-4222-8222-222222222222",
      requestHash: "e".repeat(64),
      billingRequestId: "bill-ocv5-1503-2",
      ownerId: "owner-selfhost-b",
      message: { id: cmid, role: "user", text: "continue", ts: 1_797_837_240_000 } as MessageLike & { id: string },
      recovery,
    });

    const usageAdmitClient = makeFakeClient({
      containerRow: vanishedRow,
      hasSuccessfulUsage: true,
      sessionMessages: [usageSource],
      finalizedTape: { tape_id: "tape-usage", status: "crashed", waive_reason: null, turn_key: TURN_KEY },
      tapeRecords: bareRecords,
    });
    const usagePrepared = await validateAndPrepareRecoveryMessage(
      usageAdmitClient.client,
      makeValidateInput(usageCmid, usageRecovery),
      usageRecovery,
      { allowConfirmedContainerRebuildAutoResume: true },
    );
    assert.equal(usagePrepared.ok, true);

    const wrongReplayRecovery = { ...usageRecovery, mode: "replay" as const };
    const wrongReplayRes = await validateAndPrepareRecoveryMessage(
      usageAdmitClient.client,
      makeValidateInput(usageCmid, wrongReplayRecovery),
      wrongReplayRecovery,
      { allowConfirmedContainerRebuildAutoResume: true },
    );
    assert.deepEqual(wrongReplayRes, {
      ok: false,
      result: { kind: "recovery_conflict", reason: "recovery_mode_mismatch" },
    });

    // Case B: bare synthetic tape + zero upstream usage on attempt 1 source (producing attempt 2) -> replay admitted
    const attempt1Source = makeSourceUserMessage({
      id: "m-recover-attempt1-src",
      _automaticRecovery: true,
      _automaticRecoveryAttempt: 1,
      _automaticRecoveryRootClientMessageId: CLIENT_MSG_ID,
    });
    const replaySchedClient = makeFakeClient({ containerRow: vanishedRow, hasSuccessfulUsage: false });
    const replayDeps = makeFakeDeps();
    const replaySched = await scheduleAutomaticRecoveryForFinalizedTurn(
      replaySchedClient.client,
      {
        uid: 3n,
        sessionUserId: "c:3",
        sessionId: SESSION_ID,
        clientMessageId: "m-recover-attempt1-src",
        tapeSha256: TAPE_SHA,
        currentMessages: [attempt1Source],
        allowConfirmedContainerRebuildAutoResume: true,
        turn: {
          payload: {
            clientMessageId: "m-recover-attempt1-src",
            status: "crashed",
            errorCode: "SERVICE_RESTART",
            agentId: "main",
            turnKey: TURN_KEY,
          },
          records: bareRecords.map((payload) => ({ payload })),
        },
      },
      replayDeps.deps,
    );
    assert.equal(replaySched.decision?.scheduled, true);
    assert.equal(replayDeps.enqueued[0]!.recoveryMode, "replay");
    const replayReq = replayDeps.enqueued[0]!.request;
    const replayRecovery = (replayReq.content as { recovery: NonNullable<AdmitUserTurnInput["recovery"]> }).recovery;
    const replayCmid = String(replayReq.clientMessageId);

    const replayAdmitClient = makeFakeClient({
      containerRow: vanishedRow,
      hasSuccessfulUsage: false,
      sessionMessages: [attempt1Source],
      finalizedTape: { tape_id: "tape-replay", status: "crashed", waive_reason: null, turn_key: TURN_KEY },
      tapeRecords: bareRecords,
    });
    const replayPrepared = await validateAndPrepareRecoveryMessage(
      replayAdmitClient.client,
      makeValidateInput(replayCmid, replayRecovery),
      replayRecovery,
      { allowConfirmedContainerRebuildAutoResume: true },
    );
    assert.equal(replayPrepared.ok, true);

    // OCV5-1624: a queued replay is a request, not proof. Usage can settle
    // while the job is waiting. Admission must re-read it and refuse replay
    // before any append or dispatch; it must not silently switch the mode.
    const lateUsage = makeFakeClient({
      containerRow: vanishedRow,
      hasSuccessfulUsage: true,
      sessionMessages: [attempt1Source],
      finalizedTape: { tape_id: "tape-replay", status: "crashed", waive_reason: null, turn_key: TURN_KEY },
      tapeRecords: bareRecords,
    });
    const admission = createPgDispatchAdmissionStore({
      pool: { connect: async () => lateUsage.client },
      options: { expectedGeneration: 1, allowConfirmedContainerRebuildAutoResume: true },
      deps: { storage: storagePkg, dispatch: { admitDispatch: () => assert.fail("stale replay dispatched") } },
    } as unknown as PgSessionsCtx);
    assert.deepEqual(await admission.admitUserTurn(makeValidateInput(replayCmid, replayRecovery)), {
      kind: "recovery_conflict",
      reason: "recovery_mode_mismatch",
    });
    assert.ok(lateUsage.queries.some((sql) => sql.includes("FROM usage_records")));
    assert.ok(lateUsage.queries.some((sql) => sql.includes("LEFT JOIN agent_containers ac")));
    assert.ok(!lateUsage.queries.some((sql) => sql.includes("UPDATE client_sessions")));

    // Once a request is recorded, a duplicate must still match the *recorded*
    // lineage/mode. New evidence cannot rebind that identity to a checkpoint.
    const recorded = makeFakeClient({ sessionMessages: [attempt1Source, replayPrepared.message] });
    const validateDuplicate = (recovery: typeof replayRecovery) =>
      validateAndPrepareRecoveryMessage(
        recorded.client,
        makeValidateInput(replayCmid, recovery),
        recovery,
        { allowConfirmedContainerRebuildAutoResume: true },
      );
    assert.deepEqual(await validateDuplicate(replayRecovery), replayPrepared);
    assert.deepEqual(await validateDuplicate({ ...replayRecovery, mode: "checkpoint" }), {
      ok: false,
      result: { kind: "recovery_conflict", reason: "identity_reused" },
    });
  });
});
