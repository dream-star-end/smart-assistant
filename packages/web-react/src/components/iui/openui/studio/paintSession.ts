import { paintCanvas, type Camera, type LabMode, type Mark, type Painter } from "./paintFrame";
import { paintProjection } from "./paintProjection";
import { makeThree } from "./threePaint";

export type Backend = LabMode | "projection" | "loading" | "error";
// Include pending imports in the quota. Extra visible panels still have the
// CPU renderer. The panel never starts an independent animation clock.
let gpuCount = 0;

export function installPainter(host: HTMLElement, mode: LabMode, status: (value: Backend) => void): Painter {
  function surface() {
    const node = document.createElement("canvas");
    node.width = 640;
    node.height = 400;
    node.className = "block w-full";
    return node;
  }
  const cpu = surface();
  const ctx = cpu.getContext("2d");
  host.replaceChildren(cpu);
  const spatial = mode === "three";
  const fallback = !ctx ? "error" : spatial ? "projection" : "canvas";
  status(fallback);
  let closed = false, visible = true, failed = false, allocated = false, epoch = 0;
  let gpu: HTMLCanvasElement | undefined;
  let renderer: Painter | undefined;
  let latest: { marks: Mark[]; view: Camera } | undefined;

  function free() {
    epoch++;
    if (allocated) gpuCount--;
    allocated = false;
    gpu?.removeEventListener("webglcontextlost", unavailable);
    gpu = undefined;
    const old = renderer;
    renderer = undefined;
    old?.dispose();
  }
  function unavailable() {
    if (closed) return;
    failed = true;
    free();
    host.replaceChildren(cpu);
    status(fallback);
    repaint();
  }
  function repaint() {
    if (closed || !visible || document.hidden || !latest) return;
    const { marks, view } = latest;
    if (renderer) {
      try { renderer.draw(marks, view); }
      catch { unavailable(); }
    } else if (ctx) {
      if (spatial) paintProjection(ctx, marks, view);
      else paintCanvas(ctx, marks);
    }
  }
  function refresh() {
    if (closed) return;
    if (!visible || document.hidden) {
      if (allocated) {
        free();
        host.replaceChildren(cpu);
        status(fallback);
      }
      return;
    }
    repaint();
    if (!spatial || failed || allocated || gpuCount >= 2 || typeof WebGL2RenderingContext === "undefined") return;
    allocated = true;
    gpuCount++;
    const request = ++epoch;
    status("loading");
    void import("three").then(T => {
      if (closed || epoch !== request) return;
      gpu = surface();
      const gl = gpu.getContext("webgl2", { alpha: true, antialias: true, powerPreference: "low-power" });
      if (!gl) { unavailable(); return; }
      try { renderer = makeThree(T, gpu, gl); }
      catch {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
        unavailable();
        return;
      }
      gpu.addEventListener("webglcontextlost", unavailable);
      host.replaceChildren(gpu);
      status("three");
      repaint();
    }).catch(() => { if (epoch === request) unavailable(); });
  }
  const observer = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(entries => {
    visible = entries[entries.length - 1]?.isIntersecting ?? false;
    refresh();
  }) : null;
  document.addEventListener("visibilitychange", refresh);
  if (observer) { visible = false; observer.observe(host); }
  else refresh();
  return {
    draw(marks, view) {
      latest = { marks, view };
      repaint();
    },
    dispose() {
      if (closed) return;
      closed = true;
      observer?.disconnect();
      document.removeEventListener("visibilitychange", refresh);
      free();
      host.replaceChildren();
    },
  };
}
