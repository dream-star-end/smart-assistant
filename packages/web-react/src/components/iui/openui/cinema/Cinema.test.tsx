import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Cinema } from "./Cinema";
import OpenUiBlock from "../OpenUiBlock";

const clip = <Cinema title="光影" layers={[["disk", 480, 270, 100], ["pulse", 480, 270, 120]]} />;
const button = (name: string) => screen.getByRole("button", { name });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("never paints partial model output, malformed layers or privileged scripted layers", () => {
  const view = render(<OpenUiBlock code={'root = Col([Cinema("云",[["disk",0,0,120]])])'} live />);
  expect(view.container.querySelector("canvas")).toBeNull();
  view.rerender(<Cinema title="云" layers={[["disk", 0, 0, 90]]} onTime={vi.fn()} />);
  expect(view.container.querySelector("canvas")).toBeNull();
  expect(screen.getByText(/光影图层无效/)).toBeVisible();
});

it("honors reduced motion without locking keyboard or seek controls", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const { container } = render(clip);
  for (const label of ["播放", "脉冲"]) expect(button(label)).toBeDisabled();
  fireEvent.keyDown(container.querySelector("canvas")!, { key: "ArrowUp" });
  expect(container.querySelector("[data-incline]")).toHaveAttribute("data-incline", "16");
  const seek = screen.getByRole("slider", { name: "播放进度" });
  fireEvent.change(seek, { target: { value: "10" } });
  expect(seek).toHaveValue("10");
  fireEvent.click(button("复位"));
  expect(seek).toHaveValue("0");
  expect(container.querySelector("[data-incline]")).toHaveAttribute("data-incline", "13");
});

it("releases the canvas, bake and playback offscreen and disconnects on unmount", () => {
  let show: (on: boolean) => void;
  const disconnect = vi.fn(), dispose = vi.fn(), draw = vi.fn(), frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
      show = on => act(() => notify([{ isIntersecting: on }]));
    }
    observe() {}
    disconnect = disconnect;
  });
  let serial = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.set(++serial, cb); return serial; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal("Worker", class { postMessage = draw; terminate = dispose; });
  const ctx = {
    setTransform() {}, save() {}, restore() {}, getTransform: () => ({ a: 1, b: 0 }),
    rotate() {}, translate() {}, beginPath() {}, arc() {}, fill() {}, fillRect() {}, stroke() {},
    lineTo() {}, moveTo() {}, createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ctx as unknown as CanvasRenderingContext2D);
  const view = render(clip);
  const node = view.container.querySelector("canvas")!;
  Object.defineProperties(node, { clientWidth: { value: 480 }, clientHeight: { value: 270 } });
  expect(frames.size).toBe(0);
  function start() {
    show(true);
    act(() => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach(cb => cb(10));
    });
    fireEvent.click(button("播放"));
  }
  start();
  expect(draw).toHaveBeenCalledOnce();
  show!(false);
  expect(dispose).toHaveBeenCalledOnce();
  expect(node.width).toBe(1);
  expect(button("播放")).toBeEnabled();
  expect(frames.size).toBe(0);
  fireEvent.click(button("播放"));
  fireEvent.click(button("脉冲"));
  expect(frames.size).toBe(0);
  start();
  view.unmount();
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(disconnect).toHaveBeenCalled();
  expect(frames.size).toBe(0);
});
