import { afterEach, describe, expect, test, vi } from "vitest";
import { ChatSocket, nextStreamRenderCostMs, streamNotifyWindowMs } from "./socket";

// OCV5-422: 流式渲染通知的间隔按实测渲染耗时自适应。慢 CPU 上固定 120ms 让渲染首尾相接、主线程满载。
describe("streamNotifyWindowMs / nextStreamRenderCostMs", () => {
  test("快设备仍是 120ms;慢设备按耗时 ×3,封顶 1 秒", () => {
    expect(streamNotifyWindowMs(0)).toBe(120);
    expect(streamNotifyWindowMs(30)).toBe(120);
    expect(streamNotifyWindowMs(100)).toBe(300);
    expect(streamNotifyWindowMs(250)).toBe(750);
    expect(streamNotifyWindowMs(800)).toBe(1000);
    expect(streamNotifyWindowMs(Number.NaN)).toBe(120);
    expect(streamNotifyWindowMs(-5)).toBe(120);
  });

  test("指数平均:首个样本直接采用,之后 0.6/0.4 平滑,坏样本忽略", () => {
    expect(nextStreamRenderCostMs(0, 200)).toBe(200);
    expect(nextStreamRenderCostMs(200, 100)).toBeCloseTo(160);
    expect(nextStreamRenderCostMs(160, Number.NaN)).toBe(160);
    expect(nextStreamRenderCostMs(160, -1)).toBe(160);
  });
});

function makeSocket() {
  return new ChatSocket({
    getToken: () => "tok",
    getAuthEpoch: () => 0,
    silentRefresh: async (epoch: number) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
    defaultAgentId: "main",
  } as ConstructorParameters<typeof ChatSocket>[0]);
}

describe("ChatSocket 流式通知节奏", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("一次渲染 200ms 时,流式中下一次通知等到 600ms 窗口;本轮结束的变更改到下一帧", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    // 帧回调走假定时器(16ms 一帧),时间线完全由用例推进。
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const socket = makeSocket();
    socket.loadStored({ id: "s1", title: "t", agentId: "main", messages: [], createdAt: 1, lastAt: 2 } as never);
    const sess = socket.sessions.get("s1") as unknown as { _sendingInFlight?: boolean };
    sess._sendingInFlight = true;
    const renders: number[] = [];
    socket.subscribe(() => {
      renders.push(Date.now());
      clock += 200; // 模拟这次通知触发的 React 渲染耗时
    });
    const notify = () => (socket as unknown as { scheduleNotify(): void }).scheduleNotify();

    notify();
    await vi.advanceTimersByTimeAsync(300);
    expect(renders).toHaveLength(1);
    const first = renders[0]!;

    notify();
    await vi.advanceTimersByTimeAsync(300);
    expect(renders).toHaveLength(1); // 旧的 120ms 窗口早该刷新了;现在按 200ms × 3 等
    await vi.advanceTimersByTimeAsync(300);
    expect(renders).toHaveLength(2);
    expect(renders[1]! - first).toBe(600);

    notify(); // 又一个流式 delta,排进 600ms 窗口
    await vi.advanceTimersByTimeAsync(50);
    sess._sendingInFlight = false; // final:本轮结束
    const endedAt = Date.now();
    notify();
    await vi.advanceTimersByTimeAsync(40);
    expect(renders).toHaveLength(3);
    // 下一帧就刷新,不等还剩 ~500ms 的流式窗口。
    expect(renders[2]! - endedAt).toBeLessThanOrEqual(16);
    expect(renders[2]! - renders[1]!).toBeLessThan(600);
  });

  test("没有进行中的轮次时不降频,也不测量", async () => {
    vi.useFakeTimers({ now: 2_000_000 });
    const socket = makeSocket();
    const renders: number[] = [];
    socket.subscribe(() => renders.push(Date.now()));
    const notify = () => (socket as unknown as { scheduleNotify(): void }).scheduleNotify();
    notify();
    await vi.advanceTimersByTimeAsync(20);
    notify();
    await vi.advanceTimersByTimeAsync(20);
    expect(renders).toHaveLength(2);
    expect((socket as unknown as { streamRenderCostMs: number }).streamRenderCostMs).toBe(0);
  });

  test("首帧非空 thinking / text 绕过流式节流 0ms 直通上屏，后续增量保持节流，换轮与切会话重置标记", async () => {
    vi.useFakeTimers({ now: 3_000_000 });
    vi.stubGlobal(
      "requestAnimationFrame",
      (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16) as unknown as number,
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

    class FakeWS {
      static instances: FakeWS[] = [];
      static OPEN = 1;
      readyState = 0;
      bufferedAmount = 0;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onclose: ((e: { code: number; reason: string }) => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        FakeWS.instances.push(this);
      }
      send(d: string) {
        this.sent.push(d);
      }
      close() {
        this.readyState = 3;
      }
      emit(frame: unknown) {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }
    vi.stubGlobal("WebSocket", FakeWS as unknown as typeof WebSocket);

    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);

    const socket = makeSocket();
    socket.setGateReady(true);
    const ws = FakeWS.instances.at(-1)!;
    ws.readyState = 1;
    ws.onopen?.();
    ws.emit({ type: "sys.relay_ready" });

    const s1 = socket.ensureSession("s1", "main");
    socket.setActiveSession("s1");
    socket.beginTurn(s1, "cm-1", "main");

    const renders: number[] = [];
    socket.subscribe(() => {
      renders.push(Date.now());
      clock += 200; // 让自适应节流窗口拉大到 600ms，凸显首帧 0ms 直通
    });

    // 先触发一次普通通知建立 600ms 流式节流窗口
    socket.scheduleNotify();
    await vi.advanceTimersByTimeAsync(20);
    expect(renders).toHaveLength(1);
    const baselineAt = renders[0]!;

    // 10ms 后到达纯空白 thinking 增量：不消耗首帧直通资格，保持节流
    await vi.advanceTimersByTimeAsync(10);
    ws.emit({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s1",
      clientMessageId: "cm-1",
      frameSeq: 1,
      blocks: [{ kind: "thinking", text: "   " }],
      isFinal: false,
      ts: Date.now(),
    });
    expect(renders).toHaveLength(1);

    // 再过 10ms（仍在 600ms 节流窗内）到达首个非空 thinking 帧：必须 0ms 同步直通上屏
    await vi.advanceTimersByTimeAsync(10);
    const firstThinkAt = Date.now();
    ws.emit({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s1",
      clientMessageId: "cm-1",
      frameSeq: 2,
      blocks: [{ kind: "thinking", text: "先分析问题" }],
      isFinal: false,
      ts: firstThinkAt,
    });
    expect(renders).toHaveLength(2);
    expect(renders[1]).toBe(firstThinkAt);
    expect(firstThinkAt - baselineAt).toBeLessThan(120);

    // 后续 thinking 增量（10ms 后）必须继续受流式节流保护
    await vi.advanceTimersByTimeAsync(10);
    ws.emit({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s1",
      clientMessageId: "cm-1",
      frameSeq: 3,
      blocks: [{ kind: "thinking", text: "，继续推理" }],
      isFinal: false,
      ts: Date.now(),
    });
    expect(renders).toHaveLength(2);

    // 20ms 后到达首个非空 text 帧（此时 thinking 的节流定时器仍在等）：必须取消定时器并 0ms 同步直通上屏
    await vi.advanceTimersByTimeAsync(20);
    const firstTextAt = Date.now();
    ws.emit({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s1",
      clientMessageId: "cm-1",
      frameSeq: 4,
      blocks: [{ kind: "text", text: "你好" }],
      isFinal: false,
      ts: firstTextAt,
    });
    expect(renders).toHaveLength(3);
    expect(renders[2]).toBe(firstTextAt);

    // 后续 text 增量（10ms 后）保持节流，不会立即刷屏
    await vi.advanceTimersByTimeAsync(10);
    ws.emit({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s1",
      clientMessageId: "cm-1",
      frameSeq: 5,
      blocks: [{ kind: "text", text: "，世界" }],
      isFinal: false,
      ts: Date.now(),
    });
    expect(renders).toHaveLength(3);

    // 切到另一会话再切回 s1：切换会话重置直通标记，下一帧非空 text 立即上屏
    socket.setActiveSession("s2");
    socket.setActiveSession("s1");
    await vi.advanceTimersByTimeAsync(10);
    const afterSwitchAt = Date.now();
    ws.emit({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s1",
      clientMessageId: "cm-1",
      frameSeq: 6,
      blocks: [{ kind: "text", text: "！" }],
      isFinal: false,
      ts: afterSwitchAt,
    });
    expect(renders).toHaveLength(4);
    expect(renders[3]).toBe(afterSwitchAt);

    // 回合结束并开启第 2 轮：普通通知落入流式节流窗口，而第 2 轮首帧非空 text 再次 0ms 直通上屏
    ws.emit({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s1",
      clientMessageId: "cm-1",
      frameSeq: 7,
      blocks: [],
      isFinal: true,
      ts: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(20);
    const rendersBeforeTurn2 = renders.length;

    socket.beginTurn(s1, "cm-2", "main");
    // 开启第 2 轮后立刻触发的普通通知落入 600ms 节流窗口（不刷屏）
    socket.scheduleNotify();
    await vi.advanceTimersByTimeAsync(20);
    expect(renders.length).toBe(rendersBeforeTurn2);

    await vi.advanceTimersByTimeAsync(10);
    const turn2TextAt = Date.now();
    ws.emit({
      type: "outbound.message",
      peer: { id: "s1", kind: "dm" },
      sessionKey: "agent:main:webchat:dm:s1",
      clientMessageId: "cm-2",
      frameSeq: 8,
      blocks: [{ kind: "text", text: "第二轮首字" }],
      isFinal: false,
      ts: turn2TextAt,
    });
    expect(renders.length).toBe(rendersBeforeTurn2 + 1);
    expect(renders.at(-1)).toBe(turn2TextAt);

    socket.stop();
  });
});
