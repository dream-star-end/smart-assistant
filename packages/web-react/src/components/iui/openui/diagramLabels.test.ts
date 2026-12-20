import { expect, it } from "vitest";
import { placeLabels } from "./diagramLabels";

type PlacedLabel = ReturnType<typeof placeLabels>[number];

function overlaps(a: PlacedLabel, b: PlacedLabel) {
  return Math.abs(a.x - b.x) < (a.width + b.width) / 2 && Math.abs(a.y - b.y) < 18;
}

it("preserves separated anchors and estimates widths by glyph rather than string length", () => {
  const labels = [
    { x: 40, y: 25, text: "ill" },
    { x: 120, y: 25, text: "WWW" },
    { x: 240, y: 25, text: "中文🍵" },
  ];
  const placed = placeLabels(labels);
  expect(placed.map(({ x, y, text }) => ({ x, y, text }))).toEqual(labels);
  expect(placed[0].width).toBeLessThan(placed[1].width);
  expect(placed[1].width).toBeLessThan(placed[2].width);
  expect(placeLabels([{ x: 240, y: 25, text: "中文茶" }])[0].width).toBe(placed[2].width);
  expect(placeLabels([])).toEqual([]);
});

it("keeps the padded boxes inside the viewBox without changing text", () => {
  const texts = ["−12345678901234.56", "中文🍵".repeat(6)];
  const labels = [
    { x: -1e10, y: -1e10, text: texts[0] },
    { x: 1e10, y: 1e10, text: texts[1] },
  ];
  const placed = placeLabels(labels);
  expect(placed.map(({ text }) => text)).toEqual(texts);
  expect(placed[0].x - placed[0].width / 2).toBe(2);
  expect(placed[0].y - 9).toBe(2);
  expect(placed[1].x + placed[1].width / 2).toBe(318);
  expect(placed[1].y + 9).toBe(198);
});

it("prefers the nearest vertical slot even when a horizontal shift is smaller", () => {
  const placed = placeLabels([
    { x: 160, y: 100, text: "1" },
    { x: 160, y: 103, text: "2" },
    { x: 160, y: 100, text: "3" },
  ]);
  expect(placed.map(({ x, y }) => [x, y])).toEqual([[160, 100], [160, 118], [160, 82]]);
  expect(placed.some((a, i) => placed.slice(0, i).some((b) => overlaps(a, b)))).toBe(false);
});

it("shifts sideways when the nearby vertical slots at an edge are occupied", () => {
  const placed = placeLabels(Array.from({ length: 4 }, () => ({ x: 160, y: 11, text: "1" })));
  expect(placed.slice(0, 3).map(({ x, y }) => [x, y])).toEqual([[160, 11], [160, 29], [160, 47]]);
  expect(placed[3].x).not.toBe(160);
  expect(Math.abs(placed[3].x - 160)).toBeLessThanOrEqual(24);
  expect(placed[3].y).toBe(11);
  expect(placed.slice(0, 3).some((other) => overlaps(placed[3], other))).toBe(false);
});

it("retains the anchor and full numeric text when the local neighborhood is full", () => {
  const labels = Array.from({ length: 8 }, (_, i) => ({
    x: 160, y: 100, text: `987654321.1234567${i}`,
  }));
  labels.forEach((label) => Object.freeze(label));
  Object.freeze(labels);
  const placed = placeLabels(labels);
  expect(placed.map(({ text }) => text)).toEqual(labels.map(({ text }) => text));
  expect(placed.every(({ y }) => Math.abs(y - 100) <= 36)).toBe(true);
  expect(placed[7]).toMatchObject(labels[7]);
  expect(overlaps(placed[7], placed[0])).toBe(true);
  expect(placeLabels(labels)).toEqual(placed);
});
