// Only the host compositor calls these painters, after validating the layer
// list. All coordinates are in the same 960 × 540 plane, including in fullscreen.
type Context = CanvasRenderingContext2D;
export type Theme = "ember" | "ice" | "violet";
type Stream = "vortex" | "warp" | "embers";

export const night = "hsl(224 56% 4%)";
const tau = Math.PI * 2;
const clamp = (n: number) => Math.max(0, Math.min(1, n));
const hue: Record<Theme, number> = { ember: 29, ice: 191, violet: 276 };

// Repaint and seek without consuming global randomness. Four independent
// particle channels: azimuth, phase, velocity and scatter.
function generator(seed: number) {
  let n = (seed | 0) ^ 0x7f4a7c15;
  return () => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    return n / 4294967296;
  };
}
const particles = Float32Array.from({ length: 720 * 4 }, generator(42691));

function halo(ctx: Context, x: number, y: number, r: number, color: string, opacity: number) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, "transparent");
  ctx.fillStyle = g;
  ctx.globalAlpha = clamp(opacity);
  ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
}

export function glow(ctx: Context, x: number, y: number, r: number, color: string, alpha: number) {
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  halo(ctx, x, y, r, color, alpha);
  halo(ctx, x, y, r * 0.34, color, alpha * 0.62);
  ctx.restore();
}

// Cached by the caller. A diffuse, biased stellar band with a few diffraction
// spikes; no blur filter and no separate gradient allocation per star.
export function sky(ctx: Context, seed: number, count: number, theme: Theme) {
  const next = generator(seed);
  const h = hue[theme];
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = night;
  ctx.fillRect(0, 0, 960, 540);
  ctx.globalCompositeOperation = "lighter";
  ctx.save();
  ctx.translate(480, 270);
  ctx.rotate((next() - 0.5) * 1.2);
  ctx.scale(1, 0.53);
  for (let i = 0; i < 9; i++) {
    const x = i * 130 - 520;
    halo(ctx, x, next() * 320 - 160, 195 + 225 * next(),
      "hsl(" + (i % 3 ? 208 + next() * 42 : h) + " 72% 42%)", 0.1 + next() * 0.08);
  }
  ctx.restore();
  for (let i = 0; i < Math.min(count, 2200); i++) {
    const x = next() * 960, y = next() * 540, magnitude = next() ** 8;
    const size = 0.52 + magnitude * 1.9;
    ctx.fillStyle = i % 7 ? "hsl(215 94% 87%)" : "hsl(" + h + " 95% 83%)";
    ctx.globalAlpha = 0.2 + magnitude * 0.64 + next() * 0.13;
    ctx.fillRect(x - size / 2, y - size / 2, size, size);
    if (magnitude < 0.9) continue;
    ctx.globalAlpha = 0.29;
    ctx.fillRect(x - size * 2.5, y - 0.42, size * 5, 0.84);
    ctx.fillRect(x - 0.42, y - size * 2.5, 0.84, size * 5);
    ctx.globalAlpha = 0.09;
    ctx.beginPath();
    ctx.arc(x, y, size * 1.9, 0, tau);
    ctx.fill();
  }
  ctx.restore();
}

// Reuse a single path at different widths instead of per-particle shadows.
function stroke(ctx: Context, color: string, width: number, alpha: number) {
  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha;
  ctx.lineWidth = width;
  ctx.stroke();
}

export function beam(ctx: Context, x1: number, y1: number, x2: number, y2: number, color: string, width: number) {
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  stroke(ctx, color, width * 4, 0.08);
  stroke(ctx, color, width * 2, 0.21);
  stroke(ctx, color, width, 0.92);
  stroke(ctx, "white", width * 0.36, 0.67);
  ctx.restore();
}

export function swarm(ctx: Context, kind: Stream, x: number, y: number, r: number, count: number,
  color: string, time: number, angle: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle * tau / 360);
  ctx.globalCompositeOperation = "lighter";
  ctx.lineCap = "round";
  // Batch by brightness. Maximum 18 strokes for 720 particles.
  const total = Math.min(720, count);
  for (let batch = 0; batch < Math.min(8, total); batch++) {
    const intensity = (batch + 1) / 8;
    ctx.beginPath();
    for (let i = batch; i < total; i += 8) {
      const k = 4 * i;
      const az = particles[k], phase = particles[k + 1], speed = particles[k + 2], jitter = particles[k + 3];
      const cycle = phase + time * (0.14 + speed * 0.32);
      const u = cycle - Math.floor(cycle);
      if (kind === "vortex") {
        const d = 0.09 + 0.91 * Math.sqrt(phase);
        const a = (i % 3) * tau / 3 + d * 5.5 - time * (0.55 + 0.24 / d)
          + (jitter - 0.5) * (az < 0.78 ? 0.55 : tau);
        const end = a + (0.016 + speed * 0.093) * (1.35 - d * 0.58);
        const mid = (a + end) / 2;
        ctx.moveTo(r * d * Math.cos(a), r * d * Math.sin(a) * 0.56);
        ctx.quadraticCurveTo(r * d * Math.cos(mid), r * d * Math.sin(mid) * 0.56,
          r * d * Math.cos(end), r * d * Math.sin(end) * 0.56);
      } else if (kind === "warp") {
        const d = u * u * (0.52 + jitter * 1.08);
        const dx = r * Math.cos(az * tau), dy = r * Math.sin(az * tau);
        const tail = d * (1 - (0.05 + speed * 0.19) * u);
        ctx.moveTo(dx * tail, dy * tail);
        ctx.lineTo(dx * d, dy * d);
      } else {
        const a = jitter * tau + 5 * u + time * 0.8;
        const dx = r * ((az - 0.5) * (0.36 + 0.74 * u) + 0.12 * Math.sin(a) * u);
        const dy = -r * u * (0.7 + speed * 0.85);
        const spark = r * (0.007 + intensity * 0.04) * Math.sin(Math.PI * u);
        ctx.moveTo(dx, dy);
        ctx.lineTo(dx - spark * 0.38 * Math.cos(a), dy + spark);
      }
    }
    const width = 0.5 + 1.3 * intensity * intensity;
    stroke(ctx, color, width * 3, intensity * 0.13);
    stroke(ctx, color, width, intensity * 0.84);
    if (batch >= 6) stroke(ctx, "white", width * 0.55, intensity * 0.55);
  }
  ctx.restore();
}

export function shock(ctx: Context, x: number, y: number, r: number, color: string, seconds: number) {
  if (!(seconds >= 0 && seconds < 3.4)) return;
  ctx.save();
  ctx.translate(x, y);
  ctx.globalCompositeOperation = "lighter";
  const power = Math.sin(Math.PI * seconds / 3.4);
  const fire = ctx.createRadialGradient(0, 0, r * 0.85, 0, 0, r * 2.65);
  fire.addColorStop(0, "transparent");
  fire.addColorStop(0.15, color);
  fire.addColorStop(1, "transparent");
  ctx.fillStyle = fire;
  ctx.globalAlpha = power * 0.51;
  ctx.fillRect(-3 * r, -3 * r, 6 * r, 6 * r);
  for (let i = 0; i < 3; i++) {
    const u = (seconds - 0.17 * i) / 3;
    if (u <= 0 || u >= 1) continue;
    ctx.beginPath();
    ctx.arc(0, 0, r * (1 + 4.7 * u * u), 0, tau);
    const width = i === 0 ? 3.1 : 1.4;
    stroke(ctx, color, width * 4, (1 - u) * 0.11);
    stroke(ctx, color, width, (1 - u) * 0.83);
  }
  ctx.beginPath();
  for (let i = 0; i < 720; i += 4) {
    const u = (seconds - particles[i] * 0.75) / 2.65;
    if (u <= 0 || u >= 1) continue;
    const a = particles[i + 1] * tau;
    const dx = r * Math.cos(a), dy = r * Math.sin(a);
    const d = 1 + u * u * (0.65 + particles[i + 2] * 4.4);
    const end = d + (0.035 + particles[i + 3] * 0.24) * Math.sin(Math.PI * u);
    ctx.moveTo(dx * d, dy * d);
    ctx.lineTo(dx * end, dy * end);
  }
  stroke(ctx, color, 3.8, power * 0.14);
  stroke(ctx, color, 1.15, power * 0.91);
  ctx.restore();
}
