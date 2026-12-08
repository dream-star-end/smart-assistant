import {
  Database,
  Eye,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Badge, Button, EmptyState, Skeleton } from "../../../components/ui";
import {
  FilterBar,
  SearchInput,
  SectionCard,
  SelectFilter,
  TimeAgo,
  type SelectOption,
} from "../../components";
import { adminGet, apiErrorMessage } from "../../lib/adminApi";
import { ConfigEditPreviewModal } from "./ConfigDiffPreviewModal";
import { ConfigRollbackModal } from "./ConfigRollbackModal";
import {
  PROVENANCE_META,
  RISK_TIER_META,
  TIER_META,
  formatConfigValue,
  isSecretCatalogItem,
  normalizeCatalogResponse,
} from "./configRegistryMeta";
import type {
  AdminConfigCatalogItem,
  ConfigRegistryResponse,
  ConfigSourceProvenance,
  ConfigTier,
} from "./types";

type TierFilter = "ALL" | ConfigTier;
type ProvenanceFilter = "ALL" | ConfigSourceProvenance;

const TIER_FILTERS: Array<{ value: TierFilter; label: string }> = [
  { value: "ALL", label: "全部层级" },
  { value: "L0", label: "L0 冷启" },
  { value: "L1", label: "L1 控制面" },
  { value: "L2", label: "L2 跨进程" },
];

const PROVENANCE_OPTIONS: SelectOption<ProvenanceFilter>[] = [
  { value: "ALL", label: "全部来源" },
  { value: "db_override", label: "DB 覆盖" },
  { value: "env_fallback", label: "Env 回退" },
  { value: "default", label: "默认值" },
  { value: "l0_env_only", label: "L0 冷启" },
  { value: "l0_gate_blocked", label: "L0 门控拦截" },
];

export function ConfigRegistryTab({
  onConfigMutated,
}: {
  onConfigMutated?: () => Promise<void> | void;
}) {
  const [items, setItems] = useState<AdminConfigCatalogItem[]>([]);
  const [epoch, setEpoch] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const [tierFilter, setTierFilter] = useState<TierFilter>("ALL");
  const [domainFilter, setDomainFilter] = useState<string>("ALL");
  const [provenanceFilter, setProvenanceFilter] = useState<ProvenanceFilter>("ALL");
  const [query, setQuery] = useState("");

  const [editingItem, setEditingItem] = useState<AdminConfigCatalogItem | null>(null);
  const [rollbackItem, setRollbackItem] = useState<AdminConfigCatalogItem | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const raw = await adminGet<ConfigRegistryResponse>("/config-registry");
      const normalized = normalizeCatalogResponse(raw);
      setItems(normalized.items);
      setEpoch(normalized.epoch);
    } catch (e) {
      setError(e as Error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const counts = useMemo(() => {
    let l0 = 0;
    let l1 = 0;
    let l2 = 0;
    let dbOverrides = 0;
    let secrets = 0;
    for (const item of items) {
      if (item.tier === "L0") l0 += 1;
      else if (item.tier === "L1") l1 += 1;
      else if (item.tier === "L2") l2 += 1;
      if (item.provenance === "db_override") dbOverrides += 1;
      if (isSecretCatalogItem(item)) secrets += 1;
    }
    return { total: items.length, l0, l1, l2, dbOverrides, secrets };
  }, [items]);

  const domainOptions = useMemo<SelectOption<string>[]>(() => {
    const domains = new Set<string>();
    for (const item of items) {
      if (item.domain) domains.add(item.domain);
    }
    return [
      { value: "ALL", label: "全部领域" },
      ...[...domains].sort().map((d) => ({ value: d, label: d })),
    ];
  }, [items]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (tierFilter !== "ALL" && item.tier !== tierFilter) return false;
      if (domainFilter !== "ALL" && item.domain !== domainFilter) return false;
      if (provenanceFilter !== "ALL" && item.provenance !== provenanceFilter) return false;
      if (!q) return true;
      return (
        item.id.toLowerCase().includes(q) ||
        (item.envKey?.toLowerCase().includes(q) ?? false) ||
        (item.settingKey?.toLowerCase().includes(q) ?? false) ||
        item.domain.toLowerCase().includes(q) ||
        item.owner.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q)
      );
    });
  }, [items, tierFilter, domainFilter, provenanceFilter, query]);

  const handleAfterMutation = useCallback(async () => {
    await reload();
    await onConfigMutated?.();
  }, [reload, onConfigMutated]);

  const firstLoad = loading && items.length === 0;

  return (
    <div className="flex flex-col gap-4" data-testid="config-registry-panel">
      {/* 顶部概览与安全边界说明 */}
      <div className="oc-callout oc-callout-info flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3 text-meta text-muted">
        <div className="flex items-start gap-2.5">
          <ShieldCheck size={16} className="mt-0.5 shrink-0 text-info" />
          <span>
            全量配置权威台账：L0 密钥/冷启锚点严格只读并自动脱敏，L1/L2 支持 Diff 预览、热更新与一键回滚。
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="neutral" size="sm">
            总计 {counts.total}
          </Badge>
          <Badge tone="neutral" size="sm">
            L0 {counts.l0}（密钥 {counts.secrets}）
          </Badge>
          <Badge tone="info" size="sm">
            L1 {counts.l1}
          </Badge>
          <Badge tone="accent" size="sm">
            L2 {counts.l2}
          </Badge>
          <Badge tone="info" size="sm">
            DB 覆盖 {counts.dbOverrides}
          </Badge>
          {epoch && (
            <Badge tone="neutral" size="sm" className="font-mono">
              epoch #{epoch}
            </Badge>
          )}
        </div>
      </div>

      {/* 筛选栏：Tier / Domain / 来源 / 关键词 */}
      <FilterBar className="justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex items-center gap-1 rounded-lg bg-surface p-0.5"
            role="group"
            aria-label="按配置层级筛选"
          >
            {TIER_FILTERS.map((tf) => {
              const active = tierFilter === tf.value;
              return (
                <button
                  key={tf.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTierFilter(tf.value)}
                  className={`rounded-md px-2.5 py-1 text-caption font-medium transition-colors ${
                    active
                      ? "oc-segmented-thumb text-accent"
                      : "text-muted hover:text-fg"
                  }`}
                >
                  {tf.label}
                </button>
              );
            })}
          </div>

          <SelectFilter
            label="Domain"
            value={domainFilter}
            options={domainOptions}
            onChange={setDomainFilter}
          />

          <SelectFilter
            label="来源"
            value={provenanceFilter}
            options={PROVENANCE_OPTIONS}
            onChange={setProvenanceFilter}
          />

          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="搜索 key / env / domain / 描述…"
            debounceMs={120}
          />
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={() => void reload()}
          disabled={loading}
          className="oc-btn-tactile gap-1.5"
        >
          <RefreshCw size={13.5} className={loading ? "animate-spin" : undefined} />
          刷新台账
        </Button>
      </FilterBar>

      {error ? (
        <Alert tone="danger">加载配置台账失败：{apiErrorMessage(error, "请求失败")}</Alert>
      ) : firstLoad ? (
        <div className="flex flex-col gap-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={SlidersHorizontal}
          title="没有匹配的配置项"
          hint="请调整 Tier、Domain 或关键词筛选条件。"
        />
      ) : (
        <SectionCard
          title="配置台账（Config Registry）"
          hint={`当前展示 ${filtered.length} / ${items.length} 项`}
          icon={Database}
          iconTone="info"
        >
          <div className="divide-y divide-border/80">
            {filtered.map((item) => {
              const tierMeta = TIER_META[item.tier];
              const provMeta = PROVENANCE_META[item.provenance];
              const riskMeta = RISK_TIER_META[item.riskTier];
              const isSecret = isSecretCatalogItem(item);
              const editable =
                (item.tier === "L1" || item.tier === "L2") &&
                Boolean(item.settingKey) &&
                !isSecret;

              return (
                <div
                  key={item.id}
                  data-testid={`registry-item-${item.id}`}
                  className="flex flex-col gap-3 py-4 first:pt-1 last:pb-1 lg:flex-row lg:items-start lg:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-all font-mono text-body font-semibold text-fg">
                        {item.id}
                      </span>
                      <Badge tone={tierMeta.tone} size="sm">
                        {tierMeta.shortLabel}
                      </Badge>
                      <Badge tone={provMeta.tone} size="sm">
                        {provMeta.label}
                      </Badge>
                      {item.riskTier === "T2" && (
                        <Badge tone={riskMeta.tone} size="sm">
                          {riskMeta.label}
                        </Badge>
                      )}
                      {item.riskTier === "T1" && (
                        <Badge tone={riskMeta.tone} size="sm">
                          {riskMeta.label}
                        </Badge>
                      )}
                      <Badge tone="neutral" size="sm">
                        {item.domain}
                      </Badge>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-caption text-faint">
                      {item.envKey && (
                        <span className="oc-surface-recessed rounded px-1.5 py-0.5 font-mono text-muted">
                          env: {item.envKey}
                        </span>
                      )}
                      {item.settingKey && item.settingKey !== item.id && (
                        <span className="oc-surface-recessed rounded px-1.5 py-0.5 font-mono text-muted">
                          setting: {item.settingKey}
                        </span>
                      )}
                      <span>owner: {item.owner}</span>
                      {item.updatedAt && (
                        <TimeAgo value={item.updatedAt} className="tabular-nums" />
                      )}
                      {item.updatedBy && <span className="font-mono">by #{item.updatedBy}</span>}
                    </div>

                    {item.description && (
                      <p className="mt-1.5 max-w-prose text-caption leading-relaxed text-muted">
                        {item.description}
                      </p>
                    )}
                  </div>

                  {/* 右侧：生效值（密钥严格脱敏）与操作区 */}
                  <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center lg:shrink-0">
                    <div className="oc-surface-recessed flex items-center gap-2 rounded-lg px-2.5 py-1.5">
                      {isSecret ? (
                        <>
                          <Lock size={13} className="shrink-0 text-faint" />
                          <Badge tone={item.configured ? "success" : "neutral"} size="sm">
                            {item.configured ? "已配置" : "未配置"}
                          </Badge>
                          <span className="text-caption text-faint">已脱敏</span>
                        </>
                      ) : (
                        <code className="max-w-[16rem] truncate font-mono text-caption text-fg">
                          {formatConfigValue(item.effectiveValue)}
                        </code>
                      )}
                    </div>

                    {editable ? (
                      <div className="flex items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setEditingItem(item)}
                          className="oc-btn-tactile gap-1"
                        >
                          <Eye size={13} />
                          编辑 / Diff 预览
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setRollbackItem(item)}
                          className="oc-btn-tactile gap-1"
                        >
                          <RotateCcw size={13} />
                          一键回滚
                        </Button>
                      </div>
                    ) : (
                      <Badge tone="neutral" size="sm">
                        只读（L0 冷启）
                      </Badge>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </SectionCard>
      )}

      <ConfigEditPreviewModal
        open={editingItem !== null}
        onOpenChange={(next) => {
          if (!next) setEditingItem(null);
        }}
        item={editingItem}
        onSaved={handleAfterMutation}
      />

      {rollbackItem?.settingKey && (
        <ConfigRollbackModal
          open={rollbackItem !== null}
          onOpenChange={(next) => {
            if (!next) setRollbackItem(null);
          }}
          settingKey={rollbackItem.settingKey}
          tier={rollbackItem.tier}
          riskTier={rollbackItem.riskTier}
          currentValue={rollbackItem.effectiveValue}
          currentProvenance={rollbackItem.provenance}
          onRolledBack={handleAfterMutation}
        />
      )}
    </div>
  );
}
