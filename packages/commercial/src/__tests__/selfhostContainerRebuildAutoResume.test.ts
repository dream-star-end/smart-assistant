import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PoolClient } from "pg";
import type { MessageLike } from "@openclaude/storage";
import { resolveConfirmedContainerRebuildAutoResumeEnabled } from "../bootstrap/v5WorkersBootstrap.js";
import type { PgSessionsDeps } from "../db/sessions/deps.js";
import { scheduleAutomaticRecoveryForFinalizedTurn } from "../db/sessions/pgAutoRecoveryPolicy.js";
import type { AutomaticRecoveryJobInput } from "../dispatch/turnRecoveryStore.js";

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
}) {
  const queries: string[] = [];
  const client = {
    async query(sql: string) {
      queries.push(sql);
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
      if (sql.includes("FROM client_session_turn_tape_records")) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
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

  test("Persistent never renews a spent allowance by auto-resuming after a container rebuild", async () => {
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
        model: "gpt-6.3-astra", effortLevel: "persistent", persistentLimits: { minutes: 1, tokens: 5000 },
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
});
