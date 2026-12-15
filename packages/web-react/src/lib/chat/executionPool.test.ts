import { afterEach, expect, test, vi } from "vitest";
import { ExecutionPool } from "./executionPool";
import { selectSessionDevice } from "../sessionExecution";

class Wire {
  static links = new Map<string, Wire>();
  readyState = 1;
  onopen?: (e: unknown) => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: (e: { code: number; reason: string }) => void;
  packets: Array<{ type: string; peer?: { id: string }; peers?: {peerId: string}[] }> = [];
  constructor(url: string) {
    Wire.links.set(new URL(url).searchParams.get("device") ?? "cloud", this);
  }
  send(raw: string) { this.packets.push(JSON.parse(raw)); }
  receive(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  close(code: number, reason: string) {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

afterEach(() => { localStorage.clear(); Wire.links.clear(); vi.unstubAllGlobals(); });

function start() {
  vi.stubGlobal("WebSocket", Wire);
  const pool = new ExecutionPool({
    getToken: () => "local-test", getAuthEpoch: () => 1, defaultAgentId: "main",
    silentRefresh: async epoch => ({ kind: "transient", epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
  });
  pool.select("u", "C", null);
  pool.start();
  pool.setGateReady(true);
  return pool;
}

test("cloud, Mac and Windows dispatch concurrently; loss of one cannot take down the others", async () => {
  const pool = start();
  const pairs = [["C", "cloud"], ["A", "mac"], ["B", "win"]] as const;
  try {
    for (const [sid, device] of pairs) {
      if (device !== "cloud") selectSessionDevice("u", sid, device);
      pool.select("u", sid, device === "cloud" ? null : device);
      pool.forSession(sid).ensureSession(sid, "main");
      pool.setActiveSession(sid);
      const wire = Wire.links.get(device)!;
      if (device === "cloud") wire.onopen?.({});
      else wire.receive({ type: "sys.desktop_bound", deviceId: device });
      wire.receive({ type: "sys.relay_ready" });
      expect(await pool.forSession(sid).sendMessage({ sessId: sid, agentId: "main", text: sid })).toBe(true);
    }
    await vi.waitFor(() => {
      for (const [sid, device] of pairs) {
        const wire = Wire.links.get(device)!;
        expect(wire.readyState).toBe(1);
        expect(wire.packets.filter(p => p.type === "inbound.message").map(p => p.peer?.id)).toEqual([sid]);
        expect(wire.packets.flatMap(p => p.peers ?? []).every(p => p.peerId === sid)).toBe(true);
        expect(pool.read(sid).isSessionBusy(sid)).toBe(true);
      }
    });
    expect(pool.current).toBe(pool.read("B"));
    const active = pool.read("C").sessions.get("C")!;
    active._isFirstTurnAfterReady = false;
    Wire.links.get("cloud")!.receive({ type: "sys.cold_start", peer: { id: "B" } });
    expect(active._isFirstTurnAfterReady).toBe(false);
    Wire.links.get("cloud")!.receive({ type: "sys.cold_start", peer: { id: "C" } });
    expect(active._isFirstTurnAfterReady).toBe(true);
    selectSessionDevice("u", "B", "other");
    pool.select("u", "B", "other");
    expect(pool.current).toBe(pool.read("B"));
    expect(pool.current.matchesExecution("B")).toBe(false);
    expect(Wire.links.has("other")).toBe(false);
    selectSessionDevice("u", "B", "win");
    Wire.links.get("mac")!.close(4503, JSON.stringify({ reason: "desktop_offline", retryAfterSec: 5 }));
    for (const name of ["cloud", "win"]) expect(Wire.links.get(name)?.readyState).toBe(1);
    expect(pool.read("B").relayReady).toBe(true);
    expect(pool.read("C").relayReady).toBe(true);
    expect(pool.read("A").relayReady).toBe(false);
    expect(pool.read("C").safeWsSend(JSON.stringify({ type: "inbound.message", peer: { id: "A" } }))).toBe(false);
    expect(Wire.links.size).toBe(3);
  } finally { pool.stop(); pool.resetSessions(); }
});

test("move only idle owner and preserve history; logout clears all execution links", () => {
  const pool = start();
  try {
    const cloud = pool.current;
    const old = cloud.ensureSession("C", "main", "history");
    selectSessionDevice("u", "C", "laptop");
    pool.select("u", "C", "laptop");
    expect(pool.current).not.toBe(cloud);
    expect(pool.current.sessions.get("C")).toBe(old);
    expect(cloud.sessions.has("C")).toBe(false);
    expect(Wire.links.get("cloud")?.readyState).toBe(1);
    selectSessionDevice("u", "C", null);
    pool.select("u", "C", null);
    expect(pool.current.sessions.get("C")).toBe(old);
    expect(Wire.links.get("laptop")?.readyState).toBe(3);
    cloud.scheduleNotify({ immediate: true });
    expect(pool.getSnapshot().sessions.has("C")).toBe(true);
    pool.select(undefined, undefined, null);
    expect(pool.getSnapshot().sessions.size).toBe(0);
    expect(Wire.links.get("laptop")?.readyState).toBe(3);
    expect([...pool.entries()]).toEqual([]);
  } finally { pool.stop(); pool.resetSessions(); }
});
