// Pure initial-state snapshot collector and entrypoints for OpenUI programs.
// Zero React, DOM, or CSS dependencies; reuses `localProgram` + `snapshotEval` + `snapshotMarkdown`.
import type { ASTNode } from "@openuidev/lang-core";
import { OPENUI_COMPONENTS } from "./componentNames";
import { localProgram } from "./program";
import {
  cleanPlainText,
  Evaluator,
  formatOpenUiValue,
  isCompVal,
  requireFinite,
  requireNumber,
  shareText,
  SnapshotEvalError,
  type CompVal,
  type EvalVal,
  type OpenUiSnapshot,
  type SnapshotBlock,
  type SnapshotParam,
  type SnapshotTone,
} from "./snapshotEval";
import { openUiSnapshotToMarkdown, sanitizeMarkdownText } from "./snapshotMarkdown";

export {
  formatOpenUiValue,
  openUiSnapshotToMarkdown,
  sanitizeMarkdownText,
  type OpenUiSnapshot,
  type SnapshotBlock,
  type SnapshotParam,
  type SnapshotTone,
};

const TONES = new Set<SnapshotTone>(["accent", "green", "amber", "red"]);
const MEDIA_LABELS: Record<string, string> = { image: "图片", video: "视频", audio: "音频" };
const LAB_MODE_LABELS: Record<string, string> = { canvas: "画布", three: "三维", cinema: "光影" };
const SCIENCE_MODE_LABELS: Record<string, string> = {
  line: "折线图",
  scatter: "散点图",
  error: "误差棒图",
  spectrum: "单边幅度谱",
  heatmap: "热力图",
  contour: "等高线图",
  surface: "三维曲面",
  vector: "三维向量场",
  orbit: "三维轨迹",
  wave: "正弦波模型",
  interference: "双缝干涉模型",
  array: "线阵方向图",
  vlbi: "VLBI 时延模型",
  linked: "联动分析",
  fit: "曲线拟合",
  signal: "信号分析",
  field: "场分布",
  large: "大数据视图",
  fft: "傅里叶频谱",
  psd: "功率谱密度",
  stft: "短时傅里叶变换",
  correlation: "相关分析",
  filter: "滤波分析",
  linear: "线性拟合",
  quadratic: "二次拟合",
  exponential: "指数拟合",
  cloud: "点云视图",
  waves: "波动场",
  dipole: "偶极场",
};

class SnapshotCollector {
  readonly params: SnapshotParam[] = [];
  readonly blocks: SnapshotBlock[] = [];
  private readonly seenParams = new Set<string>();

  constructor(private readonly ev: Evaluator) {}

  addParam(label: string, value: string): void {
    if (!label || !value) return;
    const key = `${label}\u0000${value}`;
    if (this.seenParams.has(key)) return;
    this.seenParams.add(key);
    this.params.push({ label, value });
  }

  visitVal(value: EvalVal, depth: number): void {
    if (depth > 24) throw new SnapshotEvalError("depth");
    if (Array.isArray(value)) {
      for (const item of value) this.visitVal(item, depth + 1);
      return;
    }
    if (!isCompVal(value)) return;
    this.visitComp(value, depth);
  }

  private evalArg(args: ASTNode[], index: number, depth: number): EvalVal | undefined {
    const ast = args[index];
    return ast ? this.ev.evalNode(ast, depth + 1) : undefined;
  }

  private visitComp(comp: CompVal, depth: number): void {
    const { name, rawArgs } = comp;
    if (this.visitLayout(name, rawArgs, depth)) return;
    if (this.visitCopy(name, rawArgs, depth)) return;
    if (this.visitReading(name, rawArgs, depth)) return;
    if (this.visitChart(name, rawArgs, depth)) return;
    if (this.visitExplorer(name, rawArgs, depth)) return;
    if (this.visitControl(name, rawArgs, depth)) return;
    if (this.visitVisual(name, rawArgs, depth)) return;
    // ResetButton is interactive-only and intentionally omitted.
  }

  private visitLayout(name: string, args: ASTNode[], depth: number): boolean {
    if (name === "Col" || name === "Row" || name === "Card" || name === "Grid") {
      const items = this.evalArg(args, 0, depth);
      if (items !== undefined) this.visitVal(items, depth + 1);
      return true;
    }
    if (name === "Experiment") {
      const controls = this.evalArg(args, 0, depth);
      const views = this.evalArg(args, 1, depth);
      if (controls !== undefined) this.visitVal(controls, depth + 1);
      if (views !== undefined) this.visitVal(views, depth + 1);
      return true;
    }
    if (name === "AdaptiveLayout") {
      const title = cleanPlainText(this.evalArg(args, 3, depth), 240);
      if (title) this.blocks.push({ kind: "title", text: title });
      const items = this.evalArg(args, 0, depth);
      if (items !== undefined) this.visitVal(items, depth + 1);
      return true;
    }
    return false;
  }

  private visitCopy(name: string, args: ASTNode[], depth: number): boolean {
    const kindMap: Record<string, "title" | "text" | "caption" | "badge"> = {
      Title: "title",
      Text: "text",
      Caption: "caption",
      Badge: "badge",
    };
    const kind = kindMap[name];
    if (!kind) return false;
    const text = cleanPlainText(this.evalArg(args, 0, depth), 240);
    if (text) this.blocks.push({ kind, text });
    return true;
  }

  private visitReading(name: string, args: ASTNode[], depth: number): boolean {
    if (name === "Outcome") {
      this.visitOutcome(args, depth);
      return true;
    }
    if (name === "Metric") {
      this.visitMetric(args, depth);
      return true;
    }
    if (name === "Meter" || name === "UnitGrid") {
      this.visitMeter(name, args, depth);
      return true;
    }
    return false;
  }

  private visitOutcome(args: ASTNode[], depth: number): void {
    const label = cleanPlainText(this.evalArg(args, 0, depth), 240);
    const rawVal = this.evalArg(args, 1, depth);
    const unit = cleanPlainText(this.evalArg(args, 2, depth), 24);
    const detail = cleanPlainText(this.evalArg(args, 3, depth), 240);
    const rawTone = this.evalArg(args, 4, depth);
    if (typeof rawVal !== "number" && typeof rawVal !== "string") return;
    const value = formatOpenUiValue(rawVal, unit);
    if (!label && value === "—") return;
    const tone = typeof rawTone === "string" && TONES.has(rawTone as SnapshotTone) ? (rawTone as SnapshotTone) : undefined;
    this.blocks.push({
      kind: "outcome",
      label: label || "结果",
      value,
      detail: value !== "—" && detail ? detail : undefined,
      tone,
    });
  }

  private visitMetric(args: ASTNode[], depth: number): void {
    const label = cleanPlainText(this.evalArg(args, 0, depth), 120);
    const rawVal = this.evalArg(args, 1, depth);
    const unit = cleanPlainText(this.evalArg(args, 2, depth), 24);
    const note = cleanPlainText(this.evalArg(args, 3, depth), 240);
    if (typeof rawVal !== "number" && typeof rawVal !== "string") return;
    const value = formatOpenUiValue(rawVal, unit);
    if (!label && value === "—") return;
    this.blocks.push({ kind: "metric", label: label || "指标", value, note: note || undefined });
  }

  private visitMeter(name: "Meter" | "UnitGrid", args: ASTNode[], depth: number): void {
    const label = cleanPlainText(this.evalArg(args, 0, depth), 120);
    const rawVal = this.evalArg(args, 1, depth);
    const rawMax = this.evalArg(args, 2, depth);
    const unit = cleanPlainText(this.evalArg(args, 3, depth), 24);
    if (typeof rawVal !== "number" || typeof rawMax !== "number") return;
    const val = requireFinite(rawVal);
    const max = requireFinite(rawMax);
    if (!isValidMeterBounds(name, val, max)) return;
    const reading = `${formatOpenUiValue(val, unit)} / ${formatOpenUiValue(max, unit)}`;
    const percent = Math.round((val / max) * 100);
    this.blocks.push({
      kind: "meter",
      label: label || (name === "UnitGrid" ? "计数" : "进度"),
      reading,
      percent: Number.isFinite(percent) ? percent : undefined,
      kindLabel: name === "UnitGrid" ? "units" : "progress",
    });
  }

  private visitChart(name: string, args: ASTNode[], depth: number): boolean {
    if (name === "Bars" || name === "Trend" || name === "Breakdown" || name === "DataView") {
      this.visitSeriesChart(name, args, depth);
      return true;
    }
    if (name === "CompareTrend") {
      this.visitCompareTrend(args, depth);
      return true;
    }
    return false;
  }

  private visitSeriesChart(
    name: "Bars" | "Trend" | "Breakdown" | "DataView",
    args: ASTNode[],
    depth: number,
  ): void {
    const title = cleanPlainText(this.evalArg(args, 0, depth), 120);
    const rawLabels = this.evalArg(args, 1, depth);
    const rawValues = this.evalArg(args, 2, depth);
    const unit = cleanPlainText(this.evalArg(args, 3, depth), 24);
    const intent = name === "DataView" ? this.evalArg(args, 4, depth) : undefined;
    if (!Array.isArray(rawLabels) || !Array.isArray(rawValues) || !rawValues.length) return;
    const nums = rawValues.map((v) => requireFinite(requireNumber(v)));
    const labels = rawLabels.map((l, idx) => cleanPlainText(l, 64) || String(idx + 1));

    if (name === "DataView") {
      this.pushDataView(title, labels, nums, unit, intent);
      return;
    }
    if (name === "Breakdown") {
      this.pushBreakdown(title, labels, nums, unit);
    } else if (name === "Trend") {
      this.pushSeries("trend", title, labels, nums, unit, 24);
    } else {
      this.pushSeries("bars", title, labels, nums, unit, 16);
    }
  }

  private pushDataView(
    title: string,
    labels: string[],
    nums: number[],
    unit: string,
    intent: EvalVal | undefined,
  ): void {
    if (labels.length !== nums.length) return;
    if (nums.length === 1) {
      this.blocks.push({
        kind: "metric",
        label: labels[0]!,
        value: formatOpenUiValue(nums[0]!, unit),
        note: title || undefined,
      });
      return;
    }
    if (intent === "time") {
      this.pushSeries("trend", title, labels, nums, unit, 24);
      return;
    }
    if (intent === "share" && nums.length <= 6 && nums.every((v) => v >= 0) && nums.some((v) => v > 0)) {
      this.pushBreakdown(title, labels, nums, unit);
      return;
    }
    this.pushSeries("bars", title, labels, nums, unit, 16);
  }

  private visitCompareTrend(args: ASTNode[], depth: number): void {
    const rawIdx = this.evalArg(args, 0, depth);
    const title = cleanPlainText(this.evalArg(args, 1, depth), 120);
    const rawLabels = this.evalArg(args, 2, depth);
    const first = cleanPlainText(this.evalArg(args, 3, depth), 64);
    const rawLeft = this.evalArg(args, 4, depth);
    const second = cleanPlainText(this.evalArg(args, 5, depth), 64);
    const rawRight = this.evalArg(args, 6, depth);
    const unit = cleanPlainText(this.evalArg(args, 7, depth), 24);
    const parsed = parseCompareTrendArgs(rawIdx, rawLabels, rawLeft, rawRight, first, second);
    if (!parsed) return;

    const leftNums = parsed.rawLeft.map((v) => requireFinite(requireNumber(v)));
    const rightNums = parsed.rawRight.map((v) => requireFinite(requireNumber(v)));
    const labels = parsed.rawLabels.map((l, idx) => cleanPlainText(l, 64) || String(idx + 1));
    const idx =
      Number.isInteger(parsed.rawIdx) && parsed.rawIdx >= 1 && parsed.rawIdx <= labels.length ? parsed.rawIdx - 1 : 0;
    const rows = labels.map((label, i) => ({
      label,
      first: formatOpenUiValue(leftNums[i]!, unit),
      second: formatOpenUiValue(rightNums[i]!, unit),
      active: i === idx,
    }));
    const active = rows[idx];
    this.blocks.push({
      kind: "compare",
      title: title || "趋势对比",
      first,
      second,
      activeLabel: active?.label,
      activeFirst: active?.first,
      activeSecond: active?.second,
      rows,
    });
  }

  private pushSeries(
    variant: "bars" | "trend",
    title: string,
    labels: string[],
    nums: number[],
    unit: string,
    cap: number,
  ): void {
    const count = Math.min(nums.length, cap);
    const rows = Array.from({ length: count }, (_, i) => ({
      label: labels[i] ?? String(i + 1),
      value: formatOpenUiValue(nums[i]!, unit),
    }));
    const note = nums.length > cap ? `共 ${nums.length} 项，仅展示前 ${cap} 项` : undefined;
    this.blocks.push({ kind: "series", variant, title: title || (variant === "trend" ? "趋势" : "对比"), rows, note });
  }

  private pushBreakdown(title: string, labels: string[], nums: number[], unit: string): void {
    const count = Math.min(Math.max(labels.length, nums.length), 16);
    const sum = nums.slice(0, count).reduce((acc, v) => acc + v, 0);
    const canShare =
      count > 0 &&
      count <= 6 &&
      labels.length === nums.length &&
      nums.every((v) => v >= 0) &&
      Number.isFinite(sum) &&
      sum > 0;
    const positiveCount = canShare ? nums.filter((v) => v > 0).length : 0;
    const rows = Array.from({ length: count }, (_, i) => {
      const val = nums[i];
      return {
        label: labels[i] ?? `分项 ${i + 1}`,
        value: val !== undefined ? formatOpenUiValue(val, unit) : "—",
        share: canShare && val !== undefined ? shareText(val, sum, positiveCount) : undefined,
      };
    });
    const note = nums.length > 16 ? `共 ${nums.length} 项，仅展示前 16 项` : undefined;
    this.blocks.push({ kind: "series", variant: "breakdown", title: title || "构成", rows, note });
  }

  private visitExplorer(name: string, args: ASTNode[], depth: number): boolean {
    if (name === "Walkthrough" || name === "Playback") {
      this.visitStepExplorer(name, args, depth);
      return true;
    }
    if (name === "Scenario") {
      this.visitScenario(args, depth);
      return true;
    }
    return false;
  }

  private visitStepExplorer(name: "Walkthrough" | "Playback", args: ASTNode[], depth: number): void {
    const rawStep = this.evalArg(args, 0, depth);
    const title = cleanPlainText(this.evalArg(args, 1, depth), 120);
    const rawLabels = this.evalArg(args, 2, depth);
    const rawDetails = this.evalArg(args, 3, depth);
    if (
      typeof rawStep !== "number" ||
      !Array.isArray(rawLabels) ||
      !Array.isArray(rawDetails) ||
      rawLabels.length < 2 ||
      rawLabels.length !== rawDetails.length
    ) {
      return;
    }
    const maxCount = name === "Walkthrough" ? 6 : 24;
    const total = Math.min(rawLabels.length, maxCount);
    const step = Number.isInteger(rawStep) ? Math.max(1, Math.min(total, rawStep)) : 1;
    const label = cleanPlainText(rawLabels[step - 1], 80) || `${name === "Playback" ? "帧" : "步骤"} ${step}`;
    const detail = cleanPlainText(rawDetails[step - 1], 360);
    this.blocks.push({
      kind: "step",
      variant: name === "Playback" ? "playback" : "walkthrough",
      title: title || (name === "Playback" ? "动态演示" : "过程解说"),
      step,
      total,
      label,
      detail: detail || undefined,
    });
  }

  private visitScenario(args: ASTNode[], depth: number): void {
    const rawIdx = this.evalArg(args, 0, depth);
    const title = cleanPlainText(this.evalArg(args, 1, depth), 120);
    const rawOptions = this.evalArg(args, 2, depth);
    const viewsAst = args[3] ? this.ev.resolveAst(args[3], depth + 1) : undefined;
    if (
      typeof rawIdx !== "number" ||
      !Array.isArray(rawOptions) ||
      viewsAst?.k !== "Arr" ||
      rawOptions.length < 2 ||
      rawOptions.length !== viewsAst.els.length
    ) {
      return;
    }
    const options = rawOptions.map((o, idx) => cleanPlainText(o, 80) || `方案 ${idx + 1}`);
    const index = Number.isInteger(rawIdx) && rawIdx >= 1 && rawIdx <= options.length ? rawIdx - 1 : 0;
    this.blocks.push({
      kind: "scenario",
      title: title || "方案对比",
      activeOption: options[index]!,
      options,
    });
    // Evaluate and include ONLY the active default scenario view.
    const activeView = this.ev.evalNode(viewsAst.els[index]!, depth + 1);
    this.visitVal(activeView, depth + 1);
  }

  private visitControl(name: string, args: ASTNode[], depth: number): boolean {
    if (name === "Slider" || name === "NumberInput") {
      this.visitNumericControl(args, depth);
      return true;
    }
    if (name === "Select" || name === "Segments") {
      this.visitChoiceControl(args, depth);
      return true;
    }
    if (name === "Toggle" || name === "Checkbox") {
      this.visitBooleanControl(name, args, depth);
      return true;
    }
    return false;
  }

  private visitNumericControl(args: ASTNode[], depth: number): void {
    const rawVal = this.evalArg(args, 0, depth);
    const label = cleanPlainText(this.evalArg(args, 1, depth), 120);
    const rawMin = this.evalArg(args, 2, depth);
    const rawMax = this.evalArg(args, 3, depth);
    const rawStep = this.evalArg(args, 4, depth);
    const unit = cleanPlainText(this.evalArg(args, 5, depth), 24);
    if (typeof rawVal !== "number" || typeof rawMin !== "number" || typeof rawMax !== "number") return;
    const val = requireFinite(rawVal);
    const min = requireFinite(rawMin);
    const max = requireFinite(rawMax);
    const step = rawStep !== undefined ? requireNumber(rawStep) : 1;
    if (step <= 0 || max <= min || val < min || val > max) return;
    this.addParam(label, formatOpenUiValue(val, unit));
  }

  private visitChoiceControl(args: ASTNode[], depth: number): void {
    const rawVal = this.evalArg(args, 0, depth);
    const label = cleanPlainText(this.evalArg(args, 1, depth), 120);
    const rawOptions = this.evalArg(args, 2, depth);
    if (typeof rawVal !== "string" || !Array.isArray(rawOptions) || !rawOptions.length) return;
    this.addParam(label, cleanPlainText(rawVal, 120));
  }

  private visitBooleanControl(name: "Toggle" | "Checkbox", args: ASTNode[], depth: number): void {
    const rawVal = this.evalArg(args, 0, depth);
    const label = cleanPlainText(this.evalArg(args, 1, depth), 120);
    if (typeof rawVal !== "boolean") return;
    this.addParam(label, name === "Toggle" ? (rawVal ? "开启" : "关闭") : rawVal ? "是" : "否");
  }

  private visitVisual(name: string, args: ASTNode[], depth: number): boolean {
    switch (name) {
      case "Diagram":
        this.visitDiagram(args, depth);
        return true;
      case "DragDiagram":
        this.visitDragDiagram(args, depth);
        return true;
      case "Scene3D":
        this.visitScene3D(args, depth);
        return true;
      case "Timeline":
        this.visitTimeline(args, depth);
        return true;
      case "MediaCanvas":
        this.visitMediaCanvas(args, depth);
        return true;
      case "VisualSheet":
      case "Lab":
      case "Cinema":
        this.visitStageVisual(name, args, depth);
        return true;
      case "Science":
      case "ScienceBoard":
        this.visitScience(name, args, depth);
        return true;
      default:
        return false;
    }
  }

  private visitDiagram(args: ASTNode[], depth: number): void {
    const title = cleanPlainText(this.evalArg(args, 0, depth), 120);
    const marks = this.evalArg(args, 1, depth);
    const note = cleanPlainText(this.evalArg(args, 2, depth), 240);
    const detail = note || extractDiagramLabels(marks) || "矢量图解（交互视图）";
    if (title) this.blocks.push({ kind: "visual", component: "Diagram", title, detail });
  }

  private visitDragDiagram(args: ASTNode[], depth: number): void {
    const x = requireNumber(this.evalArg(args, 0, depth) ?? Number.NaN);
    const y = requireNumber(this.evalArg(args, 1, depth) ?? Number.NaN);
    const title = cleanPlainText(this.evalArg(args, 2, depth), 120);
    this.evalArg(args, 3, depth); // validate marks expressions
    const note = cleanPlainText(this.evalArg(args, 4, depth), 240);
    const coord = `默认控制点 (${formatOpenUiValue(x)}, ${formatOpenUiValue(y)})`;
    if (title) this.blocks.push({ kind: "visual", component: "DragDiagram", title, detail: note ? `${note}；${coord}` : coord });
  }

  private visitScene3D(args: ASTNode[], depth: number): void {
    const yaw = requireNumber(this.evalArg(args, 0, depth) ?? Number.NaN);
    const pitch = requireNumber(this.evalArg(args, 1, depth) ?? Number.NaN);
    const title = cleanPlainText(this.evalArg(args, 2, depth), 120);
    this.evalArg(args, 3, depth); // validate shape expressions
    const note = cleanPlainText(this.evalArg(args, 4, depth), 240);
    const view = `三维模型示意（默认视角 ${formatOpenUiValue(yaw, "°")} / ${formatOpenUiValue(pitch, "°")}）`;
    if (title) this.blocks.push({ kind: "visual", component: "Scene3D", title, detail: note ? `${note}；${view}` : view });
  }

  private visitTimeline(args: ASTNode[], depth: number): void {
    const val = requireNumber(this.evalArg(args, 0, depth) ?? Number.NaN);
    const title = cleanPlainText(this.evalArg(args, 1, depth), 120);
    const from = requireNumber(this.evalArg(args, 2, depth) ?? Number.NaN);
    const to = requireNumber(this.evalArg(args, 3, depth) ?? Number.NaN);
    const unit = cleanPlainText(this.evalArg(args, 5, depth), 24);
    if (title && from < to) {
      const detail = `默认 ${formatOpenUiValue(val, unit)}（范围 ${formatOpenUiValue(from, unit)} ～ ${formatOpenUiValue(to, unit)}）`;
      this.blocks.push({ kind: "visual", component: "Timeline", title, detail });
    }
  }

  private visitMediaCanvas(args: ASTNode[], depth: number): void {
    const title = cleanPlainText(this.evalArg(args, 0, depth), 120);
    const items = this.evalArg(args, 1, depth);
    const parts: string[] = [];
    if (Array.isArray(items)) {
      for (const clip of items.slice(0, 6)) {
        if (!Array.isArray(clip)) continue;
        const kind = typeof clip[0] === "string" ? MEDIA_LABELS[clip[0]] ?? "媒体" : "媒体";
        const alt = cleanPlainText(clip[2], 60);
        if (alt) parts.push(`${kind}：${alt}`);
      }
    }
    if (title) {
      this.blocks.push({
        kind: "visual",
        component: "MediaCanvas",
        title,
        detail: parts.length ? parts.join("；") : "媒体画布（交互视图）",
      });
    }
  }

  private visitStageVisual(name: "VisualSheet" | "Lab" | "Cinema", args: ASTNode[], depth: number): void {
    const title = cleanPlainText(this.evalArg(args, 0, depth), 120);
    if (name === "VisualSheet") {
      if (title) this.blocks.push({ kind: "visual", component: name, title, detail: "静态版面画布（交互视图）" });
      return;
    }
    if (name === "Lab") {
      const mode = this.evalArg(args, 1, depth);
      this.evalArg(args, 3, depth); // validate numeric inputs
      const modeName = typeof mode === "string" ? LAB_MODE_LABELS[mode] ?? "交互" : "交互";
      if (title) this.blocks.push({ kind: "visual", component: name, title, detail: `${modeName}实验视图（交互视图）` });
      return;
    }
    this.evalArg(args, 1, depth); // validate layer expressions
    const note = cleanPlainText(this.evalArg(args, 3, depth), 240);
    if (title) this.blocks.push({ kind: "visual", component: name, title, detail: note || "光影动画视图（交互视图）" });
  }

  private visitScience(name: "Science" | "ScienceBoard", args: ASTNode[], depth: number): void {
    const title = cleanPlainText(this.evalArg(args, 0, depth), 120);
    const mode = this.evalArg(args, 1, depth);
    const rows = this.evalArg(args, 2, depth);
    const source = cleanPlainText(this.evalArg(args, 5, depth), 120);
    const modeLabel = typeof mode === "string" ? SCIENCE_MODE_LABELS[mode] ?? mode : "科学视图";
    const parts = [name === "ScienceBoard" ? `科研分析看板（${modeLabel}）` : `科学图表（${modeLabel}）`];
    if (Array.isArray(rows) && rows.length > 0) parts.push(`共 ${rows.length} 组数据`);
    if (source) parts.push(`来源：${source}`);
    if (title) this.blocks.push({ kind: "visual", component: name, title, detail: parts.join(" · ") });
  }
}

function isValidMeterBounds(name: "Meter" | "UnitGrid", val: number, max: number): boolean {
  if (name === "UnitGrid") {
    return Number.isInteger(max) && max >= 1 && max <= 100 && Number.isInteger(val) && val >= 0 && val <= max;
  }
  return max > 0;
}

function parseCompareTrendArgs(
  rawIdx: EvalVal | undefined,
  rawLabels: EvalVal | undefined,
  rawLeft: EvalVal | undefined,
  rawRight: EvalVal | undefined,
  first: string,
  second: string,
): { rawIdx: number; rawLabels: EvalVal[]; rawLeft: EvalVal[]; rawRight: EvalVal[] } | null {
  if (
    typeof rawIdx !== "number" ||
    !Array.isArray(rawLabels) ||
    !Array.isArray(rawLeft) ||
    !Array.isArray(rawRight) ||
    rawLabels.length < 2 ||
    rawLabels.length > 24 ||
    rawLeft.length !== rawLabels.length ||
    rawRight.length !== rawLabels.length ||
    !first ||
    !second ||
    first === second
  ) {
    return null;
  }
  return { rawIdx, rawLabels, rawLeft, rawRight };
}

function extractDiagramLabels(marks: EvalVal | undefined): string {
  if (!Array.isArray(marks)) return "";
  const labels: string[] = [];
  for (const mark of marks) {
    if (!Array.isArray(mark) || mark[0] !== "label") continue;
    const text = cleanPlainText(mark[3], 40);
    if (text && !labels.includes(text)) labels.push(text);
    if (labels.length >= 4) break;
  }
  return labels.length ? `图解标注：${labels.join("、")}` : "";
}

/**
 * Evaluate a closed OpenUI program at its default initial state into a pure static snapshot.
 * Returns `null` if invalid, over budget, non-finite / divide-by-zero, or yields no readable content.
 */
export function evaluateOpenUiSnapshot(raw: string): OpenUiSnapshot | null {
  if (!raw || !raw.trim()) return null;
  const compiled = localProgram(raw, false, OPENUI_COMPONENTS);
  if (compiled.kind !== "ready") return null;
  try {
    const evaluator = new Evaluator(compiled.frame);
    const rootStmt = compiled.frame.statements[0];
    if (!rootStmt || rootStmt.id !== "root") return null;
    const collector = new SnapshotCollector(evaluator);
    const rootVal = evaluator.evalNode(rootStmt.expression, 0);
    collector.visitVal(rootVal, 0);

    let title: string | undefined;
    const blocks = collector.blocks;
    const firstBlock = blocks[0];
    if (firstBlock?.kind === "title") {
      title = firstBlock.text;
      blocks.shift();
    }
    if (!title && collector.params.length === 0 && blocks.length === 0) return null;
    return { title, params: collector.params, blocks };
  } catch {
    return null;
  }
}

/** Compile & evaluate a closed OpenUI block into safe initial-state Markdown, or `null` to degrade. */
export function openUiCodeToMarkdown(raw: string): string | null {
  const snapshot = evaluateOpenUiSnapshot(raw);
  if (!snapshot) return null;
  const md = openUiSnapshotToMarkdown(snapshot).trim();
  return md || null;
}
