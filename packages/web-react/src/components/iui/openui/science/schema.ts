import type { Mode } from "./types";
export const modes = ["line", "scatter", "error", "spectrum", "heatmap", "contour", "surface", "vector", "orbit",
  "wave", "interference", "array", "vlbi"] as const satisfies readonly Mode[];
export const isMode = (m: unknown): m is Mode => typeof m === "string" && modes.some(item => m === item);
export const isModel = (m: Mode) => m === "wave" || m === "interference" || m === "array" || m === "vlbi";
export type Provenance = {
  dataPath?: string;
  scriptPath?: string;
  dataSha256?: string;
};
export type Sha256Status = "none" | "matched" | "mismatch" | "unavailable";
export type Specification = {
  title: string; mode: Mode; rows?: number[][]; labels?: string[]; params?: number[]; source?: string;
  dataPath?: string; scriptPath?: string; dataSha256?: string;
};
