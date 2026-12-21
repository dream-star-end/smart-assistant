import type { Mark } from "../types";
import { mm, validate, type Layout } from "./contract";

// Only fixed PDF operators and validated numbers enter the content stream.
// Labels are hexadecimal bytes, never literal PDF strings or object names.
const num = (v: number) => String(+v.toFixed(5));
const hex = (value: number, width = 4) => value.toString(16).padStart(width, "0");
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");

function unicode(text: string) {
  let out = "";
  for (let i = 0; i < text.length; i++) out += hex(text.charCodeAt(i));
  return out;
}

function color(value: string) {
  return [1, 3, 5].map(i => num(parseInt(value.slice(i, i + 2), 16) / 255)).join(" ");
}

function geometry(m: Exclude<Mark, { kind: "text" }>) {
  if (m.kind === "path") {
    return m.points.map(([x, y], i) => num(x) + " " + num(540 - y) + (i ? " l" : " m")).join("\n")
      + (m.closed ? " h" : "");
  }
  if (m.kind === "rect") return [m.x, 540 - m.y - m.h, m.w, m.h].map(num).join(" ") + " re";
  const { x, r } = m, y = 540 - m.y, k = r * 0.55228475;
  const curves = [
    [x+r, y+k, x+k, y+r, x, y+r], [x-k, y+r, x-r, y+k, x-r, y],
    [x-r, y-k, x-k, y-r, x, y-r], [x+k, y-r, x+r, y-k, x+r, y],
  ];
  return num(x + r) + " " + num(y) + " m\n" +
    curves.map(pts => pts.map(num).join(" ") + " c").join("\n") + " h";
}

// Base-14 character advances, printable ASCII from space to tilde.
// Keep adjacent CJK and Latin runs on one baseline with correct anchors.
const sans = [
  278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,
  556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,
  1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,
  667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,
  333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,
  556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,
];
const serif = [
  250,333,408,500,500,833,778,180,333,333,500,564,250,333,250,278,
  500,500,500,500,500,500,500,500,500,500,278,278,564,564,564,444,
  921,722,667,667,722,611,556,722,722,333,389,722,611,889,722,722,
  556,722,667,556,611,722,722,944,722,722,611,333,278,333,469,500,
  333,444,500,444,500,444,333,500,500,278,278,500,278,778,500,500,
  500,500,333,389,278,500,500,722,500,500,444,480,200,480,541,
];

function label(m: Extract<Mark, { kind: "text" }>, glyphs: Set<string>) {
  const latin = m.font === "Times New Roman" ? 2 : m.font === "Courier New" ? 3 : 1;
  const runs: { id: number; bytes: string; width: number }[] = [];
  let width = 0;
  for (const char of clean(m.text)) {
    const code = char.codePointAt(0)!;
    const id = code < 127 ? latin : 4;
    const bytes = id === 4 ? unicode(char) : hex(code, 2);
    if (id === 4) glyphs.add(bytes);
    const advance = (id === 4 ? 1000 : id === 3 ? 600 : (id === 1 ? sans : serif)[code - 32]) * m.size / 1000;
    width += advance;
    let r = runs[runs.length - 1];
    if (!r || r.id !== id) { r = { id, bytes: "", width: 0 }; runs.push(r); }
    r.bytes += bytes;
    r.width += advance;
  }
  let x = m.x - (m.anchor === "middle" ? width / 2 : m.anchor === "end" ? width : 0);
  return color(m.color) + " rg\nBT\n" + runs.map(r => {
    const op = "/F" + r.id + " " + num(m.size) + " Tf 1 0 0 1 " + num(x) + " " + num(540 - m.y) +
      " Tm <" + r.bytes + "> Tj";
    x += r.width;
    return op;
  }).join("\n") + "\nET";
}

function paint(m: Mark, glyphs: Set<string>) {
  if (m.kind === "text") return label(m, glyphs);
  const fill = m.fill ? color(m.fill) + " rg\n" : "";
  const pen = m.kind === "path" && m.dash ? "[7 4] 0 d " : "[] 0 d ";
  const width = m.kind === "path" ? m.width ?? 1 : 1;
  const stroke = m.stroke ? color(m.stroke) + " RG " + pen + num(width) + " w\n" : "";
  return fill + stroke + geometry(m) + "\n" + (fill ? stroke ? "B" : "f" : stroke ? "S" : "n");
}

// Use the standard Adobe-GB1 character collection (viewer substitution,
// not network fonts). ToUnicode keeps labels searchable on extraction.
function cmap(glyphs: Set<string>) {
  const chars = Array.from(glyphs);
  let out = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n" +
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n" +
    "/CMapName /OCScience-UCS def\n/CMapType 2 def\n3 begincodespacerange\n" +
    "<0000> <d7ff>\n<d800dc00> <dbffdfff>\n<e000> <ffff>\nendcodespacerange\n";
  for (let i = 0; i < chars.length; i += 100) {
    const group = chars.slice(i, i + 100);
    out += group.length + " beginbfchar\n" + group.map(g => "<" + g + "> <" + g + ">").join("\n") + "\nendbfchar\n";
  }
  return out + "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend";
}

function stream(s: string) { return "<< /Length " + s.length + " >>\nstream\n" + s + "\nendstream"; }

export function vectorPdf(marks: Mark[], title: string, layout: Layout) {
  validate(marks, title);
  const width = mm(layout) * 72 / 25.4;
  const scale = num(width / 900);
  const glyphs = new Set<string>();
  const content = "q " + scale + " 0 0 " + scale + " 0 0 cm\n1 J 1 j\n" +
    marks.map(m => paint(m, glyphs)).join("\n") + "\nQ";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + num(width) + " " + num(width * 0.6) + "] " +
      "/Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R /F4 8 0 R >> >> /Contents 4 0 R >>",
    stream(content),
    ...["Helvetica", "Times-Roman", "Courier"].map(name =>
      "<< /Type /Font /Subtype /Type1 /BaseFont /" + name + " /Encoding /WinAnsiEncoding >>"),
    "<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light-UniGB-UTF16-H /Encoding /UniGB-UTF16-H " +
      "/DescendantFonts [9 0 R] /ToUnicode 11 0 R >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light " +
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 5 >> /DW 1000 /FontDescriptor 10 0 R >>",
    "<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-250 -250 1250 1000] " +
      "/ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
    stream(cmap(glyphs)),
    "<< /Title <feff" + unicode(clean(title)) + "> >>",
  ];
  let doc = "%PDF-1.7\n";
  const offsets = objects.map((body, i) => {
    const offset = doc.length;
    doc += (i + 1) + " 0 obj\n" + body + "\nendobj\n";
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const size = objects.length + 1;
  return doc + "xref\n0 " + size + "\n0000000000 65535 f \n" + offsets.join("") +
    "trailer\n<< /Size " + size + " /Root 1 0 R /Info 12 0 R >>\nstartxref\n" + doc.length + "\n%%EOF\n";
}
