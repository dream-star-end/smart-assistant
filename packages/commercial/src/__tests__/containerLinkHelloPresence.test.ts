import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { AUTHORITY_TURN_MAX_LIFETIME_MS } from "@openclaude/protocol";
import { WebSocket } from "ws";
import type { Queryable } from "../dispatch/turnDispatchStore.js";
import { ContainerLinkRegistry, getContainerLinkHandle } from "../ws/containerLink.js";
import {
  hasActivePeerClients,
  scheduleDisconnectedAskUserDetach,
} from "../../../gateway/src/askUserDisconnectedDetach.js";
import { handleWsConnection, type WsConnectionHost } from "../../../gateway/src/wsConnection.js";

class FakePhysicalTransport extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  onWireFrame?: (rawJson: string) => void;

  send(data: Buffer | string, _opts?: unknown, cb?: (err?: Error) => void): void {
    const raw = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
    this.onWireFrame?.(raw);
    cb?.();
  }
  ping(): void {
    this.emit("pong");
  }
  terminate(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}

class FakeGatewayBridgeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  sent: Array<Record<string, unknown>> = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
}

function makeGatewayBridgeHarness() {
  const gatewayWs = new FakeGatewayBridgeSocket();
  const clientsByPeer = new Map<string, Set<WebSocket>>();
  const pendingPermissions = new Map<string, Record<string, unknown>>();
  const persistedCards: Array<Record<string, unknown>> = [];
  const runnerResponses: Array<{ requestId: string; response: unknown }> = [];
  const sessionKey = "agent:main:webchat:dm:sess_presence_1";

  const sessionObj = {
    sessionKey,
    agentId: "main",
    channel: "webchat",
    peerId: "sess_presence_1",
    userId: "c:42",
    runner: {
      engineId: "ccb",
      capabilities: { supportsDisconnectedAskUserDetach: true },
      isRunning: true,
      waitingForUserInput: true,
      sendPermissionResponse(requestId: string, response: unknown) {
        runnerResponses.push({ requestId, response });
        return true;
      },
    },
  };

  const host: Record<string, unknown> = {
    _shuttingDown: false,
    _disconnectedAskUserDetachMs: 15,
    _bridgeConnections: new Set(),
    _authorityConns: new Map(),
    _modelAuthority: {
      newConnection: () => ({}),
      closeConnection: () => {},
    },
    _dispatchAuthority: { enabled: false },
    _durableTurnDispatchReady: false,
    _wsUserIds: new Map([[gatewayWs, "c:42"]]),
    _recentHelloPeers: new Map(),
    _promptQueueClientSessions: new Map(),
    _promptQueueCoordinator: {
      hello: async () => {},
      disconnect: async () => {},
    },
    _pendingPermissions: pendingPermissions,
    _outboundRing: {
      replaySince: () => ({ status: "no_buffer" as const, frames: [] }),
    },
    wsClients: new Set(),
    clientsByPeer,
    deps: { config: { defaults: { model: "claude-sonnet-4-6" } } },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    sessions: {
      getByKey: (key: string) => (key === sessionKey ? sessionObj : undefined),
      getResumableKeys: () => [],
    },
    checkHttpAuth: () => true,
    getUserId: () => "c:42",
    getWsUserId: () => "c:42",
    _flushPendingRepoBinds() {},
    _sendStampedSessionFrame() {},
    _recordSettlement() {},
    _broadcastPermissionSettled() {},
    _persistDetachedAskUserCard: async (card: Record<string, unknown>) => {
      persistedCards.push(card);
      return true;
    },
    _patchDetachedAskUserResolved: async () => {},
    _promptQueueContext: (userId: string, peerId: string, agentId: string) => ({
      userId,
      owner: {
        sessionKey: `agent:${agentId}:webchat:dm:${peerId}`,
        clientSessionId: peerId,
        agentId,
        peer: { id: peerId, kind: "dm" as const },
      },
    }),
  };

  host.autoResumeFromHello = async (peers: Array<{ peerId: string; agentId: string; recoveryOnly?: boolean }>, ws: WebSocket) => {
    const { autoResumeFromHello } = await import("../../../gateway/src/wsConnection.js");
    return autoResumeFromHello.call(host as unknown as WsConnectionHost, peers, ws);
  };
  host._registerPromptQueueClient = async () => {};
  // Bind real _registerPromptQueueClient and _handlePeerBrowserPresence implementations
  const bindRealHandlers = async () => {
    const prevBridgeIp = process.env.OPENCLAUDE_TRUST_BRIDGE_IP;
    process.env.OPENCLAUDE_TRUST_BRIDGE_IP = "127.0.0.1";
    try {
      const pq = await import("../../../gateway/src/promptQueueDispatch.js");
      const perm = await import("../../../gateway/src/askUserPermissions.js");
      host._registerPromptQueueClient = pq._registerPromptQueueClient.bind(host as never);
      host._handlePeerBrowserPresence = perm._handlePeerBrowserPresence.bind(host as never);
      handleWsConnection.call(
        host as unknown as WsConnectionHost,
        gatewayWs as unknown as WebSocket,
        { headers: {}, socket: { remoteAddress: "127.0.0.1" } } as never,
      );
    } finally {
      if (prevBridgeIp === undefined) Reflect.deleteProperty(process.env, "OPENCLAUDE_TRUST_BRIDGE_IP");
      else process.env.OPENCLAUDE_TRUST_BRIDGE_IP = prevBridgeIp;
    }
  };

  return {
    gatewayWs,
    host,
    clientsByPeer,
    pendingPermissions,
    persistedCards,
    runnerResponses,
    sessionKey,
    peerKey: "c:42:webchat:sess_presence_1",
    bindRealHandlers,
  };
}

const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Queryable;
const toBuf = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("OCV5-940 Steward E2E: ContainerLink.send -> ContainerLinkHello.prepare -> Gateway keeps pure recoveryOnly hello offline and detaches AskUserQuestion", async () => {
  const registry = new ContainerLinkRegistry(pool);
  const physical = new FakePhysicalTransport();
  const gw = await makeGatewayBridgeHarness();
  await gw.bindRealHandlers();

  const forwardedFrames: Promise<void>[] = [];
  physical.onWireFrame = (rawJson) => {
    gw.gatewayWs.emit("message", Buffer.from(rawJson));
  };

  try {
    const recoverySocket = await registry.connect(42n, 7, () => physical as unknown as WebSocket);
    const recoveryHandle = getContainerLinkHandle(recoverySocket)!;
    recoveryHandle.recoveryOnly = true;
    recoveryHandle.activate();

    await new Promise<void>((resolve, reject) => {
      recoverySocket.send(
        toBuf({
          type: "inbound.hello",
          recoveryOnly: true,
          peers: [{ peerId: "sess_presence_1", agentId: "main", recoveryOnly: true }],
        }),
        {},
        (err) => (err ? reject(err) : resolve()),
      );
    });
    await Promise.all(forwardedFrames);
    await sleep(15);

    assert.equal(physical.sent.length, 1);
    const wireHello = physical.sent[0] as {
      type: string;
      recoveryOnly?: boolean;
      peers: Array<{ peerId: string; recoveryOnly?: boolean }>;
    };
    assert.equal(wireHello.type, "inbound.hello");
    assert.equal(
      wireHello.peers[0]?.recoveryOnly,
      true,
      "ContainerLinkHello.prepare wire output MUST preserve recoveryOnly=true",
    );
    assert.equal(
      hasActivePeerClients(gw.clientsByPeer, gw.peerKey),
      false,
      "Gateway must keep peer browser presence offline on recoveryOnly hello",
    );

    const reqId = "ask_after_recovery_rebuild_1";
    gw.pendingPermissions.set(reqId, {
      sessionKey: gw.sessionKey,
      toolName: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "Pick deployment target?",
            header: "Target",
            options: [
              { label: "Selfhost", description: "Deploy to personal V5" },
              { label: "Commercial", description: "Deploy to commercial V5" },
            ],
          },
        ],
      },
      toolUseId: "toolu_rec_1",
      peerKey: gw.peerKey,
      userId: "c:42",
      channel: "webchat",
      peer: { id: "sess_presence_1", kind: "dm" },
      expiresAt: Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS,
      blockingUserInput: true,
    });

    assert.equal(scheduleDisconnectedAskUserDetach(gw.host as never, reqId), true);
    await sleep(30);
    assert.equal(gw.persistedCards.length, 1, "offline AskUserQuestion must detach on headless recovery link");
    assert.equal(gw.runnerResponses.length, 1, "CCB runner must be unblocked with deny");
  } finally {
    await registry.shutdown();
  }
});

test("OCV5-940 Steward E2E: shared ContainerLink aggregates live browser subscription over concurrent recoveryOnly hello until browser detaches", async () => {
  const registry = new ContainerLinkRegistry(pool);
  const physical = new FakePhysicalTransport();
  const gw = await makeGatewayBridgeHarness();
  await gw.bindRealHandlers();
  physical.onWireFrame = (rawJson) => {
    gw.gatewayWs.emit("message", Buffer.from(rawJson));
  };

  try {
    const browserSocket = await registry.connect(42n, 9, () => physical as unknown as WebSocket);
    const browserHandle = getContainerLinkHandle(browserSocket)!;
    browserHandle.activate();

    await new Promise<void>((resolve, reject) => {
      browserSocket.send(
        toBuf({
          type: "inbound.hello",
          peers: [{ peerId: "sess_presence_1", agentId: "main" }],
        }),
        {},
        (err) => (err ? reject(err) : resolve()),
      );
    });
    await sleep(15);
    assert.equal(hasActivePeerClients(gw.clientsByPeer, gw.peerKey), true);

    // Concurrent recoveryOnly consumer sends hello for the SAME peer on the shared ContainerLink
    const recoverySocket = await registry.connect(42n, 9, () => {
      throw new Error("must reuse shared ContainerLink");
    });
    const recoveryHandle = getContainerLinkHandle(recoverySocket)!;
    recoveryHandle.recoveryOnly = true;
    recoveryHandle.activate();

    await new Promise<void>((resolve, reject) => {
      recoverySocket.send(
        toBuf({
          type: "inbound.hello",
          recoveryOnly: true,
          peers: [{ peerId: "sess_presence_1", agentId: "main", recoveryOnly: true }],
        }),
        {},
        (err) => (err ? reject(err) : resolve()),
      );
    });
    await sleep(15);

    const secondHello = physical.sent[1] as {
      peers: Array<{ peerId: string; recoveryOnly?: boolean }>;
    };
    assert.equal(
      secondHello.peers[0]?.recoveryOnly,
      undefined,
      "recoveryOnly consumer must NOT overwrite an active browser subscriber on shared ContainerLink",
    );
    assert.equal(
      hasActivePeerClients(gw.clientsByPeer, gw.peerKey),
      true,
      "Gateway must still see active browser while browserHandle remains attached",
    );

    const reqId = "ask_shared_link_online_then_detach";
    gw.pendingPermissions.set(reqId, {
      sessionKey: gw.sessionKey,
      toolName: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "Proceed with release?",
            header: "Release",
            options: [
              { label: "Yes", description: "Continue" },
              { label: "No", description: "Pause" },
            ],
          },
        ],
      },
      toolUseId: "toolu_shared_1",
      peerKey: gw.peerKey,
      userId: "c:42",
      channel: "webchat",
      peer: { id: "sess_presence_1", kind: "dm" },
      expiresAt: Date.now() + AUTHORITY_TURN_MAX_LIFETIME_MS,
      blockingUserInput: true,
    });
    assert.equal(scheduleDisconnectedAskUserDetach(gw.host as never, reqId), false);

    // Now the real browser detaches while recoveryHandle keeps the shared transport open
    browserHandle.detach();
    await sleep(30);

    assert.equal(hasActivePeerClients(gw.clientsByPeer, gw.peerKey), false);
    assert.equal(gw.persistedCards.length, 1, "detaching last live browser on shared link must trigger AskUserQuestion detach");
    assert.equal(gw.runnerResponses.length, 1);
  } finally {
    await registry.shutdown();
  }
});
