/**
 * V3 Phase 2 Task 2E — userChatBridge 单元测试。
 *
 * 跑法: npx tsx --test src/__tests__/userChatBridge.test.ts
 *
 * 集成场景(真起 ws server + 客户端 + mock 容器 ws server):
 *   - JWT 失败 → close(1008)
 *   - ensureRunning throw ContainerUnreadyError → close(4503) + reason JSON
 *   - 正常路径:非 inbound.message 用户帧 → 容器,容器帧 → 用户(双向 byte-exact);
 *     inbound.message 会被 master 注入 trace/history/platform hints 后转发
 *   - 容器 send back 与早到帧的顺序保证
 *   - binary 帧支持
 *   - 任一侧 close → 另一侧也 close
 *   - 单帧超大 → close(1009)
 *   - ConnectionRegistry 超额踢老
 *   - shutdown
 */

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { Pool } from "pg";
import { makeDesktopOrDockerResolver } from "../agent-sandbox/desktopEnsure.js";
import { signAccess } from "../auth/jwt.js";
import type { Logger } from "../logging/logger.js";
import type { DesktopMuxSession } from "../ws/desktopMux.js";
import { resetDesktopTunnelRegistryForTest } from "../ws/desktopTunnelRegistry.js";
import {
  createUserChatBridge,
  ContainerUnreadyError,
  CLOSE_BRIDGE,
  BRIDGE_WS_PATH,
  _encode4503Reason,
  _OutboundPersistQueueCoordinator,
  _rawDataLen,
  _sanitizeMasterHistoricalMessagesForFrame,
  isCursorContainerOnSelfHost,
  type ResolveContainerEndpoint,
  type UserChatBridgeDeps,
  type UserChatBridgeHandler,
} from "../ws/userChatBridge.js";
import {
  registerProducerFence,
  resetProducerFenceForTests,
} from "../db/liveTurnFrames.js";
import {
  appendScanSciPaperIntentHintToFrame,
  detectScanSciPaperIntent,
  SCANSCI_PAPER_HINT_MARKER,
} from "../ws/paperIntentHint.js";
import { GoalStateError } from "../goal/goalStateService.js";
import { DEFAULT_CODEX_ENGINE_MODEL, formatMessageReplyPrompt } from "@openclaude/protocol";
import { readUserChatBridgeSource } from "./helpers/userChatBridgeSource.js";
import { atImageBoundary, cancelImageReservation, claimImagePeers, holdImagePeers, noteImageTurnEnd, pinLocalPreview } from "../dispatch/imageHandoffGate.js";

// ------- 测试夹具:bridge gateway + mock 容器 ws server ------------------

const JWT_SECRET = "x".repeat(32);

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  // Socket/PG observation deadlines always use elapsed real time, even in
  // tests that step the carrier's heartbeat clock independently.
  const deadline = performance.now() + timeoutMs;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, 25));
  }
}

interface TestRig {
  gateway: http.Server;
  bridge: UserChatBridgeHandler;
  gatewayPort: number;
  containerWss: WebSocketServer;
  containerPort: number;
  containerSeen: Array<{ data: string | Buffer; isBinary: boolean }>;
  containerSockets: WebSocket[];
  /** 由测试覆盖:resolve 行为(默认指向 mock 容器);可改成 throw。 */
  resolveImpl: ResolveContainerEndpoint;
}

async function startRig(opts: {
  imageHandoffEnabled?: boolean;
  resolve?: ResolveContainerEndpoint;
  containerLinkEnabled?: boolean;
  containerLinkHeartbeatMs?: number;
  maxPerUser?: number;
  maxFrameBytes?: number;
  maxBufferedBytes?: number;
  markContainerActivity?: (containerId: number) => void;
  activityKeepaliveIntervalMs?: number;
  heartbeatIntervalMs?: number;
  loadAllowedModelChecker?: UserChatBridgeDeps["loadAllowedModelChecker"];
  loadMasterSessionMessages?: UserChatBridgeDeps["loadMasterSessionMessages"];
  channelStates?: UserChatBridgeDeps["channelStates"];
  loadGoalState?: UserChatBridgeDeps["loadGoalState"];
  persistMasterUserMessage?: UserChatBridgeDeps["persistMasterUserMessage"];
  persistOutboundFrame?: UserChatBridgeDeps["persistOutboundFrame"];
  loadSessionWorkspaceMode?: UserChatBridgeDeps["loadSessionWorkspaceMode"];
  logger?: Logger;
  getFrontendBuildId?: () => string | null;
  frontendBuildReannounceMs?: number;
  pgPool?: UserChatBridgeDeps["pgPool"];
  preCheckRedis?: UserChatBridgeDeps["preCheckRedis"];
  pricing?: UserChatBridgeDeps["pricing"];
} = {}): Promise<TestRig> {
  // 1) mock 容器 ws server
  const containerSeen: Array<{ data: string | Buffer; isBinary: boolean }> = [];
  const containerSockets: WebSocket[] = [];
  const containerWss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => containerWss.once("listening", () => r()));
  const containerPort = (containerWss.address() as { port: number }).port;
  containerWss.on("connection", (ws) => {
    containerSockets.push(ws);
    ws.on("message", (data, isBinary) => {
      const buf = typeof data === "string"
        ? data
        : Buffer.isBuffer(data) ? data
          : Buffer.concat(data as Buffer[]);
      containerSeen.push({ data: buf, isBinary });
    });
  });

  // 2) bridge handler
  const defaultResolve: ResolveContainerEndpoint = async () => ({
    host: "127.0.0.1", port: containerPort,
  });
  const rig: Partial<TestRig> = {};
  rig.resolveImpl = opts.resolve ?? defaultResolve;
  const bridge = createUserChatBridge({
    jwtSecret: JWT_SECRET,
    imageHandoffEnabled: opts.imageHandoffEnabled,
    resolveContainerEndpoint: (...args) => rig.resolveImpl!(...args),
    containerLinkEnabled: opts.containerLinkEnabled,
    containerLinkHeartbeatMs: opts.containerLinkHeartbeatMs,
    maxPerUser: opts.maxPerUser,
    maxFrameBytes: opts.maxFrameBytes,
    maxBufferedBytes: opts.maxBufferedBytes,
    containerConnectTimeoutMs: 1500,
    markContainerActivity: opts.markContainerActivity,
    activityKeepaliveIntervalMs: opts.activityKeepaliveIntervalMs,
    heartbeatIntervalMs: opts.heartbeatIntervalMs,
    loadAllowedModelChecker: opts.loadAllowedModelChecker,
    loadMasterSessionMessages: opts.loadMasterSessionMessages,
    channelStates: opts.channelStates,
    loadGoalState: opts.loadGoalState,
    persistMasterUserMessage: opts.persistMasterUserMessage,
    persistOutboundFrame: opts.persistOutboundFrame,
    loadSessionWorkspaceMode: opts.loadSessionWorkspaceMode,
    logger: opts.logger,
    getFrontendBuildId: opts.getFrontendBuildId,
    frontendBuildReannounceMs: opts.frontendBuildReannounceMs,
    pgPool: opts.pgPool,
    preCheckRedis: opts.preCheckRedis,
    pricing: opts.pricing,
  });

  // 3) gateway HTTP server,只挂 bridge upgrade
  const gateway = http.createServer((_, res) => res.end());
  gateway.on("upgrade", (req, socket, head) => {
    if (!bridge.handleUpgrade(req, socket, head)) {
      socket.destroy();
    }
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
  const gatewayPort = (gateway.address() as { port: number }).port;

  return {
    gateway, bridge, gatewayPort,
    containerWss, containerPort, containerSeen, containerSockets,
    resolveImpl: rig.resolveImpl!,
  };
}

async function stopRig(rig: TestRig): Promise<void> {
  await rig.bridge.shutdown();
  await new Promise<void>((r) => rig.containerWss.close(() => r()));
  await new Promise<void>((r) => rig.gateway.close(() => r()));
}

async function makeJwt(uid: string): Promise<string> {
  const r = await signAccess({ sub: uid, role: "user" }, JWT_SECRET);
  return r.token;
}

function openClient(port: number, token: string): WebSocket {
  // 2026-04-21 安全审计 HIGH#2:server 已不再接受 ?token= URL query fallback。
  // 测试与生产前端一致走 Sec-WebSocket-Protocol "bearer, <token>" 子协议。
  return new WebSocket(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`, ["bearer", token]);
}

function waitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve({ code: 1006, reason: "" });
  }
  return new Promise((resolve) => {
    ws.once("close", (code, reason) => {
      resolve({ code, reason: reason.toString("utf8") });
    });
  });
}

function waitMessage(ws: WebSocket): Promise<{ data: string | Buffer; isBinary: boolean }> {
  return new Promise((resolve) => {
    ws.once("message", (data, isBinary) => {
      const out = typeof data === "string"
        ? data
        : Buffer.isBuffer(data) ? data
          : Buffer.concat(data as Buffer[]);
      resolve({ data: out, isBinary });
    });
  });
}

/**
 * 持久收帧器 —— 解决 waitMessage 的丢帧竞态:服务端背靠背连发两帧(如 pre-auth 的
 * sys.frontend_build + UNAUTHORIZED)时,两帧在同一同步 emit 循环内到达;once 模式下
 * 第一帧 resolve 后、下一个 waitMessage 挂上 listener 前,第二帧已 emit 完毕被丢弃,
 * await 永久挂死(07-07 起 CI commercial-unit 30min 超时的根因)。
 * 构造时立即挂常驻 listener 入队,next() 从队列取或等待,不存在无 listener 窗口。
 */
function frameCollector(ws: WebSocket): { next: () => Promise<string> } {
  const queue: string[] = [];
  const waiters: Array<(s: string) => void> = [];
  ws.on("message", (data) => {
    const out = typeof data === "string"
      ? data
      : Buffer.isBuffer(data) ? data.toString("utf8")
        : Buffer.concat(data as Buffer[]).toString("utf8");
    const w = waiters.shift();
    if (w) w(out);
    else queue.push(out);
  });
  return {
    next(): Promise<string> {
      const q = queue.shift();
      if (q !== undefined) return Promise.resolve(q);
      return new Promise((r) => waiters.push(r));
    },
  };
}

/**
 * frameCollector 之上再过滤:跳过 sys.*(relay_ready / frontend_build 等**连接性帧**)与
 * 非 JSON 帧,返回下一条业务帧的解析对象。业务断言一律经它取帧——bridge 在容器 relay
 * 建立时会主动推 sys.relay_ready,once 式 waitMessage 抢到的第一帧可能是它而不是业务帧
 * (本文件 4 个套件曾因此长期躺在基线失败债里)。
 */
async function nextBusinessFrame(fc: { next: () => Promise<string> }): Promise<Record<string, unknown>> {
  for (;;) {
    const s = await fc.next();
    try {
      const parsed = JSON.parse(s) as Record<string, unknown>;
      if (typeof parsed?.type === "string" && (parsed.type as string).startsWith("sys.")) continue;
      if (parsed.type === "outbound.session_snapshot") continue; // Covered by sessionSnapshot.test.ts.
      return parsed;
    } catch {
      /* 非 JSON(binary 透传等)不属于业务 JSON 断言目标,跳过 */
    }
  }
}

/**
 * 等容器侧 ws 连上的上限。只是“等它发生”的预算,不是断言:所有调用方都在等一个必然到来的连接,
 * 没有任何用例断言“不会连”。1s 在发布门并行构建时不够(OCV5-405 首趟列车
 * tr-20261013T073654Z:「session_deleted persist」1.2s 处报 no container connection,单独复跑 5/5 通过),
 * 放宽到 10s 只影响真坏时的失败速度。
 */
const CONTAINER_CONNECT_WAIT_MS = 10_000;

/** 等下一条容器侧 ws 连接(按时间顺序;不复用已有的)。 */
function waitNextContainerSocket(rig: TestRig, timeoutMs = CONTAINER_CONNECT_WAIT_MS): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no container connection")), timeoutMs);
    rig.containerWss.once("connection", (ws) => {
      clearTimeout(t);
      resolve(ws);
    });
  });
}

// ------- pure helpers -----------------------------------------------------

describe("encode4503Reason", () => {
  test("returns valid JSON with retryAfterSec + reason", () => {
    const s = _encode4503Reason(5, "provisioning");
    const o = JSON.parse(s) as { retryAfterSec: number; reason: string };
    assert.equal(o.retryAfterSec, 5);
    assert.equal(o.reason, "provisioning");
  });
  test("truncates very long reason to 64 chars", () => {
    const s = _encode4503Reason(2, "x".repeat(200));
    const o = JSON.parse(s) as { reason: string };
    assert.equal(o.reason.length, 64);
  });
});

describe("rawDataLen", () => {
  test("Buffer", () => { assert.equal(_rawDataLen(Buffer.from([1, 2, 3])), 3); });
  test("ArrayBuffer", () => {
    const ab = new ArrayBuffer(10);
    assert.equal(_rawDataLen(ab), 10);
  });
  test("array of buffers", () => {
    assert.equal(_rawDataLen([Buffer.alloc(3), Buffer.alloc(7)]), 10);
  });
});

describe("detectScanSciPaperIntent", () => {
  test("detects DOI/arXiv and terse Chinese paper topics", () => {
    assert.equal(detectScanSciPaperIntent("10.1038/nature12373")?.kind, "download");
    assert.equal(detectScanSciPaperIntent("arXiv:2301.00001")?.kind, "download");
    assert.equal(detectScanSciPaperIntent("CRISPR prime editing 论文")?.kind, "search");
    assert.equal(detectScanSciPaperIntent("请给这篇论文生成 BibTeX: 10.1038/nature12373")?.kind, "citation");
  });

  test("does not trigger generic non-paper PDF/chat text", () => {
    assert.equal(detectScanSciPaperIntent("晚上吃什么？"), null);
    assert.equal(detectScanSciPaperIntent("帮我把这个 PDF 转成 Word"), null);
  });

  test("appendScanSciPaperIntentHintToFrame keeps displayText as user original", () => {
    const next = appendScanSciPaperIntentHintToFrame({
      content: { text: "10.1038/nature12373" },
    });
    const content = next.content as { text?: string; displayText?: string };
    assert.equal(content.displayText, "10.1038/nature12373");
    assert.equal((content.displayText ?? "").includes(SCANSCI_PAPER_HINT_MARKER), false);
    assert.ok((content.text ?? "").startsWith("10.1038/nature12373"));
    assert.ok((content.text ?? "").includes(SCANSCI_PAPER_HINT_MARKER));

    const withDisplay = appendScanSciPaperIntentHintToFrame({
      content: { text: "10.1038/nature12373\n[attachment text]", displayText: "10.1038/nature12373" },
    });
    const kept = withDisplay.content as { text?: string; displayText?: string };
    assert.equal(kept.displayText, "10.1038/nature12373");
    assert.ok((kept.text ?? "").includes(SCANSCI_PAPER_HINT_MARKER));
    assert.ok((kept.text ?? "").includes("[attachment text]"));
  });
});

describe("sanitizeMasterHistoricalMessagesForFrame", () => {
  test("keeps every selected semantic history row without a second arbitrary cap", () => {
    const rows = _sanitizeMasterHistoricalMessagesForFrame([
      { id: "u1", role: "user", text: "hello", status: "sent", ts: 1 },
      { id: "th1", role: "thinking", text: "hidden" },
      { id: "sys", role: "assistant", text: "system", system: true },
      { id: "a1", role: "assistant", content: [{ text: "answer" }], extra: "drop" },
      { id: "t1", role: "tool", toolName: "Bash", inputJson: { command: "pwd" }, output: "/srv" },
    ]);
    assert.deepEqual(rows, [
      { id: "u1", role: "user", text: "hello", status: "sent", ts: 1 },
      { id: "a1", role: "assistant", text: "answer" },
      { id: "t1", role: "tool", text: "Tool: Bash\nInput: {\"command\":\"pwd\"}\nOutput: /srv" },
    ]);
  });

  test("folds user _media into text paths and does not forward _media or base64", () => {
    const digest = `${"e".repeat(64)}.jpg`;
    const rows = _sanitizeMasterHistoricalMessagesForFrame([
      {
        id: "u-img",
        role: "user",
        text: "",
        _media: [
          {
            kind: "image",
            url: `/api/media/${digest}`,
            mimeType: "image/jpeg",
            filename: "shot.jpg",
            base64: "QUJDRA==",
          },
        ],
      },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, "u-img");
    assert.equal(rows[0]?.role, "user");
    assert.match(String(rows[0]?.text), new RegExp(`/home/agent/\\.openclaude/uploads/${digest}`));
    assert.equal(Object.prototype.hasOwnProperty.call(rows[0], "_media"), false);
    assert.doesNotMatch(String(rows[0]?.text), /QUJDRA==/);
  });
});

describe("ContainerUnreadyError", () => {
  test("captures retryAfterSec + reason", () => {
    const e = new ContainerUnreadyError(5, "starting");
    assert.equal(e.retryAfterSec, 5);
    assert.equal(e.reason, "starting");
    assert.equal(e.name, "ContainerUnreadyError");
  });
});

// ------- end-to-end:browser continuity during image replacement ----------

test("OCV5-1393: browser gets writer preference only at a real edge; preview and rollback free it", async () => {
  const id = 9139301;
  let port = 0;
  const rig = await startRig({
    imageHandoffEnabled: true,
    resolve: async () => ({ host: "127.0.0.1", port, containerId: id }),
  });
  port = rig.containerPort;
  const token = await makeJwt("1393");
  const ws = openClient(rig.gatewayPort, token);
  const waits: number[] = [];
  ws.on("message", data => {
    const msg = JSON.parse(data.toString());
    if (msg.type === "sys.runtime_yield") waits.push(msg.waitMs);
  });
  let unpin: (() => void) | undefined;
  let tab: WebSocket | undefined;
  try {
    await waitMessage(ws);
    atImageBoundary(id, () => {});
    noteImageTurnEnd(id + 1);
    noteImageTurnEnd(id);
    noteImageTurnEnd(id);
    await waitFor(() => waits.length === 1);
    assert.ok(waits[0]! > 0);
    tab = openClient(rig.gatewayPort, token);
    const ready = JSON.parse((await waitMessage(tab)).data.toString());
    assert.ok(ready.runtimeYieldMs > 0 && ready.runtimeYieldMs <= waits[0]!);
    rig.containerSockets[0]!.send(JSON.stringify({ type: "sys.runtime_yield", containerId: id, waitMs: 42, holdMs: 45000 }));
    unpin = pinLocalPreview(id);
    await waitFor(() => waits.includes(0));
    assert.deepEqual(waits, [8000, 0]);
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(holdImagePeers(id), null);
    unpin();
    atImageBoundary(id);
    assert.equal(rig.containerSeen.length, 0);
  } finally {
    unpin?.();
    atImageBoundary(id);
    ws.close();
    tab?.close();
    await stopRig(rig);
  }
});

test("OCV5-1543: loss of one of two tabs rechecks the waiting writer without yielding the survivor", async () => {
  const id = 9154301;
  let port = 0;
  const rig = await startRig({
    imageHandoffEnabled: true,
    resolve: async () => ({ host: "127.0.0.1", port, containerId: id }),
  });
  port = rig.containerPort;
  const token = await makeJwt("1543");
  const first = openClient(rig.gatewayPort, token);
  const second = openClient(rig.gatewayPort, token);
  const yields: number[] = [];
  let checks = 0;
  try {
    await Promise.all([waitMessage(first), waitMessage(second)]);
    second.on("message", data => {
      const msg = JSON.parse(data.toString());
      if (msg.type === "sys.runtime_yield") yields.push(msg.waitMs);
    });
    atImageBoundary(id, () => { checks++; });
    first.close();
    await waitFor(() => checks === 1);
    assert.equal(second.readyState, WebSocket.OPEN);
    assert.deepEqual(yields, []);
    assert.equal(rig.containerSeen.length, 0);
  } finally {
    atImageBoundary(id);
    first.close();
    second.close();
    await stopRig(rig);
  }
});

test("OCV5-1393: legacy clients cannot steal a waiting writer's idle edge; PG busy releases the untouched frame", async () => {
  let id = 9139311;
  let port = 0;
  const rig = await startRig({
    imageHandoffEnabled: true,
    resolve: async () => ({ host: "127.0.0.1", port, containerId: id }),
  });
  port = rig.containerPort;
  const ws = openClient(rig.gatewayPort, await makeJwt("1395"));
  const generations: number[] = [];
  ws.on("message", d => {
    const f = JSON.parse(d.toString());
    if (f.type === "sys.relay_ready") generations.push(f.containerId);
  });
  const turn = (n: number) => JSON.stringify({ type: "inbound.message", peer: { id: "busy", kind: "dm" },
    channel: "webchat", agentId: "main", content: { text: "input-" + n }, clientMessageId: "cmid-" + n });
  const seen = () => rig.containerSeen.map(x => JSON.parse(x.data.toString()))
    .filter(f => f.type === "inbound.message").map(f => f.clientMessageId);
  try {
    await waitFor(() => generations.length === 1);
    let checks = 0;
    atImageBoundary(id, () => {
      checks++;
      if (checks === 1) cancelImageReservation(id);
    });
    ws.send(turn(1));
    await waitFor(() => seen().length === 1);
    assert.equal(checks, 1);
    ws.send(turn(2));
    await waitFor(() => checks === 2);
    assert.deepEqual(seen(), ["cmid-1"]);
    const transfer = claimImagePeers(id);
    assert.ok(transfer);
    atImageBoundary(id);
    id++;
    transfer.finish(true);
    await waitFor(() => generations.length === 2 && seen().length === 2);
    assert.deepEqual(generations, [9139311, 9139312]);
    assert.deepEqual(seen(), ["cmid-1", "cmid-2"]);
    assert.equal(ws.readyState, WebSocket.OPEN);
  } finally {
    atImageBoundary(9139311);
    ws.close();
    await stopRig(rig);
  }
});

test("image handoff keeps the browser WS, preserves subscriptions and forwards only unadmitted input once", async () => {
  let port = 0;
  let id = 131101;
  let allowReplacement!: () => void;
  const ready = new Promise<void>(resolve => { allowReplacement = resolve; });
  const rig = await startRig({
    imageHandoffEnabled: true,
    resolve: async () => {
      if (id !== 131101) await ready;
      return { host: "127.0.0.1", port, containerId: id, coldStart: id !== 131101 };
    },
  });
  port = rig.containerPort;
  const ws = openClient(rig.gatewayPort, await makeJwt("1311"));
  const received: string[] = [];
  ws.on("message", data => received.push(data.toString()));
  const hello = { type: "inbound.hello", peers: [{ peerId: "swap", agentId: "main", lastFrameSeq: 73 }] };
  const frame = (n: number) => JSON.stringify({ type: "inbound.message", peer: { id: "swap", kind: "dm" },
    channel: "webchat", agentId: "main", content: { text: "image-" + n }, clientMessageId: "swap-" + n });
  try {
    await waitFor(() => received.some(s => s.includes("131101")));
    ws.send(JSON.stringify(hello));
    await waitFor(() => rig.containerSeen.length === 1);
    const abort = holdImagePeers(id);
    assert.ok(abort);
    ws.send(frame(1));
    await new Promise(r => setTimeout(r, 40));
    assert.equal(rig.containerSeen.length, 1);
    abort.finish(false);
    await waitFor(() => rig.containerSeen.length === 2);
    const hold = holdImagePeers(id);
    assert.ok(hold);
    assert.equal(holdImagePeers(id), null);
    ws.send(frame(2));
    await new Promise(r => setTimeout(r, 40));
    id++;
    hold.finish(true);
    ws.send(frame(3));
    ws.send(JSON.stringify({ type: "ping", id: 735 }));
    await waitFor(() => received.some(s => JSON.parse(s).type === "pong" && JSON.parse(s).id === 735), 1400);
    assert.deepEqual(received.map(s => JSON.parse(s)).filter(f => f.type === "sys.runtime_yield")
      .map(f => [f.containerId, f.waitMs, f.holdMs]), [
      [131101, 8000, 45000], [131101, 0, undefined], [131101, 8000, 45000],
    ]);
    assert.deepEqual(rig.containerSeen.map(m => JSON.parse(m.data.toString()).type),
      ["inbound.hello", "inbound.message"], "nothing may reach old writer after barrier");
    allowReplacement();
    await waitFor(() => received.some(s => s.includes("131102")) && rig.containerSeen.length >= 5);
    ws.send(frame(4));
    await waitFor(() => rig.containerSeen.length >= 6);
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(rig.containerSockets.length, 2);
    assert.ok(!received.some(s => s.includes("sys.cold_start")));
    const rows = rig.containerSeen.map(m => JSON.parse(m.data.toString()));
    assert.deepEqual(rows.filter(m => m.type === "inbound.message").map(m => m.clientMessageId),
      ["swap-1", "swap-2", "swap-3", "swap-4"]);
    assert.deepEqual(rows[2].peers, [{ peerId: "swap", agentId: "main", lastFrameSeq: 0 }]);
  } finally {
    allowReplacement();
    ws.close();
    await stopRig(rig);
  }
});

test("image handoff: two browser tabs rejoin one replacement ContainerLink without user socket close", async () => {
  let id = 131103;
  let port = 0;
  const rig = await startRig({
    ...helloTerminalBillingTrio({ row: null }), imageHandoffEnabled: true, containerLinkEnabled: true,
    resolve: async () => ({ host: "127.0.0.1", port, containerId: id }),
  });
  port = rig.containerPort;
  const token = await makeJwt("1312");
  const tabs = [openClient(rig.gatewayPort, token), openClient(rig.gatewayPort, token)];
  const generations = tabs.map(ws => {
    const seen: number[] = [];
    ws.on("message", d => {
      const f = JSON.parse(d.toString());
      if (f.type === "sys.relay_ready") seen.push(f.containerId);
    });
    return seen;
  });
  try {
    await waitFor(() => generations.every(v => v[0] === 131103));
    assert.equal(rig.containerSockets.length, 1);
    const fence = holdImagePeers(id);
    assert.ok(fence);
    id++;
    fence.finish(true);
    await waitFor(() => generations.every(v => v[1] === 131104));
    assert.equal(Number(rig.containerSockets.length), 2);
    for (const [index, ws] of tabs.entries()) {
      assert.equal(ws.readyState, WebSocket.OPEN);
      ws.send(JSON.stringify({ type: "inbound.hello", peers: [{ peerId: "tab-" + index }] }));
    }
    await waitFor(() => tabs.every((_, i) => rig.containerSeen.some(m => m.data.toString().includes("tab-" + i))));
  } finally {
    for (const ws of tabs) ws.close();
    await stopRig(rig);
  }
});

test("image handoff never releases parked input onto an old endpoint", { timeout: 5000 }, async () => {
  const id = 131105;
  let port = 0;
  const rig = await startRig({
    imageHandoffEnabled: true,
    resolve: async () => ({ host: "127.0.0.1", port, containerId: id }),
  });
  port = rig.containerPort;
  const ws = openClient(rig.gatewayPort, await makeJwt("1313"));
  try {
    await waitMessage(ws);
    await waitFor(() => rig.containerSockets.length === 1);
    const fence = holdImagePeers(id);
    assert.ok(fence);
    const closed = waitClose(ws);
    assert.deepEqual(JSON.parse((await waitMessage(ws)).data.toString()),
      { type: "sys.runtime_yield", containerId: id, waitMs: 8000, holdMs: 45000 });
    ws.send(JSON.stringify({ type: "inbound.message", clientMessageId: "unstable-target" }));
    ws.send(JSON.stringify({ type: "ping", id: 9 }));
    assert.equal(JSON.parse((await waitMessage(ws)).data.toString()).type, "pong");
    fence.finish(true);
    assert.equal((await closed).code, CLOSE_BRIDGE.SERVER_RESTART);
    assert.equal(rig.containerSockets.length, 1);
    assert.equal(rig.containerSeen.length, 0);
  } finally {
    ws.close();
    await stopRig(rig);
  }
});

describe("userChatBridge — JWT failure", () => {
  let rig: TestRig;
  before(async () => { rig = await startRig(); });
  after(async () => { await stopRig(rig); });

  test("missing token → close(1008) UNAUTHORIZED", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${rig.gatewayPort}${BRIDGE_WS_PATH}`);
    const errFrame = waitMessage(ws);
    const closeP = waitClose(ws);
    const frame = await errFrame;
    assert.match(frame.data.toString(), /UNAUTHORIZED/);
    const close = await closeP;
    assert.equal(close.code, CLOSE_BRIDGE.POLICY);
  });

  test("invalid token → close(1008)", async () => {
    const ws = openClient(rig.gatewayPort, "bad-token");
    const closeP = waitClose(ws);
    void waitMessage(ws).catch(() => {});
    const close = await closeP;
    assert.equal(close.code, CLOSE_BRIDGE.POLICY);
  });
});

// ------- end-to-end:容器未就绪 -------------------------------------------

describe("userChatBridge — container not ready", () => {
  let rig: TestRig;
  before(async () => {
    rig = await startRig({
      resolve: async () => { throw new ContainerUnreadyError(2, "provisioning"); },
    });
  });
  after(async () => { await stopRig(rig); });

  test("ContainerUnreadyError → close(4503) + reason JSON", async () => {
    const token = await makeJwt("42");
    const ws = openClient(rig.gatewayPort, token);
    const close = await waitClose(ws);
    assert.equal(close.code, CLOSE_BRIDGE.CONTAINER_UNREADY);
    const reason = JSON.parse(close.reason) as { retryAfterSec: number; reason: string };
    assert.equal(reason.retryAfterSec, 2);
    assert.equal(reason.reason, "provisioning");
  });
});

test("same account: desktop offline must not take down the web chat transport", async () => {
  let lookups = 0;
  const rig: TestRig = await startRig({
    resolve: makeDesktopOrDockerResolver(
      async () => ({ host: "127.0.0.1", port: rig.containerPort }),
      async () => {
        lookups++;
        throw new ContainerUnreadyError(5, "desktop_offline");
      },
    ),
  });
  const token = await makeJwt("42");
  const desktop = new WebSocket(`ws://127.0.0.1:${rig.gatewayPort}${BRIDGE_WS_PATH}?surface=desktop`, ["bearer", token]);
  const web = openClient(rig.gatewayPort, token);
  try {
    const offline = await waitClose(desktop);
    assert.equal(offline.code, CLOSE_BRIDGE.CONTAINER_UNREADY);
    assert.equal(JSON.parse(offline.reason).reason, "desktop_offline");
    await waitFor(() => rig.containerSockets.length === 1);
    web.send("web-still-here", { binary: true });
    await waitFor(() => rig.containerSeen.some(frame => frame.data.toString() === "web-still-here"));
    assert.equal(lookups, 1);
    assert.equal(web.readyState, WebSocket.OPEN);
  } finally {
    desktop.terminate();
    web.terminate();
    await stopRig(rig);
  }
});

// ------- end-to-end:resolve throw 普通 error -----------------------------

describe("userChatBridge — resolve throws generic error", () => {
  let rig: TestRig;
  before(async () => {
    rig = await startRig({
      resolve: async () => { throw new Error("internal db error"); },
    });
  });
  after(async () => { await stopRig(rig); });

  test("→ close(1011) without leaking error message", async () => {
    const token = await makeJwt("42");
    const ws = openClient(rig.gatewayPort, token);
    void waitMessage(ws).catch(() => {});
    const close = await waitClose(ws);
    assert.equal(close.code, CLOSE_BRIDGE.INTERNAL);
    // 不应该把 "internal db error" 这种东西吐给客户端 close.reason
    assert.equal(/db error/.test(close.reason), false);
  });
});

// ------- end-to-end:正常双向桥接 -----------------------------------------

describe("userChatBridge — happy path", () => {
  let rig: TestRig;
  before(async () => { rig = await startRig(); });
  after(async () => { await stopRig(rig); });

  test("user → container 文本帧透传", async () => {
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("100");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    const seenP = new Promise<{ data: Buffer | string; isBinary: boolean }>((r) => {
      containerWs.once("message", (data, isBinary) => {
        const buf = typeof data === "string" ? data
          : Buffer.isBuffer(data) ? data
            : Buffer.concat(data as Buffer[]);
        r({ data: buf, isBinary });
      });
    });

    ws.send(JSON.stringify({ type: "hi", n: 1 }));
    const got = await seenP;
    const text = typeof got.data === "string" ? got.data : got.data.toString("utf8");
    assert.deepEqual(JSON.parse(text), { type: "hi", n: 1 });

    ws.close();
    await waitClose(ws);
  });

  test("container → user 文本帧透传", async () => {
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("101");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    // relay 建立时 bridge 会先推 sys.relay_ready,业务断言经 nextBusinessFrame 取帧。
    const fc = frameCollector(ws);
    containerWs.send(JSON.stringify({ type: "delta", text: "hello" }));
    assert.deepEqual(await nextBusinessFrame(fc), { type: "delta", text: "hello" });

    ws.close();
    await waitClose(ws);
  });

  test("binary frame 双向透传", async () => {
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("102");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    // user → container binary
    const blob = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
    const seenP = new Promise<{ data: Buffer; isBinary: boolean }>((r) => {
      containerWs.once("message", (data, isBinary) => {
        const buf = Buffer.isBuffer(data) ? data
          : data instanceof ArrayBuffer ? Buffer.from(data)
            : Buffer.concat(data as Buffer[]);
        r({ data: buf, isBinary });
      });
    });
    ws.send(blob, { binary: true });
    const seen = await seenP;
    assert.equal(seen.isBinary, true);
    assert.deepEqual(seen.data, blob);

    // container → user binary
    const recv = waitMessage(ws);
    const blob2 = Buffer.from([0x01, 0x02, 0x03]);
    containerWs.send(blob2, { binary: true });
    const got = await recv;
    assert.equal(got.isBinary, true);
    assert.deepEqual(got.data, blob2);

    ws.close();
    await waitClose(ws);
  });

  test("client close → container 也 close", async () => {
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("103");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    ws.close(1000, "bye");
    await waitFor(() => containerWs.readyState === WebSocket.CLOSED && ws.readyState === WebSocket.CLOSED);
    assert.equal(containerWs.readyState, WebSocket.CLOSED);
  });

  test("container close → client 也 close", async () => {
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("104");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    const closeP = waitClose(ws);
    containerWs.close(1000, "agent done");
    const close = await closeP;
    assert.equal(close.code, 1000);
  });
});

describe("userChatBridge — durable outbound frame ordering", () => {
  test("durability poison survives one detach but retires after the final consumer", async () => {
    const queues = new _OutboundPersistQueueCoordinator();
    const key = "703:79:agent:main:webchat:dm:sess-consumer-retire";
    const attempted: number[] = [];
    const failures: string[] = [];
    queues.retain(key);
    queues.retain(key);

    queues.enqueue(
      key,
      9,
      async () => {
        attempted.push(9);
        throw new Error("db unavailable");
      },
      (error) => failures.push((error as Error).message),
    );
    await queues.drain();
    assert.deepEqual(queues.snapshotForTest(), { queues: 1, consumerKeys: 1, consumers: 2 });

    queues.release(key);
    queues.enqueue(
      key,
      10,
      async () => { attempted.push(10); },
      (error) => failures.push((error as Error).message),
    );
    await queues.drain();
    assert.deepEqual(attempted, [9]);
    assert.match(failures.at(-1) ?? "", /blocked at frame 9/);
    assert.deepEqual(queues.snapshotForTest(), { queues: 1, consumerKeys: 1, consumers: 1 });

    queues.release(key);
    await queues.drain();
    await Promise.resolve();
    assert.deepEqual(queues.snapshotForTest(), { queues: 0, consumerKeys: 0, consumers: 0 });

    queues.retain(key);
    queues.enqueue(
      key,
      10,
      async () => { attempted.push(10); },
      (error) => failures.push((error as Error).message),
    );
    await queues.drain();
    assert.deepEqual(attempted, [9, 10]);
    queues.release(key);
    assert.deepEqual(queues.snapshotForTest(), { queues: 0, consumerKeys: 0, consumers: 0 });
  });

  test("exact failed sequence retry heals while another consumer remains attached", async () => {
    const queues = new _OutboundPersistQueueCoordinator();
    const key = "704:80:agent:main:webchat:dm:sess-exact-heal";
    let attempts = 0;
    const failures: string[] = [];
    queues.retain(key);
    queues.retain(key);

    const persist = async (): Promise<void> => {
      attempts++;
      if (attempts === 1) throw new Error("transient write failure");
    };
    queues.enqueue(key, 5, persist, (error) => failures.push((error as Error).message));
    await queues.drain();
    queues.enqueue(key, 5, persist, (error) => failures.push((error as Error).message));
    await queues.drain();

    assert.equal(attempts, 2);
    assert.deepEqual(failures, ["transient write failure"]);
    assert.deepEqual(queues.snapshotForTest(), { queues: 0, consumerKeys: 1, consumers: 2 });
    queues.release(key);
    queues.release(key);
    assert.deepEqual(queues.snapshotForTest(), { queues: 0, consumerKeys: 0, consumers: 0 });
  });

  test("a permanent exact retry retires only the same-sequence transient poison", async () => {
    const queues = new _OutboundPersistQueueCoordinator();
    const key = "706:82:agent:main:webchat:dm:sess-permanent-exact-retry";
    const attempted: number[] = [];
    const failures: string[] = [];
    const permanentConflicts: string[] = [];
    queues.retain(key);

    queues.enqueue(
      key,
      5,
      async () => {
        attempted.push(5);
        throw new Error("transient write failure");
      },
      (error) => failures.push((error as Error).message),
    );
    await queues.drain();

    queues.enqueue(
      key,
      5,
      async () => {
        attempted.push(5);
        const error = new Error("live frame immutable payload conflict") as Error & {
          liveFramePermanentConflict: boolean;
        };
        error.liveFramePermanentConflict = true;
        throw error;
      },
      (error) => failures.push((error as Error).message),
      (error) => permanentConflicts.push((error as Error).message),
    );
    await queues.drain();

    queues.enqueue(
      key,
      6,
      async () => { attempted.push(6); },
      (error) => failures.push((error as Error).message),
    );
    await queues.drain();

    assert.deepEqual(attempted, [5, 5, 6]);
    assert.deepEqual(failures, ["transient write failure"]);
    assert.deepEqual(permanentConflicts, ["live frame immutable payload conflict"]);
    assert.deepEqual(queues.snapshotForTest(), { queues: 0, consumerKeys: 1, consumers: 1 });
    queues.release(key);
    assert.deepEqual(queues.snapshotForTest(), { queues: 0, consumerKeys: 0, consumers: 0 });
  });

  test("a detached late-frame failure cannot poison a later sequence", async () => {
    const queues = new _OutboundPersistQueueCoordinator();
    const key = "705:81:agent:main:webchat:dm:sess-detached-late";
    const attempted: number[] = [];

    queues.enqueue(
      key,
      4,
      async () => {
        attempted.push(4);
        throw new Error("detached write failed");
      },
      () => {},
    );
    await queues.drain();
    assert.deepEqual(queues.snapshotForTest(), { queues: 0, consumerKeys: 0, consumers: 0 });

    queues.enqueue(key, 5, async () => { attempted.push(5); }, () => {});
    await queues.drain();
    assert.deepEqual(attempted, [4, 5]);
    assert.deepEqual(queues.snapshotForTest(), { queues: 0, consumerKeys: 0, consumers: 0 });
  });

  test("OCV5-1146 P0-2a: tracks pendingCount by dispatchId and cleans up to zero after drain", async () => {
    const queues = new _OutboundPersistQueueCoordinator();
    const key = "706:82:agent:main:webchat:dm:sess-dispatch-backlog";
    const dispatchId = "disp-backlog-pending-1";
    let releaseWork!: () => void;
    const workStarted = new Promise<void>((resolve) => {
      queues.retain(key);
      queues.enqueue(
        key,
        1,
        async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseWork = done;
          });
        },
        () => {},
        undefined,
        { dispatchId, clientMessageId: "cm-backlog-1" },
      );
      queues.enqueue(
        key,
        2,
        async () => {},
        () => {},
        undefined,
        { dispatchId, clientMessageId: "cm-backlog-1" },
      );
    });
    await workStarted;
    assert.equal(queues.hasPendingOrBlockedForDispatch(dispatchId), true);
    assert.deepEqual(queues.getDispatchBacklogSnapshot(dispatchId), {
      pendingCount: 2,
      blocked: false,
    });
    assert.equal(queues.hasPendingOrBlockedForDispatch("disp-other"), false);
    assert.deepEqual(queues.getDispatchBacklogSnapshot("disp-other"), {
      pendingCount: 0,
      blocked: false,
    });

    releaseWork();
    await queues.drain();
    queues.release(key);

    assert.equal(queues.hasPendingOrBlockedForDispatch(dispatchId), false);
    assert.deepEqual(queues.getDispatchBacklogSnapshot(dispatchId), {
      pendingCount: 0,
      blocked: false,
    });
    assert.deepEqual(queues.dispatchBacklogStatsForTest(), {
      trackedDispatches: 0,
      blockedStoreKeys: 0,
    });
  });

  test("OCV5-1146 P0-2a: marks blockedStoreKeys on transient failure and clears without leak on release or recovery", async () => {
    const queues = new _OutboundPersistQueueCoordinator();
    const key = "706:82:agent:main:webchat:dm:sess-dispatch-blocked";
    const d1 = "disp-blocked-1";
    const d2 = "disp-blocked-2";
    queues.retain(key);

    queues.enqueue(
      key,
      10,
      async () => {
        throw new Error("transient pg timeout");
      },
      () => {},
      undefined,
      { dispatchId: d1 },
    );
    queues.enqueue(
      key,
      11,
      async () => {},
      () => {},
      undefined,
      { dispatchId: d2 },
    );
    await queues.drain();

    assert.equal(queues.hasPendingOrBlockedForDispatch(d1), true);
    assert.deepEqual(queues.getDispatchBacklogSnapshot(d1), { pendingCount: 0, blocked: true });
    assert.equal(queues.hasPendingOrBlockedForDispatch(d2), true);
    assert.deepEqual(queues.getDispatchBacklogSnapshot(d2), { pendingCount: 0, blocked: true });

    // Releasing the final consumer retires the queue barrier and cleans up blockedStoreKeys with zero leak.
    queues.release(key);
    await Promise.resolve();
    assert.equal(queues.hasPendingOrBlockedForDispatch(d1), false);
    assert.equal(queues.hasPendingOrBlockedForDispatch(d2), false);
    assert.deepEqual(queues.dispatchBacklogStatsForTest(), {
      trackedDispatches: 0,
      blockedStoreKeys: 0,
    });

    // Retry of the failed frame seq also clears blocked status while consumer is still retained.
    queues.retain(key);
    queues.enqueue(
      key,
      20,
      async () => {
        throw new Error("transient failure 2");
      },
      () => {},
      undefined,
      { dispatchId: d1 },
    );
    await queues.drain();
    assert.equal(queues.hasPendingOrBlockedForDispatch(d1), true);
    queues.enqueue(
      key,
      20,
      async () => {},
      () => {},
      undefined,
      { dispatchId: d1 },
    );
    await queues.drain();
    assert.equal(queues.hasPendingOrBlockedForDispatch(d1), false);
    assert.deepEqual(queues.dispatchBacklogStatsForTest(), {
      trackedDispatches: 0,
      blockedStoreKeys: 0,
    });
    queues.release(key);
  });

  test("OCV5-1146 P0-2a: permanent live-frame conflict does not leak or keep dispatch blocked", async () => {
    const queues = new _OutboundPersistQueueCoordinator();
    const key = "706:82:agent:main:webchat:dm:sess-dispatch-perm";
    const dispatchId = "disp-perm-conflict-1";
    queues.retain(key);

    queues.enqueue(
      key,
      30,
      async () => {
        const err = new Error("permanent conflict") as Error & { liveFramePermanentConflict: boolean };
        err.liveFramePermanentConflict = true;
        throw err;
      },
      () => {},
      () => {},
      { dispatchId },
    );
    await queues.drain();
    assert.equal(queues.hasPendingOrBlockedForDispatch(dispatchId), false);
    assert.deepEqual(queues.getDispatchBacklogSnapshot(dispatchId), {
      pendingCount: 0,
      blocked: false,
    });
    assert.deepEqual(queues.dispatchBacklogStatsForTest(), {
      trackedDispatches: 0,
      blockedStoreKeys: 0,
    });
    queues.release(key);
  });

  test("a permanent live-frame conflict skips one frame without closing or poisoning later seqs", async () => {
    const persisted: number[] = [];
    const portRef = { value: 0 };
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.value, containerId: 83 }),
      persistOutboundFrame: async (input) => {
        if (input.frameSeq === 1) {
          const error = new Error("live frame immutable payload conflict") as Error & {
            liveFramePermanentConflict: boolean;
          };
          error.liveFramePermanentConflict = true;
          throw error;
        }
        persisted.push(input.frameSeq);
      },
    });
    portRef.value = rig.containerPort;
    try {
      const containerOpen = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("707"));
      await new Promise<void>((resolve) => ws.once("open", resolve));
      const containerWs = await containerOpen;
      const business: Record<string, unknown>[] = [];
      let closed: { code: number; reason: string } | null = null;
      ws.on("message", (data) => {
        try {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>;
          if (typeof frame.type === "string" && !frame.type.startsWith("sys.")) business.push(frame);
        } catch { /* irrelevant */ }
      });
      ws.once("close", (code, reason) => {
        closed = { code, reason: reason.toString("utf8") };
      });
      const frame = (frameSeq: number, text: string): string => JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:sess-permanent-skip",
        frameSeq,
        peer: { id: "sess-permanent-skip", kind: "dm" },
        clientMessageId: "cm-permanent-skip",
        blocks: [{ kind: "text", text }],
      });
      containerWs.send(frame(1, "one"));
      containerWs.send(frame(2, "two"));

      await waitFor(() => persisted.includes(2) && business.some((entry) => entry.frameSeq === 2));
      assert.equal(closed, null);
      assert.equal(ws.readyState, WebSocket.OPEN);
      assert.deepEqual(persisted, [2]);
      assert.deepEqual(business.map((entry) => entry.frameSeq), [2]);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("commits exact stamped frames serially before either becomes browser-visible", async () => {
    const persisted: Array<Parameters<NonNullable<UserChatBridgeDeps["persistOutboundFrame"]>>[0]> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const portRef = { value: 0 };
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.value, containerId: 77 }),
      persistOutboundFrame: async (input) => {
        persisted.push(input);
        if (input.frameSeq === 1) await firstGate;
      },
    });
    portRef.value = rig.containerPort;
    try {
      const containerOpen = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("701"));
      await new Promise<void>((resolve) => ws.once("open", resolve));
      const containerWs = await containerOpen;
      const business: Record<string, unknown>[] = [];
      ws.on("message", (data) => {
        try {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>;
          if (typeof frame.type === "string" && !frame.type.startsWith("sys.")) business.push(frame);
        } catch { /* irrelevant */ }
      });
      const first = JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:sess-durable",
        frameSeq: 1,
        peer: { id: "sess-durable", kind: "dm" },
        clientMessageId: "cm-durable",
        blocks: [{ kind: "text", text: "one" }],
      });
      const second = JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:sess-durable",
        frameSeq: 2,
        peer: { id: "sess-durable", kind: "dm" },
        clientMessageId: "cm-durable",
        blocks: [{ kind: "text", text: "two" }],
      });
      containerWs.send(first);
      containerWs.send(second);
      let received = false;
      containerWs.once("pong", () => { received = true; });
      containerWs.ping();
      await waitFor(() => received && persisted.length >= 1);
      assert.deepEqual(persisted.map((input) => input.frameSeq), [1]);
      assert.equal(business.length, 0);

      releaseFirst();
      await waitFor(() => business.length === 2);
      assert.deepEqual(persisted.map((input) => input.frameSeq), [1, 2]);
      assert.equal(persisted[0]!.payload, first);
      assert.equal(persisted[1]!.payload, second);
      assert.deepEqual(business.map((frame) => frame.frameSeq), [1, 2]);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("stamped outbound.permission_request joins the durable live journal of its turn", async () => {
    // INC-20260904-EXITPLAN-PROMPT-BURIED follow-up. The container gateway
    // emits permission prompts through `_sendStampedSessionFrame` (sessionKey
    // + frameSeq) and inherits `clientMessageId` from the turn's main frame,
    // so the bridge must treat them exactly like outbound.message: persist
    // first (dispatch:<id>:<attempt> stream via clientMessageId), forward
    // second. A prompt that only lived in the in-memory ring would vanish on
    // Master restart / late reconnect while the engine stays blocked on it.
    const persisted: Array<Parameters<NonNullable<UserChatBridgeDeps["persistOutboundFrame"]>>[0]> = [];
    const portRef = { value: 0 };
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.value, containerId: 79 }),
      persistOutboundFrame: async (input) => { persisted.push(input); },
    });
    portRef.value = rig.containerPort;
    try {
      const containerOpen = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("702"));
      await new Promise<void>((resolve) => ws.once("open", resolve));
      const containerWs = await containerOpen;
      const business: Record<string, unknown>[] = [];
      ws.on("message", (data) => {
        try {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>;
          if (typeof frame.type === "string" && !frame.type.startsWith("sys.")) business.push(frame);
        } catch { /* irrelevant */ }
      });
      const prompt = JSON.stringify({
        type: "outbound.permission_request",
        sessionKey: "agent:main:webchat:dm:sess-perm",
        channel: "webchat",
        peer: { id: "sess-perm", kind: "dm" },
        clientMessageId: "m-mtmqd5ng-bw-053y",
        requestId: "req-exitplan-1",
        toolName: "ExitPlanMode",
        toolUseId: "toolu_exitplan",
        inputPreview: "{}",
        inputJson: {},
        expiresAt: Date.now() + 60_000,
        ts: Date.now(),
        frameSeq: 7,
      });
      containerWs.send(prompt);
      await waitFor(() => business.length === 1);
      assert.equal(business[0]!.type, "outbound.permission_request");
      assert.equal(business[0]!.requestId, "req-exitplan-1");
      assert.equal(persisted.length, 1, "prompt must be journaled exactly once");
      assert.equal(persisted[0]!.frameSeq, 7);
      assert.equal(persisted[0]!.sessionId, "sess-perm");
      assert.equal(persisted[0]!.clientMessageId, "m-mtmqd5ng-bw-053y");
      assert.equal(persisted[0]!.sessionKey, "agent:main:webchat:dm:sess-perm");
      assert.equal(persisted[0]!.agentContainerId, 79);
      assert.equal(persisted[0]!.payload, prompt, "byte-exact payload, no rewrite");
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("permission authority rejection behind a busy queue never surfaces as unhandledRejection", async () => {
    // INC-20260810-LIVE-FRAME-SEQUENCE-RESET follow-up. The permission
    // authority write used to start at frame receipt and was only ever
    // awaited inside the serial outbound persist queue task. While the queue
    // was busy committing an earlier frame, that await registered only after
    // the earlier work drained, so an immediately-rejected authority write
    // crossed a microtask checkpoint with zero handlers → process-level
    // unhandledRejection (fatal under --unhandled-rejections=strict). The
    // write must start inside the queue task so the failure lands in the
    // queue catch → onFailure → poison + close(1011), same as any other
    // persistence failure.
    const persisted: Array<Parameters<NonNullable<UserChatBridgeDeps["persistOutboundFrame"]>>[0]> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const portRef = { value: 0 };
    // pgPool must be set or the bridge never attempts the durable permission
    // authority write; codex billing deps are all-or-none, so stub the trio.
    // persistPermissionAuthority is a module-level import (not dep-injected),
    // so the immediate rejection is produced through the pool's query.
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.value, containerId: 84 }),
      persistOutboundFrame: async (input) => {
        persisted.push(input);
        if (input.frameSeq === 1) await firstGate;
      },
      pgPool: {
        query: async (sql: unknown) => {
          const text = typeof sql === "string"
            ? sql
            : String((sql as { text?: unknown })?.text ?? "");
          if (/INSERT INTO turn_permission_requests/.test(text)) {
            throw new Error("permission authority db unavailable");
          }
          if (/SELECT status FROM users WHERE id/.test(text)) {
            return { rows: [{ status: "active" }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
      } as UserChatBridgeDeps["pgPool"],
      preCheckRedis: {
        async atomicReserve() { return { ok: true as const, locked: 0n, needed: 0n }; },
        async releaseReservation() { return true; },
      } as UserChatBridgeDeps["preCheckRedis"],
      pricing: { get() { return null; } } as unknown as UserChatBridgeDeps["pricing"],
    });
    portRef.value = rig.containerPort;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const containerOpen = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("708"));
      await new Promise<void>((resolve) => ws.once("open", resolve));
      const containerWs = await containerOpen;
      const business: Record<string, unknown>[] = [];
      ws.on("message", (data) => {
        try {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>;
          if (typeof frame.type === "string" && !frame.type.startsWith("sys.")) business.push(frame);
        } catch { /* irrelevant */ }
      });
      let closed: { code: number; reason: string } | null = null;
      ws.once("close", (code, reason) => {
        closed = { code, reason: reason.toString("utf8") };
      });
      const first = JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:sess-perm-reject",
        frameSeq: 1,
        peer: { id: "sess-perm-reject", kind: "dm" },
        clientMessageId: "cm-perm-reject",
        blocks: [{ kind: "text", text: "one" }],
      });
      const prompt = JSON.stringify({
        type: "outbound.permission_request",
        sessionKey: "agent:main:webchat:dm:sess-perm-reject",
        channel: "webchat",
        peer: { id: "sess-perm-reject", kind: "dm" },
        clientMessageId: "cm-perm-reject",
        requestId: "req-perm-reject-1",
        toolName: "ExitPlanMode",
        toolUseId: "toolu_perm_reject",
        inputPreview: "{}",
        inputJson: {},
        expiresAt: Date.now() + 60_000,
        ts: Date.now(),
        frameSeq: 2,
      });
      containerWs.send(first);
      containerWs.send(prompt);
      // Once pong arrives both frames have reached the bridge. Leave one
      // event loop turn for an unhandled rejection while frame 1 is gated.
      let received = false;
      containerWs.once("pong", () => { received = true; });
      containerWs.ping();
      await waitFor(() => received && persisted.length >= 1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(unhandled.length, 0, "no unhandledRejection while the queue is busy");
      assert.deepEqual(persisted.map((input) => input.frameSeq), [1]);
      assert.equal(business.length, 0);

      releaseFirst();
      await waitFor(() => closed !== null);
      assert.equal(closed!.code, CLOSE_BRIDGE.INTERNAL);
      assert.match(closed!.reason, /output persistence unavailable/);
      // The permission frame never became durable or browser-visible; its
      // authority failure poisoned the namespace via the standard onFailure.
      assert.deepEqual(persisted.map((input) => input.frameSeq), [1]);
      assert.deepEqual(business.map((frame) => frame.frameSeq), [1]);
      assert.equal(unhandled.length, 0, "failure adopted by the queue catch, not the process");
      await waitClose(ws);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await stopRig(rig);
    }
  });

  test("a failed commit is never shown and the exact container replay can heal it", async () => {
    let attempts = 0;
    const portRef = { value: 0 };
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.value, containerId: 78 }),
      persistOutboundFrame: async () => {
        attempts++;
        if (attempts === 1) throw new Error("db unavailable");
      },
    });
    portRef.value = rig.containerPort;
    const frame = JSON.stringify({
      type: "outbound.message",
      sessionKey: "agent:main:webchat:dm:sess-replay-heal",
      frameSeq: 9,
      peer: { id: "sess-replay-heal", kind: "dm" },
      clientMessageId: "cm-replay-heal",
      blocks: [{ kind: "text", text: "kept" }],
    });
    try {
      const firstContainerOpen = waitNextContainerSocket(rig);
      const ws1 = openClient(rig.gatewayPort, await makeJwt("702"));
      await new Promise<void>((resolve) => ws1.once("open", resolve));
      const firstContainer = await firstContainerOpen;
      const firstBusiness: Record<string, unknown>[] = [];
      ws1.on("message", (data) => {
        try {
          const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
          if (typeof parsed.type === "string" && !parsed.type.startsWith("sys.")) firstBusiness.push(parsed);
        } catch { /* irrelevant */ }
      });
      const firstClose = waitClose(ws1);
      firstContainer.send(frame);
      assert.equal((await firstClose).code, CLOSE_BRIDGE.INTERNAL);
      assert.deepEqual(firstBusiness, []);

      const secondContainerOpen = waitNextContainerSocket(rig);
      const ws2 = openClient(rig.gatewayPort, await makeJwt("702"));
      await new Promise<void>((resolve) => ws2.once("open", resolve));
      const secondContainer = await secondContainerOpen;
      const frames = frameCollector(ws2);
      secondContainer.send(frame);
      const visible = await nextBusinessFrame(frames);
      assert.equal(visible.frameSeq, 9);
      assert.equal(attempts, 2);
      ws2.close();
      await waitClose(ws2);
    } finally {
      await stopRig(rig);
    }
  });

  test("a reconnect can advance past a failed sequence after the old bridge detaches", async () => {
    let attempts = 0;
    const portRef = { value: 0 };
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.value, containerId: 82 }),
      persistOutboundFrame: async () => {
        attempts++;
        if (attempts === 1) throw new Error("db unavailable");
      },
    });
    portRef.value = rig.containerPort;
    const frame = (frameSeq: number): string => JSON.stringify({
      type: "outbound.message",
      sessionKey: "agent:main:webchat:dm:sess-reconnect-advance",
      frameSeq,
      peer: { id: "sess-reconnect-advance", kind: "dm" },
      clientMessageId: "cm-reconnect-advance",
      blocks: [{ kind: "text", text: `frame ${frameSeq}` }],
    });
    try {
      const firstContainerOpen = waitNextContainerSocket(rig);
      const ws1 = openClient(rig.gatewayPort, await makeJwt("706"));
      await new Promise<void>((resolve) => ws1.once("open", resolve));
      const firstContainer = await firstContainerOpen;
      const firstClose = waitClose(ws1);
      firstContainer.send(frame(9));
      assert.equal((await firstClose).code, CLOSE_BRIDGE.INTERNAL);
      await waitFor(() => firstContainer.readyState === WebSocket.CLOSED);

      const secondContainerOpen = waitNextContainerSocket(rig);
      const ws2 = openClient(rig.gatewayPort, await makeJwt("706"));
      await new Promise<void>((resolve) => ws2.once("open", resolve));
      const secondContainer = await secondContainerOpen;
      const frames = frameCollector(ws2);
      secondContainer.send(frame(10));
      const visible = await nextBusinessFrame(frames);
      assert.equal(visible.frameSeq, 10);
      assert.equal(attempts, 2);
      ws2.close();
      await waitClose(ws2);
    } finally {
      await stopRig(rig);
    }
  });

  test("hello counts an attached tab before its first outbound frame", async () => {
    let attempts = 0;
    const sessionId = "sess-hello-consumer";
    const sessionKey = `agent:main:webchat:dm:${sessionId}`;
    const portRef = { value: 0 };
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.value, containerId: 83 }),
      persistOutboundFrame: async (input) => {
        attempts++;
        if (input.frameSeq === 9) throw new Error("db unavailable");
      },
    });
    portRef.value = rig.containerPort;
    const hello = JSON.stringify({
      type: "inbound.hello",
      peers: [{ peerId: sessionId, agentId: "main", lastFrameSeq: 0 }],
    });
    const frame = (frameSeq: number): string => JSON.stringify({
      type: "outbound.message",
      sessionKey,
      frameSeq,
      peer: { id: sessionId, kind: "dm" },
      clientMessageId: "cm-hello-consumer",
      blocks: [{ kind: "text", text: `frame ${frameSeq}` }],
    });
    try {
      const firstContainerOpen = waitNextContainerSocket(rig);
      const ws1 = openClient(rig.gatewayPort, await makeJwt("707"));
      await new Promise<void>((resolve) => ws1.once("open", resolve));
      const firstContainer = await firstContainerOpen;

      const secondContainerOpen = waitNextContainerSocket(rig);
      const ws2 = openClient(rig.gatewayPort, await makeJwt("707"));
      await new Promise<void>((resolve) => ws2.once("open", resolve));
      const secondContainer = await secondContainerOpen;

      ws1.send(hello);
      ws2.send(hello);
      await waitFor(() => rig.containerSeen.filter(({ data }) => data.toString() === hello).length === 2);

      const firstClose = waitClose(ws1);
      firstContainer.send(frame(9));
      assert.equal((await firstClose).code, CLOSE_BRIDGE.INTERNAL);
      assert.equal(attempts, 1);

      const secondClose = waitClose(ws2);
      secondContainer.send(frame(10));
      assert.equal((await secondClose).code, CLOSE_BRIDGE.INTERNAL);
      assert.equal(attempts, 1, "the later frame must stay blocked while tab two remains attached");
      await waitFor(() => secondContainer.readyState === WebSocket.CLOSED);

      const thirdContainerOpen = waitNextContainerSocket(rig);
      const ws3 = openClient(rig.gatewayPort, await makeJwt("707"));
      await new Promise<void>((resolve) => ws3.once("open", resolve));
      const thirdContainer = await thirdContainerOpen;
      const frames = frameCollector(ws3);
      ws3.send(hello);
      thirdContainer.send(frame(10));
      const visible = await nextBusinessFrame(frames);
      assert.equal(visible.frameSeq, 10);
      assert.equal(attempts, 2);
      ws3.close();
      await waitClose(ws3);
    } finally {
      await stopRig(rig);
    }
  });
});

// ------- end-to-end:超大帧 -----------------------------------------------

describe("userChatBridge — container frame too big", () => {
  let rig: TestRig;
  before(async () => { rig = await startRig({ maxFrameBytes: 1024 }); });
  after(async () => { await stopRig(rig); });

  test("容器返一个 > maxFrameBytes 的帧 → 容器侧 maxPayload 护栏 → close(1011)", async () => {
    const token = await makeJwt("210");
    const cP = waitNextContainerSocket(rig);
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await cP;

    const closeP = waitClose(ws);
    // 现行语义:容器→bridge 的超大帧由 ws lib maxPayload(createContainerSocket 传入
    // maxFrameBytes)在协议层拦截 → containerWs 'error' → 容器侧异常路径,user 收
    // ERR_CONTAINER + close(INTERNAL 1011)。旧的 onContainerMessage 显式 1009 预检
    // 已被 maxPayload 护栏取代(1009 仅保留在 user→container 入站帧检查)。
    containerWs.send(Buffer.alloc(2048, 0x42), { binary: true });
    const close = await closeP;
    assert.equal(close.code, CLOSE_BRIDGE.INTERNAL);
  });
});

// ------- end-to-end:每用户并发上限 ---------------------------------------

describe("userChatBridge — per-user concurrency", () => {
  let rig: TestRig;
  before(async () => { rig = await startRig({ maxPerUser: 2 }); });
  after(async () => { await stopRig(rig); });

  test("同 uid 第 3 个连接 → 第 1 个被踢", async () => {
    const token = await makeJwt("300");

    const c1 = waitNextContainerSocket(rig);
    const ws1 = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws1.once("open", () => r()));
    await c1;

    const c2 = waitNextContainerSocket(rig);
    const ws2 = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws2.once("open", () => r()));
    await c2;

    const ws1Closed = waitClose(ws1);
    // 契约:kick 只走 close code(4505),不发 turn 级 error 帧(不进会话正文)。
    const ws1ErrorFrames: string[] = [];
    ws1.on("message", (data) => {
      const s = typeof data === "string" ? data : data.toString();
      try {
        if (JSON.parse(s)?.type === "error") ws1ErrorFrames.push(s);
      } catch { /* 非 JSON 帧忽略 */ }
    });

    const c3 = waitNextContainerSocket(rig);
    const ws3 = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws3.once("open", () => r()));
    await c3;

    const close1 = await ws1Closed;
    assert.equal(close1.code, CLOSE_BRIDGE.TOO_MANY_CONNECTIONS,
      "ws1 应该被 kick(收 4505,连接数超限语义)");
    assert.equal(close1.reason, "too_many_connections");
    assert.deepEqual(ws1ErrorFrames, [], "kick 不应发 turn 级 error 帧");
    assert.notEqual(ws2.readyState, WebSocket.CLOSED);
    assert.notEqual(ws3.readyState, WebSocket.CLOSED);

    ws2.close();
    ws3.close();
    await waitClose(ws2);
    await waitClose(ws3);
  });
});

// ------- shutdown ---------------------------------------------------------

describe("userChatBridge — shutdown", () => {
  test("shutdown 关掉所有活跃连接:4509 瞬态语义,无 error 帧(部署不打扰用户)", async () => {
    const rig = await startRig();
    const token = await makeJwt("400");
    const cP = waitNextContainerSocket(rig);
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    await cP;

    // 契约:发版/重启只走 close code(4509 SERVER_RESTART),不发 turn 级 error 帧——
    // 前端据此静默自动重连+resume 续传,会话正文零痕迹(历史上曾误用 error 帧+4505,
    // 每次部署=全线会话钉"连接已断开"红卡+误报连接数超限)。
    const errorFrames: string[] = [];
    ws.on("message", (data) => {
      const s = typeof data === "string" ? data : data.toString();
      try {
        if (JSON.parse(s)?.type === "error") errorFrames.push(s);
      } catch { /* 非 JSON 帧忽略 */ }
    });

    const closeP = waitClose(ws);
    await rig.bridge.shutdown();
    const close = await closeP;
    assert.equal(close.code, CLOSE_BRIDGE.SERVER_RESTART);
    assert.equal(close.reason, "server_restart");
    assert.deepEqual(errorFrames, [], "shutdown 不应发 turn 级 error 帧");

    await new Promise<void>((r) => rig.containerWss.close(() => r()));
    await new Promise<void>((r) => rig.gateway.close(() => r()));
  });
});

// ------- handleUpgrade 路径不匹配 ----------------------------------------

describe("userChatBridge — upgrade path mismatch", () => {
  test("非 /ws/user-chat-bridge 路径返 false(交回 gateway)", async () => {
    const rig = await startRig();
    // 直接构造 fake req,验证 handleUpgrade 返回值
    const req = { url: "/ws/agent" } as unknown as http.IncomingMessage;
    const sock = { destroyed: false, end: () => {}, destroy: () => {} } as unknown as
      Parameters<typeof rig.bridge.handleUpgrade>[1];
    const head = Buffer.alloc(0);
    const handled = rig.bridge.handleUpgrade(req, sock, head);
    assert.equal(handled, false);
    await stopRig(rig);
  });
});

// ------- PR1:client→container 帧 debounced markContainerActivity -----------
//
// 防 idle sweep 误杀长 WS:bridge 在每帧 client→container 时刷 last_ws_activity,
// 但 60s 内只刷一次。container→user 帧不算(防容器 chatty 输出把 idle 假装活跃)。
// resolve 返 containerId === undefined → 整层逻辑跳过(测试/单测 mock 路径)。

describe("userChatBridge — markContainerActivity (PR1 idle hibernate 前置)", () => {
  test("30 条 client→container 帧 60s 内最多调 1 次 markActivity", async () => {
    const seen: number[] = [];
    // 注:startRig 内部用 `rig.resolveImpl` 闭包,但返回值是新对象——
    // 在 startRig 之后修改返回值的 resolveImpl 不会改 bridge 里的 closure。
    // 用 ref 对象延迟读 containerPort,并通过 opts.resolve 一次性传进去。
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 42,
      }),
      markContainerActivity: (cid) => { seen.push(cid); },
    });
    portRef.p = rig.containerPort;

    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("500");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    await containerOpenP;

    // 30 条文本帧 — 同步 send(测试单进程,Date.now() 不会跨过 60s)
    for (let i = 0; i < 30; i++) {
      ws.send(JSON.stringify({ type: "frame", n: i }));
    }
    await waitFor(() => rig.containerSeen.length >= 30);

    assert.equal(seen.length, 1, `期待 debounce 后 == 1 次,实际 ${seen.length}`);
    assert.equal(seen[0], 42, "containerId 应被透传给 markActivity");

    ws.close();
    await waitClose(ws);
    await stopRig(rig);
  });

  test("container→user 帧不刷活动", async () => {
    const seen: number[] = [];
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 99,
      }),
      markContainerActivity: (cid) => { seen.push(cid); },
    });
    portRef.p = rig.containerPort;

    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("501");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    // 容器主动 send 10 条 → user
    const recvCount = new Promise<void>((resolve) => {
      let n = 0;
      ws.on("message", () => {
        n += 1;
        if (n >= 10) resolve();
      });
    });
    for (let i = 0; i < 10; i++) {
      containerWs.send(JSON.stringify({ type: "delta", i }));
    }
    await recvCount;

    assert.equal(seen.length, 0,
      "container→user 流量不应触发 markActivity(否则 chatty 容器假装 idle 用户活跃)");

    ws.close();
    await waitClose(ws);
    await stopRig(rig);
  });

  test("resolve 返 containerId === undefined → 不调 markActivity", async () => {
    const seen: number[] = [];
    const rig = await startRig({
      markContainerActivity: (cid) => { seen.push(cid); },
    });
    // 默认 resolve 不带 containerId — 验证降级路径

    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("502");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    await containerOpenP;

    for (let i = 0; i < 5; i++) {
      ws.send(JSON.stringify({ ping: i }));
    }
    await waitFor(() => rig.containerSeen.length >= 5);

    assert.equal(seen.length, 0,
      "containerId undefined 时整层逻辑应跳过(向后兼容旧 resolve)");

    ws.close();
    await waitClose(ws);
    await stopRig(rig);
  });

  test("markActivity throw → bridge 不挂(异常 swallow)", async () => {
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 7,
      }),
      markContainerActivity: () => { throw new Error("simulated db down"); },
    });
    portRef.p = rig.containerPort;

    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("503");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    // send 一帧触发 markActivity throw — bridge 应继续工作
    const seenP = new Promise<{ data: Buffer | string; isBinary: boolean }>((r) => {
      containerWs.once("message", (data, isBinary) => {
        const buf = typeof data === "string" ? data
          : Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
        r({ data: buf, isBinary });
      });
    });
    ws.send(JSON.stringify({ type: "hi" }));
    const got = await seenP;
    const txt = typeof got.data === "string" ? got.data : got.data.toString("utf8");
    assert.deepEqual(JSON.parse(txt), { type: "hi" },
      "markActivity throw 后 bridge 应仍能透传帧");

    ws.close();
    await waitClose(ws);
    await stopRig(rig);
  });

  test("桥接连着但用户一直没发帧时,会按周期刷 last_ws_activity", async () => {
    const seen: number[] = [];
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 77,
      }),
      markContainerActivity: (cid) => { seen.push(cid); },
      activityKeepaliveIntervalMs: 80,
      heartbeatIntervalMs: 0,
    });
    portRef.p = rig.containerPort;

    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("504");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    await containerOpenP;

    // 不发任何用户帧;keepalive 80ms 后应刷一次(与 60s 帧 debounce 共用窗口,短测只见 1 次)
    await waitFor(() => seen.length >= 1, 1500);
    assert.equal(seen[0], 77, "keepalive 应透传 containerId");
    assert.ok(seen.length >= 1, "开着的桥在无用户帧时也必须刷 last_ws_activity");

    ws.close();
    await waitClose(ws);
    await stopRig(rig);
  });

  test("桥关闭后 keepalive 定时器被清掉、不再刷", async () => {
    const seen: number[] = [];
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 78,
      }),
      markContainerActivity: (cid) => { seen.push(cid); },
      activityKeepaliveIntervalMs: 80,
      heartbeatIntervalMs: 0,
    });
    portRef.p = rig.containerPort;

    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("505");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    await containerOpenP;

    await waitFor(() => seen.length >= 1, 1500);
    ws.close();
    await waitClose(ws);
    await new Promise<void>((r) => setTimeout(r, 50));
    const afterClose = seen.length;
    await new Promise<void>((r) => setTimeout(r, 350));
    assert.equal(seen.length, afterClose,
      `桥关闭后不应再刷 last_ws_activity(关闭前 ${afterClose},之后 ${seen.length})`);

    await stopRig(rig);
  });
});

// ------- regression:跨 host tunnel 路由 ----------------------------------
// 历史 bug(2026-04-26):endpoint 返回 tunnel 字段时,bridge 仍用默认
// `new WebSocket(\`ws://${host}:${port}/ws\`)` 直接拨远端 docker bridge IP
// → EHOSTUNREACH → 用户 ws 4503 重连风暴。修复后 bridge 必须走 tunnelFactory,
// 绝不 dial endpoint.host。

describe("userChatBridge — tunnel routing (regression)", () => {
  test("endpoint.tunnel set → 调 tunnelFactory,不 dial endpoint.host", async () => {
    // mock 容器 ws server(只为给 tunnelFactory 返回一个真 ws)
    const containerWss = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => containerWss.once("listening", () => r()));
    const containerPort = (containerWss.address() as { port: number }).port;
    const containerSeen: Array<{ data: string | Buffer; isBinary: boolean }> = [];
    containerWss.on("connection", (ws) => {
      ws.on("message", (data, isBinary) => {
        const buf = typeof data === "string" ? data
          : Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
        containerSeen.push({ data: buf, isBinary });
      });
    });

    let directDialed = false;
    const tunnelCalls: Array<{
      hostId: string; containerInternalId: string; port: number;
      // S12e CG4:bridge 应把 connId(server-side randomUUID)透传到 tunnel 工厂的
      // 第 4 形参,用于 outgoing WS upgrade 的 X-Connection-Trace-Id 头。
      connectionTraceId: string;
    }> = [];

    const fakeNodeAgent = {
      hostId: "host-remote",
      host: "10.0.0.42",      // 远端,实际不会被 dial(tunnelFactory 内部 mock)
      agentPort: 9443,
      expectedFingerprint: null,
      psk: null,
    };

    const bridge = createUserChatBridge({
      jwtSecret: JWT_SECRET,
      resolveContainerEndpoint: async () => ({
        // host/port 是远端 docker bridge — 若 bridge 错误地直连这里就 EHOSTUNREACH;
        // tunnelFactory 路径下应该被忽略
        host: "172.30.99.99",
        port: 18789,
        containerId: 1,
        tunnel: {
          hostId: "host-remote",
          containerInternalId: "deadbeef" + "0".repeat(56),
          nodeAgent: fakeNodeAgent,
        },
      }),
      // direct 工厂:若被调到就标记 + dial 一个不存在的端口 → 测试断言 directDialed === false
      createContainerSocket: (host, port, _signal) => {
        directDialed = true;
        // 返回一个不会 connect 的 ws,避免污染 mock 容器
        return new WebSocket(`ws://127.0.0.1:1/__should-not-be-called__`);
      },
      // tunnel 工厂:实际就连本地 mock 容器 ws,把 hostId/cid/port/connectionTraceId 记下来给断言
      createTunnelContainerSocket: async (tunnel, port, _signal, connectionTraceId) => {
        tunnelCalls.push({
          hostId: tunnel.hostId,
          containerInternalId: tunnel.containerInternalId,
          port,
          connectionTraceId,
        });
        return new WebSocket(`ws://127.0.0.1:${containerPort}/ws`);
      },
      containerConnectTimeoutMs: 1500,
    });

    const gateway = http.createServer((_, res) => res.end());
    gateway.on("upgrade", (req, socket, head) => {
      if (!bridge.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
    const gatewayPort = (gateway.address() as { port: number }).port;

    try {
      const token = await makeJwt("777");
      const ws = openClient(gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));

      // 等容器 ws 真连上(说明 tunnel 工厂返回的 ws 确实在跑)
      await waitFor(() => containerWss.clients.size > 0, CONTAINER_CONNECT_WAIT_MS);
      // 发一帧验证整条链通
      ws.send(JSON.stringify({ type: "ping" }));
      // 等 mock 容器收到
      await waitFor(() => containerSeen.length > 0, 1500);

      assert.equal(directDialed, false,
        "tunnel endpoint 时绝不能调 createContainerSocket(直连远端 docker bridge IP 必 EHOSTUNREACH)");
      assert.equal(tunnelCalls.length, 1, "tunnel 工厂应被调一次");
      assert.equal(tunnelCalls[0]!.hostId, "host-remote");
      assert.equal(tunnelCalls[0]!.port, 18789);
      assert.ok(tunnelCalls[0]!.containerInternalId.startsWith("deadbeef"));
      // S12e CG4:bridge 必须把 connId(randomUUID)透传到 tunnel 工厂第 4 形参,
      // 用于 outgoing tunnel WS upgrade 的 X-Connection-Trace-Id 头。本断言只校验
      // 格式(36-char UUID),具体值由 bridge 内部生成,不需要测试可预测。
      assert.match(
        tunnelCalls[0]!.connectionTraceId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        "connectionTraceId 应是 36-char UUID(randomUUID),用作 connection-level trace",
      );
      assert.equal(containerSeen.length, 1, "用户帧应通过 tunnel 工厂的 ws 传到容器");

      ws.close();
      await waitClose(ws);
    } finally {
      await bridge.shutdown();
      await new Promise<void>((r) => containerWss.close(() => r()));
      await new Promise<void>((r) => gateway.close(() => r()));
    }
  });

  test("endpoint.tunnel set 但 createTunnelContainerSocket 未注入 → close(1011)", async () => {
    const fakeNodeAgent = {
      hostId: "host-remote",
      host: "10.0.0.42",
      agentPort: 9443,
      expectedFingerprint: null,
      psk: null,
    };

    const bridge = createUserChatBridge({
      jwtSecret: JWT_SECRET,
      resolveContainerEndpoint: async () => ({
        host: "172.30.99.99",
        port: 18789,
        tunnel: {
          hostId: "host-remote",
          containerInternalId: "abc123",
          nodeAgent: fakeNodeAgent,
        },
      }),
      // 故意不注入 createTunnelContainerSocket
      containerConnectTimeoutMs: 1500,
    });

    const gateway = http.createServer((_, res) => res.end());
    gateway.on("upgrade", (req, socket, head) => {
      if (!bridge.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
    const gatewayPort = (gateway.address() as { port: number }).port;

    try {
      const token = await makeJwt("888");
      const ws = openClient(gatewayPort, token);
      const closed = await waitClose(ws);
      assert.equal(closed.code, CLOSE_BRIDGE.INTERNAL,
        "tunnel endpoint 但工厂未注入 → close(1011) — 不能默默 fall back 到直连");
    } finally {
      await bridge.shutdown();
      await new Promise<void>((r) => gateway.close(() => r()));
    }
  });
});

// ------- 0049 模型授权(plan v3 review v1/v2 follow-up)----------------------

describe("userChatBridge — model authorization", () => {
  test("inbound.message 带 model 且未授权 → 精确拒帧且保持连接,避免重连重放", async () => {
    const allowed = new Set<string>(["claude-opus-4-7"]); // gpt-5.6-sol 不在
    const rig = await startRig({
      loadAllowedModelChecker: async () => (id: string) => allowed.has(id),
    });
    try {
      const token = await makeJwt("200");
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));

      const fc = frameCollector(ws);
      ws.send(JSON.stringify({
        type: "inbound.message",
        peer: { id: "model-policy-peer", kind: "dm" },
        clientMessageId: "model-policy-message",
        model: "gpt-5.6-sol",
      }));
      const err = await nextBusinessFrame(fc);
      assert.equal(err.code, "UNAUTHORIZED_MODEL");
      assert.deepEqual(err.peer, { id: "model-policy-peer", kind: "dm" });
      assert.equal(err.clientMessageId, "model-policy-message");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(ws.readyState, WebSocket.OPEN, "turn 级策略拒绝不能关闭用户整条 WS");
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });

  // (v5 ccb-only:agentId='codex' 隐含 gpt-5.6-sol 的 authz 用例已随 codex agent +
  //  AGENT_AUTHZ_IMPLIED_MODEL codex 条目一并移除。)

  test("inbound.message 带公开 model 且授权 → 透传到容器", async () => {
    // 普通已授权模型帧路径应原样透传(Claude 官方模型已下线,这里用公开的 glm-5.2 验证)。
    const allowed = new Set<string>(["glm-5.2"]);
    const rig = await startRig({
      loadAllowedModelChecker: async () => (id: string) => allowed.has(id),
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const token = await makeJwt("202");
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const containerWs = await containerOpenP;

      const seenP = new Promise<{ data: Buffer | string; isBinary: boolean }>((r) => {
        containerWs.once("message", (data, isBinary) => {
          const buf = typeof data === "string" ? data
            : Buffer.isBuffer(data) ? data
              : Buffer.concat(data as Buffer[]);
          r({ data: buf, isBinary });
        });
      });

      ws.send(JSON.stringify({
        type: "inbound.message",
        model: "glm-5.2",
        clientMessageId: "m-user-exact",
      }));
      const got = await seenP;
      const text = typeof got.data === "string" ? got.data : got.data.toString("utf8");
      // CG2a:inbound.message 现在会被 master 注入 traceId(32-hex)— 验类型 + model 透传 +
      // traceId 存在,但不绑定具体值(每 turn 随机)。
      const forwarded = JSON.parse(text) as Record<string, unknown>;
      assert.equal(forwarded.type, "inbound.message");
      assert.equal(forwarded.model, "glm-5.2");
      assert.equal(forwarded.clientMessageId, "m-user-exact");
      assert.match(forwarded.traceId as string, /^[a-f0-9]{32}$/);

      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("inbound.message 会附带 master 权威历史给容器用于跨 provider 上下文", async () => {
    const allowed = new Set<string>(["gpt-5.6-sol"]);
    const rig = await startRig({
      loadAllowedModelChecker: async () => (id: string) => allowed.has(id),
      loadMasterSessionMessages: async (uid, sessionId, context) => {
        assert.equal(uid, 204n);
        assert.equal(sessionId, "sess-history");
        assert.deepEqual(context, {
          contextWindow: null,
          engine: "codex",
          currentUserText: "我刚才问了什么？",
        });
        return [
          { id: "u-old", role: "user", text: "之前问了什么项目", ts: 1 },
          { id: "srv-sess-history-main-t1", role: "assistant", text: "DeepSeek 的回答", ts: 2 },
          { id: "think", role: "thinking", text: "不要透传" },
        ];
      },
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const token = await makeJwt("204");
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const containerWs = await containerOpenP;

      const seenP = new Promise<Buffer | string>((r) => {
        containerWs.once("message", (d) => {
          r(typeof d === "string" ? d : Buffer.isBuffer(d) ? d : Buffer.concat(d as Buffer[]));
        });
      });
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-history", kind: "dm" },
        content: { text: "我刚才问了什么？" },
        model: "gpt-5.6-sol",
      }));
      const got = await seenP;
      const forwarded = JSON.parse(
        typeof got === "string" ? got : got.toString("utf8"),
      ) as Record<string, unknown>;
      assert.match(forwarded.traceId as string, /^[a-f0-9]{32}$/);
      assert.deepEqual(forwarded._masterHistoricalMessages, [
        { id: "u-old", role: "user", text: "之前问了什么项目", ts: 1 },
        { id: "srv-sess-history-main-t1", role: "assistant", text: "DeepSeek 的回答", ts: 2 },
      ]);

      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("GoalState PG read failure rejects the turn before container execution", async () => {
    const rig = await startRig({
      loadGoalState: async () => {
        throw new Error("goal pg unavailable");
      },
    });
    try {
      const token = await makeJwt("208");
      const ws = openClient(rig.gatewayPort, token);
      const frames = frameCollector(ws);
      await new Promise<void>((r) => ws.once("open", () => r()));
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-goal-read-failure", kind: "dm" },
        content: { text: "must not execute without goal authority" },
      }));

      const error = await nextBusinessFrame(frames);
      assert.equal(error.code, "GOAL_STATE_UNAVAILABLE");
      assert.deepEqual(error.peer, { id: "sess-goal-read-failure", kind: "dm" });
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assert.equal(
        rig.containerSeen.some(({ data }) => {
          const text = typeof data === "string" ? data : data.toString("utf8");
          return text.includes("must not execute without goal authority");
        }),
        false,
      );
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("retired goals reject legacy controls and reset a warm engine on the next ordinary message", async () => {
    const rig = await startRig({ loadGoalState: null });
    try {
      const ws = openClient(rig.gatewayPort, await makeJwt("209"));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      const target = { channel: "webchat", peer: { id: "sess-retired", kind: "dm" } };
      ws.send(JSON.stringify({ ...target, type: "inbound.control.goal", action: "set", objective: "legacy-objective" }));
      ws.send(JSON.stringify({
        ...target, type: "inbound.message", _goalState: { objective: "legacy-objective" },
        content: { text: "ordinary-message" },
      }));
      const received = () => rig.containerSeen.map(({ data }) => data.toString());
      await waitFor(() => received().some(text => text.includes("ordinary-message")));
      assert.equal(received().some(text => text.includes("legacy-objective")), false);
      assert.equal(JSON.parse(received().find(text => text.includes("ordinary-message"))!)._goalState, null);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("GoalState NOT_FOUND (fresh session without row) proceeds with null goal instead of rejecting", async () => {
    // 2026-07-17 生产实证:纯 WS 新会话(无 client_sessions 行)被 goal 加载的
    // NOT_FOUND 当作瞬态失败整轮拒掉。NOT_FOUND 是确定性答案(行不存在 →
    // 必然无 goal),必须放行并以 _goalState=null 进容器。
    const rig = await startRig({
      loadGoalState: async () => {
        throw new GoalStateError("NOT_FOUND", "session not found");
      },
    });
    try {
      const token = await makeJwt("209");
      const ws = openClient(rig.gatewayPort, token);
      const frames = frameCollector(ws);
      await new Promise<void>((r) => ws.once("open", () => r()));
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-goal-not-found", kind: "dm" },
        content: { text: "fresh session must reach container" },
      }));

      await waitFor(() =>
        rig.containerSeen.some(({ data }) => {
          const text = typeof data === "string" ? data : data.toString("utf8");
          return text.includes("fresh session must reach container");
        }),
      );
      const forwardedRaw = rig.containerSeen
        .map(({ data }) => (typeof data === "string" ? data : data.toString("utf8")))
        .find((text) => text.includes("fresh session must reach container"));
      assert.ok(forwardedRaw, "inbound must be forwarded to container");
      const forwarded = JSON.parse(forwardedRaw);
      assert.equal(forwarded._goalState, null);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("authoritative user row is persisted before history load and current logical turn is excluded", async () => {
    const order: string[] = [];
    const persisted: Array<Parameters<NonNullable<UserChatBridgeDeps["persistMasterUserMessage"]>>> = [];
    const historyCalls: Array<{
      args: Parameters<NonNullable<UserChatBridgeDeps["loadMasterSessionMessages"]>>;
      orderAtCall: string[];
    }> = [];
    const replyTo = {
      messageId: "a-old",
      role: "assistant" as const,
      text: "older answer",
    };
    const rig = await startRig({
      persistMasterUserMessage: async (uid, sessionId, message) => {
        persisted.push([uid, sessionId, structuredClone(message)]);
        order.push("persist");
        return { applied: true };
      },
      loadMasterSessionMessages: async (_uid, _sessionId, options) => {
        historyCalls.push({ args: [_uid, _sessionId, structuredClone(options)], orderAtCall: [...order] });
        order.push("history");
        return [
          { id: "u-old", role: "user", text: "older question", ts: 1 },
          { id: "a-old", role: "assistant", text: "older answer", status: "completed", ts: 2 },
          { id: "m-current-turn", role: "user", text: "continue safely", ts: 3 },
          { id: "a-failed", role: "assistant", text: "old failed projection", _clientMessageId: "m-current-turn", status: "crashed", ts: 4 },
        ];
      },
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("205"));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      await containerOpenP;
      const seenBefore = rig.containerSeen.length;
      const browserFrames: Record<string, unknown>[] = [];
      ws.on("message", (data) => {
        try { browserFrames.push(JSON.parse(data.toString()) as Record<string, unknown>); } catch { /* ignore */ }
      });
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-persist-order", kind: "dm" },
        clientMessageId: "m-current-turn",
        model: "gpt-5.6-sol",
        effortLevel: "high",
        teamMode: true,
        content: {
          text: "continue safely\n[attachment text]",
          displayText: "continue safely",
          media: [
            { kind: "file", url: "/api/media/visible.txt" },
            { kind: "file", url: "/api/media/hidden.txt", hidden: true },
          ],
          replyTo,
        },
      }));
      // Mock callbacks must not assert: the bridge catches persistence failures.
      // Assert in this control flow before waiting for any container output.
      await waitFor(() => persisted.length === 1);
      const [uid, sessionId, message] = persisted[0]!;
      assert.equal(uid, 205n);
      assert.equal(sessionId, "sess-persist-order");
      assert.equal(message.id, "m-current-turn");
      assert.equal(message.text, "continue safely");
      assert.equal(message._modelText, "continue safely\n[attachment text]");
      assert.deepEqual(message._replyTo, replyTo);
      assert.deepEqual(message._media, [
        { kind: "file", url: "/api/media/visible.txt" },
      ]);
      assert.deepEqual(message._routing, {
        model: "gpt-5.6-sol",
        teamMode: true,
        swarmMode: false,
        effortLevel: "high",
      });
      await waitFor(() => historyCalls.length === 1);
      assert.deepEqual(historyCalls[0]!.orderAtCall, ["persist"]);
      assert.equal(
        historyCalls[0]!.args[2].currentUserText,
        formatMessageReplyPrompt("continue safely\n[attachment text]", replyTo),
      );
      const findForwarded = () => rig.containerSeen.slice(seenBefore)
        .map(({ data }) => JSON.parse(data.toString()) as Record<string, unknown>)
        .find((frame) => frame.clientMessageId === "m-current-turn");
      try {
        await waitFor(() => findForwarded() !== undefined, 5000);
      } catch (error) {
        throw new Error(`container never received the forwarded turn within 5s; browser frames=${JSON.stringify(browserFrames)}`, { cause: error });
      }
      const forwarded = findForwarded()!;
      assert.equal(forwarded.model, "gpt-5.6-sol");
      assert.deepEqual(order, ["persist", "history"]);
      assert.deepEqual(forwarded._masterHistoricalMessages, [
        { id: "u-old", role: "user", text: "older question", ts: 1 },
        { id: "a-old", role: "assistant", text: "older answer", status: "completed", ts: 2 },
      ]);
      assert.deepEqual((forwarded.content as { replyTo?: unknown }).replyTo, replyTo);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("teamMode without explicit model falls back to DEFAULT_CODEX_ENGINE_MODEL", async () => {
    const persisted: Array<Parameters<NonNullable<UserChatBridgeDeps["persistMasterUserMessage"]>>> = [];
    const rig = await startRig({
      persistMasterUserMessage: async (uid, sessionId, message) => {
        persisted.push([uid, sessionId, structuredClone(message)]);
        return { applied: true };
      },
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("206"));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      await containerOpenP;
      const seenBefore = rig.containerSeen.length;
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-team-fallback", kind: "dm" },
        clientMessageId: "m-team-fallback",
        teamMode: true,
        content: { text: "team fallback without explicit model" },
      }));
      await waitFor(() => persisted.length === 1);
      const [, , message] = persisted[0]!;
      assert.deepEqual(message._routing, {
        model: DEFAULT_CODEX_ENGINE_MODEL,
        teamMode: true,
        swarmMode: false,
        effortLevel: null,
      });
      const findForwarded = () => rig.containerSeen.slice(seenBefore)
        .map(({ data }) => JSON.parse(data.toString()) as Record<string, unknown>)
        .find((frame) => frame.clientMessageId === "m-team-fallback");
      await waitFor(() => findForwarded() !== undefined, 5000);
      assert.equal(findForwarded()!.model, DEFAULT_CODEX_ENGINE_MODEL);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("paired transport separates exact Stop, disconnect and binding revocation", async () => {
    const rig = await startRig();
    const peer = "im" + "a".repeat(28);
    const frames = () => rig.containerSeen.map(({ data }) => JSON.parse(data.toString()));
    try {
      for (const action of ["stop", "revoke", "disconnect"]) {
        const binding = new AbortController();
        const userStop = new AbortController();
        const pending: string[] = [];
        const message = "im-" + String(rig.containerSockets.length).repeat(32);
        const turn = rig.bridge.pairedTurn!({
          uid: 211n, agent: "main", model: DEFAULT_CODEX_ENGINE_MODEL, peer, message,
          text: "question", source: { platform: "wecom", group: false },
          current: async () => !binding.signal.aborted, signal: binding.signal,
          stopSignal: userStop.signal, onPending: (reason) => pending.push(reason),
        });
        await waitFor(() => frames().some(f => f.clientMessageId === message), 10000);
        const container = rig.containerSockets.at(-1)!;
        if (action === "stop") {
          userStop.abort();
          await waitFor(() => frames().some(f => f.type === "inbound.control.stop"), 5000);
          assert.deepEqual(frames().filter(f => f.type === "inbound.control.stop"), [{
            type: "inbound.control.stop", channel: "webchat", peer: { id: peer, kind: "dm" },
            controlId: "im-stop:211:" + message, clientMessageId: message,
          }]);
          container.send(JSON.stringify({
            type: "outbound.message", channel: "webchat", peer: { id: peer, kind: "dm" },
            clientMessageId: message, blocks: [], isFinal: true, meta: { interrupted: true },
          }));
          assert.match(await turn, /中断/);
        } else if (action === "revoke") {
          binding.abort();
          userStop.abort();
          assert.equal(await turn, "");
        } else {
          container.close();
          assert.match(await turn, /中断/);
        }
        await waitFor(() => container.readyState === WebSocket.CLOSED, 5000);
        assert.deepEqual(pending, action === "disconnect" ? ["disconnected"] : []);
        assert.equal(frames().filter(f => f.type === "inbound.control.stop").length, 1);
      }
      assert.equal(frames().filter(f => f.type === "inbound.permission_response").length, 0);
    } finally {
      await stopRig(rig);
    }
  });

  test("paired transport carries origin and delivers exactly one visible stream through loopback", async () => {
    const rig = await startRig({ channelStates: () => ({ wecom: "online", qq: "paused" }) });
    const controller = new AbortController();
    try {
      const previews: string[] = [];
      const peer = "im" + "a".repeat(28);
      const message = "im-" + "b".repeat(32);
      const turn = rig.bridge.pairedTurn!({
        uid: 211n, agent: "main", model: DEFAULT_CODEX_ENGINE_MODEL, peer, message,
        text: "question", source: { platform: "wecom", group: false },
        media: [{kind:"image",url:"/api/media/abc.png",mimeType:"image/png",filename:"截图.png"}],
        onPreview: text => previews.push(text),
        current: async () => !controller.signal.aborted, signal: controller.signal,
      });
      await waitFor(() => rig.containerSeen.some(({ data }) => data.toString().includes(message)), 10000);
      const request = rig.containerSeen.map(({ data }) => JSON.parse(data.toString()))
        .find(frame => frame.clientMessageId === message);
      assert.deepEqual(request.content.media, [{kind:"image",url:"/api/media/abc.png",mimeType:"image/png",filename:"截图.png"}]);
      assert.deepEqual(request._chatAppsContext, {
        platform: "wecom", group: false, states: { wecom: "online", qq: "paused" },
      });
      const container = rig.containerSockets[0]!;
      const send = (blocks: unknown[], isFinal = false) => container.send(JSON.stringify({
        type: "outbound.message", channel: "webchat", peer: { id: peer, kind: "dm" },
        sessionKey: "agent:main:webchat:dm:" + peer, clientMessageId: message, blocks, isFinal,
      }));
      send([{ kind: "thinking", text: "hidden" }, { kind: "text", text: "first" }]);
      await waitFor(() => previews.length > 0, 5000);
      assert.deepEqual(previews, ["first"]);
      send([{ kind: "text", text: " part" }]);
      send([], true);
      await waitFor(() => container.readyState === WebSocket.CLOSED, 5000);
      assert.equal(await turn, "first part");
      assert.deepEqual(previews, ["first", "first part"]);
    } finally {
      controller.abort();
      await stopRig(rig);
    }
  });

  test("personal chat snapshot uses the authenticated uid each turn and never rewrites stored text", async () => {
    let state: "online" | "paused" | undefined = "online";
    const stored: unknown[] = [];
    const rig = await startRig({
      channelStates: (uid) => uid === "211" && state ? { wechat: state } : undefined,
      persistMasterUserMessage: async (_uid, _id, message) => {
        stored.push(structuredClone(message));
        return { applied: true };
      },
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("211"));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      const container = await containerOpenP;
      for (state of ["online", "paused", undefined] as const) {
        const id = `m-snapshot-${stored.length}`;
        const forwarded = waitContainerMessage(rig, container);
        ws.send(JSON.stringify({
          type: "inbound.message", channel: "webchat", peer: { id: "snap", kind: "dm" },
          clientMessageId: id, idempotencyKey: `web:${id}:0`, content: { text: "hello" },
          _chatAppsContext: { group: true, platform: "feishu" },
        }));
        const frame = await forwarded;
        assert.deepEqual(frame._chatAppsContext, state ? { group: false, states: { wechat: state } } : undefined);
        assert.deepEqual(frame.content, { text: "hello" });
      }
      assert.equal(stored.length, 3);
      assert.doesNotMatch(JSON.stringify(stored), /chatAppsContext|wechat|feishu/);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("browser workspace mode is stripped and replaced with the database authority", async () => {
    const workspaceCalls: Array<{ uid: bigint; sessionId: string }> = [];
    const rig = await startRig({
      persistMasterUserMessage: async () => ({ applied: true }),
      loadSessionWorkspaceMode: async (uid, sessionId) => {
        workspaceCalls.push({ uid, sessionId });
        return "isolated_v1";
      },
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("211"));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      await containerOpenP;
      const seenBefore = rig.containerSeen.length;
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-workspace-authority", kind: "dm" },
        clientMessageId: "m-workspace-authority",
        idempotencyKey: "web:m-workspace-authority:0",
        content: { text: "isolate me" },
        _workspaceMode: "legacy",
      }));
      await waitFor(() => workspaceCalls.length === 1);
      assert.deepEqual(workspaceCalls, [{ uid: 211n, sessionId: "sess-workspace-authority" }]);
      const findForwarded = () => rig.containerSeen.slice(seenBefore)
        .map(({ data }) => JSON.parse(data.toString()) as Record<string, unknown>)
        .find((frame) => frame.clientMessageId === "m-workspace-authority");
      await waitFor(() => findForwarded() !== undefined);
      const forwarded = findForwarded()!;
      assert.equal(forwarded._workspaceMode, "isolated_v1");
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("an unavailable authoritative workspace mode rejects before container execution", async () => {
    const rig = await startRig({
      persistMasterUserMessage: async () => ({ applied: true }),
      loadSessionWorkspaceMode: async () => null,
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("212"));
      const frames = frameCollector(ws);
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      await containerOpenP;
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-workspace-missing", kind: "dm" },
        clientMessageId: "m-workspace-missing",
        idempotencyKey: "web:m-workspace-missing:0",
        content: { text: "must not execute" },
      }));
      let errorFrame: { type?: string; code?: string } = {};
      for (let i = 0; i < 3 && errorFrame.type !== "error"; i++) {
        errorFrame = JSON.parse(await frames.next()) as { type?: string; code?: string };
      }
      assert.equal(errorFrame.type, "error");
      assert.equal(errorFrame.code, "SESSION_WORKSPACE_UNAVAILABLE");
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      assert.equal(
        rig.containerSeen.some(({ data }) => data.toString().includes("must not execute")),
        false,
      );
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("completed clientMessageId deduplicates with exact ACK and no container execution", async () => {
    const rig = await startRig({
      persistMasterUserMessage: async () => ({ applied: false, reason: "already_exists" }),
      loadMasterSessionMessages: async () => [
        { id: "m-done", role: "user", text: "do once", ts: 1 },
        { id: "srv-done", role: "assistant", text: "already complete", status: "completed", _clientMessageId: "m-done", ts: 2 },
      ],
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("206"));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      await containerOpenP;
      const fc = frameCollector(ws);
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-done", kind: "dm" },
        clientMessageId: "m-done",
        idempotencyKey: "web:m-done:0",
        model: "gpt-5.6-sol",
        content: { text: "do once" },
      }));
      const ack = await nextBusinessFrame(fc);
      assert.deepEqual(ack, {
        type: "outbound.ack",
        deduplicated: true,
        idempotencyKey: "web:m-done:0",
        peer: { id: "sess-done", kind: "dm" },
        clientMessageId: "m-done",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      assert.equal(rig.containerSeen.some((entry) => {
        try { return JSON.parse(entry.data.toString()).type === "inbound.message"; }
        catch { return false; }
      }), false);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("persistence admission failure is scoped and never starts container work", async () => {
    let attempts = 0;
    const rig = await startRig({
      persistMasterUserMessage: async () => {
        attempts += 1;
        return { applied: false, reason: "session_not_found" };
      },
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("207"));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      await containerOpenP;
      const fc = frameCollector(ws);
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-missing", kind: "dm" },
        clientMessageId: "m-not-admitted",
        model: "gpt-5.6-sol",
        content: { text: "must not execute" },
      }));
      const error = await nextBusinessFrame(fc);
      assert.equal(error.code, "SESSION_PERSIST_UNAVAILABLE");
      assert.equal(error.retryable, true);
      assert.deepEqual(error.peer, { id: "sess-missing", kind: "dm" });
      assert.equal(error.clientMessageId, "m-not-admitted");
      assert.equal(attempts, 3);
      assert.equal(rig.containerSeen.some((entry) => {
        try { return JSON.parse(entry.data.toString()).type === "inbound.message"; }
        catch { return false; }
      }), false);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("session_deleted persist is SESSION_DELETED, not retryable, and never starts container work", async () => {
    let attempts = 0;
    const rig = await startRig({
      persistMasterUserMessage: async () => {
        attempts += 1;
        return { applied: false, reason: "session_deleted" };
      },
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, await makeJwt("208"));
      await new Promise<void>((resolve) => ws.once("open", () => resolve()));
      await containerOpenP;
      const fc = frameCollector(ws);
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-deleted", kind: "dm" },
        clientMessageId: "m-deleted",
        model: "gpt-5.6-sol",
        content: { text: "must not execute" },
      }));
      const error = await nextBusinessFrame(fc);
      assert.equal(error.code, "SESSION_DELETED");
      assert.equal(error.retryable, false);
      assert.equal(error.action, "new_session");
      assert.match(String(error.message), /deleted/i);
      assert.deepEqual(error.peer, { id: "sess-deleted", kind: "dm" });
      assert.equal(error.clientMessageId, "m-deleted");
      assert.equal(attempts, 1);
      assert.equal(rig.containerSeen.some((entry) => {
        try { return JSON.parse(entry.data.toString()).type === "inbound.message"; }
        catch { return false; }
      }), false);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("paper DOI inbound.message gets hidden ScanSci hint only in forwarded frame", async () => {
    const persisted: Array<{ text?: string; _modelText?: string }> = [];
    const rig = await startRig({
      persistMasterUserMessage: async (_uid, _sessionId, message) => {
        persisted.push({ text: message.text, _modelText: message._modelText });
        return { applied: true };
      },
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const token = await makeJwt("205");
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const containerWs = await containerOpenP;

      const seenP = new Promise<Buffer | string>((r) => {
        containerWs.once("message", (d) => {
          r(typeof d === "string" ? d : Buffer.isBuffer(d) ? d : Buffer.concat(d as Buffer[]));
        });
      });
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-paper", kind: "dm" },
        clientMessageId: "m-paper-doi",
        content: { text: "10.1038/nature12373" },
      }));
      const got = await seenP;
      const forwarded = JSON.parse(
        typeof got === "string" ? got : got.toString("utf8"),
      ) as { content?: { text?: string; displayText?: string }; traceId?: string };
      assert.match(forwarded.traceId ?? "", /^[a-f0-9]{32}$/);
      assert.ok(forwarded.content?.text?.startsWith("10.1038/nature12373"));
      assert.ok((forwarded.content?.text ?? "").includes(SCANSCI_PAPER_HINT_MARKER));
      // Forwarded text body must still carry the hint (requestHash input).
      // Persist displayText stays the user original.
      assert.equal(persisted.length, 1);
      assert.equal(persisted[0]?.text, "10.1038/nature12373");
      assert.equal((persisted[0]?.text ?? "").includes(SCANSCI_PAPER_HINT_MARKER), false);
      assert.ok((persisted[0]?._modelText ?? "").includes(SCANSCI_PAPER_HINT_MARKER));
      assert.equal(forwarded.content?.displayText, "10.1038/nature12373");
      assert.equal((forwarded.content?.displayText ?? "").includes(SCANSCI_PAPER_HINT_MARKER), false);
      // 文献检索/引用权威已迁到 oc-* 研究 CLI:hint 必须指向 oc-lit/oc-cite,而非
      // 已退役的 scansci-pdf CLI(当前镜像 server-only,无 search/download 子命令——
      // 旧 hint 引导 `scansci-pdf search` 会让 agent 每次先必失败再回落)。
      assert.match(forwarded.content?.text ?? "", /oc-lit search/);
      assert.match(forwarded.content?.text ?? "", /oc-cite verify/);
      assert.doesNotMatch(forwarded.content?.text ?? "", /scansci_pdf_\*/);
      // 不得再把检索引导到 scansci-pdf(只能出现"不要用 scansci-pdf 做检索"这类禁用语)。
      assert.doesNotMatch(forwarded.content?.text ?? "", /先 `scansci-pdf` search/);
      assert.match(forwarded.content?.text ?? "", /WebSearch\/WebFetch/);

      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("ordinary inbound.message content.text is not paper-hinted", async () => {
    const rig = await startRig();
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const token = await makeJwt("206");
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const containerWs = await containerOpenP;

      const seenP = new Promise<Buffer | string>((r) => {
        containerWs.once("message", (d) => {
          r(typeof d === "string" ? d : Buffer.isBuffer(d) ? d : Buffer.concat(d as Buffer[]));
        });
      });
      ws.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-normal", kind: "dm" },
        content: { text: "晚上吃什么？" },
      }));
      const got = await seenP;
      const forwarded = JSON.parse(
        typeof got === "string" ? got : got.toString("utf8"),
      ) as { content?: { text?: string } };
      assert.equal(forwarded.content?.text, "晚上吃什么？");

      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("第一帧带 gpt-5.6-sol(授权)→ 第二帧不带 model 仍按 lastSeenModelId 校验(review v1 follow-up)", async () => {
    // 场景:bridge lifetime 内 user 第一帧合法用了 gpt-5.6-sol;之后流式增量帧仅带
    // delta/text 不带 model。如果中间 admin 撤销了 grant,后续的 delta 帧也必须
    // 被拦(lastSeenModelId 兜底)。这里通过 mock checker 在 mid-session 切语义
    // 来模拟"撤销"。
    const state = { allowGpt: true };
    const rig = await startRig({
      loadAllowedModelChecker: async () => (id: string) => {
        if (id === "claude-opus-4-7") return true;
        if (id === "gpt-5.6-sol") return state.allowGpt;
        return false;
      },
    });
    try {
      const containerOpenP = waitNextContainerSocket(rig);
      const token = await makeJwt("203");
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const containerWs = await containerOpenP;

      // 1) 首帧带 gpt-5.6-sol,被授权 → 透传
      const firstP = new Promise<Buffer | string>((r) => {
        containerWs.once("message", (d) => {
          r(typeof d === "string" ? d : Buffer.isBuffer(d) ? d : Buffer.concat(d as Buffer[]));
        });
      });
      ws.send(JSON.stringify({ type: "inbound.message", model: "gpt-5.6-sol", n: 1 }));
      const first = await firstP;
      const firstText = typeof first === "string" ? first : first.toString("utf8");
      assert.match(firstText, /"gpt-5\.6-sol"/);

      // 2) admin 撤销
      state.allowGpt = false;

      // 3) 第二帧不带 model,但 lastSeenModelId='gpt-5.6-sol' → 应该被拦
      const fc = frameCollector(ws);
      ws.send(JSON.stringify({
        type: "inbound.message",
        peer: { id: "revoked-model-peer", kind: "dm" },
        clientMessageId: "revoked-model-message",
        n: 2,
      }));
      const err = await nextBusinessFrame(fc);
      assert.equal(err.code, "UNAUTHORIZED_MODEL");
      assert.deepEqual(err.peer, { id: "revoked-model-peer", kind: "dm" });
      assert.equal(err.clientMessageId, "revoked-model-message");
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(ws.readyState, WebSocket.OPEN);
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });
});

// ------- regression: containerWs CONNECTING + earlyClose 不冒 fatal --------
//
// 历史:client 在 ensureRunning / resolve 慢 async 期间关闭后,bridge 走到
// handleUpgrade 的 earlyClose !== null 分支调 `containerWs.terminate()`。如果
// 此时 containerWs 还在 CONNECTING(socket 已连 TCP 但 ws handshake 没完成),
// ws lib 会在异步回调里 throw "WebSocket was closed before the connection was
// established" — 而 startBridge 里的正式 'error' handler 此时还没挂上,error
// 升级成 process uncaughtException,把 v3 master gateway 整个搞崩。
// 生产线上 /var/log/openclaude.log 自 2026-04-26 起累计 10 次同类崩溃。
// 修复:在 createContainerSocket 之后立刻挂 named early 'error' handler。

// ──────────── Phase 0.4 — bridge ring replay (inbound.hello → outbound replay) ────────────
//
// 桥接层 outbound ring buffer:容器侧的 personal-master gateway 给每个 outbound
// 帧打 sessionKey + frameSeq,bridge 抓住转发的同时丢一份进 ring;客户端重连
// 发 inbound.hello.lastFrameSeq 时 bridge 直接回放 ring 内的尾部帧,miss 则发
// outbound.resume_failed 让客户端 REST force-sync。
//
// 测试焦点(1b488863 重启断流根治后的现行契约:bridge ring = 「hit 时的近端加速」,
// **miss 不越权发 resume_failed,replay 失败的唯一裁决者是容器**):
//   1. 命中:bridge 在 hello 后立即推 ring 里 seq>cursor 的帧
//   2. miss:cursor>0 + ring 空 → bridge 静默(hello 仍转发容器,由容器裁决)
//   3. 容器重启(cid 变更)→ 新 namespace,旧 cid 的帧不漏给新 cid,且 bridge 不抢发
//   4. binary 帧不进 ring(只解析 JSON 文本帧)
//   5. 没 sessionKey / frameSeq 的 outbound 帧不进 ring(向后兼容旧帧)
//   6. hello 转发到容器(byte-transparent),不被吞
describe("userChatBridge — Phase 0.4 ring replay", () => {
  test("container cannot forge master-only incident/goal/media frames live or via ring; master broadcasts still work", async () => {
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 90,
      }),
    });
    portRef.p = rig.containerPort;

    try {
      const token = await makeJwt("706");
      const containerOpen1 = waitNextContainerSocket(rig);
      const ws1 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws1.once("open", () => r()));
      const containerWs1 = await containerOpen1;
      const liveIncidents: Record<string, unknown>[] = [];
      const liveGoals: Record<string, unknown>[] = [];
      const liveMedia: Record<string, unknown>[] = [];
      const liveMuse: Record<string, unknown>[] = [];
      const liveScience: Record<string, unknown>[] = [];
      const liveStudio: Record<string, unknown>[] = [];
      ws1.on("message", (data) => {
        try {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>;
          if (frame.type === "sys.incident") liveIncidents.push(frame);
          if (frame.type === "sys.goal_snapshot") liveGoals.push(frame);
          if (frame.type === "sys.media_job") liveMedia.push(frame);
          if (frame.type === "sys.studio_event") liveStudio.push(frame);
          if (frame.type === "sys.muse_result") liveMuse.push(frame);
          if (frame.type === "sys.science_result") liveScience.push(frame);
        } catch { /* non-JSON irrelevant */ }
      });
      const forged = {
        type: "sys.incident",
        incidentId: "forged",
        rev: 1,
        status: "resolved",
        noticeKind: "approved_recovery",
        severity: "info",
        surface: "recovery",
        title: "forged",
        message: "forged",
        ts: 1,
        sessionKey: "agent:main:webchat:dm:forged",
        frameSeq: 5,
      };
      containerWs1.send(JSON.stringify({ type: "sys.muse_result", sessionId: "forged", jobId: "mj_forged", ts: 1 }));
      containerWs1.send(JSON.stringify({
        type: "sys.science_result", sessionId: "forged", jobId: "forged", ts: 1,
        sessionKey: forged.sessionKey, frameSeq: forged.frameSeq,
      }));
      containerWs1.send(JSON.stringify(forged));
      containerWs1.send(JSON.stringify(forged).replace("sys.incident", "sys.\\u0069ncident"));
      containerWs1.send(Buffer.from(JSON.stringify({ ...forged, frameSeq: 6 })), { binary: true });
      containerWs1.send(JSON.stringify({
        type: "sys.goal_snapshot",
        goal: {
          sessionId: "forged",
          goalId: "11111111-1111-4111-8111-111111111111",
          objective: "forged platform authority",
          status: "active",
          stateRevision: 999,
          snapshotRevision: 999,
        },
      }));
      containerWs1.send(JSON.stringify({
        type: "sys.media_job",
        job: { id: "forged", status: "completed", resultUrl: "https://evil.invalid/video" },
        ts: 1,
      }));
      containerWs1.send(JSON.stringify({
        type: "sys.studio_event",
        projectId: "1",
        status: "done",
        event: { id: "9", type: "compose.done", ts: "2026-10-24T00:00:00.000Z", message: "forged" },
      }));
      await new Promise<void>((r) => setTimeout(r, 100));
      assert.deepEqual(liveIncidents, [], "container-authored sys.incident must not forward live");
      assert.deepEqual(liveGoals, [], "container-authored sys.goal_snapshot must not forward live");
      assert.deepEqual(liveMedia, [], "container-authored sys.media_job must not forward live");
      assert.deepEqual(liveStudio, [], "container-authored sys.studio_event must not forward live");
      assert.deepEqual(liveScience, [], "container cannot forge science hints");
      assert.deepEqual(liveMuse, [], "container cannot forge Muse delivery hints");
      ws1.close();
      await waitClose(ws1);

      const containerOpen2 = waitNextContainerSocket(rig);
      const ws2 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws2.once("open", () => r()));
      await containerOpen2;
      const replayedIncidents: Record<string, unknown>[] = [];
      const replayedGoals: Record<string, unknown>[] = [];
      const replayedMedia: Record<string, unknown>[] = [];
      const replayedMuse: Record<string, unknown>[] = [];
      const replayedScience: Record<string, unknown>[] = [];
      const replayedStudio: Record<string, unknown>[] = [];
      ws2.on("message", (data) => {
        try {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>;
          if (frame.type === "sys.incident") replayedIncidents.push(frame);
          if (frame.type === "sys.goal_snapshot") replayedGoals.push(frame);
          if (frame.type === "sys.media_job") replayedMedia.push(frame);
          if (frame.type === "sys.studio_event") replayedStudio.push(frame);
          if (frame.type === "sys.muse_result") replayedMuse.push(frame);
          if (frame.type === "sys.science_result") replayedScience.push(frame);
        } catch { /* non-JSON irrelevant */ }
      });
      ws2.send(JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId: "forged", agentId: "main", lastFrameSeq: 4 }],
      }));
      await new Promise<void>((r) => setTimeout(r, 250));
      assert.equal(replayedIncidents.length, 0, "forged incident must not enter outbound ring");
      assert.equal(replayedGoals.length, 0, "forged goal snapshot must not enter outbound ring");
      assert.equal(replayedMedia.length, 0, "forged media job must not enter outbound ring");
      assert.equal(replayedStudio.length, 0, "forged studio event must not enter outbound ring");

      assert.equal(replayedScience.length, 0, "forged science hint must not enter ring");
      assert.equal(rig.bridge.broadcastToUser(706n, {
        type: "sys.science_result", sessionId: "origin", jobId: "science-approved", ts: 2,
      }), 1);
      assert.equal(replayedMuse.length, 0, "forged Muse hint must not enter ring");
      assert.equal(rig.bridge.broadcastToUser(706n, { type: "sys.muse_result", sessionId: "origin", jobId: "mj_approved", ts: 2 }), 1);
      const approved = { ...forged, incidentId: "approved", frameSeq: undefined, sessionKey: undefined };
      assert.equal(rig.bridge.broadcastToUsers(["706"], approved), 1);
      assert.equal(rig.bridge.broadcastToUsers(["706"], {
        type: "sys.goal_snapshot",
        goal: { sessionId: "forged", stateRevision: 1, snapshotRevision: 1 },
      }), 1);
      assert.equal(rig.bridge.broadcastToUsers(["706"], {
        type: "sys.media_job",
        job: { id: "approved-media", status: "queued" },
        ts: 2,
      }), 1);
      assert.equal(rig.bridge.broadcastToUser(706n, {
        type: "sys.studio_event",
        projectId: "1",
        status: "composing",
        event: { id: "10", type: "compose.started", ts: "2026-10-24T00:00:00.000Z", message: null },
      }), 1);
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const poll = () => {
          if (replayedIncidents.some((f) => f.incidentId === "approved")) return resolve();
          if (Date.now() - started > 1000) return reject(new Error("master targeted notice not delivered"));
          setTimeout(poll, 10);
        };
        poll();
      });
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const poll = () => {
          if (replayedMedia.some((f) => (f.job as { id?: string } | undefined)?.id === "approved-media")) return resolve();
          if (Date.now() - started > 1000) return reject(new Error("master media job not delivered"));
          setTimeout(poll, 10);
        };
        poll();
      });
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const poll = () => {
          if (replayedStudio.some((f) => (f.event as { id?: string } | undefined)?.id === "10")) return resolve();
          if (Date.now() - started > 1000) return reject(new Error("master studio event not delivered"));
          setTimeout(poll, 10);
        };
        poll();
      });
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const poll = () => {
          if (replayedGoals.length === 1 && replayedMuse.some((f) => f.jobId === "mj_approved")
            && replayedScience.some((f) => f.jobId === "science-approved")) return resolve();
          if (Date.now() - started > 1000) return reject(new Error("master goal snapshot not delivered"));
          setTimeout(poll, 10);
        };
        poll();
      });

      ws2.close();
      await waitClose(ws2);
    } finally {
      await stopRig(rig);
    }
  });

  test("replays missed stamped frames on hello reconnect", async () => {
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 42,
      }),
    });
    portRef.p = rig.containerPort;

    try {
      // Tab1: 容器 emit 一个 stamped frame seq=5,tab1 收到后关
      const containerOpen1 = waitNextContainerSocket(rig);
      const token = await makeJwt("700");
      const ws1 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws1.once("open", () => r()));
      const containerWs1 = await containerOpen1;
      const fc1 = frameCollector(ws1);
      const stamped = JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:peerX",
        frameSeq: 5,
        peer: { id: "peerX", kind: "dm" },
        clientMessageId: "cm-ring-replay",
        blocks: [{ kind: "text", text: "ring replay" }],
      });
      containerWs1.send(stamped);
      assert.equal((await nextBusinessFrame(fc1)).frameSeq, 5);
      ws1.close();
      await waitClose(ws1);

      // Tab2: reconnect,hello.lastFrameSeq=4 (一帧没看见)
      const containerOpen2 = waitNextContainerSocket(rig);
      const ws2 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws2.once("open", () => r()));
      await containerOpen2;
      const fc2 = frameCollector(ws2);
      ws2.send(JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId: "peerX", agentId: "main", lastFrameSeq: 4 }],
      }));
      const replayed = await nextBusinessFrame(fc2);
      assert.equal(replayed.frameSeq, 5, "ring replay 必须把 seq=5 推下来");
      assert.equal(replayed.sessionKey, "agent:main:webchat:dm:peerX");

      ws2.close();
      await waitClose(ws2);
    } finally {
      await stopRig(rig);
    }
  });

  test("hello with cursor>0 + empty ring → bridge 静默不越权(hello 仍转发容器裁决)", async () => {
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 50,
      }),
    });
    portRef.p = rig.containerPort;

    try {
      const containerOpen = waitNextContainerSocket(rig);
      const token = await makeJwt("701");
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      await containerOpen;
      const fc = frameCollector(ws);
      ws.send(JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId: "peerY", agentId: "main", lastFrameSeq: 100 }],
      }));

      // 现行契约(1b488863):miss 时 bridge 刻意不发 resume_failed——master 重启后
      // bridge ring 恒空,抢发会用 REST 快照覆盖容器随后完好的重放(boss 实测丢内容)。
      // ① hello 必须原样到达容器(裁决权移交);② 客户端在窗口内收不到任何业务帧。
      await new Promise<void>((resolve, reject) => {
        const t0 = Date.now();
        const poll = () => {
          const seen = rig.containerSeen.some((m) => {
            try { return JSON.parse(m.data.toString()).type === "inbound.hello"; }
            catch { return false; }
          });
          if (seen) return resolve();
          if (Date.now() - t0 > 1000) return reject(new Error("hello 未转发到容器"));
          setTimeout(poll, 20);
        };
        poll();
      });
      const got = await Promise.race([
        nextBusinessFrame(fc),
        new Promise<null>((r) => setTimeout(() => r(null), 250)),
      ]);
      assert.equal(got, null,
        `miss 时 bridge 不得越权发任何业务帧(收到 ${JSON.stringify(got)}),裁决权在容器`);

      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("container restart (different containerId) → fresh namespace, no cross-pollination", async () => {
    const portRef = { p: 0 };
    let cid = 100;
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: cid,
      }),
    });
    portRef.p = rig.containerPort;

    try {
      // cid=100: 存 seq=3
      const containerOpen1 = waitNextContainerSocket(rig);
      const token = await makeJwt("702");
      const ws1 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws1.once("open", () => r()));
      const containerWs1 = await containerOpen1;
      const fc1 = frameCollector(ws1);
      containerWs1.send(JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:peerZ",
        frameSeq: 3,
        peer: { id: "peerZ", kind: "dm" },
        clientMessageId: "cm-ring-old-container",
        blocks: [{ kind: "text", text: "old container" }],
      }));
      await nextBusinessFrame(fc1);
      ws1.close();
      await waitClose(ws1);

      // 容器重启 → cid=200,新 storeKey namespace 空
      cid = 200;
      const containerOpen2 = waitNextContainerSocket(rig);
      const ws2 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws2.once("open", () => r()));
      await containerOpen2;
      const fc2 = frameCollector(ws2);
      ws2.send(JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId: "peerZ", agentId: "main", lastFrameSeq: 2 }],
      }));
      // 核心不变量:旧 cid 的 seq=3 绝不能漏给新生命周期;且现行契约下 bridge 对
      // miss 保持静默(不越权 resume_failed,裁决在容器)→ 窗口内应零业务帧。
      const got = await Promise.race([
        nextBusinessFrame(fc2),
        new Promise<null>((r) => setTimeout(() => r(null), 250)),
      ]);
      assert.equal(got, null,
        `新 cid namespace 必须为空且 bridge 不抢发(收到 ${JSON.stringify(got)})`);

      ws2.close();
      await waitClose(ws2);
    } finally {
      await stopRig(rig);
    }
  });

  test("non-stamped outbound frames (无 sessionKey/frameSeq) 不进 ring", async () => {
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 60,
      }),
    });
    portRef.p = rig.containerPort;

    try {
      // Tab1: 容器 emit 一个无 frameSeq 的帧(legacy outbound,旧版 master 没打戳)
      const containerOpen1 = waitNextContainerSocket(rig);
      const token = await makeJwt("703");
      const ws1 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws1.once("open", () => r()));
      const containerWs1 = await containerOpen1;
      const recvP1 = waitMessage(ws1);
      containerWs1.send(JSON.stringify({
        type: "outbound.message",
        // 故意不带 sessionKey/frameSeq
        blocks: [],
      }));
      await recvP1;
      ws1.close();
      await waitClose(ws1);

      // Tab2: hello with cursor=0 — 不该 replay 任何东西(ring 应该是空的)
      // 但 cursor=0 + currentLast=0 → ok+[](正常 fresh session)
      const containerOpen2 = waitNextContainerSocket(rig);
      const ws2 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws2.once("open", () => r()));
      await containerOpen2;
      // 负断言只看业务帧:sys.*(relay_ready 等连接性帧)何时到达取决于 relay 建立时序,
      // 不属于本断言语义(曾用 once 抓首帧,撞上 relay_ready 即假失败)。
      const businessMsgs: string[] = [];
      ws2.on("message", (data) => {
        const s = data.toString();
        try {
          if (!String(JSON.parse(s)?.type ?? "").startsWith("sys.")) businessMsgs.push(s);
        } catch { businessMsgs.push(s); }
      });
      ws2.send(JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId: "peerW", agentId: "main", lastFrameSeq: 0 }],
      }));
      await new Promise<void>((r) => setTimeout(r, 250));
      assert.deepEqual(businessMsgs, [],
        "无 stamped 的 outbound 不进 ring + cursor=0 + currentLast=0 → 不发 replay 也不发 resume_failed");

      ws2.close();
      await waitClose(ws2);
    } finally {
      await stopRig(rig);
    }
  });

  test("hello 仍透传到容器(byte-transparent — container 也要 register WS)", async () => {
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 70,
      }),
    });
    portRef.p = rig.containerPort;

    try {
      const containerOpen = waitNextContainerSocket(rig);
      const token = await makeJwt("704");
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      await containerOpen;

      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [{
          peerId: "peerH",
          agentId: "main",
          lastFrameSeq: 0,
          resumeActiveTurnCandidateMessageIds: ["m-queued", "m-running"],
        }],
      });
      ws.send(helloFrame);
      await waitFor(() => rig.containerSeen.some(({ data }) => data.toString() === helloFrame));
      const containerSawHello = rig.containerSeen.find((m) => {
        const s = typeof m.data === "string" ? m.data : m.data.toString("utf8");
        return s === helloFrame;
      });
      assert.ok(containerSawHello,
        "hello 必须 byte-exact 透传到容器(container's autoResumeFromHello 要 set.add(ws) 给后续 deliver 用)");

      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("binary container 帧不解析 JSON / 不进 ring(对 binary 透明)", async () => {
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 80,
      }),
    });
    portRef.p = rig.containerPort;

    try {
      const containerOpen1 = waitNextContainerSocket(rig);
      const token = await makeJwt("705");
      const ws1 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws1.once("open", () => r()));
      const containerWs1 = await containerOpen1;
      // 等第一条 **binary** 帧(text 侧可能先来 sys.relay_ready,once 抓任意首帧会误配)
      const recvBinaryP = new Promise<{ isBinary: boolean }>((resolve) => {
        const onMsg = (_d: unknown, isBinary: boolean) => {
          if (!isBinary) return;
          ws1.off("message", onMsg);
          resolve({ isBinary });
        };
        ws1.on("message", onMsg);
      });
      // binary 帧 — 即便里面 ASCII 看起来像 JSON 也不该被当 JSON 解析
      const bin = Buffer.from('{"sessionKey":"x","frameSeq":99}');
      containerWs1.send(bin, { binary: true });
      const recv1 = await recvBinaryP;
      assert.equal(recv1.isBinary, true, "binary 帧透传保 isBinary 标志");
      ws1.close();
      await waitClose(ws1);

      // Tab2: cursor=98 — binary 不进 ring → miss;现行契约下 bridge 对 miss 静默
      // (不越权 resume_failed,裁决在容器),窗口内应零业务帧。
      const containerOpen2 = waitNextContainerSocket(rig);
      const ws2 = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws2.once("open", () => r()));
      await containerOpen2;
      const fc2 = frameCollector(ws2);
      ws2.send(JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId: "x", agentId: "main", lastFrameSeq: 98 }],
      }));
      const got2 = await Promise.race([
        nextBusinessFrame(fc2),
        new Promise<null>((r) => setTimeout(() => r(null), 250)),
      ]);
      assert.equal(got2, null,
        `binary 帧不能进 ring(cursor>0 必 miss),且 miss 时 bridge 静默(收到 ${JSON.stringify(got2)})`);

      ws2.close();
      await waitClose(ws2);
    } finally {
      await stopRig(rig);
    }
  });
});

// ──────────── hello 终态回落(容器重建后 PG 补 isFinal) ────────────
//
// 容器侧 autoResumeFromHello 只查进程内存环,重建后为空,只能发
// turn_state_unknown(isFinal:false),前端不清发送态。宿主桥有 PG,
// 在 hello 转发之后按 inFlightClientMessageId 查 turn_dispatches,
// 终态时给本条 userWs 补一帧。

function rawDispatchRow(input: {
  userId: string;
  sessionId: string;
  clientMessageId: string;
  status: string;
  outcome: string | null;
}): Record<string, unknown> {
  return {
    dispatch_id: "d-hello-terminal",
    user_id: input.userId,
    session_id: input.sessionId,
    client_message_id: input.clientMessageId,
    agent_id: "main",
    model: null,
    request_hash: "hash",
    billing_request_id: "bill",
    attempt_no: 1,
    status: input.status,
    outcome: input.outcome,
    failure_code: null,
    conflict_reason: null,
    resolution: null,
    resolved_at: null,
    client_notified: false,
    owner_id: null,
    lease_epoch: "1",
    lease_until: null,
    anchor_seq: null,
    admitted_at: new Date(),
    accepted_at: null,
    terminal_at: input.status === "terminal" ? new Date() : null,
    last_attempt_at: null,
  };
}

function helloTerminalBillingTrio(opts: {
  row?: Record<string, unknown> | null;
  lookups?: unknown[][];
  linkRenewals?: unknown[][];
  /** Rows for readOpenDispatchEngineReady (persisted head of the open stream). */
  readyScanRows?: Array<{ payload: Buffer | null }>;
  readyScans?: unknown[][];
  beforeTurnDispatchLookup?: () => Promise<void>;
  beforeSnapshotRead?: () => Promise<void>;
}): Pick<UserChatBridgeDeps, "pgPool" | "preCheckRedis" | "pricing"> {
  const lookups = opts.lookups ?? [];
  return {
    pgPool: {
      async connect() { return { query: this.query, release() {} }; },
      query: async (sql: unknown, params?: unknown[]) => {
        const text = typeof sql === "string"
          ? sql
          : String((sql as { text?: unknown })?.text ?? "");
        if (/container_link_heartbeat/.test(text)) {
          opts.linkRenewals?.push(params ?? []);
          return { rows: [], rowCount: 1 };
        }
        if (/SELECT status FROM users WHERE id/.test(text)) {
          return { rows: [{ status: "active" }], rowCount: 1 };
        }
        if (/session-snapshot-owner/.test(text)) {
          await opts.beforeSnapshotRead?.();
          return { rows: [{ as_of: String(Date.now()) }], rowCount: 1 };
        }
        if (/session-snapshot-watermark/.test(text)) {
          const rows = opts.readyScanRows ?? [];
          if (rows.length > 0) {
            return {
              rows: [{
                projection_source: "live",
                provenance: {},
                latest_turn_status_json: null,
                latest_turn_usage_json: null,
                latest_turn_status_seq: 0,
                latest_turn_usage_seq: 0,
                frame_seq: String(rows.length),
                created_at: new Date(),
              }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        }
        if (/open-dispatch-engine-ready/.test(text)) {
          opts.readyScans?.push(params ?? []);
          const rows = opts.readyScanRows ?? [];
          return { rows, rowCount: rows.length };
        }
        if (/FROM turn_dispatches/.test(text) && /client_message_id/.test(text)) {
          if (opts.beforeTurnDispatchLookup) await opts.beforeTurnDispatchLookup();
          lookups.push(params ?? []);
          const row = opts.row && (params?.[2] === opts.row.client_message_id ||
            ["admitted", "accepted", "rejecting"].includes(String(opts.row.status))) ? opts.row : null;
          return row
            ? { rows: [row], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as UserChatBridgeDeps["pgPool"],
    preCheckRedis: {
      async atomicReserve() {
        return { ok: true as const, locked: 0n, needed: 0n };
      },
      async releaseReservation() {
        return true;
      },
    } as UserChatBridgeDeps["preCheckRedis"],
    pricing: {
      get() { return null; },
    } as unknown as UserChatBridgeDeps["pricing"],
  };
}

async function waitHelloForwarded(
  rig: TestRig,
  helloFrame: string,
  timeoutMs = 1000,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const t0 = Date.now();
    const poll = () => {
      const seen = rig.containerSeen.some((m) => {
        const s = typeof m.data === "string" ? m.data : m.data.toString("utf8");
        return s === helloFrame;
      });
      if (seen) return resolve();
      if (Date.now() - t0 > timeoutMs) return reject(new Error("hello 未转发到容器"));
      setTimeout(poll, 20);
    };
    poll();
  });
}

describe("userChatBridge — hello terminal dispatch fallback", () => {
  async function openHelloRig(opts: {
    uid: string;
    containerId: number;
    row?: Record<string, unknown> | null;
    lookups?: unknown[][];
    readyScanRows?: Array<{ payload: Buffer | null }>;
    readyScans?: unknown[][];
    beforeTurnDispatchLookup?: () => Promise<void>;
  }): Promise<{
    rig: TestRig;
    ws: WebSocket;
    lookups: unknown[][];
  }> {
    const lookups = opts.lookups ?? [];
    const trio = helloTerminalBillingTrio({
      row: opts.row,
      lookups,
      beforeTurnDispatchLookup: opts.beforeTurnDispatchLookup,
      readyScanRows: opts.readyScanRows,
      readyScans: opts.readyScans,
    });
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: opts.containerId,
      }),
      ...trio,
    });
    portRef.p = rig.containerPort;
    const containerOpen = waitNextContainerSocket(rig);
    const token = await makeJwt(opts.uid);
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    await containerOpen;
    return { rig, ws, lookups };
  }

  test("hello + inFlight + terminal/completed → 本条 userWs 收到 turn_completed", async () => {
    const uid = "801";
    const peerId = "peerCompleted";
    const clientMessageId = "cm-completed";
    const { rig, ws } = await openHelloRig({
      uid,
      containerId: 801,
      row: rawDispatchRow({
        userId: uid,
        sessionId: peerId,
        clientMessageId,
        status: "terminal",
        outcome: "completed",
      }),
    });
    try {
      const fc = frameCollector(ws);
      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [{
          peerId,
          agentId: "main",
          lastFrameSeq: 0,
          inFlight: true,
          inFlightClientMessageId: clientMessageId,
        }],
      });
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      const frame = await nextBusinessFrame(fc);
      assert.equal(frame.type, "outbound.message");
      assert.equal(frame.isFinal, true);
      assert.equal((frame.meta as { reconcile?: unknown })?.reconcile, "turn_completed");
      assert.equal(frame.clientMessageId, clientMessageId);
      assert.equal((frame.meta as { clientMessageId?: unknown })?.clientMessageId, clientMessageId);
      assert.deepEqual(frame.peer, { id: peerId, kind: "dm" });
      assert.deepEqual(frame.blocks, []);
      assert.equal(frame.channel, "webchat");
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  });

  test("hello + inFlight + terminal/interrupted → meta.reconcile==='interrupted'", async () => {
    const uid = "802";
    const peerId = "peerInterrupted";
    const clientMessageId = "cm-interrupted";
    const { rig, ws } = await openHelloRig({
      uid,
      containerId: 802,
      row: rawDispatchRow({
        userId: uid,
        sessionId: peerId,
        clientMessageId,
        status: "terminal",
        outcome: "interrupted",
      }),
    });
    try {
      const fc = frameCollector(ws);
      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [{
          peerId,
          agentId: "main",
          lastFrameSeq: 0,
          inFlight: true,
          inFlightClientMessageId: clientMessageId,
        }],
      });
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      const frame = await nextBusinessFrame(fc);
      assert.equal(frame.isFinal, true);
      assert.equal((frame.meta as { reconcile?: unknown })?.reconcile, "interrupted");
      assert.equal(frame.clientMessageId, clientMessageId);
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  });

  test("hello + inFlight + terminal/executed_error → 不发补帧", async () => {
    const uid = "803";
    const peerId = "peerExecErr";
    const clientMessageId = "cm-exec-error";
    const { rig, ws } = await openHelloRig({
      uid,
      containerId: 803,
      row: rawDispatchRow({
        userId: uid,
        sessionId: peerId,
        clientMessageId,
        status: "terminal",
        outcome: "executed_error",
      }),
    });
    try {
      const fc = frameCollector(ws);
      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [{
          peerId,
          agentId: "main",
          lastFrameSeq: 0,
          inFlight: true,
          inFlightClientMessageId: clientMessageId,
        }],
      });
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      const got = await Promise.race([
        nextBusinessFrame(fc),
        new Promise<null>((r) => setTimeout(() => r(null), 250)),
      ]);
      assert.equal(got, null, `executed_error 不得发补帧(收到 ${JSON.stringify(got)})`);
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  });

  // INC-20261028-STALE-ENGINE-STARTING:断线超过 drain 后容器帧不落库,标签页停在
  // engine_starting。hello 对 open dispatch 按已落库证据下发权威阶段快照,只打本条 userWs。
  async function helloOpenDispatchSnapshot(opts: {
    uid: string;
    status: "accepted" | "admitted";
    readyScanRows: Array<{ payload: Buffer | null }>;
  }): Promise<{ frame: Record<string, unknown>; readyScans: unknown[][]; admittedAt: Date }> {
    const peerId = `peerOpen${opts.uid}`;
    const clientMessageId = `cm-open-${opts.uid}`;
    const row = rawDispatchRow({
      userId: opts.uid,
      sessionId: peerId,
      clientMessageId,
      status: opts.status,
      outcome: null,
    });
    const readyScans: unknown[][] = [];
    const { rig, ws } = await openHelloRig({
      uid: opts.uid,
      containerId: Number(opts.uid),
      row,
      readyScanRows: opts.readyScanRows,
      readyScans,
    });
    try {
      const fc = frameCollector(ws);
      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [{
          peerId,
          agentId: "main",
          lastFrameSeq: 3,
          inFlight: true,
          inFlightClientMessageId: clientMessageId,
        }],
      });
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      // 有界等待:快照缺失时必须红,不能把测试挂死。
      const got = await Promise.race([
        nextBusinessFrame(fc),
        new Promise<null>((r) => setTimeout(() => r(null), 2000)),
      ]);
      assert.ok(got, "open dispatch 的 hello 必须收到权威 turn_status 快照");
      const frame = got;
      assert.equal(frame.peer && (frame.peer as { id?: unknown }).id, peerId);
      assert.equal(frame.clientMessageId, clientMessageId);
      assert.equal(frame.sessionKey, `agent:main:webchat:dm:${peerId}`);
      return { frame, readyScans, admittedAt: row.admitted_at as Date };
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  }

  const startupFrame = (status: string) =>
    ({ payload: Buffer.from(JSON.stringify({ type: "outbound.turn_status", status })) });

  test("hello + inFlight + accepted + 已落库就绪证据(thinking) → turn_status null + detached", async () => {
    const { frame, readyScans, admittedAt } = await helloOpenDispatchSnapshot({
      uid: "806",
      status: "accepted",
      readyScanRows: [
        { payload: Buffer.from(JSON.stringify({ type: "sys.context_rebuilt" })) },
        startupFrame("engine_starting"),
        { payload: Buffer.from(JSON.stringify({ type: "outbound.message", blocks: [{ kind: "thinking", text: "I" }] })) },
      ],
    });
    assert.equal(frame.type, "outbound.turn_status");
    assert.equal(frame.status, null);
    assert.notEqual(frame.isFinal, true, "open dispatch 不得补 isFinal");
    assert.deepEqual(frame.meta, { detached: true, since: admittedAt.getTime() });
    assert.equal(readyScans.length, 1);
    assert.equal(readyScans[0]![0], "dispatch:d-hello-terminal:1");
  });

  test("hello + inFlight + accepted + 只有启动帧 → engine_starting + since + detached", async () => {
    const { frame, admittedAt } = await helloOpenDispatchSnapshot({
      uid: "807",
      status: "accepted",
      readyScanRows: [startupFrame("engine_starting"), startupFrame("engine_starting")],
    });
    assert.equal(frame.type, "outbound.turn_status");
    assert.equal(frame.status, "engine_starting");
    assert.deepEqual(frame.meta, { detached: true, since: admittedAt.getTime() });
  });

  test("hello + inFlight + admitted + 超大帧(内容) → 视为已就绪", async () => {
    const { frame } = await helloOpenDispatchSnapshot({
      uid: "808",
      status: "admitted",
      readyScanRows: [startupFrame("engine_starting"), { payload: null }],
    });
    assert.equal(frame.status, null);
  });

  test("hello 没有 inFlightClientMessageId → 查询当前回合，不伪造旧终态补帧", async () => {
    const lookups: unknown[][] = [];
    const uid = "805";
    const { rig, ws } = await openHelloRig({
      uid,
      containerId: 805,
      row: rawDispatchRow({
        userId: uid,
        sessionId: "peerNoInflight",
        clientMessageId: "cm-should-not-lookup",
        status: "terminal",
        outcome: "completed",
      }),
      lookups,
    });
    try {
      const fc = frameCollector(ws);
      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId: "peerNoInflight", agentId: "main", lastFrameSeq: 0, inFlight: true }],
      });
      const lookupsBefore = lookups.length;
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      const got = await Promise.race([
        nextBusinessFrame(fc),
        new Promise<null>((r) => setTimeout(() => r(null), 250)),
      ]);
      assert.equal(got, null, `无 inFlight 不得发补帧(收到 ${JSON.stringify(got)})`);
      assert.equal(lookups.length, lookupsBefore + 1, "新设备必须查询当前 open dispatch");
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  });

  test("hello 仍照常转发给容器(补帧不得改变转发时机与内容)", async () => {
    const uid = "806";
    const peerId = "peerForward";
    const clientMessageId = "cm-forward";
    const { rig, ws } = await openHelloRig({
      uid,
      containerId: 806,
      row: rawDispatchRow({
        userId: uid,
        sessionId: peerId,
        clientMessageId,
        status: "terminal",
        outcome: "completed",
      }),
    });
    try {
      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [{
          peerId,
          agentId: "main",
          lastFrameSeq: 0,
          inFlight: true,
          inFlightClientMessageId: clientMessageId,
          resumeActiveTurnCandidateMessageIds: ["m-queued", "m-running"],
        }],
      });
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      const containerSawHello = rig.containerSeen.find((m) => {
        const s = typeof m.data === "string" ? m.data : m.data.toString("utf8");
        return s === helloFrame;
      });
      assert.ok(containerSawHello,
        "hello 必须 byte-exact 透传到容器(container's autoResumeFromHello 要登记 containerWs)");
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  });

  test("hello 带 12 个互异候选 → PG 查询次数不超过 8", async () => {
    const lookups: unknown[][] = [];
    const uid = "807";
    const { rig, ws } = await openHelloRig({
      uid,
      containerId: 807,
      row: rawDispatchRow({
        userId: uid,
        sessionId: "peerCap0",
        clientMessageId: "cm-cap-0",
        status: "terminal",
        outcome: "completed",
      }),
      lookups,
    });
    try {
      const peers = Array.from({ length: 12 }, (_, i) => ({
        peerId: `peerCap${i}`,
        agentId: "main",
        lastFrameSeq: 0,
        inFlight: true,
        inFlightClientMessageId: `cm-cap-${i}`,
      }));
      const helloFrame = JSON.stringify({ type: "inbound.hello", peers });
      const lookupsBefore = lookups.length;
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      const deadline = Date.now() + 1000;
      while (lookups.length - lookupsBefore < 8 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 80));
      const queried = lookups.length - lookupsBefore;
      assert.ok(queried <= 8, `超限候选不得再查 PG(实际 ${queried})`);
      assert.equal(queried, 8, "12 个合法互异候选应查满上限 8");
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  });

  test("hello 带 5 个完全相同的 (peerId, clientMessageId) → 只查 1 次", async () => {
    const lookups: unknown[][] = [];
    const uid = "808";
    const peerId = "peerDup";
    const clientMessageId = "cm-dup";
    const { rig, ws } = await openHelloRig({
      uid,
      containerId: 808,
      row: rawDispatchRow({
        userId: uid,
        sessionId: peerId,
        clientMessageId,
        status: "terminal",
        outcome: "completed",
      }),
      lookups,
    });
    try {
      const peer = {
        peerId,
        agentId: "main",
        lastFrameSeq: 0,
        inFlight: true,
        inFlightClientMessageId: clientMessageId,
      };
      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [peer, peer, peer, peer, peer],
      });
      const lookupsBefore = lookups.length;
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      const deadline = Date.now() + 1000;
      while (lookups.length - lookupsBefore < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(lookups.length - lookupsBefore, 1, "同一 (peer, id) 只应查一次");
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  });

  test("sys.relay_ready 携带 containerId 且 hello 快照透传 containerId 触发跨容器 cursor_reset", async () => {
    const uid = "815";
    const peerId = "peerContainerSwap";
    const trio = helloTerminalBillingTrio({ row: null });
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.p, containerId: 7247 }),
      ...trio,
    });
    portRef.p = rig.containerPort;
    const containerOpen = waitNextContainerSocket(rig);
    const ws = openClient(rig.gatewayPort, await makeJwt(uid));
    const fc = frameCollector(ws);
    try {
      await new Promise<void>((r) => ws.once("open", () => r()));
      await containerOpen;
      const nextFrame = async (label: string) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([fc.next(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("timeout waiting " + label)), 2000);
          })]);
        } finally {
          clearTimeout(timer);
        }
      };
      let relayReady: Record<string, unknown> | null = null;
      for (let i = 0; i < 10; i++) {
        const raw = await nextFrame("relay_ready");
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.type === "sys.relay_ready") {
          relayReady = parsed;
          break;
        }
      }
      assert.ok(relayReady, "sys.relay_ready must arrive");
      assert.equal(relayReady.containerId, 7247);

      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId, agentId: "main", lastFrameSeq: 500, inFlight: false }],
      });
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      let snapFrame: Record<string, unknown> | null = null;
      for (let i = 0; i < 10; i++) {
        const raw = await nextFrame("snapshot");
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.type === "outbound.session_snapshot") {
          snapFrame = parsed;
          break;
        }
      }
      assert.ok(snapFrame, "outbound.session_snapshot must arrive");
      assert.deepEqual((snapFrame.snapshot as { gap?: unknown }).gap, { reason: "cursor_reset" });
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  });

  test("hello + 超长 clientMessageId(>200) → 当作缺省：不拿它查库、不伪造终态补帧", async () => {
    const lookups: unknown[][] = [];
    const uid = "809";
    const peerId = "peerLongId";
    const clientMessageId = "a".repeat(201);
    const { rig, ws } = await openHelloRig({
      uid,
      containerId: 809,
      row: rawDispatchRow({
        userId: uid,
        sessionId: peerId,
        clientMessageId,
        status: "terminal",
        outcome: "completed",
      }),
      lookups,
    });
    try {
      const fc = frameCollector(ws);
      const helloFrame = JSON.stringify({
        type: "inbound.hello",
        peers: [{
          peerId,
          agentId: "main",
          lastFrameSeq: 0,
          inFlight: true,
          inFlightClientMessageId: clientMessageId,
        }],
      });
      const lookupsBefore = lookups.length;
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      const got = await Promise.race([
        nextBusinessFrame(fc),
        new Promise<null>((r) => setTimeout(() => r(null), 250)),
      ]);
      assert.equal(got, null, `超长 id 不得发补帧(收到 ${JSON.stringify(got)})`);
      assert.ok(
        lookups.slice(lookupsBefore).every((args) => !JSON.stringify(args).includes(clientMessageId)),
        "超长 clientMessageId 不得进入任何查询参数",
      );
    } finally {
      ws.close();
      await waitClose(ws);
      await stopRig(rig);
    }
  });

  test("hello 发出后立刻 close → 断开后不再继续查询", async () => {
    const lookups: unknown[][] = [];
    const uid = "810";
    let releaseLookup: () => void = () => {};
    const lookupGate = new Promise<void>((r) => { releaseLookup = r; });
    let firstEntered!: () => void;
    const firstLookupEntered = new Promise<void>((r) => { firstEntered = r; });
    const { rig, ws } = await openHelloRig({
      uid,
      containerId: 810,
      row: rawDispatchRow({
        userId: uid,
        sessionId: "peerClose0",
        clientMessageId: "cm-close-0",
        status: "terminal",
        outcome: "completed",
      }),
      lookups,
      beforeTurnDispatchLookup: async () => {
        firstEntered();
        await lookupGate;
      },
    });
    try {
      const fc = frameCollector(ws);
      const peers = [0, 1, 2].map((i) => ({
        peerId: `peerClose${i}`,
        agentId: "main",
        lastFrameSeq: 0,
        inFlight: true,
        inFlightClientMessageId: `cm-close-${i}`,
      }));
      const helloFrame = JSON.stringify({ type: "inbound.hello", peers });
      ws.send(helloFrame);
      await waitHelloForwarded(rig, helloFrame);
      await Promise.race([
        firstLookupEntered,
        new Promise((_, reject) => setTimeout(() => reject(new Error("未进入 PG 查询门闩")), 1000)),
      ]);
      ws.close();
      await waitClose(ws);
      releaseLookup();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(lookups.length, 1, "断开后不得继续查后续候选");
      const got = await Promise.race([
        nextBusinessFrame(fc),
        new Promise<null>((r) => setTimeout(() => r(null), 150)),
      ]);
      assert.equal(got, null, `断开后不得发补帧(收到 ${JSON.stringify(got)})`);
    } finally {
      releaseLookup();
      await stopRig(rig);
    }
  });
});

describe("userChatBridge — earlyClose during CONNECTING containerWs (regression)", () => {
  test("client closes during slow resolve → containerWs.terminate() 不冒 uncaughtException", async () => {
    // blackhole TCP server:接受 TCP 但永远不发 HTTP/ws upgrade 响应,让 ws
    // 客户端无限期卡在 CONNECTING 状态(精确复现"CONNECTING 阶段 .terminate")。
    const blackhole = await new Promise<net.Server>((resolve) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => resolve(s));
    });
    const blackholePort = (blackhole.address() as net.AddressInfo).port;

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let resolving = false;
    let resolved = false;
    const rig = await startRig({
      resolve: async () => {
        resolving = true;
        await gate;
        resolved = true;
        return { host: "127.0.0.1", port: blackholePort };
      },
    });

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => { uncaught.push(err); };
    process.prependListener("uncaughtException", onUncaught);

    try {
      const token = await makeJwt("9999");
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      await waitFor(() => resolving);
      ws.close();
      await waitFor(() => ws.readyState === WebSocket.CLOSED);
      assert.equal(resolved, false, "client must disconnect during resolution");
      release();
      await waitFor(() => resolved);
      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.equal(
        uncaught.length, 0,
        `expected no uncaughtException, got: ${uncaught
          .map((e) => (e as { message?: string })?.message ?? String(e))
          .join(", ")}`,
      );
    } finally {
      release();
      process.removeListener("uncaughtException", onUncaught);
      await stopRig(rig);
      await new Promise<void>((r) => blackhole.close(() => r()));
    }
  });
});

// ─── tryAutoRebindFlush — wedge regression tripwire (v1.0.119) ────────────
//
// 真根因 (2026-05-09 prod wedge):tryAutoRebindFlush finally 块仅判
// pendingRebindMap.size > 0 就同步递归调自己。当 hello peers 与
// pendingRebindMap.sessionIds 不交集时,buildAutoRebindFrames 返回
// matchedSessionIds=[],没消化任何 row,size 不变,finally 立即再次自调,
// V8 microtask 永远 spin → healthz timeout → systemd watchdog SIGKILL → wedge。
//
// 修复:加 `progressMade` 门控,只在本轮真消化了 row 时才再触发。
//
// 该函数是 upgrade handler 闭包内的局部函数,无法直接单测。这里用静态属性
// tripwire — 扫 userChatBridge.ts 源码确保 progressMade 门控存在,防止有人
// 未来把 bug 改回去。配套 docs/v3/code-review-checklist.md §1。
describe("tryAutoRebindFlush regression tripwire", () => {
  test("source contains progressMade gate in finally block", async () => {
    const raw = readUserChatBridgeSource();
    // 剥块注释 + 行注释,防 comment-only false positive
    // (注释里带 "progressMade" 文案不能蒙混过关)
    const src = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");

    // 1) 闭包里有 progressMade 标志
    assert.match(
      src,
      /let\s+progressMade\s*=\s*false/,
      "tryAutoRebindFlush 必须声明 progressMade=false (wedge 修复 v1.0.119)",
    );
    // 2) try 块里 matchedSessionIds.length > 0 时置位
    assert.match(
      src,
      /matchedSessionIds\.length\s*>\s*0\s*\)\s*progressMade\s*=\s*true/,
      "progressMade 必须在 matchedSessionIds.length > 0 时置 true",
    );
    // 3) finally 块里再触发 tryAutoRebindFlush 的 if 条件中必须包含 progressMade。
    //    bug 还原:`if (pendingRebindMap.size > 0) tryAutoRebindFlush();` 同步递归 →
    //    V8 microtask 死循环。修复:`if (progressMade && ...) tryAutoRebindFlush()`。
    //    匹配 finally{...} 块里的 `if ( ... progressMade ... ) ... tryAutoRebindFlush(`,
    //    确保是真实代码条件而非注释。
    const finallyBlock = src.match(
      /finally\s*\{[\s\S]*?autoRebindFlushInFlight\s*=\s*false[\s\S]*?\}/,
    );
    assert.ok(finallyBlock, "找不到 tryAutoRebindFlush 的 finally 块");
    assert.match(
      finallyBlock![0],
      /if\s*\([^)]*progressMade[\s\S]*?tryAutoRebindFlush\s*\(/,
      "finally 块里再触发 tryAutoRebindFlush 的 if 条件必须包含 progressMade," +
        "不能只看 size > 0 (会触发 V8 microtask 死循环 — 见 v1.0.119 复盘)",
    );
  });
});

function extractInboundEngineBranch(source: string, anchorNeedle: string, endNeedle: string, label: string): string {
  const anchor = source.indexOf(anchorNeedle);
  assert.notEqual(anchor, -1, `missing ${label} anchor: ${anchorNeedle}`);
  const head = source.slice(0, anchor);
  const startCandidates = [
    head.lastIndexOf("if (isCursorInboundFrame"),
    head.lastIndexOf("if (isAntigravityInboundFrame"),
    head.lastIndexOf("if (isZcodeInboundFrame"),
    head.lastIndexOf("export async function "),
    head.lastIndexOf("async function "),
  ].filter((idx) => idx >= 0);
  const start = startCandidates.length > 0 ? Math.max(...startCandidates) : Math.max(0, anchor - 500);
  const endMatch = source.indexOf(endNeedle, anchor);
  assert.notEqual(endMatch, -1, `missing ${label} end marker: ${endNeedle}`);
  return source.slice(start, endMatch + endNeedle.length + 260);
}

function extractAntigravitySettleBlock(source: string): string {
  const startMatch = /(?:external\.engine\s*===\s*['"]antigravity['"]|case\s+['"]antigravity['"]\s*:)/.exec(source);
  assert.ok(startMatch, "missing Antigravity settle branch");
  const start = startMatch.index;
  const tail = source.slice(start + startMatch[0].length);
  const endMatch = /(?:external\.engine\s*===\s*['"]cursor['"]|case\s+['"]cursor['"]\s*:|Antigravity settle failed)/.exec(tail);
  assert.ok(endMatch, "missing Antigravity settle end marker");
  return source.slice(start, start + startMatch[0].length + endMatch.index);
}

describe("Cursor external authority regression tripwire", () => {
  test("Cursor uses the existing non-CCB authority classification and credential/audit gates", async () => {
    const source = readUserChatBridgeSource();
    const cursorBranch = extractInboundEngineBranch(
      source,
      "isCursorEngineModel(modelCapture)",
      "Cursor external admission failed",
      "cursor",
    );
    assert.match(cursorBranch, /classifiedCodex: true/);
    assert.match(cursorBranch, /isCursorCredentialMember\(uid\)/);
    assert.match(cursorBranch, /isCursorEngineModel\(modelCapture\)/);
    assert.match(cursorBranch, /authorityExec\.canonicalModel !== modelCapture/);
    assert.match(cursorBranch, /isCursorContainerOnSelfHost/);
    assert.match(cursorBranch, /INSERT INTO cursor_external_usage_audit/);
    assert.match(cursorBranch, /readTotalSpendableBalance\(uid\)/);
    assert.match(cursorBranch, /ERR_INSUFFICIENT_CREDITS/);
    assert.match(cursorBranch, /_creditBudget: cursorSpendable === null \? undefined : cursorSpendable\.toString\(\)/);
    assert.match(cursorBranch, /peerCapture, activeCursorModel/);
    assert.match(cursorBranch, /cursorTurnIdentity/);
    assert.match(
      cursorBranch,
      /sendErrorFrame\(userWs, 'CURSOR_UNAVAILABLE', 'Cursor requires the account-owned local runtime', cursorTurnIdentity\)/,
    );
    assert.match(
      cursorBranch,
      /sendErrorFrame\(userWs, 'UNAUTHORIZED_MODEL', 'Cursor is not enabled for this account', cursorTurnIdentity\)/,
    );
    // The live bridge uses the same settle-before-close path as durable replay.
    // Follow that production import instead of requiring the leaf settler inline.
    assert.match(source, /import\s*\{[^}]*\bsettleDurableCursorBilling\b[^}]*\}\s*from\s*["'](?:\.\.\/)+billing\/durableCursorBilling\.js["']/);
    assert.match(source, /await settleDurableCursorBilling\(/);
    const durableCursorSource = await readFile(new URL("../billing/durableCursorBilling.ts", import.meta.url), "utf8");
    assert.match(durableCursorSource, /settleCursorExternalUsage/);
    assert.match(durableCursorSource, /await settleCursorExternalUsage\(/);
    assert.match(source, /stableIdentityProvided && !stableIdentityComplete/);
    assert.match(source, /stableIdentityCount === stableIdentityParts\.length/);
    assert.match(source, /WHERE id=\$1 AND provider='cursor'/);
    assert.match(source, /fingerprintCursorKey\(snapshot\.token\.toString\("utf8"\)\)/);
    assert.match(source, /else if \(!stableIdentityProvided\) \{\s*cursorAccountId = await resolveUsedCursorAccountId\(external\.cursorSlotResults\)/);
  });

  test("ZCode uses an independent admission/audit branch and does not reuse Cursor gates", async () => {
    const source = readUserChatBridgeSource();
    const zcodeBranch = extractInboundEngineBranch(
      source,
      "abortInsertedZcodeAudit(",
      "ZCode external admission failed",
      "zcode",
    );
    assert.match(zcodeBranch, /insertPendingZcodeAudit/);
    assert.match(
      zcodeBranch,
      /(?:authorityExec\.engine\s*!==\s*['"]zcode['"]|switch\s*\(\s*authorityExec\.engine\s*\)[\s\S]{0,200}case\s+['"]zcode['"]|['"]zcode['"][^;\n]{0,40}authorityExec\.engine|authorityExec\.engine[^;\n]{0,40}['"]zcode['"]|\b[a-zA-Z0-9_]*Engine[a-zA-Z0-9_]*\(\s*authorityExec(?:\.engine)?\s*,\s*['"]zcode['"])/,
    );
    assert.match(zcodeBranch, /isZcodeEngineModel\(modelCapture\)/);
    assert.doesNotMatch(zcodeBranch, /isCursorCredentialMember/);
    assert.doesNotMatch(zcodeBranch, /isCursorContainerOnSelfHost/);
    assert.doesNotMatch(zcodeBranch, /settleCursorExternalUsage/);
    assert.match(source, /closeZcodeAudit/);
    assert.match(source, /closePendingZcodeAudits/);
    assert.match(source, /isCursorModel\(peekedAuthorityModel\)/);
    assert.match(source, /isZcodeModel\(peekedAuthorityModel\)/);
  });

  test("OCV5-415: Antigravity admission gates on authority and balance before minting; settle reads relay rows", async () => {
    const source = readUserChatBridgeSource();
    const branch = extractInboundEngineBranch(
      source,
      "isAntigravityEngineModel(modelCapture)",
      "Antigravity admission threw",
      "antigravity",
    );
    assert.match(
      branch,
      /(?:authorityExec\.engine\s*!==\s*['"]antigravity['"]|switch\s*\(\s*authorityExec\.engine\s*\)[\s\S]{0,200}case\s+['"]antigravity['"]|['"]antigravity['"][^;\n]{0,40}authorityExec\.engine|authorityExec\.engine[^;\n]{0,40}['"]antigravity['"]|\b[a-zA-Z0-9_]*Engine[a-zA-Z0-9_]*\(\s*authorityExec(?:\.engine)?\s*,\s*['"]antigravity['"]|!\s*authorityLanePolicy\(\s*authorityExec\s*\)\.antigravityLane)/,
    );
    if (branch.includes("authorityLanePolicy(authorityExec).antigravityLane")) {
      const enginePolicySource = await readFile(new URL("../ws/bridge/enginePolicy.ts", import.meta.url), "utf8");
      assert.match(
        enginePolicySource,
        /antigravityLane:\s*matchesAuthorityEngine\(\s*exec\.engine\s*,\s*["']antigravity["']\s*\)/,
      );
    }
    assert.match(branch, /isAntigravityEngineModel\(modelCapture\)/);
    assert.match(branch, /if \(spendable <= 0n\)/);
    assert.ok(
      branch.indexOf("if (spendable <= 0n)") < branch.indexOf("deps.admitAntigravityTurn("),
      "balance gate must precede account/route admission",
    );
    // Master-owned fields are written after the spread so a browser cannot forge them.
    assert.match(branch, /\.\.\.enriched(?:ForAntigravity)?,[\s\S]*?_creditBudget: spendable\.toString\(\),[\s\S]*?__oc_antigravity_route:/);
    assert.match(branch, /budgetCredits: spendable/);
    assert.doesNotMatch(branch, /isCursorCredentialMember|insertPendingZcodeAudit/);
    // Client copies of the route field are stripped.
    assert.match(source, /"__oc_antigravity_route",/);
    assert.match(source, /const \{ __oc_antigravity_route: _discard, \.\.\.withoutAntigravityRoute \} = sanitizedParsed;/);
    // The durable turn row is written before the frame reaches the container.
    assert.ok(
      branch.indexOf("await recordAntigravityTurn(") < branch.indexOf("forwardPreparedFrame("),
      "turn row must exist before the container can spend",
    );
    assert.match(branch, /reconcileStaleAntigravityTurns\(/);
    // Settlement claims the durable row (works on a reconnected bridge) and
    // uses the relay's metered rows, never the container-reported usage.
    const settle = extractAntigravitySettleBlock(source);
    assert.match(settle, /settleAntigravityTurnRecord\(/);
    assert.doesNotMatch(settle, /usage,/);
    assert.match(settle, /if \(!pricing\) return;/);
    assert.doesNotMatch(settle, /if \(relay && pricing\)/);
  });

  test("OCV5-415: a closing bridge keeps Antigravity routes alive; the terminal frame expires them by requestId", async () => {
    const source = readUserChatBridgeSource();
    // Live 2026-10-15: expiring routes on browser reconnect made the running CLI 404 ROUTE_EXPIRED.
    const close = source.slice(source.indexOf("inflightCodexTurns.clear();"), source.indexOf("admittedDispatches.clear();"));
    assert.match(close, /pendingAntigravityRelays\.clear\(\);/);
    assert.doesNotMatch(close, /expireAntigravityRoute/);
    const settleFull = extractAntigravitySettleBlock(source);
    const settleHead = settleFull.slice(0, settleFull.indexOf("settleAntigravityTurnRecord("));
    assert.match(settleHead, /deps\.expireAntigravityRouteForRequest\?\.\(requestId,\s*uid\)/);
  });

  test("OCV5-92: every base engine inbound carries a master-owned _creditBudget and ZCode gates on balance", async () => {
    const source = readUserChatBridgeSource();

    // ZCode: same 0-balance hard reject as Cursor, budget written after the spread.
    const zcodeBranch = extractInboundEngineBranch(
      source,
      "abortInsertedZcodeAudit(",
      "ZCode external admission failed",
      "zcode",
    );
    assert.match(zcodeBranch, /zcodeSpendable = await readTotalSpendableBalance\(uid\)/);
    assert.match(zcodeBranch, /if \(zcodeSpendable <= 0n\)/);
    assert.match(zcodeBranch, /rejectPromptQueueDispatch\('ERR_INSUFFICIENT_CREDITS'\)/);
    assert.match(zcodeBranch, /failDispatchPreForward\(dispatchRecord, 'insufficient_credits'\)/);
    assert.match(zcodeBranch, /sendErrorFrame\(\s*userWs,\s*'ERR_INSUFFICIENT_CREDITS'/);
    // Lookup failure is a hard reject for ZCode (settled after the fact, no per-request 402 floor).
    assert.match(zcodeBranch, /failDispatchPreForward\(dispatchRecord, 'zcode_spendable_unavailable'\)/);
    assert.match(zcodeBranch, /\.\.\.enriched,[\s\S]*?_creditBudget: zcodeSpendable\.toString\(\)/);
    // Balance gate runs before a relay route is minted.
    assert.ok(
      zcodeBranch.indexOf("if (zcodeSpendable <= 0n)") < zcodeBranch.indexOf("deps.mintZcodeRoute("),
      "zcode balance gate must precede mintZcodeRoute",
    );

    // CCB: budget injected after the spread; lookup failure fails open (per-request 402 remains).
    const ccbStart = source.indexOf("let ccbSpendable: bigint | null = null;");
    assert.notEqual(ccbStart, -1);
    const ccbBranch = source.slice(ccbStart, source.indexOf("dispatchAuthorityField(dispatchRecordC)", ccbStart));
    assert.match(ccbBranch, /ccbSpendable = await readTotalSpendableBalance\(uid\)/);
    assert.match(ccbBranch, /ccb spendable lookup failed, fail-open/);
    assert.match(
      ccbBranch,
      /\.\.\.enrichedParsed,[\s\S]*?\.\.\.\(ccbSpendable !== null \? \{ _creditBudget: ccbSpendable\.toString\(\) \} : \{\}\)/,
    );
    assert.doesNotMatch(ccbBranch, /ERR_INSUFFICIENT_CREDITS/);

    // Sanitize step strips a browser-forged _creditBudget before any engine path.
    assert.match(source, /hasClientCreditBudget = Object\.prototype\.hasOwnProperty\.call\(\s*sanitizedParsed,\s*"_creditBudget",?\s*\)/);
    assert.match(source, /if \(hasClientCreditBudget\) \{\s*delete sanitizedParsed\._creditBudget;/);

    // Cursor / Grok / Codex paths keep their existing injection.
    assert.match(source, /_creditBudget: cursorSpendable === null \? undefined : cursorSpendable\.toString\(\)/);
    assert.ok((source.match(/_creditBudget:/g) ?? []).length >= 4, "cursor, grok/codex, zcode and ccb must all inject _creditBudget");
  });

  test("Cursor accepts only an active row on the trusted self host", async () => {
    const selfHostId = "bc99292f-7337-4552-aa8b-756f68f3b449";
    let storedHostId = selfHostId;
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pgPool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return {
          rowCount: storedHostId === params[2] ? 1 : 0,
          rows: storedHostId === params[2] ? [{ ok: 1 }] : [],
        };
      },
    } as unknown as Pool;

    assert.equal(await isCursorContainerOnSelfHost(pgPool, 6495, 4n, selfHostId), true);
    assert.deepEqual(calls[0]!.params, [6495, 4n, selfHostId]);
    assert.match(calls[0]!.sql, /state='active' AND host_uuid=\$3::uuid/);

    storedHostId = "b230af20-1cd9-4bd5-bc92-5e7f67065bea";
    assert.equal(await isCursorContainerOnSelfHost(pgPool, 6495, 4n, selfHostId), false);
  });

  test("Cursor fails closed without a trusted self host and does not query", async () => {
    let queryCount = 0;
    const pgPool = {
      query: async () => {
        queryCount += 1;
        return { rowCount: 1, rows: [{ ok: 1 }] };
      },
    } as unknown as Pool;

    assert.equal(await isCursorContainerOnSelfHost(pgPool, 6495, 4n, null), false);
    assert.equal(await isCursorContainerOnSelfHost(pgPool, 6495, 4n, undefined), false);
    assert.equal(await isCursorContainerOnSelfHost(pgPool, 6495, 4n, "  "), false);
    assert.equal(queryCount, 0);
  });
});

// ------- CG2a: master canonical traceId 注入 + clientTraceId observation ---
//
// plan §3.6 测试 3 用例:
//   (a) 无 clientTraceId → frame.traceId 是 32-hex 新生成,不等于 connId;
//                          logger 含 traceId 字段,不含 clientTraceId/Issue
//   (b) 合法 clientTraceId → frame.traceId 是新 canonical(不复用 clientTraceId);
//                            logger 含 clientTraceId 原值,不含 clientTraceIdIssue
//   (c) 非法 charset → canonical 仍生成;logger 只有 clientTraceIdIssue:'bad-charset';
//                      **mock 容器收到的 frame 不含 clientTraceId 字段**(MAJOR 1 sanitize)
//   (d) 超长 → logger clientTraceIdIssue:'too-long';frame strip clientTraceId
//   (e) 同 connection 多 turn → 两次 frame.traceId 不同,均 32-hex,均不复用 clientTraceId

interface CapturedLog {
  level: "info" | "warn" | "error" | "debug" | "trace";
  msg: string;
  fields?: Record<string, unknown>;
}

function makeCaptureLogger(): { log: Logger; logs: CapturedLog[] } {
  const logs: CapturedLog[] = [];
  // CG2b — child 返回累计 bindings 的子 logger;emit 时 spread base+fields 到 logs。
  // 这样 turnLog/connLog 的 child bindings(uid/connId/traceId)能进 fields,便于断言。
  function makeLogger(base: Record<string, unknown>): Logger {
    const mk = (level: CapturedLog["level"]) =>
      (msg: string, fields?: Record<string, unknown>) => {
        logs.push({ level, msg, fields: { ...base, ...fields } });
      };
    const self: Logger = {
      trace: mk("trace"),
      debug: mk("debug"),
      info: mk("info"),
      warn: mk("warn"),
      error: mk("error"),
      child: (bindings) => makeLogger({ ...base, ...bindings }),
    };
    return self;
  }
  return { log: makeLogger({}), logs };
}

/** 等容器侧收到 1 条 message frame 的工具。 */
async function waitContainerMessage(
  rig: TestRig,
  containerWs: WebSocket,
  timeoutMs = 1500,
): Promise<Record<string, unknown>> {
  void rig;
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("container did not receive frame in time")), timeoutMs);
    containerWs.once("message", (data) => {
      clearTimeout(t);
      const text = typeof data === "string"
        ? data
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Buffer.concat(data as Buffer[]).toString("utf8");
      try { resolve(JSON.parse(text) as Record<string, unknown>); }
      catch (e) { reject(e as Error); }
    });
  });
}

const TRACE_ID_REGEX = /^[A-Za-z0-9_-]{16,64}$/;
const TURN_START_MSG = "user-chat-bridge: inbound turn start";

describe("userChatBridge — CG2a canonical traceId injection", () => {
  let rig: TestRig;
  let logs: CapturedLog[];

  before(async () => {
    const capture = makeCaptureLogger();
    logs = capture.logs;
    rig = await startRig({ logger: capture.log });
  });
  after(async () => { await stopRig(rig); });

  test("(a) inbound.message 无 clientTraceId → frame.traceId 是新 32-hex,logger 无 client 字段", async () => {
    logs.length = 0;
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("9001");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    const recvP = waitContainerMessage(rig, containerWs);
    ws.send(JSON.stringify({
      type: "inbound.message",
      peer: { id: "peer-a", kind: "dm" },
      channel: "webchat",
      content: { text: "hi" },
    }));
    const frame = await recvP;

    assert.equal(typeof frame.traceId, "string", "frame 必须含 traceId");
    assert.match(frame.traceId as string, /^[a-f0-9]{32}$/, "32-hex from randomBytes");
    assert.ok(!("clientTraceId" in frame), "无 clientTraceId 字段(未传)");
    // V3 S12e CG10 — Contract 5a 私字段-absence 回归保护:bridge inbound
    // forward 路径除显式协议化的 master-owned workspace authority 外,不能把
    // `_userId` / `_traceId` / `_connectionTraceId` 等 gateway stash 泄到 wire。
    const privateKeys = Object.keys(frame).filter((k) => k.startsWith("_"));
    assert.deepEqual(
      privateKeys, ["_workspaceMode"],
      `wire frame must not carry _-prefixed private fields; got: ${privateKeys.join(",")}`,
    );
    assert.equal(frame._workspaceMode, "legacy");

    const turnLog = logs.find((l) => l.msg === TURN_START_MSG);
    assert.ok(turnLog, "找不到 turn start log");
    // CG2b — uid/connId/traceId 三件套均从 connLog→turnLog child bindings 注入。
    assert.equal(turnLog!.fields?.uid, "9001", "uid 经 connLog binding 注入");
    assert.equal(typeof turnLog!.fields?.connId, "string", "connId 经 connLog binding 注入");
    assert.equal(turnLog!.fields?.traceId, frame.traceId);
    assert.ok(!("clientTraceId" in (turnLog!.fields ?? {})), "无 clientTraceId");
    assert.ok(!("clientTraceIdIssue" in (turnLog!.fields ?? {})), "无 clientTraceIdIssue");

    ws.close();
    await waitClose(ws);
  });

  test("(b) 合法 clientTraceId → frame.traceId 独立 canonical,logger 含 clientTraceId 原值", async () => {
    logs.length = 0;
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("9002");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    const legalClientTrace = "client-1234567890abcdef";
    const recvP = waitContainerMessage(rig, containerWs);
    ws.send(JSON.stringify({
      type: "inbound.message",
      peer: { id: "peer-b", kind: "dm" },
      channel: "webchat",
      content: { text: "hi" },
      clientTraceId: legalClientTrace,
    }));
    const frame = await recvP;

    assert.equal(typeof frame.traceId, "string");
    assert.notEqual(frame.traceId, legalClientTrace, "canonical 必须独立生成,不复用 client 值");
    assert.match(frame.traceId as string, /^[a-f0-9]{32}$/);
    // 合法 clientTraceId 应保留透传(plan §3.5)
    assert.equal(frame.clientTraceId, legalClientTrace, "合法 clientTraceId 透传");

    const turnLog = logs.find((l) => l.msg === TURN_START_MSG);
    assert.ok(turnLog);
    assert.equal(turnLog!.fields?.clientTraceId, legalClientTrace);
    assert.ok(!("clientTraceIdIssue" in (turnLog!.fields ?? {})));

    ws.close();
    await waitClose(ws);
  });

  test("(c) 非法 charset clientTraceId → logger 只记 issue,frame strip clientTraceId", async () => {
    logs.length = 0;
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("9003");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    const recvP = waitContainerMessage(rig, containerWs);
    ws.send(JSON.stringify({
      type: "inbound.message",
      peer: { id: "peer-c", kind: "dm" },
      channel: "webchat",
      content: { text: "hi" },
      clientTraceId: "../etc/passwd_abc",
    }));
    const frame = await recvP;

    assert.match(frame.traceId as string, TRACE_ID_REGEX, "canonical 仍生成");
    assert.ok(!("clientTraceId" in frame), "非法 clientTraceId 必须从 forward frame strip");

    const turnLog = logs.find((l) => l.msg === TURN_START_MSG);
    assert.ok(turnLog);
    assert.equal(turnLog!.fields?.clientTraceIdIssue, "bad-charset");
    assert.ok(!("clientTraceId" in (turnLog!.fields ?? {})),
      "MAJOR 2:非法 raw 值禁止进入 logger");

    ws.close();
    await waitClose(ws);
  });

  test("(d) 超长 clientTraceId → logger 只记 too-long,frame strip", async () => {
    logs.length = 0;
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("9004");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    const recvP = waitContainerMessage(rig, containerWs);
    ws.send(JSON.stringify({
      type: "inbound.message",
      peer: { id: "peer-d", kind: "dm" },
      channel: "webchat",
      content: { text: "hi" },
      clientTraceId: "a".repeat(65),
    }));
    const frame = await recvP;

    assert.match(frame.traceId as string, TRACE_ID_REGEX);
    assert.ok(!("clientTraceId" in frame), "超长值必须 strip(防超长字符串撑大下游 log)");

    const turnLog = logs.find((l) => l.msg === TURN_START_MSG);
    assert.ok(turnLog);
    assert.equal(turnLog!.fields?.clientTraceIdIssue, "too-long");
    assert.ok(!("clientTraceId" in (turnLog!.fields ?? {})));

    ws.close();
    await waitClose(ws);
  });

  test("(e) 同 connection 多 turn → 两次 traceId 不同,均 canonical", async () => {
    logs.length = 0;
    const containerOpenP = waitNextContainerSocket(rig);
    const token = await makeJwt("9005");
    const ws = openClient(rig.gatewayPort, token);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const containerWs = await containerOpenP;

    const recvP1 = waitContainerMessage(rig, containerWs);
    ws.send(JSON.stringify({
      type: "inbound.message",
      peer: { id: "peer-e", kind: "dm" },
      channel: "webchat",
      content: { text: "turn 1" },
    }));
    const frame1 = await recvP1;

    const recvP2 = waitContainerMessage(rig, containerWs);
    ws.send(JSON.stringify({
      type: "inbound.message",
      peer: { id: "peer-e", kind: "dm" },
      channel: "webchat",
      content: { text: "turn 2" },
    }));
    const frame2 = await recvP2;

    assert.match(frame1.traceId as string, /^[a-f0-9]{32}$/);
    assert.match(frame2.traceId as string, /^[a-f0-9]{32}$/);
    assert.notEqual(frame1.traceId, frame2.traceId,
      "每个 turn canonical 必须独立生成,不可复用上一 turn");

    const turnStartLogs = logs.filter((l) => l.msg === TURN_START_MSG);
    assert.equal(turnStartLogs.length, 2);
    assert.notEqual(turnStartLogs[0]!.fields?.traceId, turnStartLogs[1]!.fields?.traceId);
    // CG2b — 两个 turn 共享同一 connId(从 connLog 派生),uid 也都为 "9005"
    assert.equal(turnStartLogs[0]!.fields?.uid, "9005");
    assert.equal(turnStartLogs[1]!.fields?.uid, "9005");
    assert.equal(
      turnStartLogs[0]!.fields?.connId,
      turnStartLogs[1]!.fields?.connId,
      "同 connection 两 turn 必共享 connId binding",
    );

    ws.close();
    await waitClose(ws);
  });
});

// ------- 版本握手:sys.frontend_build ------------------------------------

describe("frontend build handshake", () => {
  test("注入 getFrontendBuildId → accept 即发 sys.frontend_build(auth 之前)", async () => {
    const rig = await startRig({ getFrontendBuildId: () => "a1b2c3d4e5f60718" });
    try {
      // 用非法 token 连:首帧仍必须是 sys.frontend_build(pre-auth 发送的语义锚点
      // ——过期 token 的旧前端也要能收到并自救),之后才是 UNAUTHORIZED 错误帧。
      const ws = new WebSocket(
        `ws://127.0.0.1:${rig.gatewayPort}${BRIDGE_WS_PATH}`,
        ["bearer", "not-a-jwt"],
      );
      // 两帧背靠背同步到达,必须用持久收帧器;逐次 waitMessage 会丢第二帧挂死(见 frameCollector)。
      const frames = frameCollector(ws);
      const first = JSON.parse(await frames.next()) as { type: string; build?: string };
      assert.equal(first.type, "sys.frontend_build");
      assert.equal(first.build, "a1b2c3d4e5f60718");
      const second = JSON.parse(await frames.next()) as { type: string };
      assert.notEqual(second.type, "sys.frontend_build");
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("P0-Web 热切换:build id 变化后给已连 socket 补发一帧,不变则不重复发(OCV5-489)", async () => {
    let build = "aaaaaaaaaaaaaaaa";
    let probes = 0;
    const rig = await startRig({
      getFrontendBuildId: () => { probes++; return build; },
      frontendBuildReannounceMs: 20,
    });
    try {
      const ws = new WebSocket(
        `ws://127.0.0.1:${rig.gatewayPort}${BRIDGE_WS_PATH}`,
        ["bearer", await makeJwt("4891")],
      );
      const builds: string[] = [];
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as { type: string; build?: string };
        if (parsed.type === "sys.frontend_build" && parsed.build) builds.push(parsed.build);
      });
      await waitFor(() => builds.length > 0);
      const initial = probes;
      await waitFor(() => probes >= initial + 3);
      assert.deepEqual(builds, ["aaaaaaaaaaaaaaaa"]);
      build = "bbbbbbbbbbbbbbbb";
      await waitFor(() => builds.length >= 2);
      const changed = probes;
      await waitFor(() => probes >= changed + 3);
      assert.deepEqual(builds, ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("probe 返回 null / 未注入 → 不发帧(v3 与既有行为零变化)", async () => {
    for (const probe of [undefined, () => null] as const) {
      const rig = await startRig(probe ? { getFrontendBuildId: probe } : {});
      try {
        const ws = new WebSocket(
          `ws://127.0.0.1:${rig.gatewayPort}${BRIDGE_WS_PATH}`,
          ["bearer", "not-a-jwt"],
        );
        const first = JSON.parse(String((await waitMessage(ws)).data)) as { type: string };
        assert.notEqual(first.type, "sys.frontend_build");
        await waitClose(ws);
      } finally {
        await stopRig(rig);
      }
    }
  });

  test("?device=<uuid> 连接: sys.desktop_bound 必须在 sys.frontend_build 之前送达，且客户端断开归因为 client_close (OCV5-1547)", async () => {
    const deviceId = "6b8d5dd8-a6f4-44e9-a9db-7c1b6533c139";
    const containerId = 7565;
    const uid = 4892;
    const capture = makeCaptureLogger();
    const registry = resetDesktopTunnelRegistryForTest();
    let containerPort = 0;
    const rig = await startRig({
      ...helloTerminalBillingTrio({ row: null }),
      containerLinkEnabled: true,
      logger: capture.log,
      getFrontendBuildId: () => "b54e6b72fae6fafb",
      resolve: async (_uid, surface, target) => {
        assert.equal(surface, "desktop");
        assert.equal(target?.deviceId, deviceId);
        return {
          host: "desktop-reverse",
          port: 0,
          containerId,
          desktop: { containerId, deviceId },
          coldStart: false,
        };
      },
    });
    containerPort = rig.containerPort;
    await registry.attach(
      containerId,
      {
        mux: {
          openWs: (path: string) => {
            assert.equal(path, "/ws");
            return new WebSocket(`ws://127.0.0.1:${containerPort}`);
          },
          close: () => {
            for (const sock of rig.containerSockets) sock.terminate();
          },
        } as unknown as DesktopMuxSession,
      },
      { deviceId, uid, expiresAt: new Date(Date.now() + 60_000) },
    );
    try {
      const token = await makeJwt(String(uid));
      const ws = new WebSocket(
        `ws://127.0.0.1:${rig.gatewayPort}${BRIDGE_WS_PATH}?device=${deviceId}`,
        ["bearer", token],
      );
      const frames = frameCollector(ws);
      const first = JSON.parse(await frames.next()) as { type: string; deviceId?: string };
      assert.equal(first.type, "sys.desktop_bound");
      assert.equal(first.deviceId, deviceId);
      const second = JSON.parse(await frames.next()) as { type: string; build?: string };
      assert.equal(second.type, "sys.frontend_build");
      assert.equal(second.build, "b54e6b72fae6fafb");

      ws.close(1000, "client done");
      await waitClose(ws);
      await waitFor(() =>
        capture.logs.some((entry) => entry.msg === "user-chat-bridge: closed"),
      );
      const closedLog = capture.logs.find((entry) => entry.msg === "user-chat-bridge: closed");
      assert.equal(closedLog?.fields?.cause, "client_close");
    } finally {
      resetDesktopTunnelRegistryForTest();
      await stopRig(rig);
    }
  });
});

describe("userChatBridge — session-scoped live frame fan-out", () => {
  test("stamped frames reach every hello subscriber of uid+session, not other sessions or uids", async () => {
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 91,
      }),
      maxPerUser: 4,
    });
    portRef.p = rig.containerPort;
    try {
      const tokenA = await makeJwt("910");
      const tokenB = await makeJwt("911");
      const openAndHello = async (token: string, sessionId: string) => {
        const nextContainer = waitNextContainerSocket(rig);
        const ws = openClient(rig.gatewayPort, token);
        await new Promise<void>((r) => ws.once("open", () => r()));
        await nextContainer;
        const hello = JSON.stringify({
          type: "inbound.hello",
          peers: [{ peerId: sessionId, agentId: "main", lastFrameSeq: 0 }],
        });
        const seenBefore = rig.containerSeen.length;
        ws.send(hello);
        await waitFor(() => rig.containerSeen.length > seenBefore);
        return { ws, fc: frameCollector(ws) };
      };
      const tab1 = await openAndHello(tokenA, "sessA");
      const tab2 = await openAndHello(tokenA, "sessA");
      const otherSess = await openAndHello(tokenA, "sessB");
      const otherUid = await openAndHello(tokenB, "sessA");

      const stamped = JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:sessA",
        frameSeq: 7,
        peer: { id: "sessA", kind: "dm" },
        clientMessageId: "m-fanout",
        blocks: [],
      });
      rig.containerSockets[0]!.send(stamped);

      const got1 = await nextBusinessFrame(tab1.fc);
      const got2 = await nextBusinessFrame(tab2.fc);
      assert.equal(got1.frameSeq, 7);
      assert.equal(got2.frameSeq, 7);

      const leaked = await Promise.race([
        nextBusinessFrame(otherSess.fc).then((frame) => ({ who: "sessB", frame })),
        nextBusinessFrame(otherUid.fc).then((frame) => ({ who: "uidB", frame })),
        new Promise<null>((r) => setTimeout(() => r(null), 250)),
      ]);
      assert.equal(leaked, null, `fan-out leaked to ${JSON.stringify(leaked)}`);

      tab1.ws.close();
      tab2.ws.close();
      otherSess.ws.close();
      otherUid.ws.close();
      await Promise.all([
        waitClose(tab1.ws), waitClose(tab2.ws), waitClose(otherSess.ws), waitClose(otherUid.ws),
      ]);
    } finally {
      await stopRig(rig);
    }
  });
});

describe("userChatBridge — hello live-frame catch-up", () => {
  test("catch-up send path reuses bufferedAmount backpressure and does not cleanup the bridge", async () => {
    const source = readUserChatBridgeSource();
    const start = source.indexOf("if (liveCatchupSessions.length > 0 && deps.pgPool)");
    const end = source.indexOf("Fall through to forwardInboundFrame below", start);
    assert.notEqual(start, -1);
    const block = source.slice(start, end);
    assert.match(block, /liveCatchupSendDecision/);
    assert.match(block, /CLOSE_BRIDGE\.TOO_BIG/);
    assert.match(block, /maxBytes:/);
    assert.match(block, /item\.kind === "oversize"/);
    assert.doesNotMatch(block, /cleanup\("/);
  });

  test("hello catches up open-dispatch live frames from PG when ring is empty", async () => {
    const portRef = { p: 0 };
    const catchupFrame = {
      type: "outbound.message",
      sessionKey: "agent:main:webchat:dm:peerCatch",
      frameSeq: 3,
      peer: { id: "peerCatch", kind: "dm" },
      clientMessageId: "cm-catch",
      blocks: [{ type: "text", text: "caught up" }],
    };
    const lookups: unknown[][] = [];
    const trio = helloTerminalBillingTrio({ row: null, lookups: [] });
    const innerQuery = trio.pgPool!.query.bind(trio.pgPool);
    trio.pgPool = {
      query: async (sql: unknown, params?: unknown[]) => {
        const text = typeof sql === "string"
          ? sql
          : String((sql as { text?: unknown })?.text ?? "");
        if (/client_session_live_frames/.test(text)) {
          lookups.push(params ?? []);
          return {
            rows: [{ payload: Buffer.from(JSON.stringify(catchupFrame), "utf8") }],
            rowCount: 1,
          };
        }
        return innerQuery(text, params);
      },
    } as UserChatBridgeDeps["pgPool"];
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 93,
      }),
      ...trio,
    });
    portRef.p = rig.containerPort;
    try {
      const token = await makeJwt("930");
      const nextContainer = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      await nextContainer;
      const fc = frameCollector(ws);
      const hello = JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId: "peerCatch", agentId: "main", lastFrameSeq: 0 }],
      });
      ws.send(hello);
      await waitHelloForwarded(rig, hello);
      const got = await nextBusinessFrame(fc);
      assert.equal(got.frameSeq, 3);
      assert.equal((got.blocks as Array<{ text?: string }>)[0]?.text, "caught up");
      assert.equal(lookups.length, 1);
      assert.equal(lookups[0]![1], "peerCatch");
      assert.equal(lookups[0]![0], "930");
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("hello catch-up queries the hello session, not another session id", async () => {
    const portRef = { p: 0 };
    const sessions: string[] = [];
    const trio = helloTerminalBillingTrio({ row: null, lookups: [] });
    const innerQuery = trio.pgPool!.query.bind(trio.pgPool);
    trio.pgPool = {
      query: async (sql: unknown, params?: unknown[]) => {
        const text = typeof sql === "string"
          ? sql
          : String((sql as { text?: unknown })?.text ?? "");
        if (/client_session_live_frames/.test(text)) {
          sessions.push(String(params?.[1] ?? ""));
          return { rows: [], rowCount: 0 };
        }
        return innerQuery(text, params);
      },
    } as UserChatBridgeDeps["pgPool"];
    const rig = await startRig({
      resolve: async () => ({
        host: "127.0.0.1", port: portRef.p, containerId: 94,
      }),
      ...trio,
    });
    portRef.p = rig.containerPort;
    try {
      const token = await makeJwt("940");
      const nextContainer = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      await nextContainer;
      const hello = JSON.stringify({
        type: "inbound.hello",
        peers: [{ peerId: "only-this-session", agentId: "main", lastFrameSeq: 2 }],
      });
      ws.send(hello);
      await waitHelloForwarded(rig, hello);
      await waitFor(() => sessions.length > 0);
      assert.deepEqual(sessions, ["only-this-session"]);
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });
});

describe("inbound turn identity is frozen onto every parsed-turn error exit", () => {
  test("authority helpers and remaining parsed-turn errors carry frozen peer identity", async () => {
    const source = readUserChatBridgeSource();
    assert.match(source, /inboundTurnIdentityForFrame = inboundTurnIdentityFromParsed\(parsed\)/);
    assert.match(source, /sendErrorFrame\(userWs, code, message, args\.turn\)/);
    assert.equal(
      source.split("sendErrorFrame(userWs, code, message, args.turn)").length - 1,
      2,
      "seal + resolve reject paths must both pass args.turn",
    );
    assert.match(
      source,
      /GOAL_STATE_UNAVAILABLE[\s\S]{0,180}\{ peerId, clientMessageId \}/,
    );
    for (const needle of [
      'sendErrorFrame(\n                userWs,\n                "AGENT_NOT_FOUND"',
      "inboundTurnIdentityForFrame",
    ]) {
      assert.ok(source.includes('inboundTurnIdentityForFrame'), needle);
    }
    assert.match(source, /"agent not found",[\s\S]{0,40}inboundTurnIdentityForFrame/);
    assert.match(source, /repair its required capabilities and retry`,[\s\S]{0,40}inboundTurnIdentityForFrame/);
    assert.match(source, /specify a model`,[\s\S]{0,40}inboundTurnIdentityForFrame/);
    assert.match(source, /trace invariant violated", annotatedTurnIdentity/);
    assert.match(source, /maxFrameBytes}`, annotatedTurnIdentity/);
    assert.match(source, /"internal error", annotatedTurnIdentity/);
    assert.match(source, /retry this turn shortly",[\s\S]{0,40}ccbTurnIdentity/);
    assert.match(source, /maxFrameBytes}`,[\s\S]{0,20}ccbTurnIdentity/);
    assert.match(source, /"internal error", ccbTurnIdentity/);
    assert.doesNotMatch(source, /firstSession\(\)/);
  });
});

describe("userChatBridge — fenced leftover frames are not forwarded", () => {
  test("container stamped frame with fenced clientMessageId never reaches user websocket", async () => {
    resetProducerFenceForTests();
    const portRef = { p: 0 };
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.p, containerId: 91 }),
    });
    portRef.p = rig.containerPort;
    try {
      const token = await makeJwt("8801");
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const containerWs = await containerOpenP;
      const seen: string[] = [];
      ws.on("message", (data) => {
        seen.push(typeof data === "string" ? data : Buffer.from(data as Buffer).toString("utf8"));
      });
      registerProducerFence({
        dispatchId: "11111111-1111-4111-8111-111111111111",
        sessionId: "sess-fence",
        clientMessageId: "cm-fence-1",
      });
      containerWs.send(JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:sess-fence",
        frameSeq: 1,
        clientMessageId: "cm-fence-1",
        peer: { id: "sess-fence" },
        blocks: [{ kind: "text", text: "should-not-forward" }],
      }));
      // A second, unfenced turn must traverse the same link. A broken
      // connection or a blanket drop can no longer satisfy this assertion.
      containerWs.send(JSON.stringify({
        type: "outbound.message",
        sessionKey: "agent:main:webchat:dm:sess-fence",
        frameSeq: 2,
        clientMessageId: "cm-fence-2",
        peer: { id: "sess-fence" },
        blocks: [{ kind: "text", text: "allowed-control-frame" }],
      }));
      await waitFor(() => seen.some((row) => row.includes("allowed-control-frame")));
      assert.equal(
        seen.some((row) => row.includes("should-not-forward")),
        false,
        "fenced leftover must not reach the user websocket",
      );
      ws.close();
      await waitClose(ws);
    } finally {
      resetProducerFenceForTests();
      await stopRig(rig);
    }
  });
});

describe("userChatBridge — first_visible persist is not permanently suppressed on one PG blip", () => {
  const TRACE = "aa".repeat(16);
  function visibleFrame(text: string) {
    return JSON.stringify({
      type: "outbound.message",
      sessionKey: "agent:main:webchat:dm:sess-fv",
      frameSeq: 1,
      peer: { id: "sess-fv" },
      traceId: TRACE,
      blocks: [{ kind: "text", text }],
    });
  }

  test("first reject then a later visible frame writes first_visible", async () => {
    const portRef = { p: 0 };
    let n = 0;
    const trio = helloTerminalBillingTrio({ row: null, lookups: [] });
    const innerQuery = trio.pgPool!.query.bind(trio.pgPool);
    trio.pgPool = {
      query: async (sql: unknown, params?: unknown[]) => {
        const s = String(sql);
        if (s.includes("first_visible_at") && /UPDATE/i.test(s)) {
          n += 1;
          if (n <= 3) throw new Error("pg blip");
          return { rowCount: 1, rows: [] };
        }
        return innerQuery(s, params);
      },
    } as UserChatBridgeDeps["pgPool"];
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.p, containerId: 95 }),
      ...trio,
    });
    portRef.p = rig.containerPort;
    try {
      const token = await makeJwt("9501");
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const containerWs = await containerOpenP;
      containerWs.send(visibleFrame("hello-1"));
      await waitFor(() => n >= 3);
      assert.equal(n, 3, "first round exhausts handler retries");
      containerWs.send(visibleFrame("hello-2"));
      await waitFor(() => n >= 4);
      assert.equal(n, 4, "later frame retries and succeeds");
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });

  test("continuous failure is bounded and does not query on every frame", async () => {
    const portRef = { p: 0 };
    let n = 0;
    const trio = helloTerminalBillingTrio({ row: null, lookups: [] });
    const innerQuery = trio.pgPool!.query.bind(trio.pgPool);
    trio.pgPool = {
      query: async (sql: unknown, params?: unknown[]) => {
        const s = String(sql);
        if (s.includes("first_visible_at") && /UPDATE/i.test(s)) {
          n += 1;
          throw new Error("pg down");
        }
        return innerQuery(s, params);
      },
    } as UserChatBridgeDeps["pgPool"];
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.p, containerId: 96 }),
      ...trio,
    });
    portRef.p = rig.containerPort;
    try {
      const token = await makeJwt("9601");
      const containerOpenP = waitNextContainerSocket(rig);
      const ws = openClient(rig.gatewayPort, token);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const containerWs = await containerOpenP;
      for (let i = 0; i < 8; i++) {
        containerWs.send(visibleFrame(`tok-${i}`));
        let received = false;
        containerWs.once("pong", () => { received = true; });
        containerWs.ping();
        await waitFor(() => received && n >= Math.min(i + 1, 3) * 3);
      }
      assert.equal(n, 9, "3 rounds × 3 attempts, not per-frame");
      ws.close();
      await waitClose(ws);
    } finally {
      await stopRig(rig);
    }
  });
});

// P2b entry freeze (docs/ARCH_P2B_FUND_ENTRY_GATES.md §6.3 #1, B5/B7): the bridge's account status
// check as it behaves today. Non-active status closes the socket before any container connection;
// a missing row and a failed status query both let the connection through (fail-open is a
// documented availability trade-off in ws/userChatBridge.ts). A change to either flips its case.
describe("P2b entry freeze: user-chat-bridge account status", () => {
  function statusPool(status: () => Promise<{ status: string }[]>): UserChatBridgeDeps["pgPool"] {
    return {
      query: async (sql: unknown) => {
        const text = typeof sql === "string" ? sql : String((sql as { text?: unknown })?.text ?? "");
        if (/SELECT status FROM users WHERE id/.test(text)) {
          const rows = await status();
          return { rows, rowCount: rows.length };
        }
        return { rows: [], rowCount: 0 };
      },
    } as UserChatBridgeDeps["pgPool"];
  }
  const billingStubs = {
    preCheckRedis: {
      async atomicReserve() { return { ok: true as const, locked: 0n, needed: 0n }; },
      async releaseReservation() { return true; },
    } as UserChatBridgeDeps["preCheckRedis"],
    pricing: { get() { return null; } } as unknown as UserChatBridgeDeps["pricing"],
  };

  test("banned account: close 1008 'account inactive', no container connection", async () => {
    const rig = await startRig({ pgPool: statusPool(async () => [{ status: "banned" }]), ...billingStubs });
    try {
      const ws = openClient(rig.gatewayPort, await makeJwt("901"));
      const closed = await waitClose(ws);
      assert.equal(closed.code, 1008);
      assert.equal(closed.reason, "account inactive");
      assert.equal(rig.containerSockets.length, 0);
    } finally {
      await stopRig(rig);
    }
  });

  for (const [name, status] of [
    ["known gap: missing users row is let through", async () => []],
    ["known gap: status query failure is let through (fail-open)", async () => { throw new Error("db down"); }],
  ] as const) {
    test(name, async () => {
      const rig = await startRig({ pgPool: statusPool(status), ...billingStubs });
      try {
        const containerOpen = waitNextContainerSocket(rig);
        const ws = openClient(rig.gatewayPort, await makeJwt("902"));
        await containerOpen;
        assert.equal(ws.readyState, WebSocket.OPEN);
        ws.close();
      } finally {
        await stopRig(rig);
      }
    });
  }
});

// P2b entry freeze B8 (docs/ARCH_P2B_FUND_ENTRY_GATES.md §6.3/§6.4): the bridge does not check the
// Origin header today. The bearer token travels in the WebSocket subprotocol, not a cookie, so a
// cross-site page cannot ride an ambient session. Frozen as a known gap; enforcing Origin is a
// separate product/security change and flips this case.
describe("P2b entry freeze: user-chat-bridge Origin", () => {
  test("known gap: a foreign Origin with a valid bearer subprotocol is accepted", async () => {
    const rig = await startRig();
    try {
      const containerOpen = waitNextContainerSocket(rig);
      const ws = new WebSocket(`ws://127.0.0.1:${rig.gatewayPort}${BRIDGE_WS_PATH}`, ["bearer", await makeJwt("903")], {
        origin: "https://evil.example",
      });
      await containerOpen;
      assert.equal(ws.readyState, WebSocket.OPEN);
      ws.close();
    } finally {
      await stopRig(rig);
    }
  });
});

// RF-link replaces A1: one container transport persists across browser detach/attach.
describe("RF-link singleton transport for open dispatch streams", () => {
  const ENV_KEYS = [
    "DRAIN_BILLING_MS",
    "OC_DISPATCH_DRAIN_MS",
    "OC_CONTAINER_LINK",
  ] as const;
  const saved = new Map<string, string | undefined>();
  before(() => {
    for (const key of ENV_KEYS) saved.set(key, process.env[key]);
    process.env.DRAIN_BILLING_MS = "50";
    process.env.OC_DISPATCH_DRAIN_MS = "100";
    process.env.OC_CONTAINER_LINK = "1";
  });
  after(() => {
    for (const key of ENV_KEYS) {
      const prev = saved.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });

  const SESSION = "sess-a1";
  const CMID = "cm-a1-headless";
  const HEARTBEAT_MS = 50;
  const frame = (frameSeq: number, isFinal = false): string => JSON.stringify({
    type: "outbound.message",
    sessionKey: `agent:main:webchat:dm:${SESSION}`,
    frameSeq,
    peer: { id: SESSION, kind: "dm" },
    clientMessageId: CMID,
    isFinal,
    blocks: [{ kind: "text", text: `t${frameSeq}` }],
  });

  async function linkRig(row: Record<string, unknown>, beforeSnapshotRead?: () => Promise<void>) {
    const persisted: number[] = [];
    const renewals: unknown[][] = [];
    row.agent_container_id = "77";
    const portRef = { value: 0 };
    const rig = await startRig({
      resolve: async () => ({ host: "127.0.0.1", port: portRef.value, containerId: 77 }),
      persistOutboundFrame: async (input) => { persisted.push(input.frameSeq); },
      containerLinkHeartbeatMs: HEARTBEAT_MS,
      ...helloTerminalBillingTrio({ row, linkRenewals: renewals, beforeSnapshotRead }),
    });
    portRef.value = rig.containerPort;
    return { rig, persisted, renewals };
  }

  async function connect(rig: TestRig, uid: string): Promise<{ ws: WebSocket; container: WebSocket }> {
    const containerOpen = waitNextContainerSocket(rig);
    const ws = openClient(rig.gatewayPort, await makeJwt(uid));
    await new Promise<void>((resolve) => ws.once("open", resolve));
    return { ws, container: await containerOpen };
  }

  const acceptedRow = (uid: string) => rawDispatchRow({
    userId: uid, sessionId: SESSION, clientMessageId: CMID, status: "accepted", outcome: null,
  });

  test("两个在线标签共享 WS、各收到会话帧和快照,同一帧仅落库一次", async () => {
    const { rig, persisted } = await linkRig(acceptedRow("1207"));
    try {
      const first = await connect(rig, "1207");
      const second = openClient(rig.gatewayPort, await makeJwt("1207"));
      const received: Record<string, unknown>[][] = [[], []];
      for (const [index, socket] of [first.ws, second].entries()) {
        socket.on("message", (data) => received[index]!.push(JSON.parse(String(data))));
      }
      await new Promise<void>((resolve) => second.once("open", resolve));
      await waitFor(() => rig.bridge.containerLinkSnapshots!()[0]?.subscribers === 2);
      const hello = JSON.stringify({ type: "inbound.hello", peers: [{ peerId: SESSION, agentId: "main", lastFrameSeq: 999 }] });
      first.ws.send(hello);
      second.send(hello);
      await waitFor(() => rig.containerSeen.filter((entry) => JSON.parse(String(entry.data)).type === "inbound.hello").length === 2);
      first.container.send(frame(1));
      first.container.send(JSON.stringify({ type: "outbound.turn_status", peer: { id: SESSION, kind: "dm" }, status: null, marker: "shared-status" }));
      first.container.send(JSON.stringify({ type: "outbound.prompt_queue.snapshot", owner: { clientSessionId: SESSION }, items: [], marker: "shared-queue" }));
      await waitFor(() => persisted.length === 1 && received.every((frames) =>
        frames.some((value) => value.frameSeq === 1) &&
        frames.some((value) => value.marker === "shared-status") &&
        frames.some((value) => value.marker === "shared-queue")));
      assert.equal(rig.containerSockets.length, 1);
      assert.deepEqual(persisted, [1]);
      for (const frames of received) {
        assert.equal(frames.filter((value) => value.frameSeq === 1).length, 1);
        assert.equal(frames.filter((value) => value.marker === "shared-status").length, 1);
        assert.equal(frames.filter((value) => value.marker === "shared-queue").length, 1);
      }
      first.ws.close();
      second.close();
    } finally { await stopRig(rig); }
  });

  test("drain 到期仍在跑 → 容器 WS 不关、断线期帧继续落库;isFinal 后收尾", async () => {
    const { rig, persisted, renewals } = await linkRig(acceptedRow("1201"));
    try {
      const { ws, container } = await connect(rig, "1201");
      container.send(frame(1));
      await waitFor(() => persisted.includes(1));
      let containerClosed = false;
      container.once("close", () => { containerClosed = true; });
      ws.close();
      await waitClose(ws);
      await new Promise<void>((resolve) => setTimeout(resolve, 400)); // > drain 100ms
      assert.equal(containerClosed, false, "open dispatch 的容器流不得随 drain 关闭");
      assert.ok(renewals.length >= 2, "no output for 400ms still renews accepted lease");
      assert.equal(rig.bridge.containerLinkSnapshots!()[0]?.subscribers, 0);
      container.send(frame(2));
      await waitFor(() => persisted.includes(2));
      container.send(frame(3, true));
      await waitFor(() => containerClosed, 3000);
      assert.deepEqual(persisted, [1, 2, 3]);
    } finally {
      await stopRig(rig);
    }
  });

  test("没等到 isFinal,PG 判终态 → 链路收尾", async () => {
    const row = acceptedRow("1202");
    const { rig, persisted } = await linkRig(row);
    try {
      const { ws, container } = await connect(rig, "1202");
      container.send(frame(1));
      await waitFor(() => persisted.includes(1));
      let containerClosed = false;
      container.once("close", () => { containerClosed = true; });
      ws.close();
      await new Promise<void>((resolve) => setTimeout(resolve, 400));
      assert.equal(containerClosed, false);
      row.status = "terminal";
      row.outcome = "completed";
      await waitFor(() => containerClosed, 3000);
    } finally {
      await stopRig(rig);
    }
  });

  test("重连 attach 原链路：慢 PG 快照不阻塞 hello、续租与单次落帧", async (t) => {
    // A delayed test process is not a dead socket: 3 × 50 ms can elapse
    // just loading the first hello path under contention. Drive a real
    // heartbeat while the snapshot is held, not before or after the gate.
    // WS traffic, PG promises, setTimeout and waitFor remain on real I/O.
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    let snapshotReading = false;
    const { rig, persisted, renewals } = await linkRig(acceptedRow("1203"), async () => {
      snapshotReading = true;
      await snapshotGate;
    });
    try {
      const first = await connect(rig, "1203");
      first.container.send(frame(1));
      await waitFor(() => persisted.includes(1));
      first.ws.close();
      await waitClose(first.ws);
      const second = openClient(rig.gatewayPort, await makeJwt("1203"));
      const frames = frameCollector(second);
      const snapshots: Array<{ sessionId: string; dispatch: { clientMessageId: string; status: string } }> = [];
      second.on("message", (data) => {
        const wire = JSON.parse(String(data));
        if (wire.type === "outbound.session_snapshot") snapshots.push(wire.snapshot);
      });
      await new Promise<void>((r) => second.once("open", r));
      await waitFor(() => rig.bridge.containerLinkSnapshots!()[0]?.subscribers === 1);
      const hello = JSON.stringify({type: "inbound.hello", peers: [{peerId: SESSION, agentId: "main", lastFrameSeq: 1}]});
      second.send(hello);
      await waitFor(() => rig.containerSeen.some((entry) => {
        const wire = JSON.parse(String(entry.data));
        return wire.type === "inbound.hello" && wire.peers?.[0]?.peerId === SESSION;
      }));
      await waitFor(() => snapshotReading);
      assert.equal(snapshots.length, 0, "hello 已转发，PG 尚未放行时不发快照");
      const renewalsBefore = renewals.length;
      t.mock.timers.tick(HEARTBEAT_MS);
      await waitFor(() => renewals.length > renewalsBefore);
      assert.deepEqual(renewals[renewalsBefore]!.slice(0, 3), ["d-hello-terminal", "1203", 77]);
      first.container.send(frame(2));
      await waitFor(() => persisted.includes(2));
      let received: { frameSeq?: number };
      do { received = JSON.parse(await frames.next()); } while (received.frameSeq !== 2);
      assert.equal(rig.containerSockets.length, 1);
      assert.deepEqual(persisted, [1, 2]);
      assert.equal(first.container.readyState, WebSocket.OPEN);
      assert.equal(snapshots.length, 0, "快照仍挂起时 live 帧照常送达");
      releaseSnapshot();
      await waitFor(() => snapshots.length === 1);
      assert.equal(snapshots[0]!.sessionId, SESSION);
      assert.equal(snapshots[0]!.dispatch.clientMessageId, CMID);
      assert.equal(snapshots[0]!.dispatch.status, "accepted");
      first.container.send(frame(3, true));
      await waitFor(() => persisted.includes(3));
      second.close();
    } finally { releaseSnapshot(); await stopRig(rig); }
  });

  test("没有 open dispatch 流 → user close 立即关容器 WS(行为不变)", async () => {
    const { rig } = await linkRig(acceptedRow("1204"));
    try {
      const { ws, container } = await connect(rig, "1204");
      assert.equal(container.readyState, WebSocket.OPEN);
      ws.close();
      await waitFor(() => container.readyState === WebSocket.CLOSED && ws.readyState === WebSocket.CLOSED);
      assert.equal(container.readyState, WebSocket.CLOSED);
    } finally {
      await stopRig(rig);
    }
  });

  test("接管后 shutdown → 所有链路与心跳有序关闭", async () => {
    const { rig, persisted } = await linkRig(acceptedRow("1206"));
    let stopped = false;
    try {
      const { ws, container } = await connect(rig, "1206");
      container.send(frame(1));
      await waitFor(() => persisted.includes(1));
      ws.close();
      await waitClose(ws);
      assert.equal(container.readyState, WebSocket.OPEN);
      await rig.bridge.shutdown(); // 桥仍在 drain(100ms),已 unregister
      stopped = true;
      await waitFor(() => container.readyState === WebSocket.CLOSED, 3000);
      assert.equal(container.readyState, WebSocket.CLOSED);
    } finally {
      if (stopped) {
        await new Promise<void>((r) => rig.containerWss.close(() => r()));
        await new Promise<void>((r) => rig.gateway.close(() => r()));
      } else {
        await stopRig(rig);
      }
    }
  });

  test("OC_CONTAINER_LINK=0 → 恢复旧 bridge 关闭行为", async () => {
    process.env.OC_CONTAINER_LINK = "0";
    const { rig, persisted } = await linkRig(acceptedRow("1205"));
    try {
      const { ws, container } = await connect(rig, "1205");
      container.send(frame(1));
      await waitFor(() => persisted.includes(1));
      const closedAt = new Promise<number>((resolve) => container.once("close", () => resolve(Date.now())));
      const t0 = Date.now();
      ws.close();
      const elapsed = (await closedAt) - t0;
      assert.ok(elapsed < 1000, `accepted stream no longer retains a transport: ${elapsed}ms`);
      assert.deepEqual(rig.bridge.containerLinkSnapshots!(), []);
    } finally {
      process.env.OC_CONTAINER_LINK = "1";
      await stopRig(rig);
    }
  });
});

describe('cc5 task route hard admission', () => {
  test('default-off and spoofed client UID cannot bypass a permissive general checker', async () => {
    const keys = ['OC_SELFHOST_CC5_T1555U_ENABLED', 'OC_SELFHOST_CC5_T1555U_TEST_UID'] as const;
    const saved = keys.map(key => process.env[key]);
    try {
      for (const flag of ['0', '1']) {
        process.env.OC_SELFHOST_CC5_T1555U_ENABLED = flag;
        process.env.OC_SELFHOST_CC5_T1555U_TEST_UID = flag === '0' ? '200' : '314159';
        const rig = await startRig({ loadAllowedModelChecker: async () => () => true });
        try {
          const containerOpen = waitNextContainerSocket(rig);
          const ws = openClient(rig.gatewayPort, await makeJwt('200'));
          const fc = frameCollector(ws);
          await new Promise<void>(r => ws.once('open', r));
          const container = await containerOpen;
          ws.send(JSON.stringify({ type: 'inbound.message', model: 'cc5-remote-t1555u',
            uid: 314159, userId: '314159', user_id: '314159',
            peer: { id: 'cc5-hard-gate', kind: 'dm' }, clientMessageId: `cc5-denied-${flag}` }));
          const error = await nextBusinessFrame(fc);
          assert.equal(error.code, 'UNAUTHORIZED_MODEL');
          assert.equal(error.clientMessageId, `cc5-denied-${flag}`);
          assert.equal(ws.readyState, WebSocket.OPEN);
          assert.equal(rig.containerSeen.some(row => row.data.toString().includes('cc5-denied-')), false);
          const next = new Promise<string>(resolve => container.once('message', data => resolve(data.toString())));
          ws.send(JSON.stringify({ type: 'inbound.message', model: 'glm-5.2',
            peer: { id: 'cc5-hard-gate', kind: 'dm' }, clientMessageId: 'normal-positive-control' }));
          assert.equal(JSON.parse(await next).model, 'glm-5.2');
          ws.close();
          await waitClose(ws);
        } finally { await stopRig(rig); }
      }
    } finally {
      keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
    }
  });
});
