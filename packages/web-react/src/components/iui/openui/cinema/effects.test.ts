import { expect, it } from "vitest";
import { beam, glow, shock, sky, swarm } from "./effects";

// Record painter commands rather than platform-dependent antialiasing.
function trace(draw: (ctx: CanvasRenderingContext2D) => void) {
  const commands: (string | number)[][] = [];
  const counts: Record<string, number> = {};
  const cmd = (name: string) => (...args: (number | string)[]) => {
    commands.push([name, ...args]);
    counts[name] = 1 + (counts[name] ?? 0);
  };
  const state = { lineWidth: 4, globalAlpha: 0.7, lineCap: "butt", globalCompositeOperation: "source-over",
    fillStyle: "white", strokeStyle: "black" };
  const stack: typeof state[] = [];
  const context = {
    ...state,
    save() { stack.push({ ...this }); },
    restore() { Object.assign(this, stack.pop()); },
    fillRect: cmd("rect"), arc: cmd("arc"), fill: cmd("fill"), stroke: cmd("stroke"),
    beginPath: cmd("begin"), moveTo: cmd("move"), lineTo: cmd("line"), quadraticCurveTo: cmd("curve"),
    rotate: cmd("rotate"), translate: cmd("translate"), scale: cmd("scale"),
    createRadialGradient(...args: number[]) {
      cmd("gradient")(...args);
      return { addColorStop: cmd("stop") };
    },
  };
  draw(context as unknown as CanvasRenderingContext2D);
  expect(stack).toHaveLength(0);
  expect(context).toMatchObject(state);
  expect(commands.every(row => row.every(v => typeof v === "string" || Number.isFinite(v)))).toBe(true);
  return { commands, counts };
}

const color = "#" + "63d9f0";
it("keeps star positions reproducible and fixes the gradient cost at maximum density", () => {
  const paint = (seed: number) => trace(ctx => sky(ctx, seed, 36, "ember"));
  expect(paint(123)).toEqual(paint(123));
  expect(paint(123)).not.toEqual(paint(456));
  const { counts } = trace(ctx => sky(ctx, 0, 2200, "violet"));
  expect(counts.gradient).toBe(9);
  expect(counts.rect).toBeGreaterThan(2200);
});

it.each(["vortex", "warp", "embers"] as const)("batches %s and seeks without storing simulation state", kind => {
  const draw = (time: number, count: number) => trace(ctx => swarm(ctx, kind, 480, 270, 250, count, color, time, 90));
  const first = draw(1, 12);
  expect(first.commands).toContainEqual(["rotate", Math.PI / 2]);
  expect(first).not.toEqual(draw(3, 12));
  expect(first).toEqual(draw(1, 12));
  const { counts } = draw(10, 10000);
  expect(counts.move).toBe(720);
  expect(counts.stroke).toBeLessThanOrEqual(18);
  expect(counts.gradient).toBeUndefined();
});

it("keeps the shock finite, clips its lifetime, and shares its spark path", () => {
  const paint = (time: number) => trace(ctx => shock(ctx, 480, 270, 120, color, time));
  expect(paint(-1).commands).toHaveLength(0);
  expect(paint(3.4).commands).toHaveLength(0);
  expect(paint(1.25).counts).toMatchObject({ gradient: 1, arc: 3, line: 180, stroke: 8 });
});

it("uses bounded additive bloom in the host coordinate space", () => {
  const { commands, counts } = trace(ctx => {
    glow(ctx, 179, 200, 90, color, 0.8);
    beam(ctx, 179, 200, 210, 242, color, 3);
  });
  expect(counts).toMatchObject({ gradient: 2, line: 1, stroke: 4 });
  expect(commands).toContainEqual(["line", 210, 242]);
});
