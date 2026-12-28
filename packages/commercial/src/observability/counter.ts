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

/**
 * 隐式反馈误伤率活体指标(方案 b / 批E E7)。计数"先落 implicit(弱)down、随后被同一
 * (user, message) 显式评分覆盖"的事件 —— 用户主动纠正说明那条隐式 down 是误判(误伤)。
 * 单独 counter,不改表结构;误伤"率"在 Prometheus 侧对隐式产生量取比即可。
 */
export const implicitRatingOverridden = new Counter({
  name: "implicit_rating_overridden_by_explicit_total",
  help: "Implicit (weak) response ratings later overridden by an explicit rating on the same (user,message) — proxy for implicit-feedback false-positive rate",
  labelNames: [],
});

/** 隐式 down 被显式评分覆盖(误伤被用户纠正)时 +1。见 implicitRatingOverridden。 */
export function incrImplicitRatingOverridden(): void {
  implicitRatingOverridden.inc({});
}

/**
 * 合规相关:accounts/containers 的 audit 写入是 best-effort(非 tx),
 * 这条 counter 专门累计 "主操作成功但 audit 写失败" 的 case,运维 alert 可以挂。
 */
export const adminAuditWriteFailures = new Counter({
  name: "admin_audit_write_failures_total",
  help: "Failed admin_audit writes in best-effort (non-tx) paths",
  labelNames: ["action"],
});

export function incrAdminAuditWriteFailure(action: string): void {
  adminAuditWriteFailures.inc({ action });
}
