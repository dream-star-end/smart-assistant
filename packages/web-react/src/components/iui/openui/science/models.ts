import type { Data, Mode } from "./types";
import { spectrum } from "./spectrum";

export type Param = { name: string; unit: string; min: number; max: number; step: number; value: number };

export function params(mode: Mode): Param[] {
  switch (mode) {
    case "wave": return [
      { name: "频率", unit: "Hz", min: 1, max: 40, step: 0.1, value: 5 },
      { name: "振幅", unit: "", min: 0, max: 5, step: 0.1, value: 1 },
      { name: "初相", unit: "°", min: -180, max: 180, step: 1, value: 0 },
    ];
    case "interference": return [
      { name: "波长", unit: "nm", min: 400, max: 800, step: 1, value: 550 },
      { name: "缝间距", unit: "mm", min: 0.05, max: 0.5, step: 0.01, value: 0.2 },
      { name: "屏距", unit: "m", min: 0.5, max: 3, step: 0.1, value: 1 },
    ];
    case "array": return [
      { name: "阵元数", unit: "", min: 2, max: 32, step: 1, value: 8 },
      { name: "阵元间距", unit: "λ", min: 0.1, max: 1.5, step: 0.05, value: 0.5 },
      { name: "主瓣指向", unit: "°", min: -60, max: 60, step: 1, value: 20 },
    ];
    case "vlbi": return [
      { name: "基线长度", unit: "km", min: 100, max: 8000, step: 100, value: 1000 },
      { name: "基线与源方向夹角", unit: "°", min: 0, max: 90, step: 1, value: 60 },
    ];
    default: return [];
  }
}

const rad = Math.PI / 180;
const fmt = (n: number) => Number(n.toPrecision(6));

function curve(rows: number[][], xLabel: string, yLabel: string, formula: string, reading: string) {
  return { data: { columns: [xLabel, yLabel], rows }, xLabel, yLabel, formula, reading };
}

function wave(f: number, amplitude: number, phase: number) {
  const rows = Array.from({ length: 1025 }, (_, i) => {
    const t = i / 1024;
    return [t, amplitude * Math.sin(2 * Math.PI * f * t + phase * rad)];
  });
  return curve(rows, "时间 (s)", "瞬时值", "正弦波 y = A sin(2πft + φ)，相位由度换算为弧度。",
    `周期 ${fmt(1000 / f)} ms · 峰峰值 ${fmt(2 * amplitude)} · 整周期有效值 ${fmt(amplitude / Math.SQRT2)}`);
}

function interference(wavelength: number, spacing: number, distance: number) {
  // Convert nm and m to the same mm unit as x and the slit spacing.
  const lambda = wavelength * 1e-6, length = distance * 1000;
  const rows = Array.from({ length: 2001 }, (_, i) => {
    const x = (i - 1000) / 100;
    const sinTheta = x / Math.hypot(x, length);
    return [x, Math.cos(Math.PI * spacing * sinTheta / lambda) ** 2];
  });
  const first = length * lambda / Math.sqrt(spacing ** 2 - lambda ** 2);
  return curve(rows, "屏上位置 (mm)", "归一化光强",
    "等强相干窄双缝远场，不计单缝包络。I/I₀ = cos²(πd sinθ/λ)，tanθ = x/L。",
    `中心到一级亮纹 ${fmt(first)} mm${first > 10 ? "（超出绘图区）" : ""}`);
}

function pattern(count: number, spacing: number, steer: number) {
  if (!Number.isInteger(count)) throw new Error("阵元数必须是整数。");
  const direction = Math.sin(steer * rad);
  const rows = Array.from({ length: 1801 }, (_, i) => {
    const theta = (i - 900) / 10;
    const q = spacing * (Math.sin(theta * rad) - direction);
    // Normalized power is periodic in q. Reduce it before evaluating the
    // removable singularities at the steering direction and grating lobes.
    const x = Math.PI * (q - Math.round(q));
    const power = Math.abs(x) < 1e-12 ? 1 : (Math.sin(count * x) / (count * Math.sin(x))) ** 2;
    return [theta, power];
  });
  const aliases = spacing * (1 + Math.abs(direction)) >= 1 - 1e-12;
  return curve(rows, "相对阵列法线的角度 (°)", "归一化功率",
    "均匀加权线阵，各向同性阵元。P = [sin(Nπq)/(N sin(πq))]²，q = (d/λ)(sinθ − sinθ₀)。",
    `孔径 ${fmt((count - 1) * spacing)} λ · 指向 ${steer}° · 可见区${aliases ? "有" : "无"}栅瓣（含端射方向）`);
}

function vlbi(baseline: number, angle: number) {
  const delay = (theta: number) => theta === 90 ? 0 : baseline * Math.cos(theta * rad) * 1e6 / 299792.458;
  const projected = baseline * Math.sin(angle * rad);
  const rows = Array.from({ length: 181 }, (_, i) => [i / 2, delay(i / 2)]);
  return curve(rows, "基线与射电源方向夹角 (°)", "几何时延绝对值 (μs)",
    "理想远场平面波。|τ| = B |cosθ|/c，投影基线 B⊥ = B sinθ；c = 299792.458 km/s。",
    `夹角 ${angle}° · 时延 ${delay(angle).toFixed(2)} μs · 投影基线 ${projected.toFixed(2)} km`);
}

export function compute(mode: Mode, values: number[], input?: Data) {
  const spec = params(mode);
  if (!Array.isArray(values) || values.length > spec.length) throw new Error("请检查实验参数数量。");
  const [a, b, c] = spec.map((p, i) => {
    const value = i < values.length ? values[i] : p.value;
    if (!Number.isFinite(value) || value < p.min || value > p.max) {
      throw new Error(`${p.name}必须在 ${p.min}–${p.max} ${p.unit} 之间。`);
    }
    return value;
  });
  switch (mode) {
    case "wave": return wave(a, b, c);
    case "interference": return interference(a, b, c);
    case "array": return pattern(a, b, c);
    case "vlbi": return vlbi(a, b);
    case "spectrum": return spectrum(input);
    default: throw new Error("此图应直接使用输入数据。");
  }
}
