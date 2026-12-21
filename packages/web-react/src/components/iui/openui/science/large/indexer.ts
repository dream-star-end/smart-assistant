import { csvText } from "../csv";
import { type Frame, type Interval, maxSamples, segmentLimit } from "./protocol";
import type { Signal } from "./stream";

type Level = { lo: Uint32Array; hi: Uint32Array };

// Index complete power-of-two blocks by their *original* min/max positions.
// Fewer than 2N extra integers for the pyramid. For a partial boundary block,
// inspect the raw edge rather than letting a clipped peak leak into the view.
export class TraceIndex {
  private levels: Level[] = [];
  readonly total: number;
  private readonly signal: Signal;
  constructor(signal: Signal) {
    this.signal = signal;
    const { x, y } = signal;
    this.total = y.length;
    if (!this.total || x.length !== y.length || y.length > maxSamples) throw new Error("无效的大表长度");
    for (let width = 2; width <= y.length; width *= 2) {
      const lower = this.levels[this.levels.length - 1];
      const n = Math.floor(y.length / width);
      const lo = new Uint32Array(n), hi = new Uint32Array(n);
      for (let j = 0; j < n; j++) {
        const k = j * 2;
        const a = lower ? lower.lo[k] : k, b = lower ? lower.lo[k + 1] : k + 1;
        const c = lower ? lower.hi[k] : k, d = lower ? lower.hi[k + 1] : k + 1;
        lo[j] = y[a] <= y[b] ? a : b;
        hi[j] = y[c] >= y[d] ? c : d;
      }
      this.levels.push({ lo, hi });
    }
  }

  private check(start: number, end: number) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end >= this.total || start > end) {
      throw new Error("请重新选择采样区间");
    }
  }

  sample(i: number) {
    this.check(i, i);
    return { i, x: this.signal.x[i], y: this.signal.y[i] };
  }

  view({ start, end }: Interval, focus?: number): Frame {
    this.check(start, end);
    const { y, columns, source } = this.signal;
    const length = end - start + 1;
    const power = length <= 1536 ? 0 : Math.ceil(Math.log2(length / 768));
    const group = 2 ** power, level = this.levels[power - 1];
    let lowest = start, highest = start, previous = -1;
    const points: Frame["points"] = [];
    const add = (i: number) => {
      if (i > previous) { points.push(this.sample(i)); previous = i; }
    };
    add(start);
    for (let i = start; i <= end;) {
      const bucket = Math.floor(i / group);
      const until = Math.min(end + 1, (bucket + 1) * group);
      let lo = i, hi = i;
      if (level && until - i === group) {
        lo = level.lo[bucket]; hi = level.hi[bucket];
      } else {
        for (let j = i + 1; j < until; j++) {
          if (y[j] < y[lo]) lo = j;
          if (y[j] > y[hi]) hi = j;
        }
      }
      if (y[lo] < y[lowest]) lowest = lo;
      if (y[hi] > y[highest]) highest = hi;
      add(Math.min(lo, hi)); add(Math.max(lo, hi));
      i = until;
    }
    add(end);
    const cursor = this.sample(focus !== undefined && focus >= start && focus <= end ? focus : highest);
    return { start, end, points, min: this.sample(lowest), max: this.sample(highest),
      total: this.total, columns, source, group, cursor };
  }

  segment({ start, end }: Interval) {
    this.check(start, end);
    if (end - start + 1 > segmentLimit) throw new Error("请先将区间缩小至 4096 个样本以内");
    const { columns, source, x, y } = this.signal;
    const rows = [];
    for (let i = start; i <= end; i++) rows.push([x[i], y[i]]);
    return { data: { columns, rows }, source: source + " · 样本 " + (start + 1) + "–" + (end + 1) };
  }

  file({ start, end }: Interval) {
    this.check(start, end);
    const { columns, x, y } = this.signal;
    const parts: BlobPart[] = [csvText({ columns, rows: [] }).trimEnd() + "\r\n"];
    const encoder = new TextEncoder();
    for (let i = start; i <= end;) {
      const stop = Math.min(end + 1, i + segmentLimit);
      let chunk = "";
      for (; i < stop; i++) chunk += x[i] + "," + y[i] + "\r\n";
      parts.push(encoder.encode(chunk));
    }
    return new Blob(parts, { type: "text/csv;charset=utf-8" });
  }
}
