/**
 * Origin-session cron must stamp the conversation model, not the process default.
 * Run: npx tsx --test packages/commercial/src/__tests__/cronOriginAdmitModel.test.ts
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { atImageBoundary, holdImagePeers } from "../dispatch/imageHandoffGate.js";

import type { AdmitUserTurnInput, AdmitUserTurnResult } from "../db/pgSessionsBackend.js";
import { ModelSwitchCostError, type ModelSwitchCostService } from "../billing/modelSwitchCost.js";
import {
  DEFAULT_PROMPT_QUEUE_PREPARATION_TIMEOUT_MS,
  classifyTurnDispatchReceipt,
  executeCronOriginInject,
  lookupCronOriginSessionModel,
  resolveCronOriginAdmitModel,
  type CronOriginExecutor,
} from "../ws/userChatBridge.js";

describe("resolveCronOriginAdmitModel", () => {
  test("production preparation budget is not shorter than the legal PG statement budget", () => {
    assert.ok(DEFAULT_PROMPT_QUEUE_PREPARATION_TIMEOUT_MS >= 30_000);
  });

  test("keeps a grok-build origin session on grok-build", () => {
    assert.equal(resolveCronOriginAdmitModel("grok-build"), "grok-build");
  });

  test("trims whitespace", () => {
    assert.equal(resolveCronOriginAdmitModel("  glm-5.3-zai  "), "glm-5.3-zai");
  });

  test("falls back when the session has no model", () => {
    assert.equal(resolveCronOriginAdmitModel(null), null);
    assert.equal(resolveCronOriginAdmitModel(undefined), null);
    assert.equal(resolveCronOriginAdmitModel(""), null);
    assert.equal(resolveCronOriginAdmitModel("   "), null);
  });

  test("rejects values that cannot be a dispatch model", () => {
    assert.equal(resolveCronOriginAdmitModel("bad model"), null);
    assert.equal(resolveCronOriginAdmitModel("a".repeat(65)), null);
    assert.equal(resolveCronOriginAdmitModel("glm/5.3"), null);
  });
});

describe("turn dispatch receipt classification", () => {
  const expected = {
    dispatchId: "d-1",
    attemptNo: 2,
    sessionId: "s-1",
    clientMessageId: "c-1",
  };

  test("queued/running/terminal receipts with the exact identity are accepted", () => {
    assert.equal(classifyTurnDispatchReceipt({ ...expected, state: "queued", outcome: null }, expected), "accepted");
    assert.equal(classifyTurnDispatchReceipt({ ...expected, state: "running", outcome: null }, expected), "accepted");
    assert.equal(classifyTurnDispatchReceipt({ ...expected, state: "terminal", outcome: "completed" }, expected), "accepted");
  });

  test("rejected duplicate is never accepted; identity/status mismatches are invalid", () => {
    assert.equal(
      classifyTurnDispatchReceipt({ ...expected, state: "rejected", outcome: "not_accepted" }, expected),
      "rejected",
    );
    assert.equal(
      classifyTurnDispatchReceipt({ ...expected, attemptNo: 3, state: "queued", outcome: null }, expected),
      "invalid",
    );
    assert.equal(
      classifyTurnDispatchReceipt({ ...expected, state: "terminal", outcome: null }, expected),
      "invalid",
    );
  });
});

function fakeAdmitted(input: AdmitUserTurnInput): AdmitUserTurnResult {
  const now = new Date();
  return {
    kind: "admitted",
    workspaceMode: "legacy",
    takeover: false,
    dispatch: {
      traceId: input.traceId ?? null,
      dispatchId: input.dispatchId,
      userId: input.uid,
      sessionId: input.sessionId,
      clientMessageId: input.clientMessageId,
      agentId: input.agentId,
      model: input.model,
      requestHash: input.requestHash,
      billingRequestId: input.billingRequestId,
      attemptNo: 1,
      status: "admitted",
      outcome: null,
      failureCode: null,
      conflictReason: null,
      resolution: null,
      resolvedAt: null,
      clientNotified: false,
      ownerId: input.ownerId,
      leaseEpoch: 1,
      leaseUntil: new Date(now.getTime() + 90_000),
      anchorSeq: 5n,
      admittedAt: now,
      acceptedAt: null,
      terminalAt: null,
      lastAttemptAt: now,
    },
  };
}

function fakeExisting(
  input: AdmitUserTurnInput,
  kind: "already_owned" | "in_flight",
  status: "admitted" | "accepted" | "rejecting",
): AdmitUserTurnResult {
  const admitted = fakeAdmitted(input);
  assert.equal(admitted.kind, "admitted");
  if (admitted.kind !== "admitted") throw new Error("unreachable");
  return {
    kind,
    workspaceMode: "legacy",
    dispatch: { ...admitted.dispatch, status },
  };
}

describe("injectCronOriginTurn stamps admit + inbound.model", () => {
  const uid = 3n;
  const input = {
    uid,
    sessionId: "webmtbs84bpm104yg",
    text: "⏰ 定时续跑\n核验",
    clientMessageId: "cron-origin-cron240ccc",
    agentId: "main",
  };

  function setup(opts: {
    lookupSessionModel?: (sessionId: string, sessionUserId: string) => Promise<string | null | undefined>;
  }) {
    const admits: AdmitUserTurnInput[] = [];
    const frames: Array<{ type?: string; model?: string }> = [];
    const owners: string[] = [];
    const executor: CronOriginExecutor = ({ encoded, admitted }) => {
      frames.push(JSON.parse(encoded.toString("utf8")) as { type?: string; model?: string });
      owners.push(admitted.leaseOwnerId);
      return { kind: "claimed" };
    };
    const run = () => executeCronOriginInject({
      input,
      lookupSessionModel: opts.lookupSessionModel,
      admitUserTurn: async (admitInput) => {
        admits.push(admitInput);
        return fakeAdmitted(admitInput);
      },
      executor,
    });
    return { run, admits, frames, owners };
  }

  test("a roundtable handoff uses one normal main turn; review alone reopens the panel", async () => {
    for (const mode of ["solo", "team"] as const) {
      const clientMessageId = mode === "solo" ? "rt-exec-rt_001" : "rt-review-rt_001";
      const frames: Record<string, unknown>[] = [];
      const result = await executeCronOriginInject({
        input: { ...input, clientMessageId, roundtableContinuation: {
          expectedModel: "gpt-6.3-astra", mode, effortLevel: "high",
        } },
        lookupSessionModel: async () => "gpt-6.3-astra",
        admitUserTurn: async (args) => {
          assert.equal(args.exclusiveSession, true);
          assert.equal(args.sessionId, input.sessionId);
          return fakeAdmitted(args);
        },
        executor: ({ encoded }) => {
          frames.push(JSON.parse(encoded.toString("utf8")));
          return { kind: "claimed" };
        },
      });
      assert.equal(result.kind, "injected");
      assert.equal(frames.length, 1);
      assert.equal(frames[0]!.collabMode, mode);
      assert.equal(frames[0]!.teamMode, mode === "team");
      assert.equal(frames[0]!.swarmMode, false);
      assert.equal(frames[0]!.expertTeam, undefined);
      assert.equal(frames[0]!.agentId, "main");
      assert.equal(frames[0]!.model, "gpt-6.3-astra");
      assert.equal(frames[0]!.effortLevel, "high");
    }
  });

  test("reserved handoff IDs require a matching continuation mode", async () => {
    for (const mode of [undefined, "team"] as const) {
      const result = await executeCronOriginInject({
        input: { ...input, clientMessageId: "rt-exec-rt_1",
          ...(mode ? { roundtableContinuation: { expectedModel: "gpt-6.3-astra", mode } } : {}) },
        lookupSessionModel: async () => "gpt-6.3-astra",
        admitUserTurn: async () => { throw new Error("unexpected admission"); },
      });
      assert.deepEqual(result, { kind: "failed", reason: "model_route_rejected" });
    }
  });

  test("roundtable never changes the selected model or waives interactive confirmation", async () => {
    for (const model of [null, "other", "gpt-6.3-astra"]) {
      const result = await executeCronOriginInject({
        input: { ...input, clientMessageId: "rt-exec-rt_1",
          roundtableContinuation: { expectedModel: "gpt-6.3-astra", mode: "solo" } },
        lookupSessionModel: async () => model,
        modelSwitchCost: { assertAuthorized: async () => {
          throw new ModelSwitchCostError("MODEL_SWITCH_CONFIRMATION_REQUIRED", "confirm");
        } } as unknown as ModelSwitchCostService,
        admitUserTurn: async () => { throw new Error("unexpected admission"); },
      });
      assert.deepEqual(result, { kind: "failed", reason: model === "gpt-6.3-astra"
        ? "MODEL_SWITCH_CONFIRMATION_REQUIRED" : "model_route_rejected" });
    }
  });

  test("grok-build session stamps admitUserTurn.model and inbound.message.model", async () => {
    const { run, admits, frames, owners } = setup({
      lookupSessionModel: async (sessionId, sessionUserId) => {
        assert.equal(sessionId, input.sessionId);
        assert.equal(sessionUserId, "c:3");
        return "grok-build";
      },
    });
    const result = await run();
    assert.equal(result.kind, "injected");
    assert.equal(admits.length, 1);
    assert.equal(admits[0]!.model, "grok-build");
    assert.equal((admits[0]!.message as { _routing?: { model?: string } })._routing?.model, "grok-build");
    assert.equal(frames.length, 1);
    assert.equal(frames[0]!.type, "inbound.message");
    assert.equal(frames[0]!.model, "grok-build");
    assert.equal(owners[0], `cron-origin:${input.clientMessageId}`);
  });

  test("pgPool path reads only client_sessions.model_id (no tape hydration)", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params: params ?? [] });
        return { rows: [{ model_id: "grok-build" }], rowCount: 1 };
      },
    };
    assert.equal(await lookupCronOriginSessionModel(pool as never, input.sessionId, "c:3"), "grok-build");
    assert.equal(queries.length, 1);
    assert.match(queries[0]!.sql, /^SELECT model_id FROM client_sessions WHERE/);
    assert.doesNotMatch(queries[0]!.sql, /messages|tape/i);
    assert.deepEqual(queries[0]!.params, [input.sessionId, "c:3"]);

    const admits: AdmitUserTurnInput[] = [];
    const result = await executeCronOriginInject({
      input,
      pgPool: pool as never,
      admitUserTurn: async (admitInput) => {
        admits.push(admitInput);
        return fakeAdmitted(admitInput);
      },
      executor: () => ({ kind: "claimed" }),
    });
    assert.equal(result.kind, "injected");
    assert.equal(admits[0]!.model, "grok-build");
    assert.equal(queries.length, 2);
  });

  test("missing/deleted session row yields model:null", async () => {
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) };
    assert.equal(await lookupCronOriginSessionModel(pool as never, "gone", "c:3"), null);
  });

  test("lookup failure falls back to model:null and still injects", async () => {
    const { run, admits, frames } = setup({
      lookupSessionModel: async () => {
        throw new Error("backend down");
      },
    });
    const result = await run();
    assert.equal(result.kind, "injected");
    assert.equal(admits.length, 1);
    assert.equal(admits[0]!.model, null);
    assert.equal(frames.length, 1);
    assert.equal(frames[0]!.type, "inbound.message");
    assert.equal(frames[0]!.model, undefined);
  });

  test("already_owned admission is retryable and never becomes a false injected ACK", async () => {
    let executorCalls = 0;
    const result = await executeCronOriginInject({
      input,
      admitUserTurn: async (admitInput) => fakeExisting(admitInput, "already_owned", "admitted"),
      executor: () => { executorCalls++; return { kind: "claimed" }; },
    });
    assert.equal(result.kind, "in_flight");
    assert.equal(executorCalls, 0);
  });

  test("accepted in_flight row is a durable receipt and may ACK without re-send", async () => {
    let executorCalls = 0;
    const result = await executeCronOriginInject({
      input,
      admitUserTurn: async (admitInput) => fakeExisting(admitInput, "in_flight", "accepted"),
      executor: () => { executorCalls++; return { kind: "claimed" }; },
    });
    assert.equal(result.kind, "injected");
    assert.equal(executorCalls, 0);
  });

  test("stale executor may reselect only after explicit not_claimed and keeps one envelope", async () => {
    const envelopes: Array<{ dispatchId: string; attemptNo: number; leaseEpoch: number }> = [];
    const result = await executeCronOriginInject({
      input,
      admitUserTurn: async (admitInput) => fakeAdmitted(admitInput),
      getExecutors: () => [
        ({ admitted }) => {
          envelopes.push(admitted);
          return { kind: "not_claimed" };
        },
        ({ admitted }) => {
          envelopes.push(admitted);
          return { kind: "claimed" };
        },
      ],
    });
    assert.equal(result.kind, "injected");
    assert.equal(envelopes.length, 2);
    assert.deepEqual(envelopes[0], envelopes[1], "reselection reuses dispatch/attempt/epoch");
  });

  test("delivery_unknown stops reselection because bytes may already be in flight", async () => {
    let secondCalls = 0;
    const result = await executeCronOriginInject({
      input,
      admitUserTurn: async (admitInput) => fakeAdmitted(admitInput),
      getExecutors: () => [
        () => ({ kind: "delivery_unknown" }),
        () => { secondCalls++; return { kind: "claimed" }; },
      ],
    });
    assert.deepEqual(result, { kind: "failed", reason: "delivery_unknown" });
    assert.equal(secondCalls, 0);
  });

  test("model rejection survives the executor boundary and never tries a second transport", async () => {
    let calls = 0;
    const result = await executeCronOriginInject({
      input,
      admitUserTurn: async (arg) => fakeAdmitted(arg),
      getExecutors: () => [
        () => ({ kind: "rejected", reason: "model_route_rejected" }),
        () => { calls++; return { kind: "claimed" }; },
      ],
    });
    assert.deepEqual(result, { kind: "failed", reason: "model_route_rejected" });
    assert.equal(calls, 0);
  });

  test("rejected executor receipt returns a non-success result and stops reselection", async () => {
    let secondCalls = 0;
    const result = await executeCronOriginInject({
      input,
      admitUserTurn: async (admitInput) => fakeAdmitted(admitInput),
      getExecutors: () => [
        () => ({ kind: "rejected" }),
        () => { secondCalls++; return { kind: "claimed" }; },
      ],
    });
    assert.deepEqual(result, { kind: "failed", reason: "dispatch_rejected" });
    assert.equal(secondCalls, 0);
  });

  test("OCV5-1543: writer disappears during model lookup; no unbound admission, retry on new writer once", async () => {
    const admits: AdmitUserTurnInput[] = [];
    const sent: string[] = [];
    const carrier = (id: number): CronOriginExecutor => Object.assign(
      ({ admitted }: Parameters<CronOriginExecutor>[0]) => {
        sent.push(admitted.clientMessageId);
        return { kind: "claimed" as const };
      },
      { agentContainerId: id, runtimeKind: "docker" as const },
    );
    let live = [carrier(7143)];
    const run = (retire: boolean) => executeCronOriginInject({
      input,
      getExecutors: () => live,
      lookupSessionModel: async () => {
        if (retire) live = [];
        return "grok-build";
      },
      admitUserTurn: async a => { admits.push(a); return fakeAdmitted(a); },
    });
    assert.equal((await run(true)).kind, "no_transport");
    assert.equal(admits.length, 0);
    assert.deepEqual(sent, []);
    live = [carrier(7144)];
    assert.equal((await run(false)).kind, "injected");
    assert.deepEqual(admits.map(a => a.agentContainerId), [7144]);
    assert.deepEqual(sent, [input.clientMessageId]);
  });

  test("OCV5-1543: held writer parks new durable deliveries, not other generations or admitted claims", async () => {
    const id = 9154312;
    const sent: string[] = [];
    const admitted: string[] = [];
    let gate: ReturnType<typeof holdImagePeers> = holdImagePeers(id);
    const run = (clientMessageId: string, containerId = id, race = false) => executeCronOriginInject({
      input: { ...input, clientMessageId },
      getExecutors: () => [Object.assign(() => {
        sent.push(clientMessageId);
        return { kind: "claimed" as const };
      }, { agentContainerId: containerId, runtimeKind: "docker" as const })],
      admitUserTurn: async a => {
        admitted.push(clientMessageId);
        if (race) gate = holdImagePeers(id);
        return fakeAdmitted(a);
      },
    });
    try {
      assert.ok(gate);
      assert.equal((await run("lsc-wait")).kind, "no_transport");
      assert.equal((await run(input.clientMessageId)).kind, "no_transport");
      assert.equal(admitted.length, 0);
      assert.equal((await run("lsc-other", id + 1)).kind, "injected");
      assert.equal((await run("manual-send")).kind, "injected");
      gate.finish(false);
      // An outstanding handoff intent alone is not a transport outage.
      atImageBoundary(id, () => {});
      assert.equal((await run("lsc-wait", id, true)).kind, "injected");
      assert.deepEqual(admitted, ["lsc-other", "manual-send", "lsc-wait"]);
      assert.deepEqual(sent, admitted);
    } finally {
      gate?.finish(false);
      atImageBoundary(id);
    }
  });

  test("executor carrier metadata stamps agentContainerId and runtimeKind at admission", async () => {
    const admits: AdmitUserTurnInput[] = [];
    const executor: CronOriginExecutor = Object.assign(
      () => ({ kind: "claimed" as const }),
      { agentContainerId: 7143, runtimeKind: "docker" as const },
    );
    const result = await executeCronOriginInject({
      input,
      admitUserTurn: async (admitInput) => {
        admits.push(admitInput);
        return fakeAdmitted(admitInput);
      },
      getExecutors: () => [executor],
    });
    assert.equal(result.kind, "injected");
    assert.equal(admits.length, 1);
    assert.equal(admits[0]!.agentContainerId, 7143);
    assert.equal(admits[0]!.runtimeKind, "docker");
  });

  test("claimed callback stamps sent+_systemCallback and broadcasts cronOrigin outbound.ack", async () => {
    const admits: AdmitUserTurnInput[] = [];
    const broadcasted: unknown[] = [];
    const result = await executeCronOriginInject({
      input: {
        uid,
        sessionId: "webmw2i71k6k399qc",
        text: "[系统通知 · 自进化租约列车结果]\n终态: failed",
        clientMessageId: "lsc-eaf9a356aaec2f3a56552236",
        agentId: "main",
      },
      lookupSessionModel: async () => "gemini-3.1-pro-agy",
      admitUserTurn: async (admitInput) => {
        admits.push(admitInput);
        return fakeAdmitted(admitInput);
      },
      executor: () => ({ kind: "claimed" }),
      broadcast: (frame) => broadcasted.push(frame),
    });
    assert.equal(result.kind, "injected");
    assert.equal((admits[0]!.message as { status?: string }).status, "sent");
    assert.equal((admits[0]!.message as { _systemCallback?: boolean })._systemCallback, true);
    assert.equal(broadcasted.length, 1);
    const ack = broadcasted[0] as Record<string, unknown>;
    assert.equal(ack.type, "outbound.ack");
    assert.equal(ack.admitted, true);
    assert.equal(ack.accepted, true);
    assert.equal(ack.clientMessageId, "lsc-eaf9a356aaec2f3a56552236");
    assert.deepEqual(ack.peer, { id: "webmw2i71k6k399qc", kind: "dm" });
    assert.equal((ack.cronOrigin as { model?: string }).model, "gemini-3.1-pro-agy");
  });

  test("OCV5-73: previously_failed emits previously_failed_unexecuted ONLY for proven not_accepted + not_billed", async () => {
    const makePreviouslyFailed = (
      admitInput: AdmitUserTurnInput,
      patch: Partial<{
        outcome: "not_accepted" | "executed_error" | "crashed" | "interrupted";
        failureCode: string | null;
        producerFencedAt: Date | null;
        visibleAt: number | null;
      }>,
    ): AdmitUserTurnResult => {
      const admitted = fakeAdmitted(admitInput);
      if (admitted.kind !== "admitted") throw new Error("unreachable");
      return {
        kind: "previously_failed",
        workspaceMode: "legacy",
        dispatch: {
          ...admitted.dispatch,
          status: "terminal",
          outcome: patch.outcome ?? "not_accepted",
          failureCode: patch.failureCode ?? "DISPATCH_NOT_ACCEPTED",
          producerFencedAt: patch.producerFencedAt ?? null,
          visibleAt: patch.visibleAt ?? null,
          terminalAt: new Date(),
        },
      };
    };

    // Positive: terminal not_accepted + not_billed → safe dedicated reason
    const safe = await executeCronOriginInject({
      input,
      admitUserTurn: async (a) => makePreviouslyFailed(a, { outcome: "not_accepted" }),
      assessBilling: async () => "not_billed",
      executor: () => {
        throw new Error("must not execute");
      },
    });
    assert.deepEqual(safe, { kind: "failed", reason: "previously_failed_unexecuted" });

    // Negative controls: ALL must fail closed to generic previously_failed (NO epoch bump)
    const unsafeCases: Array<{
      label: string;
      patch: Parameters<typeof makePreviouslyFailed>[1];
      assessBilling?: () => Promise<"billed" | "not_billed">;
    }> = [
      {
        label: "executed_error (already ran / may have billed)",
        patch: { outcome: "executed_error", failureCode: "MODEL_ERROR" },
        assessBilling: async () => "not_billed",
      },
      {
        label: "provisional recovery sentinel RESULT_RECOVERY_PENDING (can late-complete)",
        patch: { outcome: "executed_error", failureCode: "RESULT_RECOVERY_PENDING" },
        assessBilling: async () => "not_billed",
      },
      {
        label: "provisional recovery sentinel SERVICE_RESTART (can late-complete)",
        patch: { outcome: "executed_error", failureCode: "SERVICE_RESTART" },
        assessBilling: async () => "not_billed",
      },
      {
        label: "crashed outcome",
        patch: { outcome: "crashed", failureCode: "CRASHED" },
        assessBilling: async () => "not_billed",
      },
      {
        label: "interrupted outcome",
        patch: { outcome: "interrupted", failureCode: "INTERRUPTED" },
        assessBilling: async () => "not_billed",
      },
      {
        label: "explicit USER_CANCELLED not_accepted",
        patch: { outcome: "not_accepted", failureCode: "USER_CANCELLED" },
        assessBilling: async () => "not_billed",
      },
      {
        label: "producerFencedAt set",
        patch: { outcome: "not_accepted", producerFencedAt: new Date() },
        assessBilling: async () => "not_billed",
      },
      {
        label: "visibleAt set (already showed output)",
        patch: { outcome: "not_accepted", visibleAt: Date.now() },
        assessBilling: async () => "not_billed",
      },
      {
        label: "not_accepted but billing evidence exists",
        patch: { outcome: "not_accepted" },
        assessBilling: async () => "billed",
      },
      {
        label: "not_accepted when billing oracle throws (fail closed)",
        patch: { outcome: "not_accepted" },
        assessBilling: async () => {
          throw new Error("pg transient failure");
        },
      },
      {
        label: "not_accepted with no billing oracle / pgPool (fail closed)",
        patch: { outcome: "not_accepted" },
        assessBilling: undefined,
      },
    ];

    for (const c of unsafeCases) {
      const res = await executeCronOriginInject({
        input,
        admitUserTurn: async (a) => makePreviouslyFailed(a, c.patch),
        ...(c.assessBilling ? { assessBilling: c.assessBilling } : {}),
        executor: () => {
          throw new Error("must not execute");
        },
      });
      assert.deepEqual(
        res,
        { kind: "failed", reason: "previously_failed" },
        `expected fail-closed generic previously_failed for: ${c.label}`,
      );
    }
  });

  test("OCV5-1186: system callback waives MODEL_SWITCH_CONFIRMATION_REQUIRED while preserving balance and authz guardrails", async () => {
    const admits: AdmitUserTurnInput[] = [];
    const frames: Array<{ type?: string; model?: string }> = [];
    const logs: string[] = [];
    const confirmRequiredSvc = {
      assertAuthorized: async () => {
        throw new ModelSwitchCostError("MODEL_SWITCH_CONFIRMATION_REQUIRED", "confirm popup");
      },
    } as unknown as ModelSwitchCostService;

    const okRes = await executeCronOriginInject({
      input: {
        uid,
        sessionId: "webmw2i71k6k399qc",
        text: "🎫 lease ls-test 已满足",
        clientMessageId: "lsc-1186-confirm-waive",
        agentId: "main",
      },
      modelSwitchCost: confirmRequiredSvc,
      lookupSessionModel: async () => "gpt-6.2-sol",
      admitUserTurn: async (admitInput) => {
        admits.push(admitInput);
        return fakeAdmitted(admitInput);
      },
      executor: ({ encoded }) => {
        frames.push(JSON.parse(encoded.toString("utf8")) as { type?: string; model?: string });
        return { kind: "claimed" };
      },
      log: {
        info: (msg: string) => logs.push(msg),
        warn: () => {},
        error: () => {},
      } as never,
    });
    assert.equal(okRes.kind, "injected");
    assert.equal(admits.length, 1);
    assert.equal(admits[0]!.model, "gpt-6.2-sol");
    assert.equal((admits[0]!.message as { _systemCallback?: boolean })._systemCallback, true);
    assert.equal(frames[0]!.model, "gpt-6.2-sol");
    assert.ok(logs.some((m) => m.includes("waived interactive model switch confirmation")));

    // Balance insufficiency, unauthorized model, and unexpected errors must remain fail-closed.
    for (const [thrown, expectedReason] of [
      [new ModelSwitchCostError("MODEL_SWITCH_INSUFFICIENT_BALANCE", "low balance"), "MODEL_SWITCH_INSUFFICIENT_BALANCE"],
      [new ModelSwitchCostError("UNAUTHORIZED_MODEL", "no grant"), "UNAUTHORIZED_MODEL"],
      [new Error("pg unavailable"), "MODEL_SWITCH_UNAVAILABLE"],
    ] as const) {
      let admitted = 0;
      const blocked = await executeCronOriginInject({
        input: {
          uid,
          sessionId: "webmw2i71k6k399qc",
          text: "🎫 lease ls-test 已满足",
          clientMessageId: "lsc-1186-blocked",
          agentId: "main",
        },
        modelSwitchCost: {
          assertAuthorized: async () => {
            throw thrown;
          },
        } as unknown as ModelSwitchCostService,
        lookupSessionModel: async () => "gpt-6.2-sol",
        admitUserTurn: async (admitInput) => {
          admitted++;
          return fakeAdmitted(admitInput);
        },
        executor: () => ({ kind: "claimed" }),
      });
      assert.deepEqual(blocked, { kind: "failed", reason: expectedReason });
      assert.equal(admitted, 0);
    }
  });
});
