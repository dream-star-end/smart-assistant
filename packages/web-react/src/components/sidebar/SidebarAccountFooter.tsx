import { Bell, ChevronsUpDown } from "lucide-react";
import { useState } from "react";
import { BRAND } from "../../lib/brand";
import { readNetworkInformation, shouldPrefetchCenters } from "../../lib/prefetchPolicy";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type { InboxUnreadByCategory } from "../../lib/types";
import { formatCompactCount, formatCredits } from "../../lib/utils";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { WechatSidebarPopover } from "../WechatFollowCard";
import { Avatar, DropdownMenu, DropdownMenuTrigger, IconButton, StatusPill } from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
import type { SidebarAccountProps } from "./sidebarTypes";

type AccountMenuModule = typeof import("./AccountMenuContent");

// 始终保持单一 createRetryableLazy 组件身份，避免首次展开后因父级重渲染切换组件类型导致菜单卸载关闭。
const LazyAccountMenuContent = createRetryableLazy(() =>
  import("./AccountMenuContent").then((mod) => ({ default: mod.AccountMenuContent })),
);

/** 账号下拉菜单懒块预热：移出首屏同步入口闭包，就绪后同步解析零闪烁。 */
export function preloadAccountMenu(): Promise<{ default: AccountMenuModule["AccountMenuContent"] }> {
  return LazyAccountMenuContent.preload();
}

if (typeof window !== "undefined" && shouldPrefetchCenters(readNetworkInformation())) {
  const prefetch = () => {
    if (!shouldPrefetchCenters(readNetworkInformation())) return;
    void preloadAccountMenu().catch(() => {});
  };
  const idle = (window as Window & { requestIdleCallback?: (cb: () => void) => number })
    .requestIdleCallback;
  if (idle) idle(prefetch);
  else window.setTimeout(prefetch, 10);
}

function hasAnyAccountMenuItem(account: SidebarAccountProps): boolean {
  return Boolean(
    account.onOpenOrg ||
      account.showAdmin ||
      account.onOpenAccount ||
      account.onOpenPreferences ||
      account.onOpenTutorial ||
      account.onOpenFeedback ||
      account.onOpenChangelog ||
      account.onLogout ||
      (account.theme && (account.onSetTheme || account.onCycleTheme)),
  );
}

function SidebarInboxButton({
  unreadCount,
  inboxUnreadByCategory,
  isAdmin,
  onOpenInbox,
}: {
  unreadCount?: number;
  inboxUnreadByCategory?: InboxUnreadByCategory;
  isAdmin: boolean;
  onOpenInbox: () => void;
}) {
  const hasUnreadInbox = Boolean(unreadCount && unreadCount > 0);
  const operationsUnread = inboxUnreadByCategory?.operations ?? 0;
  const primaryUnread =
    (inboxUnreadByCategory?.user ?? 0) +
    (inboxUnreadByCategory?.billing ?? 0) +
    (inboxUnreadByCategory?.automation ?? 0) +
    (inboxUnreadByCategory?.marketing ?? 0);
  const operationsOnlyUnread = Boolean(
    hasUnreadInbox && inboxUnreadByCategory && operationsUnread > 0 && primaryUnread === 0,
  );
  const inboxButtonLabel = !hasUnreadInbox
    ? "消息通知"
    : operationsOnlyUnread && isAdmin
      ? `消息通知（${unreadCount} 条运维告警未读）`
      : `有 ${unreadCount} 条未读消息`;

  return (
    <div className="relative shrink-0">
      <IconButton
        type="button"
        variant="muted"
        size="sm"
        shape="square"
        data-product-feature={PRODUCT_CAPABILITIES.inbox.id}
        data-testid="sidebar-inbox-btn"
        onClick={onOpenInbox}
        aria-label={inboxButtonLabel}
        title={inboxButtonLabel}
        className="oc-btn-tactile oc-spring-press rounded-lg hover:text-fg"
      >
        <Bell size={16} strokeWidth={1.65} />
      </IconButton>
      {hasUnreadInbox &&
        (operationsOnlyUnread ? (
          <StatusPill
            tone="idle"
            decorative
            data-testid="sidebar-inbox-badge"
            data-unread-count={unreadCount}
            data-unread-scope="operations"
            className="pointer-events-none absolute right-1 top-1 ring-2 ring-sidebar [@media(hover:none)]:right-2.5 [@media(hover:none)]:top-2.5"
          />
        ) : (
          <StatusPill
            status="unread"
            decorative
            data-testid="sidebar-inbox-badge"
            data-unread-count={unreadCount}
            className="pointer-events-none absolute right-1 top-1 ring-2 ring-sidebar [@media(hover:none)]:right-2.5 [@media(hover:none)]:top-2.5"
          />
        ))}
    </div>
  );
}

function SidebarUserChipBody({
  displayName,
  credits,
  creditsExact,
  accountSubtitle,
  hasAccountMenu,
}: {
  displayName: string;
  credits?: string | null;
  creditsExact: string | null;
  accountSubtitle: string | null;
  hasAccountMenu: boolean;
}) {
  return (
    <>
      <Avatar size="sm" tone="ink" className="text-meta font-semibold">
        {displayName.slice(0, 1).toUpperCase()}
      </Avatar>
      <span className="min-w-0 flex-1 leading-tight">
        <span className="block truncate text-body font-medium text-fg">{displayName}</span>
        {credits != null ? (
          <span
            className="mt-0.5 block truncate text-caption font-medium tabular-nums text-faint"
            title={creditsExact ? `余额 ${creditsExact}` : undefined}
          >
            {`余额 ${formatCompactCount(credits)} 积分`}
          </span>
        ) : accountSubtitle ? (
          <span className="mt-0.5 block truncate text-caption text-faint" title={accountSubtitle}>
            {accountSubtitle}
          </span>
        ) : null}
      </span>
      {hasAccountMenu && (
        <ChevronsUpDown
          size={14}
          strokeWidth={1.65}
          aria-hidden
          className="shrink-0 text-faint transition-colors group-hover:text-muted [@media(hover:none)]:hidden"
        />
      )}
    </>
  );
}

export function SidebarAccountFooter({ account }: { account: SidebarAccountProps }) {
  const [accountMenuOpened, setAccountMenuOpened] = useState(false);
  const hasAccountMenu = hasAnyAccountMenuItem(account);
  const { user, credits } = account;
  const creditsExact = credits != null ? `${formatCredits(credits)} 积分` : null;
  const email = user?.email?.trim() || null;
  const displayName = user?.displayName?.trim() || "未登录";
  const showSecondaryEmail = Boolean(email && email.toLowerCase() !== displayName.toLowerCase());
  const accountSubtitle = credits != null ? null : showSecondaryEmail ? email : null;
  const warmAccountMenu = hasAccountMenu ? () => void preloadAccountMenu().catch(() => {}) : undefined;

  const userChip = (
    <button
      type="button"
      data-product-feature={PRODUCT_CAPABILITIES.billing.id}
      disabled={!hasAccountMenu}
      aria-label={hasAccountMenu ? "账号菜单" : undefined}
      onPointerEnter={warmAccountMenu}
      onFocus={warmAccountMenu}
      className="oc-mobile-target oc-btn-tactile oc-spring-press group flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-1.5 pl-1.5 pr-2 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring enabled:hover:bg-hover/75 data-[state=open]:bg-sidebar-active data-[state=open]:shadow-sidebar-active [@media(hover:none)]:min-h-11"
    >
      <SidebarUserChipBody
        displayName={displayName}
        credits={credits}
        creditsExact={creditsExact}
        accountSubtitle={accountSubtitle}
        hasAccountMenu={hasAccountMenu}
      />
    </button>
  );

  return (
    <div className="shrink-0 border-t border-border/60 px-2.5 pt-2 sidebar-foot-safe-b">
      <div className="flex items-center gap-0.5" data-product-entry-scope="sidebar-account">
        {hasAccountMenu ? (
          <DropdownMenu
            onOpenChange={(open) => {
              if (open) {
                void preloadAccountMenu().catch(() => {});
                setAccountMenuOpened(true);
                account.onCheckChangelog?.();
              }
            }}
          >
            <DropdownMenuTrigger asChild>{userChip}</DropdownMenuTrigger>
            {accountMenuOpened && (
              <LazyBoundary fallback={null}>
                <LazyAccountMenuContent
                  displayName={displayName}
                  email={email}
                  showSecondaryEmail={showSecondaryEmail}
                  credits={credits}
                  theme={account.theme}
                  onSetTheme={account.onSetTheme}
                  onCycleTheme={account.onCycleTheme}
                  showAdmin={account.showAdmin}
                  onOpenOrg={account.onOpenOrg}
                  orgName={user?.org?.name ?? null}
                  orgRole={user?.org?.role ?? null}
                  onOpenChatApps={account.onOpenChatApps}
                  onOpenStudio={account.onOpenStudio}
                  onOpenMediaTasks={account.onOpenMediaTasks}
                  onOpenAccount={account.onOpenAccount}
                  onOpenPreferences={account.onOpenPreferences}
                  onOpenTutorial={account.onOpenTutorial}
                  onOpenFeedback={account.onOpenFeedback}
                  onOpenChangelog={account.onOpenChangelog}
                  changelogVersion={account.changelogVersion}
                  changelogHasUnread={account.changelogHasUnread}
                  onLogout={account.onLogout}
                />
              </LazyBoundary>
            )}
          </DropdownMenu>
        ) : (
          userChip
        )}
        <WechatSidebarPopover info={BRAND.wechatMp} />
        {account.onOpenInbox && (
          <SidebarInboxButton
            unreadCount={account.unreadCount}
            inboxUnreadByCategory={account.inboxUnreadByCategory}
            isAdmin={Boolean(
              account.showAdmin ||
                user?.role === "admin" ||
                user?.roles?.includes("admin"),
            )}
            onOpenInbox={account.onOpenInbox}
          />
        )}
      </div>
    </div>
  );
}
