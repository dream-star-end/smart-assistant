import { strToU8, zipSync } from "fflate";
import { pptxParts, escapeText, solid, emu } from "./pptxParts";
import type { Mark } from "./types";

function transform(x: number, y: number, w: number, h: number) {
  return '<a:xfrm><a:off x="' + x + '" y="' + y + '"/><a:ext cx="' + w + '" cy="' + h + '"/></a:xfrm>';
}

const none = "<a:noFill/>", noLine = "<a:ln>" + none + "</a:ln>";
const rectangular = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>';

function line(color?: string, width = 1, dash = false) {
  if (color === undefined || width === 0) return noLine;
  if (!(width > 0 && width <= 256)) throw new Error("无效的科研图线宽");
  return '<a:ln w="' + emu(width) + '" cap="rnd">' + solid(color) +
    '<a:prstDash val="' + (dash ? "dash" : "solid") + '"/><a:round/></a:ln>';
}

// Native editable freeforms; store coordinates relative to the selection
// rectangle. Even a horizontal/vertical segment needs a nonzero path viewport.
function freeform(mark: Extract<Mark, { kind: "path" }>) {
  if (!mark.points.length) throw new Error("科研图没有路径顶点");
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  const vertices = mark.points.map(([x, y]) => {
    const u = emu(x), v = emu(y);
    left = Math.min(left, u);
    top = Math.min(top, v);
    right = Math.max(right, u);
    bottom = Math.max(bottom, v);
    return { u, v };
  });
  const w = Math.max(1, right - left), h = Math.max(1, bottom - top);
  const segments = vertices.map(({ u, v }, index) => {
    const op = index === 0 ? "moveTo" : "lnTo";
    return "<a:" + op + '><a:pt x="' + (u - left) + '" y="' + (v - top) + '"/></a:' + op + ">";
  });
  const geometry = '<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/>' +
    '<a:rect l="l" t="t" r="r" b="b"/><a:pathLst><a:path w="' + w + '" h="' + h +
    '" fill="' + (mark.fill === undefined ? "none" : "norm") + '">' +
    segments.join("") + (mark.closed ? "<a:close/>" : "") + "</a:path></a:pathLst></a:custGeom>";
  return transform(left, top, w, h) + geometry;
}

function drawing(mark: Exclude<Mark, { kind: "text" }>) {
  let geometry: string;
  if (mark.kind === "path") geometry = freeform(mark);
  else {
    const [x, y, width, height] = mark.kind === "rect"
      ? [mark.x, mark.y, mark.w, mark.h]
      : [mark.x - mark.r, mark.y - mark.r, mark.r * 2, mark.r * 2];
    if (width < 0 || height < 0) throw new Error("无效的科研图尺寸");
    geometry = transform(emu(x), emu(y), Math.max(1, emu(width)), Math.max(1, emu(height))) +
      (mark.kind === "rect" ? rectangular : '<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>');
  }
  return "<p:spPr>" + geometry + (mark.fill === undefined ? none : solid(mark.fill)) +
    line(mark.stroke, mark.kind === "path" ? mark.width : 1, mark.kind === "path" && mark.dash) + "</p:spPr>";
}

function label(mark: Extract<Mark, { kind: "text" }>) {
  const { anchor, text, size, x, y, color } = mark;
  if (!(size >= 1 && size <= 300) || text.length > 256) throw new Error("科研图标签超限");
  const align = anchor === "middle" ? "ctr" : anchor === "end" ? "r" : "l";
  const width = Math.max(2, Array.from(text).reduce((s, c) => s + (c.codePointAt(0)! < 128 ? 0.78 : 1.05), 1)) * size;
  const left = x - (align === "l" ? 0 : align === "r" ? width : width / 2);
  // A centered text box has its visual midpoint above the SVG text baseline.
  const box = transform(emu(left), emu(y - size * 1.12), emu(width), emu(size * 1.54));
  const sz = Math.round(size * 100);
  const latin = mark.font === "Times New Roman" || mark.font === "Courier New" ? mark.font : "Arial";
  return "<p:spPr>" + box + rectangular + none + noLine + "</p:spPr>" +
    '<p:txBody><a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="ctr">' +
    '<a:noAutofit/></a:bodyPr><a:lstStyle/><a:p><a:pPr algn="' + align + '"><a:buNone/></a:pPr>' +
    '<a:r><a:rPr lang="zh-CN" altLang="en-US" sz="' + sz + '">' + solid(color) +
    '<a:latin typeface="' + latin + '"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>' +
    escapeText(text) + '</a:t></a:r><a:endParaRPr lang="zh-CN" sz="' + sz + '"/></a:p></p:txBody>';
}

function shape(mark: Mark, index: number) {
  const text = mark.kind === "text";
  return '<p:sp><p:nvSpPr><p:cNvPr id="' + (index + 2) + '" name="' + mark.kind + " " + (index + 1) +
    '"/><p:cNvSpPr' + (text ? ' txBox="1"' : "") + "/><p:nvPr/></p:nvSpPr>" +
    (text ? label(mark) : drawing(mark)) + "</p:sp>";
}

// A one-slide, fully local PresentationML document. No image fallback, macro,
// chart workbook, link, or user-controlled package path is involved.
export function pptx(marks: Mark[], title: string): Uint8Array<ArrayBuffer> {
  if (title.length > 256 || marks.length > 6500 ||
      marks.reduce((n, m) => n + (m.kind === "path" ? m.points.length : 0), 0) > 30000) {
    throw new Error("图元超出幻灯片预算，请减少图形密度");
  }
  const parts = pptxParts(marks.map(shape).join(""), title);
  const files: Record<string, Uint8Array> = {};
  for (const [path, xml] of Object.entries(parts)) files[path] = strToU8(xml);
  // Use the same ZIP timestamp for reproducibility across exports.
  return Uint8Array.from(zipSync(files, { level: 1, mtime: new Date(2000, 0, 1) }));
}
