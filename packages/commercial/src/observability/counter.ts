/** In-process, label-bounded counters. No dependency on the admin scraper or its stores. */
function escLabel(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

export type LabelValues = Readonly<Record<string, string | number>>;

export interface SeriesDef {
  name: string;
  help: string;
  labelNames: readonly string[];
}

export class Counter {
  readonly def: SeriesDef;
  private readonly values = new Map<string, { labels: LabelValues; count: number }>();

  constructor(def: SeriesDef) {
    this.def = def;
  }

  inc(labels: LabelValues, delta = 1): void {
    const key = serializeLabels(this.def.labelNames, labels);
    const entry = this.values.get(key);
    if (entry) {
      entry.count += delta;
    } else {
      // 只保留白名单里的 label,多余字段丢弃;缺失字段补 ""
      const norm: Record<string, string | number> = {};
      for (const name of this.def.labelNames) norm[name] = labels[name] ?? "";
      this.values.set(key, { labels: norm, count: delta });
    }
  }

  reset(): void {
    this.values.clear();
  }

  render(out: string[]): void {
    out.push(`# HELP ${this.def.name} ${this.def.help}`);
    out.push(`# TYPE ${this.def.name} counter`);
    // 稳定输出:按 label key 字典序
    const keys = [...this.values.keys()].sort();
    for (const k of keys) {
      const v = this.values.get(k)!;
      out.push(`${this.def.name}${renderLabels(v.labels)} ${v.count}`);
    }
  }
}

export function serializeLabels(names: readonly string[], v: LabelValues): string {
  return names.map((n) => `${n}=${String(v[n] ?? "")}`).join("|");
}

export function renderLabels(v: LabelValues): string {
  const parts: string[] = [];
  for (const [k, val] of Object.entries(v)) {
    parts.push(`${k}="${escLabel(String(val))}"`);
  }
  return parts.length ? `{${parts.join(",")}}` : "";
}

export const liveUnitCheckpointEvents = new Counter({
  name: "live_unit_checkpoint_events_total",
  help: "Live unit checkpoint flush outcomes and degraded circuit-breaker trips",
  labelNames: ["outcome"],
});
