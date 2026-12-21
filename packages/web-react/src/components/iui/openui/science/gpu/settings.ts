export const models = { input: "当前表格", wave: "双源平面波", dipole: "静电偶极子" };
export const geometry = { auto: "匹配输入", surface: "网格曲面", points: "点云", orbit: "按行连线", vector: "三维向量" };
export const scales = { viridis: "紫绿", diverging: "冷暖", heat: "热度" };
export type GPUSettings = {
  model: keyof typeof models;
  shape: keyof typeof geometry;
  scale: keyof typeof scales;
  yaw: number; pitch: number; zoom: number; opacity: number;
  slice: number; clip: boolean;
  cycle: number; angle: number; height: number;
};

export const gpuDefaults: GPUSettings = {
  model: "input", shape: "auto", scale: "viridis",
  yaw: 32, pitch: 32, zoom: 1, opacity: 1,
  slice: 50, clip: false, cycle: 0, angle: 60, height: 0.4,
};

export function readGPU(v: unknown): GPUSettings {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("三维场参数无效");
  const o = v as Record<string, unknown>;
  const choice = <K extends string>(k: string, values: Record<K, string>): K => {
    const value = o[k];
    if (typeof value !== "string" || !Object.hasOwn(values, value)) throw new Error("场景选项无效");
    return value as K;
  };
  function number(k: string, min: number, max: number, step = 1) {
    const n = o[k];
    if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max ||
        (step > 0 && Math.abs((n - min) / step - Math.round((n - min) / step)) > 1e-6)) throw new Error("三维参数超出范围");
    return n;
  }
  if (Object.keys(o).some(k => !Object.hasOwn(gpuDefaults, k)) ||
    Object.keys(gpuDefaults).some(k => !Object.hasOwn(o, k)) ||
    typeof o.clip !== "boolean") throw new Error("请检查三维实验参数");
  return {
    model: choice("model", models), shape: choice("shape", geometry), scale: choice("scale", scales),
    yaw: number("yaw", -180, 180, 0), pitch: number("pitch", -80, 80, 0),
    zoom: number("zoom", 0.6, 2.5, 0), opacity: number("opacity", 0.1, 1, 0.05),
    slice: number("slice", 0, 100), clip: o.clip, cycle: number("cycle", 0, 360),
    angle: number("angle", 0, 180), height: number("height", 0.1, 2, 0.05),
  };
}
