import { SENSITIVE_KEY_RE, type ExperienceBudgetRow, type ExperienceBudgetSnapshot } from "@openclaude/protocol/browser";
import { Activity, ChevronRight, Gauge, RefreshCw, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Badge, Button, EmptyState, Skeleton } from "../../../components/ui";
import { SESSION_REQUEST_TIMEOUT_MS } from "../../../lib/api";
import { cn } from "../../../lib/utils";
import { FilterBar, SearchInput, SectionCard, SelectFilter, TimeAgo } from "../../components";
import { adminGet, apiErrorMessage } from "../../lib/adminApi";
import { ConfigEditPreviewModal } from "./ConfigDiffPreviewModal";
import { ConfigRollbackModal } from "./ConfigRollbackModal";
import { PROVENANCE_META, isSecretCatalogItem } from "./configRegistryMeta";
import type { AdminConfigCatalogItem } from "./types";

const scopes = {
  gateway: "容器网关", master: "主服务", tool: "工具端", web: "浏览器", shared: "跨端共用",
};
const filters = [
  ["all", "全部预算"], ["drift", "观测偏差"], ["unknown", "缺少观测"], ["edit", "可调整"],
] as const;
type Filter = (typeof filters)[number][0];
type Selection = { action: "edit" | "rollback"; row: ExperienceBudgetRow; config: AdminConfigCatalogItem };

function isDisplayable(row: ExperienceBudgetRow, hasSample: boolean) {
  if (!row || !Object.hasOwn(scopes, row.scope) || !Number.isSafeInteger(row.target) ||
    !Number.isSafeInteger(row.defaultValue) || typeof row.editable !== "boolean" ||
    ![row.id, row.label, row.group, row.description, row.activation, row.unit].every(s => typeof s === "string")) {
    return false;
  }
  const cfg = row.config;
  if (cfg && (cfg.tier === "L0" || isSecretCatalogItem(cfg) || cfg.effectiveValue !== row.target ||
    !Object.hasOwn(PROVENANCE_META, cfg.provenance) ||
    [cfg.id, cfg.settingKey, cfg.envKey].some(key => key != null && (typeof key !== "string" || SENSITIVE_KEY_RE.test(key))))) {
    return false;
  }
  if (row.status === "declared") return row.scope !== "gateway" && row.observed === null;
  if (row.scope !== "gateway") return false;
  if (row.status === "unknown") return row.observed === null;
  return hasSample && Number.isSafeInteger(row.observed) &&
    row.status === (row.observed === row.target ? "match" : "drift");
}

function editableConfig(row: ExperienceBudgetRow) {
  const cfg = row.config;
  if (!row.editable || !cfg?.settingKey || cfg.settingKey !== row.id || cfg.id !== row.id ||
    (cfg.riskTier !== "T0" && cfg.riskTier !== "T1") ||
    cfg.tier !== "L2" || cfg.provenance === "l0_gate_blocked" ||
    !Number.isSafeInteger(row.target) || cfg.effectiveValue !== row.target) return null;
  return cfg;
}

function amount(n: number, unit: string) {
  if (unit === "B" && n > 0) {
    for (const [bytes, label] of [[1024 ** 3, "GiB"], [1024 ** 2, "MiB"], [1024, "KiB"]] as const) {
      if (n % bytes === 0) return `${n / bytes} ${label}`;
    }
  }
  if (unit === "ms" && n > 0 && n % 1000 === 0) {
    return n % 60_000 === 0 ? `${n / 60_000} 分钟` : `${n / 1000} 秒`;
  }
  return `${n.toLocaleString("zh-CN")} ${unit}`;
}

function BudgetLine({ row, onChoose }: { row: ExperienceBudgetRow; onChoose: (s: Selection) => void }) {
  const cfg = editableConfig(row);
  const drift = row.status === "drift";
  const observed = (row.status === "match" || drift) && row.observed !== null;
  const source = row.config ? PROVENANCE_META[row.config.provenance]?.label : "版本内置";
  return (
    <div className="grid min-w-0 gap-3 py-3.5 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_10rem] lg:items-center">
      <details className="group min-w-0">
        <summary className="flex min-h-11 cursor-pointer list-none items-start gap-2 rounded-lg focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" size={14} className="mt-1 shrink-0 text-faint group-open:rotate-90" />
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="text-body font-semibold text-fg">{row.label}</span>
              <span className="text-caption text-muted">{row.group}</span>
              {drift && <Badge tone="warning" size="sm">与目标不同</Badge>}
            </span>
            <span className="mt-1 block text-meta leading-relaxed text-muted">{row.description}</span>
          </span>
        </summary>
        <div className="oc-surface-recessed mt-2 space-y-1 rounded-lg p-2.5 text-caption text-muted">
          <div>{scopes[row.scope]} · {row.activation}</div>
          <div className="break-all font-mono">{row.id}</div>
          {row.config?.envKey && <div className="break-all font-mono">{row.config.envKey}</div>}
          {row.config?.settingKey && row.config.settingKey !== row.id && (
            <div className="break-all font-mono">{row.config.settingKey}</div>
          )}
          {row.recommended !== undefined && <div>宽松建议：{amount(row.recommended, row.unit)}，不会自动应用。</div>}
        </div>
      </details>
      <dl className="grid grid-cols-3 gap-x-2 pl-5 text-caption text-muted lg:pl-0">
        <div>
          <dt>默认值</dt>
          <dd className="mt-0.5 break-words text-meta font-medium tabular-nums text-fg">{amount(row.defaultValue, row.unit)}</dd>
        </div>
        <div>
          <dt>配置目标</dt>
          <dd className="mt-0.5 break-words text-meta font-semibold tabular-nums text-fg">{amount(row.target, row.unit)}</dd>
          <dd className="mt-0.5">{source}</dd>
        </div>
        <div>
          <dt>容器观测</dt>
          <dd className={cn("mt-0.5 break-words text-meta font-medium tabular-nums", drift ? "text-warning" : observed && "text-fg")}>
            {row.status === "declared" ? "不适用" : observed && row.observed !== null ? amount(row.observed, row.unit) : "未知"}
          </dd>
          {row.status === "match" && observed && <dd className="mt-0.5">与目标一致</dd>}
        </div>
      </dl>
      <div className="flex flex-wrap items-center gap-1.5 pl-5 lg:justify-end lg:pl-0">
        {cfg ? (
          <>
            <Button variant="secondary" size="sm" className="gap-1 max-sm:min-h-11"
              onClick={() => onChoose({ action: "edit", row, config: cfg })} aria-label={`调整${row.label}`}>
              <SlidersHorizontal size={13} aria-hidden="true" />调整
            </Button>
            {cfg.provenance === "db_override" && (
              <Button variant="ghost" size="sm" className="gap-1 max-sm:min-h-11"
                onClick={() => onChoose({ action: "rollback", row, config: cfg })} aria-label={`回滚${row.label}`}>
                <RotateCcw size={13} aria-hidden="true" />回滚
              </Button>
            )}
          </>
        ) : <span className="text-caption text-faint">{scopes[row.scope]} · 只读</span>}
      </div>
    </div>
  );
}

function RecentHits({ data }: { data: ExperienceBudgetSnapshot }) {
  const hits = data.limitHitsTop;
  if (!Array.isArray(hits) || !hits.every(hit => hit && typeof hit.limitId === "string" &&
    typeof hit.category === "string" && typeof hit.actionTaken === "string" && Number.isSafeInteger(hit.hits))) {
    return <Alert tone="warning">近期触发统计不可用，预算明细仍可查看。</Alert>;
  }
  const labels = new Map(data.rows.map(row => [row.id, row.label]));
  return (
    <details className="oc-surface-card group min-w-0 rounded-xl px-4 py-2">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <Activity size={15} className="text-muted" aria-hidden="true" />
        <span className="text-section font-medium">近期限制触发</span>
        <span className="text-meta text-muted">{hits.length ? `前 ${hits.length} 组` : "暂无记录"}</span>
        <ChevronRight size={14} className="ml-auto text-faint group-open:rotate-90" aria-hidden="true" />
      </summary>
      <p className="mb-2 text-meta text-muted">
        取自当前主服务进程的近期事件，不是个人统计，也不等于最终失败次数。未上榜不代表从未触发。
        <a className="ml-1 text-accent hover:underline" href="#tab=systemEval">查看系统评测</a>
      </p>
      <ul className="divide-y divide-border/70">
        {hits.map(hit => (
          <li key={JSON.stringify([hit.limitId, hit.category, hit.actionTaken])} className="flex items-center justify-between gap-3 py-2 text-meta">
            <span className="min-w-0 break-all">
              {labels.get(hit.limitId) ?? hit.limitId}
              <span className="ml-2 text-faint">{hit.category} · {hit.actionTaken}</span>
            </span>
            <span className="shrink-0 font-medium tabular-nums">{hit.hits} 次</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function BudgetDirectory({ data, error, onChanged }: {
  data: ExperienceBudgetSnapshot | null;
  error: string | null;
  onChanged: () => void;
}) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [group, setGroup] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!data) return <Skeleton className="h-40 w-full rounded-xl" />;
  const q = query.trim().toLowerCase();
  const { rows, observation } = data;
  const groups = [...new Set(rows.map(row => row.group))];
  const matches = (row: ExperienceBudgetRow, mode: Filter) => mode === "all" ||
    (mode === "edit" ? Boolean(editableConfig(row)) : row.status === mode);
  const filtered = rows.filter(row => (!group || group === row.group) && matches(row, filter) &&
    (!q || [row.label, row.description, row.group, row.id, scopes[row.scope], row.config?.envKey, row.config?.settingKey]
      .some(value => value?.toLowerCase().includes(q))));
  const reset = () => { setGroup(""); setFilter("all"); setQuery(""); };
  const close = (open: boolean) => { if (!open) setSelection(null); };
  const epochMismatch = observation?.epoch != null && observation.epoch !== data.epoch;
  return (
    <>
      <fieldset aria-label="按预算状态筛选" className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-4">
        {filters.map(([mode, label]) => (
          <button type="button" key={mode} aria-pressed={filter === mode} onClick={() => setFilter(mode)}
            className={cn("oc-surface-card oc-btn-tactile flex min-h-11 flex-wrap items-center justify-between gap-x-2 rounded-xl px-3 py-3 focus-visible:ring-2 focus-visible:ring-ring",
              filter === mode ? "border-accent/50 bg-accent-soft/30 text-accent" : "text-muted hover:bg-hover")}>
            <span className="text-meta font-medium">{label}</span>
            <span className="text-title font-semibold tabular-nums">{rows.filter(row => matches(row, mode)).length}</span>
          </button>
        ))}
      </fieldset>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-meta text-muted">
        <span>快照 <TimeAgo value={data.generatedAt} format="full" /></span>
        <span>配置版本 <code>#{data.epoch}</code></span>
        {observation ? (
          <>
            <span>本人容器 <TimeAgo value={observation.observedAt} format="full" /></span>
            <Badge size="sm" tone={epochMismatch ? "warning" : "neutral"}>
              {observation.epoch === null ? "容器配置版本未知" : `容器配置 #${observation.epoch}${epochMismatch ? " · 版本不同" : ""}`}
            </Badge>
            {observation.revision && <code className="break-all">修订 {observation.revision}</code>}
          </>
        ) : <span>暂无本人容器的有效样本</span>}
      </div>
      <RecentHits data={data} />
      <FilterBar activeCount={Number(!!group) + Number(!!q) + Number(filter !== "all")} onReset={reset}>
        <SearchInput value={query} onChange={setQuery} placeholder="搜索名称、说明或配置键" debounceMs={120} className="w-full sm:w-auto" />
        <SelectFilter label="场景" value={group} onChange={setGroup}
          options={[{ value: "", label: "全部" }, ...groups.map(value => ({ value, label: value }))]} />
        <span className="px-1 text-meta text-muted tabular-nums" aria-live="polite">显示 {filtered.length} / {rows.length} 项</span>
      </FilterBar>
      <SectionCard title="预算明细" icon={Gauge} iconTone="neutral" bodyClassName="px-3 py-1 sm:px-5">
        {filtered.length === 0 ? (
          <EmptyState icon={Gauge} title={rows.length ? "没有匹配的预算" : "暂无已登记的预算"} hint={rows.length ? "请调整筛选条件或关键词。" : "请稍后刷新。"} />
        ) : (
          <div className="divide-y divide-border/80">
            {filtered.map(row => <BudgetLine key={row.id} row={row} onChoose={setSelection} />)}
          </div>
        )}
      </SectionCard>
      {selection?.action === "edit" && (
        <ConfigEditPreviewModal open item={selection.config} budget={{ ...selection.row, expectedEpoch: data.epoch }}
          onOpenChange={close} onSaved={onChanged} />
      )}
      {selection?.action === "rollback" && selection.config.settingKey && (
        <ConfigRollbackModal open onOpenChange={close} expectedEpoch={data.epoch} settingKey={selection.config.settingKey}
          tier={selection.config.tier} riskTier={selection.config.riskTier} currentValue={selection.config.effectiveValue}
          currentProvenance={selection.config.provenance} onRolledBack={onChanged} />
      )}
    </>
  );
}

export function ExperienceBudgetsTab({ onConfigMutated }: { onConfigMutated: () => Promise<void> | void }) {
  const active = useRef<AbortController | null>(null);
  const [data, setData] = useState<ExperienceBudgetSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    active.current?.abort();
    setData(null);
    setError(null);
    const request = new AbortController();
    active.current = request;
    const timer = setTimeout(() => {
      request.abort();
      setError("预算读取超时，请刷新重试。");
    }, SESSION_REQUEST_TIMEOUT_MS);
    request.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    void adminGet<ExperienceBudgetSnapshot>("/config-registry?view=budgets", undefined, request.signal)
      .then(snapshot => {
        if (request.signal.aborted) return;
        // A previous release may ignore ?view and return the ordinary config catalog instead.
        if (!Array.isArray(snapshot?.rows) || typeof snapshot.epoch !== "string" || !/^\d+$/.test(snapshot.epoch) ||
          !Number.isFinite(Date.parse(snapshot.generatedAt)) || !("observation" in snapshot)) {
          throw new Error("当前服务尚未提供预算快照，请升级服务后刷新。");
        }
        const sample = snapshot.observation;
        if ((sample !== null && (!Number.isFinite(Date.parse(sample.observedAt)) ||
          (sample.epoch !== null && typeof sample.epoch !== "string") ||
          (sample.revision !== null && typeof sample.revision !== "string"))) ||
          !snapshot.rows.every(row => isDisplayable(row, sample !== null)) ||
          new Set(snapshot.rows.map(row => row.id)).size !== snapshot.rows.length) {
          throw new Error("预算快照包含无法核实的条目，请刷新或检查服务版本。");
        }
        setData(snapshot);
      })
      .catch((err: unknown) => {
        if (!request.signal.aborted) setError(apiErrorMessage(err, "预算读取失败，请稍后刷新。"));
      })
      .finally(() => {
        clearTimeout(timer);
        if (active.current === request) active.current = null;
      });
  }, []);

  useEffect(() => {
    refresh();
    return () => active.current?.abort();
  }, [refresh]);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="text-section font-semibold">体验与资源预算中心</h2>
          <p className="mt-1 text-meta text-muted">
            配置目标来自配置台账或内置策略。仅对比快照前 90 秒内本人容器的加载值，不代表每轮都已使用。缺报或多容器并存时显示未知。
          </p>
        </div>
        <Button variant="secondary" size="sm" className="gap-1.5 max-sm:min-h-11" onClick={refresh}>
          <RefreshCw size={14} aria-hidden="true" />刷新预算
        </Button>
      </div>
      <BudgetDirectory data={data} error={error} onChanged={() => { refresh(); void onConfigMutated(); }} />
    </div>
  );
}
