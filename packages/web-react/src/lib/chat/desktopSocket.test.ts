import { afterEach, expect, test, vi } from "vitest";
import { ChatSocket } from "./socket";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test.each([
  ["Chrome/136", false],
  ["Electron/43", false],
  ["Electron/43 ClarvyDesktop/0.5.2 (darwin; arm64)", true],
] as const)("chat transport %s: surface selection and a real reconnect on desktop only", (ua, desktop) => {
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
    socket.start();
    socket.setLaneReady(true);
    socket.setGateReady(true);
    expect(connections).toHaveLength(1);
    expect(new URL(connections[0]!).search).toBe(desktop ? "?surface=desktop" : "");
    const session = socket.ensureSession("retained", "main");
    socket.reconnectForExecutionEnv();
    vi.advanceTimersByTime(5000);
    expect(connections).toHaveLength(desktop ? 2 : 1);
    expect(socket.sessions.get("retained")).toBe(session);
  } finally {
    socket.stop();
  }
});
