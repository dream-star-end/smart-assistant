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
import {
  type PluginStoreMeta,
  formatPluginPromptText,
  getPluginSectionLabel,
} from "../../../lib/pluginStoreCatalog";
import type { AuthSession } from "../../../lib/types";
import { StatusDot, type StatusTone, Switch, useHeaderSlot } from "../../ui";
import { PluginBrandIcon } from "./PluginBrandIcon";
import {
  type PluginContractDisclosure,
  buildPluginContractDisclosure,
} from "./pluginContractDisclosure";

export interface PluginStoreDetailProps {
  slug: string;
  meta: PluginStoreMeta;
  /** Optional auth session for pre-install marketplace contract disclosure (auto-resolved from workspace shell when omitted). */
  auth?: AuthSession | null;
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

export function PluginStoreDetail({
  slug,
  meta,
  auth,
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
    if (!effectiveAuth || !slug || typeof api.getMarketplaceDetail !== "function") {
      setDisclosureState({ status: "idle" });
      return;
    }

    const requestEpoch = effectiveAuth.snapshot().epoch;
    setDisclosureState({ status: "loading", slug });

    void api
      .getMarketplaceDetail(effectiveAuth, slug)
      .then((detail) => {
        if (disclosureSeqRef.current !== seq || effectiveAuth.snapshot().epoch !== requestEpoch) return;
        const parsed = buildPluginContractDisclosure(detail);
        if (parsed) {
          setDisclosureState({ status: "ready", slug, disclosure: parsed });
        } else {
          setDisclosureState({ status: "unavailable", slug });
        }
      })
      .catch(() => {
        if (disclosureSeqRef.current !== seq || effectiveAuth.snapshot().epoch !== requestEpoch) return;
        setDisclosureState({ status: "error", slug });
      });
  }, [effectiveAuth, slug]);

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
  const firstPrompt = meta.samplePrompts[0];
  const showInstallCta = !connected && allowConnect && Boolean(onPrimaryAction);
  const showUseInChatCta = connected && Boolean(onAskInChat) && Boolean(firstPrompt);
  const showFloatingCta = showInstallCta || showUseInChatCta;

  const activeDisclosure =
    disclosureState.status !== "idle" && disclosureState.slug === slug ? disclosureState : null;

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

          <span className="min-w-0 flex-1 truncate text-center text-[15px] font-semibold text-fg">
            插件详情
          </span>

          {enableSwitchControl ?? <div className="size-9 shrink-0" aria-hidden="true" />}
        </header>
      )}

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

      {/* 🛡 安装前安全与能力透明披露（认证方式 / 读写权限与风险 / 允许域名 / 真实工具清单） */}
      {activeDisclosure && (
        <section
          data-testid="plugin-store-disclosure"
          aria-label="安全与能力披露"
          className="mt-7"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-[15px] font-semibold text-fg">
              <ShieldCheck size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
              <span>安全与能力披露</span>
            </h3>
            {!connected && (
              <span className="text-caption text-faint">安装前透明展示</span>
            )}
          </div>

          {activeDisclosure.status === "loading" ? (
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
          ) : activeDisclosure.status === "ready" ? (
            (() => {
              const { disclosure } = activeDisclosure;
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
              <span>
                {activeDisclosure.status === "error"
                  ? "暂未能获取该插件的认证方式、权限与工具清单，你可以继续安装，或稍后重试。"
                  : "该插件暂未提供市场签名契约，安装与连接不受影响。"}
              </span>
              {activeDisclosure.status === "error" && (
                <button
                  type="button"
                  onClick={loadDisclosure}
                  className="shrink-0 rounded-md font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  重试
                </button>
              )}
            </div>
          )}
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
