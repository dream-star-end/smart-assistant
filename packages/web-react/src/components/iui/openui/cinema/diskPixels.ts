import { diskNoise, ramps, type DiskJob, type Palette } from "./diskColor";

const { abs, atan2, exp, max, min, sin, sqrt } = Math;
const clamp = (value: number) => max(0, min(1, value));
const noise = diskNoise(65536);
function sample(x: number, y: number) {
  const i = Math.floor(x), j = Math.floor(y), a = x - i, b = y - j;
  const k = (i & 255) + 256 * (j & 255), l = ((i + 1) & 255) + 256 * (j & 255);
  return (noise[k] * (1 - a) + noise[l] * a) * (1 - b) +
    (noise[(k + 256) & 65535] * (1 - a) + noise[(l + 256) & 65535] * a) * b;
}

function lookup(palette: Palette) {
  const stops = [0, 0.09, 0.31, 0.72, 1.5, 3.3, 6.7];
  const colors = ramps[palette], values = new Uint8ClampedArray(2048 * 3);
  for (let i = 0, k = 0; i < 2048; i++) {
    const n = i / 300;
    while (k < 5 && n > stops[k + 1]) k++;
    const mix = clamp((n - stops[k]) / (stops[k + 1] - stops[k]));
    for (let c = 0; c < 3; c++) values[3 * i + c] = colors[k][c] * (1 - mix) + colors[k + 1][c] * mix;
  }
  return values;
}

// Stylized radial temperature, filament noise and approaching-side brightening;
// this is a material for an illustration, not a relativistic ray tracer.
function plasma(d: number, phi: number, x: number) {
  if (d < 1.17 || d > 4.9) return 0;
  const f = phi * 3.6 - d * 5.8, v = sample(d * 7, f);
  const o = d + (v - 0.5) * 0.078 + (sample(d * 29, f * 1.7) - 0.5) * 0.029;
  const hot = clamp((o - 1.21) * 5.1) * exp(-(o - 1.45) * 1.22) * clamp((4.9 - d) / 1.25);
  const texture = 0.27 + 0.53 * sample(o * 21, f) + 0.58 * sample(o * 91, f * 2.6) +
    0.5 * sample(o * 201, phi * 5) + 0.25 * sin(o * 206 + phi * 6);
  return hot * (1.03 - 0.71 * x / d) * (texture + 0.65 * v ** 3) * (1.2 + 2.05 * exp(-abs(d - 1.48) * 5.8));
}

// Worker-only hot path. At most 1920 × 1152 texels, even in a fullscreen
// high-DPI window. Inclination and lens warp are baked; roll is a cheap rotation.
export function diskPixels({ res, incline, lens, palette }: DiskJob) {
  if (!Number.isInteger(res) || res < 1 || res > 192 || !Number.isFinite(incline) ||
    incline < 4 || incline > 42 || !Number.isFinite(lens) || lens < 0 || lens > 1.2 ||
    !Object.hasOwn(ramps, palette)) throw new Error("Unsupported disk parameters");
  const lut = lookup(palette);
  const inc = sin(incline * Math.PI / 180), back = inc + lens * (0.92 - inc);
  const w = res * 10, h = res * 6, p = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) {
    const y = (j + 0.5) / res - 3, v = y / (y < 0 ? back : inc), vv = v * v;
    const haze = exp(-abs(y) * 4.6);
    for (let i = 0; i < w; i++) {
      const x = (i + 0.5) / res - 5, xx = x * x, r = sqrt(xx + y * y);
      if (r > 4.96) continue;
      const left = 1.08 - 0.54 * x / (r + 0.1), lo = abs(r - 1), d = sqrt(xx + vv);
      let energy = 0;
      if (r > 0.982) {
        const q = y < 0 ? lens * vv / (xx + vv + 0.0001) : 0;
        const warped = (d - 0.855 * q) / (1 - 0.75 * q);
        // Crossfade the non-periodic noise at atan2's branch cut. Otherwise
        // the strands jump along the left equator in a large, level view.
        const phi = atan2(v, x);
        let light = plasma(warped, phi, x);
        if (phi < -2.7) {
          const blend = clamp((-2.7 - phi) / (Math.PI - 2.7));
          light += (plasma(warped, phi + 2 * Math.PI, x) - light) * blend;
        }
        energy += light * (1.025 + 0.055 * Math.tanh(18 * y));
        energy += 0.32 * haze * clamp(1 - xx / 23.5) * left * (0.43 + sample(x * 4, y * 10));
        energy += left * (0.34 * exp(-lo * 6) + 1.9 * exp(-lo * 46) + 5.4 * exp(-lo * 174));
        if (y > 0) {
          const bottom = r - 0.995 - 0.09 * (y / r) * (0.85 + lens * 0.15);
          energy += lens * left * exp(-abs(bottom) * 63) * (0.85 + sample(atan2(y, x) * 6, 20));
        }
        if (y < 0 && lens > 0.25) energy += lens * 0.57 * left * exp(-abs(r - 1.046) * 75);
        energy += 0.018 * exp(-max(0, r - 1) * 1.6) * clamp((r - 0.99) * 90);
      }
      // The front band passes across the core, while the rear band is occulted.
      if (y > 0 && r < 1.05) {
        energy += plasma(d, atan2(v, x), x) * (1 - clamp((r - 0.982) * 70));
        energy += 0.16 * exp(-abs(y - inc * 1.48) * 14);
        if (r < 0.982) energy += 0.18 * exp(-abs(y - inc * 1.55) * 7);
      }
      const k = (i + j * w) * 4, b = min(2047, Math.round(energy * 300)) * 3;
      p[k] = lut[b];
      p[k + 1] = lut[b + 1];
      p[k + 2] = lut[b + 2];
      p[k + 3] = 255;
    }
  }
  return p;
}
