import {
  ArrowUpCircle,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  Layers,
  Lightbulb,
  Lock,
  MoreHorizontal,
  Pencil,
  Scale,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Users,
  Zap,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useProjectScope } from "../../hooks/useProjectScope";
import type { Agent } from "../../lib/agents";
import { useDeveloperMode } from "../../lib/developerMode";
import {
  EXPERT_TEAM_EXECUTION_MODE_LABELS,
  type ExpertCategoryId,
  type ExpertTeamPreset,
} from "../../lib/expertCatalog";
import {
  PLUGIN_STORE_CATALOG,
  type PluginBrandKey,
  getPluginStoreMeta,
  resolvePluginBrandKey,
} from "../../lib/pluginStoreCatalog";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { isWorkScope } from "../../lib/projectScope";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Notice,
  WorkspacePageShell,
} from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import { AgentProjectPreview } from "./AgentProjectPreview";
import { ExpertManifestSection } from "./ExpertManifestSection";

const TEAM_ROLE_LABELS: Record<string, string> = {
  coordinator: "统筹协调",
  planner: "方案规划",
  researcher: "资料调研",
  analyst: "数据分析",
  writer: "内容撰写",
  editor: "润色校对",
  reviewer: "评审把关",
  verifier: "核验把关",
  critic: "风险挑刺",
  architect: "架构设计",
  coder: "工程实现",
  developer: "研发实现",
  tester: "质量测试",
  designer: "交互设计",
  "fact-checker": "事实核查",
  strategist: "策略参谋",
  synthesizer: "总结汇总",
};

function formatTeamRoleLabel(role: string): string {
  const key = role.trim().toLowerCase();
  return TEAM_ROLE_LABELS[key] ?? role;
}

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
  source?: "default" | "preset" | "marketplace" | "private";
  model?: string | null;
  version?: string | null;
  latestVersion?: string | null;
  latestVersionId?: string | null;
  hasUpdate?: boolean;
  installCount?: number;
  users30d?: number;
  agent: Agent;
}

export interface ExpertDetailViewProps {
  auth?: AuthSession | null;
  expert?: ExpertStoreItem | null;
  team?: ExpertTeamPreset | null;
  teamMembers?: readonly ExpertStoreItem[];
  isCurrent?: boolean;
  summoning?: boolean;
  updating?: boolean;
  uninstalling?: boolean;
  summonError?: string | null;
  actionError?: string | null;
  pendingAuthPlugins?: readonly string[];
  pendingAuthReady?: boolean;
  onBack: () => void;
  onSummon: (prompt?: string) => void;
  onContinueSummon?: () => void;
  onOpenPluginAuth?: (pluginSlug: string) => void;
  onSelectMember?: (member: ExpertStoreItem) => void;
  onUpdate?: (expert: ExpertStoreItem) => void;
  onUninstall?: (expert: ExpertStoreItem) => void;
  onEditPrivate?: (expert: ExpertStoreItem) => void;
  onDeletePrivate?: (expert: ExpertStoreItem) => void;
  onPublishToCommunity?: (expert: ExpertStoreItem) => void;
  developerMode?: boolean;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
}

const PLUGIN_AUTH_SLUG_ALIASES: Readonly<Record<string, string>> = {
  "feishu-docs": "飞书文档",
  "lark-docs": "飞书文档",
  "feishu-calendar": "飞书日程",
  "feishu-bitable": "飞书多维表格",
  "dingtalk-docs": "钉钉文档",
  "wecom-docs": "企业微信文档",
  "google-calendar": "Google 日历",
  "google-gmail": "Gmail",
  "google-drive": "Google 云端硬盘",
};

const PLUGIN_BRAND_DISPLAY_NAMES: Readonly<Partial<Record<PluginBrandKey, string>>> = {
  github: "GitHub",
  notion: "Notion",
  feishu: "飞书",
  gmail: "Gmail",
  gdrive: "Google Drive",
  mail: "邮箱",
  webdav: "网盘与云存储",
  amap: "高德地图",
  baidu: "百度地图",
  tencent: "腾讯地图",
  bailian: "阿里云百炼",
  bocha: "博查联网搜索",
  dingtalk: "钉钉",
  wecom: "企业微信",
  modelscope: "魔搭工具箱",
  zsxq: "知识星球",
  weibo: "微博",
  zhihu: "知乎",
  bili: "哔哩哔哩",
  douyin: "抖音",
  literature: "学术文献库",
  finance: "行情数据",
  linear: "Linear",
};

const PLUGIN_SUFFIX_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|[-_])docs?$/, "文档"],
  [/(?:^|[-_])calendar$/, "日程"],
  [/(?:^|[-_])(?:bitable|sheets?)$/, "表格"],
  [/(?:^|[-_])drive$/, "云盘"],
  [/(?:^|[-_])mail$/, "邮箱"],
  [/(?:^|[-_])search$/, "搜索"],
  [/(?:^|[-_])maps?$/, "地图"],
];

const UPPERCASE_ACRONYMS = new Set([
  "ai",
  "api",
  "crm",
  "erp",
  "hr",
  "oa",
  "pdf",
  "rss",
  "sms",
  "sql",
  "sso",
]);

function formatFallbackPluginSlug(raw: string): string {
  const sanitized = getPluginStoreMeta(raw).displayName.trim() || raw.trim();
  if (/[^\p{ASCII}]/u.test(sanitized)) return sanitized;
  if (!/[-_]/.test(sanitized)) return sanitized;
  const cleaned = sanitized.replace(/(?:[-_](?:official[-_])?mcp|[-_]server)$/i, "").trim() || sanitized;
  const parts = cleaned
    .split(/[-_\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return raw.trim();
  return parts
    .map((part) => {
      const lower = part.toLowerCase();
      if (UPPERCASE_ACRONYMS.has(lower)) return lower.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export function formatPluginAuthDisplayName(slug: string): string {
  const trimmed = slug.trim();
  if (!trimmed) return "";
  const normalized = trimmed.toLowerCase();

  const curated = PLUGIN_STORE_CATALOG[normalized];
  if (curated) return curated.displayName;

  const alias = PLUGIN_AUTH_SLUG_ALIASES[normalized];
  if (alias) return alias;

  const brand = resolvePluginBrandKey(normalized);
  if (brand !== "generic") {
    const brandName = PLUGIN_BRAND_DISPLAY_NAMES[brand];
    if (brandName) {
      for (const [pattern, suffix] of PLUGIN_SUFFIX_LABELS) {
        if (pattern.test(normalized) && !brandName.includes(suffix)) {
          return `${brandName}${suffix}`;
        }
      }
      return brandName;
    }
  }

  return formatFallbackPluginSlug(trimmed);
}

function ExpertProjectContextDisclosure({
  auth,
  agentId,
}: {
  auth: AuthSession;
  agentId: string;
}) {
  const { scope } = useProjectScope();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const inWorkScope = isWorkScope(scope) && Boolean(scope.workProject?.id);

  return (
    <section
      aria-label="高级 / 项目上下文"
      data-testid="expert-advanced-context-section"
      className="overflow-hidden rounded-xl border border-border bg-surface"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        data-testid="expert-project-context-toggle"
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-hover/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Layers size={15} strokeWidth={1.85} aria-hidden="true" className="shrink-0 text-muted" />
          <span className="text-section font-semibold text-fg">高级 / 项目上下文</span>
          {inWorkScope && scope.workProject?.name && (
            <span className="truncate text-caption text-faint">· {scope.workProject.name}</span>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 text-caption text-muted">
          <span>{open ? "收起" : "查看"}</span>
          <ChevronDown
            size={14}
            strokeWidth={1.85}
            aria-hidden="true"
            className={cn("transition-transform duration-150", open && "rotate-180")}
          />
        </span>
      </button>
      {open && (
        <div id={panelId}>
          {inWorkScope ? (
            <AgentProjectPreview auth={auth} agentId={agentId} />
          ) : (
            <div className="border-t border-border/80 px-4 py-3 text-caption leading-relaxed text-muted">
              当前处于全局视图；切换到具体工作项目后，可在此预览该专家进入对话时会自动带入的项目说明、记忆与技能。
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function ExpertDetailView({
  auth = null,
  expert,
  team,
  teamMembers = [],
  isCurrent = false,
  summoning = false,
  updating = false,
  uninstalling = false,
  summonError = null,
  actionError = null,
  pendingAuthPlugins = [],
  pendingAuthReady,
  onBack,
  onSummon,
  onContinueSummon,
  onOpenPluginAuth,
  onSelectMember,
  onUpdate,
  onUninstall,
  onEditPrivate,
  onDeletePrivate,
  onPublishToCommunity,
  developerMode: developerModeProp,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
}: ExpertDetailViewProps) {
  const [devModeFromHook] = useDeveloperMode();
  const developerMode = developerModeProp ?? devModeFromHook;
  const [confirmUninstallKey, setConfirmUninstallKey] = useState<string | null>(null);
  const [confirmDeletePrivateKey, setConfirmDeletePrivateKey] = useState<string | null>(null);

  const isTeam = Boolean(team);
  const targetKey = team ? `team:${team.id}` : `expert:${expert?.slug ?? ""}`;
  const [advancedConfigOpen, setAdvancedConfigOpen] = useState<boolean>(() => developerMode);
  const lastTargetKeyRef = useRef(targetKey);

  useEffect(() => {
    lastTargetKeyRef.current = targetKey;
    setAdvancedConfigOpen(developerMode);
  }, [developerMode, targetKey]);
  const confirmUninstall = confirmUninstallKey === targetKey;
  const confirmDeletePrivate = confirmDeletePrivateKey === targetKey;

  const busy = summoning || updating || uninstalling;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack, busy]);

  const titleText = isTeam ? "专家团详情" : "专家详情";
  const displayName = team ? team.name : (expert?.name ?? "");
  const nickname = team ? team.nickname : (expert?.nickname ?? "");
  const slug = team ? team.id : (expert?.slug ?? "");
  const avatarUrl = team ? team.avatarUrl : (expert?.avatarUrl ?? "");
  const description = team ? team.description : (expert?.description ?? "");
  const capabilities = team ? team.capabilities : (expert?.capabilities ?? []);
  const samplePrompts = team ? team.samplePrompts : (expert?.samplePrompts ?? []);
  const isPrivate = Boolean(!isTeam && expert?.source === "private");
  const needsAutoInstall = Boolean(
    !isTeam && expert && !expert.installed && expert.fromMarketplace && !isPrivate,
  );
  const canUninstallCommunity = Boolean(
    !isTeam &&
      expert &&
      expert.installed &&
      !expert.preset &&
      !expert.isDefault &&
      !isPrivate &&
      onUninstall,
  );
  const canUpdateCommunity = Boolean(
    !isTeam &&
      expert &&
      expert.installed &&
      !isPrivate &&
      expert.hasUpdate &&
      expert.latestVersionId &&
      onUpdate,
  );

  const authSlugs =
    pendingAuthPlugins.length > 0
      ? pendingAuthPlugins
      : !isTeam && expert?.needsAuthorization.length
        ? expert.needsAuthorization
        : [];
  const authDisplayNames = Array.from(
    new Set(authSlugs.map(formatPluginAuthDisplayName).filter(Boolean)),
  );
  const hasJustInstalledAuthNotice = pendingAuthPlugins.length > 0;
  const authReady = hasJustInstalledAuthNotice
    ? (pendingAuthReady ?? true)
    : isTeam
      ? true
      : (expert?.ready ?? true);
  const requiresAuthBeforeSummon = authSlugs.length > 0 && !authReady;
  const canContinueDespiteAuth =
    !requiresAuthBeforeSummon && hasJustInstalledAuthNotice && Boolean(onContinueSummon);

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

  const headerRight = (() => {
    if (isPrivate && expert) {
      const hasAnyPrivateAction = Boolean(
        onPublishToCommunity || onEditPrivate || onDeletePrivate,
      );
      if (!hasAnyPrivateAction) return undefined;
      const hasMobileOverflowActions = Boolean(
        onPublishToCommunity || onDeletePrivate,
      );
      return (
        <div className="flex items-center gap-1.5">
          {onPublishToCommunity && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              data-testid="expert-publish-community-button"
              onClick={() => onPublishToCommunity(expert)}
              className="hidden sm:inline-flex"
            >
              <Upload size={13} aria-hidden="true" />
              发布到社区
            </Button>
          )}
          {onEditPrivate && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              data-testid="expert-edit-private-button"
              onClick={() => onEditPrivate(expert)}
              className={cn(
                "px-2.5 sm:px-3",
                confirmDeletePrivate && "hidden sm:inline-flex",
              )}
            >
              <Pencil size={13} aria-hidden="true" />
              编辑
            </Button>
          )}
          {onDeletePrivate &&
            (confirmDeletePrivate ? (
              <div
                data-testid="expert-delete-private-confirm-group"
                className="flex items-center gap-1"
              >
                <Button
                  size="sm"
                  variant="danger"
                  loading={uninstalling}
                  data-testid="expert-delete-private-confirm"
                  onClick={() => onDeletePrivate(expert)}
                  className="px-2.5 sm:px-3"
                >
                  确认删除
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={uninstalling}
                  onClick={() => setConfirmDeletePrivateKey(null)}
                  className="px-2 sm:px-3"
                >
                  取消
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                data-testid="expert-delete-private-trigger"
                onClick={() => setConfirmDeletePrivateKey(targetKey)}
                className="hidden text-danger hover:bg-danger-soft/50 hover:text-danger sm:inline-flex"
              >
                <Trash2 size={13} aria-hidden="true" />
                删除
              </Button>
            ))}
          {!confirmDeletePrivate && hasMobileOverflowActions && (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <IconButton
                  size="sm"
                  shape="square"
                  disabled={busy}
                  aria-label="更多专家操作"
                  title="更多操作"
                  data-testid="expert-detail-mobile-more-trigger"
                  className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg sm:hidden"
                >
                  <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[11.5rem]">
                {onPublishToCommunity && (
                  <DropdownMenuItem
                    disabled={busy}
                    data-testid="expert-detail-mobile-publish-item"
                    onSelect={() => onPublishToCommunity(expert)}
                  >
                    <Upload size={14} aria-hidden="true" />
                    <span>发布到社区</span>
                  </DropdownMenuItem>
                )}
                {onPublishToCommunity && onDeletePrivate && (
                  <DropdownMenuSeparator />
                )}
                {onDeletePrivate && (
                  <DropdownMenuItem
                    destructive
                    disabled={busy}
                    data-testid="expert-detail-mobile-delete-item"
                    onSelect={() => setConfirmDeletePrivateKey(targetKey)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>删除</span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      );
    }
    if (canUninstallCommunity && expert) {
      return confirmUninstall ? (
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="danger"
            loading={uninstalling}
            data-testid="expert-uninstall-confirm"
            onClick={() => onUninstall?.(expert)}
          >
            确认卸载
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={uninstalling}
            onClick={() => setConfirmUninstallKey(null)}
          >
            取消
          </Button>
        </div>
      ) : (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          data-testid="expert-uninstall-trigger"
          onClick={() => setConfirmUninstallKey(targetKey)}
          className="text-muted hover:bg-danger-soft/40 hover:text-danger"
        >
          <Trash2 size={13} aria-hidden="true" />
          卸载专家
        </Button>
      );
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
      headerRight={headerRight}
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
                  fallbackEmoji={team ? team.avatarEmoji : expert?.avatarEmoji}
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
                  <span
                    data-testid="expert-team-detail-mode-badge"
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-caption font-medium",
                      team.executionMode === "council"
                        ? "bg-warning-soft text-warning"
                        : team.executionMode === "swarm_playbook"
                          ? "bg-accent-soft text-accent"
                          : "bg-hover text-muted",
                    )}
                  >
                    {team.executionMode === "council" ? (
                      <Scale size={12} strokeWidth={2} aria-hidden="true" />
                    ) : team.executionMode === "swarm_playbook" ? (
                      <Layers size={12} strokeWidth={2} aria-hidden="true" />
                    ) : (
                      <Users size={12} strokeWidth={2} aria-hidden="true" />
                    )}
                    <span>{EXPERT_TEAM_EXECUTION_MODE_LABELS[team.executionMode]}</span>
                  </span>
                )}
                {isTeam && team?.readOnly && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-info-soft px-2.5 py-0.5 text-caption font-medium text-info">
                    <ShieldCheck size={12} strokeWidth={2} aria-hidden="true" />
                    <span>
                      {developerMode ? "全员硬件只读" : "只读安全模式（仅分析不修改文件）"}
                    </span>
                  </span>
                )}
                {isPrivate && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-0.5 text-caption font-medium text-accent">
                    <Lock size={11} aria-hidden="true" />
                    个人私用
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

            {/* Update banner for installed community experts with newer version */}
            {canUpdateCommunity && expert && (
              <Notice
                tone="info"
                title={`发现新版本 v${expert.latestVersion}`}
                data-testid="expert-update-notice"
                actions={[
                  {
                    label: updating ? "正在更新…" : "立即更新",
                    onClick: () => {
                      if (!updating) onUpdate?.(expert);
                    },
                  },
                ]}
              >
                <span className="inline-flex items-center gap-1.5">
                  <ArrowUpCircle size={14} aria-hidden="true" className="shrink-0 text-accent" />
                  <span>
                    当前已安装 {expert.version ? `v${expert.version}` : "旧版本"}，更新后即可获得最新能力与修复。
                  </span>
                </span>
              </Notice>
            )}

            {/* Error or plugin authorization guidance */}
            {actionError && (
              <Notice tone="failed" title="操作失败" data-testid="expert-action-error">
                {actionError}
              </Notice>
            )}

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
                  ? `需要授权必需插件「${authDisplayNames.join("、")}」，完成必需插件授权后即可启用。`
                  : `需要授权插件「${authDisplayNames.join("、")}」以解锁完整能力；未授权前你仍可先发起基础对话，不影响其他功能使用。`}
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
                  {teamMembers.map((member, index) => (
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
                        fallbackEmoji={member.avatarEmoji}
                        size={24}
                        shape="circle"
                      />
                      <span className="font-medium">{member.name}</span>
                      {index === 0 ? (
                        <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-medium text-accent">
                          领衔
                        </span>
                      ) : (
                        <span className="text-caption text-faint">{member.nickname}</span>
                      )}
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

            {/* 试试这样问我（消费级首屏直达示例用法） */}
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
                      disabled={busy || requiresAuthBeforeSummon}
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

            {/* 高级配置 / 查看源码：将原始 toolsets / capability slugs / 人设指令与编排护栏折叠于次级入口或开发者模式之后 */}
            {((!isTeam &&
              expert &&
              (!expert.isDefault || (expert.installed && Boolean(auth)))) ||
              (isTeam &&
                team &&
                Boolean(
                  team.roles?.length ||
                    team.guardrailSummary ||
                    team.guardrailBadges?.length,
                ))) && (
              <details
                data-testid="expert-advanced-config-details"
                open={advancedConfigOpen}
                onToggle={(e) => setAdvancedConfigOpen(e.currentTarget.open)}
                className="overflow-hidden rounded-xl border border-border/75 bg-surface/80"
              >
                <summary
                  data-testid="expert-advanced-config-summary"
                  className="flex min-h-11 cursor-pointer list-none select-none items-center justify-between gap-3 px-4 py-3 text-meta font-medium text-muted transition-colors hover:bg-hover/50 hover:text-fg [&::-webkit-details-marker]:hidden"
                >
                  <span className="inline-flex items-center gap-2">
                    <Settings2 size={15} strokeWidth={1.8} aria-hidden="true" />
                    <span>高级配置 / 查看源码</span>
                  </span>
                  <ChevronDown
                    size={15}
                    strokeWidth={1.85}
                    aria-hidden="true"
                    className={cn(
                      "shrink-0 text-faint transition-transform duration-150",
                      advancedConfigOpen && "rotate-180",
                    )}
                  />
                </summary>

                <div className="flex flex-col gap-5 border-t border-border/70 px-4 py-4">
                  {/* Playbook roles & hardware guardrail summary */}
                  {isTeam &&
                    team &&
                    Boolean(
                      team.roles?.length ||
                        team.guardrailSummary ||
                        team.guardrailBadges?.length,
                    ) && (
                      <section
                        aria-label="协作编排与护栏红线"
                        data-testid="expert-team-guardrail-card"
                        className="flex flex-col gap-3.5 rounded-xl border border-border bg-surface p-4 shadow-soft"
                      >
                        {team.roles && team.roles.length > 0 && (
                          <div className="flex flex-col gap-2">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 text-section font-semibold text-fg">
                                <Layers
                                  size={15}
                                  strokeWidth={1.9}
                                  aria-hidden="true"
                                  className="text-accent"
                                />
                                <h3>角色编排</h3>
                              </div>
                              {developerMode && team.playbookId && (
                                <span className="rounded-md bg-hover px-2 py-0.5 font-mono text-micro text-faint">
                                  {team.playbookId}
                                </span>
                              )}
                            </div>
                            <div
                              data-testid="expert-team-roles-list"
                              className="flex flex-wrap items-center gap-1.5"
                            >
                              {team.roles.map((role) => {
                                const isReadOnlyRole = Boolean(team.readOnlyRoles?.includes(role));
                                const roleLabel = developerMode
                                  ? `@${role}`
                                  : formatTeamRoleLabel(role);
                                return (
                                  <span
                                    key={role}
                                    className={cn(
                                      "inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-caption",
                                      developerMode && "font-mono",
                                      isReadOnlyRole
                                        ? "border-info/25 bg-info-soft/70 text-info"
                                        : "border-border bg-bg text-muted",
                                    )}
                                  >
                                    <span>{roleLabel}</span>
                                    {isReadOnlyRole && (
                                      <ShieldCheck size={11} strokeWidth={2} aria-hidden="true" />
                                    )}
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {(team.guardrailSummary ||
                          (team.guardrailBadges && team.guardrailBadges.length > 0)) && (
                          <div
                            className={cn(
                              "flex flex-col gap-2",
                              team.roles && team.roles.length > 0 && "border-t border-border/80 pt-3",
                            )}
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <div className="flex items-center gap-1.5 text-section font-semibold text-fg">
                                <ShieldCheck
                                  size={15}
                                  strokeWidth={1.9}
                                  aria-hidden="true"
                                  className="text-info"
                                />
                                <h3>执行护栏</h3>
                              </div>
                              {team.guardrailBadges && team.guardrailBadges.length > 0 && (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {team.guardrailBadges.map((badge) => (
                                    <span
                                      key={badge}
                                      className={cn(
                                        "inline-flex items-center rounded-full px-2 py-0.5 text-micro font-medium",
                                        badge.includes("只读")
                                          ? "bg-info-soft text-info"
                                          : "bg-hover text-muted",
                                      )}
                                    >
                                      {badge}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                            {team.guardrailSummary && (
                              <p className="text-meta leading-relaxed text-muted">
                                {team.guardrailSummary}
                              </p>
                            )}
                            {team.playbookId && (
                              <p className="text-caption leading-relaxed text-faint">
                                {developerMode
                                  ? "Antigravity 模型将自动启用原生并行蜂群与硬件级只读守卫；其他模型自动降级为多专家委派模式执行该专家团编排。"
                                  : "支持并行协作的模型将自动启用多专家并行与只读安全保护，其他模型自动按顺序委派执行。"}
                              </p>
                            )}
                          </div>
                        )}
                      </section>
                    )}

                  {/* 配置清单 / 审核背书 / 模型与工具权限 / 人设摘要 */}
                  {!isTeam && expert && <ExpertManifestSection auth={auth} expert={expert} />}

                  {/* 高级 / 项目上下文（仅已安装专家挂载 AgentProjectPreview） */}
                  {!isTeam && expert && expert.installed && auth && (
                    <ExpertProjectContextDisclosure auth={auth} agentId={expert.slug} />
                  )}
                </div>
              </details>
            )}
          </div>
        </div>

        {/* Sticky bottom CTA bar */}
        <ExpertStickySummonBar
          isTeam={isTeam}
          summoning={summoning}
          busy={busy}
          requiresAuthBeforeSummon={requiresAuthBeforeSummon}
          needsAutoInstall={needsAutoInstall}
          onSummon={() => onSummon()}
        />
      </div>
    </WorkspacePageShell>
  );
}

function ExpertStickySummonBar({
  isTeam,
  summoning,
  busy,
  requiresAuthBeforeSummon,
  needsAutoInstall,
  onSummon,
}: {
  isTeam: boolean;
  summoning: boolean;
  busy: boolean;
  requiresAuthBeforeSummon: boolean;
  needsAutoInstall: boolean;
  onSummon: () => void;
}) {
  return (
    <div className="expert-detail-sticky-bar">
      <div className="mx-auto w-full max-w-2xl">
        <Button
          variant="primary"
          size="lg"
          loading={summoning}
          disabled={busy || requiresAuthBeforeSummon}
          data-testid="expert-summon-button"
          onClick={onSummon}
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
  );
}
