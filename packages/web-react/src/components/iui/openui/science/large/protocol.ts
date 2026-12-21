import type { Data } from "../types";

// Only a user-selected large local trace uses this worker. Existing signed
// downloads, snapshots, and downstream analysis retain their own budgets.
export const maxSamples = 1_000_000;
export const byteLimit = 64 * 1024 * 1024;
export const segmentLimit = 4096;
export type Sample = { i: number; x: number; y: number };
export type Interval = { start: number; end: number }; // inclusive, zero based
export type Frame = Interval & {
  total: number; columns: string[]; source: string;
  min: Sample; max: Sample; cursor: Sample; group: number; points: Sample[];
};
export type Job =
  | { kind: "load"; file?: File }
  | ({ kind: "zoom"; focus?: number } & Interval)
  | { kind: "inspect"; index: number }
  | ({ kind: "csv" | "accept" } & Interval);
export type Reply =
  | { kind: "frame"; frame: Frame }
  | { kind: "sample"; point: Sample }
  | { kind: "progress"; percent: number }
  | { kind: "csv"; blob: Blob }
  | { kind: "accept"; data: Data; source: string }
  | { kind: "error"; message: string };

export function centerOn(total: number, index: number, width: number): Interval {
  const size = Math.min(total, Math.max(1, Math.round(width)));
  const start = Math.min(total - size, Math.max(0, Math.round(index - (size - 1) / 2)));
  return { start, end: start + size - 1 };
}
