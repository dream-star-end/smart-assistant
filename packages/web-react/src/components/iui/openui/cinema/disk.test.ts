import { afterEach, expect, it, vi } from "vitest";
import { createDisk, type DiskOptions } from "./disk";
import { diskPixels } from "./diskPixels";
import type { DiskJob } from "./diskColor";

const scene: DiskOptions = {
  x: 480, y: 270, r: 125, lens: 1, incline: 13, roll: -10, time: 1, pulse: -1,
  palette: "ember", quality: "full", motion: true,
};

class Bake {
  static instances: Bake[] = [];
  terminate = vi.fn();
  postMessage = vi.fn<(job: DiskJob) => void>();
  onmessage?: (e: { data: ArrayBuffer }) => void;
  constructor() { Bake.instances.push(this); }
  finish() {
    const { res } = this.postMessage.mock.calls[0][0];
    this.onmessage?.({ data: new ArrayBuffer(res * res * 60 * 4) });
  }
}

function setup() {
  Bake.instances.length = 0;
  vi.stubGlobal("Worker", Bake);
  vi.stubGlobal("ImageData", class {});
  const ctx = {
    getTransform: () => ({ a: 1, b: 0 }), beginPath: vi.fn(), fill: vi.fn(), lineTo() {}, moveTo() {},
    arc() {}, rotate() {}, translate() {}, fillRect() {}, stroke() {}, putImageData() {},
    drawImage: vi.fn(), save: vi.fn(), restore: vi.fn(),
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }),
  } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ctx);
  return ctx;
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("bakes deterministic radiance, a lensed rear arc, and an occulted center under a bounded pixel budget", () => {
  const input = { palette: scene.palette, res: 20, incline: 13, lens: 1 };
  const bent = diskPixels(input), flat = diskPixels({ ...input, lens: 0 });
  expect(bent.byteLength).toBe(200 * 120 * 4);
  const red = (arr: Uint8ClampedArray, y: number) => arr[(200 * y + 100) * 4];
  expect(red(bent, 36)).toBeGreaterThan(red(flat, 36));
  expect(red(bent, 36)).toBeGreaterThan(red(bent, 59));
  expect(diskPixels(input).every((v, i) => bent[i] === v)).toBe(true);
  expect(() => diskPixels({ ...input, res: 193 })).toThrow();
  expect(() => diskPixels({ ...input, lens: Number.NaN })).toThrow();
});

it("uses cheap previews, keeps only the last requested material, and ignores late completions", () => {
  const ctx = setup(), wake = vi.fn(), disk = createDisk(wake);
  try {
    disk.draw(ctx, { ...scene, quality: "preview" });
    expect(Bake.instances).toHaveLength(0);
    expect(disk.ready()).toBe(false);
    disk.draw(ctx, scene);
    disk.draw(ctx, { ...scene, lens: 0 });
    disk.draw(ctx, { ...scene, lens: 0.7 });
    expect(Bake.instances).toHaveLength(1);
    Bake.instances[0].finish();
    expect(Bake.instances[0].terminate).toHaveBeenCalledOnce();
    expect(wake).not.toHaveBeenCalled();
    expect(Bake.instances[1].postMessage).toHaveBeenCalledWith(expect.objectContaining({ lens: 0.7 }));
    Bake.instances[1].finish();
    expect(wake).toHaveBeenCalledOnce();
    disk.draw(ctx, { ...scene, lens: 0.7, time: 8, roll: 39 });
    expect(disk.ready()).toBe(true);
    expect(Bake.instances).toHaveLength(2);
    expect(ctx.drawImage).toHaveBeenCalled();
    disk.draw(ctx, { ...scene, palette: "violet" });
    expect(disk.ready()).toBe(false);
    disk.dispose();
    Bake.instances[2].finish();
    expect(wake).toHaveBeenCalledOnce();
    expect(ctx.restore).toHaveBeenCalledTimes(6);
  } finally { disk.dispose(); }
});

it("limits parallel bakes, cancels queued owners and retains a fallback on timeout", () => {
  const ctx = setup(), disks = Array.from({ length: 4 }, () => createDisk());
  vi.useFakeTimers();
  try {
    for (const disk of disks) disk.draw(ctx, scene);
    expect(Bake.instances).toHaveLength(2);
    disks[2].dispose();
    disks[0].dispose();
    expect(Bake.instances).toHaveLength(3);
    vi.advanceTimersByTime(13000);
    expect(Bake.instances.every(worker => worker.terminate.mock.calls.length === 1)).toBe(true);
    disks[3].draw(ctx, scene);
    expect(disks[3].ready()).toBe(false);
    expect(Bake.instances).toHaveLength(3);
  } finally { for (const disk of disks) disk.dispose(); }
});

it("renders a static vector fallback even if worker construction is unavailable", () => {
  const ctx = setup(), disk = createDisk();
  vi.stubGlobal("Worker", undefined);
  try {
    disk.draw(ctx, { ...scene, motion: false });
    expect(ctx.fill).toHaveBeenCalled();
    expect(ctx.restore).toHaveBeenCalledOnce();
    expect(disk.ready()).toBe(false);
  } finally { disk.dispose(); }
});
