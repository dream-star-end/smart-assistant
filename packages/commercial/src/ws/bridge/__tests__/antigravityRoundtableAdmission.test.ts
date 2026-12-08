import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Pool } from "pg";
import { WebSocket } from "ws";
import {
  _resetAffinityCapsForTest,
  acquireInflight,
  inflightCount,
  reserveInflight,
} from "../../../account-pool/policy/affinity.js";
import { resetPool, setPoolOverride } from "../../../db/index.js";
import { createOutboundFrameAccessor } from "../../outboundFrameDecode.js";
import { prepareBridgeLocalFallbackTransport } from "../../userChatBridgeLocalFallbackTransport.js";
import {
  executeAntigravityTurnLane,
  isRoundtableInterceptedAntigravityTurn,
} from "../laneAntigravity.js";
import { handleExternalEngineBillingFrame } from "../outboundExternalBilling.js";
import { onContainerMessage } from "../outboundMessage.js";
import { observeOutboundSideChannels } from "../outboundSideChannels.js";
import type { AdmittedDispatch, BridgeConnectionCtx } from "../types.js";

function makeSpendableMockPool(spendable: bigint, sqlLog: Array<{ sql: string; params: unknown[] }>): Pool {
  return {
    end: async () => {},
    query: async (sql: string, params: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      sqlLog.push({ sql: normalized, params });
      if (normalized.includes("FROM users u") && normalized.includes("AS wallet")) {
        return { rows: [{ wallet: spendable.toString(), period: "0" }], rowCount: 1 };
      }
      if (normalized.includes("FROM org_members") || normalized.includes("FROM organizations")) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith("INSERT INTO antigravity_turns")) {
        return { rows: [{ request_id: String(params[0]) }], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE antigravity_turns")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;
}

function makeMockBridgeCtx(args: {
  pgPool: Pool;
  pricing?: BridgeConnectionCtx["shared"]["deps"]["pricing"];
  admitAntigravityTurn?: BridgeConnectionCtx["shared"]["deps"]["admitAntigravityTurn"];
  expireAntigravityRoute?: BridgeConnectionCtx["shared"]["deps"]["expireAntigravityRoute"];
  expireAntigravityRouteForRequest?: BridgeConnectionCtx["shared"]["deps"]["expireAntigravityRouteForRequest"];
  sentUserFrames?: string[];
}): BridgeConnectionCtx {
  const sentUserFrames = args.sentUserFrames ?? [];
  return {
    uid: 4n,
    containerId: 101,
    userRole: "user",
    cleaned: false,
    authorityOn: false,
    authorityDeps: undefined,
    modelCheckerHandle: null,
    containerHasDurableDispatch: false,
    containerHasSystemHelp: false,
    containerChallenge: null,
    bridgeLog: null,
    endpoint: {},
    turnActiveUntil: 0,
    inFlightOutboundPersists: 0,
    userDetached: false,
    loggedRejectedContainerIncident: false,
    userWs: {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (payload: unknown) => {
        sentUserFrames.push(String(payload));
      },
      close: () => {},
    } as unknown as WebSocket,
    pendingAntigravityRelays: new Map(),
    pendingZcodeRelays: new Map(),
    pendingZcodeRequestIds: new Set(),
    activeCodexTurnsByPeer: new Map(),
    admittedDispatches: new Map(),
    enrichmentDispatches: new Map(),
    enrichmentDeadlineChecks: new WeakMap(),
    preparedEnrichmentFrames: new WeakMap(),
    pendingMigrationInstalls: new Map(),
    promptQueueDispatchCancellations: new Map(),
    cronOriginClaimWaiters: new Map(),
    refusedRecoveryJobs: new Map(),
    responseMilestoneTracker: { observe: () => {} } as unknown as BridgeConnectionCtx["responseMilestoneTracker"],
    firstVisiblePersist: {
      begin: () => false,
      settle: () => {},
    } as unknown as BridgeConnectionCtx["firstVisiblePersist"],
    remoteUpstreamPerformanceTracker: {
      observeOutboundFrame: () => {},
      cancel: () => {},
    } as unknown as BridgeConnectionCtx["remoteUpstreamPerformanceTracker"],
    checkDrainComplete: () => {},
    cleanup: () => {},
    shared: {
      shuttingDown: false,
      config: {
        maxFrameBytes: 4 * 1024 * 1024,
        maxBufferedBytes: 16 * 1024 * 1024,
      },
      deps: {
        pgPool: args.pgPool,
        pricing: args.pricing,
        admitAntigravityTurn: args.admitAntigravityTurn,
        expireAntigravityRoute: args.expireAntigravityRoute,
        expireAntigravityRouteForRequest: args.expireAntigravityRouteForRequest,
      },
      adapters: {
        handleTurnDispatchReceiptFromBridge: () => false,
      },
      metrics: {},
      outboundRing: { storeStamped: () => {} },
      browserHandoffObserver: { observeOutboundFrame: () => {} },
      openUserWsForSession: () => [],
      broadcastToUser: () => {},
    },
  } as unknown as BridgeConnectionCtx;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

afterEach(async () => {
  _resetAffinityCapsForTest();
  await resetPool();
});

describe("isRoundtableInterceptedAntigravityTurn predicate", () => {
  it("matches team mode, legacy teamMode, council expertTeam, and solo-promoted expertTeam", () => {
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: {
          channel: "webchat",
          collabMode: "team",
          content: { text: "请讨论技术方案" },
        },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
      }),
      true,
    );

    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: {
          channel: "webchat",
          teamMode: true,
          content: { text: "legacy team flag" },
        },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
      }),
      true,
    );

    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: {
          channel: "webchat",
          collabMode: "swarm",
          expertTeam: {
            id: "et-council",
            name: "架构圆桌",
            memberSlugs: ["architect"],
            collabMode: "team",
            systemHint: "多角度架构评审",
            executionMode: "council",
          },
          content: { text: "/swarm force council" },
        },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
      }),
      true,
    );

    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: {
          channel: "webchat",
          expertTeam: {
            id: "et-default",
            name: "默认团队",
            memberSlugs: ["architect"],
            collabMode: "team",
            systemHint: "默认专家团",
          },
          content: { text: "默认专家团进入圆桌" },
        },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
      }),
      true,
    );
  });

  it("returns false for roundtable handoffs (solo/swarm), normal solo/advisor/swarm, /swarm slash, non-top-level, and kill-switch", () => {
    const validHandoff = {
      roundtableId: "rt_abc123",
      title: "架构评审决议",
      resolutionPath: "/workspace/roundtable/resolution-rt_abc123.md",
      transcriptPath: "/workspace/roundtable/transcript-rt_abc123.md",
      summary: "采用模块化方案",
      targetMode: "solo" as const,
    };

    // Handoff to solo MUST run parent Antigravity
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: {
          channel: "webchat",
          collabMode: "solo",
          roundtableHandoff: validHandoff,
          content: { text: "按决议单兵落地" },
        },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
      }),
      false,
    );

    // Handoff to swarm MUST run parent Antigravity
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: {
          channel: "webchat",
          collabMode: "swarm",
          roundtableHandoff: { ...validHandoff, targetMode: "swarm" },
          content: { text: "按决议蜂群并行落地" },
        },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
      }),
      false,
    );

    // /swarm slash upgrades Antigravity team turn to swarm on gateway
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: {
          channel: "webchat",
          collabMode: "team",
          content: { text: "/swarm 并行实现三个模块" },
        },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
      }),
      false,
    );

    // Expert team swarm_playbook in swarm mode is swarm, not roundtable
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: {
          channel: "webchat",
          collabMode: "swarm",
          expertTeam: {
            id: "et-playbook",
            name: "研发蜂群",
            memberSlugs: ["coding-assistant"],
            collabMode: "swarm",
            systemHint: "研发蜂群协作",
            executionMode: "swarm_playbook",
          },
          content: { text: "开始研发" },
        },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
      }),
      false,
    );

    // Hidden system agents & non-interactive sessionKeys
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: { channel: "webchat", collabMode: "team", content: { text: "x" } },
        agentId: "hidden-reviewer",
        sessionKey: "agent:hidden-reviewer:webchat:dm:sess-1",
      }),
      false,
    );
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: { channel: "webchat", collabMode: "team", content: { text: "x" } },
        agentId: "main",
        sessionKey: "agent:main:cron:dm:sess-1",
      }),
      false,
    );
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: { channel: "webchat", collabMode: "team", content: { text: "x" } },
        agentId: "main",
        sessionKey: "agent:main:delegate:dm:sess-1",
      }),
      false,
    );

    // Non-webchat channel
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: { channel: "wechat", collabMode: "team", content: { text: "x" } },
        agentId: "main",
        sessionKey: "agent:main:wechat:dm:u1",
      }),
      false,
    );

    // Image edit runs before roundtable interception
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: {
          channel: "webchat",
          collabMode: "team",
          content: { text: "x", imageEdit: { mode: "inpaint" } },
        },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
      }),
      false,
    );

    // Legacy checkpoint recovery without explicit collabMode/swarmMode
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: { channel: "webchat", teamMode: true, content: { text: "resume" } },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
        recoveryJob: { recoveryMode: "checkpoint" },
      }),
      false,
    );

    // Runtime rollback kill-switch
    assert.equal(
      isRoundtableInterceptedAntigravityTurn({
        parsedFrame: { channel: "webchat", collabMode: "team", content: { text: "x" } },
        agentId: "main",
        sessionKey: "agent:main:webchat:dm:sess-1",
        env: { OPENCLAUDE_ROUNDTABLE_RUNTIME: "0" },
      }),
      false,
    );
  });
});

describe("executeAntigravityTurnLane — roundtable admission bypass & inflight slot preservation", () => {
  it("skips admitAntigravityTurn, antigravity_turns insert, and __oc_antigravity_route for concurrent roundtable turns", async () => {
    const sqlLog: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = makeSpendableMockPool(500_000n, sqlLog);
    setPoolOverride(pgPool);

    let admitCalls = 0;
    const ctx = makeMockBridgeCtx({
      pgPool,
      admitAntigravityTurn: async (args) => {
        admitCalls += 1;
        reserveInflight("antigravity", ["acct-ultra-1"], args.requestId, 3, Date.now(), 20, "strict");
        return {
          token: "a".repeat(64),
          baseUrl: "http://127.0.0.1:9999/agy",
          accessToken: "tok_access_12345678901234567890",
          accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
          idToken: null,
        };
      },
    });

    const forwardedFrames: Array<Record<string, unknown>> = [];
    const forwardPreparedFrame = (data: Buffer | ArrayBuffer | Buffer[] | string) => {
      forwardedFrames.push(JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data)));
      return true;
    };

    // Reproduce 2026-12-08 incident: 2 simultaneous roundtable sessions (carbon + neon)
    await Promise.all([
      executeAntigravityTurnLane({
        ctx,
        parsedCapture: {
          type: "inbound.message",
          channel: "webchat",
          peer: { id: "sess-rt-1", kind: "dm" },
          agentId: "main",
          clientMessageId: "cmid-rt-1",
          model: "antigravity-gemini-4-carbon",
          collabMode: "team",
          content: { text: "圆桌讨论一" },
        },
        traceCapture: "1".repeat(32),
        logCapture: null,
        authorityModelCapture: "antigravity-gemini-4-carbon",
        modelCapture: "antigravity-gemini-4-carbon",
        peerCapture: "sess-rt-1",
        cid: 101,
        persistUserRow: false,
        recoveryJob: undefined,
        pretrackedEnrichment: undefined,
        rejectPromptQueueDispatch: () => {},
        forwardPreparedFrame,
        antigravityTurnIdentity: {
          peerId: "sess-rt-1",
          clientMessageId: "cmid-rt-1",
          sessionKey: "agent:main:webchat:dm:sess-rt-1",
        },
      }),
      executeAntigravityTurnLane({
        ctx,
        parsedCapture: {
          type: "inbound.message",
          channel: "webchat",
          peer: { id: "sess-rt-2", kind: "dm" },
          agentId: "main",
          clientMessageId: "cmid-rt-2",
          model: "antigravity-gemini-4-neon",
          collabMode: "team",
          content: { text: "圆桌讨论二" },
        },
        traceCapture: "2".repeat(32),
        logCapture: null,
        authorityModelCapture: "antigravity-gemini-4-neon",
        modelCapture: "antigravity-gemini-4-neon",
        peerCapture: "sess-rt-2",
        cid: 101,
        persistUserRow: false,
        recoveryJob: undefined,
        pretrackedEnrichment: undefined,
        rejectPromptQueueDispatch: () => {},
        forwardPreparedFrame,
        antigravityTurnIdentity: {
          peerId: "sess-rt-2",
          clientMessageId: "cmid-rt-2",
          sessionKey: "agent:main:webchat:dm:sess-rt-2",
        },
      }),
    ]);

    assert.equal(admitCalls, 0, "roundtable parent turns must NOT call admitAntigravityTurn");
    assert.equal(inflightCount("antigravity", "acct-ultra-1"), 0, "0/3 parent inflight slots occupied");
    assert.equal(ctx.pendingAntigravityRelays.size, 0);
    assert.equal(
      sqlLog.some((q) => q.sql.startsWith("INSERT INTO antigravity_turns")),
      false,
      "no parent antigravity_turns rows should be written",
    );

    assert.equal(forwardedFrames.length, 2);
    for (const frame of forwardedFrames) {
      assert.equal("__oc_antigravity_route" in frame, false);
      assert.equal("_antigravitySwarmAllowedModels" in frame, false);
      assert.equal(frame._creditBudget, "500000");
      assert.equal(frame.collabMode, "team");
      assert.equal(frame.swarmMode, false);
      assert.match(String(frame.requestId), /^[0-9a-f]{32}$/);
    }

    // All 3/3 concurrency slots remain available for roundtable planner/members under strict cap
    const now = Date.now();
    assert.equal(reserveInflight("antigravity", ["acct-ultra-1"], "d1", 3, now, 20, "strict"), "acct-ultra-1");
    assert.equal(reserveInflight("antigravity", ["acct-ultra-1"], "d2", 3, now, 20, "strict"), "acct-ultra-1");
    assert.equal(reserveInflight("antigravity", ["acct-ultra-1"], "d3", 3, now, 20, "strict"), "acct-ultra-1");
    assert.equal(inflightCount("antigravity", "acct-ultra-1", now), 3);
  });

  it("still admits parent Antigravity normally for roundtable handoff (swarm/solo)", async () => {
    const sqlLog: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = makeSpendableMockPool(250_000n, sqlLog);
    setPoolOverride(pgPool);

    let admitCalls = 0;
    const ctx = makeMockBridgeCtx({
      pgPool,
      admitAntigravityTurn: async (args) => {
        admitCalls += 1;
        reserveInflight("antigravity", ["acct-ultra-1"], args.requestId, 3, Date.now(), 20, "strict");
        return {
          token: "b".repeat(64),
          baseUrl: "http://127.0.0.1:9999/agy",
          accessToken: "tok_access_12345678901234567890",
          accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
          idToken: null,
        };
      },
    });

    const forwardedFrames: Array<Record<string, unknown>> = [];
    const handoff = {
      roundtableId: "rt_123",
      title: "执行决议",
      resolutionPath: "/workspace/roundtable/resolution-rt_123.md",
      transcriptPath: "/workspace/roundtable/transcript-rt_123.md",
      summary: "分模块并行实现",
      targetMode: "swarm" as const,
    };

    await executeAntigravityTurnLane({
      ctx,
      parsedCapture: {
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-ho-1", kind: "dm" },
        agentId: "main",
        clientMessageId: "cmid-ho-1",
        model: "antigravity-gemini-4-neon",
        collabMode: "swarm",
        roundtableHandoff: handoff,
        content: { text: "转蜂群执行" },
      },
      traceCapture: "3".repeat(32),
      logCapture: null,
      authorityModelCapture: "antigravity-gemini-4-neon",
      modelCapture: "antigravity-gemini-4-neon",
      peerCapture: "sess-ho-1",
      cid: 101,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      rejectPromptQueueDispatch: () => {},
      forwardPreparedFrame: (data) => {
        forwardedFrames.push(JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data)));
        return true;
      },
      antigravityTurnIdentity: {
        peerId: "sess-ho-1",
        clientMessageId: "cmid-ho-1",
        sessionKey: "agent:main:webchat:dm:sess-ho-1",
      },
    });

    assert.equal(admitCalls, 1, "handoff to swarm MUST admit parent Antigravity");
    assert.equal(inflightCount("antigravity", "acct-ultra-1"), 1);
    assert.equal(ctx.pendingAntigravityRelays.size, 1);
    const [pendingMeta] = [...ctx.pendingAntigravityRelays.values()];
    assert.equal(pendingMeta?.clientMessageId, "cmid-ho-1");
    assert.equal(
      sqlLog.some((q) => q.sql.startsWith("INSERT INTO antigravity_turns")),
      true,
    );
    assert.equal(forwardedFrames.length, 1);
    assert.ok("__oc_antigravity_route" in forwardedFrames[0]!);
    assert.deepEqual(forwardedFrames[0]!.roundtableHandoff, handoff);
  });

  it("still enforces 0-credit balance gate before forwarding roundtable turn", async () => {
    const sqlLog: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = makeSpendableMockPool(0n, sqlLog);
    setPoolOverride(pgPool);

    const sentUserFrames: string[] = [];
    let admitCalls = 0;
    let forwarded = 0;
    const rejected: string[] = [];
    const ctx = makeMockBridgeCtx({
      pgPool,
      sentUserFrames,
      admitAntigravityTurn: async () => {
        admitCalls += 1;
        throw new Error("should not be called");
      },
    });

    await executeAntigravityTurnLane({
      ctx,
      parsedCapture: {
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-zero", kind: "dm" },
        agentId: "main",
        clientMessageId: "cmid-zero",
        model: "antigravity-gemini-4-carbon",
        collabMode: "team",
        content: { text: "没余额开圆桌" },
      },
      traceCapture: "4".repeat(32),
      logCapture: null,
      authorityModelCapture: "antigravity-gemini-4-carbon",
      modelCapture: "antigravity-gemini-4-carbon",
      peerCapture: "sess-zero",
      cid: 101,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: () => {
        forwarded += 1;
        return true;
      },
      antigravityTurnIdentity: {
        peerId: "sess-zero",
        clientMessageId: "cmid-zero",
        sessionKey: "agent:main:webchat:dm:sess-zero",
      },
    });

    assert.equal(admitCalls, 0);
    assert.equal(forwarded, 0);
    assert.deepEqual(rejected, ["ERR_INSUFFICIENT_CREDITS"]);
    assert.equal(sentUserFrames.length, 1);
    assert.match(sentUserFrames[0]!, /ERR_INSUFFICIENT_CREDITS/);
  });

  it("releases affinity inflight slot immediately when dropMinted runs on forward failure", async () => {
    const sqlLog: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = makeSpendableMockPool(100_000n, sqlLog);
    setPoolOverride(pgPool);

    const expiredTokens: string[] = [];
    const ctx = makeMockBridgeCtx({
      pgPool,
      admitAntigravityTurn: async (args) => {
        reserveInflight("antigravity", ["acct-ultra-1"], args.requestId, 3, Date.now(), 20, "strict");
        return {
          token: "c".repeat(64),
          baseUrl: "http://127.0.0.1:9999/agy",
          accessToken: "tok_access_12345678901234567890",
          accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
          idToken: null,
        };
      },
      expireAntigravityRoute: (tok) => {
        expiredTokens.push(tok);
      },
    });

    await executeAntigravityTurnLane({
      ctx,
      parsedCapture: {
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-drop", kind: "dm" },
        agentId: "main",
        clientMessageId: "cmid-drop",
        model: "antigravity-gemini-4-carbon",
        collabMode: "solo",
        content: { text: "solo turn fails forward" },
      },
      traceCapture: "5".repeat(32),
      logCapture: null,
      authorityModelCapture: "antigravity-gemini-4-carbon",
      modelCapture: "antigravity-gemini-4-carbon",
      peerCapture: "sess-drop",
      cid: 101,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      rejectPromptQueueDispatch: () => {},
      forwardPreparedFrame: () => false,
      antigravityTurnIdentity: {
        peerId: "sess-drop",
        clientMessageId: "cmid-drop",
        sessionKey: "agent:main:webchat:dm:sess-drop",
      },
    });

    await flushMicrotasks();
    assert.equal(inflightCount("antigravity", "acct-ultra-1"), 0, "dropMinted must release inflight slot");
    assert.equal(ctx.pendingAntigravityRelays.size, 0);
    assert.deepEqual(expiredTokens, ["c".repeat(64)]);
    assert.equal(
      sqlLog.some((q) => q.sql.includes("UPDATE antigravity_turns SET status = 'abandoned'")),
      true,
    );
  });
});

describe("isFinal & authority-rejection immediate release of unused Antigravity slot (defense in depth)", () => {
  it("immediately releases inflight, expires route, and abandons unused antigravity_turns row on isFinal:true without external_engine_billing", async () => {
    const sqlLog: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = makeSpendableMockPool(100_000n, sqlLog);
    const expiredTokens: string[] = [];
    const expiredReqIds: string[] = [];
    const ctx = makeMockBridgeCtx({
      pgPool,
      expireAntigravityRoute: (tok) => {
        expiredTokens.push(tok);
      },
      expireAntigravityRouteForRequest: (reqId) => {
        expiredReqIds.push(reqId);
      },
    });

    const reqA = "a1".repeat(16);
    const tokA = "aa".repeat(32);
    const traceA = "11".repeat(16);
    const reqB = "b2".repeat(16);
    const tokB = "bb".repeat(32);
    const traceB = "22".repeat(16);

    acquireInflight("antigravity", "acct-ultra-1", reqA);
    acquireInflight("antigravity", "acct-ultra-1", reqB);
    ctx.pendingAntigravityRelays.set(reqA, {
      token: tokA,
      modelId: "antigravity-gemini-4-carbon",
      sessionId: "sess-a",
      traceId: traceA,
      clientMessageId: "cmid-a",
    });
    ctx.pendingAntigravityRelays.set(reqB, {
      token: tokB,
      modelId: "antigravity-gemini-4-neon",
      sessionId: "sess-b",
      traceId: traceB,
      clientMessageId: "cmid-b",
    });

    // Mid-turn non-final frame must NOT release either slot
    const nonFinalText = JSON.stringify({
      type: "outbound.message",
      peer: { id: "sess-a", kind: "dm" },
      clientMessageId: "cmid-a",
      traceId: traceA,
      blocks: [{ kind: "text", text: "streaming" }],
      isFinal: false,
    });
    observeOutboundSideChannels(
      ctx,
      nonFinalText,
      createOutboundFrameAccessor(Buffer.from(nonFinalText, "utf8"), false),
      JSON.parse(nonFinalText),
    );
    assert.equal(inflightCount("antigravity", "acct-ultra-1"), 2);
    assert.equal(ctx.pendingAntigravityRelays.size, 2);

    // Non-final outbound.error must NOT release slot
    const nonFinalErrText = JSON.stringify({
      type: "outbound.error",
      peer: { id: "sess-a", kind: "dm" },
      clientMessageId: "cmid-a",
      traceId: traceA,
      code: "upstream_failed",
      isFinal: false,
    });
    observeOutboundSideChannels(
      ctx,
      nonFinalErrText,
      createOutboundFrameAccessor(Buffer.from(nonFinalErrText, "utf8"), false),
      JSON.parse(nonFinalErrText),
    );
    assert.equal(inflightCount("antigravity", "acct-ultra-1"), 2);

    // Terminal isFinal:true for sess-a releases ONLY reqA immediately; reqB stays alive!
    const finalTextA = JSON.stringify({
      type: "outbound.message",
      peer: { id: "sess-a", kind: "dm" },
      clientMessageId: "cmid-a",
      traceId: traceA,
      blocks: [],
      isFinal: true,
    });
    observeOutboundSideChannels(
      ctx,
      finalTextA,
      createOutboundFrameAccessor(Buffer.from(finalTextA, "utf8"), false),
      JSON.parse(finalTextA),
    );
    await flushMicrotasks();

    assert.equal(ctx.pendingAntigravityRelays.has(reqA), false);
    assert.equal(ctx.pendingAntigravityRelays.has(reqB), true);
    assert.equal(inflightCount("antigravity", "acct-ultra-1"), 1, "reqA released, reqB untouched");
    assert.deepEqual(expiredTokens, [tokA]);
    assert.deepEqual(expiredReqIds, [reqA]);
    const abandonCalls = sqlLog.filter((q) =>
      q.sql.includes("UPDATE antigravity_turns SET status = 'abandoned'"),
    );
    assert.equal(
      abandonCalls.length,
      0,
      "ordinary isFinal:true must NOT abandon PG antigravity_turns row (blocks late billing race)",
    );
  });

  it("preserves pending PG ledger across early isFinal:true so late usage + billing still settle cleanly", async () => {
    const reqId = "aa".repeat(16);
    const tok = "ab".repeat(32);
    const traceId = "ac".repeat(16);
    let turnStatus: "pending" | "settling" | "settled" | "abandoned" = "pending";
    let usageCommitted = false;
    let settledUsageCostCredits = 0;

    const handleQuery = async (sql: string, params: unknown[] = []) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (s.startsWith("UPDATE antigravity_turns SET status = 'abandoned'")) {
        if (turnStatus === "pending" && !usageCommitted) {
          turnStatus = "abandoned";
          return { rows: [{ request_id: reqId }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (s.startsWith("UPDATE antigravity_turns SET status = 'settling'")) {
        if (turnStatus !== "pending") return { rows: [], rowCount: 0 };
        turnStatus = "settling";
        return {
          rows: [
            {
              model_id: "antigravity-gemini-4-carbon",
              session_id: "sess-race",
              trace_id: traceId,
              engine_status: String(params[2] ?? "success"),
            },
          ],
          rowCount: 1,
        };
      }
      if (s.startsWith("UPDATE antigravity_turns SET status = $3")) {
        turnStatus = String(params[2]) as typeof turnStatus;
        return { rows: [], rowCount: 1 };
      }
      if (s.includes("FROM antigravity_relay_usage")) {
        if (!usageCommitted) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              route_model_id: "antigravity-gemini-4-carbon",
              upstream_model: "gemini-4-carbon-high",
              prompt: "10000",
              candidates: "1200",
              thoughts: "0",
              cached: "0",
              billable_prompt: "10000",
              billable_candidates: "1200",
              billable_thoughts: "0",
              billable_cached: "0",
              calls: "1",
              billable_calls: "1",
              retired_calls: "0",
              monitoring_calls: "0",
              retired: false,
            },
          ],
          rowCount: 1,
        };
      }
      if (s.includes("FROM users")) {
        return {
          rows: [{ id: "4", credit_balance: "100000", credits: "100000", balance: "100000", wallet: "100000", period: "0" }],
          rowCount: 1,
        };
      }
      if (s.includes("FROM subscriptions") || s.includes("FROM org_") || s.includes("FROM user_subscriptions")) {
        return { rows: [], rowCount: 0 };
      }
      if (s.startsWith("UPDATE users SET")) {
        return { rows: [{ credit_balance: "99900", credits: "99900", balance: "99900" }], rowCount: 1 };
      }
      if (s.startsWith("INSERT INTO credit_ledger")) {
        return { rows: [{ id: "501", balance_after: "99900" }], rowCount: 1 };
      }
      if (s.startsWith("INSERT INTO usage_records")) {
        const costParam = params[9];
        if (costParam !== undefined) settledUsageCostCredits = Number(costParam);
        return { rows: [{ id: "901" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };

    const racePool = {
      end: async () => {},
      connect: async () => ({ query: handleQuery, release: () => {} }),
      query: handleQuery,
    } as unknown as Pool;
    setPoolOverride(racePool);

    const expiredTokens: string[] = [];
    const ctx = makeMockBridgeCtx({
      pgPool: racePool,
      pricing: {
        get: () => ({
          model_id: "antigravity-gemini-4-carbon",
          display_name: "Gemini 4 Carbon",
          input_per_mtok: 200n,
          output_per_mtok: 1200n,
          cache_read_per_mtok: 20n,
          cache_write_per_mtok: 0n,
          multiplier: "1.000",
          enabled: true,
          sort_order: 1,
        }),
      } as unknown as BridgeConnectionCtx["shared"]["deps"]["pricing"],
      expireAntigravityRoute: (t) => {
        expiredTokens.push(t);
      },
    });
    acquireInflight("antigravity", "acct-ultra-1", reqId);
    ctx.pendingAntigravityRelays.set(reqId, {
      token: tok,
      modelId: "antigravity-gemini-4-carbon",
      sessionId: "sess-race",
      traceId,
      clientMessageId: "cmid-race",
    });

    // 1. Early isFinal arrives BEFORE relay has committed antigravity_relay_usage
    const finalText = JSON.stringify({
      type: "outbound.message",
      peer: { id: "sess-race", kind: "dm" },
      clientMessageId: "cmid-race",
      traceId,
      blocks: [],
      isFinal: true,
    });
    observeOutboundSideChannels(
      ctx,
      finalText,
      createOutboundFrameAccessor(Buffer.from(finalText, "utf8"), false),
      JSON.parse(finalText),
    );
    await flushMicrotasks();

    assert.equal(inflightCount("antigravity", "acct-ultra-1"), 0, "slot freed immediately");
    assert.deepEqual(expiredTokens, [tok], "route expired to block new relay calls");
    assert.equal(turnStatus, "pending", "PG ledger row MUST stay pending (NOT abandoned)");

    // 2. Upstream relay finishes reading stream and commits usage row, then billing frame arrives
    usageCommitted = true;
    handleExternalEngineBillingFrame(ctx, {
      type: "outbound.external_engine_billing",
      engine: "antigravity",
      requestId: reqId,
      status: "success",
      durationMs: 950,
    });
    await flushMicrotasks();
    await new Promise((r) => setTimeout(r, 30));

    assert.notEqual(turnStatus, "abandoned", "late usage must never be lost to premature abandon");
    assert.equal(turnStatus, "settled", "late billing claims pending row and settles");
    assert.ok(settledUsageCostCredits > 0, "real usage credits recorded in ledger");
  });

  it("matches by traceId when clientMessageId is absent on pending relay or terminal frame", async () => {
    const sqlLog: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = makeSpendableMockPool(100_000n, sqlLog);
    const expiredReqIds: string[] = [];
    const ctx = makeMockBridgeCtx({
      pgPool,
      expireAntigravityRouteForRequest: (reqId) => {
        expiredReqIds.push(reqId);
      },
    });

    const reqId = "d4".repeat(16);
    const traceId = "44".repeat(16);
    acquireInflight("antigravity", "acct-ultra-1", reqId);
    // Simulate local-fallback entry that only stored sessionId + traceId (no clientMessageId)
    ctx.pendingAntigravityRelays.set(reqId, {
      token: "dd".repeat(32),
      modelId: "antigravity-gemini-4-carbon",
      sessionId: "sess-trace",
      traceId,
    });

    const finalText = JSON.stringify({
      type: "outbound.message",
      peer: { id: "sess-trace", kind: "dm" },
      traceId,
      blocks: [],
      isFinal: true,
    });
    observeOutboundSideChannels(
      ctx,
      finalText,
      createOutboundFrameAccessor(Buffer.from(finalText, "utf8"), false),
      JSON.parse(finalText),
    );
    await flushMicrotasks();

    assert.equal(ctx.pendingAntigravityRelays.size, 0);
    assert.equal(inflightCount("antigravity", "acct-ultra-1"), 0);
    assert.deepEqual(expiredReqIds, [reqId]);
  });

  it("does not abandon when normal outbound.external_engine_billing arrives before isFinal:true", async () => {
    const sqlLog: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = makeSpendableMockPool(100_000n, sqlLog);
    const ctx = makeMockBridgeCtx({ pgPool });

    const reqId = "e5".repeat(16);
    const traceId = "55".repeat(16);
    ctx.pendingAntigravityRelays.set(reqId, {
      token: "ee".repeat(32),
      modelId: "antigravity-gemini-4-carbon",
      sessionId: "sess-normal",
      traceId,
      clientMessageId: "cmid-normal",
    });

    // Normal Antigravity turn sends external_engine_billing first
    handleExternalEngineBillingFrame(ctx, {
      type: "outbound.external_engine_billing",
      engine: "antigravity",
      requestId: reqId,
      status: "success",
      durationMs: 1200,
    });
    assert.equal(ctx.pendingAntigravityRelays.has(reqId), false);

    // Subsequent isFinal:true must NOT trigger abandonAntigravityTurn
    const finalText = JSON.stringify({
      type: "outbound.message",
      peer: { id: "sess-normal", kind: "dm" },
      clientMessageId: "cmid-normal",
      traceId,
      blocks: [],
      isFinal: true,
    });
    observeOutboundSideChannels(
      ctx,
      finalText,
      createOutboundFrameAccessor(Buffer.from(finalText, "utf8"), false),
      JSON.parse(finalText),
    );
    await flushMicrotasks();

    assert.equal(
      sqlLog.some((q) => q.sql.includes("UPDATE antigravity_turns SET status = 'abandoned'")),
      false,
    );
  });

  it("immediately releases unused Antigravity slot on MODEL_AUTHORITY_REJECTED", async () => {
    const sqlLog: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = makeSpendableMockPool(100_000n, sqlLog);
    const expiredTokens: string[] = [];
    const expiredReqIds: string[] = [];
    const ctx = makeMockBridgeCtx({
      pgPool,
      expireAntigravityRoute: (tok) => {
        expiredTokens.push(tok);
      },
      expireAntigravityRouteForRequest: (reqId) => {
        expiredReqIds.push(reqId);
      },
    });

    const reqId = "f6".repeat(16);
    const tok = "ff".repeat(32);
    const traceId = "66".repeat(16);
    acquireInflight("antigravity", "acct-ultra-1", reqId);
    ctx.pendingAntigravityRelays.set(reqId, {
      token: tok,
      modelId: "antigravity-gemini-4-carbon",
      sessionId: "sess-rej",
      traceId,
      clientMessageId: "cmid-rej",
    });
    ctx.admittedDispatches.set("cmid-rej", {
      dispatchId: "disp-rej-1",
      clientMessageId: "cmid-rej",
      sessionId: "sess-rej",
      billingRequestId: reqId,
      attemptNo: 1,
      leaseEpoch: 1,
      leaseOwnerId: "master-1",
    } as unknown as AdmittedDispatch);

    const rejectedPayload = Buffer.from(
      JSON.stringify({
        type: "error",
        code: "MODEL_AUTHORITY_REJECTED",
        peer: { id: "sess-rej", kind: "dm" },
        clientMessageId: "cmid-rej",
      }),
      "utf8",
    );
    onContainerMessage(ctx, rejectedPayload, false);
    await flushMicrotasks();

    assert.equal(ctx.pendingAntigravityRelays.size, 0);
    assert.equal(inflightCount("antigravity", "acct-ultra-1"), 0);
    assert.deepEqual(expiredTokens, [tok]);
    assert.deepEqual(expiredReqIds, [reqId]);
    assert.equal(
      sqlLog.some((q) => q.sql.includes("UPDATE antigravity_turns SET status = 'abandoned'")),
      true,
    );
  });

  it("local fallback transport skips parent Antigravity admission for roundtable when only 1 slot remains, while handoff still admits", async () => {
    const sqlLog: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = makeSpendableMockPool(100_000n, sqlLog);
    setPoolOverride(pgPool);
    const pendingAntigravityRelays = new Map();
    let admitCalls = 0;

    const makeFallbackCtx = (enrichedParsed: Record<string, unknown>, peerId: string) =>
      ({
        localExec: {
          engine: "antigravity",
          canonicalModel: "antigravity-gemini-4-neon",
          providerModelId: "gemini-4-neon-high",
          placement: "local",
        },
        uid: 4n,
        containerId: 8630,
        peerId,
        clientMessageId: `cmid-${peerId}`,
        promptQueueGrantId: null,
        agentId: "main",
        traceId: "77".repeat(16),
        parsedCapture: enrichedParsed,
        enrichedParsed,
        dispatchRecord: undefined,
        recoveryJob: null,
        containerHasCodexSpeedTiers: false,
        codexBillingEnabled: false,
        sessionMaxMs: 60_000,
        pgPool,
        preCheckRedis: null,
        pricing: null,
        codexBinding: null,
        createCodexRoute: undefined,
        renewCodexRoute: undefined,
        slotHeartbeatMs: 30_000,
        admitAntigravityTurn: async (args: { requestId: string }) => {
          admitCalls += 1;
          const slot = reserveInflight("antigravity", ["acct-ultra-1"], args.requestId, 1, Date.now(), 60, "strict");
          if (!slot) throw new Error("ANTIGRAVITY_NO_ACCOUNT");
          return {
            token: "99".repeat(32),
            baseUrl: "http://127.0.0.1:18894/internal/antigravity",
            accessToken: "ya29.test",
            accessTokenExpiresAt: "2099-01-01T00:00:00Z",
            idToken: null,
          };
        },
        expireAntigravityRoute: undefined,
        activeCodexTurnsByPeer: new Map(),
        inflightCodexTurns: new Map(),
        pendingAntigravityRelays,
        codexPeerKey: (p: string) => p,
        isCurrentCodexTurnState: () => false,
        releaseCodexTurnState: () => {},
        expireCodexRouteToken: () => {},
        isCleaned: () => false,
      }) as unknown as Parameters<typeof prepareBridgeLocalFallbackTransport>[0];

    // 1. Roundtable fallback with 1 remaining slot: skips parent admission so member can still take the 1 slot
    const rtPrepared = await prepareBridgeLocalFallbackTransport(
      makeFallbackCtx(
        {
          type: "inbound.message",
          channel: "webchat",
          peer: { id: "sess-fb-rt", kind: "dm" },
          collabMode: "team",
          content: { text: "圆桌讨论这个架构" },
        },
        "sess-fb-rt",
      ),
    );
    assert.ok(rtPrepared !== null);
    assert.equal(admitCalls, 0, "roundtable local fallback must NOT admit parent Antigravity slot");
    assert.equal(rtPrepared.extraFrameFields.__oc_antigravity_route, undefined);
    assert.equal(rtPrepared.extraFrameFields._creditBudget, "100000");
    assert.equal(rtPrepared.extraFrameFields.collabMode, "team");
    assert.equal(pendingAntigravityRelays.size, 0);
    // The sole remaining slot is still free for the roundtable member/planner
    const memberSlot = reserveInflight("antigravity", ["acct-ultra-1"], "member-req-1", 1, Date.now(), 60, "strict");
    assert.equal(memberSlot, "acct-ultra-1", "roundtable member can acquire the sole remaining slot");

    // 2. Release member slot and verify solo/swarm handoff local fallback still admits normally
    _resetAffinityCapsForTest();
    const handoffPrepared = await prepareBridgeLocalFallbackTransport(
      makeFallbackCtx(
        {
          type: "inbound.message",
          channel: "webchat",
          peer: { id: "sess-fb-ho", kind: "dm" },
          collabMode: "solo",
          roundtableHandoff: {
            roundtableId: "rt_fb_1",
            title: "决议",
            resolutionPath: "/workspace/roundtable/resolution-rt_fb_1.md",
            transcriptPath: "/workspace/roundtable/transcript-rt_fb_1.md",
            targetMode: "solo",
          },
          content: { text: "按决议执行" },
        },
        "sess-fb-ho",
      ),
    );
    assert.ok(handoffPrepared !== null);
    assert.equal(admitCalls, 1, "handoff local fallback MUST admit parent Antigravity normally");
    assert.ok(handoffPrepared.extraFrameFields.__oc_antigravity_route !== undefined);
    assert.equal(pendingAntigravityRelays.size, 1);
  });
});
