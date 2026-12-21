import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { Field } from "./Field";
import { gpuDefaults } from "./settings";

const input = { columns:["x","y","z"],rows:[[0,0,0],[0,1,1],[1,0,1],[1,1,2]] };

function Probe() {
  const [settings,change] = useState(gpuDefaults);
  return <Field data={input} mode="surface" settings={settings} change={change} />;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("keeps a manual Canvas stage when GPU is unavailable, suspending on motion changes and offscreen", async () => {
  let show!: (on: boolean) => void;
  const disconnect = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
      show = on => act(() => notify([{ isIntersecting:on }]));
    }
    observe() {}
    disconnect = disconnect;
  });
  const media = Object.assign(new EventTarget(),{ matches:false });
  vi.stubGlobal("matchMedia",()=>media);
  const cancel = vi.fn();
  vi.stubGlobal("requestAnimationFrame",()=>77);
  vi.stubGlobal("cancelAnimationFrame",cancel);
  const fill = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockImplementation(function(this: HTMLCanvasElement, type:string) {
    return type==="2d" ? {
      canvas:this, beginPath() {}, lineTo() {}, moveTo() {}, stroke() {}, fillRect:fill, fillText() {},
      setTransform() {}, rect() {}, closePath() {}, fill() {}, save() {}, restore() {}, translate() {}, arc() {}, clip() {},
    } as unknown as CanvasRenderingContext2D : null;
  });
  const view = render(<Probe />);
  const section = view.container.querySelector("[data-science-field]")!;
  const canvas = view.container.querySelector("canvas")!;
  expect(section).toHaveAttribute("data-backend","idle");
  expect(fill).not.toHaveBeenCalled();
  show(true);
  await act(async()=>{ await Promise.resolve(); });
  expect(section).toHaveAttribute("data-backend","canvas");
  expect(canvas.width).toBe(1440);
  expect(fill).toHaveBeenCalled();
  fireEvent.keyDown(canvas,{ key:"ArrowRight" });
  expect(section).toHaveAttribute("data-yaw","37");
  fireEvent.change(screen.getByLabelText("场景来源"),{ target:{ value:"wave" } });
  fireEvent.click(screen.getByRole("button",{ name:"播放波场" }));
  expect(section).toHaveAttribute("data-playing","true");
  act(()=>{ media.matches = true; media.dispatchEvent(new Event("change")); });
  expect(section).toHaveAttribute("data-playing","false");
  expect(screen.getByRole("button",{ name:"播放波场" })).toBeDisabled();
  expect(cancel).toHaveBeenCalledWith(77);
  fireEvent.change(screen.getByLabelText("波场相位"),{ target:{ value:"90" } });
  expect(section).toHaveAttribute("data-phase","90");
  show(false);
  expect(section).toHaveAttribute("data-backend","idle");
  expect(canvas.width).toBe(1);
  view.unmount();
  expect(disconnect).toHaveBeenCalled();
});
