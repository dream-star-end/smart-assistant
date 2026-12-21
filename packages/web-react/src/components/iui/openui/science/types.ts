// All internal marks use an opaque sRGB palette and a 900 × 540 artboard.
// The same marks feed the browser and downloads. Never accept marks as input.
export type Point = [number, number];
export type Mark = { cursorOnly?: true } & (
  | { kind: "path"; points: Point[]; closed?: boolean; dash?: boolean; stroke?: string; fill?: string; width?: number }
  | { kind: "circle"; x: number; y: number; r: number; fill: string; stroke?: string }
  | { kind: "rect"; x: number; y: number; w: number; h: number; fill: string; stroke?: string }
  | { kind: "text"; x: number; y: number; text: string; font?: "Arial" | "Times New Roman" | "Courier New"; size: number; color: string; anchor?: "start" | "middle" | "end" });

export const color = (r: number, g: number, b: number) => "#" +
  [r, g, b].map(v => Math.min(255, Math.max(0, Math.round(v))).toString(16).padStart(2, "0")).join("");
export const ink = color(23, 39, 65), muted = color(76, 96, 119), grid = color(219, 228, 237);
export const paper = color(255, 255, 255);
export const palette = [color(12, 104, 181), color(205, 78, 36), color(6, 134, 122), color(130, 86, 179)];

export type Mode = "line" | "scatter" | "error" | "spectrum" | "heatmap" | "contour" |
  "surface" | "vector" | "orbit" | "wave" | "interference" | "array" | "vlbi";
export type Data = { columns: string[]; rows: number[][] };
export type Figure = { title: string; xLabel: string; yLabel: string; zLabel: string; data: Data };
export type View = { yaw: number; pitch: number; zoom: number };
