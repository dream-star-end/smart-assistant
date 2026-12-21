import { createDisk } from "./disk";
import { tint } from "./diskColor";
import { beam, glow, night, shock, sky, swarm, type Theme } from "./effects";
import type { Film } from "./layers";

export type Look = {
  palette: Theme; roll: number; incline: number; lens: number; preview: boolean;
  time: number; pulse: number; reduced: boolean;
};

export function compositor(canvas: HTMLCanvasElement, invalidate: () => void) {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return;
  const disk = createDisk(invalidate);
  let stars: HTMLCanvasElement | undefined, key = "";
  function backdrop(seed: number, count: number, palette: Theme) {
    const id = seed + ":" + count + ":" + palette;
    if (key !== id) {
      stars ??= document.createElement("canvas");
      stars.width = 960;
      stars.height = 540;
      const bg = stars.getContext("2d");
      if (!bg) return;
      sky(bg, seed, count, palette);
      key = id;
    }
    if (stars) ctx!.drawImage(stars, 0, 0);
  }
  function draw(film: Film, look: Look) {
    if (!ctx || !canvas.clientWidth || !canvas.clientHeight) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const density = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(2073600 / (w * h)));
    const width = Math.max(1, Math.floor(w * density)), height = Math.max(1, Math.floor(h * density));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const { palette, time, pulse, roll, incline } = look;
    // Preserve round bodies. In portrait the disk can fill the stage without
    // scaling up the scene indefinitely, even on very tall phones.
    const scale = film.disk ? Math.min(width / 600, height / 540) : Math.min(width / 960, height / 540);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const first = film.layers[0];
    ctx.fillStyle = first.kind === "bg" ? first.color : night;
    ctx.fillRect(0, 0, width, height);
    if (first.kind === "sky") {
      const cover = Math.max(width / 960, height / 540);
      ctx.setTransform(cover, 0, 0, cover, width / 2 - 480 * cover, height / 2 - 270 * cover);
      backdrop(first.seed, first.count, palette);
    }
    ctx.setTransform(scale, 0, 0, scale, width / 2 - 480 * scale, height / 2 - 270 * scale);
    ctx.save();
    // Disk rotation and inclination are applied in its physical plane.
    // Other scenes get a view transform across every layer, not just particles.
    if (!film.disk) {
      ctx.translate(480, 270);
      ctx.rotate((roll + 10) * Math.PI / 180);
      ctx.scale(1, 1 + (incline - 13) / 60);
      ctx.translate(-480, -270);
    }
    try {
      for (const layer of film.layers) {
        if (layer.kind === "sky" || layer.kind === "bg" || layer.kind === "pulse") continue;
        const { x, y } = layer;
        if (layer.kind === "disk") disk.draw(ctx, {
          x, y, r: layer.r, lens: look.lens / 100, incline, roll, time, pulse, palette,
          quality: look.preview ? "preview" : "full", motion: !look.reduced,
        });
        else if (layer.kind === "beam") beam(ctx, x, y, layer.x2, layer.y2, layer.color, layer.width);
        else if (layer.kind === "glow") glow(ctx, x, y, layer.r, layer.color, layer.alpha);
        else if (layer.kind === "warp" || layer.kind === "vortex" || layer.kind === "embers") {
          swarm(ctx, layer.kind, x, y, layer.r, layer.count, layer.color, time, film.disk ? roll : 0);
        }
      }
      if (pulse >= 0) {
        for (const item of film.layers) if (item.kind === "pulse") shock(ctx, item.x, item.y, item.r, tint(palette, 4), pulse);
      }
      canvas.dataset.diskReady = String(film.disk && disk.ready());
    } finally { ctx.restore(); }
  }
  return {
    draw,
    dispose() {
      disk.dispose();
      if (stars) stars.width = stars.height = 0;
      canvas.width = canvas.height = 1;
      delete canvas.dataset.diskReady;
    },
  };
}
