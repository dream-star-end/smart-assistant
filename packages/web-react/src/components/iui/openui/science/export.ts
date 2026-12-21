import { csvText } from "./csv";
import { type Session, snapshot } from "./experiment";
import type { Data, Mark } from "./types";

export const formats = {
  svg: "SVG 矢量图", png: "PNG 高清图", pdf: "PDF 高清图", pptx: "PPTX 可编辑",
  csv: "结果 CSV", json: "实验 JSON",
};
export type Format = keyof typeof formats;

function raster(marks: Mark[]) {
  const canvas = document.createElement("canvas");
  canvas.width = 2700;
  canvas.height = 1620;
  const c = canvas.getContext("2d", { alpha: false });
  if (!c) throw new Error("此设备不能导出位图，请选择 SVG");
  c.scale(3, 3);
  c.lineJoin = c.lineCap = "round";
  for (const m of marks) {
    if (m.kind === "text") {
      c.font = m.size + "px " + (m.font ?? "Arial") + ", sans-serif";
      c.fillStyle = m.color;
      c.textAlign = m.anchor === "middle" ? "center" : m.anchor ?? "start";
      c.fillText(m.text, m.x, m.y);
      continue;
    }
    c.beginPath();
    if (m.kind === "rect") c.rect(m.x, m.y, m.w, m.h);
    else if (m.kind === "circle") c.arc(m.x, m.y, m.r, 0, Math.PI * 2);
    else {
      for (const [x, y] of m.points) c.lineTo(x, y);
      if (m.closed) c.closePath();
    }
    if (m.fill) { c.fillStyle = m.fill; c.fill(); }
    if (m.stroke) {
      c.setLineDash(m.kind === "path" && m.dash ? [7, 4] : []);
      c.lineWidth = m.kind === "path" ? m.width ?? 1 : 1;
      c.strokeStyle = m.stroke;
      c.stroke();
    }
  }
  return canvas;
}

// A single 9 × 5.4 inch page, 300 dpi. The only binary stream is the
// browser-rendered JPEG. No user-supplied strings, links or active PDF content.
export function pagePdf(jpeg: Blob) {
  const content = "q 648 0 0 388.8 0 0 cm /Plot Do Q\n";
  const parts: BlobPart[] = [];
  let size = 0;
  const offsets: number[] = [];
  function append(text: string | Blob) {
    parts.push(text);
    size += typeof text === "string" ? text.length : text.size;
  }
  function object(body: string, stream?: string | Blob) {
    offsets.push(size);
    append(offsets.length + " 0 obj\n<< " + body + " >>\n");
    if (stream) { append("stream\n"); append(stream); append("\nendstream\n"); }
    append("endobj\n");
  }
  append("%PDF-1.4\n");
  object("/Type /Catalog /Pages 2 0 R");
  object("/Type /Pages /Count 1 /Kids [3 0 R]");
  object("/Type /Page /Parent 2 0 R /MediaBox [0 0 648 388.8] /Resources << /XObject << /Plot 5 0 R >> >> /Contents 4 0 R");
  object("/Length " + content.length, content);
  object("/Type /XObject /Subtype /Image /Width 2700 /Height 1620 /BitsPerComponent 8 " +
    "/ColorSpace /DeviceRGB /Filter /DCTDecode /Length " + jpeg.size, jpeg);
  const xref = size;
  append("xref\n0 6\n0000000000 65535 f \n");
  offsets.forEach(offset => append(String(offset).padStart(10, "0") + " 00000 n \n"));
  append("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n");
  return new Blob(parts, { type: "application/pdf" });
}

export async function artifact(format: Format, session: Session, marks: Mark[], data: Data, svg?: SVGSVGElement) {
  switch (format) {
    case "svg": {
      if (!svg) throw new Error("没有可导出的图表");
      const copy = svg.cloneNode(true) as SVGSVGElement;
      for (const name of ["style", "tabindex", "data-science-plot"]) copy.removeAttribute(name);
      return new Blob([new XMLSerializer().serializeToString(copy)], { type: "image/svg+xml" });
    }
    case "json": return new Blob([snapshot(session)], { type: "application/json" });
    case "csv": return new Blob([csvText(data)], { type: "text/csv;charset=utf-8" });
    case "pptx": {
      const { pptx } = await import("./pptx");
      return new Blob([pptx(marks, session.title)], {
        type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      });
    }
    case "png": case "pdf": {
      const canvas = raster(marks);
      const type = format === "png" ? "image/png" : "image/jpeg";
      try {
        const blob = await new Promise<Blob | null>(ok => canvas.toBlob(ok, type, 0.98));
        if (!blob || blob.type !== type) throw new Error("位图生成失败，请使用 SVG");
        return format === "png" ? blob : pagePdf(blob);
      } finally { canvas.width = canvas.height = 1; }
    }
  }
}

export function save(blob: Blob, format: Format | "tiff" | "zip") {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "science." + format;
  try { link.click(); }
  finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000); }
}
