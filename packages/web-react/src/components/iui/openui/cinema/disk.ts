import { diskNoise, ramps, tint, type Palette } from "./diskColor";
import { textureCache } from "./diskTexture";

export type DiskOptions = {
  x: number; y: number; r: number; lens: number; incline: number; roll: number;
  time: number; pulse: number; palette: Palette; quality: "preview" | "full"; motion: boolean;
};
const rad = Math.PI / 180;
const tau = Math.PI * 2;
const noise = diskNoise(4096);
const { cos, sin, abs, min, max } = Math;

// Cheap path-based material while dragging, before the texture arrives, or
// when workers are unavailable. No pixel sampling in the main thread.
function preview(ctx: CanvasRenderingContext2D, options: DiskOptions, inc: number, back: number) {
  const { r, palette, lens } = options;
  const bloom = ctx.createRadialGradient(0, 0, r * 0.82, 0, 0, r * 2.8);
  bloom.addColorStop(0, "transparent");
  bloom.addColorStop(0.09, tint(palette, 3));
  bloom.addColorStop(0.28, tint(palette, 1));
  bloom.addColorStop(1, "transparent");
  ctx.fillStyle = bloom;
  ctx.fillRect(-3 * r, -3 * r, 6 * r, 6 * r);
  const glow = ctx.createLinearGradient(-3 * r, 0, 3 * r, 0);
  for (const [i, value] of [1, 5, 6, 4, 3, 2, 1].entries()) glow.addColorStop(i / 6, tint(palette, value));
  ctx.strokeStyle = glow;
  for (let j = 0; j < 20; j++) {
    const d = 4.45 - 3.15 * (1 - (1 - j / 20) ** 2);
    ctx.globalAlpha = 0.06 + 0.62 * (j / 20) ** 3;
    ctx.lineWidth = r * (0.08 + 0.1 * (d - 1));
    ctx.beginPath();
    for (let i = 0; i <= 72; i++) {
      const a = i * tau / 72, s = sin(a), rr = d - (s < 0 ? lens * s * s * (0.75 * d - 0.855) : 0);
      ctx.lineTo(r * rr * cos(a), r * rr * (s < 0 ? back : inc) * s);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.strokeStyle = tint(palette, 5);
  ctx.lineWidth = max(1.4, r * 0.018);
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, tau);
  ctx.stroke();
}

function filaments(ctx: CanvasRenderingContext2D, options: DiskOptions, inc: number, back: number) {
  const { r, palette, lens, time, pulse } = options;
  const burst = max(0, 1 - abs(pulse - 1.2) / 1.2);
  const fine = options.quality === "full" && options.motion;
  const white = tint(palette, 5), hot = tint(palette, 4);
  ctx.globalCompositeOperation = "lighter";
  for (let k = 0; k < (fine ? 510 : 170); k++) {
    const d = 1.3 + noise[k] ** 1.52 * 2.8;
    const a = noise[k + 512] * tau - time * 2.3 / d ** 1.48;
    const s = sin(a), z = cos(a), rr = d - (s < 0 ? lens * s * s * (0.75 * d - 0.855) : 0);
    const x = rr * z, y = s * (s < 0 ? back : inc) * rr;
    if (s < 0 && x * x + y * y < 1.02) continue;
    const b = a + 0.009 + noise[k + 1024] * 0.087, n = sin(b);
    const end = d - (n < 0 ? lens * n * n * (0.75 * d - 0.855) : 0);
    ctx.strokeStyle = k % 3 === 0 ? white : hot;
    ctx.globalAlpha = min(1, (0.15 + noise[k + 1536] * 0.35 + burst * 0.34) * (1.02 - 0.48 * z) * Math.exp((1.5 - d) * 0.79));
    ctx.lineWidth = max(0.55, r * 0.01 * (0.5 + noise[k + 3000]));
    ctx.beginPath();
    ctx.moveTo(x * r, y * r);
    ctx.lineTo(end * cos(b) * r, end * n * (n < 0 ? back : inc) * r);
    ctx.stroke();
    if (k % 6 === 0) {
      ctx.fillStyle = white;
      ctx.beginPath();
      ctx.arc(x * r, y * r, r * 0.0095 + 0.3, 0, tau);
      ctx.fill();
    }
  }
}

export function createDisk(invalidate: () => void = () => {}) {
  const cache = textureCache(invalidate);
  let closed = false, ready = false;
  return {
    draw(ctx: CanvasRenderingContext2D, options: DiskOptions) {
      ready = false;
      if (closed) return;
      const { x, y, r, lens, incline, roll, time, pulse, palette, quality } = options;
      if (![x, y, r, lens, incline, roll, time, pulse].every(Number.isFinite) || r <= 0 ||
        lens < 0 || lens > 1.2 || incline < 4 || incline > 42 || !Object.hasOwn(ramps, palette)) return;
      const inc = sin(incline * rad), back = inc + lens * (0.92 - inc);
      const matrix = ctx.getTransform();
      const res = min(192, max(96, 16 * Math.ceil(r * Math.hypot(matrix.a, matrix.b) / 16)));
      const texture = cache.request(quality === "full" ? { res, lens, incline, palette } : undefined);
      ctx.save();
      try {
        ctx.translate(x, y);
        ctx.rotate(roll * rad);
        ctx.globalCompositeOperation = "source-over";
        ctx.fillStyle = "black";
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, tau);
        ctx.fill();
        ctx.globalCompositeOperation = "screen";
        if (texture) {
          ctx.drawImage(texture.field, -5 * r, -3 * r, 10 * r, 6 * r);
          ctx.globalAlpha = 0.43;
          ctx.drawImage(texture.halo, -5 * r, -3 * r, 10 * r, 6 * r);
          ctx.globalAlpha = 0.19;
          ctx.drawImage(texture.halo, -5.18 * r, -3.11 * r, 10.36 * r, 6.22 * r);
          ready = true;
        } else preview(ctx, options, inc, back);
        filaments(ctx, options, inc, back);
      } finally {
        ctx.restore();
      }
    },
    ready: () => ready,
    dispose() {
      closed = true;
      ready = false;
      cache.dispose();
    },
  };
}
