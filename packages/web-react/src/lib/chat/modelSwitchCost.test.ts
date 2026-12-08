import type {AuthorizeSwitch} from '../../hooks/useModelSwitchCost';
import { afterEach, describe, expect, test, vi } from "vitest";
import { ChatSocket, type ChatSocketDeps } from "./socket";

class FakeWS {
  static instances: FakeWS[] = [];
  static OPEN = 1;
  url: string;
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeWS.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close(code: number, reason: string) {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  /** Handshake only: the bridge has not confirmed the container relay yet. */
  handshake() {
    this.readyState = 1;
    this.onopen?.();
  }
  relayReady() {
    this.onmessage?.({ data: JSON.stringify({ type: "sys.relay_ready" }) });
  }
  serverClose(code: number, reason: string) {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function makeSocket(overrides: Partial<ChatSocketDeps> = {}) {
  return new ChatSocket({
    getToken: () => "tok",
    getAuthEpoch: () => 0,
    silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    defaultAgentId: "main",
    ...overrides,
  });
}

const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};
afterEach(()=>{FakeWS.instances=[];vi.unstubAllGlobals();vi.useRealTimers();});
test('cancel before send creates no user row or session',async()=>{
 const authorizeSwitch=vi.fn(async()=>null);
 const sock=makeSocket({authorizeSwitch});
 expect(await sock.sendMessage({sessId:'s1',agentId:'main',model:'gpt-6-astra',text:'keep draft'})).toBe(false);
 expect(sock.sessions.has('s1')).toBe(false);
});
test('silent refusal pauses one queued turn, releases its slot and lets a later explicit send proceed',async()=>{
 vi.useFakeTimers();vi.stubGlobal('WebSocket',FakeWS as unknown as typeof WebSocket);
 let allowed=false;
 const authorizeSwitch=vi.fn<AuthorizeSwitch>(async(input,_opts)=>allowed?{requestId:input.requestId,choice:true as const}:null);
 const sock=makeSocket({authorizeSwitch});sock.setGateReady(true);
 const ws=FakeWS.instances.at(-1)!;ws.handshake();ws.relayReady();
 await sock.sendMessage({sessId:'s1',agentId:'main',model:'gpt-6-astra',text:'first',switchAuthorization:{requestId:'m-cost-first',choice:true}});await flush();
 const sess=sock.sessions.get('s1')!;
 expect(sess.messages.find(m=>m.id==='m-cost-first')?.status).toBe('error');expect(sess._dispatchPaused).toBe(true);
 expect(ws.sent.map(s=>JSON.parse(s)).filter(f=>f.type==='inbound.message')).toHaveLength(0);
 allowed=true;
 await sock.sendMessage({sessId:'s1',agentId:'main',model:'gpt-6-astra',text:'second',switchAuthorization:{requestId:'m-cost-second',choice:true}});await flush();
 const sent=ws.sent.map(s=>JSON.parse(s)).filter(f=>f.type==='inbound.message');
 expect(sent).toHaveLength(1);expect(sent[0].clientMessageId).toBe('m-cost-second');
 expect(authorizeSwitch.mock.calls.every(call=>call[1]?.interactive===false)).toBe(true);
 sock.stop();
});
test('cancelling explicit retry preserves its failed identity and routing',async()=>{
 const sock=makeSocket();await sock.sendMessage({sessId:'s1',agentId:'main',model:'gpt-6-astra',text:'original'});
 const sess=sock.sessions.get('s1')!;
 const user=sess.messages.find(m=>m.role==='user')!;user.status='error';sess._dispatchPaused=true;
 const id=user.id;
 const route=JSON.stringify(user._routing);
 // Install the same production callback after creating a legacy failed row.
 (sock as unknown as {deps:ChatSocketDeps}).deps.authorizeSwitch=async()=>null;
 await sock.retryMessage({sessId:'s1',msgId:id,agentId:'main'});
 expect(user.id).toBe(id);expect(user.status).toBe('error');expect(JSON.stringify(user._routing)).toBe(route);expect(sess._dispatchPaused).toBe(true);
});

test("queued model switch refusal keeps actionable transientNotice and explicit retry opens interactive confirmation", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
  const calls: Array<{ interactive: boolean | undefined; consent: string | undefined }> = [];
  const authorizeSwitch = vi.fn<AuthorizeSwitch>(async (input, opts) => {
    calls.push({ interactive: opts?.interactive, consent: opts?.consent });
    if (opts?.interactive === false && !opts?.consent) return null;
    return { requestId: input.requestId, choice: true as const, consent: "signed-consent-1" };
  });
  const sock = makeSocket({ authorizeSwitch });
  sock.setGateReady(true);
  const ws = FakeWS.instances.at(-1)!;
  ws.handshake();
  ws.relayReady();

  await sock.sendMessage({
    sessId: "s1",
    agentId: "main",
    model: "gpt-6-astra",
    text: "retry me with fee confirm",
    switchAuthorization: { requestId: "m-confirm-1", choice: true },
  });
  await flush();

  const notice = sock.getTransientNotice("s1");
  expect(notice).toMatchObject({
    reason: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
    sourceClientMessageId: "m-confirm-1",
  });
  const user = sock.sessions.get("s1")!.messages.find((m) => m.id === "m-confirm-1")!;
  expect(user.status).toBe("error");
  expect(user._errorCode).toBe("MODEL_SWITCH_CONFIRMATION_REQUIRED");

  await sock.retryMessage({ sessId: "s1", msgId: "m-confirm-1", agentId: "main" });
  await flush();

  expect(calls.some((c) => c.interactive !== false && c.consent === undefined)).toBe(true);
  expect(sock.getTransientNotice("s1")).toBeNull();
  expect(user._errorCode).toBeUndefined();
  const inbound = ws.sent.map((s) => JSON.parse(s)).filter((f) => f.type === "inbound.message");
  expect(inbound).toHaveLength(1);
  expect(inbound[0].clientMessageId).toBe("m-confirm-1");
  expect(inbound[0].modelSwitchConsent).toBe("signed-consent-1");
  sock.stop();
});

test("recoverySkipped MODEL_SWITCH_CONFIRMATION_REQUIRED keeps structured notice metadata and attaches to turnStatusRecord", async () => {
  vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
  const sock = makeSocket();
  sock.setGateReady(true);
  const ws = FakeWS.instances.at(-1)!;
  ws.handshake();
  ws.relayReady();

  // Case 1: no error row present -> falls back to structured transientNotice
  const s1 = sock.ensureSession("s-skip-banner", "main");
  s1.messages.push({ id: "u-src-1", role: "user", text: "first", ts: 1, status: "sent" });
  ws.onmessage?.({
    data: JSON.stringify({
      type: "outbound.ack",
      admitted: false,
      recoverySkipped: true,
      recoverySkippedReason: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
      sourceClientMessageId: "u-src-1",
      peer: { id: "s-skip-banner", kind: "dm" },
      clientMessageId: "m-rec-1",
    }),
  });
  expect(sock.getTransientNotice("s-skip-banner")).toMatchObject({
    reason: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
    sourceClientMessageId: "u-src-1",
  });
  expect(sock.getTransientNotice("s-skip-banner")?.text).toContain("费用需要确认");

  // Case 2: system _turnStatusRecord row exists -> attaches _recoverySkippedNotice and _recoverySkippedReason
  const s2 = sock.ensureSession("s-skip-status", "main");
  s2.messages.push(
    { id: "u-src-2", role: "user", text: "second", ts: 1, status: "sent" },
    {
      id: "status-2",
      role: "system",
      text: "",
      ts: 2,
      _turnStatusRecord: true,
      _errorCode: "engine_error",
      _clientMessageId: "u-src-2",
    },
  );
  ws.onmessage?.({
    data: JSON.stringify({
      type: "outbound.ack",
      admitted: false,
      recoverySkipped: true,
      recoverySkippedReason: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
      sourceClientMessageId: "u-src-2",
      peer: { id: "s-skip-status", kind: "dm" },
      clientMessageId: "m-rec-2",
    }),
  });
  const statusRow = s2.messages.find((m) => m.id === "status-2")!;
  expect(statusRow._recoverySkippedReason).toBe("MODEL_SWITCH_CONFIRMATION_REQUIRED");
  expect(statusRow._recoverySkippedNotice).toContain("费用需要确认");
  sock.stop();
});

test("continueInterruptedTurn runs interactive authorizeSwitch and forwards signed consent", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
  const interactiveCalls: Array<boolean | undefined> = [];
  const authorizeSwitch = vi.fn<AuthorizeSwitch>(async (input, opts) => {
    interactiveCalls.push(opts?.interactive);
    if (opts?.interactive === false && !opts?.consent) return null;
    return { requestId: input.requestId, choice: true as const, consent: "cont-consent-1" };
  });
  const sock = makeSocket({ authorizeSwitch });
  sock.setGateReady(true);
  const ws = FakeWS.instances.at(-1)!;
  ws.handshake();
  ws.relayReady();

  const sess = sock.ensureSession("s-cont", "main");
  sess._selectedModelId = "gpt-6-astra";
  sess.messages.push(
    {
      id: "u-int",
      role: "user",
      text: "long task",
      ts: 1,
      status: "sent",
      _source: "server",
      _routing: { model: "claude-opus-4-6", teamMode: false, effortLevel: null },
    },
    {
      id: "tool-1",
      role: "tool",
      text: "",
      toolName: "Read",
      _completed: true,
      output: "ok",
      _source: "server",
      _clientMessageId: "u-int",
      ts: 2,
    },
    {
      id: "err-int",
      role: "assistant",
      text: "",
      ts: 3,
      _source: "server",
      _errorCode: "service_restart",
      _clientMessageId: "u-int",
    },
  );

  sock.continueInterruptedTurn({ sessId: "s-cont", errorMessageId: "err-int", agentId: "main" });
  await flush();

  expect(interactiveCalls[0]).not.toBe(false);
  const inbound = ws.sent.map((s) => JSON.parse(s)).filter((f) => f.type === "inbound.message");
  expect(inbound).toHaveLength(1);
  expect(inbound[0].model).toBe("gpt-6-astra");
  expect(inbound[0].modelSwitchConsent).toBe("cont-consent-1");
  sock.stop();
});

test("same-model continuation synchronously bypasses authorizeSwitch (0ms WS push) while cross-model/mode switches still authorize", async () => {
  vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);
  const authorizeSwitch = vi.fn<AuthorizeSwitch>(async (input) => ({
    requestId: input.requestId,
    choice: true as const,
    consent: "cross-model-consent",
  }));
  const sock = makeSocket({ authorizeSwitch });
  sock.setGateReady(true);
  const ws = FakeWS.instances.at(-1)!;
  ws.handshake();
  ws.relayReady();

  // Seed an existing session with a confirmed prior turn on claude-opus-4-6 (solo, main).
  const sess = sock.ensureSession("s-same-model", "main");
  sess._selectedModelId = "claude-opus-4-6";
  sess._lastRouting = {
    model: "claude-opus-4-6",
    teamMode: false,
    collabMode: "solo",
    effortLevel: null,
  };
  sess.messages.push(
    {
      id: "u-prev-1",
      role: "user",
      text: "turn 1",
      ts: 1,
      status: "replied",
      _source: "server",
      _routing: {
        model: "claude-opus-4-6",
        teamMode: false,
        collabMode: "solo",
        effortLevel: null,
      },
    },
    {
      id: "a-prev-1",
      role: "assistant",
      text: "reply 1",
      ts: 2,
      _source: "server",
      _clientMessageId: "u-prev-1",
    },
  );

  // 1) Same-model continuation: MUST push inbound.message synchronously before any await!
  const sendPromise = sock.sendMessage({
    sessId: "s-same-model",
    agentId: "main",
    model: "claude-opus-4-6",
    collabMode: "solo",
    teamMode: false,
    text: "turn 2 same model",
  });
  // Assert BEFORE awaiting sendPromise or flushing microtasks (proving 0ms sync path).
  const sentSync = ws.sent.map((s) => JSON.parse(s)).filter((f) => f.type === "inbound.message");
  expect(sentSync).toHaveLength(1);
  expect(sentSync[0].content.text).toBe("turn 2 same model");
  expect(sentSync[0].model).toBe("claude-opus-4-6");
  expect(authorizeSwitch).not.toHaveBeenCalled();
  expect(await sendPromise).toBe(true);

  // Complete turn 2 so session is idle for turn 3.
  ws.onmessage?.({
    data: JSON.stringify({
      type: "outbound.message",
      peer: { id: "s-same-model", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s-same-model",
      clientMessageId: sentSync[0].clientMessageId,
      frameSeq: 1,
      blocks: [{ kind: "text", text: "reply 2" }],
      isFinal: true,
      ts: 10,
    }),
  });

  // 2) Cross-model switch: MUST still invoke authorizeSwitch and NOT send synchronously.
  const crossPromise = sock.sendMessage({
    sessId: "s-same-model",
    agentId: "main",
    model: "gpt-6.1-sol",
    collabMode: "solo",
    teamMode: false,
    text: "turn 3 switch model",
  });
  expect(
    ws.sent.map((s) => JSON.parse(s)).filter((f) => f.type === "inbound.message"),
  ).toHaveLength(1);
  expect(authorizeSwitch).toHaveBeenCalledTimes(1);
  expect(await crossPromise).toBe(true);
  await flush();
  const sentAfterCross = ws.sent.map((s) => JSON.parse(s)).filter((f) => f.type === "inbound.message");
  expect(sentAfterCross).toHaveLength(2);
  expect(sentAfterCross[1].model).toBe("gpt-6.1-sol");
  expect(sentAfterCross[1].modelSwitchConsent).toBe("cross-model-consent");

  // 3) Same model but switching collaboration mode (solo -> team) or pending prepared switch: MUST authorize.
  ws.onmessage?.({
    data: JSON.stringify({
      type: "outbound.message",
      peer: { id: "s-same-model", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s-same-model",
      clientMessageId: sentAfterCross[1].clientMessageId,
      frameSeq: 2,
      blocks: [{ kind: "text", text: "reply 3" }],
      isFinal: true,
      ts: 20,
    }),
  });
  authorizeSwitch.mockClear();
  const teamPromise = sock.sendMessage({
    sessId: "s-same-model",
    agentId: "main",
    model: "gpt-6.1-sol",
    collabMode: "team",
    teamMode: true,
    text: "turn 4 team mode",
  });
  expect(authorizeSwitch).toHaveBeenCalledTimes(1);
  expect(await teamPromise).toBe(true);
  sock.stop();
});
