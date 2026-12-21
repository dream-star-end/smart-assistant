import { analyze, type Method, type Result } from "../analysis";
import { draw } from "../edition/draw";
import { baseStyle, type Style } from "../edition/style";
import { plot } from "../plots";
import { ink, muted, paper, type Data, type Figure, type Mark, type Point } from "../types";
import { text } from "../plotAxes";
import { methods, units, type State } from "./state";

export const signal = (m: Method) => ["fft","psd","stft","correlation","filter"].includes(m);
export const label = (n: number) => Number(n.toPrecision(6)).toString();
export const message = (e: unknown) => e instanceof Error && /[\u4e00-\u9fff]/.test(e.message) ?
  e.message.slice(0, 150) : "请检查数值、文件或参数。";

export type Panel = { marks: Mark[]; data: Data; title: string; xs: number[] };
export function raw(s: State, data: Data) {
  const { session, series } = s;
  const y = data.columns[series];
  const cols = session.mode === "error" ? 3 : Math.min(4, data.columns.length);
  const table = data.columns.length > 4 ? {
    columns: [data.columns[0], y], rows: data.rows.map(r => [r[0], r[series]]),
  } : data;
  const title = session.source.startsWith("合成示例") ? "示例 · " + session.title : session.title;
  const fig: Figure = { data: table, title, xLabel: session.labels[0] || table.columns[0],
    yLabel: session.labels[1] || (cols === 2 || session.mode === "error" ? y : "数值"), zLabel: "" };
  return fig;
}

export function segmentData(s: State, data: Data, forTime: boolean) {
  const other = s.method === "correlation" && data.columns.length > 2 && s.session.mode !== "error"
    ? (s.series === 1 ? 2 : 1) : 0;
  const { series, unit } = s;
  const factor = forTime ? units[unit] : 1;
  const cols = [forTime ? "时间 (s)" : s.session.labels[0] || data.columns[0], data.columns[series]];
  if (other) cols.push(data.columns[other]);
  return { columns: cols, rows: data.rows.slice(s.first, s.last + 1).map(row =>
    other ? [row[0] * factor, row[series], row[other]] : [row[0] * factor, row[series]]) };
}

export function calculate(s: State, data: Data) {
  const series = segmentData(s, data, signal(s.method));
  return analyze(s.method, series, s.options);
}

export function mainPanel(s: State, fig: Figure, zoom: boolean): Panel {
  const { style, first, last, cursor } = s;
  const { rows, columns } = fig.data;
  const ordered = rows.every((r,i) => i === 0 || r[0] > rows[i-1][0]);
  const region: [number, number] | undefined = zoom || !ordered || (first === 0 && last === rows.length - 1)
    ? undefined : [rows[first][0], rows[last][0]].sort((a,b) => a-b) as [number, number];
  const current = zoom ? { ...fig, data: { columns, rows: rows.slice(first, last + 1) } } : fig;
  const mode = s.session.mode === "error" ? "error" : s.session.mode === "scatter" ? "scatter" : "line";
  const result = draw(current, mode, style, { cursor: rows[cursor][0], cursorRow: zoom ? cursor-first : cursor, region });
  return { ...result, data: current.data, title: style.title || fig.title };
}
function appearance(s: Style): Style {
  const { font, size, palette, grid, dash, lineWidth, dots, legend, layout } = s;
  return { ...baseStyle, font, size, palette, grid, dash, lineWidth, dots, legend, layout };
}

export function otherPanels(s: State, data: Data, result: Result): Panel[] {
  const style = appearance(s.style);
  const window = segmentData(s, data, false);
  const index = s.cursor - s.first;
  const panel = (title: string, d: Data, xl: string, yl: string, residual = false): Panel => {
    const fig = { title, data: d, xLabel: xl, yLabel: yl, zLabel: result.zLabel ?? "" };
    const mode = d === result.data ? result.mode : "line";
    if (mode === "heatmap") return { marks: plot(mode, fig), data: d, title, xs: [] };
    const same = d === window || residual || !signal(s.method) || s.method === "filter";
    // Regression lines are sorted by x; retain the actual row for repeated x in scans.
    const cursorRow = !same ? undefined : d === result.data && result.sourceRows ? result.sourceRows.indexOf(index) : index;
    return { ...draw(fig, mode, style, { cursorRow, observations: d === result.data && !!result.residuals, band: d === result.data ? result.band : undefined }), data: d, title };
  };
  const panels = [panel("选区 · " + data.columns[s.series], window, window.columns[0], window.columns[1]),
    panel(methods[s.method], result.data, result.xLabel, result.yLabel)];
  if (result.residuals) panels.push(panel("拟合残差", result.residuals, result.residuals.columns[0], "残差", true));
  return panels;
}

// Keep the selection and results, not a transient cursor that could look like data.
export const printed = (panel: Panel) => panel.marks.filter(m => !m.cursorOnly);

// A compact vector plate for side-by-side publication. Data curves are not
// rasterized; unsupported high-density compositions must fail, not drop points.
export function compose(panels: Panel[], state?: State): Mark[] {
  if (!panels.length || panels.length > 4) throw new Error("需要 1–4 幅图。");
  const parts = panels.flatMap((panel, i) => {
    const x = i % 2 * 450, y = Math.floor(i / 2) * 270;
    return printed(panel).map((m): Mark => {
      if (m.kind === "path") return { ...m, width: (m.width ?? 1) / 2,
        points: m.points.map(([u,v]):Point => [u / 2 + x,v / 2 + y]) };
      const at = { x: m.x / 2 + x, y: m.y / 2 + y };
      if (m.kind === "text") return { ...m, ...at, size: m.size / 2 };
      if (m.kind === "circle") return { ...m, ...at, r: m.r / 2 };
      return { ...m, ...at, w: m.w / 2, h: m.h / 2 };
    });
  });
  if (parts.length && panels.length === 3 && state) {
    // The fourth cell is an explicit method note, never a fabricated series.
    const { options, method, session, first, last } = state;
    const values = [
      methods[method] + " · 行 " + (first+1) + "–" + (last+1),
      "样本数 " + (last-first+1) + " · 第 " + (state.series+1) + " 列",
      signal(method) ? "时间单位 " + state.unit + (options.detrend ? " · 去均值" : " · 保留均值") : "",
      ["fft","psd","stft"].includes(method) ? "窗函数 " + options.window : "",
      method === "filter" ? "滤波 " + options.filter + " · " + options.cutoff + (options.filter === "band" ? "–" + options.high : "") + " × Nyquist" : "",
      session.source.length > 36 ? session.source.slice(0,35) + "…" : session.source,
    ].filter(Boolean);
    parts.push({ kind:"rect", x:450, y:270, w:450, h:270, fill:paper });
    values.forEach((v,j) => parts.push(text(490,329+j*32,v,j ? 13 : 17,365,"start",j ? muted : ink)));
  }
  return parts;
}
