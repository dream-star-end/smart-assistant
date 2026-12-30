import {
  CreditCard,
  Info,
  RefreshCw,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  UserPlus,
  type LucideIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Alert, Badge, Button, EmptyState, Skeleton, Tabs } from "../../../components/ui";
import { cn } from "../../../lib/utils";
import { FilterBar, PageHeader, SearchInput, SectionCard } from "../../components";
import { apiErrorMessage } from "../../lib/adminApi";
import { getAdminPage } from "../../routesMeta";
import { ConfigRegistryTab } from "./ConfigRegistryTab";
import { ExperienceBudgetsTab } from "./ExperienceBudgetsTab";
import { SettingRow } from "./SettingRow";
import { groupSettings } from "./grouping";
import { useSettings } from "./useSettings";

const SETTINGS_TABS = [
  { value: "settings", label: "系统设置" },
  { value: "budgets", label: "体验与资源预算中心" },
  { value: "registry", label: "配置台账（Config Registry）" },
];

function groupIcon(id: string): { icon: LucideIcon; tone: "accent" | "warning" | "info" | "neutral" } {
  if (id === "risk") return { icon: ShieldAlert, tone: "warning" };
  if (id === "signup" || id === "onboarding") return { icon: UserPlus, tone: "info" };
  if (id === "billing") return { icon: CreditCard, tone: "accent" };
  return { icon: SlidersHorizontal, tone: "accent" };
}

/**
 * 系统设置：
 * - 「系统设置」子页签：GET /api/admin/settings 拉全量，支持快速搜索与「仅看已修改项」一键筛选，按前缀重组为分区卡，支持 Diff 预览、保存与一键回滚。
 * - 「配置台账（Config Registry）」子页签：GET /api/admin/config-registry 展示 L0/L1/L2 全量台账、来源溯源、脱敏密钥状态、Diff 预览与一键回滚。
 */
export default function SettingsPage() {
  const meta = getAdminPage("settings");
  const [activeTab, setActiveTab] = useState<string>("settings");
  const [searchQuery, setSearchQuery] = useState("");
  const [onlyModified, setOnlyModified] = useState(false);
  const { rows, loading, error, nonce, reload } = useSettings();

  const modifiedCount = useMemo(() => rows.filter((r) => !r.is_default).length, [rows]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rows.filter((r) => {
      if (onlyModified && r.is_default) return false;
      if (!q) return true;
      const desc = (r.description ?? r.meta.description ?? "").toLowerCase();
      return r.key.toLowerCase().includes(q) || desc.includes(q);
    });
  }, [rows, onlyModified, searchQuery]);

  const groups = useMemo(() => groupSettings(filteredRows), [filteredRows]);

  const firstLoad = loading && rows.length === 0;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        icon={Settings}
        title={meta.title}
        desc={meta.desc}
        badge={
          rows.length > 0 ? (
            <Badge tone="neutral" className="tabular-nums">
              {rows.length} 项配置
            </Badge>
          ) : undefined
        }
        actions={
          activeTab === "settings" ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={reload}
              disabled={loading}
              className="oc-btn-tactile gap-1.5"
            >
              <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
              刷新
            </Button>
          ) : undefined
        }
      />

      <Tabs
        value={activeTab}
        onValueChange={setActiveTab}
        items={SETTINGS_TABS}
        variant="underline"
        aria-label="系统设置视图切换"
      />

      {activeTab === "budgets" ? (
        <ExperienceBudgetsTab onConfigMutated={reload} />
      ) : activeTab === "registry" ? (
        <ConfigRegistryTab onConfigMutated={reload} />
      ) : (
        <>
          <div className="oc-callout oc-callout-info flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl px-3.5 py-2 text-caption text-muted">
            <Info size={14} className="shrink-0 text-info" />
            <span>
              <Badge tone="neutral" size="sm" className="mr-1 align-middle">
                默认
              </Badge>
              使用平台推荐值；保存后自动切换为
              <Badge tone="info" size="sm" className="mx-1 align-middle">
                已覆盖
              </Badge>
              并写入审计，支持 Diff 预览与一键回滚。
            </span>
          </div>

          {error ? (
            <Alert tone="danger">加载失败：{apiErrorMessage(error, "请求失败")}</Alert>
          ) : firstLoad ? (
            <div className="flex flex-col gap-4">
              {[0, 1].map((i) => (
                <Skeleton key={i} className="h-48 w-full rounded-xl" />
              ))}
            </div>
          ) : rows.length === 0 ? (
            <EmptyState
              icon={SlidersHorizontal}
              title="无系统设置项"
              hint="后端未返回任何可配置项。"
            />
          ) : (
            <>
              <FilterBar>
                <SearchInput
                  value={searchQuery}
                  onChange={setSearchQuery}
                  debounceMs={0}
                  placeholder="搜索设置项名称或说明…"
                />
                <fieldset aria-label="设置项筛选" className="m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0">
                  <button
                    type="button"
                    aria-pressed={!onlyModified}
                    onClick={() => setOnlyModified(false)}
                    className={cn(
                      "oc-btn-tactile rounded-full px-3 py-1 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
                      !onlyModified
                        ? "oc-surface-card font-semibold text-accent"
                        : "font-medium text-muted hover:bg-hover hover:text-fg",
                    )}
                  >
                    全部设置
                  </button>
                  <button
                    type="button"
                    aria-pressed={onlyModified}
                    onClick={() => setOnlyModified((prev) => !prev)}
                    className={cn(
                      "oc-btn-tactile rounded-full px-3 py-1 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
                      onlyModified
                        ? "oc-surface-card font-semibold text-accent"
                        : "font-medium text-muted hover:bg-hover hover:text-fg",
                    )}
                  >
                    仅看已修改项（{modifiedCount}）
                  </button>
                </fieldset>
                <span className="ml-auto text-meta text-faint tabular-nums">
                  显示 {filteredRows.length} / {rows.length} 项
                </span>
              </FilterBar>

              {filteredRows.length === 0 ? (
                <div className="oc-surface-card rounded-xl">
                  <EmptyState
                    icon={SlidersHorizontal}
                    title="未找到匹配的设置项"
                    hint="可尝试清空搜索词或切回「全部设置」"
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setSearchQuery("");
                          setOnlyModified(false);
                        }}
                      >
                        清除筛选
                      </Button>
                    }
                  />
                </div>
              ) : (
                <div className="flex flex-col gap-5">
                  {groups.map((g) => {
                    const visual = groupIcon(g.id);
                    return (
                      <SectionCard
                        key={g.id}
                        title={g.title}
                        hint={g.hint}
                        icon={visual.icon}
                        iconTone={visual.tone}
                        action={
                          <Badge tone="neutral" className="tabular-nums">
                            {g.rows.length} 项
                          </Badge>
                        }
                      >
                        <div className="divide-y divide-border/80">
                          {g.rows.map((r) => (
                            // nonce 入 key：保存后整表重拉即把每行 draft 重置到服务端权威值。
                            <SettingRow key={`${nonce}:${r.key}`} row={r} onSaved={reload} />
                          ))}
                        </div>
                      </SectionCard>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
