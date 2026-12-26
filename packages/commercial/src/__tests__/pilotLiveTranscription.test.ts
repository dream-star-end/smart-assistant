import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { signAccess } from "../auth/jwt.js";
import { createVoiceTranscribeHandler, VOICE_WS_PATH } from "../ws/voiceTranscribe.js";
import { PILOT_LIVE_FORMAT } from "../ws/pilotLiveTranscription.js";

const secret = "local-pilot-websocket-test-signing-secret";
const start = { type: "start", pilotLive: PILOT_LIVE_FORMAT, mimeType: "audio/webm;codecs=opus" };
const delta = "conversation.item.input_audio_transcription.delta";
const completed = "conversation.item.input_audio_transcription.completed";

class Upstream extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: Array<{ type: string; audio?: string; session?: unknown }> = [];
  send(data: string) {
    const frame = JSON.parse(data);
    this.sent.push(frame);
    this.emit(frame.type);
  }
  reply(data: object) { this.emit("message", JSON.stringify(data)); }
  close() { this.readyState = WebSocket.CLOSED; this.emit("close"); }
}

async function fixture(t: TestContext, opts: { legacy?: boolean; resolver?: () => Promise<string> } = {}) {
  const upstream = new Upstream();
  const dials: string[] = [];
  const requests: string[] = [];
  const handler = createVoiceTranscribeHandler({
    jwtSecret: secret, maxSeconds: 10, openAiTranscribeTimeoutMs: 500,
    resolveOpenAiApiKey: opts.resolver ?? (async () => "test-only"),
    createPilotSocket(url, options) {
      dials.push(url, options.headers.Authorization);
      queueMicrotask(() => upstream.reply({ type: "session.created" }));
      return upstream as unknown as WebSocket;
    },
    fetchImpl: async url => {
      requests.push(String(url));
      return Response.json({ text: "旧协议" });
    },
  });
  const server = createServer();
  server.on("upgrade", (req, sock, head) => {
    if (!handler.handleUpgrade(req, sock, head)) sock.destroy();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { token } = await signAccess({ sub: "123", role: "user" }, secret);
  const ws = new WebSocket("ws://127.0.0.1:" + address.port + VOICE_WS_PATH, ["bearer", token]);
  const frames: Array<Record<string, unknown>> = [];
  const events = new EventEmitter();
  ws.on("message", data => {
    const frame = JSON.parse(String(data));
    frames.push(frame);
    events.emit("frame:" + frame.type, frame);
  });
  const closed = once(ws, "close");
  t.after(async () => { ws.terminate(); await handler.shutdown(); server.close(); });
  const next = (type: string) => once(events, "frame:" + type).then(([frame]) => frame);
  const send = (type: string) => ws.send(JSON.stringify({ type }));
  const ready = async () => {
    const response = next("ready");
    upstream.reply({ type: "session.updated" });
    return response;
  };
  const configuring = once(upstream, "session.update");
  const legacyReady = next("ready");
  await once(ws, "open");
  ws.send(JSON.stringify(opts.legacy ? { ...start, pilotLive: undefined } : start));
  if (opts.legacy) await legacyReady;
  else if (!opts.resolver) await configuring;
  return { ws, send, dials, requests, frames, upstream, next, ready, closed };
}

test("Pilot authenticates, negotiates 24 kHz once, sends PCM in order, previews and commits once without polishing", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(f.dials, ["wss://api.openai.com/v1/realtime?intent=transcription", "Bearer test-only"]);
  assert.deepEqual(f.upstream.sent[0].session, { type: "transcription", audio: { input: {
    format: { type: "audio/pcm", rate: 24000 }, turn_detection: null,
    transcription: { model: "gpt-live-transcribe", delay: "low" },
  } } });
  assert.deepEqual(f.frames, []);
  assert.deepEqual(await f.ready(), { type: "ready", model: "gpt-live-transcribe", format: PILOT_LIVE_FORMAT, maxSeconds: 10 });
  const appended = once(f.upstream, "input_audio_buffer.append");
  f.ws.send(Buffer.from([1, 2]));
  await appended;
  f.upstream.reply({ type: delta, item_id: "a", delta: "点击" });
  f.upstream.reply({ type: delta, item_id: "a", delta: "这里" });
  const committing = once(f.upstream, "input_audio_buffer.commit");
  f.ws.send(Buffer.from([3, 4]));
  f.send("stop");
  f.send("stop");
  await committing;
  assert.deepEqual(f.upstream.sent.slice(1), [
    { type: "input_audio_buffer.append", audio: "AQI=" },
    { type: "input_audio_buffer.append", audio: "AwQ=" },
    { type: "input_audio_buffer.commit" },
  ]);
  f.upstream.reply({ type: "input_audio_buffer.committed", item_id: "a" });
  f.upstream.reply({ type: completed, item_id: "a", transcript: " 点击设置 " });
  f.upstream.reply({ type: completed, item_id: "a", transcript: "多余" });
  await f.closed;
  assert.deepEqual(f.frames.slice(1), [
    { type: "transcript", isFinal: false, text: "点击" },
    { type: "transcript", isFinal: false, text: "点击这里" },
    { type: "pilot_final", text: "点击设置" },
  ]);
  assert.deepEqual(f.requests, []);
  assert.equal(f.upstream.readyState, WebSocket.CLOSED);
});

for (const legacy of [true, false]) {
  test(legacy ? "Normal clients never open live upstream" : "Before ready, rejection negotiates WebM without leaking server errors", { timeout: 5000 }, async t => {
    const f = await fixture(t, { legacy });
    if (!legacy) {
      const response = f.next("ready");
      f.upstream.reply({ type: "error", error: { message: "test-only" } });
      await response;
    }
    assert.equal(f.frames[0].model, "gpt-transcribe");
    assert.equal(f.frames[0].format, undefined);
    assert.equal(f.dials.length, legacy ? 0 : 2);
    f.ws.send(Buffer.from("webm"));
    f.send("stop");
    await f.closed;
    assert.equal(f.requests.length, 1);
    assert.ok(f.frames.some(msg => msg.type === "polish_start" && msg.rawText === "旧协议"));
    assert.doesNotMatch(JSON.stringify(f.frames), /test-only/);
  });
}

for (const scenario of ["early", "cancel", "timeout", "odd", "overlong", "wrong-item", "disconnect", "overflow"]) {
  test("Pilot never executes or replays partial speech: " + scenario, { timeout: 5000 }, async t => {
    const f = await fixture(t);
    await f.ready();
    f.upstream.reply({ type: delta, item_id: "a", delta: "点击" });
    if (scenario === "early") f.upstream.reply({ type: completed, item_id: "a", transcript: "提前" });
    if (scenario === "cancel") f.send("cancel");
    if (scenario === "odd") f.ws.send(Buffer.alloc(3));
    if (scenario === "overlong") f.ws.send(Buffer.alloc(480002));
    if (scenario === "disconnect") f.upstream.close();
    if (scenario === "overflow") f.upstream.reply({ type: delta, item_id: "a", delta: "a".repeat(4096) });
    if (scenario === "timeout" || scenario === "wrong-item") {
      const committing = once(f.upstream, "input_audio_buffer.commit");
      f.ws.send(Buffer.alloc(1920));
      f.send("stop");
      await committing;
      if (scenario === "wrong-item") f.upstream.reply({ type: completed, item_id: "b", transcript: "错误" });
    }
    await f.closed;
    assert.equal(f.upstream.readyState, WebSocket.CLOSED);
    assert.equal(f.frames.some(msg => msg.type === "pilot_final" || msg.type === "polish_start"), false);
    if (scenario !== "cancel") assert.equal(f.frames.at(-1)?.type, "error");
    if (scenario === "timeout") assert.equal(f.frames.at(-1)?.code, "VOICE_UPSTREAM_TIMEOUT");
    if (scenario === "overlong") assert.equal(f.frames.at(-1)?.code, "VOICE_MAX_DURATION");
    assert.deepEqual(f.requests, []);
  });
}
test("Stop during pool resolution does not dial or upload an empty turn", { timeout: 5000 }, async t => {
  let unlock!: (key: string) => void;
  const key = new Promise<string>(resolve => { unlock = resolve; });
  const f = await fixture(t, { resolver: () => key });
  // A following invalid control is an ordered barrier on the authenticated socket.
  const barrier = f.next("error");
  f.send("stop");
  f.send("barrier");
  await barrier;
  unlock("test-only");
  await f.closed;
  assert.deepEqual(f.dials, []);
  assert.deepEqual(f.requests, []);
});

test("Pilot continuous mode advertises keepaliveMs, accepts standby keepalive frames, and releases slot on pilot_final", { timeout: 5000 }, async t => {
  const upstreams: Upstream[] = [];
  let resolveFirstUpstream!: (u: Upstream) => void;
  const firstUpstreamReady = new Promise<Upstream>(resolve => { resolveFirstUpstream = resolve; });
  let resolveSecondUpstream!: (u: Upstream) => void;
  const secondUpstreamReady = new Promise<Upstream>(resolve => { resolveSecondUpstream = resolve; });
  const handler = createVoiceTranscribeHandler({
    jwtSecret: secret, maxSeconds: 10, openAiTranscribeTimeoutMs: 500,
    pilotContinuousNoAudioTimeoutMs: 20_000,
    resolveOpenAiApiKey: async () => "test-only",
    createPilotSocket() {
      const u = new Upstream();
      upstreams.push(u);
      if (upstreams.length === 1) resolveFirstUpstream(u);
      if (upstreams.length === 2) resolveSecondUpstream(u);
      queueMicrotask(() => u.reply({ type: "session.created" }));
      return u as unknown as WebSocket;
    },
  });
  const server = createServer();
  server.on("upgrade", (req, sock, head) => {
    if (!handler.handleUpgrade(req, sock, head)) sock.destroy();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { token } = await signAccess({ sub: "456", role: "user" }, secret);
  t.after(async () => { await handler.shutdown(); server.close(); });

  const ws1 = new WebSocket("ws://127.0.0.1:" + address.port + VOICE_WS_PATH, ["bearer", token]);
  t.after(() => ws1.terminate());
  const frames1: Array<Record<string, unknown>> = [];
  const ev1 = new EventEmitter();
  ws1.on("message", d => { const f = JSON.parse(String(d)); frames1.push(f); ev1.emit("frame:" + f.type, f); });
  await once(ws1, "open");
  ws1.send(JSON.stringify({ ...start, continuous: true }));
  const u1 = await firstUpstreamReady;
  if (!u1.sent.some(s => s.type === "session.update")) await once(u1, "session.update");
  const readyP = once(ev1, "frame:ready");
  u1.reply({ type: "session.updated" });
  const [readyFrame] = await readyP;
  assert.equal(readyFrame.keepaliveMs, 10_000);
  // Keepalive during quiet standby is accepted without UNKNOWN_CONTROL error.
  ws1.send(JSON.stringify({ type: "keepalive" }));
  const appended = once(u1, "input_audio_buffer.append");
  ws1.send(Buffer.from([1, 2]));
  await appended;
  const committing = once(u1, "input_audio_buffer.commit");
  ws1.send(JSON.stringify({ type: "stop" }));
  await committing;
  const finalP = once(ev1, "frame:pilot_final");
  u1.reply({ type: "input_audio_buffer.committed", item_id: "x" });
  u1.reply({ type: completed, item_id: "x", transcript: "打开设置" });
  await finalP;
  assert.equal(frames1.some(f => f.type === "error"), false);
  // Slot was released on pilot_final so an immediate reconnect does not collide with VOICE_BUSY.
  const ws2 = new WebSocket("ws://127.0.0.1:" + address.port + VOICE_WS_PATH, ["bearer", token]);
  t.after(() => ws2.terminate());
  const frames2: Array<Record<string, unknown>> = [];
  const ev2 = new EventEmitter();
  ws2.on("message", d => { const f = JSON.parse(String(d)); frames2.push(f); ev2.emit("frame:" + f.type, f); });
  await once(ws2, "open");
  ws2.send(JSON.stringify({ ...start, continuous: true }));
  const u2 = await secondUpstreamReady;
  if (!u2.sent.some(s => s.type === "session.update")) await once(u2, "session.update");
  const readyAgain = once(ev2, "frame:ready");
  u2.reply({ type: "session.updated" });
  const [secondReady] = await readyAgain;
  assert.equal(secondReady.keepaliveMs, 10_000);
  assert.equal(frames2.some(f => f.code === "VOICE_BUSY"), false);
});
