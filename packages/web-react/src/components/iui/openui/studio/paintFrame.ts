export type LabMode = "canvas" | "three";
export type Camera = { yaw: number; pitch: number; zoom: number };
type Shape = "bg" | "dot" | "rect" | "line" | "ring" | "text" | "box" | "ball";
export type Mark = { kind: Shape; p: number[]; color: string; option: number; text: string };
export type Painter = { draw: (marks: Mark[], camera: Camera) => void; dispose: () => void };

const positive = (n: number, max: number) => n > 0 && n <= max;
const fits = (n: number, r: number) => Math.abs(n) + r <= 5 + 1e-8;

// Nothing from the guest is ever a property name, URL, font or shader. Decode
// the whole frame before touching a canvas so an invalid suffix cannot lie.
function decode(mode: LabMode, row: unknown, index: number): Mark | null {
  if (!Array.isArray(row) || row.length < 2 || row.length > 8) return null;
  const kind = row[0];
  const spatial = mode === "three";
  let n: number, option = 0, text = "";
  if (kind === "bg" && index === 0) n = 0;
  else if (kind === "line") n = spatial ? 6 : 4;
  else if (kind === "ring") n = spatial ? 4 : 3;
  else if (spatial && kind === "ball") n = 4;
  else if (spatial && kind === "box") n = 6;
  else if (!spatial && kind === "rect") n = 4;
  else if (!spatial && kind === "dot") n = 3;
  else if (!spatial && kind === "text") {
    if (typeof row[3] !== "string" || row[3].length > 80 || !row[3].trim()) return null;
    text = row[3];
    n = 2;
  } else return null;
  const colorAt = n + (text ? 2 : 1);
  const color = row[colorAt];
  if (typeof color !== "string" || color.length !== 7 || !/^#[a-f\d]{6}$/i.test(color)) return null;
  const p: number[] = [];
  for (let i = 1; i <= n; i++) {
    const v = row[i];
    if (!Number.isFinite(v) || Math.abs(v) > (spatial ? 10 : 2048)) return null;
    p.push(v);
  }
  if (row.length === colorAt + 2) {
    option = row[colorAt + 1];
    if (!Number.isFinite(option)) return null;
    if (kind === "ring" && spatial) {
      if (Math.abs(option) > 360) return null;
    } else if (kind === "text") {
      if (option < 8 || option > 64) return null;
    } else if (!spatial && (kind === "line" || kind === "ring")) {
      if (!positive(option, 24)) return null;
    } else return null;
  } else if (row.length !== colorAt + 1) return null;
  const [x, y, z, w, h, d] = p;
  if (spatial) {
    if (kind === "line" && (p.some(v => Math.abs(v) > 5) || (x === w && y === h && z === d))) return null;
    if (kind === "box" && (Math.min(w, h, d) <= 0 || !fits(x, w / 2) || !fits(y, h / 2) || !fits(z, d / 2))) return null;
    if (kind === "ball" || kind === "ring") {
      const angle = option * Math.PI / 180;
      const dy = kind === "ball" ? w : Math.abs(Math.sin(angle)) * w;
      const dz = kind === "ball" ? w : Math.abs(Math.cos(angle)) * w;
      if (w <= 0 || !fits(x, w) || !fits(y, dy) || !fits(z, dz)) return null;
    }
  } else {
    if ((kind === "dot" || kind === "ring") && !positive(z, 800)) return null;
    if (kind === "rect" && (!positive(z, 1280) || !positive(w, 800))) return null;
  }
  return { kind, p, color, option, text };
}

export function parseFrame(mode: LabMode, input: unknown): Mark[] | null {
  if (!Array.isArray(input) || !input.length || input.length > (mode === "three" ? 64 : 256)) return null;
  const marks: Mark[] = [];
  for (let i = 0; i < input.length; i++) {
    const mark = decode(mode, input[i], i);
    if (!mark) return null;
    marks.push(mark);
  }
  return marks;
}

export function paintCanvas(ctx: CanvasRenderingContext2D, marks: Mark[]) {
  ctx.clearRect(0, 0, 640, 400);
  for (const { kind, p: [x, y, a, b], color, text, option } of marks) {
    ctx.fillStyle = ctx.strokeStyle = color;
    ctx.lineWidth = option || 2;
    ctx.beginPath();
    switch (kind) {
      case "bg": ctx.fillRect(0, 0, 640, 400); break;
      case "rect": ctx.fillRect(x, y, a, b); break;
      case "dot":
      case "ring":
        ctx.arc(x, y, a, 0, 2 * Math.PI);
        if (kind === "dot") ctx.fill();
        else ctx.stroke();
        break;
      case "line": ctx.moveTo(x, y); ctx.lineTo(a, b); ctx.stroke(); break;
      case "text":
        ctx.font = (option || 18) + "px system-ui";
        ctx.fillText(text, x, y, 640);
        break;
    }
  }
}
