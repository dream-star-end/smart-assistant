import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { DragDiagram } from "./DragDiagram";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function TestScene({ onChange }: { onChange?: (x: number, y: number) => void }) {
  const [[x, y], set] = useState([160, 100]);
  return (
    <DragDiagram title="向量" x={x} y={y} marks={[["line", 40, 120, x, y], ["label", x, y, "末端"]]}
      change={(u, v) => { onChange?.(u, v); set([u, v]); }} />
  );
}
const handle = () => screen.getByRole("button", { name: "向量，移动控制点" });

it("updates both the drawing and the accessible coordinates without dragging", () => {
  render(<TestScene />);
  const point = handle();
  point.focus();
  fireEvent.keyDown(point, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyDown(point, { key: "ArrowUp" });
  expect(handle()).toHaveFocus();
  expect(point).toHaveAccessibleDescription(/X 170 · Y 99/);
  const line = screen.getByRole("img").querySelector("line");
  expect(line).toHaveAttribute("x2", "170");
  expect(line).toHaveAttribute("y2", "99");
  fireEvent.click(point);
  expect(point).toHaveAttribute("aria-expanded", "true");
  fireEvent.change(screen.getByRole("slider", { name: "横坐标" }), { target: { value: "16" } });
  fireEvent.change(screen.getByRole("slider", { name: "纵坐标" }), { target: { value: "184" } });
  fireEvent.keyDown(point, { key: "ArrowDown" });
  fireEvent.keyDown(point, { key: "ArrowLeft" });
  expect(point).toHaveAttribute("data-x", "16");
  expect(point).toHaveAttribute("data-y", "184");
  expect(line).toHaveAttribute("y2", "184");
});

// jsdom has no layout, pointer capture or presentation clock. Exercise browser
// events on the real controlled component with an offset, letterboxed viewport.
function drag() {
  const frames = new Map<number, FrameRequestCallback>();
  let key = 0;
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => { frames.set(++key, f); return key; });
  vi.stubGlobal("cancelAnimationFrame", (k: number) => { frames.delete(k); });
  const onChange = vi.fn();
  const view = render(<TestScene onChange={onChange} />);
  const point = handle();
  const svg = screen.getByRole("img");
  svg.getBoundingClientRect = () => new DOMRect(40, 20, 720, 400);
  let captured: number | undefined;
  const release = vi.fn(() => { captured = undefined; });
  point.releasePointerCapture = release;
  point.setPointerCapture = id => { captured = id; };
  point.hasPointerCapture = id => id === captured;
  const event = (clientX: number, clientY: number) => ({
    pointerId: 2, isPrimary: true, button: 0, clientX, clientY, pointerType: "touch",
  });
  // SVG center is (400, 220). Start 10px to its right and 4px above.
  fireEvent.pointerDown(point, event(410, 216));
  expect(captured).toBe(2);
  return { point, event, frames, onChange, release, view };
}

it("preserves grab offset, merges moves by frame and commits the final clamped position", () => {
  const { point, event, frames, onChange, release } = drag();
  fireEvent.pointerMove(point, { ...event(410, 216), pointerId: 3 });
  expect(frames.size).toBe(0);
  fireEvent.pointerMove(point, event(450, 230));
  fireEvent.pointerMove(point, event(510, 196));
  expect(frames.size).toBe(1);
  expect(onChange).not.toHaveBeenCalled();
  const callback = frames.get(1)!;
  frames.delete(1);
  act(() => callback(16));
  expect(onChange).toHaveBeenCalledWith(210, 90);
  fireEvent.pointerMove(point, event(520, 180));
  fireEvent.pointerUp(point, event(1200, -10));
  expect(onChange).toHaveBeenLastCalledWith(304, 16);
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledWith(2);
  expect(frames.size).toBe(0);
  fireEvent.click(point, { detail: 1 });
  expect(screen.queryByRole("slider")).toBeNull();
});

it.each(["cancel", "lost", "unmount"])("drops queued changes on %s", mode => {
  const { point, event, frames, onChange, view } = drag();
  fireEvent.pointerMove(point, event(530, 178));
  const callback = frames.get(1)!;
  if (mode === "cancel") fireEvent.pointerCancel(point, event(530, 178));
  else if (mode === "lost") fireEvent.lostPointerCapture(point, event(530, 178));
  else view.unmount();
  expect(frames.size).toBe(0);
  act(() => callback(16));
  expect(onChange).not.toHaveBeenCalled();
});

it("does not attach a point to invalid bindings or invalid geometry", () => {
  for (const [x, y] of [[NaN, 50], [20, 18.3], [15, 40], [180, 185]]) {
    render(<DragDiagram title="图" x={x} y={y} marks={[["line", 0, 0, 50, 50]]} change={vi.fn()} />);
  }
  render(<DragDiagram title="图" x={150} y={50} marks={[["script", "bad"]]} change={vi.fn()} />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
});
