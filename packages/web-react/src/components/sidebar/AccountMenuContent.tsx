import {
  ArrowUpRight,
  BookOpen,
  ChevronRight,
  Download,
  LifeBuoy,
  Monitor,
  Moon,
  SlidersHorizontal,
  Sparkles,
  Sun,
} from "lucide-react";
import type { CSSProperties } from "react";
import type { Theme } from "../../hooks/useTheme";
import {
  getClientEnvironment,
  isRunningInDesktopApp,
  triggerDesktopShellAction,
} from "../../lib/desktopClientEnv";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type { OrgRole } from "../../lib/types";
import { cn, formatCredits } from "../../lib/utils";
import { orgRoleLabel } from "../../lib/orgShared";
import {
  Avatar,
  Badge,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  StatusPill,
} from "../ui";
import { AtelierLazyIcon } from "../ui/AtelierLazyIcons";
import { formatChangelogVersion } from "../../hooks/useChangelog";

const staggerStyle = (i: number) => ({ "--stagger-i": i }) as CSSProperties;

function settingsShortcutLabel(): string {
  const platform =
    typeof navigator === "undefined"
      ? ""
      : `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? "⌘⇧," : "Ctrl+Shift+,";
}

function downloadsShortcutLabel(): string {
  return getClientEnvironment().desktopPlatform === "darwin" ? "⌘J" : "Ctrl+J";
}

const THEME_OPTIONS: ReadonlyArray<{
  value: Theme;
  label: string;
  icon: typeof Sun;
}> = [
  { value: "light", label: "浅色", icon: Sun },
  { value: "dark", label: "深色", icon: Moon },
  { value: "system", label: "跟随系统", icon: Monitor },
];

export type AccountMenuContentProps = {
  displayName: string;
  email: string | null;
  showSecondaryEmail: boolean;
  credits?: string | null;
  theme?: Theme;
  onSetTheme?: (theme: Theme) => void;
  onCycleTheme?: () => void;
  showAdmin?: boolean;
  onOpenOrg?: () => void;
  orgName?: string | null;
  orgRole?: OrgRole | null;
  /** @deprecated 聊天应用已迁入「设置 → 消息渠道」，保留可选签名兼容调用方。 */
  onOpenChatApps?: () => void;
  /** @deprecated 媒体工坊已在侧栏「更多工具」提供，账号菜单不再重复展示。 */
  onOpenStudio?: () => void;
  /** @deprecated 账号菜单精简移除独立视频任务入口。 */
  onOpenMediaTasks?: () => void;
  onOpenAccount?: () => void;
  onOpenPreferences?: () => void;
  onOpenTutorial?: () => void;
  onOpenFeedback?: () => void;
  onOpenChangelog?: () => void;
  changelogVersion?: string | null;
  changelogHasUnread?: boolean;
  onLogout?: () => void;
};

export function AccountMenuContent({
  displayName,
  email,
  showSecondaryEmail,
  credits,
  theme,
  onSetTheme,
  onCycleTheme,
  showAdmin,
  onOpenOrg,
  orgName,
  orgRole,
  onOpenChatApps,
  onOpenStudio,
  onOpenMediaTasks,
  onOpenAccount,
  onOpenPreferences,
  onOpenTutorial,
  onOpenFeedback,
  onOpenChangelog,
  changelogVersion,
  changelogHasUnread,
  onLogout,
}: AccountMenuContentProps) {
  void onOpenChatApps;
  void onOpenStudio;
  void onOpenMediaTasks;

  const desktopApp = isRunningInDesktopApp();
  const showThemeControl = Boolean(theme && (onSetTheme || onCycleTheme));
  const settingsAction = onOpenPreferences ?? onOpenAccount;
  const helpActionsCount = [onOpenTutorial, onOpenFeedback, onOpenChangelog].filter(Boolean).length;
  const hasHelpItem = helpActionsCount > 0;
  const hasPersonalGroup = Boolean(settingsAction || hasHelpItem || desktopApp);
  const hasOrgOrAdmin = Boolean(onOpenOrg || showAdmin);
  const hasBodyGroups = hasPersonalGroup || hasOrgOrAdmin || Boolean(onLogout);
  const formattedChangelogVersion = formatChangelogVersion(changelogVersion);

  const handleSelectTheme = (next: Theme) => {
    if (onSetTheme) {
      onSetTheme(next);
    } else if (onCycleTheme && next !== theme) {
      onCycleTheme();
    }
  };

  let staggerIndex = 0;
  const nextStagger = () => staggerStyle(staggerIndex++);

  const billingCardInner = (
    <div className="flex w-full flex-col gap-2.5">
      <div className="flex w-full items-center gap-2.5">
        <Avatar size="md" tone="ink" className="text-body font-semibold">
          {displayName.slice(0, 1).toUpperCase()}
        </Avatar>
        <div className="min-w-0 flex-1 text-left">
          <p
            className="truncate text-section font-semibold leading-snug text-fg"
            title={displayName}
          >
            {displayName}
          </p>
          {showSecondaryEmail && (
            <p className="mt-0.5 truncate text-caption text-faint" title={email ?? undefined}>
              {email}
            </p>
          )}
        </div>
        {onOpenAccount && credits == null && (
          <ChevronRight
            size={15}
            strokeWidth={1.65}
            aria-hidden
            className="shrink-0 text-faint transition-transform duration-150 group-hover/billing:translate-x-0.5 group-hover/billing:text-fg"
          />
        )}
      </div>
      {credits != null && (
        <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <Sparkles size={14} strokeWidth={1.65} aria-hidden className="shrink-0 text-muted" />
            <span className="truncate text-body font-semibold tabular-nums text-fg">
              {`${formatCredits(credits)} 积分`}
            </span>
          </div>
          {onOpenAccount && (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-primary px-2.5 py-0.5 text-caption font-medium text-primary-fg">
              账户
              <ChevronRight size={12} strokeWidth={1.65} aria-hidden />
            </span>
          )}
        </div>
      )}
    </div>
  );

  return (
    <DropdownMenuContent
      side="top"
      align="start"
      sideOffset={8}
      className="oc-surface-popover w-72 rounded-2xl p-2"
      data-product-entry-scope="account-menu"
    >
      {/* 1. 账户与积分卡 */}
      {onOpenAccount ? (
        <DropdownMenuItem
          asChild
          data-product-feature={PRODUCT_CAPABILITIES.billing.id}
          onSelect={onOpenAccount}
          className="group/billing oc-spring-press mb-1.5 flex w-full flex-col items-stretch rounded-xl px-2.5 py-2.5 text-left transition-colors duration-150 hover:bg-hover data-[highlighted]:bg-hover"
        >
          <button
            type="button"
            data-testid="account-menu-billing-card"
            data-product-feature={PRODUCT_CAPABILITIES.billing.id}
            aria-label={`${displayName}，打开账户`}
            title="账户"
          >
            {billingCardInner}
          </button>
        </DropdownMenuItem>
      ) : (
        <div
          data-testid="account-menu-billing-card"
          className="mb-1.5 flex flex-col rounded-xl px-2.5 py-2.5"
        >
          {billingCardInner}
        </div>
      )}

      {/* 2. 外观三段切换（浅色 / 深色 / 跟随系统） */}
      {showThemeControl && (
        <div className="mb-1.5 px-1">
          <div
            role="radiogroup"
            aria-label="外观主题"
            data-testid="account-menu-theme-control"
            className="grid grid-cols-3 gap-0.5 rounded-lg bg-hover/80 p-0.5"
          >
            {THEME_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = theme === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-product-feature={PRODUCT_CAPABILITIES.preferences.id}
                  onClick={() => handleSelectTheme(opt.value)}
                  className={cn(
                    "oc-spring-press flex h-7 items-center justify-center gap-1 rounded-md text-caption font-medium outline-none transition-[background-color,color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:h-11 [@media(hover:none)]:min-h-11",
                    active
                      ? "bg-surface text-fg shadow-xs ring-1 ring-inset ring-border/70"
                      : "text-faint hover:text-fg",
                  )}
                >
                  <Icon size={13} strokeWidth={1.65} aria-hidden className="shrink-0" />
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {hasBodyGroups && <DropdownMenuSeparator className="my-1.5" />}

      {/* 3. 设置 */}
      {settingsAction && (
        <DropdownMenuItem
          data-product-feature={PRODUCT_CAPABILITIES.preferences.id}
          onSelect={settingsAction}
          style={nextStagger()}
          className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
        >
          <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
            <AtelierLazyIcon name="settings" size={16} />
          </span>
          <span className="flex-1 text-body font-medium text-fg">设置</span>
          <kbd
            aria-hidden="true"
            data-testid="account-menu-settings-shortcut"
            className="ml-auto hidden shrink-0 font-mono text-micro font-normal tracking-tight text-faint md:inline [@media(hover:none)]:hidden"
          >
            {settingsShortcutLabel()}
          </kbd>
        </DropdownMenuItem>
      )}

      {/* 3b. 桌面端直达入口（零高度菜单栏的鼠标可达路径，仅桌面壳渲染，Web 端零变化） */}
      {desktopApp && (
        <>
          <DropdownMenuItem
            data-product-control
            data-testid="account-menu-desktop-downloads"
            onSelect={() => {
              triggerDesktopShellAction("downloads");
            }}
            style={nextStagger()}
            className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
          >
            <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
              <Download size={16} strokeWidth={1.65} />
            </span>
            <span className="flex-1 text-body font-medium text-fg">下载记录</span>
            <kbd
              aria-hidden="true"
              data-testid="account-menu-desktop-downloads-shortcut"
              className="ml-auto shrink-0 font-mono text-micro font-normal tracking-tight text-faint"
            >
              {downloadsShortcutLabel()}
            </kbd>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-product-control
            data-testid="account-menu-desktop-settings"
            onSelect={() => {
              triggerDesktopShellAction("settings");
            }}
            style={nextStagger()}
            className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
          >
            <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
              <SlidersHorizontal size={16} strokeWidth={1.65} />
            </span>
            <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">
              桌面版设置 / 切换服务器
            </span>
          </DropdownMenuItem>
        </>
      )}

      {/* 4. 帮助与反馈（合并帮助案例 / 意见反馈 / 更新日志） */}
      {helpActionsCount > 1 ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger
            data-product-control
            data-testid="account-menu-help-feedback"
            style={nextStagger()}
            className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
          >
            <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
              <LifeBuoy size={16} strokeWidth={1.65} />
            </span>
            <span className="flex-1 text-body font-medium text-fg">帮助与反馈</span>
            {changelogHasUnread && (
              <StatusPill
                tone="running"
                variant="dot"
                size="sm"
                label="有新版本更新"
                data-testid="account-menu-changelog-unread"
              />
            )}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-52 rounded-xl p-1.5">
            {onOpenTutorial && (
              <DropdownMenuItem
                data-product-control
                onSelect={onOpenTutorial}
                className="h-9 gap-2.5 rounded-lg px-2.5"
              >
                <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
                  <BookOpen size={15} strokeWidth={1.65} />
                </span>
                <span className="flex-1 text-body font-medium text-fg">帮助与案例</span>
                <ArrowUpRight size={13} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
              </DropdownMenuItem>
            )}
            {onOpenFeedback && (
              <DropdownMenuItem
                data-product-feature={PRODUCT_CAPABILITIES.feedback.id}
                onSelect={onOpenFeedback}
                className="h-9 gap-2.5 rounded-lg px-2.5"
              >
                <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
                  <AtelierLazyIcon name="feedback" size={15} />
                </span>
                <span className="flex-1 text-body font-medium text-fg">意见反馈</span>
              </DropdownMenuItem>
            )}
            {onOpenChangelog && (
              <DropdownMenuItem
                data-product-control
                onSelect={onOpenChangelog}
                className="h-9 gap-2.5 rounded-lg px-2.5"
              >
                <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
                  <AtelierLazyIcon name="changelog" size={15} />
                </span>
                <span className="flex-1 text-body font-medium text-fg">更新日志</span>
                {(formattedChangelogVersion || changelogHasUnread) && (
                  <span className="ml-auto flex shrink-0 items-center gap-1.5">
                    {formattedChangelogVersion && (
                      <span
                        data-testid="account-menu-changelog-version"
                        className="font-mono text-micro font-normal tracking-tight tabular-nums text-faint"
                      >
                        {formattedChangelogVersion}
                      </span>
                    )}
                    {changelogHasUnread && (
                      <StatusPill
                        tone="running"
                        variant="dot"
                        size="sm"
                        label="有新版本更新"
                      />
                    )}
                  </span>
                )}
              </DropdownMenuItem>
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : (
        <>
          {onOpenTutorial && (
            <DropdownMenuItem
              data-product-control
              data-testid="account-menu-help-feedback"
              onSelect={onOpenTutorial}
              style={nextStagger()}
              className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
            >
              <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
                <BookOpen size={16} strokeWidth={1.65} />
              </span>
              <span className="flex-1 text-body font-medium text-fg">帮助与案例</span>
              <ArrowUpRight size={14} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
            </DropdownMenuItem>
          )}
          {onOpenFeedback && (
            <DropdownMenuItem
              data-product-feature={PRODUCT_CAPABILITIES.feedback.id}
              data-testid="account-menu-help-feedback"
              onSelect={onOpenFeedback}
              style={nextStagger()}
              className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
            >
              <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
                <AtelierLazyIcon name="feedback" size={16} />
              </span>
              <span className="flex-1 text-body font-medium text-fg">意见反馈</span>
            </DropdownMenuItem>
          )}
          {onOpenChangelog && (
            <DropdownMenuItem
              data-product-control
              data-testid="account-menu-help-feedback"
              onSelect={onOpenChangelog}
              style={nextStagger()}
              className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
            >
              <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
                <AtelierLazyIcon name="changelog" size={16} />
              </span>
              <span className="flex-1 text-body font-medium text-fg">更新日志</span>
              {(formattedChangelogVersion || changelogHasUnread) && (
                <span className="ml-auto flex shrink-0 items-center gap-1.5">
                  {formattedChangelogVersion && (
                    <span
                      data-testid="account-menu-changelog-version"
                      className="font-mono text-micro font-normal tracking-tight tabular-nums text-faint"
                    >
                      {formattedChangelogVersion}
                    </span>
                  )}
                  {changelogHasUnread && (
                    <StatusPill
                      tone="running"
                      variant="dot"
                      size="sm"
                      label="有新版本更新"
                      data-testid="account-menu-changelog-unread"
                    />
                  )}
                </span>
              )}
            </DropdownMenuItem>
          )}
        </>
      )}

      {/* 5. 组织 / 管理后台（有权限时）+ 退出登录 */}
      {hasOrgOrAdmin && hasPersonalGroup && <DropdownMenuSeparator className="my-1.5" />}
      {onOpenOrg && (
        <DropdownMenuItem
          data-product-feature={PRODUCT_CAPABILITIES.organization.id}
          data-testid="account-menu-org-item"
          onSelect={onOpenOrg}
          style={nextStagger()}
          className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
        >
          <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
            <AtelierLazyIcon name="org" size={16} />
          </span>
          <span className="min-w-0 flex-1 truncate text-body font-medium text-fg">
            {orgName?.trim() ? orgName.trim() : "组织与团队"}
          </span>
          {orgName?.trim() && orgRole ? (
            <Badge tone="neutral" size="sm" className="shrink-0">
              {orgRoleLabel(orgRole)}
            </Badge>
          ) : (
            <ChevronRight size={14} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
          )}
        </DropdownMenuItem>
      )}
      {showAdmin && (
        <DropdownMenuItem
          asChild
          data-product-control
          style={nextStagger()}
          className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
        >
          <a data-product-control href="/admin.html">
            <span className="flex size-5 shrink-0 items-center justify-center text-muted" aria-hidden>
              <AtelierLazyIcon name="admin" size={16} />
            </span>
            <span className="flex-1 text-body font-medium text-fg">管理后台</span>
            <ArrowUpRight size={14} strokeWidth={1.65} aria-hidden className="shrink-0 text-faint" />
          </a>
        </DropdownMenuItem>
      )}

      {onLogout && (hasPersonalGroup || hasOrgOrAdmin) && (
        <DropdownMenuSeparator className="my-1.5" />
      )}
      {onLogout && (
        <DropdownMenuItem
          data-product-control
          destructive
          onSelect={onLogout}
          style={nextStagger()}
          className="oc-spring-press oc-stagger-in h-9 gap-2.5 rounded-lg px-2.5"
        >
          <span className="flex size-5 shrink-0 items-center justify-center" aria-hidden>
            <AtelierLazyIcon name="logout" size={16} />
          </span>
          <span className="flex-1 text-body font-medium">退出登录</span>
        </DropdownMenuItem>
      )}
    </DropdownMenuContent>
  );
}
