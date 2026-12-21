import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vitest";
import { pptx } from "./pptx";
import { ink, palette, paper, type Mark } from "./types";

const marks: Mark[] = [
  { kind: "rect", x: 0, y: 0, w: 900, h: 540, fill: paper },
  { kind: "circle", x: 53, y: 70, r: 4, fill: palette[2], stroke: ink },
  { kind: "path", points: [[80, 90], [25, 90]], width: 2.5, stroke: palette[1] },
  { kind: "path", points: [[40, 45], [60, 15], [70, 45]], closed: true, fill: palette[0] },
  { kind: "text", text: '温度 < 1 & "角度" 📡', x: 148, y: 257, size: 14, color: ink, anchor: "middle" },
];
function unpack() {
  const raw = unzipSync(pptx(marks, 'A "B" <C/> & \u0001'));
  const parts: Record<string, Document> = {};
  for (const [key, bytes] of Object.entries(raw)) {
    const xml = strFromU8(bytes);
    expect(xml).not.toMatch(/<!ENTITY|<!DOCTYPE|TargetMode="External"/);
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    expect(doc.getElementsByTagName("parsererror"), key).toHaveLength(0);
    parts[key] = doc;
  }
  return parts;
}

it("builds a self-contained, single-slide PresentationML package with resolvable internal relationships", () => {
  const parts = unpack();
  expect(parts["ppt/presentation.xml"].getElementsByTagNameNS("*", "sldId")).toHaveLength(1);
  const slideSize = parts["ppt/presentation.xml"].getElementsByTagNameNS("*", "sldSz")[0];
  expect(slideSize.getAttribute("cx")).toBe("11430000");
  expect(slideSize.getAttribute("cy")).toBe("6858000");
  for (const override of Array.from(parts["[Content_Types].xml"].getElementsByTagNameNS("*", "Override"))) {
    expect(parts[override.getAttribute("PartName")!.slice(1)]).toBeDefined();
  }
  for (const [key, doc] of Object.entries(parts)) {
    expect(key).toMatch(/\.(?:xml|rels)$/);
    if (!key.endsWith(".rels")) continue;
    const base = key.split("_rels/")[0];
    for (const rel of Array.from(doc.getElementsByTagNameNS("*", "Relationship"))) {
      const target = new URL(rel.getAttribute("Target")!, "https://example.invalid/" + base);
      expect(target.hostname).toBe("example.invalid");
      expect(parts[target.pathname.slice(1)]).toBeDefined();
    }
  }
});

it("exports the original geometry, editable text and style in paint order (no raster image)", () => {
  const slide = unpack()["ppt/slides/slide1.xml"];
  const tags = (name: string) => Array.from(slide.getElementsByTagNameNS("*", name));
  expect(tags("sp")).toHaveLength(marks.length);
  expect(tags("cNvPr").map(n => n.getAttribute("id"))).toEqual(["1", "2", "3", "4", "5", "6"]);
  expect(tags("pic")).toHaveLength(0);
  expect(tags("cSld")[0].getAttribute("name")).toBe('A "B" <C/> & \ufffd');
  expect(tags("t")[0].textContent).toBe('温度 < 1 & "角度" 📡');
  expect(tags("rPr")[0].getAttribute("sz")).toBe("1400");
  expect(tags("pPr")[0].getAttribute("algn")).toBe("ctr");
  expect(tags("prstGeom").map(n => n.getAttribute("prst"))).toEqual(["rect", "ellipse", "rect"]);
  expect(tags("path")).toHaveLength(2);
  expect(tags("path")[0].getAttribute("h")).toBe("1");
  expect(tags("pt").map(n => n.getAttribute("x"))).toEqual(["698500", "0", "0", "254000", "381000"]);
  expect(tags("close")).toHaveLength(1);
  expect(tags("ln")[2].getAttribute("w")).toBe("31750");
});

it("rejects invalid or over-budget slide data before emitting corrupt OOXML", () => {
  expect(() => pptx(Array(6501).fill(marks[1]), "many")).toThrow();
  expect(() => pptx([{ kind: "path", points: Array(30001).fill([1, 2]) }], "long")).toThrow();
  expect(() => pptx([{ kind: "path", points: [[1, Infinity]] }], "nonfinite")).toThrow();
  expect(() => pptx([{ kind: "path", points: [[0, 1]], fill: '"><a:blip/>' }], "bad")).toThrow();
  expect(() => pptx([{ kind: "path", points: [] }], "empty")).toThrow();
});
