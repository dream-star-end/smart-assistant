import "../../../styles/plugin-store.css";
import { ChevronRight, Loader2, MoreHorizontal, Plus } from "lucide-react";
import type { ReactNode } from "react";
import type { PluginStoreMeta } from "../../../lib/pluginStoreCatalog";
import { cn } from "../../../lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  StatusDot,
  type StatusTone,
  Switch,
} from "../../ui";
import { PluginBrandIcon } from "./PluginBrandIcon";

export type PluginSourceKind = "custom" | "store" | "builtin";
export type MyPluginsFilterId = "all" | "custom" | "store" | "disabled" | "published";

export interface StoreHomeItem {
  key: string;
  meta: PluginStoreMeta;
  /** Consumer-facing display name (from catalog or sanitized server label). */
  label: string;
  /** Concise plain-language summary (1–2 lines). */
  tagline: string;
  /** Richer description shown in 2-line cards when available. */
  description?: string;
  /** Full description used for search matching. */
  searchHaystack: string;
  connected: boolean;
  enabled: boolean;
  enablementKnown: boolean;
  canConnect: boolean;
  broken: boolean;
  statusLabel: string;
  statusTone: StatusTone;
  /** 来源分组：自定义（MCP 等）/ 商店（精选、社区与授权插件）/ 内置（平台预置本机插件）。 */
  sourceKind?: PluginSourceKind;
  /** Can be toggled via switch / overflow menu (enabled/disabled). */
  canToggle?: boolean;
  /** True for community marketplace connectors not yet installed locally. */
  isCommunity?: boolean;
  /** 对应的社区发布 slug（自定义 MCP 使用 server.slug，其余缺省取 key）。 */
  publishSlug?: string;
  /** True while silent install / instant preset enable is in flight for this item. */
  installing?: boolean;
}

const SOURCE_KIND_LABEL: Record<PluginSourceKind, string> = {
  custom: "自定义",
  store: "商店",
  builtin: "内置",
};

export function MyPluginCard({
  item,
  publishBadge,
  onOpenDetail,
  onToggleEnabled,
}: {
  item: StoreHomeItem;
  publishBadge?: ReactNode;
  onOpenDetail: (key: string) => void;
  onToggleEnabled?: (item: StoreHomeItem, enabled: boolean) => void;
}) {
  const cardDesc = item.description?.trim() || item.tagline;
  const sourceKind = item.sourceKind ?? "store";
  const sourceLabel = SOURCE_KIND_LABEL[sourceKind];
  const brokenBadgeText =
    item.statusLabel === "连接异常" || item.statusLabel === "凭据需关注"
      ? item.statusLabel
      : "需重新授权";

  return (
    <li
      data-plugin-card={item.key}
      className="oc-plugin-card flex items-center gap-3.5 rounded-2xl p-3.5 sm:p-4"
    >
      <button
        type="button"
        onClick={() => onOpenDetail(item.key)}
        aria-label={`${item.label}：${item.statusLabel}，打开详情`}
        className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <PluginBrandIcon
          slug={item.key}
          name={item.label}
          brandKey={item.meta.brandKey}
          size="md"
          className={cn(!item.enabled && "opacity-55")}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="truncate text-title font-semibold text-fg">{item.label}</span>
            <span
              data-testid={`my-plugin-source-${item.key}`}
              className="inline-flex shrink-0 items-center rounded-md bg-hover px-1.5 py-0.5 text-micro font-medium text-muted"
            >
              {sourceLabel}
            </span>
            {publishBadge}
            {item.broken && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
                <StatusDot tone="warning" />
                <span>{brokenBadgeText}</span>
              </span>
            )}
            {!item.broken && !item.enabled && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-faint">
                已停用
              </span>
            )}
          </span>
          <span className="line-clamp-2 text-meta leading-[1.5] text-muted">{cardDesc}</span>
        </span>
      </button>

      <div className="flex shrink-0 items-center gap-2">
        {item.canToggle && onToggleEnabled ? (
          <Switch
            checked={item.enabled}
            disabled={!item.enablementKnown}
            aria-label={`启用「${item.label}」`}
            className="oc-plugin-switch"
            onCheckedChange={(checked) => onToggleEnabled(item, checked)}
          />
        ) : (
          <button
            type="button"
            onClick={() => onOpenDetail(item.key)}
            aria-label={`管理「${item.label}」`}
            className="oc-plugin-plus-btn flex size-9 items-center justify-center rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight size={17} strokeWidth={1.85} aria-hidden="true" />
          </button>
        )}
      </div>
    </li>
  );
}

export function StorePluginCard({
  item,
  onOpenDetail,
  onQuickConnect,
  onToggleEnabled,
}: {
  item: StoreHomeItem;
  onOpenDetail: (key: string) => void;
  onQuickConnect: (item: StoreHomeItem) => void;
  onToggleEnabled?: (item: StoreHomeItem, enabled: boolean) => void;
}) {
  const cardDesc = item.description?.trim() || item.tagline;
  const instantBadgeText =
    !item.connected && !item.isCommunity && (item.meta.instantInstall || item.meta.badgeText)
      ? (item.meta.badgeText ?? "免配置")
      : null;

  return (
    <li
      data-plugin-card={item.key}
      className="oc-plugin-card group relative flex items-center gap-3.5 rounded-2xl p-3.5 sm:p-4"
    >
      <button
        type="button"
        onClick={() => onOpenDetail(item.key)}
        aria-label={`${item.label}：${item.statusLabel}，打开详情`}
        className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <PluginBrandIcon
          slug={item.key}
          name={item.label}
          brandKey={item.meta.brandKey}
          size="md"
          className={cn(item.connected && !item.enabled && "opacity-60")}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-title font-semibold text-fg">{item.label}</span>
            {item.connected && !item.broken && item.enabled && (
              <StatusDot tone="success" className="size-2" />
            )}
            {item.broken && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-caption font-medium text-warning">
                <StatusDot tone="warning" />
                <span>需重新授权</span>
              </span>
            )}
            {!item.broken && item.connected && !item.enabled && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-faint">
                已停用
              </span>
            )}
            {instantBadgeText && (
              <span
                data-testid={`plugin-instant-badge-${item.key}`}
                className="inline-flex shrink-0 items-center rounded-md bg-success-soft/80 px-1.5 py-0.5 text-micro font-medium text-success"
              >
                {instantBadgeText}
              </span>
            )}
            {item.isCommunity && !item.connected && (
              <span className="inline-flex shrink-0 items-center rounded-md bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                社区
              </span>
            )}
          </span>
          <span className="line-clamp-2 text-meta leading-[1.5] text-muted">{cardDesc}</span>
        </span>
      </button>

      {/* 右侧圆角方钮：未连接显示 + 一键启用/安装，已连接显示 ··· 快捷管理 */}
      {item.connected ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`管理「${item.label}」`}
              title={`管理「${item.label}」`}
              className="oc-plugin-plus-btn flex size-10 shrink-0 items-center justify-center rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-9"
            >
              <MoreHorizontal size={18} strokeWidth={1.85} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[10rem]">
            <DropdownMenuItem onSelect={() => onOpenDetail(item.key)}>
              <span>打开详情与设置</span>
            </DropdownMenuItem>
            {item.canToggle && onToggleEnabled && item.enablementKnown && (
              <DropdownMenuItem onSelect={() => onToggleEnabled(item, !item.enabled)}>
                <span>{item.enabled ? "暂时停用" : "重新启用"}</span>
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <button
          type="button"
          disabled={Boolean(item.installing)}
          onClick={() => (item.canConnect ? onQuickConnect(item) : onOpenDetail(item.key))}
          aria-label={
            !item.canConnect
              ? `查看「${item.label}」`
              : item.meta.instantInstall
                ? `一键启用「${item.label}」`
                : `安装「${item.label}」`
          }
          title={
            item.installing
              ? "正在启用…"
              : !item.canConnect
                ? `查看「${item.label}」`
                : item.meta.instantInstall
                  ? "一键启用（免配置）"
                  : `安装「${item.label}」`
          }
          className="oc-plugin-plus-btn flex size-10 shrink-0 items-center justify-center rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 sm:size-9"
        >
          {item.installing ? (
            <Loader2 size={17} className="animate-spin" aria-hidden="true" />
          ) : (
            <Plus size={18} strokeWidth={2} aria-hidden="true" />
          )}
        </button>
      )}
    </li>
  );
}
