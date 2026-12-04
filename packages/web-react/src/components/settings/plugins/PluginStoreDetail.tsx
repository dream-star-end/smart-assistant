import {
  ArrowDownRight,
  ChevronDown,
  ChevronLeft,
  Lightbulb,
  Loader2,
  Sparkles,
  Zap,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  type PluginStoreMeta,
  formatPluginPromptText,
  getPluginSectionLabel,
} from "../../../lib/pluginStoreCatalog";
import { StatusDot, type StatusTone, Switch } from "../../ui";
import { PluginBrandIcon } from "./PluginBrandIcon";

export interface PluginStoreDetailProps {
  slug: string;
  meta: PluginStoreMeta;
  /** Real description text (from backend or preset), falls back to meta.description / meta.tagline */
  description: string;
  connected: boolean;
  enabled: boolean;
  enablementKnown?: boolean;
  toggling?: boolean;
  installing?: boolean;
  statusText?: string;
  statusTone?: StatusTone;
  /** Whether the user can toggle enable/disable (shown cleanly in top bar when connected or disabled) */
  showEnableToggle?: boolean;
  /** Optional primary action label override (e.g. "一键授权安装", "扫码授权安装", "安装并连接") */
  primaryActionLabel?: string;
  /** Whether primary connect action is available */
  canConnect?: boolean;
  /** Click handler for bottom primary pill CTA when not connected */
  onPrimaryAction?: () => void;
  /** Click handler for back button */
  onBack: () => void;
  /** Toggle plugin enablement */
  onToggleEnabled?: (enabled: boolean) => void;
  /** Clicking a sample prompt card sends/prefills it in chat */
  onAskInChat?: (text: string) => void;
  /** Optional top notice (e.g., disabled note or preference warning) */
  notice?: ReactNode;
  /** Management slot (ProviderCard / RuntimePluginCard / LocalPluginDetail / RemoteMcp detail controls) */
  managementContent?: ReactNode;
  /** Optional secondary technical disclosure content */
  technicalDisclosure?: ReactNode;
  /** Label for management section heading */
  managementHeading?: string;
}

const DESCRIPTION_COLLAPSE_LIMIT = 150;

export function PluginStoreDetail({
  slug,
  meta,
  description,
  connected,
  enabled,
  enablementKnown = true,
  toggling = false,
  installing = false,
  statusText,
  statusTone,
  showEnableToggle = false,
  primaryActionLabel,
  canConnect,
  onPrimaryAction,
  onBack,
  onToggleEnabled,
  onAskInChat,
  notice,
  managementContent,
  technicalDisclosure,
  managementHeading,
}: PluginStoreDetailProps) {
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);
  const descriptionExpanded = expandedSlug === slug;

  const fullDescription = (description || meta.description || meta.tagline || "").trim();
  const isLongDescription = fullDescription.length > DESCRIPTION_COLLAPSE_LIMIT;
  const displayedDescription =
    isLongDescription && !descriptionExpanded
      ? `${fullDescription.slice(0, DESCRIPTION_COLLAPSE_LIMIT).trimEnd()}…`
      : fullDescription;

  const resolvedStatusText =
    statusText ?? (connected ? (enabled ? "已连接" : "已停用") : undefined);
  const resolvedStatusTone: StatusTone =
    statusTone ?? (connected ? (enabled ? "success" : "neutral") : "neutral");

  const sectionLabel = getPluginSectionLabel(meta.section);
  const domainTags = Array.from(new Set([sectionLabel, ...meta.capabilities])).slice(0, 5);

  const allowConnect = canConnect ?? Boolean(onPrimaryAction);
  const firstPrompt = meta.samplePrompts[0];
  const showInstallCta = !connected && allowConnect && Boolean(onPrimaryAction);
  const showUseInChatCta = connected && Boolean(onAskInChat) && Boolean(firstPrompt);
  const showFloatingCta = showInstallCta || showUseInChatCta;

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col pb-8">
      {/* 顶部返回栏（对齐图 3：「< 插件详情」） */}
      <header
        data-testid="plugin-detail-bar"
        className="sticky top-0 z-[var(--z-sticky)] -mx-2 mb-5 flex items-center justify-between gap-3 rounded-xl bg-bg/90 px-2 py-2 backdrop-blur-md"
      >
        <button
          type="button"
          onClick={onBack}
          aria-label="返回插件列表"
          className="oc-btn-tactile inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-fg shadow-soft transition-colors hover:border-border-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronLeft size={18} strokeWidth={1.85} aria-hidden="true" />
        </button>

        <span className="min-w-0 flex-1 truncate text-center text-[15px] font-semibold text-fg">
          插件详情
        </span>

        {showEnableToggle && onToggleEnabled ? (
          <div className="flex shrink-0 items-center gap-2">
            <Switch
              checked={enabled}
              disabled={toggling || !enablementKnown}
              aria-label={`启用「${meta.displayName}」`}
              className="oc-plugin-switch"
              onCheckedChange={(checked) => onToggleEnabled(checked)}
            />
          </div>
        ) : (
          <div className="size-9 shrink-0" aria-hidden="true" />
        )}
      </header>

      {notice && <div className="mb-4">{notice}</div>}

      {/* 头部品牌标识（对齐图 3：左侧 64px 大品牌图标 + 名称 + 开发者/状态胶囊） */}
      <section className="flex items-center gap-4">
        <PluginBrandIcon
          slug={slug}
          name={meta.displayName}
          brandKey={meta.brandKey}
          size="xl"
        />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[22px] font-semibold tracking-tight text-fg">
            {meta.displayName}
          </h2>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded-lg bg-hover px-2.5 py-0.5 text-caption font-medium text-muted">
              {meta.developer}
            </span>
            {resolvedStatusText && (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-0.5 text-caption font-medium text-muted">
                <StatusDot tone={resolvedStatusTone} />
                <span>{resolvedStatusText}</span>
              </span>
            )}
          </div>
        </div>
      </section>

      {/* ⚡ 插件介绍 */}
      {fullDescription && (
        <section className="mt-7" aria-label="插件介绍">
          <h3 className="flex items-center gap-1.5 text-[15px] font-semibold text-fg">
            <Zap size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
            <span>插件介绍</span>
          </h3>
          <p className="mt-2.5 text-[14px] leading-[1.7] text-muted">
            {displayedDescription}
            {isLongDescription && (
              <button
                type="button"
                onClick={() => setExpandedSlug((prev) => (prev === slug ? null : slug))}
                className="ml-1.5 inline rounded-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {descriptionExpanded ? "收起" : "展开"}
              </button>
            )}
          </p>
        </section>
      )}

      {/* ✨ 擅长领域 */}
      {domainTags.length > 0 && (
        <section className="mt-7" aria-label="擅长领域">
          <h3 className="flex items-center gap-1.5 text-[15px] font-semibold text-fg">
            <Sparkles size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
            <span>擅长领域</span>
          </h3>
          <ul className="mt-3 flex flex-wrap gap-2">
            {domainTags.map((tag) => (
              <li
                key={tag}
                className="rounded-lg bg-hover px-3 py-1.5 text-meta font-medium text-muted"
              >
                {tag}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 💡 试试这样问我（对齐图 3：纯白圆角卡 + 右侧 ↘ 箭头，点击直接发回对话） */}
      {meta.samplePrompts.length > 0 && (
        <section
          data-testid="plugin-store-prompts"
          aria-label="试试这样问我"
          className="mt-7"
        >
          <h3 className="flex items-center gap-1.5 text-[15px] font-semibold text-fg">
            <Lightbulb size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
            <span>试试这样问我</span>
          </h3>
          <div className="mt-3 flex flex-col gap-2.5">
            {meta.samplePrompts.map((item) => {
              const promptText = formatPluginPromptText(item);
              const promptKey = `${item.mention}:${item.prompt}`;
              const cardContent = (
                <>
                  <span className="min-w-0 flex-1 text-left text-[14px] leading-snug text-fg/85">
                    {item.prompt}
                  </span>
                  <ArrowDownRight
                    size={16}
                    strokeWidth={1.8}
                    aria-hidden="true"
                    className="shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:translate-y-0.5 group-hover:text-fg"
                  />
                </>
              );

              if (onAskInChat) {
                return (
                  <button
                    key={promptKey}
                    type="button"
                    onClick={() => onAskInChat(promptText)}
                    className="oc-plugin-prompt-pill group flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {cardContent}
                  </button>
                );
              }

              return (
                <div
                  key={promptKey}
                  className="oc-plugin-prompt-pill flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-3.5"
                >
                  {cardContent}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 账号管理与技术权限折叠在次级区 */}
      {managementContent && (
        <details
          open={connected}
          className="oc-surface-card group mt-7 rounded-2xl"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3.5 text-meta font-semibold text-fg select-none [&::-webkit-details-marker]:hidden">
            <span>{managementHeading ?? (connected ? "账号与连接管理" : "高级配置与连接管理")}</span>
            <ChevronDown
              size={15}
              aria-hidden="true"
              className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180"
            />
          </summary>
          <div className="border-t border-border px-4 pb-4 pt-3">{managementContent}</div>
        </details>
      )}

      {technicalDisclosure && (
        <details className="group mt-3.5 rounded-2xl border border-border bg-surface/60">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-meta font-medium text-muted select-none transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
            <span>查看连接方式与权限说明</span>
            <ChevronDown
              size={15}
              aria-hidden="true"
              className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180"
            />
          </summary>
          <div className="border-t border-border px-4 pb-4 pt-3 text-meta text-muted">
            {technicalDisclosure}
          </div>
        </details>
      )}

      {/* 吸底全宽深色主按钮（对齐图 3） */}
      {showFloatingCta && (
        <div
          data-testid="plugin-detail-cta"
          className="pointer-events-none sticky bottom-3 z-[var(--z-sticky)] mt-8 flex justify-center pt-2"
        >
          {showInstallCta && onPrimaryAction ? (
            <button
              type="button"
              disabled={toggling || installing}
              onClick={onPrimaryAction}
              className="oc-btn-tactile pointer-events-auto inline-flex h-12 w-full items-center justify-center gap-2 rounded-full bg-primary text-[15px] font-semibold text-primary-fg shadow-float transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:opacity-55"
            >
              {installing && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
              <span>
                {installing
                  ? "正在安装…"
                  : (primaryActionLabel ?? meta.connectActionLabel ?? "安装并连接")}
              </span>
            </button>
          ) : showUseInChatCta && onAskInChat && firstPrompt ? (
            <button
              type="button"
              onClick={() => onAskInChat(formatPluginPromptText(firstPrompt))}
              className="oc-btn-tactile pointer-events-auto inline-flex h-12 w-full items-center justify-center rounded-full bg-primary text-[15px] font-semibold text-primary-fg shadow-float transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:opacity-55"
            >
              去使用
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
