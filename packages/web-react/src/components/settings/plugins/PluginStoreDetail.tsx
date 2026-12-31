import "../../../styles/plugin-store.css";
import {
  ArrowDownRight,
  ChevronDown,
  ChevronLeft,
  Globe,
  KeyRound,
  Lightbulb,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wrench,
  Zap,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../../lib/api";
import { useDeveloperMode } from "../../../lib/developerMode";
import {
  type PluginStoreMeta,
  formatPluginPromptText,
  getPluginSectionLabel,
} from "../../../lib/pluginStoreCatalog";
import type { AuthSession } from "../../../lib/types";
import { StatusDot, type StatusTone, Switch, useHeaderSlot } from "../../ui";
import { PluginBrandIcon } from "./PluginBrandIcon";
import { StudioExampleCards, type StudioExample } from "./StudioExamples";
import {
  type PluginContractDisclosure,
  buildPluginContractDisclosure,
} from "./pluginContractDisclosure";

export interface DiscoveredPluginTool {
  name: string;
  description?: string;
}

export interface PluginStoreDetailProps {
  slug: string;
  meta: PluginStoreMeta;
  /** Optional auth session for pre-install marketplace contract disclosure (auto-resolved from workspace shell when omitted). */
  auth?: AuthSession | null;
  /** Whether to query marketplace contract disclosure (disable for Remote MCP presets, custom MCP servers, and local plugins). */
  enableMarketplaceDisclosure?: boolean;
  /** Real tools discovered via live MCP probe (shown cleanly below capabilities when connected). */
  discoveredTools?: ReadonlyArray<DiscoveredPluginTool>;
  /** Real description text (from backend or preset), falls back to meta.description / meta.tagline */
  description: string;
  connected: boolean;
  enabled: boolean;
  enablementKnown?: boolean;
  toggling?: boolean;
  installing?: boolean;
  /** Optional loading label while installing (defaults to "正在启用…" for instant plugins or "正在安装…") */
  installingLabel?: string;
  statusText?: string;
  statusTone?: StatusTone;
  /** Whether the user can toggle enable/disable (shown cleanly in top bar when connected or disabled) */
  showEnableToggle?: boolean;
  /** Optional primary action label override (e.g. "一键启用", "一键授权安装", "扫码授权安装", "安装并连接") */
  primaryActionLabel?: string;
  /** Whether primary connect action is available */
  canConnect?: boolean;
  /** Click handler for bottom primary pill CTA when not connected */
  onPrimaryAction?: () => void;
  /** Click handler for back button */
  onBack: () => void;
  /** Toggle plugin enablement */
  onToggleEnabled?: (enabled: boolean) => void;
  /** Prefill a chat draft; only the user submits it. */
  onAskInChat?: (text: string) => void;
  /** Only supplied by StoreSkillPlugin for a verified, active studio skill. */
  studioExamples?: readonly StudioExample[];
  /** Optional top notice (e.g., disabled note or preference warning) */
  notice?: ReactNode;
  /** Management slot (ProviderCard / RuntimePluginCard / LocalPluginDetail / RemoteMcp detail controls) */
  managementContent?: ReactNode;
  /** Whether management collapsible section starts expanded (default collapsed for visual calm) */
  defaultManagementOpen?: boolean;
  /** Optional secondary technical disclosure content */
  technicalDisclosure?: ReactNode;
  /** Label for management section heading */
  managementHeading?: string;
}

const DESCRIPTION_COLLAPSE_LIMIT = 150;
const DEFAULT_VISIBLE_TOOLS = 4;
const PLUGIN_WORKSPACE_AUTH_KEY = Symbol.for("openclaude.pluginsWorkspace.auth");

type AuthCarryingElement = HTMLElement & {
  [PLUGIN_WORKSPACE_AUTH_KEY]?: AuthSession | null;
};

type DisclosureState =
  | { status: "idle" }
  | { status: "loading"; slug: string }
  | { status: "ready"; slug: string; disclosure: PluginContractDisclosure }
  | { status: "unavailable"; slug: string }
  | { status: "error"; slug: string };

function readSlotAuth(slot: HTMLElement | null): AuthSession | null {
  if (!slot) return null;
  return (slot as AuthCarryingElement)[PLUGIN_WORKSPACE_AUTH_KEY] ?? null;
}

type PluginSamplePromptsSectionProps = {
  samplePrompts: PluginStoreMeta["samplePrompts"];
  studioExamples?: readonly StudioExample[];
  connected: boolean;
  enabled: boolean;
  allowConnect: boolean;
  toggling: boolean;
  installing: boolean;
  onPrimaryAction?: () => void;
  onAskInChat?: (text: string) => void;
};

function PluginSamplePromptsSection({
  samplePrompts,
  studioExamples,
  connected,
  enabled,
  allowConnect,
  toggling,
  installing,
  onPrimaryAction,
  onAskInChat,
}: PluginSamplePromptsSectionProps) {
  if (samplePrompts.length === 0) return null;
  return (
    <section data-testid="plugin-store-prompts" aria-label="试试这样问我" className="mt-7">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-title font-semibold text-fg">
          <Lightbulb size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
          <span>试试这样问我</span>
        </h3>
        {(!connected || !enabled) && (
          <span className="text-caption text-faint">
            {allowConnect && onPrimaryAction
              ? "点击示例将先引导安装并启用该插件"
              : "安装并启用后即可一键试用"}
          </span>
        )}
      </div>
      <div className="mt-3 flex flex-col gap-2.5">
        {studioExamples && onAskInChat ? (
          <StudioExampleCards examples={studioExamples} onAskInChat={onAskInChat} />
        ) : samplePrompts.map((item) => {
          const promptText = formatPluginPromptText(item);
          const promptKey = `${item.mention}:${item.prompt}`;
          const canTryNow = connected && enabled && Boolean(onAskInChat);
          const canGuideInstall = (!connected || !enabled) && allowConnect && Boolean(onPrimaryAction);
          const cardContent = (
            <>
              <span className="min-w-0 flex-1 text-left text-sm leading-snug text-fg/85">
                {item.prompt}
              </span>
              {canGuideInstall ? (
                <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted transition-colors group-hover:bg-accent-soft group-hover:text-accent">
                  {!connected ? "先安装试用" : "先启用试用"}
                </span>
              ) : (
                <ArrowDownRight
                  size={16}
                  strokeWidth={1.8}
                  aria-hidden="true"
                  className="shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:translate-y-0.5 group-hover:text-fg"
                />
              )}
            </>
          );

          if (canTryNow && onAskInChat) {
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

          if (canGuideInstall && onPrimaryAction) {
            return (
              <button
                key={promptKey}
                type="button"
                disabled={toggling || installing}
                onClick={onPrimaryAction}
                className="oc-plugin-prompt-pill group flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              >
                {cardContent}
              </button>
            );
          }

          return (
            <div
              key={promptKey}
              className="oc-plugin-prompt-pill flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-3.5 opacity-75"
            >
              {cardContent}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function PluginStoreDetail({
  slug,
  meta,
  auth,
  enableMarketplaceDisclosure = true,
  discoveredTools,
  description,
  connected,
  enabled,
  enablementKnown = true,
  toggling = false,
  installing = false,
  installingLabel,
  statusText,
  statusTone,
  showEnableToggle = false,
  primaryActionLabel,
  canConnect,
  onPrimaryAction,
  onBack,
  onToggleEnabled,
  onAskInChat,
  studioExamples,
  notice,
  managementContent,
  defaultManagementOpen = false,
  technicalDisclosure,
  managementHeading,
}: PluginStoreDetailProps) {
  const headerSlot = useHeaderSlot();
  const effectiveAuth = auth ?? readSlotAuth(headerSlot);

  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);
  const [toolsExpandedSlug, setToolsExpandedSlug] = useState<string | null>(null);
  const [disclosureState, setDisclosureState] = useState<DisclosureState>({ status: "idle" });
  const disclosureSeqRef = useRef(0);

  const descriptionExpanded = expandedSlug === slug;
  const toolsExpanded = toolsExpandedSlug === slug;

  const loadDisclosure = useCallback(() => {
    const seq = ++disclosureSeqRef.current;
    if (
      !enableMarketplaceDisclosure ||
      !effectiveAuth ||
      !slug ||
      typeof api.getMarketplaceDetail !== "function"
    ) {
      setDisclosureState({ status: "idle" });
      return;
    }

    const requestEpoch = effectiveAuth.snapshot().epoch;
    setDisclosureState({ status: "loading", slug });

    void api
      .getMarketplaceDetail(effectiveAuth, slug)
      .then((detail) => {
        if (disclosureSeqRef.current !== seq || effectiveAuth.snapshot().epoch !== requestEpoch) {
          return;
        }
        const parsed = buildPluginContractDisclosure(detail);
        if (parsed) {
          setDisclosureState({ status: "ready", slug, disclosure: parsed });
        } else {
          setDisclosureState({ status: "unavailable", slug });
        }
      })
      .catch(() => {
        if (disclosureSeqRef.current !== seq || effectiveAuth.snapshot().epoch !== requestEpoch) {
          return;
        }
        setDisclosureState({ status: "error", slug });
      });
  }, [effectiveAuth, enableMarketplaceDisclosure, slug]);

  useEffect(() => {
    loadDisclosure();
    return () => {
      disclosureSeqRef.current += 1;
    };
  }, [loadDisclosure]);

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
  const [developerMode] = useDeveloperMode();
  const examples = connected && enabled && enablementKnown && !toggling && !installing && onAskInChat
    ? studioExamples : undefined;
  const firstPrompt = examples?.[0] ?? meta.samplePrompts[0];
  const fallbackUsePrompt = `帮我用 ${meta.displayName} 处理一个任务`;
  const showInstallCta = (!connected || !enabled) && allowConnect && Boolean(onPrimaryAction);
  const showUseInChatCta = connected && enabled && Boolean(onAskInChat);
  const showFloatingCta = showInstallCta || showUseInChatCta;

  // 彻底隐藏无市场契约（status === "unavailable"）的灰色噪声条；
  // 仅在 ready 时渲染透明披露卡，或在未安装且需要市场披露的插件出错/加载中展示骨架/重试条。
  const visibleDisclosure =
    enableMarketplaceDisclosure &&
    disclosureState.status !== "idle" &&
    disclosureState.slug === slug &&
    (disclosureState.status === "ready" ||
      (!connected && (disclosureState.status === "loading" || disclosureState.status === "error")))
      ? disclosureState
      : null;

  const readyTools = connected && discoveredTools && discoveredTools.length > 0 ? discoveredTools : null;

  const resolvedInstallingLabel =
    installingLabel ?? (meta.instantInstall ? "正在启用…" : "正在安装…");

  const enableSwitchControl =
    showEnableToggle && onToggleEnabled ? (
      <div className="flex shrink-0 items-center gap-2">
        <Switch
          checked={enabled}
          disabled={toggling || !enablementKnown}
          aria-label={`启用「${meta.displayName}」`}
          className="oc-plugin-switch"
          onCheckedChange={(checked) => onToggleEnabled(checked)}
        />
      </div>
    ) : null;

  const shellHeaderBar = headerSlot
    ? createPortal(
        <div
          data-testid="plugin-detail-bar"
          className="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5"
        >
          <button
            type="button"
            onClick={onBack}
            aria-label="返回插件列表"
            title="返回插件列表"
            className="oc-btn-tactile inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-meta font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <ChevronLeft size={16} strokeWidth={1.85} aria-hidden="true" />
            <span className="hidden sm:inline">插件</span>
          </button>
          <span aria-hidden="true" className="hidden text-border-strong sm:inline">
            /
          </span>
          <h1 className="min-w-0 truncate text-title font-semibold tracking-tight text-fg">
            插件详情
          </h1>
          {enableSwitchControl && <div className="ml-auto shrink-0">{enableSwitchControl}</div>}
        </div>,
        headerSlot,
      )
    : null;

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col pb-8">
      {shellHeaderBar}

      {/* 无外层 WorkspacePageShell 插槽时降级为正文流畅头部（不吸顶，避免双 sticky 挤压） */}
      {!headerSlot && (
        <header
          data-testid="plugin-detail-bar"
          className="mb-5 flex items-center justify-between gap-3 py-1"
        >
          <button
            type="button"
            onClick={onBack}
            aria-label="返回插件列表"
            title="返回插件列表"
            className="oc-btn-tactile inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-fg shadow-soft transition-colors hover:border-border-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeft size={18} strokeWidth={1.85} aria-hidden="true" />
          </button>

          <span className="min-w-0 flex-1 truncate text-center text-title font-semibold text-fg">
            插件详情
          </span>

          {enableSwitchControl ?? <div className="size-9 shrink-0" aria-hidden="true" />}
        </header>
      )}

      {notice && <div className="mb-4">{notice}</div>}

      {/* 头部品牌标识 */}
      <section className="flex items-center gap-4">
        <PluginBrandIcon
          slug={slug}
          name={meta.displayName}
          brandKey={meta.brandKey}
          size="xl"
        />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-2xl font-semibold tracking-tight text-fg">
            {meta.displayName}
          </h2>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded-lg bg-hover px-2.5 py-0.5 text-caption font-medium text-muted">
              {meta.developer}
            </span>
            {!connected && (meta.instantInstall || meta.badgeText) && (
              <span className="inline-flex items-center rounded-lg bg-success-soft/85 px-2.5 py-0.5 text-caption font-medium text-success">
                {meta.badgeText ?? "免配置"} · 即装即用
              </span>
            )}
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
          <h3 className="flex items-center gap-1.5 text-title font-semibold text-fg">
            <Zap size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
            <span>插件介绍</span>
          </h3>
          <p className="mt-2.5 text-sm leading-[1.7] text-muted">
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
          <h3 className="flex items-center gap-1.5 text-title font-semibold text-fg">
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

      {/* 🔧 已连接 Remote MCP 实测探测到的能力清单（清爽折叠列表） */}
      {readyTools && (
        <details
          data-testid="plugin-discovered-tools"
          open={readyTools.length <= DEFAULT_VISIBLE_TOOLS}
          className="group mt-6 rounded-2xl border border-border bg-surface/80"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-meta font-semibold text-fg select-none transition-colors hover:bg-hover/40 [&::-webkit-details-marker]:hidden">
            <span className="flex items-center gap-2">
              <Wrench size={15} strokeWidth={1.85} aria-hidden="true" className="text-accent" />
              <span>已就绪能力（共 {readyTools.length} 项）</span>
            </span>
            <ChevronDown
              size={15}
              aria-hidden="true"
              className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180"
            />
          </summary>
          <ul className="max-h-64 divide-y divide-border/65 overflow-y-auto border-t border-border/75 px-4 py-1">
            {readyTools.map((tool) => (
              <li key={tool.name} className="flex flex-col gap-0.5 py-2.5">
                {developerMode || !tool.description ? (
                  <>
                    <span className="font-mono text-caption font-semibold text-fg">{tool.name}</span>
                    {tool.description && (
                      <p className="text-caption leading-relaxed text-muted">{tool.description}</p>
                    )}
                  </>
                ) : (
                  <>
                    <span className="text-meta font-medium text-fg">{tool.description}</span>
                    <span className="font-mono text-micro text-faint">{tool.name}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}

      {/* 🛡 安装前安全与能力透明披露（仅社区市场含契约插件显示） */}
      {visibleDisclosure && (
        <section
          data-testid="plugin-store-disclosure"
          aria-label="安全与能力披露"
          className="mt-7"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-title font-semibold text-fg">
              <ShieldCheck size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
              <span>安全与能力披露</span>
            </h3>
            {!connected && <span className="text-caption text-faint">安装前透明展示</span>}
          </div>

          {visibleDisclosure.status === "loading" ? (
            <div
              data-testid="plugin-disclosure-skeleton"
              aria-busy="true"
              aria-label="正在加载安全与工具披露"
              className="mt-3 flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4"
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="h-12 animate-pulse rounded-xl bg-skeleton/80" />
                <div className="h-12 animate-pulse rounded-xl bg-skeleton/80" />
              </div>
              <div className="h-8 w-2/3 animate-pulse rounded-lg bg-skeleton/70" />
              <div className="h-14 animate-pulse rounded-xl bg-skeleton/70" />
            </div>
          ) : visibleDisclosure.status === "ready" ? (
            (() => {
              const { disclosure } = visibleDisclosure;
              const hasMoreTools = disclosure.tools.length > DEFAULT_VISIBLE_TOOLS;
              const visibleTools =
                hasMoreTools && !toolsExpanded
                  ? disclosure.tools.slice(0, DEFAULT_VISIBLE_TOOLS)
                  : disclosure.tools;

              return (
                <div className="mt-3 flex flex-col gap-4 rounded-2xl border border-border bg-surface p-4">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div
                      data-testid="plugin-disclosure-auth"
                      className="flex flex-col gap-1 rounded-xl border border-border/70 bg-bg/50 px-3 py-2.5"
                    >
                      <span className="flex items-center gap-1.5 text-caption font-medium text-faint">
                        <KeyRound size={13} aria-hidden="true" />
                        <span>认证方式</span>
                      </span>
                      <span className="text-body font-semibold text-fg">
                        {disclosure.authLabel}
                      </span>
                      <span className="text-caption leading-relaxed text-muted">
                        {disclosure.authHint}
                      </span>
                    </div>

                    <div
                      data-testid="plugin-disclosure-permissions"
                      className="flex flex-col gap-1 rounded-xl border border-border/70 bg-bg/50 px-3 py-2.5"
                    >
                      <span className="flex items-center gap-1.5 text-caption font-medium text-faint">
                        {disclosure.hasSensitiveWrite ? (
                          <ShieldAlert size={13} aria-hidden="true" className="text-warning" />
                        ) : (
                          <ShieldCheck size={13} aria-hidden="true" className="text-success" />
                        )}
                        <span>权限范围</span>
                      </span>
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={
                            disclosure.hasSensitiveWrite
                              ? "inline-flex items-center rounded-md bg-warning-soft px-2 py-0.5 text-caption font-semibold text-warning"
                              : disclosure.readCount > 0
                                ? "inline-flex items-center rounded-md bg-success-soft px-2 py-0.5 text-caption font-semibold text-success"
                                : "inline-flex items-center rounded-md bg-hover px-2 py-0.5 text-caption font-medium text-muted"
                          }
                        >
                          {disclosure.permissionSummary}
                        </span>
                      </span>
                      {!disclosure.hasSensitiveWrite && (
                        <span className="text-caption leading-relaxed text-muted">
                          {disclosure.riskHint}
                        </span>
                      )}
                    </div>
                  </div>

                  {disclosure.hasSensitiveWrite && (
                    <div
                      role="note"
                      data-testid="plugin-disclosure-risk-warning"
                      className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning-soft px-3 py-2.5 text-caption leading-relaxed text-warning"
                    >
                      <ShieldAlert size={15} aria-hidden="true" className="mt-0.5 shrink-0" />
                      <span>{disclosure.riskHint}</span>
                    </div>
                  )}

                  <div data-testid="plugin-disclosure-origins" className="flex flex-col gap-1.5">
                    <span className="flex items-center gap-1.5 text-caption font-medium text-faint">
                      <Globe size={13} aria-hidden="true" />
                      <span>允许访问的外部域名</span>
                    </span>
                    {disclosure.approvedOrigins.length > 0 ? (
                      <ul className="flex flex-wrap gap-1.5">
                        {disclosure.approvedOrigins.map((origin) => (
                          <li
                            key={origin}
                            className="rounded-md border border-border bg-bg/60 px-2 py-0.5 font-mono text-caption text-fg"
                          >
                            {origin}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-caption text-muted">
                        无外部网络访问（仅本地或平台内运行）
                      </p>
                    )}
                  </div>

                  <div data-testid="plugin-disclosure-tools" className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-caption font-medium text-faint">
                        <Wrench size={13} aria-hidden="true" />
                        <span>真实工具清单</span>
                      </span>
                      <span className="text-caption tabular-nums text-faint">
                        共 {disclosure.tools.length} 项
                      </span>
                    </div>

                    {disclosure.tools.length === 0 ? (
                      <p className="text-caption text-muted">暂未声明可用工具清单</p>
                    ) : (
                      <>
                        <ul className="flex flex-col divide-y divide-border/70 rounded-xl border border-border/70 bg-bg/40">
                          {visibleTools.map((tool) => (
                            <li key={tool.id} className="flex flex-col gap-1 px-3 py-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <span className="text-meta font-semibold text-fg">
                                    {tool.displayName}
                                  </span>
                                  {tool.id !== tool.displayName && (
                                    <code className="rounded bg-hover px-1.5 py-0.5 font-mono text-micro text-faint">
                                      {tool.id}
                                    </code>
                                  )}
                                </span>
                                <span
                                  className={
                                    tool.isSensitive
                                      ? "shrink-0 rounded-md bg-warning-soft px-1.5 py-0.5 text-micro font-medium text-warning"
                                      : "shrink-0 rounded-md bg-hover px-1.5 py-0.5 text-micro font-medium text-muted"
                                  }
                                >
                                  {tool.effectLabel}
                                </span>
                              </div>
                              <p className="text-caption leading-relaxed text-muted">
                                {tool.description}
                              </p>
                            </li>
                          ))}
                        </ul>

                        {hasMoreTools && (
                          <button
                            type="button"
                            data-testid="plugin-disclosure-tools-toggle"
                            aria-expanded={toolsExpanded}
                            onClick={() =>
                              setToolsExpandedSlug((prev) => (prev === slug ? null : slug))
                            }
                            className="inline-flex w-fit items-center gap-1 rounded-md px-1 py-0.5 text-caption font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span>
                              {toolsExpanded
                                ? "收起工具清单"
                                : `展开全部 ${disclosure.tools.length} 项工具（还有 ${disclosure.tools.length - DEFAULT_VISIBLE_TOOLS} 项）`}
                            </span>
                            <ChevronDown
                              size={13}
                              aria-hidden="true"
                              className={
                                toolsExpanded
                                  ? "rotate-180 transition-transform duration-150"
                                  : "transition-transform duration-150"
                              }
                            />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })()
          ) : (
            <div
              data-testid="plugin-disclosure-fallback"
              className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-surface/60 px-4 py-3 text-caption text-muted"
            >
              <span>暂未能获取该插件的认证方式、权限与工具清单，你可以继续安装，或稍后重试。</span>
              <button
                type="button"
                onClick={loadDisclosure}
                className="shrink-0 rounded-md font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                重试
              </button>
            </div>
          )}
        </section>
      )}

      {/* 💡 试试这样问我 */}
      <PluginSamplePromptsSection
        samplePrompts={examples ?? meta.samplePrompts}
        studioExamples={examples}
        connected={connected}
        enabled={enabled}
        allowConnect={allowConnect}
        toggling={toggling}
        installing={installing}
        onPrimaryAction={onPrimaryAction}
        onAskInChat={onAskInChat}
      />

      {/* 连接与账号管理（默认折叠收口，减少视觉噪音） */}
      {managementContent && (
        <details
          data-testid="plugin-detail-management"
          open={defaultManagementOpen}
          className="group mt-7 rounded-2xl border border-border/80 bg-surface/65"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-meta font-medium text-muted select-none transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
            <span>{managementHeading ?? (connected ? "账号与连接管理" : "高级配置与连接管理")}</span>
            <ChevronDown
              size={15}
              aria-hidden="true"
              className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180"
            />
          </summary>
          <div className="border-t border-border/75 px-4 pb-4 pt-3">{managementContent}</div>
        </details>
      )}

      {technicalDisclosure && (
        <details className="group mt-3 rounded-2xl border border-border/70 bg-surface/50">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-meta font-medium text-muted select-none transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
            <span>服务来源与安全说明</span>
            <ChevronDown
              size={15}
              aria-hidden="true"
              className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180"
            />
          </summary>
          <div className="border-t border-border/70 px-4 pb-4 pt-3 text-meta text-muted">
            {technicalDisclosure}
          </div>
        </details>
      )}

      {/* 吸底全宽深色主按钮 */}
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
              className="oc-btn-tactile pointer-events-auto inline-flex h-12 w-full items-center justify-center gap-2 rounded-full bg-primary text-title font-semibold text-primary-fg shadow-float transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:opacity-55"
            >
              {installing && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
              <span>
                {installing
                  ? resolvedInstallingLabel
                  : (primaryActionLabel ?? meta.connectActionLabel ?? "安装并连接")}
              </span>
            </button>
          ) : showUseInChatCta && onAskInChat ? (
            <button
              type="button"
              onClick={() =>
                onAskInChat(firstPrompt ? formatPluginPromptText(firstPrompt) : fallbackUsePrompt)
              }
              className="oc-btn-tactile pointer-events-auto inline-flex h-12 w-full items-center justify-center rounded-full bg-primary text-title font-semibold text-primary-fg shadow-float transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:opacity-55"
            >
              去使用
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
