import {fixtureSwitchQuote,fixtureExecutionModel} from "./model-switch-cost-fixture.mjs";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, sep } from "node:path";
import { WebSocketServer } from "ws";
import {
  BASH_CMD,
  BOARD_SESSION,
  CSV_BODY,
  CSV_NAME,
  CSV_PATH,
  DASHBOARD_HTML,
  OLD_SESSION,
  OLD_TS,
  READ_PATH,
  STAGE_TEXT,
  WAIT_SESSION,
  answerText,
} from "./process-disclosure-story.mjs";

const CSV_URL = "/api/media-signed?t=inventory-board";
const OLDER_CURSOR = "inventory-older-1";

function streamGapMs() {
  const value = Number(process.env.OC_E2E_STREAM_GAP_MS || 160);
  return Number.isFinite(value) && value >= 0 ? value : 160;
}

function row(seq, id, role, text, extra = {}) {
  const owner = extra._clientMessageId;
  return {
    id,
    role,
    text,
    ts: extra.ts ?? OLD_TS,
    _source: "server",
    _orderSeq: seq,
    _seq: seq,
    _timelineRecord: true,
    _timelineUnitKey: extra._timelineUnitKey || `unit:${seq}:${id}`,
    ...(owner ? { _turnOwnerId: owner } : {}),
    ...extra,
  };
}

function stamp(messages, startSeq) {
  return messages.map((message, index) => {
    const seq = startSeq + index;
    const owner = message._clientMessageId;
    return {
      ...message,
      _orderSeq: seq,
      _seq: seq,
      _timelineRecord: true,
      _timelineUnitKey: `unit:${seq}:${message.id}`,
      ...(owner ? { _clientMessageId: owner, _turnOwnerId: owner } : {}),
    };
  });
}

function sessionListRow(id, title, clock, messageCount, modelId) {
  return {
    id,
    agentId: "main",
    title,
    pinned: false,
    createdAt: clock.createdAt,
    lastAt: clock.updatedAt,
    messageCount,
    updatedAt: clock.updatedAt,
    modelId,
  };
}

/** Recent gallery clock: created <= first message <= last message <= updated. */
export function boardMessages(clock) {
  const { createdAt, updatedAt } = clock;
  const tUser = createdAt + 8 * 60_000;
  const tStage = tUser + 15_000;
  const tBash = tStage + 10_000;
  const tRead = tBash + 10_000;
  const tAnswer = tRead + 20_000;
  const tRecentUser = updatedAt - 8_000;
  const tRecent = updatedAt - 2_000;
  let n = 1;
  const next = (id, role, text, extra) => row(n++, id, role, text, extra);
  return [
    next("u1", "user", "做一版库存看板", { status: "replied", ts: tUser }),
    next("stage-1", "assistant", STAGE_TEXT, { _clientMessageId: "u1", ts: tStage }),
    next("bash-1", "tool", "终端", {
      _clientMessageId: "u1",
      toolName: "Bash",
      inputJson: { command: BASH_CMD },
      _completed: true,
      output: "ok",
      ts: tBash,
    }),
    next("goal-cleared", "goal", "已清除的库存目标", {
      _clientMessageId: "u1",
      cleared: true,
      goalStatus: "cleared",
      _turnTapeId: "tape-cleared-goal",
      ts: tBash + 5_000,
    }),
    next("read-1", "tool", "读取", {
      _clientMessageId: "u1",
      toolName: "Read",
      inputJson: { file_path: READ_PATH },
      _completed: true,
      output: "threshold",
      ts: tRead,
    }),
    next("answer-1", "assistant", answerText(), {
      _clientMessageId: "u1",
      ts: tAnswer,
      usage: {
        costCredits: "12",
        totalTokens: 1840,
        inputTokens: 1200,
        outputTokens: 640,
        traceId: "abc12345xyz",
      },
    }),
    next("u-recent", "user", "数字还在吗？", { status: "replied", ts: tRecentUser }),
    next("a-recent", "assistant", "还在，可售合计 128。", {
      _clientMessageId: "u-recent",
      ts: tRecent,
      usage: { costCredits: "3", totalTokens: 420, inputTokens: 280, outputTokens: 140 },
    }),
  ];
}

/** Two earlier turns of the same inventory task, still inside the recent window. */
export function olderMessages(clock) {
  const t0 = clock.createdAt + 60_000;
  let n = 1;
  const next = (id, role, text, extra) => row(n++, id, role, text, extra);
  return [
    next("u-scope", "user", "先把北仓和南仓的可售范围说清楚", { status: "replied", ts: t0 }),
    next("a-scope", "assistant", "可售只算在架库存。冻结库存不进合计，也不进这张看板。", {
      _clientMessageId: "u-scope",
      ts: t0 + 20_000,
    }),
    next("u-freeze", "user", "冻结库存这次要不要单独列出？", { status: "replied", ts: t0 + 4 * 60_000 }),
    next("a-freeze", "assistant", "先不单列。看板只放北仓和南仓的可售数。", {
      _clientMessageId: "u-freeze",
      ts: t0 + 4 * 60_000 + 20_000,
    }),
  ];
}

export function waitMessages(clock) {
  let t = clock.createdAt + 30_000;
  const at = () => {
    const value = t;
    t += 12_000;
    return value;
  };
  let n = 1;
  const next = (id, role, text, extra) => row(n++, id, role, text, { ts: at(), ...extra });
  return [
    next("u-att", "user", "看板发布前等我确认", { status: "sent" }),
    next("stage-att", "assistant", "我先核对南仓可售，再请你拍板。", { _clientMessageId: "u-att" }),
    next("goal-att", "goal", "发布前确认目标", {
      _clientMessageId: "u-att",
      goalStatus: "active",
      cleared: false,
      _turnTapeId: "tape-live-goal",
    }),
    next("bash-att", "tool", "终端", {
      _clientMessageId: "u-att",
      toolName: "Bash",
      inputJson: { command: "node scripts/check-available.mjs" },
      _completed: true,
      output: "ok",
    }),
    next("err-att", "tool", "失败命令", {
      _clientMessageId: "u-att",
      toolName: "Bash",
      inputJson: { command: "node scripts/publish-board.mjs" },
      _completed: true,
      error: true,
      output: "南仓对账没有通过，看板先不发布。",
    }),
    next("ask-att", "permission", "冻结库存", {
      _clientMessageId: "u-att",
      toolName: "AskUserQuestion",
      requestId: "ask-board-freeze",
      _resolved: false,
      inputPreview: "冻结库存要不要单独列在看板上？",
      inputJson: {
        questions: [
          {
            question: "冻结库存要不要单独列在看板上？",
            header: "冻结库存",
            options: [
              { label: "不单列", description: "看板只放可售" },
              { label: "单独一列", description: "和可售分开" },
            ],
            multiSelect: false,
          },
        ],
      },
    }),
    next("perm-att", "permission", "执行命令", {
      _clientMessageId: "u-att",
      toolName: "Bash",
      requestId: "req-browser-deny",
      _resolved: false,
      inputPreview: "确认发布库存看板",
      inputJson: { command: "确认发布库存看板" },
    }),
    next("approval-att", "tool", "审批", {
      _clientMessageId: "u-att",
      toolName: "mcp__openclaude-memory__present_task_approval",
      inputJson: { id: "OCV5-265" },
      _completed: false,
      output: "ok",
    }),
    next("answer-att", "assistant", "还差你的确认", { _clientMessageId: "u-att" }),
  ];
}

/** Old absolute date only. Session lifetime stays short so the sidebar is not "1970" or "N万天". */
export function oldMetaMessages() {
  let n = 1;
  const next = (id, role, text, extra) => row(n++, id, role, text, extra);
  return [
    next("u-old", "user", "做一版库存看板", { status: "replied", ts: OLD_TS - 5_000 }),
    next("a-old", "assistant", answerText(), {
      _clientMessageId: "u-old",
      ts: OLD_TS,
      usage: {
        costCredits: "12",
        totalTokens: 1840,
        inputTokens: 1200,
        outputTokens: 640,
        traceId: "abc12345xyz",
      },
    }),
  ];
}

function createStore(modelId) {
  const end = Date.now();
  const boardClock = { createdAt: end - 50 * 60_000, updatedAt: end };
  const waitClock = { createdAt: end - 25 * 60_000, updatedAt: end - 30_000 };
  const oldClock = { createdAt: OLD_TS - 120_000, updatedAt: OLD_TS + 5_000 };
  return {
    modelId,
    board: stamp(boardMessages(boardClock), 100),
    older: stamp(olderMessages(boardClock), 1),
    wait: stamp(waitMessages(waitClock), 1),
    old: stamp(oldMetaMessages(), 1),
    clocks: {
      [BOARD_SESSION]: boardClock,
      [WAIT_SESSION]: waitClock,
      [OLD_SESSION]: oldClock,
    },
    revision: 1,
  };
}

function detail(id, title, messages, store, hasMore, cursor) {
  const clock = store.clocks[id];
  const maxSeq = messages.reduce((max, message) => Math.max(max, message._seq || 0), 0);
  return {
    id,
    userId: "u1",
    agentId: "main",
    title,
    pinned: false,
    createdAt: clock.createdAt,
    lastAt: clock.updatedAt,
    messages,
    updatedAt: clock.updatedAt,
    historyRevision: store.revision,
    timelineGeneration: 1,
    timelineCursor: hasMore ? cursor : null,
    timelineHasMore: hasMore,
    timelineSnapshotMaxSeq: maxSeq,
    isPartial: false,
    totalMessageCount: messages.length + (hasMore ? store.older.length : 0),
    maxSeq,
    modelId: store.modelId,
  };
}

function listBody(store) {
  return {
    sessions: [
      sessionListRow(BOARD_SESSION, "库存看板", store.clocks[BOARD_SESSION], store.board.length + store.older.length, store.modelId),
      sessionListRow(WAIT_SESSION, "待你确认", store.clocks[WAIT_SESSION], store.wait.length, store.modelId),
      sessionListRow(OLD_SESSION, "旧日期对照", store.clocks[OLD_SESSION], store.old.length, store.modelId),
      // Perf scripts (ui-lag/run-lag.mjs) fill a realistic sidebar.
      ...(store.extraSessions ?? []),
    ],
  };
}

const MIME = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function indexHtml() {
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OCV5-265 库存看板验收</title>
<link rel="stylesheet" href="/styles.css">
<div id="root"></div>
<script>
if (!localStorage.getItem("oc_auth_hint")) localStorage.setItem("oc_auth_hint", "1");
if (!localStorage.getItem("oc_theme")) localStorage.setItem("oc_theme", "light");
</script>
<script type="module" src="/app.js"></script>
`;
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function sendJson(res, status, body) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
  });
  res.end(raw);
}

function sessionKey(id) {
  return `agent:main:webchat:dm:${id}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function streamAnswerTail() {
  return [
    "```htmlpreview",
    DASHBOARD_HTML.replace("可售合计 128。", "可售合计 128。南仓预警已分开标出。"),
    "```",
    "",
    `明细表：${CSV_PATH}`,
    "",
    "这张预览和 CSV 仍是界面验收夹具，不是线上库存。",
  ].join("\n");
}

function warningChunks() {
  const chunks = ["南仓预警已补进看板。\n\n"];
  for (let i = 1; i <= 8; i += 1) {
    const n = String(i).padStart(2, "0");
    chunks.push(`预警段落-${n} 北仓可售 80、南仓可售 48，低于预警线的数量单独标出，冻结库存不进可售合计。\n\n`);
  }
  chunks.push(streamAnswerTail());
  return chunks;
}

export function startPreviewServer(assetDir, options = {}) {
  // Serve one consistent model directly, including on reload. No second
  // Playwright request to proxy the session list or the real fixture history.
  const model = options.sessionModel ?? { id: "glm-5.2", display_name: "GLM-5.2", engine: "ccb" };
  const store = createStore(model.id);
  const unknown = [];
  const stats = {
    hellos: 0,
    inboundMessages: [],
    permissionResponses: [],
    permissionAcks: [],
    outbound: 0,
    outboundByType: {},
  };
  // Only the explicit App streaming fixture holds its own real inbound final.
  const pendingWarningFinals = new Map();
  const warningFinalKey = (sessId, clientMessageId) => JSON.stringify([sessId, clientMessageId]);
  const releaseWarningFinal = (sessId, clientMessageId) => {
    const key = warningFinalKey(sessId, clientMessageId);
    const gate = pendingWarningFinals.get(key);
    if (!gate) return false;
    pendingWarningFinals.delete(key);
    gate.resolve();
    return true;
  };
  const clearWarningFinals = () => {
    for (const gate of pendingWarningFinals.values()) gate.resolve();
    pendingWarningFinals.clear();
  };
  const seqBySession = new Map();
  const nextSeq = (id) => {
    const n = (seqBySession.get(id) || 0) + 1;
    seqBySession.set(id, n);
    return n;
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const path = url.pathname;
      // INC-20261015-TAPE-COMMIT-FINAL-RACE: production REST sync after a tape-commit final took ~1s.
      if (store.detailDelayUntil > Date.now() && path.startsWith(`/api/sessions/${BOARD_SESSION}`)) await sleep(1500);
      if (path === "/api/media-signed" && url.searchParams.get("t") === "inventory-board") {
        const body = Buffer.from(CSV_BODY, "utf8");
        res.writeHead(200, {
          "content-type": "text/csv; charset=utf-8",
          "content-length": body.length,
          "content-disposition": `attachment; filename="${CSV_NAME}"`,
        });
        res.end(body);
        return;
      }
      if (path === "/api/e2e-fixture") {
        sendJson(res, 200, {
          fixture: "ocv5-265-app-ws",
          note: "Frontend WebSocket fixture. Not the production LLM backend.",
          hellos: stats.hellos,
          inboundMessages: stats.inboundMessages.map((frame) => ({
            type: frame.type,
            sessionId: frame.peer?.id,
            clientMessageId: frame.clientMessageId,
            text: frame.content?.text,
          })),
          permissionResponses: stats.permissionResponses.map((frame) => ({
            type: frame.type,
            requestId: frame.requestId,
            behavior: frame.behavior,
            controlId: frame.controlId,
          })),
          permissionAcks: stats.permissionAcks,
          outbound: stats.outbound,
          outboundByType: stats.outboundByType,
          unknown,
        });
        return;
      }
      if(req.method==='POST'&&/^\/api\/me\/sessions\/[^/]+\/model-switch-estimate$/.test(path)){
        const data=await readJson(req);
        const sid=decodeURIComponent(path.split('/')[4]);
        const previous=[...stats.inboundMessages].reverse().find(frame=>frame.peer?.id===sid);
        sendJson(res,200,fixtureSwitchQuote(data,{sourceModel:fixtureExecutionModel(previous)??model.id}));return;
      }
      if (path.startsWith("/api/")) {
        const method = req.method || "GET";
        const user = {
          id: "u1",
          email: "test@example.com",
          email_verified: true,
          role: "user",
          display_name: "验收",
          credits: "1000",
        };
        let body = {};
        if (path === "/api/public/config") body = { turnstile_bypass: true, require_email_verified: false, allow_registration: true };
        else if (path === "/api/auth/refresh") body = { access_token: "test-token", access_exp: Date.now() / 1000 + 3600, remember: true };
        else if (path === "/api/me") body = { user };
        else if (path === "/api/public/models") body = { models: [model] };
        else if (path === "/api/me/preferences") body = { prefs: { default_model: model.id } };
        else if (path === "/api/agent/status") body = { runtime_ready: true, container: { id: "c1", status: "running" }, subscription: { status: "active" } };
        else if (path === "/api/sessions/list") body = listBody(store);
        else if (path === "/api/marketplace/my-agents") body = { agents: [{ id: "main", slug: "main", name: "全能助手", installed: true, isDefault: true }] };
        else if (path === "/api/collaboration-config") {
          body = {
            rev: 0,
            defaultMode: "solo",
            defaultAdvisorModel: null,
            session: { mode: "solo", advisorModel: null, configVersion: "v1:solo:", source: "default" },
            advisorModels: [],
            advisorConsultParents: [],
          };
        } else if (path === "/api/media-sign" && method === "POST") {
          const data = await readJson(req);
          const urls = {};
          for (const item of data.paths ?? []) {
            if (item === CSV_PATH) urls[item] = CSV_URL;
          }
          body = { urls, expMs: Date.now() + 10 * 60_000 };
        } else if (path === `/api/sessions/${BOARD_SESSION}/timeline`) {
          const cursor = url.searchParams.get("cursor");
          if (cursor === OLDER_CURSOR) {
            const maxSeq = store.older.reduce((max, message) => Math.max(max, message._seq || 0), 0);
            body = {
              messages: store.older,
              nextCursor: null,
              hasMore: false,
              timelineGeneration: 1,
              historyRevision: store.revision,
              snapshotMaxSeq: maxSeq,
            };
          } else {
            body = { messages: [], nextCursor: null, hasMore: false, timelineGeneration: 1, historyRevision: store.revision, snapshotMaxSeq: 0 };
          }
        } else if (path === `/api/sessions/${BOARD_SESSION}`) body = detail(BOARD_SESSION, "库存看板", store.board, store, true, OLDER_CURSOR);
        else if (path === `/api/sessions/${WAIT_SESSION}`) body = detail(WAIT_SESSION, "待你确认", store.wait, store, false, null);
        else if (path === `/api/sessions/${OLD_SESSION}`) body = detail(OLD_SESSION, "旧日期对照", store.old, store, false, null);
        else if (path.endsWith("/live-frames")) {
          body = { frames: [], nextCursor: null, hasMore: false, streamClientMessageIds: [], hasTapeProjection: false, view: url.searchParams.get("view") || "frames" };
        } else if (path === "/api/response-rating") body = { ratings: {}, nudges: {} };
        else if (path === "/api/board/tickets/OCV5-265") {
          body = {
            ticket: {
              id: "OCV5-265",
              identifier: "OCV5-265",
              title: "库存看板发布前确认",
              status: "waiting_human",
              version: 1,
              type: "task",
              priority: "medium",
              body: "确认北仓 80、南仓 48 的可售数后再发布。这是界面验收夹具，不是线上任务。",
            },
          };
        } else if (path === "/api/fixture/step" && method === "POST") {
          releaseFixtureStep();
          body = { ok: true };
        } else if (path.startsWith("/api/session-goals/")) body = { goal: null };
        else if (path === `/api/sessions/${BOARD_SESSION}/archive` || path === `/api/sessions/${WAIT_SESSION}/archive`) {
          body = { messages: [], hasMore: false, oldestSeq: null, historyRevision: store.revision };
        } else {
          unknown.push(`${method} ${path}`);
          body = {};
        }
        sendJson(res, 200, body);
        return;
      }
      const rel = decodeURIComponent(path).replace(/^\/+/, "");
      if (!rel || rel.includes("..")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(indexHtml());
        return;
      }
      const file = join(assetDir, rel);
      if ((file === assetDir || file.startsWith(assetDir + sep)) && existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream" });
        createReadStream(file).pipe(res);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(indexHtml());
    } catch (error) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(String(error?.stack || error));
    }
  });

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has("bearer") ? "bearer" : false),
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== "/ws/user-chat-bridge") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  server.on("close", clearWarningFinals);
  wss.on("connection", (ws) => {
    const send = (frame) => {
      if (ws.readyState !== 1) return false;
      const type = frame?.type || "unknown";
      stats.outbound += 1;
      stats.outboundByType[type] = (stats.outboundByType[type] || 0) + 1;
      ws.send(JSON.stringify(frame));
      return true;
    };
    send({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1" });
    ws.on("message", (raw) => {
      let frame;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (frame.type === "ping") {
        send({ type: "pong", id: frame.id });
        return;
      }
      if (frame.type === "inbound.hello") {
        stats.hellos += 1;
        send({ type: "sys.relay_ready", automaticRecoveryOwner: "master-v1" });
        return;
      }
      if (frame.type === "inbound.permission_response") {
        stats.permissionResponses.push(frame);
        const controlId = String(frame.controlId || "");
        if (!controlId || stats.permissionAcks.includes(controlId)) return;
        stats.permissionAcks.push(controlId);
        const bucket = frame.peer?.id === WAIT_SESSION ? store.wait : store.board;
        const card = bucket.find((message) => message.requestId === frame.requestId);
        if (card) {
          card._resolved = true;
          card._behavior = frame.behavior;
        }
        store.revision += 1;
        const clockId = frame.peer?.id === WAIT_SESSION ? WAIT_SESSION : frame.peer?.id === OLD_SESSION ? OLD_SESSION : BOARD_SESSION;
        store.clocks[clockId].updatedAt = Date.now();
        send({
          type: "outbound.control.receipt",
          controlId,
          controlKind: "permission",
          status: "applied",
          peer: { id: frame.peer?.id, kind: "dm" },
          requestId: frame.requestId,
          attempt: 1,
        });
        return;
      }
      if (frame.type !== "inbound.message") return;
      stats.inboundMessages.push(frame);
      const sessId = frame.peer?.id;
      const clientMessageId = frame.clientMessageId;
      const text = String(frame.content?.text || "");
      send({
        type: "outbound.ack",
        admitted: true,
        peer: { id: sessId, kind: "dm" },
        clientMessageId,
      });
      let warningFinal = null;
      if (options.holdWarningFinal === true && sessId === BOARD_SESSION &&
          text === "把南仓预警补进同一张看板" && typeof clientMessageId === "string" && clientMessageId) {
        const key = warningFinalKey(sessId, clientMessageId);
        if (pendingWarningFinals.has(key)) throw new Error("duplicate warning inbound identity");
        let resolve;
        const promise = new Promise((done) => { resolve = done; });
        pendingWarningFinals.set(key, { resolve });
        warningFinal = promise;
      }
      // options.playTurn: perf scripts (ocv5-421/app-perf.mjs) stream their own answer; tests use the story.
      void (options.playTurn ?? playTurn)(send, store, sessId, clientMessageId, text, nextSeq, warningFinal).catch((error) => {
        send({
          type: "outbound.error",
          sessionKey: sessionKey(sessId),
          channel: "webchat",
          peer: { id: sessId, kind: "dm" },
          clientMessageId,
          code: "fixture_error",
          message: String(error?.message || error),
          isFinal: true,
          frameSeq: nextSeq(sessId),
          ts: Date.now(),
        });
      });
    });
  });

  return new Promise((resolve) => {
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        server,
        wss,
        port,
        unknown,
        stats,
        store,
        releaseWarningFinal,
        clearWarningFinals,
        pendingWarningFinalCount: () => pendingWarningFinals.size,
        url: `http://127.0.0.1:${port}/s/${BOARD_SESSION}`,
      });
    });
  });
}

const fixtureWaiters = [];
let fixtureCredits = 0;

function releaseFixtureStep() {
  const waiter = fixtureWaiters.shift();
  if (waiter) waiter();
  else fixtureCredits += 1;
}

function waitFixtureStep() {
  if (fixtureCredits > 0) {
    fixtureCredits -= 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => fixtureWaiters.push(resolve));
}

export const POLISH_MARKDOWN = [
  "**对照重点**",
  "",
  "第一段说明口径。",
  "",
  "- 北仓",
  "- 南仓",
  "",
  "行内 `sku` 保持同样大小。",
  "",
  "> 引用不该变成另一套字",
  "",
  "| 仓 | 可售 |",
  "| --- | --- |",
  "| 北 | 80 |",
].join("\n");

async function playPolishTurn(emit, remember, clientMessageId) {
  const bashId = `bash-${clientMessageId}`;
  const stageId = `stage-${clientMessageId}`;
  const answerId = `answer-${clientMessageId}`;
  await emit([{
    kind: "tool_use",
    blockId: bashId,
    toolName: "Bash",
    messageId: bashId,
    partial: false,
    inputJson: { command: "echo POLISH_STEP" },
  }]);
  await emit([{
    kind: "tool_result",
    blockId: `${bashId}:result`,
    toolUseBlockId: bashId,
    toolName: "Bash",
    isError: false,
    output: "ok",
  }]);
  remember(bashId, "tool", "终端", {
    _clientMessageId: clientMessageId,
    toolName: "Bash",
    inputJson: { command: "echo POLISH_STEP" },
    _completed: true,
    output: "ok",
  });
  await emit([{ kind: "text", text: POLISH_MARKDOWN, messageId: stageId }]);
  remember(stageId, "assistant", POLISH_MARKDOWN, { _clientMessageId: clientMessageId });
  await emit([{
    kind: "goal",
    objective: "排版对照已清除目标",
    status: "cleared",
    cleared: true,
    platformGoalId: `polish-cleared-${clientMessageId}`,
  }]);
  remember(`goal-cleared-${clientMessageId}`, "goal", "排版对照已清除目标", {
    _clientMessageId: clientMessageId,
    cleared: true,
    goalStatus: "cleared",
    _turnTapeId: "tape-polish-cleared",
    platformGoalId: `polish-cleared-${clientMessageId}`,
  });
  await emit([{
    kind: "goal",
    objective: "排版对照已完成目标",
    status: "completed",
    cleared: false,
    platformGoalId: `polish-done-${clientMessageId}`,
  }]);
  remember(`goal-done-${clientMessageId}`, "goal", "排版对照已完成目标", {
    _clientMessageId: clientMessageId,
    cleared: false,
    goalStatus: "completed",
    _turnTapeId: "tape-polish-done",
    platformGoalId: `polish-done-${clientMessageId}`,
  });
  await waitFixtureStep();
  await emit([{ kind: "text", text: POLISH_MARKDOWN, messageId: answerId }]);
  remember(answerId, "assistant", POLISH_MARKDOWN, {
    _clientMessageId: clientMessageId,
    usage: {
      costCredits: "8",
      totalTokens: 27500,
      inputTokens: 20000,
      outputTokens: 7500,
      traceId: "polishtrace",
    },
  });
}

async function playReviewTurn(emit, remember, clientMessageId) {
  const stageId = `review-stage-${clientMessageId}`;
  const bashId = `review-bash-${clientMessageId}`;
  const nextId = `review-next-${clientMessageId}`;
  const prefix = "REVIEW_ANCHOR 当前轮已显示的前缀保持不动。";
  // #1621 removed 64px of empty TimelineFooter padding; keep enough body below REVIEW_ANCHOR
  // so pausing 120px above the bottom still keeps REVIEW_ANCHOR inside the 1000px viewport.
  let stageText = `${prefix}\n\n${"稳定行。".repeat(6)}\n\n${"稳定行。".repeat(6)}\n\n${"稳定行。".repeat(6)}`;
  // A bare assistant turn is a plain answer, not a process stage. Thinking
  // opens the current-turn shell so the prefix stays inside it.
  await emit([{
    kind: "thinking",
    text: "REVIEW_OPEN 先打开当前过程。",
    messageId: `review-open-${clientMessageId}`,
  }]);
  await emit([{ kind: "text", text: stageText, messageId: stageId }]);
  await waitFixtureStep();
  for (let i = 1; i <= 6; i += 1) {
    const piece = ` 尾段${i}`;
    stageText += piece;
    await emit([{ kind: "text", text: piece, messageId: stageId }]);
  }
  await waitFixtureStep();
  for (let i = 7; i <= 10; i += 1) {
    const piece = ` 尾段${i}`;
    stageText += piece;
    await emit([{ kind: "text", text: piece, messageId: stageId }]);
  }
  await waitFixtureStep();
  await emit([{
    kind: "thinking",
    text: "REVIEW_THINK 正文前缀不变。",
    messageId: `review-think-${clientMessageId}`,
  }]);
  const commands = [
    "oc-memory delegate-wait dlgjob-review-SECRET",
    "oc-memory delegate-wait dlgjob-review-SECRET --note view_image",
  ];
  for (const command of commands) {
    await emit([{
      kind: "tool_use",
      blockId: bashId,
      toolName: "Bash",
      messageId: bashId,
      partial: false,
      inputJson: { command },
    }]);
  }
  await waitFixtureStep();
  const grown = [
    "oc-memory delegate-wait dlgjob-review-SECRET --note view_image /home/agent/.openclaude/generated/not-shown.png",
    "oc-memory delegate-wait dlgjob-review-SECRET --note view_image /home/agent/.openclaude/generated/not-shown.png AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  ];
  for (const command of grown) {
    await emit([{
      kind: "tool_use",
      blockId: bashId,
      toolName: "Bash",
      messageId: bashId,
      partial: false,
      inputJson: { command },
    }]);
  }
  await waitFixtureStep();
  await emit([{
    kind: "tool_result",
    blockId: `${bashId}:result`,
    toolUseBlockId: bashId,
    toolName: "Bash",
    isError: false,
    output: "REVIEW_TOOL_SECRET",
  }]);
  const next = "REVIEW_NEXT 阶段已经切换。";
  await emit([{ kind: "text", text: next, messageId: nextId }]);
  remember(stageId, "assistant", stageText, { _clientMessageId: clientMessageId });
  remember(`review-think-${clientMessageId}`, "thinking", "REVIEW_THINK 正文前缀不变。", {
    _clientMessageId: clientMessageId,
  });
  remember(bashId, "tool", "终端", {
    _clientMessageId: clientMessageId,
    toolName: "Bash",
    inputJson: { command: grown[grown.length - 1] },
    _completed: true,
    output: "REVIEW_TOOL_SECRET",
  });
  remember(nextId, "assistant", next, { _clientMessageId: clientMessageId });
}

async function playPhasedTurn(emit, remember, clientMessageId) {
  const thinkId = `think-${clientMessageId}`;
  const stageId = `stage-${clientMessageId}`;
  const bashId = `bash-${clientMessageId}`;
  const stageTwoId = `stage2-${clientMessageId}`;
  const readId = `read-${clientMessageId}`;
  const answerId = `answer-${clientMessageId}`;
  const hidden = `${"思考痕迹".repeat(30)} THINK_HIDDEN_TAIL`;
  await emit([{ kind: "thinking", text: `THINK_HEAD ${hidden}`, messageId: thinkId }]);
  remember(thinkId, "thinking", `THINK_HEAD ${hidden}`, { _clientMessageId: clientMessageId });
  await waitFixtureStep();

  const stage = "STAGE_ONE 我先对一下这班发布落在哪。";
  await emit([{ kind: "text", text: stage, messageId: stageId }]);
  remember(stageId, "assistant", stage, { _clientMessageId: clientMessageId });
  await emit([{
    kind: "goal",
    objective: "已清除的分段目标",
    status: "cleared",
    cleared: true,
    platformGoalId: `phased-${clientMessageId}`,
  }]);
  remember(`goal-${clientMessageId}`, "goal", "已清除的分段目标", {
    _clientMessageId: clientMessageId,
    cleared: true,
    goalStatus: "cleared",
    _turnTapeId: "tape-phased-goal",
    platformGoalId: `phased-${clientMessageId}`,
  });
  await waitFixtureStep();

  await emit([{
    kind: "tool_use",
    blockId: bashId,
    toolName: "Bash",
    messageId: bashId,
    partial: true,
    partialJsonDelta: "{\"command\":\"LIVE_CMD_MARKER\"}",
    partialJsonOffset: 0,
  }]);
  await emit([{
    kind: "goal",
    objective: "工具仍在执行时的目标诊断",
    status: "cleared",
    cleared: true,
    platformGoalId: `phased-tool-${clientMessageId}`,
  }]);
  remember(`goal-tool-${clientMessageId}`, "goal", "工具仍在执行时的目标诊断", {
    _clientMessageId: clientMessageId,
    cleared: true,
    goalStatus: "cleared",
    _turnTapeId: "tape-phased-tool",
    platformGoalId: `phased-tool-${clientMessageId}`,
  });
  await waitFixtureStep();

  await emit([{
    kind: "tool_use",
    blockId: bashId,
    toolName: "Bash",
    messageId: bashId,
    partial: false,
    inputJson: { command: "LIVE_CMD_MARKER" },
  }]);
  await emit([{
    kind: "tool_result",
    blockId: `${bashId}:result`,
    toolUseBlockId: bashId,
    toolName: "Bash",
    isError: false,
    output: "CMD_DONE_SECRET",
  }]);
  remember(bashId, "tool", "终端", {
    _clientMessageId: clientMessageId,
    toolName: "Bash",
    inputJson: { command: "LIVE_CMD_MARKER" },
    _completed: true,
    output: "CMD_DONE_SECRET",
  });
  await waitFixtureStep();

  const stageTwo = "STAGE_TWO 继续核对切流窗口。";
  await emit([{ kind: "text", text: stageTwo, messageId: stageTwoId }]);
  remember(stageTwoId, "assistant", stageTwo, { _clientMessageId: clientMessageId });
  await waitFixtureStep();
  await emit([{
    kind: "tool_use",
    blockId: readId,
    toolName: "Read",
    messageId: readId,
    partial: false,
    inputJson: { file_path: "VERSION" },
  }]);
  await emit([{
    kind: "tool_result",
    blockId: `${readId}:result`,
    toolUseBlockId: readId,
    toolName: "Read",
    isError: false,
    output: "READ_SECRET",
  }]);
  remember(readId, "tool", "读取", {
    _clientMessageId: clientMessageId,
    toolName: "Read",
    inputJson: { file_path: "VERSION" },
    _completed: true,
    output: "READ_SECRET",
  });
  await waitFixtureStep();

  const answer = `FINAL_LONG ${"段落。".repeat(40)}`;
  await emit([{ kind: "text", text: answer.slice(0, 24), messageId: answerId }]);
  await emit([{ kind: "text", text: answer.slice(24), messageId: answerId }]);
  remember(answerId, "assistant", answer, { _clientMessageId: clientMessageId });
  await emit([{
    kind: "goal",
    objective: "正文仍在进行时的目标诊断",
    status: "cleared",
    cleared: true,
    platformGoalId: `phased-body-${clientMessageId}`,
  }]);
  remember(`goal-body-${clientMessageId}`, "goal", "正文仍在进行时的目标诊断", {
    _clientMessageId: clientMessageId,
    cleared: true,
    goalStatus: "cleared",
    _turnTapeId: "tape-phased-body",
    platformGoalId: `phased-body-${clientMessageId}`,
  });
  await waitFixtureStep();
}

async function playTurn(send, store, sessId, clientMessageId, text, nextSeq, warningFinal = null) {
  const key = sessionKey(sessId);
  const base = {
    type: "outbound.message",
    sessionKey: key,
    channel: "webchat",
    peer: { id: sessId, kind: "dm" },
    clientMessageId,
    isFinal: false,
  };
  const emit = async (blocks, final = false) => {
    send({
      ...base,
      frameSeq: nextSeq(sessId),
      ts: Date.now(),
      blocks,
      isFinal: final,
    });
    const gap = streamGapMs();
    if (gap > 0) await sleep(gap);
  };
  const bucket = sessId === WAIT_SESSION ? store.wait : store.board;
  const persisted = [];
  const remember = (id, role, textValue, extra = {}) => {
    persisted.push({
      id,
      role,
      text: textValue,
      ts: Date.now() + persisted.length,
      status: role === "user" ? "replied" : undefined,
      _clientMessageId: role === "user" ? undefined : clientMessageId,
      ...extra,
    });
  };
  remember(clientMessageId, "user", text, { status: "replied" });

  if (text.includes("回执竞速")) {
    // INC-20261015-TAPE-COMMIT-FINAL-RACE (OCV5-424): master broadcasts a synthetic turn_completed
    // right after the lossless tape commit (HTTP). In production it overtook the same turn's live
    // tail on the WS path by 0.4-1s; the tail was generated before the commit (older ts) and only
    // delivered later. Replay that exact order.
    const answerId = `race-${clientMessageId}`;
    const head = "今天第一张采购单的编号是 ";
    const tail = "PO-RACE4242。这是你上一条消息里给出的编号。";
    const headTs = Date.now();
    send({ ...base, frameSeq: nextSeq(sessId), ts: headTs, blocks: [{ kind: "text", text: head, messageId: answerId }] });
    await sleep(300);
    remember(answerId, "assistant", head + tail, { _clientMessageId: clientMessageId });
    const start = (bucket.at(-1)?._seq || 0) + 1;
    bucket.push(...stamp(persisted, start));
    store.revision += 1;
    store.clocks[BOARD_SESSION].updatedAt = Date.now();
    store.detailDelayUntil = Date.now() + 3000;
    send({
      type: "outbound.message",
      channel: "webchat",
      peer: base.peer,
      agentId: "main",
      clientMessageId,
      blocks: [],
      isFinal: true,
      meta: { reconcile: "turn_completed", reconcileSource: "tape_commit", clientMessageId },
      ts: headTs + 300,
    });
    await sleep(500);
    send({ ...base, frameSeq: nextSeq(sessId), ts: headTs + 1, blocks: [{ kind: "text", text: tail, messageId: answerId }] });
    await sleep(150);
    send({ ...base, frameSeq: nextSeq(sessId), ts: Date.now(), blocks: [], isFinal: true });
    return;
  }

  if (text.includes("抖动复核")) {
    await playReviewTurn(emit, remember, clientMessageId);
  } else if (text.includes("分段过程")) {
    await playPhasedTurn(emit, remember, clientMessageId);
  } else if (text.includes("排版对照")) {
    await playPolishTurn(emit, remember, clientMessageId);
    send({
      type: "outbound.cost_charged",
      requestId: `polish-${clientMessageId}`,
      costCredits: "8",
      debitedCredits: "8",
    });
  } else if (text.includes("合计还在就行") || sessId === WAIT_SESSION) {
    const reply = sessId === WAIT_SESSION
      ? "这轮先等你确认，看板不会发布。"
      : "还在。可售合计 128，南仓预警已经分开标出。";
    await emit([{ kind: "text", text: reply.slice(0, 8), messageId: `plain-${clientMessageId}` }]);
    await emit([{ kind: "text", text: reply.slice(8), messageId: `plain-${clientMessageId}` }]);
    remember(`plain-${clientMessageId}`, "assistant", reply, { _clientMessageId: clientMessageId });
  } else {
    const bashId = `bash-${clientMessageId}`;
    const readId = `read-${clientMessageId}`;
    const stageId = `stage-${clientMessageId}`;
    const answerId = `answer-${clientMessageId}`;
    const command = "node scripts/summarize-stock.mjs --warn-south";
    let partial = "";
    for (const piece of ['{"command":"node ', "scripts/summarize-stock.mjs --warn-south\"}"]) {
      partial += piece;
      await emit([{
        kind: "tool_use",
        blockId: bashId,
        toolName: "Bash",
        messageId: bashId,
        partial: true,
        partialJsonDelta: piece,
        partialJsonOffset: partial.length - piece.length,
      }]);
    }
    await emit([{
      kind: "tool_use",
      blockId: bashId,
      toolName: "Bash",
      messageId: bashId,
      partial: false,
      inputJson: { command },
    }]);
    await emit([{
      kind: "tool_result",
      blockId: `${bashId}:result`,
      toolUseBlockId: bashId,
      toolName: "Bash",
      isError: false,
      output: "south-warning=separated",
    }]);
    remember(bashId, "tool", "终端", {
      _clientMessageId: clientMessageId,
      toolName: "Bash",
      inputJson: { command },
      _completed: true,
      output: "south-warning=separated",
    });
    await emit([{
      kind: "tool_use",
      blockId: readId,
      toolName: "Read",
      messageId: readId,
      partial: false,
      inputJson: { file_path: "inventory/thresholds.md" },
    }]);
    await emit([{
      kind: "tool_result",
      blockId: `${readId}:result`,
      toolUseBlockId: readId,
      toolName: "Read",
      isError: false,
      output: "south warning separated",
    }]);
    remember(readId, "tool", "读取", {
      _clientMessageId: clientMessageId,
      toolName: "Read",
      inputJson: { file_path: "inventory/thresholds.md" },
      _completed: true,
      output: "south warning separated",
    });
    const stage = "先把南仓预警从可售里拆出来，冻结库存仍然不进看板。";
    await emit([{ kind: "text", text: stage.slice(0, 12), messageId: stageId }]);
    await emit([{ kind: "text", text: stage.slice(12), messageId: stageId }]);
    remember(stageId, "assistant", stage, { _clientMessageId: clientMessageId });
    let answer = "";
    for (const chunk of warningChunks()) {
      answer += chunk;
      await emit([{ kind: "text", text: chunk, messageId: answerId }]);
      if (chunk.includes("预警段落-02")) await sleep(4500);
    }
    remember(answerId, "assistant", answer, {
      _clientMessageId: clientMessageId,
      usage: { costCredits: "6", totalTokens: 960, inputTokens: 400, outputTokens: 560 },
    });
  }

  if (warningFinal) await warningFinal;
  const start = (bucket.at(-1)?._seq || 0) + 1;
  bucket.push(...stamp(persisted, start));
  store.revision += 1;
  const clockId = sessId === WAIT_SESSION ? WAIT_SESSION : sessId === OLD_SESSION ? OLD_SESSION : BOARD_SESSION;
  store.clocks[clockId].updatedAt = Date.now();
  send({
    ...base,
    frameSeq: nextSeq(sessId),
    ts: Date.now(),
    blocks: [],
    isFinal: true,
  });
}
