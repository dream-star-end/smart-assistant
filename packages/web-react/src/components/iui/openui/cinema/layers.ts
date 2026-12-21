import type { Theme } from "./effects";

type Layer =
  | { kind: "sky"; seed: number; count: number }
  | { kind: "disk" | "pulse"; x: number; y: number; r: number }
  | { kind: "bg"; color: string }
  | { kind: "glow"; x: number; y: number; r: number; color: string; alpha: number }
  | { kind: "beam"; x: number; y: number; x2: number; y2: number; color: string; width: number }
  | { kind: "vortex" | "embers" | "warp"; x: number; y: number; r: number; count: number; color: string };
export type Film = { layers: Layer[]; disk: boolean; pulse: boolean };

export function theme(value: unknown): value is Theme {
  return value === "ember" || value === "ice" || value === "violet";
}
function within(n: unknown, min: number, max: number): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
}
function color(s: unknown): s is string {
  return typeof s === "string" && s.length === 7 && /^#[a-f\d]{6}$/i.test(s);
}

// A script may animate cheap vector layers but cannot enqueue a pixel bake,
// regenerate star textures, issue GPU commands, or expand the worker quota.
export function parseFilm(value: unknown, scripted = false): Film | null {
  if (!Array.isArray(value) || !value.length || value.length > (scripted ? 96 : 24)) return null;
  const layers: Layer[] = [];
  let disk = false, pulse = false, swarms = 0, particles = 0, glows = 0, area = 0;
  for (const row of value) {
    if (!Array.isArray(row) || row.length > 7) return null;
    const [kind, x, y, r, n, c, w] = row;
    if (kind === "sky") {
      if (scripted || layers.length || row.length !== 3 || !within(x, 0, 65535) || !Number.isInteger(x) ||
        !within(y, 1, 2200) || !Number.isInteger(y)) return null;
      layers.push({ kind, seed: x, count: y });
      continue;
    }
    if (kind === "bg") {
      if (layers.length || row.length !== 2 || !color(x)) return null;
      layers.push({ kind, color: x });
      continue;
    }
    if (!within(x, 0, 960) || !within(y, 0, 540)) return null;
    if (kind === "beam") {
      if (row.length !== 7 || !within(r, 0, 960) || !within(n, 0, 540) || !color(c) || !within(w, 0.25, 16)) return null;
      layers.push({ kind, x, y, x2: r, y2: n, color: c, width: w });
    } else if (kind === "disk" || kind === "pulse") {
      if (row.length !== 4 || !within(r, 12, 200)) return null;
      if (kind === "disk") {
        if (scripted || disk) return null;
        disk = true;
      } else {
        if (pulse) return null;
        pulse = true;
      }
      layers.push({ kind, x, y, r });
    } else if (kind === "glow") {
      if (row.length !== 6 || !within(r, 1, 540) || !color(n) || !within(c, 0, 1) ||
        ++glows > 24 || (area += r * r) > 720000) return null;
      layers.push({ kind, x, y, r, color: n, alpha: c });
    } else if (kind === "vortex" || kind === "embers" || kind === "warp") {
      if (row.length !== 6 || !within(r, 1, 720) || !within(n, 1, 720) || !Number.isInteger(n) ||
        !color(c) || ++swarms > 4 || (particles += n) > 1440) return null;
      layers.push({ kind, x, y, r, count: n, color: c });
    } else return null;
  }
  return { layers, disk, pulse };
}
