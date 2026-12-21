import { afterEach, expect, it, vi } from "vitest";
import { TraceIndex } from "./indexer";
import { centerOn, byteLimit, maxSamples } from "./protocol";
import { openTrace } from "./runner";
import { illustrative, readTrace, type Signal } from "./stream";

function source(text: string | Uint8Array) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return {
    name: "实验.csv", size: bytes.length,
    slice: (a: number, b: number) => ({ arrayBuffer: async () => bytes.slice(a,b).buffer }),
  } as unknown as File;
}

const signal = (values: number[]): Signal => ({
  x: Float64Array.from(values, (_,i) => i / 100), y: Float64Array.from(values),
  source: "合成", columns: ["x", "y"],
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("keeps both isolated spikes and original positions through one million samples", () => {
  const table = illustrative();
  const idx = new TraceIndex(table);
  const frame = idx.view({ start: 0, end: maxSamples - 1 });
  expect(frame.points.length).toBeLessThan(1540);
  expect(frame.total).toBe(1_000_000);
  expect(frame.max).toEqual({ i: 500000, x: 500, y: 9 });
  expect(frame.min).toEqual({ i: 725119, x: 725.119, y: -5 });
  expect(frame.points).toContainEqual(frame.min);
  expect(frame.points).toContainEqual(frame.max);
  expect(frame.points[0].i).toBe(0);
  expect(frame.points.at(-1)?.i).toBe(maxSamples - 1);
  expect(frame.points.every((p, k) => !k || p.i > frame.points[k - 1].i)).toBe(true);
  expect(() => idx.segment(frame)).toThrow(/4096/);
  const around = centerOn(idx.total, frame.max.i, 4096);
  const section = idx.segment(around);
  expect(section.data.rows).toHaveLength(4096);
  expect(section.data.rows[500000 - around.start]).toEqual([500,9]);
  expect(section.source).toContain("合成");
});

it("never leaks an extremum outside a clipped bucket and fully resolves short spans", () => {
  const raw = Array.from({ length: 9530 }, (_,i) => Math.sin(i * 0.04));
  raw[10] = 1e10;
  raw[9515] = -1e10;
  const index = new TraceIndex(signal(raw));
  const interval = { start: 11, end: 9514 };
  const frame = index.view(interval);
  const slice = raw.slice(interval.start, interval.end + 1);
  expect(frame.min.y).toEqual(Math.min(...slice));
  expect(frame.max.y).toEqual(Math.max(...slice));
  const short = index.view({ start: 44, end: 86 }, 60);
  expect(short.group).toBe(1);
  expect(short.points.map(p => p.y)).toEqual(raw.slice(44,87));
  expect(short.cursor.i).toBe(60);
  expect(centerOn(80, 79, 10)).toEqual({ start: 70, end: 79 });
  expect(centerOn(80, 0, 10)).toEqual({ start: 0, end: 9 });
  expect(centerOn(3, 0, 10)).toEqual({ start: 0, end: 2 });
  expect(() => index.view({ start: 0.1, end: 2 })).toThrow();
  expect(() => index.view({ start: 0, end: raw.length })).toThrow();
});

it("decodes CSV with chunk boundaries splitting a CRLF or a decimal field", async () => {
  const prefix = '"t, s",A\r\n';
  const count = Math.floor((262144 - prefix.length - 4) / 5);
  const rest = 262144 - prefix.length - count * 5;
  const s = prefix + "1,2\r\n".repeat(count) + "2," + "0".repeat(rest - 3) + "\r\n";
  expect(s.indexOf("\r\n", 262143)).toBe(262143);
  const signal = await readTrace(source(s + "3.4e-6,-5.2"), () => {});
  expect(signal.columns).toEqual(["t, s","A"]);
  expect(signal.x).toHaveLength(count + 2);
  expect(signal.x.at(-1)).toBe(3.4e-6);
  expect(signal.y.at(-1)).toBe(-5.2);
  const tab = await readTrace(source("x\ty\n0\t1\n0\t2"), () => {});
  expect([...tab.x]).toEqual([0,0]);
  expect([...tab.y]).toEqual([1,2]);
});

it("rejects malformed and oversized input without dropping rows or columns", async () => {
  for (const s of [
    "x,y\n1,2\n\n2,3", "x,y,z\n1,2,3", "x,x\n1,2", "1,2\n3,4",
    "x,y\n1,=4+5", "t,v\n-1,1e99", "x,y\n", "x,y\n0,NaN", "x,y\n0,",
    "x,y\n" + "0,0\n".repeat(2048) + "2,inf", new Uint8Array([255]),
  ]) await expect(readTrace(source(s), () => {})).rejects.toThrow();
  await expect(readTrace({ name: "a.csv", size: byteLimit + 1 } as File, () => {})).rejects.toThrow(/64 MiB/);
});

it("downloads raw rows, including samples not chosen for display, with escaped text headers", async () => {
  const signal = await readTrace(source("=x,y\n" + "1.2,0.000001\n".repeat(1788)), () => {});
  const table = new TraceIndex(signal);
  const blob = table.file({ start: 0, end: 1787 });
  const text = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
  const lines = text.trim().split("\r\n");
  expect(lines).toHaveLength(1789);
  expect(lines[0]).toContain("'=x");
  expect(lines[1788]).toBe("1.2,0.000001");
});

it("coalesces cursor work, cancels stale callbacks and bounds worker ownership", () => {
  class Mock {
    static handles: Mock[] = [];
    constructor() { Mock.handles.push(this); }
    onmessage?: (e: { data: unknown }) => void;
    terminate = vi.fn();
    postMessage = vi.fn();
  }
  vi.useFakeTimers();
  vi.stubGlobal("Worker", Mock);
  const reply = vi.fn(), fail = vi.fn();
  const a = openTrace(reply, fail), b = openTrace(reply, fail);
  try {
    expect(() => openTrace(reply,fail)).toThrow();
    const worker = Mock.handles[0];
    for (const index of [1,2,3]) a.send({ kind: "inspect", index });
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    worker.onmessage!({ data: { kind: "sample", point: { i: 1 } } });
    expect(worker.postMessage).toHaveBeenLastCalledWith({ kind: "inspect", index: 3 });
    expect(reply).not.toHaveBeenCalled();
    a.dispose();
    worker.onmessage!({ data: { kind: "sample", point: { i: 3 } } });
    expect(reply).not.toHaveBeenCalled();
    b.send({ kind: "load" });
    vi.advanceTimersByTime(46000);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(Mock.handles.every(w => w.terminate.mock.calls.length === 1)).toBe(true);
  } finally { a.dispose(); b.dispose(); }
});
