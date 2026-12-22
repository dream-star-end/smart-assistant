import type { Mode } from "./types";
export const modes = ["line", "scatter", "error", "spectrum", "heatmap", "contour", "surface", "vector", "orbit",
  "wave", "interference", "array", "vlbi"] as const satisfies readonly Mode[];
export const isMode = (m: unknown): m is Mode => typeof m === "string" && modes.some(item => m === item);
export const isModel = (m: Mode) => m === "wave" || m === "interference" || m === "array" || m === "vlbi";
export const boards = ["linked", "fit", "signal", "field", "large", "fft", "psd", "stft", "correlation", "filter",
  "linear", "quadratic", "exponential", "cloud", "waves", "dipole", ...modes] as const;
export type BoardKind = typeof boards[number];
export function boardMode(kind: string, hasData: boolean): Mode | undefined {
  if (isMode(kind)) return kind;
  switch (kind) {
    case "linked": case "fit": case "large": case "linear": case "quadratic": case "exponential": return "line";
    case "signal": case "fft": case "psd": case "stft": case "correlation": case "filter":
      return hasData ? "line" : "spectrum";
    case "cloud": return "orbit";
    case "field": case "waves": case "dipole": return "surface";
  }
}
export type Provenance = {
  dataPath?: string;
  scriptPath?: string;
  dataSha256?: string;
};
export type Sha256Status = "none" | "matched" | "mismatch" | "unavailable";
export type Specification = {
  title: string; mode: Mode; rows?: number[][]; labels?: string[]; params?: number[]; source?: string;
  board?: BoardKind; jobId?: string;
  dataPath?: string; scriptPath?: string; dataSha256?: string;
};
