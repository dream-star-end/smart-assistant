import { strFromU8, unzipSync, unzlibSync } from "fflate";
import { expect, it, vi } from "vitest";
import { pptx } from "../pptx";
import { ink, palette, paper, type Mark } from "../types";
import { publication } from "./index";
import { vectorPdf } from "./pdf";

const marks: Mark[] = [
  { kind: "rect", x: 0, y: 0, w: 900, h: 540, fill: paper },
  { kind: "text", x: 455, y: 54, size: 22, anchor: "middle", color: ink, font: "Times New Roman",
    text: "VLBI 时延 (μs)" },
  { kind: "path", points: [[35, 56], [890, 65]], dash: true, width: 2, stroke: palette[0] },
  { kind: "circle", x: 200, y: 430, r: 8, fill: ink, stroke: palette[0] },
  { kind: "text", x: 35, y: 513, size: 12, color: ink, font: "Courier New", text: "x / t" },
];

async function bytes(blob: Blob) {
  if (typeof blob.arrayBuffer === "function") return new Uint8Array(await blob.arrayBuffer());
  const reader = new FileReader();
  const buffer = await new Promise<ArrayBuffer>((done, fail) => {
    reader.onload = () => done(reader.result as ArrayBuffer);
    reader.onerror = () => fail(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buffer);
}

it("emits a vector-only PDF with valid object offsets, text baselines and Unicode maps", async () => {
  const blob = await publication("vector", marks, "标题\nendobj /JS (bad)", "single");
  const pdf = strFromU8(await bytes(blob));
  expect(blob.type).toBe("application/pdf");
  expect(pdf.startsWith("%PDF-1.7")).toBe(true);
  expect(pdf).toContain("/MediaBox [0 0 252.28346 151.37008]");
  expect(pdf).not.toMatch(/\/Image\b|\/JS\b|\/JavaScript|\/URI|\/Launch|\/OpenAction/);
  expect(pdf).toContain("35 484 m\n890 475 l");
  expect(pdf).toContain("[7 4] 0 d 2 w");
  expect(pdf).toContain("/F2 22 Tf");
  expect(pdf).toContain("/F3 12 Tf");
  expect(pdf).toContain("<65f65ef6> Tj");
  expect(pdf).toContain("<65f6> <65f6>");
  expect(pdf).toContain("/ToUnicode 11 0 R");
  const start = Number(/startxref\n(\d+)/.exec(pdf)![1]);
  const xref = pdf.slice(start).split("\n");
  expect(xref.slice(0, 2)).toEqual(["xref", "0 13"]);
  for (let id = 1; id <= 12; id++) {
    expect(pdf.slice(Number(xref[id + 2].slice(0, 10)))).toMatch(new RegExp("^" + id + " 0 obj\\n"));
  }
  for (const [, n, body] of pdf.matchAll(/\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)) {
    expect(body.length).toBe(+n);
  }
});

it("keeps a fixed LaTeX archive, escaping caption syntax even for hostile file titles", async () => {
  const title = "测量_1 95% & #1\\input{bad}\n^^41 $x$ ~";
  const bundle = await publication("tex", marks, title, "double");
  const zip = unzipSync(await bytes(bundle));
  expect(Object.keys(zip).sort()).toEqual(["README.txt", "figure.pdf", "figure.tex", "standalone.tex"]);
  expect(strFromU8(zip["figure.pdf"])).toBe(vectorPdf(marks, title, "double"));
  const source = strFromU8(zip["figure.tex"]);
  expect(source).toContain("\\includegraphics[width=183mm]{figure.pdf}");
  expect(source).toContain("测量\\_1 95\\% \\& \\#1\\textbackslash{}input\\{bad\\}");
  expect(source).not.toMatch(/\\input\b|\^\^|\\write|\\catcode/);
  expect(strFromU8(zip["standalone.tex"])).toContain("\\input{figure.tex}");
});

it("uses the same requested line and type styles in editable slide objects", () => {
  const xml = strFromU8(unzipSync(pptx(marks, "试验"))["ppt/slides/slide1.xml"]);
  expect(xml).toContain('<a:prstDash val="dash"/>');
  expect(xml).toContain('<a:latin typeface="Times New Roman"/>');
  expect(xml).toContain('<a:latin typeface="Courier New"/>');
});

it("writes lossless RGB TIFF strips at 600 dpi and bounds the backing canvas", async () => {
  const ctx = {
    setTransform() {}, fillRect() {}, beginPath() {}, rect() {}, fill() {},
    getImageData(x: number, y: number, width: number, height: number) {
      const data = new Uint8ClampedArray(width * height * 4);
      data.set([101, 201, 99, 255]);
      return { data };
    },
  };
  const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ctx as unknown as CanvasRenderingContext2D);
  try {
    const blob = await publication("tiff", [marks[0]], "测试", "single");
    const data = await bytes(blob), view = new DataView(data.buffer);
    expect(blob.type).toBe("image/tiff");
    const u16 = (at: number) => view.getUint16(at, true), u32 = (at: number) => view.getUint32(at, true);
    expect([u16(0), u16(2), u32(4)]).toEqual([0x4949, 42, 8]);
    const tags: Record<number, number> = {};
    for (let i = 0; i < u16(8); i++) tags[u16(10 + i * 12)] = u32(18 + i * 12);
    expect([tags[256], tags[257], tags[259], tags[296]]).toEqual([2102, 1261, 8, 2]);
    expect(u32(tags[282]) / u32(tags[282] + 4)).toBe(600);
    let total = 0;
    for (let i = 0; i < 20; i++) {
      const offset = u32(tags[273] + 4 * i), length = u32(tags[279] + 4 * i);
      const rgb = unzlibSync(data.subarray(offset, offset + length));
      expect(Array.from(rgb.slice(0, 3))).toEqual([101, 201, 99]);
      total += rgb.length;
    }
    expect(total).toBe(2102 * 1261 * 3);
  } finally { spy.mockRestore(); }
});

it("rejects over-budget and non-finite plots before allocating documents", () => {
  expect(() => vectorPdf(Array(6501).fill(marks[0]), "bad", "single")).toThrow();
  expect(() => vectorPdf([{ kind: "path", points: [[NaN, 2]] }], "bad", "single")).toThrow();
  expect(() => vectorPdf([{ kind: "circle", x: 1, y: 2, r: 1, fill: "bad" }], "bad", "double")).toThrow();
});
