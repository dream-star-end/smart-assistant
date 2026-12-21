import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LabSurface } from "./LabSurface";
import { parseFrame } from "./paintFrame";
import { installPainter } from "./paintSession";

const color = "#" + "abc123";
const sphere = ["ball", 0, 1, 0, 1, color];
const dot = ["dot", 50, 40, 8, color];
const view = { yaw: 0, pitch: 0, zoom: 1 };

function mockContext() {
  const ctx = {
    arc: vi.fn(), lineTo: vi.fn(), moveTo: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), fillText: vi.fn(),
    beginPath: vi.fn(), stroke: vi.fn(), fill: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.stubGlobal("WebGL2RenderingContext", undefined);
  return ctx;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("bounds output before drawing and rejects nested or partial commands and unknown colors", () => {
  expect(parseFrame("canvas", Array(256).fill(dot))).toHaveLength(256);
  expect(parseFrame("canvas", Array(257).fill(dot))).toBeNull();
  expect(parseFrame("three", Array(64).fill(sphere))).toHaveLength(64);
  expect(parseFrame("three", Array(65).fill(sphere))).toBeNull();
  for (const row of [
    [], ["bg", color], ["dot", 0, 1, NaN, color], ["dot", 0, 1, Infinity, color], ["dot", {}, 1, 5, color],
    ["dot", 0, 0, 1, "url(https://example.invalid/image)"], ["line", 0, 1, 2, 3, color, 25],
    ["text", 1, 1, "a".repeat(81), color], ["rect", 0, 0, 1, -1, color], [...dot, 2],
    ["constructor", 0, 0, color], ["__proto__", 0, 0, color], sphere,
  ]) expect(parseFrame("canvas", [dot, row])).toBeNull();
  for (const row of [
    dot, ["ring", 0, 4, 0, 2, color, 90], ["ball", 4.9, 0, 0, 2, color],
    ["box", 3, 0, 0, 5, 1, 1, color], ["line", 0, 0, 0, 6, 1, 1, color], ["line", 0, 0, 0, 0, 0, 0, color],
  ]) expect(parseFrame("three", [row])).toBeNull();
});

it("only sends the fixed drawing operations, keeps text literal and discards invalid frames", () => {
  const ctx = mockContext();
  const frame = [["bg", color], dot, ["line", 1, 2, 3, 4, color], ["rect", 2, 0, 20, 33, color],
    ["ring", 35, 60, 9, color, 4], ["text", 16, 12, "<img>", color, 24]];
  const { rerender, container } = render(<LabSurface mode="canvas" frame={frame} title="平面" />);
  const canvas = container.querySelector("canvas");
  expect(canvas).toHaveAttribute("width", "640");
  expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 640, 400);
  expect(ctx.fillText).toHaveBeenCalledWith("<img>", 16, 12, 640);
  expect(container.querySelector("img")).toBeNull();
  rerender(<LabSurface mode="canvas" frame={[dot]} title="平面" />);
  expect(container.querySelector("canvas")).toBe(canvas);
  rerender(<LabSurface mode="canvas" frame={[dot, sphere]} title="平面" />);
  expect(container.querySelector("canvas")).toBeNull();
  expect(container.querySelector("[data-lab-error]")).toBeTruthy();
});

it("projects real geometry when WebGL is unavailable, including rings, and handles orbit/zoom/reset", () => {
  const ctx = mockContext();
  const frame = [sphere, ["ring", 0, 3, 0, 2, color, 30], ["box", 0, 0, 0, 1, 2, 3, color],
    ["line", 0, 0, 0, 3, 1, -5, color]];
  const { container } = render(<LabSurface mode="three" frame={frame} title="演示" />);
  expect(ctx.lineTo).toHaveBeenCalled();
  expect(ctx.arc).toHaveBeenCalled();
  const panel = screen.getByRole("group", { name: /演示/ });
  expect(panel).toHaveAttribute("data-lab-surface", "projection");
  expect(container).toHaveTextContent("简化投影");
  fireEvent.keyDown(panel, { key: "ArrowRight" });
  expect(panel).toHaveAttribute("data-yaw", "35");
  fireEvent.click(screen.getByRole("button", { name: "放大视图" }));
  expect(panel).toHaveAttribute("data-zoom", "1.1");
  fireEvent.click(screen.getByRole("button", { name: "视角复位" }));
  expect(panel).toHaveAttribute("data-yaw", "30");
  expect(panel).toHaveAttribute("data-zoom", "1");
});

it("coalesces hidden updates into the most recent frame and removes listeners on dispose", () => {
  const ctx = mockContext();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const host = document.createElement("div");
  const session = installPainter(host, "canvas", () => {});
  session.draw(parseFrame("canvas", [dot])!, view);
  session.draw(parseFrame("canvas", [["dot", 300, 120, 3, color]])!, view);
  expect(ctx.arc).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(ctx.arc).toHaveBeenCalledExactlyOnceWith(300, 120, 3, 0, Math.PI * 2);
  session.dispose();
  session.dispose();
  expect(host.childElementCount).toBe(0);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(ctx.arc).toHaveBeenCalledTimes(1);
});
