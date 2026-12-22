import { afterEach, expect, test, vi } from "vitest";
import { selectSessionDevice } from "../sessionExecution";
import { ChatSocket } from "./socket";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test.each([
  "Chrome/136", "Electron/43", "Electron/43 ClarvyDesktop/0.5.2 (darwin; arm64)",
] as const)("chat transport %s: only explicit session intent can dial a device", (ua) => {
  vi.useFakeTimers();
  const connections: string[] = [];
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
  vi.stubGlobal("WebSocket", class {
    readyState = 1;
    onclose?: (e: { code: number; reason: string }) => void;
    constructor(url: string) { connections.push(url); }
    close(code: number, reason: string) {
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }
  });
  const socket = new ChatSocket({
    getToken: () => "tok", getAuthEpoch: () => 0,
    silentRefresh: async epoch => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {}, defaultAgentId: "main",
  });
  try {
    socket.selectExecution("42", null);
    socket.start();
    socket.setLaneReady(true);
    socket.setGateReady(true);
    expect(connections).toHaveLength(1);
    expect(new URL(connections[0]!).search).toBe("");
    const session = socket.ensureSession("retained", "main");
    selectSessionDevice("42", "retained", "dev-1");
    socket.selectExecution("42", "dev-1");
    vi.advanceTimersByTime(5000);
    expect(connections).toHaveLength(2);
    expect(new URL(connections[1]!).search).toBe("?device=dev-1");
    expect(socket.sessions.get("retained")).toBe(session);
  } finally {
    socket.stop();
  }
});

test.each(["dev-1", "another-device", null])("require a positive matching device acknowledgement (%s)", ack => {
  vi.useFakeTimers();
  const wires: string[] = [];
  const close = vi.fn();
  let deliver!: (packet: unknown) => void;
  vi.stubGlobal("WebSocket", class {
    readyState = 1;
    onmessage?: (e: {data: string}) => void;
    constructor() { deliver = packet => this.onmessage?.({ data: JSON.stringify(packet) }); }
    send(data: string) { wires.push(data); }
    close() { this.readyState = 3; close(); }
  });
  const socket = new ChatSocket({
    getToken: () => "tok", getAuthEpoch: () => 0,
    silentRefresh: async epoch => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {}, defaultAgentId: "main",
  });
  try {
    selectSessionDevice("42", "A", "dev-1");
    socket.selectExecution("42", "dev-1");
    socket.start();
    const local = socket.ensureSession("A", "main");
    socket.ensureSession("B", "main");
    socket.setGateReady(true);
    const frame = (id: string) => JSON.stringify({ type: "inbound.message", peer: { id } });
    expect(socket.safeWsSend(frame("A"))).toBe(false);
    expect(wires).toEqual([]);
    deliver(ack ? { type: "sys.desktop_bound", deviceId: ack } : { type: "sys.relay_ready" });
    if (ack !== "dev-1") {
      expect(close).toHaveBeenCalledOnce();
      expect(wires).toEqual([]);
      return;
    }
    const hello = wires.map(raw => JSON.parse(raw)).find(f => f.type === "inbound.hello");
    expect(hello.peers.map((p: { peerId: string }) => p.peerId)).toEqual(["A"]);
    expect(socket.safeWsSend(frame("A"))).toBe(true);
    expect(socket.safeWsSend(frame("B"))).toBe(false);
    expect(wires).not.toContain(frame("B"));
    local._sendingInFlight = true;
    expect(socket.selectExecution("42", null)).toBe(false);
    expect(close).not.toHaveBeenCalled();
    local._sendingInFlight = false;
    expect(socket.selectExecution("42", null)).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    socket.stop();
  }
});

test.each(["dev-1", "another-device", null])(
  "allow sys.frontend_build before sys.desktop_bound without breaking fail-closed verification (%s)",
  ack => {
    vi.useFakeTimers();
    const wires: string[] = [];
    const close = vi.fn();
    let deliver!: (packet: unknown) => void;
    vi.stubGlobal("WebSocket", class {
      readyState = 1;
      onmessage?: (e: { data: string }) => void;
      constructor() { deliver = packet => this.onmessage?.({ data: JSON.stringify(packet) }); }
      send(data: string) { wires.push(data); }
      close() { this.readyState = 3; close(); }
    });
    const socket = new ChatSocket({
      getToken: () => "tok", getAuthEpoch: () => 0,
      silentRefresh: async epoch => ({ kind: "transient", epoch, retryAfterMs: 500 }),
      onAuthExpired: () => {}, defaultAgentId: "main",
    });
    try {
      selectSessionDevice("42", "A", "dev-1");
      socket.selectExecution("42", "dev-1");
      socket.start();
      socket.ensureSession("A", "main");
      socket.setGateReady(true);
      const frame = JSON.stringify({ type: "inbound.message", peer: { id: "A" } });

      // Server pre-auth build announcement arrives before sys.desktop_bound.
      deliver({ type: "sys.frontend_build", build: "b54e6b72fae6fafb" });
      expect(close).not.toHaveBeenCalled();
      expect(socket.safeWsSend(frame)).toBe(false);
      expect(wires).toEqual([]);

      deliver(ack ? { type: "sys.desktop_bound", deviceId: ack } : { type: "sys.relay_ready" });
      if (ack !== "dev-1") {
        expect(close).toHaveBeenCalledOnce();
        expect(wires).toEqual([]);
        return;
      }
      expect(close).not.toHaveBeenCalled();
      const hello = wires.map(raw => JSON.parse(raw)).find(f => f.type === "inbound.hello");
      expect(hello.peers.map((p: { peerId: string }) => p.peerId)).toEqual(["A"]);
      expect(socket.safeWsSend(frame)).toBe(true);
    } finally {
      socket.stop();
    }
  },
);
