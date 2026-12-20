// Scalar-only, no property lookup from model strings, loops or callbacks.
export const localMath = {
  Sqrt: (v: number) => Math.sqrt(v),
  SinDeg: (v: number) => Math.sin((v % 360) * Math.PI / 180),
  CosDeg: (v: number) => Math.cos((v % 360) * Math.PI / 180),
};
