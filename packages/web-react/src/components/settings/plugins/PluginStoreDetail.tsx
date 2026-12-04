import { ArrowLeft, ArrowRight, ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  type PluginHeroTheme,
  type PluginStoreMeta,
  formatPluginPromptText,
} from "../../../lib/pluginStoreCatalog";
import { cn } from "../../../lib/utils";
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
  statusText?: string;
  statusTone?: StatusTone;
  /** Whether the user can toggle enable/disable (shown cleanly in top bar when connected or disabled) */
  showEnableToggle?: boolean;
  /** Optional primary action label override (e.g. "一键授权安装", "扫码授权安装", "安装插件") */
  primaryActionLabel?: string;
  /** Whether primary connect action is available */
  canConnect?: boolean;
  /** Click handler for bottom primary pill CTA when not connected (or adding account / opening connect flow) */
  onPrimaryAction?: () => void;
  /** Click handler for back button */
  onBack: () => void;
  /** Toggle plugin enablement */
  onToggleEnabled?: (enabled: boolean) => void;
  /** Clicking a sample prompt pill sends/prefills it in chat */
  onAskInChat?: (text: string) => void;
  /** Optional top notice (e.g., disabled note or preference warning) */
  notice?: ReactNode;
  /** Management slot (ProviderCard / RuntimePluginCard / LocalPluginDetail / RemoteMcp detail controls) */
  managementContent?: ReactNode;
  /** Optional secondary technical disclosure content (for unconnected plugins or technical info) */
  technicalDisclosure?: ReactNode;
  /** Label for management section heading */
  managementHeading?: string;
}

const HERO_GRADIENT_CLASS: Record<PluginHeroTheme, string> = {
  sky: "oc-plugin-hero-grad-sky",
  mint: "oc-plugin-hero-grad-mint",
  violet: "oc-plugin-hero-grad-violet",
  amber: "oc-plugin-hero-grad-amber",
  rose: "oc-plugin-hero-grad-rose",
  slate: "oc-plugin-hero-grad-slate",
};

const DESCRIPTION_COLLAPSE_LIMIT = 110;

export function PluginStoreDetail({
  slug,
  meta,
  description,
  connected,
  enabled,
  enablementKnown = true,
  toggling = false,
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

  const allowConnect = canConnect ?? Boolean(onPrimaryAction);
  const firstPrompt = meta.samplePrompts[0];
  const showInstallCta = !connected && allowConnect && Boolean(onPrimaryAction);
  const showUseInChatCta = connected && Boolean(onAskInChat) && Boolean(firstPrompt);
  const showFloatingCta = showInstallCta || showUseInChatCta;

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col pb-6">
      <header
        data-testid="plugin-detail-bar"
        className="sticky top-0 z-[var(--z-sticky)] -mx-2 mb-4 flex items-center justify-between gap-3 rounded-xl bg-bg/90 px-2 py-2 backdrop-blur-md"
      >
        <button
          type="button"
          onClick={onBack}
          aria-label="返回插件列表"
          className="oc-btn-tactile inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-fg shadow-soft transition-colors hover:border-border-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </button>

        <span className="min-w-0 flex-1 truncate text-center text-section font-semibold text-fg">
          {meta.displayName}
        </span>

        {showEnableToggle && onToggleEnabled ? (
          <div className="flex shrink-0 items-center gap-2">
            <span className="whitespace-nowrap text-meta text-muted">
              {enabled ? "已启用" : "已停用"}
            </span>
            <Switch
              checked={enabled}
              disabled={toggling || !enablementKnown}
              aria-label={`启用「${meta.displayName}」`}
              onCheckedChange={(checked) => onToggleEnabled(checked)}
            />
          </div>
        ) : (
          <div className="size-9 shrink-0" aria-hidden="true" />
        )}
      </header>

      {notice && <div className="mb-4">{notice}</div>}

      <section className="flex flex-col items-start">
        <PluginBrandIcon
          slug={slug}
          name={meta.displayName}
          brandKey={meta.brandKey}
          size="xl"
        />
        <h2 className="mt-4 text-xl font-semibold tracking-tight text-fg">
          {meta.displayName}
        </h2>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <p className="text-body text-muted">由 {meta.developer} 提供</p>
          {resolvedStatusText && (
            <span className="oc-badge-craft inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-0.5 text-caption font-medium text-muted">
              <StatusDot tone={resolvedStatusTone} />
              <span>{resolvedStatusText}</span>
            </span>
          )}
        </div>
      </section>

      {meta.samplePrompts.length > 0 && (
        <section
          data-testid="plugin-store-prompts"
          aria-label="试试这样问"
          className={cn("mt-5 rounded-2xl p-4 sm:p-5", HERO_GRADIENT_CLASS[meta.heroTheme])}
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <span className="text-meta font-semibold text-fg">试试这样问</span>
            {onAskInChat && (
              <span className="text-caption text-muted">点击即可发送到对话</span>
            )}
          </div>
          <div className="flex flex-col gap-2.5">
            {meta.samplePrompts.map((item) => {
              const promptText = formatPluginPromptText(item);
              const promptKey = `${item.mention}:${item.prompt}`;
              const pillBody = (
                <>
                  <span className="min-w-0 flex-1 text-left text-body leading-snug">
                    <span className="font-semibold text-fg">@{item.mention}</span>{" "}
                    <span className="text-muted">{item.prompt}</span>
                  </span>
                  <span
                    aria-hidden="true"
                    className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface text-fg shadow-soft"
                  >
                    <ArrowRight size={15} />
                  </span>
                </>
              );

              if (onAskInChat) {
                return (
                  <button
                    key={promptKey}
                    type="button"
                    onClick={() => onAskInChat(promptText)}
                    className="oc-plugin-prompt-pill flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {pillBody}
                  </button>
                );
              }

              return (
                <div
                  key={promptKey}
                  className="oc-plugin-prompt-pill flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3"
                >
                  {pillBody}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {fullDescription && (
        <section className="mt-5">
          <p className="text-body leading-relaxed text-muted">
            {displayedDescription}
            {isLongDescription && (
              <button
                type="button"
                onClick={() => setExpandedSlug((prev) => (prev === slug ? null : slug))}
                className="ml-1.5 inline rounded-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {descriptionExpanded ? "收起" : "更多"}
              </button>
            )}
          </p>
        </section>
      )}

      {meta.capabilities.length > 0 && (
        <section className="mt-6">
          <h3 className="text-meta font-semibold text-fg">支持能力</h3>
          <ul className="mt-2.5 flex flex-wrap gap-2">
            {meta.capabilities.map((cap) => (
              <li
                key={cap}
                className="rounded-full border border-border bg-surface px-3 py-1 text-meta text-muted"
              >
                {cap}
              </li>
            ))}
          </ul>
        </section>
      )}

      {managementContent && connected && (
        <section className="mt-6">
          <h3 className="text-meta font-semibold text-fg">
            {managementHeading ?? "账号与使用管理"}
          </h3>
          <div className="mt-2.5">{managementContent}</div>
        </section>
      )}

      {managementContent && !connected && (
        <details className="oc-surface-card group mt-6 rounded-2xl">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-meta font-medium text-fg select-none [&::-webkit-details-marker]:hidden">
            <span>高级配置与连接管理</span>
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
        <details className="group mt-4 rounded-2xl border border-border bg-surface/60">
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

      {showFloatingCta && (
        <div
          data-testid="plugin-detail-cta"
          className="pointer-events-none sticky bottom-3 z-[var(--z-sticky)] mt-6 flex justify-center pt-3"
        >
          {showInstallCta && onPrimaryAction ? (
            <button
              type="button"
              disabled={toggling}
              onClick={onPrimaryAction}
              className="oc-btn-tactile pointer-events-auto h-12 w-full max-w-md rounded-full bg-primary text-section font-semibold text-primary-fg shadow-float transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:opacity-50"
            >
              {primaryActionLabel ?? meta.connectActionLabel ?? "安装插件"}
            </button>
          ) : showUseInChatCta && onAskInChat && firstPrompt ? (
            <button
              type="button"
              onClick={() => onAskInChat(formatPluginPromptText(firstPrompt))}
              className="oc-btn-tactile pointer-events-auto h-12 w-full max-w-md rounded-full bg-primary text-section font-semibold text-primary-fg shadow-float transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:opacity-50"
            >
              在对话中使用
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
