import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Spatial } from "./Spatial";
import { spatialScene } from "./spatialGeometry";

afterEach(cleanup);
const view = { yaw: 0, pitch: 0, zoom: 1 };
const cube = ["box", 0, 0, 0, 4, 4, 4, "accent"];
const orb = ["ball", 0, 0, 3, 1, "green"];

it("projects actual 3D directions, culls rear faces and orders layers by camera depth", () => {
  const front = spatialScene([cube, orb], view)!;
  expect(front.layers.map(l => l.kind)).toEqual(["face", "ball"]);
  expect(front.layers[0].depth).toBe(2);
  expect(spatialScene([cube, orb], { ...view, yaw: 180 })!.layers.map(l => l.kind)).toEqual(["ball", "face"]);
  const side = spatialScene([orb], { ...view, yaw: 90 })!.layers[0];
  if (side.kind !== "ball") throw new Error("missing sphere");
  expect(side.center[0]).toBeCloseTo(-3);
  expect(side.center[2]).toBeCloseTo(0);
  const above = spatialScene([cube], { ...view, yaw: 32, pitch: 24 })!;
  expect(above.layers).toHaveLength(3);
  expect(new Set(above.layers.map(l => l.kind === "face" && l.shade)).size).toBe(3);
  expect(spatialScene([cube], { ...view, zoom: 1.4 })!.scale).toBeGreaterThan(front.scale);
});

it("paints a thin door after the wall viewed from outside, before it from behind", () => {
  const house = ["box", -1.4, -2.5, 0, 3.8, 3.8, 3.6];
  const door = ["box", -1.4, -3.15, 1.9, 1.2, 2.5, 0.2];
  for (const [yaw, first] of [[32, 0], [212, 1]]) {
    const ordered = spatialScene([house, door], { yaw, pitch: 24, zoom: 1 })!.layers.map(l => l.index);
    expect(ordered).toEqual([first, first, first, 1 - first, 1 - first, 1 - first]);
  }
});

it("keeps extreme geometry finite and in frame through a full revolution", () => {
  const shapes = [
    ["box", 0, 0, 0, 10, 10, 10], ["line", -5, 5, -5, 5, -5, 5],
    ["pyramid", 2.5, 0, 2.5, 5, 10, 5], ["ball", -4, -4, -4, 1],
  ];
  for (let yaw = 0; yaw < 360; yaw += 15) for (const pitch of [-75, 0, 75]) {
    const { layers, scale } = spatialScene(shapes, { yaw, pitch, zoom: 1.4 })!;
    for (const layer of layers) {
      const radius = layer.kind === "ball" ? layer.radius : 0;
      for (const [x, y] of layer.kind === "ball" ? [layer.center] : layer.points) {
        expect((Math.abs(x) + radius) * scale).toBeLessThan(135);
        expect((Math.abs(y) + radius) * scale).toBeLessThan(121);
      }
    }
  }
});

it("validates every shape, count, camera and tone without exposing arbitrary SVG or URLs", () => {
  for (const invalid of [
    ["model", "https://example.invalid/a.obj"], ["ball", 5, 0, 0, 1],
    ["line", 0, 0, 0, 0, 0, 0], ["line", 0, 0, 0, 6, 0, 0],
    ["box", 0, 0, 0, 1, -1, 1], ["pyramid", 0, -4, 0, 1, 3, 1],
    ["ball", 0, 0, 0, 1, "url(https://example.invalid)"], ["ball", 0, 0, 0, 1, "__proto__"],
    ["ball", 0, 0, 0, Number.NaN], ["ball", 0, 0, 0, "4"],
  ]) expect(spatialScene([cube, invalid], view)).toBeNull();
  expect(spatialScene(Array(17).fill(cube), view)).toBeNull();
  expect(spatialScene(Array(16).fill(cube), view)).not.toBeNull();
  for (const camera of [{ yaw: Infinity }, { pitch: 76 }, { zoom: 2 }]) {
    expect(spatialScene([cube], { ...view, ...camera })).toBeNull();
  }
});

it("recovers on a valid value, escapes copy and isolates gradient ids between instances", () => {
  const props = { ...view, title: "演示", shapes: [cube, orb], note: "<script>不执行</script>" };
  const panel = render(<Spatial {...props} shapes={[]} />);
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.getByText(/三维数据无效/)).toBeVisible();
  panel.rerender(<><Spatial {...props} /><Spatial {...props} /></>);
  expect(screen.getAllByRole("img", { name: /演示，2 个图元/ })).toHaveLength(2);
  const gradients = [...panel.container.querySelectorAll("radialGradient")];
  expect(gradients).toHaveLength(2);
  expect(gradients[0].id).not.toBe(gradients[1].id);
  expect(panel.container.querySelector("script,image,foreignObject,use")).toBeNull();
  expect(screen.getAllByText(props.note)).toHaveLength(2);
});
