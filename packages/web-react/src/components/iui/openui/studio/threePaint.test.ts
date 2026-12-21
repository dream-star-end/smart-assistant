import { expect, it, vi } from "vitest";
import { parseFrame } from "./paintFrame";
import { makeThree } from "./threePaint";

it("keeps Three scene identities across frames and disposes each geometry, material and GPU when done", async () => {
  // Exercise the real CPU scene graph, changing only the hardware boundary.
  const T = await import("three");
  const render = vi.fn<(scene: import("three").Scene) => void>();
  const lose = vi.fn(), close = vi.fn();
  class StubRenderer {
    setSize() {}
    render = render;
    dispose = close;
    forceContextLoss = lose;
  }
  const painter = makeThree({ ...T, WebGLRenderer: StubRenderer } as unknown as typeof T,
    document.createElement("canvas"), {} as WebGL2RenderingContext);
  const color = "#" + "ffba45";
  const camera = { yaw: 30, pitch: 35, zoom: 1 };
  const frame = (x: number) => parseFrame("three", [
    ["bg", color], ["ball", x, 0, 0, 1, color], ["ball", 0, 3, 0, 1, color],
    ["ring", 0, 0, 0, 4, color, 30], ["line", 0, 0, 0, x, 0, 0, color],
  ])!;
  painter.draw(frame(1), camera);
  const scene = render.mock.calls[0][0];
  const meshes = scene.children.filter(node => node instanceof T.Mesh);
  expect(meshes).toHaveLength(2);
  expect(meshes[0].geometry).toBe(meshes[1].geometry);
  expect(meshes[0].position.x).toBe(1);
  const first = meshes[0];
  const line = scene.children.find(node => node instanceof T.Line && !(node instanceof T.LineLoop));
  if (!(line instanceof T.Line)) throw new Error("missing line");
  const lineFree = vi.spyOn(line.geometry, "dispose");
  const ballFree = vi.spyOn(first.geometry, "dispose");
  if (Array.isArray(first.material)) throw new Error("expected one material");
  const colorFree = vi.spyOn(first.material, "dispose");
  painter.draw(frame(2), camera);
  expect(scene.children).toContain(first);
  expect(first.position.x).toBe(2);
  expect(line.geometry.getAttribute("position").getX(1)).toBe(2);
  expect(ballFree).not.toHaveBeenCalled();
  painter.draw(parseFrame("three", [["box", 0, 0, 0, 2, 2, 2, color]])!, camera);
  expect(colorFree).toHaveBeenCalledTimes(1);
  expect(lineFree).toHaveBeenCalledTimes(1);
  // A sphere might be requested again: the shared buffer lives until teardown.
  expect(ballFree).not.toHaveBeenCalled();
  painter.dispose();
  expect(ballFree).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  expect(lose).toHaveBeenCalledTimes(1);
});
