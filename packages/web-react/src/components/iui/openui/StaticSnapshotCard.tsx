import { memo, useMemo } from "react";
import { evaluateOpenUiSnapshot, type OpenUiSnapshot, type SnapshotBlock, type SnapshotTone } from "./snapshot";

const OUTCOME_TONE_CLASS: Record<SnapshotTone, { box: string; value: string }> = {
  accent: { box: "border-accent/25 bg-accent-soft/60", value: "text-accent-strong" },
  green: { box: "border-success/25 bg-success-soft/60", value: "text-success" },
  amber: { box: "border-warning/25 bg-warning-soft/60", value: "text-warning" },
  red: { box: "border-danger/25 bg-danger-soft/60", value: "text-danger" },
};

type Keyed<T> = { key: string; item: T };

function withKeys<T>(items: readonly T[], baseOf: (item: T) => string): Keyed<T>[] {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const base = baseOf(item);
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    return { key: `${base}:${n}`, item };
  });
}

type BlockGroup =
  | { key: string; kind: "metrics"; items: Keyed<Extract<SnapshotBlock, { kind: "metric" }>>[] }
  | { key: string; kind: "single"; block: SnapshotBlock };

function blockKeyBase(block: SnapshotBlock): string {
  switch (block.kind) {
    case "title":
    case "text":
    case "caption":
    case "badge":
      return `${block.kind}:${block.text}`;
    case "outcome":
    case "metric":
    case "meter":
      return `${block.kind}:${block.label}`;
    case "series":
    case "compare":
    case "step":
    case "scenario":
    case "visual":
      return `${block.kind}:${block.title}`;
  }
}

function groupBlocks(blocks: SnapshotBlock[]): BlockGroup[] {
  const raw: Array<
    | { kind: "metrics"; items: Extract<SnapshotBlock, { kind: "metric" }>[] }
    | { kind: "single"; block: SnapshotBlock }
  > = [];
  for (const block of blocks) {
    if (block.kind === "metric") {
      const prev = raw[raw.length - 1];
      if (prev?.kind === "metrics") prev.items.push(block);
      else raw.push({ kind: "metrics", items: [block] });
    } else {
      raw.push({ kind: "single", block });
    }
  }
  const counts = new Map<string, number>();
  return raw.map((group) => {
    const base =
      group.kind === "metrics"
        ? `metrics:${group.items.map((m) => m.label).join("|")}`
        : blockKeyBase(group.block);
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    if (group.kind === "metrics") {
      return {
        key: `${base}:${n}`,
        kind: "metrics",
        items: withKeys(group.items, (m) => `${m.label}:${m.value}`),
      };
    }
    return { key: `${base}:${n}`, kind: "single", block: group.block };
  });
}

function StaticOutcomeBlock({ block }: { block: Extract<SnapshotBlock, { kind: "outcome" }> }) {
  const style = OUTCOME_TONE_CLASS[block.tone ?? "accent"];
  return (
    <div className={`grid min-w-0 gap-1 rounded-lg border px-3 py-2.5 ${style.box}`} data-oui-static-outcome="">
      <span className="text-meta font-medium text-muted">{block.label}</span>
      <strong className={`text-title font-semibold tabular-nums ${style.value}`}>{block.value}</strong>
      {block.detail && <span className="text-meta text-muted">{block.detail}</span>}
    </div>
  );
}

function StaticMetricBlock({ block }: { block: Extract<SnapshotBlock, { kind: "metric" }> }) {
  return (
    <div className="grid min-w-0 content-start gap-0.5 rounded-lg border border-border/70 bg-fg/[0.025] px-3 py-2">
      <span className="text-meta text-muted">{block.label}</span>
      <span className="text-title font-semibold tabular-nums text-fg">{block.value}</span>
      {block.note && <span className="text-caption text-muted">{block.note}</span>}
    </div>
  );
}

function StaticMeterBlock({ block }: { block: Extract<SnapshotBlock, { kind: "meter" }> }) {
  const barPct = block.percent !== undefined ? Math.max(0, Math.min(100, block.percent)) : undefined;
  return (
    <div className="grid min-w-0 gap-1.5 rounded-lg border border-border/70 bg-fg/[0.025] px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-meta">
        <span className="font-medium text-fg">{block.label}</span>
        <span className="tabular-nums text-muted">
          {block.reading}
          {block.percent !== undefined ? `（${block.percent}%）` : ""}
        </span>
      </div>
      {barPct !== undefined && (
        <div className="h-2 overflow-hidden rounded-full bg-border" aria-hidden="true">
          <div
            className={`h-full rounded-full ${block.percent! > 100 ? "bg-warning" : "bg-accent"}`}
            style={{ width: `${barPct}%` }}
          />
        </div>
      )}
    </div>
  );
}

function StaticSeriesBlock({ block }: { block: Extract<SnapshotBlock, { kind: "series" }> }) {
  const hasShare = block.variant === "breakdown" && block.rows.some((r) => r.share !== undefined);
  const labelCol = block.variant === "trend" ? "节点" : block.variant === "breakdown" ? "分项" : "项目";
  return (
    <div className="grid min-w-0 gap-1.5">
      {block.title && <div className="text-section font-semibold text-fg">{block.title}</div>}
      <div className="overflow-x-auto rounded-lg border border-border/70">
        <table className="w-full border-collapse text-meta">
          <thead>
            <tr className="border-b border-border bg-fg/[0.025] text-caption text-muted">
              <th className="px-3 py-1.5 text-left font-medium">{labelCol}</th>
              <th className="px-3 py-1.5 text-right font-medium">数值</th>
              {hasShare && <th className="px-3 py-1.5 text-right font-medium">占比</th>}
            </tr>
          </thead>
          <tbody>
            {withKeys(block.rows, (r) => `${r.label}:${r.value}`).map(({ key, item: row }) => (
              <tr key={key} className="border-b border-border/50 last:border-b-0">
                <td className="px-3 py-1.5 text-fg">{row.label}</td>
                <td className="px-3 py-1.5 text-right font-medium tabular-nums text-fg">{row.value}</td>
                {hasShare && <td className="px-3 py-1.5 text-right tabular-nums text-muted">{row.share ?? "—"}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {block.note && <span className="text-caption text-muted">{block.note}</span>}
    </div>
  );
}

function StaticCompareBlock({ block }: { block: Extract<SnapshotBlock, { kind: "compare" }> }) {
  return (
    <div className="grid min-w-0 gap-1.5">
      {block.title && <div className="text-section font-semibold text-fg">{block.title}</div>}
      {block.activeLabel && block.activeFirst && block.activeSecond && (
        <div className="text-meta text-muted">
          默认节点（{block.activeLabel}）：<span className="font-medium text-fg">{block.first} {block.activeFirst}</span>；
          <span className="font-medium text-fg"> {block.second} {block.activeSecond}</span>
        </div>
      )}
      <div className="overflow-x-auto rounded-lg border border-border/70">
        <table className="w-full border-collapse text-meta">
          <thead>
            <tr className="border-b border-border bg-fg/[0.025] text-caption text-muted">
              <th className="px-3 py-1.5 text-left font-medium">节点</th>
              <th className="px-3 py-1.5 text-right font-medium">{block.first}</th>
              <th className="px-3 py-1.5 text-right font-medium">{block.second}</th>
            </tr>
          </thead>
          <tbody>
            {withKeys(block.rows, (r) => `${r.label}:${r.first}:${r.second}`).map(({ key, item: row }) => (
              <tr
                key={key}
                className={`border-b border-border/50 last:border-b-0 ${row.active ? "bg-accent-soft/45 font-medium" : ""}`}
              >
                <td className="px-3 py-1.5 text-fg">{row.label}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-fg">{row.first}</td>
                <td className="px-3 py-1.5 text-right tabular-nums text-fg">{row.second}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function StaticStepBlock({ block }: { block: Extract<SnapshotBlock, { kind: "step" }> }) {
  return (
    <div className="grid min-w-0 gap-1 rounded-lg border border-border/70 bg-fg/[0.025] px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-section font-semibold text-fg">{block.title}</span>
        <span className="font-mono text-caption tabular-nums text-muted">
          默认第 {block.step}/{block.total} 步
        </span>
      </div>
      <div className="text-meta font-medium text-accent-strong">{block.label}</div>
      {block.detail && <p className="m-0 text-meta text-muted">{block.detail}</p>}
    </div>
  );
}

function StaticScenarioBlock({ block }: { block: Extract<SnapshotBlock, { kind: "scenario" }> }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/70 pb-1.5">
      <span className="text-section font-semibold text-fg">{block.title}</span>
      <span className="text-meta text-muted">
        默认方案：<span className="font-medium text-accent-strong">{block.activeOption}</span>
        <span className="text-caption">（可选：{block.options.join(" / ")}）</span>
      </span>
    </div>
  );
}

function StaticVisualBlock({ block }: { block: Extract<SnapshotBlock, { kind: "visual" }> }) {
  return (
    <div className="grid min-w-0 gap-0.5 rounded-lg border border-border/70 bg-fg/[0.025] px-3 py-2">
      <span className="text-meta font-medium text-fg">{block.title}</span>
      {block.detail && <span className="text-caption text-muted">{block.detail}</span>}
    </div>
  );
}

function StaticBlock({ block }: { block: SnapshotBlock }) {
  switch (block.kind) {
    case "title":
      return <div className="text-section font-semibold text-fg">{block.text}</div>;
    case "badge":
      return (
        <span className="inline-flex w-fit items-center rounded-full bg-accent-soft px-2.5 py-0.5 text-caption font-medium text-accent-strong">
          {block.text}
        </span>
      );
    case "text":
      return <p className="m-0 text-body text-fg">{block.text}</p>;
    case "caption":
      return <p className="m-0 text-meta text-muted">{block.text}</p>;
    case "outcome":
      return <StaticOutcomeBlock block={block} />;
    case "metric":
      return <StaticMetricBlock block={block} />;
    case "meter":
      return <StaticMeterBlock block={block} />;
    case "series":
      return <StaticSeriesBlock block={block} />;
    case "compare":
      return <StaticCompareBlock block={block} />;
    case "step":
      return <StaticStepBlock block={block} />;
    case "scenario":
      return <StaticScenarioBlock block={block} />;
    case "visual":
      return <StaticVisualBlock block={block} />;
  }
}

export function StaticSnapshotView({ snapshot }: { snapshot: OpenUiSnapshot }) {
  const groups = useMemo(() => groupBlocks(snapshot.blocks), [snapshot.blocks]);
  return (
    <section
      className="oc-surface-card my-3 grid min-w-0 max-w-full gap-3 rounded-xl border border-border bg-surface p-4 text-body text-fg wrap-anywhere"
      data-iui="openui-readonly"
      data-openui-snapshot="static"
      aria-label={snapshot.title ? `${snapshot.title}（默认参数静态视图）` : "默认参数静态视图"}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        {snapshot.title ? (
          <div className="min-w-0 text-title font-semibold text-fg">{snapshot.title}</div>
        ) : (
          <span className="sr-only">静态快照</span>
        )}
        <span className="inline-flex shrink-0 items-center rounded-full border border-border bg-accent-soft px-2.5 py-0.5 text-caption font-medium text-accent-strong">
          默认参数静态视图
        </span>
      </header>

      {snapshot.params.length > 0 && (
        <div
          className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-lg border border-border/70 bg-fg/[0.025] px-3 py-2 text-meta text-muted"
          data-oui-static-params=""
        >
          <span className="font-medium text-fg">默认参数：</span>
          {withKeys(snapshot.params, (p) => `${p.label}:${p.value}`).map(({ key, item: param }) => (
            <span key={key} className="inline-flex items-baseline gap-1">
              <span>{param.label}</span>
              <span className="font-medium tabular-nums text-fg">{param.value}</span>
            </span>
          ))}
        </div>
      )}

      {groups.length > 0 && (
        <div className="grid min-w-0 gap-2.5">
          {groups.map((group) =>
            group.kind === "metrics" ? (
              <div
                key={group.key}
                className={group.items.length > 1 ? "grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2" : "grid min-w-0 gap-2"}
              >
                {group.items.map(({ key, item }) => (
                  <StaticBlock key={key} block={item} />
                ))}
              </div>
            ) : (
              <StaticBlock key={group.key} block={group.block} />
            ),
          )}
        </div>
      )}
    </section>
  );
}

export const StaticSnapshotCard = memo(function StaticSnapshotCard({ code }: { code: string }) {
  const snapshot = useMemo(() => evaluateOpenUiSnapshot(code), [code]);
  if (!snapshot) return <div className="text-meta text-muted">交互视图 · 请参考正文</div>;
  return <StaticSnapshotView snapshot={snapshot} />;
});
