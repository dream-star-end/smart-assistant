// Radiance lookup, not application chrome. RGB coefficients from the standalone
// accretion illustration, dark to bright. All three ramps end at white heat.
export const ramps = {
  ember: [[0, 0, 0], [41, 16, 27], [111, 30, 14], [241, 85, 23], [255, 175, 85], [255, 233, 198], [255, 253, 250]],
  ice: [[0, 0, 0], [21, 22, 56], [35, 47, 137], [51, 126, 253], [99, 222, 255], [237, 250, 255], [255, 253, 250]],
  violet: [[0, 0, 0], [41, 14, 70], [99, 36, 149], [228, 66, 182], [255, 173, 239], [255, 239, 254], [255, 253, 250]],
} as const;
export type Palette = keyof typeof ramps;
export type DiskJob = { res: number; incline: number; lens: number; palette: Palette };

// Share the sampled material with the vector preview and shockwave, so their
// hues match the baked field even when no pixel worker is available.
export function tint(palette: Palette, level: number) {
  return "#" + ramps[palette][level].map(v => v.toString(16).padStart(2, "0")).join("");
}

export function diskNoise(count: number) {
  let seed = 810726;
  return Float32Array.from({ length: count }, () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
}
