/** 模型常写的只读展示结构。仅整理无歧义的输入，仍由各组件校验、限长和限项。 */
import { arr, num, str } from "./schemaValues";

type Raw = Record<string, unknown>;

export function comparisonInput(raw: Raw) {
  const listed = raw.items ?? raw.options;
  if (listed != null) return { entries: arr(listed), paired: false };
  // 不能把对比矩阵的表头当作方案，也不能因一侧畸形只展示另一侧。
  if (raw.left != null || raw.right != null) return { entries: [raw.left, raw.right], paired: true };
  return { entries: raw.rows == null ? arr(raw.columns) : [], paired: true };
}

export function chartInput(raw: Raw) {
  const labels = raw.labels ?? raw.categories ?? raw.x;
  const single = (values: unknown) => [{ name: str(raw.title) ?? "数值", values }];
  if (Array.isArray(raw.series)) {
    const flat = raw.series.length > 0 && raw.series.every((n) => n === null || num(n) !== undefined);
    return { labels, series: flat ? single(raw.series) : raw.series };
  }
  const values = raw.values ?? raw.data;
  if (!Array.isArray(values)) return { labels, series: [] };
  // 自带标签的数据点必须逐个配对，不能单独过滤标签导致数值错位。
  if (labels == null && values.length && values.every(isLabeledPoint)) {
    return { labels: values.map((v) => v.label ?? v.name), series: single(values.map((v) => v.value)) };
  }
  return { labels, series: single(values) };
}

function isLabeledPoint(point: unknown): point is Raw {
  if (!point || typeof point !== "object" || Array.isArray(point)) return false;
  const p = point as Raw;
  return !!str(p.label ?? p.name) && (p.value === null || num(p.value) !== undefined);
}

export function progressInput(item: Raw) {
  const target = item.max ?? item.target ?? item.total;
  const max = num(target);
  const unit = str(item.unit, 16);
  const percent = typeof item.value === "string" && /^([+-]?(?:\d+\.?\d*|\.\d+))\s*[%％]$/.exec(item.value.trim());
  if (percent && (target == null || max === 100) && (!unit || unit === "%" || unit === "％")) {
    return { value: num(percent[1]), max: 100, unit: "%" };
  }
  return { value: num(item.value), max: max !== undefined && max > 0 ? max : 100, unit };
}

export function keyValueEntries(src: unknown) {
  const entries: { label: string; value: string }[] = [];
  const add = (key: unknown, val: unknown) => {
    const label = str(key, 80);
    const value = typeof val === "boolean" ? (val ? "是" : "否") : str(val, 600);
    if (label && value) entries.push({ label, value });
  };
  if (Array.isArray(src)) {
    for (const item of src) {
      if (Array.isArray(item)) {
        if (item.length === 2) add(item[0], item[1]);
      } else if (item && typeof item === "object") {
        add(item.label ?? item.key ?? item.name, item.value);
      }
    }
  } else if (src && typeof src === "object") {
    for (const [key, val] of Object.entries(src)) add(key, val);
  }
  return entries;
}
