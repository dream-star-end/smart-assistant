import {
  ArrowUpRight,
  ChevronLeft,
  Lightbulb,
  Sparkles,
  Users,
  Zap,
} from "lucide-react";
import { useEffect } from "react";
import type { Agent } from "../../lib/agents";
import type {
  ExpertCategoryId,
  ExpertTeamPreset,
} from "../../lib/expertCatalog";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { cn } from "../../lib/utils";
import { Button, IconButton, Notice, WorkspacePageShell } from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";

export interface ExpertStoreItem {
  slug: string;
  name: string;
  nickname: string;
  avatarUrl: string;
  avatarEmoji?: string | null;
  category: ExpertCategoryId;
  tagline: string;
  description: string;
  capabilities: readonly string[];
  samplePrompts: readonly string[];
  installed: boolean;
  preset: boolean;
  isDefault: boolean;
  ready: boolean;
  needsAuthorization: readonly string[];
  fromMarketplace: boolean;
  installCount?: number;
  users30d?: number;
  agent: Agent;
}

export interface ExpertDetailViewProps {
  expert?: ExpertStoreItem | null;
  team?: ExpertTeamPreset | null;
  teamMembers?: readonly ExpertStoreItem[];
  isCurrent?: boolean;
  summoning?: boolean;
  summonError?: string | null;
  pendingAuthPlugins?: readonly string[];
  pendingAuthReady?: boolean;
  onBack: () => void;
  onSummon: (prompt?: string) => void;
  onContinueSummon?: () => void;
  onOpenPluginAuth?: (pluginSlug: string) => void;
  onSelectMember?: (member: ExpertStoreItem) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
}

export function ExpertDetailView({
  expert,
  team,
  teamMembers = [],
  isCurrent = false,
  summoning = false,
  summonError = null,
  pendingAuthPlugins = [],
  pendingAuthReady,
  onBack,
  onSummon,
  onContinueSummon,
  onOpenPluginAuth,
  onSelectMember,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
}: ExpertDetailViewProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !summoning) {
        onBack();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack, summoning]);

  const isTeam = Boolean(team);
  const titleText = isTeam ? "专家团详情" : "专家详情";
  const displayName = team ? team.name : (expert?.name ?? "");
  const nickname = team ? team.nickname : (expert?.nickname ?? "");
  const slug = team ? team.id : (expert?.slug ?? "");
  const avatarUrl = team ? team.avatarUrl : (expert?.avatarUrl ?? "");
  const description = team ? team.description : (expert?.description ?? "");
  const capabilities = team ? team.capabilities : (expert?.capabilities ?? []);
  const samplePrompts = team ? team.samplePrompts : (expert?.samplePrompts ?? []);
  const needsAutoInstall = Boolean(!isTeam && expert && !expert.installed && expert.fromMarketplace);

  const authSlugs =
    pendingAuthPlugins.length > 0
      ? pendingAuthPlugins
      : (!isTeam && expert?.needsAuthorization.length ? expert.needsAuthorization : []);
  const hasJustInstalledAuthNotice = pendingAuthPlugins.length > 0;
  const authReady = hasJustInstalledAuthNotice
    ? (pendingAuthReady ?? true)
    : (isTeam ? true : (expert?.ready ?? true));
  const requiresAuthBeforeSummon = authSlugs.length > 0 && !authReady;
  const canContinueDespiteAuth = !requiresAuthBeforeSummon && hasJustInstalledAuthNotice && Boolean(onContinueSummon);

  const authNoticeActions = (() => {
    const firstSlug = authSlugs[0];
    if (!firstSlug) return undefined;
    if (onOpenPluginAuth && canContinueDespiteAuth && onContinueSummon) {
      return [
        {
          label: "去授权插件",
          onClick: () => onOpenPluginAuth(firstSlug),
        },
        {
          label: "继续召唤专家",
          onClick: onContinueSummon,
        },
      ] as const;
    }
    if (onOpenPluginAuth) {
      return [
        {
          label: "去授权插件",
          onClick: () => onOpenPluginAuth(firstSlug),
        },
      ] as const;
    }
    if (canContinueDespiteAuth && onContinueSummon) {
      return [
        {
          label: "继续召唤专家",
          onClick: onContinueSummon,
        },
      ] as const;
    }
    return undefined;
  })();

  return (
    <WorkspacePageShell
      data-testid="expert-detail-view"
      data-product-feature={PRODUCT_CAPABILITIES.agents.id}
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      maxWidth="full"
      scrollable={false}
      headerBorder="subtle"
      headerContentClassName="py-0 sm:py-0 min-h-12 sm:min-h-[52px]"
      headerLeft={
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <IconButton
            size="sm"
            shape="round"
            aria-label="返回专家列表"
            data-testid="expert-detail-back"
            onClick={onBack}
            className="size-8 shrink-0 border border-border bg-surface text-fg shadow-soft hover:bg-hover"
          >
            <ChevronLeft size={18} strokeWidth={1.85} aria-hidden="true" />
          </IconButton>
          <h1 className="truncate text-title font-semibold tracking-tight text-fg">
            {titleText}
          </h1>
        </div>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-5 pt-6 pb-8">
            {/* Hero block */}
            <section className="flex flex-col items-center text-center">
              <div className="expert-detail-avatar-wrap">
                <ExpertAvatar
                  slug={slug}
                  name={displayName}
                  avatarUrl={avatarUrl}
                  fallbackEmoji={expert?.avatarEmoji}
                  size={88}
                  shape="circle"
                />
              </div>

              <h2 className="mt-3.5 text-xl font-semibold tracking-tight text-fg">
                {displayName}
              </h2>

              <div className="mt-1.5 flex flex-wrap items-center justify-center gap-2">
                {nickname && (
                  <span className="text-meta text-faint">{nickname}</span>
                )}
                {isTeam && team && (
                  <span className="rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium text-muted">
                    {team.collabMode === "swarm" ? "蜂群协作" : "团队协作"}
                  </span>
                )}
                {isCurrent && !isTeam && (
                  <span className="rounded-full bg-accent-soft px-2.5 py-0.5 text-caption font-medium text-accent">
                    当前会话使用中
                  </span>
                )}
                {needsAutoInstall && (
                  <span className="rounded-full bg-hover px-2.5 py-0.5 text-caption font-medium text-faint">
                    社区专家 · 召唤时自动安装
                  </span>
                )}
              </div>
            </section>

            {/* Error or plugin authorization guidance */}
            {summonError && (
              <Notice tone="failed" title="召唤专家失败" data-testid="expert-summon-error">
                {summonError}
              </Notice>
            )}

            {authSlugs.length > 0 && (
              <Notice
                tone="attention"
                title={
                  requiresAuthBeforeSummon
                    ? hasJustInstalledAuthNotice
                      ? "专家已安装，请先完成必需插件授权"
                      : "该专家依赖的必需插件尚未完成授权"
                    : hasJustInstalledAuthNotice
                      ? "专家已安装，还需一步插件授权"
                      : "该专家依赖的插件尚未完成授权"
                }
                actions={authNoticeActions}
                data-testid="expert-auth-notice"
              >
                {requiresAuthBeforeSummon
                  ? `需要授权必需插件「${authSlugs.join("、")}」，完成必需插件授权后即可启用。`
                  : `需要授权插件「${authSlugs.join("、")}」以解锁完整能力；未授权前你仍可先发起基础对话，不影响其他功能使用。`}
              </Notice>
            )}

            {/* Team members */}
            {isTeam && teamMembers.length > 0 && (
              <section className="flex flex-col gap-3" aria-label="专家团成员">
                <div className="flex items-center gap-2 text-section font-semibold text-fg">
                  <Users size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
                  <h3>成员配置</h3>
                  <span className="text-caption font-normal text-faint">
                    {teamMembers.length} 位专家协同
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {teamMembers.map((member) => (
                    <button
                      key={member.slug}
                      type="button"
                      onClick={() => onSelectMember?.(member)}
                      disabled={!onSelectMember}
                      className={cn(
                        "inline-flex items-center gap-2 rounded-full border border-border bg-surface py-1 pl-1.5 pr-3 text-meta text-fg shadow-soft transition-colors",
                        onSelectMember && "hover:border-border-strong hover:bg-hover",
                      )}
                    >
                      <ExpertAvatar
                        slug={member.slug}
                        name={member.name}
                        avatarUrl={member.avatarUrl}
                        size={24}
                        shape="circle"
                      />
                      <span className="font-medium">{member.name}</span>
                      <span className="text-caption text-faint">{member.nickname}</span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* 能力介绍 */}
            <section className="flex flex-col gap-2.5" aria-label="能力介绍">
              <div className="flex items-center gap-2 text-section font-semibold text-fg">
                <Zap size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
                <h3>能力介绍</h3>
              </div>
              <p className="text-body leading-relaxed text-muted">{description}</p>
            </section>

            {/* 擅长领域 */}
            {capabilities.length > 0 && (
              <section className="flex flex-col gap-2.5" aria-label="擅长领域">
                <div className="flex items-center gap-2 text-section font-semibold text-fg">
                  <Sparkles size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
                  <h3>擅长领域</h3>
                </div>
                <div className="flex flex-wrap gap-2">
                  {capabilities.map((cap) => (
                    <span key={cap} className="expert-detail-cap-pill">
                      {cap}
                    </span>
                  ))}
                </div>
              </section>
            )}

            {/* 试试这样问我 */}
            {samplePrompts.length > 0 && (
              <section className="flex flex-col gap-3" aria-label="试试这样问我">
                <div className="flex items-center gap-2 text-section font-semibold text-fg">
                  <Lightbulb size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
                  <h3>试试这样问我</h3>
                </div>
                <div className="flex flex-col gap-2.5">
                  {samplePrompts.slice(0, 3).map((prompt, index) => (
                    <button
                      key={prompt}
                      type="button"
                      disabled={summoning || requiresAuthBeforeSummon}
                      data-testid={`expert-sample-prompt-${index}`}
                      onClick={() => onSummon(prompt)}
                      className="expert-prompt-card"
                    >
                      <span className="text-body leading-relaxed text-muted">
                        “{prompt}”
                      </span>
                      <ArrowUpRight
                        size={17}
                        strokeWidth={1.85}
                        aria-hidden="true"
                        className="expert-prompt-arrow"
                      />
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>

        {/* Sticky bottom CTA bar */}
        <div className="expert-detail-sticky-bar">
          <div className="mx-auto w-full max-w-2xl">
            <Button
              variant="primary"
              size="lg"
              loading={summoning}
              disabled={requiresAuthBeforeSummon}
              data-testid="expert-summon-button"
              onClick={() => onSummon()}
              className="h-12 w-full rounded-xl text-section font-semibold shadow-soft"
            >
              {isTeam ? (
                <Users size={17} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <Sparkles size={17} strokeWidth={1.9} aria-hidden="true" />
              )}
              <span>
                {requiresAuthBeforeSummon
                  ? "完成必需插件授权后即可启用"
                  : summoning
                    ? needsAutoInstall
                      ? "正在安装并召唤…"
                      : "正在召唤…"
                    : isTeam
                      ? "召唤专家团"
                      : "召唤专家"}
              </span>
            </Button>
          </div>
        </div>
      </div>
    </WorkspacePageShell>
  );
}
