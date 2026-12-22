import type { ChartConfiguration } from "chart.js";
import { ChevronDown, Server, SlidersHorizontal } from "lucide-react";
import { useRef, useState } from "react";
import { Badge, Button, Card, Input, useToast } from "../../../components/ui";
import { cn } from "../../../lib/utils";
import { TimeAgo, useChart } from "../../components";
import { isoToDateInput, providerUsageLine, subCountdown, utilTone } from "./helpers";
import type { HealthMode, ProviderData } from "./types";

const HEALTH_MODE_LABELS: Record<HealthMode, string> = {
  auto: "自动",
  forced_degraded: "强制降级",
  forced_healthy: "强制健康",
};

function LatencySparkline({ provider }: { provider: ProviderData }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const samples = provider.samples ?? [];
  useChart(
    ref,
    (theme) => {
      const accent = theme.color("accent");
      const danger = theme.color("danger");
      return {
        type: "line",
        data: {
          labels: samples.map((s) => `${s.probed_at}${s.ok ? "" : " · fail"}`),
          datasets: [
            {
              data: samples.map((s) => (typeof s.latency_ms === "number" ? s.latency_ms : null)),
              borderColor: accent,
              borderWidth: 1.5,
              backgroundColor: "transparent",
              pointRadius: samples.map((s) => (s.ok ? 0 : 2.5)),
              pointHoverRadius: 3,
              pointBackgroundColor: samples.map((s) => (s.ok ? accent : danger)),
              pointBorderColor: samples.map((s) => (s.ok ? accent : danger)),
              tension: 0.3,
              spanGaps: true,
              fill: false,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                // biome-ignore lint/suspicious/noExplicitAny: chart.js ctx 动态类型
                label: (ctx: any) => (ctx.parsed.y == null ? "失败" : `${ctx.parsed.y} ms`),
              },
            },
          },
          scales: { x: { display: false }, y: { display: false } },
        },
      } as ChartConfiguration;
    },
    [samples],
  );
  return (
    <div className="relative h-10 w-full">
      <canvas ref={ref} />
    </div>
  );
}

function HealthBadge({ provider }: { provider: ProviderData }) {
  const h = provider.health;
  const degraded = h.effective === "degraded";
  const modeTag =
    h.mode === "forced_degraded" ? " · 强制降级" : h.mode === "forced_healthy" ? " · 强制健康" : "";
  const notes: string[] = [];
  if (degraded && h.reason) notes.push(h.reason);
  if (
    (h.mode === "forced_healthy" && h.observed === "degraded") ||
    (h.mode === "forced_degraded" && h.observed === "healthy")
  ) {
    notes.push(`实测${h.observed === "degraded" ? "降级" : "健康"}`);
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <Badge tone={degraded ? "danger" : "success"} title={notes.join(" · ") || undefined}>
        {degraded ? "降级" : "健康"}
        {modeTag}
      </Badge>
      {notes.length > 0 && <span className="text-caption text-faint">{notes.join(" · ")}</span>}
    </span>
  );
}

/**
 * 服务商运维卡:key 状态 / 延迟(latest + sparkline)/ 健康三态 / 并发利用率 /
 * 24h 用量 / 订阅到期倒计时 + 可编辑并发上限、订阅日、备注。
 * draft 全程 live;30s 轮询只改 inflightCurrent prop,不 remount 本卡 → draft 不丢。
 */
export function ProviderCard({
  provider,
  inflightCurrent,
  onSave,
  onSetHealthMode,
}: {
  provider: ProviderData;
  inflightCurrent: number;
  onSave: (body: Record<string, unknown>) => Promise<void>;
  onSetHealthMode: (mode: HealthMode) => Promise<void>;
}) {
  const toast = useToast();
  const [climit, setClimit] = useState(
    provider.concurrency_limit == null ? "" : String(provider.concurrency_limit),
  );
  const [subDate, setSubDate] = useState(isoToDateInput(provider.subscription_expires_at));
  const [notes, setNotes] = useState(provider.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [switching, setSwitching] = useState<HealthMode | null>(null);
  const [configOpen, setConfigOpen] = useState(false);

  const countdown = subCountdown(provider.subscription_expires_at);
  const limit = provider.concurrency_limit;
  const hasLimit = limit != null && Number(limit) > 0;
  const util = hasLimit ? utilTone(inflightCurrent, Number(limit)) : null;
  const hasSubAlert = countdown.tone === "danger" || countdown.tone === "warning";
  const egressLabel = provider.egress === "proxy" ? "代理" : "直连";

  const save = async () => {
    const climitRaw = climit.trim();
    let concurrency_limit: number | null = null;
    if (climitRaw !== "") {
      if (!/^\d{1,9}$/.test(climitRaw) || Number(climitRaw) < 1) {
        toast("并发上限必须是正整数(留空=不限)", "error");
        return;
      }
      concurrency_limit = Number(climitRaw);
    }
    // 订阅到期:日期未改 → 原 ISO 原样回传(PUT 全量语义,防本地化漂移);
    // 改了 → 本地当天 23:59:59(到期语义=当天仍可用);清空 → null。
    let subscription_expires_at: string | null;
    if (subDate === isoToDateInput(provider.subscription_expires_at)) {
      subscription_expires_at = provider.subscription_expires_at ?? null;
    } else if (subDate === "") {
      subscription_expires_at = null;
    } else {
      const d = new Date(`${subDate}T23:59:59`);
      if (Number.isNaN(d.getTime())) {
        toast("订阅到期日期无效", "error");
        return;
      }
      subscription_expires_at = d.toISOString();
    }
    const notesTrim = notes.trim();
    setSaving(true);
    try {
      await onSave({
        subscription_expires_at,
        notes: notesTrim === "" ? null : notesTrim,
        // display_name 本页不编辑:透传原值,防 PUT 全量替换把它清掉。
        display_name: provider.display_name ?? null,
        concurrency_limit,
      });
    } finally {
      setSaving(false);
    }
  };

  const switchMode = async (mode: HealthMode) => {
    setSwitching(mode);
    try {
      await onSetHealthMode(mode);
    } finally {
      setSwitching(null);
    }
  };

  const row = "flex items-center gap-2 text-meta";
  const rowLabel = "w-16 shrink-0 text-faint";
  const isHealthy = provider.keyConfigured && provider.health.effective !== "degraded";

  return (
    <Card className="oc-surface-card-hover flex flex-col gap-2.5 rounded-xl p-3.5">
      {/* ── 第一层：紧凑健康态势与降级策略 ── */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`oc-icon-badge size-8 rounded-lg ${
              isHealthy ? "oc-icon-badge-accent" : "oc-icon-badge-danger"
            }`}
          >
            <Server size={15} strokeWidth={1.9} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="truncate text-body font-semibold tracking-tight text-fg">
                {provider.display_name || provider.id}
              </h3>
              <span className="font-mono text-caption text-faint">{provider.id}</span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
              <HealthBadge provider={provider} />
            </div>
          </div>
        </div>
        {provider.keyConfigured ? (
          <Badge tone="success" className="shrink-0">
            已配置
          </Badge>
        ) : (
          <Badge tone="danger" className="shrink-0">
            缺 key
          </Badge>
        )}
      </div>

      {/* 延迟 + 出口 + 实时并发紧凑摘要条 */}
      <div className="oc-surface-recessed flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-lg px-2.5 py-1.5 text-caption text-muted">
        <div className="flex min-w-0 items-center gap-1.5">
          <Badge tone={provider.egress === "proxy" ? "success" : "neutral"} size="sm" className="shrink-0">
            {egressLabel}
          </Badge>
          {provider.probeEnabled === false ? (
            <span className="text-caption text-faint">经账号代理</span>
          ) : provider.latest ? (
            <span className="inline-flex items-center gap-1">
              <Badge
                tone={provider.latest.ok ? "success" : "danger"}
                size="sm"
                className="tabular-nums"
                title={
                  provider.latest.ok
                    ? undefined
                    : provider.latest.error || `HTTP ${provider.latest.status_code ?? "?"}`
                }
              >
                {provider.latest.latency_ms ?? "—"}ms
              </Badge>
              <TimeAgo value={provider.latest.probed_at} className="text-caption text-faint" />
            </span>
          ) : (
            <span className="text-caption text-faint">未探测</span>
          )}
        </div>
        <div className="flex items-center gap-1.5 tabular-nums">
          <span className="text-caption text-faint">并发</span>
          <b className="text-meta text-fg">{inflightCurrent}</b>
          {hasLimit && util ? (
            <>
              <span className="text-caption text-faint">/ {String(limit)}</span>
              <span className="h-1.5 w-10 overflow-hidden rounded-full bg-hover" title={`利用率 ${util.pct}%`}>
                <span
                  className={`oc-progress-fill block h-full rounded-full ${util.tone === "danger" ? "bg-danger" : util.tone === "warning" ? "bg-warning" : "bg-success"}`}
                  style={{ width: `${util.pct}%` }}
                />
              </span>
            </>
          ) : (
            <span className="text-caption text-faint">不限</span>
          )}
        </div>
      </div>

      {/* 降级策略 + 配置展开开关 */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {(["auto", "forced_degraded", "forced_healthy"] as HealthMode[]).map((m) => {
            const active = provider.health.mode === m;
            return (
              <Button
                key={m}
                variant={active ? "subtle" : "secondary"}
                size="sm"
                disabled={active || switching !== null}
                onClick={() => switchMode(m)}
              >
                {active ? "✓ " : ""}
                {HEALTH_MODE_LABELS[m]}
              </Button>
            );
          })}
        </div>
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={configOpen}
          onClick={() => setConfigOpen((o) => !o)}
          className="gap-1 text-muted"
        >
          <SlidersHorizontal size={13} />
          配置
          {hasSubAlert && <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />}
          <ChevronDown size={13} className={cn("transition-transform duration-150", configOpen && "rotate-180")} />
        </Button>
      </div>

      {/* ── 第二层：按需展开的低频配置与走势 ── */}
      {configOpen && (
        <div className="flex flex-col gap-2.5 border-t border-border/70 pt-2.5">
          {provider.endpoint && (
            <div className="truncate font-mono text-caption text-faint" title={provider.endpoint}>
              接入点：{provider.endpoint}
            </div>
          )}

          {provider.probeEnabled !== false &&
            (provider.samples?.length ? (
              <div className="oc-surface-recessed rounded-lg px-2 py-1">
                <LatencySparkline provider={provider} />
              </div>
            ) : (
              <div className="oc-surface-recessed flex h-10 items-center justify-center rounded-lg text-caption text-faint">
                暂无探测样本
              </div>
            ))}

          <div className="text-caption text-faint tabular-nums">{providerUsageLine(provider.usage_d1)}</div>

          <div className={row}>
            <span className={rowLabel}>并发上限</span>
            <Input
              type="number"
              min={1}
              step={1}
              value={climit}
              onChange={(e) => setClimit(e.target.value)}
              placeholder="空=不限"
              className="oc-field-control h-8 w-28 text-body tabular-nums"
            />
          </div>

          <div className={row}>
            <span className={rowLabel}>订阅到期</span>
            <Input
              type="date"
              value={subDate}
              onChange={(e) => setSubDate(e.target.value)}
              className="oc-field-control h-8 w-40 text-body tabular-nums"
            />
            <Badge
              tone={
                countdown.tone as "neutral" | "success" | "warning" | "danger" | "info" | "accent"
              }
            >
              {countdown.label}
            </Badge>
          </div>

          <div className={row}>
            <span className={rowLabel}>备注</span>
            <Input
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={500}
              placeholder="账号归属 / 续费渠道等"
              className="oc-field-control h-8 flex-1 text-body"
            />
          </div>

          <div className="flex justify-end pt-1">
            <Button variant="secondary" size="sm" onClick={save} disabled={saving}>
              {saving ? "保存中…" : "保存"}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
