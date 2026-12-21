import { zlibSync } from "fflate";
import { paper, type Mark } from "../types";
import { mm, validate, type Layout } from "./contract";

const dpi = 600, rowsPerStrip = 64;

function paint(ctx: CanvasRenderingContext2D, marks: Mark[]) {
  ctx.fillStyle = paper;
  ctx.fillRect(0, 0, 900, 540);
  ctx.lineCap = ctx.lineJoin = "round";
  for (const m of marks) {
    if (m.kind === "text") {
      const font = m.font === "Times New Roman" ? "'Times New Roman', serif" :
        m.font === "Courier New" ? "'Courier New', monospace" : "Arial, sans-serif";
      ctx.font = m.size + "px " + font;
      ctx.fillStyle = m.color;
      ctx.textAlign = m.anchor === "middle" ? "center" : m.anchor ?? "start";
      ctx.fillText(m.text, m.x, m.y);
      continue;
    }
    ctx.beginPath();
    if (m.kind === "rect") ctx.rect(m.x, m.y, m.w, m.h);
    else if (m.kind === "circle") ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2);
    else {
      for (const [x, y] of m.points) ctx.lineTo(x, y);
      if (m.closed) ctx.closePath();
    }
    if (m.fill) { ctx.fillStyle = m.fill; ctx.fill(); }
    if (m.stroke) {
      ctx.lineWidth = m.kind === "path" ? m.width ?? 1 : 1;
      ctx.setLineDash(m.kind === "path" && m.dash ? [7, 4] : []);
      ctx.strokeStyle = m.stroke;
      ctx.stroke();
    }
  }
}

// Classic little-endian TIFF with one IFD, no private metadata. Every strip is
// a separate zlib stream (Adobe Deflate, tag 8), interleaved RGB, predictor 1.
export function directory(w: number, h: number, lengths: number[]) {
  const count = lengths.length;
  if (count !== Math.ceil(h / rowsPerStrip) || count < 2 || count > 42) throw new Error("TIFF 分片数量无效");
  const entries = 13;
  const bits = 8 + 2 + entries * 12 + 4;
  const resolution = bits + 6, offsets = resolution + 8, sizes = offsets + count * 4;
  const header = new Uint8Array(sizes + count * 4);
  const view = new DataView(header.buffer);
  const u16 = (at: number, v: number) => view.setUint16(at, v, true);
  const u32 = (at: number, v: number) => view.setUint32(at, v, true);
  u16(0, 0x4949); u16(2, 42); u32(4, 8);
  u16(8, entries);
  let at = 10;
  const tag = (id: number, type: number, n: number, value: number) => {
    u16(at, id); u16(at + 2, type); u32(at + 4, n); u32(at + 8, value); at += 12;
  };
  tag(256, 4, 1, w); tag(257, 4, 1, h); tag(258, 3, 3, bits);
  tag(259, 3, 1, 8); tag(262, 3, 1, 2); tag(273, 4, count, offsets);
  tag(277, 3, 1, 3); tag(278, 4, 1, rowsPerStrip); tag(279, 4, count, sizes);
  tag(282, 5, 1, resolution); tag(283, 5, 1, resolution);
  tag(284, 3, 1, 1); tag(296, 3, 1, 2);
  u32(at, 0); // no more pages
  for (let i = 0; i < 3; i++) u16(bits + i * 2, 8);
  u32(resolution, dpi); u32(resolution + 4, 1);
  let data = header.byteLength;
  lengths.forEach((length, i) => {
    u32(offsets + i * 4, data); u32(sizes + i * 4, length); data += length;
  });
  return header;
}

function compress(data: Uint8ClampedArray) {
  const rgb = new Uint8Array((data.length / 4) * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    rgb[j++] = data[i]; rgb[j++] = data[i + 1]; rgb[j++] = data[i + 2];
  }
  return Uint8Array.from(zlibSync(rgb, { level: 4 }));
}

export async function tiff(marks: Mark[], title: string, layout: Layout) {
  validate(marks, title);
  const w = Math.round(mm(layout) * dpi / 25.4);
  const h = Math.round(mm(layout) * 0.6 * dpi / 25.4);
  // Render six strips at once to cap the 183 mm canvas backing store at 6.4 MiB.
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = rowsPerStrip * 6;
  const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
  if (!ctx) throw new Error("该浏览器不能生成 TIFF，请选择矢量 PDF");
  try {
    const strips: Uint8Array<ArrayBuffer>[] = [];
    for (let start = 0; start < h; start += canvas.height) {
      ctx.setTransform(w / 900, 0, 0, h / 540, 0, -start);
      paint(ctx, marks);
      for (let i = 0; i < canvas.height && start + i < h; i += rowsPerStrip) {
        const n = Math.min(rowsPerStrip, h - start - i);
        strips.push(compress(ctx.getImageData(0, i, w, n).data));
      }
      if (start + canvas.height < h) await new Promise<void>(done => setTimeout(done, 0));
    }
    return new Blob([directory(w, h, strips.map(s => s.length)), ...strips], { type: "image/tiff" });
  } finally { canvas.width = canvas.height = 1; }
}
