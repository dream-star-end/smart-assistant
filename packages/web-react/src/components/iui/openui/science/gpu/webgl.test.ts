import { afterEach, expect, it, vi } from "vitest";
import { gpuDefaults } from "./settings";
import { buildField } from "./fieldData";
import { acquire } from "./webgl";

const calls = vi.hoisted(() => ({
  render: vi.fn<(scene: import("three").Scene) => void>(),
  dispose: vi.fn(),
}));
vi.mock("three", async importOriginal => {
  const T = await importOriginal<typeof import("three")>();
  class Renderer {
    setSize() {}
    setClearColor() {}
    render = calls.render;
    dispose = calls.dispose;
  }
  return { ...T, WebGLRenderer: Renderer };
});
afterEach(() => { vi.restoreAllMocks(); });

it("renders a real Three mesh, reuses geometry, caps concurrency, and releases the context on loss", async () => {
  const lose = vi.fn(), notify = vi.fn();
  let first: HTMLCanvasElement | undefined;
  const fake = { getExtension: () => ({ loseContext:lose }), isContextLost: () => false };
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockImplementation(function(this: HTMLCanvasElement) {
    first ??= this;
    return fake as unknown as WebGL2RenderingContext;
  });
  const a = acquire(notify)!, b = acquire()!;
  try {
    expect(acquire()).toBeUndefined();
    expect(await a.load()).toBe(true);
    const frame = buildField({ columns:["x","y","z"],rows:[[0,0,1],[0,1,2],[1,0,3],[1,1,4]] }, "surface", gpuDefaults);
    const layer = a.draw(frame,gpuDefaults);
    expect(layer).toBe(first);
    const scene = calls.render.mock.calls[0][0];
    const mesh = scene.getObjectByProperty("isMesh",true) as import("three").Mesh;
    expect(mesh.geometry.drawRange.count).toBe(6);
    const clean = vi.spyOn(mesh.geometry,"dispose");
    a.draw(frame,{ ...gpuDefaults, pitch:15 });
    expect(calls.render.mock.calls[1][0]).toBe(scene);
    layer!.dispatchEvent(new Event("webglcontextlost"));
    expect(notify).toHaveBeenCalledOnce();
    expect(a.failed()).toBe(true);
    a.dispose(); a.dispose();
    expect(calls.dispose).toHaveBeenCalledOnce();
    expect(clean).toHaveBeenCalledOnce();
    expect(lose).toHaveBeenCalledOnce();
  } finally { a.dispose(); b.dispose(); }
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockReturnValue(null);
  const c = acquire()!;
  try { expect(await c.load()).toBe(false); } finally { c.dispose(); }
});
