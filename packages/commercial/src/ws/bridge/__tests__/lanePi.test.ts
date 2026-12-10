import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Pool } from "pg";
import { WebSocket } from "ws";
import {
  MODEL_AUTHORITY_FIELD,
  PI_ENGINE_MODEL_IDS,
  verifyAuthority,
} from "@openclaude/protocol";
import {
  normalizeVersionInput,
  piProviderIds,
  validateVersionSemantics,
} from "../../../admin/modelCatalogOps.js";
import {
  ModelCatalogSnapshot,
  type ModelCatalogCache,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
} from "../../../billing/modelCatalog.js";
import { AuthoritySigner } from "../../authoritySigner.js";
import {
  classifyExternalBillingEngine,
  engineUsesAnthropicAuxModels,
  needsServerBillingRequestId,
} from "../enginePolicy.js";
import { executePiTurnLane } from "../lanePi.js";
import { handleExternalEngineBillingFrame } from "../outboundExternalBilling.js";
import type { AdmittedDispatch, BridgeConnectionCtx } from "../types.js";

function makeMockPool(): Pool {
  return {
    end: async () => {},
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as Pool;
}

function makePiCatalogSnapshot(opts: { engineOverride?: ModelCatalogEntry["engine"] } = {}): ModelCatalogSnapshot {
  const engine = opts.engineOverride ?? "pi";
  const entries: ModelCatalogEntry[] = [
    {
      entryId: 101,
      modelId: "pi-gemini-4-neon",
      engine,
      providerId: engine === "pi" ? "pi" : engine,
      upstreamModelId: "gemini-4-neon",
      contextWindow: 1_048_576,
      capabilityProfile: {
        supportsVision: true,
        reasoning: {
          supported: ["low", "medium", "high", "xhigh"],
          codexModelDefault: null,
        },
        ccb: { capabilityZero: false, supportsThinking: false },
      },
      capabilitySchemaVersion: 1,
      state: "active",
      lockVersion: 1,
      placement: "local",
    },
  ];
  const pricing = new Map<string, ModelCatalogPricing>([
    [
      "pi-gemini-4-neon",
      {
        modelId: "pi-gemini-4-neon",
        displayName: "Gemini 4 Neon (Pi)",
        inputPerMtok: 0n,
        outputPerMtok: 0n,
        cacheReadPerMtok: 0n,
        cacheWritePerMtok: 0n,
        multiplier: "1",
        visibility: "admin",
        sortOrder: 101,
        defaultEffort: "high",
      },
    ],
  ]);
  return new ModelCatalogSnapshot({
    entries,
    aliases: new Map(),
    pricing,
    securityEpoch: 7n,
  });
}

function makeMockBridgeCtx(args: {
  pgPool?: Pool;
  authorityOn?: boolean;
  snapshot?: ModelCatalogSnapshot;
  signer?: AuthoritySigner;
  maxFrameBytes?: number;
  sentUserFrames?: string[];
  infoLogs?: Array<{ msg: string; meta?: unknown }>;
  warnLogs?: Array<{ msg: string; meta?: unknown }>;
}): BridgeConnectionCtx {
  const sentUserFrames = args.sentUserFrames ?? [];
  const infoLogs = args.infoLogs ?? [];
  const warnLogs = args.warnLogs ?? [];
  const snapshot = args.snapshot ?? makePiCatalogSnapshot();
  const signer = args.signer ?? AuthoritySigner.createEphemeral();
  const fakeCatalog = {
    peek: () => snapshot,
    current: () => snapshot,
    assertFresh: async () => snapshot,
  } as unknown as ModelCatalogCache;

  return {
    uid: 42n,
    containerId: 77,
    userRole: "admin",
    cleaned: false,
    authorityOn: args.authorityOn === true,
    authorityDeps:
      args.authorityOn === true
        ? {
            catalog: fakeCatalog,
            signer,
            readSecurityEpoch: async () => snapshot.securityEpoch,
          }
        : undefined,
    readEpochAtSign: async () => snapshot.securityEpoch,
    modelCheckerHandle: null,
    containerHasDurableDispatch: false,
    containerHasSystemHelp: false,
    containerChallenge: args.authorityOn === true ? "challenge-pi-test-001" : null,
    bridgeLog: {
      info: (msg: string, meta?: unknown) => infoLogs.push({ msg, meta }),
      warn: (msg: string, meta?: unknown) => warnLogs.push({ msg, meta }),
      error: () => {},
      debug: () => {},
    },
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
        maxFrameBytes: args.maxFrameBytes ?? 4 * 1024 * 1024,
        maxBufferedBytes: 16 * 1024 * 1024,
      },
      deps: {
        pgPool: args.pgPool,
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

describe("lanePi: external Pi engine bridge lane & policy", () => {
  it("enginePolicy and ModelCatalogSnapshot recognize 'pi' as external billing without anthropic aux models", () => {
    assert.equal(needsServerBillingRequestId("pi"), true);
    assert.equal(classifyExternalBillingEngine("pi"), "pi");
    assert.equal(engineUsesAnthropicAuxModels("pi"), false);

    const snapshot = makePiCatalogSnapshot();
    assert.equal(snapshot.isPiModel("pi-gemini-4-neon"), true);
    assert.equal(snapshot.isExternalBillingModel("pi-gemini-4-neon"), true);
    assert.equal(snapshot.isPiModel("glm-5.2"), false);
  });

  it("modelCatalogOps allows engine='pi' with provider_id='pi' and rejects mismatched providers", () => {
    assert.deepEqual(piProviderIds(), ["pi"]);
    const normalized = normalizeVersionInput({
      model_id: "pi-gemini-4-neon",
      engine: "pi",
      provider_id: "pi",
      upstream_model_id: "gemini-4-neon",
      context_window: 1_048_576,
      capability_profile: {
        supports_vision: true,
        reasoning: { supported: ["low", "medium", "high", "xhigh"], codex_model_default: null },
        ccb: { capability_zero: false, supports_thinking: false },
      },
    });
    assert.deepEqual(validateVersionSemantics(normalized, true), []);

    const badProvider = normalizeVersionInput({
      ...normalized,
      provider_id: "antigravity",
    });
    const violations = validateVersionSemantics(badProvider, true);
    assert.equal(violations.length, 1);
    assert.match(violations[0]!, /provider_id='antigravity'/);
  });

  it("rejects non-pi models with PI_UNAVAILABLE and does not forward", async () => {
    const sentUserFrames: string[] = [];
    const rejected: string[] = [];
    const forwarded: Buffer[] = [];
    const ctx = makeMockBridgeCtx({ pgPool: makeMockPool(), sentUserFrames });

    await executePiTurnLane({
      ctx,
      parsedCapture: { type: "inbound.message", model: "gemini-4-neon", content: { text: "hi" } },
      traceCapture: "trace-pi-nonpi",
      logCapture: null,
      authorityModelCapture: "gemini-4-neon",
      modelCapture: "gemini-4-neon",
      peerCapture: "sess-pi-1",
      cid: 77,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: (data) => {
        forwarded.push(Buffer.from(data as Buffer));
        return true;
      },
      piTurnIdentity: { peerId: "sess-pi-1", clientMessageId: "cm-pi-1" },
    });

    assert.equal(forwarded.length, 0);
    assert.deepEqual(rejected, ["PI_UNAVAILABLE"]);
    assert.equal(sentUserFrames.length, 1);
    const errFrame = JSON.parse(sentUserFrames[0]!) as { type: string; code: string };
    assert.equal(errFrame.type, "error");
    assert.equal(errFrame.code, "PI_UNAVAILABLE");
  });

  it("rejects when pgPool is unavailable", async () => {
    const sentUserFrames: string[] = [];
    const rejected: string[] = [];
    const forwarded: Buffer[] = [];
    const ctx = makeMockBridgeCtx({ pgPool: undefined, sentUserFrames });

    await executePiTurnLane({
      ctx,
      parsedCapture: { type: "inbound.message", model: PI_ENGINE_MODEL_IDS[0], content: { text: "hi" } },
      traceCapture: "trace-pi-nopg",
      logCapture: null,
      authorityModelCapture: PI_ENGINE_MODEL_IDS[0],
      modelCapture: PI_ENGINE_MODEL_IDS[0],
      peerCapture: "sess-pi-2",
      cid: 77,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: (data) => {
        forwarded.push(Buffer.from(data as Buffer));
        return true;
      },
      piTurnIdentity: { peerId: "sess-pi-2", clientMessageId: "cm-pi-2" },
    });

    assert.equal(forwarded.length, 0);
    assert.deepEqual(rejected, ["PI_UNAVAILABLE"]);
    assert.equal(sentUserFrames.length, 1);
    assert.equal((JSON.parse(sentUserFrames[0]!) as { code: string }).code, "PI_UNAVAILABLE");
  });

  it("admits valid Pi model, seals authority bundle with engine='pi' and empty auxModels, and forwards without relay route", async () => {
    const sentUserFrames: string[] = [];
    const rejected: string[] = [];
    const forwarded: Array<{ frame: Record<string, unknown>; dispatchRecord?: AdmittedDispatch }> = [];
    const signer = AuthoritySigner.createEphemeral();
    const ctx = makeMockBridgeCtx({
      pgPool: makeMockPool(),
      authorityOn: true,
      signer,
      sentUserFrames,
    });

    await executePiTurnLane({
      ctx,
      parsedCapture: {
        type: "inbound.message",
        model: "pi-gemini-4-neon",
        peer: { id: "sess-pi-3", kind: "dm" },
        content: { text: "hello pi" },
      },
      traceCapture: "trace-pi-ok",
      logCapture: null,
      authorityModelCapture: "pi-gemini-4-neon",
      modelCapture: "pi-gemini-4-neon",
      peerCapture: "sess-pi-3",
      cid: 77,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: (data, _isBinary, _len, dispatchRecord) => {
        forwarded.push({
          frame: JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as Record<string, unknown>,
          dispatchRecord,
        });
        return true;
      },
      piTurnIdentity: { peerId: "sess-pi-3", clientMessageId: "cm-pi-3" },
    });

    assert.deepEqual(rejected, []);
    assert.equal(sentUserFrames.length, 0);
    assert.equal(forwarded.length, 1);

    const frame = forwarded[0]!.frame;
    assert.equal(frame.traceId, "trace-pi-ok");
    assert.match(String(frame.requestId), /^[0-9a-f]{32}$/);
    assert.equal(frame.__oc_antigravity_route, undefined);
    assert.equal(frame.__oc_zcode_route, undefined);

    const bundle = frame[MODEL_AUTHORITY_FIELD] as { authority: string };
    assert.ok(bundle?.authority, "sealed authority envelope must be present");
    const payload = verifyAuthority(bundle.authority, signer.publicKeyring(), Date.now());
    assert.equal(payload.engine, "pi");
    assert.equal(payload.canonicalModel, "pi-gemini-4-neon");
    assert.equal(payload.billingRequestId, frame.requestId);
    assert.deepEqual([...(payload.auxModels ?? [])], []);
  });

  it("rejects when authority engine mismatches 'pi'", async () => {
    const sentUserFrames: string[] = [];
    const rejected: string[] = [];
    const forwarded: Buffer[] = [];
    const ctx = makeMockBridgeCtx({
      pgPool: makeMockPool(),
      authorityOn: true,
      snapshot: makePiCatalogSnapshot({ engineOverride: "antigravity" }),
      sentUserFrames,
    });

    await executePiTurnLane({
      ctx,
      parsedCapture: { type: "inbound.message", model: "pi-gemini-4-neon", content: { text: "hi" } },
      traceCapture: "trace-pi-mismatch",
      logCapture: null,
      authorityModelCapture: "pi-gemini-4-neon",
      modelCapture: "pi-gemini-4-neon",
      peerCapture: "sess-pi-4",
      cid: 77,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: (data) => {
        forwarded.push(Buffer.from(data as Buffer));
        return true;
      },
      piTurnIdentity: { peerId: "sess-pi-4", clientMessageId: "cm-pi-4" },
    });

    assert.equal(forwarded.length, 0);
    assert.deepEqual(rejected, ["MODEL_CONFIG_CHANGED_RETRY_TURN"]);
    assert.equal(sentUserFrames.length, 1);
    assert.equal(
      (JSON.parse(sentUserFrames[0]!) as { code: string }).code,
      "MODEL_CONFIG_CHANGED_RETRY_TURN",
    );
  });

  it("rejects oversized forwarded frame with ERR_FRAME_TOO_BIG", async () => {
    const rejected: string[] = [];
    const forwarded: Buffer[] = [];
    const ctx = makeMockBridgeCtx({
      pgPool: makeMockPool(),
      authorityOn: false,
      maxFrameBytes: 32,
    });

    await executePiTurnLane({
      ctx,
      parsedCapture: {
        type: "inbound.message",
        model: "pi-gemini-4-neon",
        content: { text: "payload larger than thirty-two bytes" },
      },
      traceCapture: "trace-pi-big",
      logCapture: null,
      authorityModelCapture: "pi-gemini-4-neon",
      modelCapture: "pi-gemini-4-neon",
      peerCapture: "sess-pi-5",
      cid: 77,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: (data) => {
        forwarded.push(Buffer.from(data as Buffer));
        return true;
      },
      piTurnIdentity: { peerId: "sess-pi-5", clientMessageId: "cm-pi-5" },
    });

    assert.equal(forwarded.length, 0);
    assert.deepEqual(rejected, ["ERR_FRAME_TOO_BIG"]);
  });

  it("acknowledges outbound.external_engine_billing for engine='pi' with 0 credits and no errors", () => {
    const infoLogs: Array<{ msg: string; meta?: unknown }> = [];
    const warnLogs: Array<{ msg: string; meta?: unknown }> = [];
    const ctx = makeMockBridgeCtx({ pgPool: makeMockPool(), infoLogs, warnLogs });
    const reqId = "0123456789abcdef0123456789abcdef";

    handleExternalEngineBillingFrame(ctx, {
      type: "outbound.external_engine_billing",
      engine: "pi",
      requestId: reqId,
      status: "success",
      terminalCode: null,
      durationMs: 1234,
      usage: { input_tokens: 100, output_tokens: 50 },
    });

    assert.equal(warnLogs.length, 0);
    assert.equal(infoLogs.length, 1);
    assert.match(infoLogs[0]!.msg, /Pi external billing frame acknowledged/);
    assert.deepEqual(infoLogs[0]!.meta, {
      requestId: reqId,
      userId: "42",
      status: "success",
      terminalCode: null,
      durationMs: 1234,
      hasUsage: true,
    });
  });
});
