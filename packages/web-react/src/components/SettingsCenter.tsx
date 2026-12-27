import type { PromptPrivacySupport } from "@openclaude/protocol/promptPrivacy";
import {
  ChevronLeft,
  X,
  Brain,
  Code2,
  Info,
  Keyboard,
  MessagesSquare,
  MonitorSmartphone,
  SlidersHorizontal,
  User as UserIcon,
  AlertCircle,
  ChevronRight,
  Lock,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import type { Theme } from "../hooks/useTheme";
import { getCachedPublicConfig } from "../lib/api";
import { useDeveloperMode } from "../lib/developerMode";
import { type ProductFeatureId, PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type { AutoDreamFeatureView, PrefsView } from "../lib/modelPreferences";
import type { Agent } from "../lib/agents";
import type { AuthSession, User } from "../lib/types";
import { cn } from "../lib/utils";
import { SubscriptionDialog } from "./settings/SubscriptionDialog";
import { type UsageView, UsageTab } from "./settings/UsageTab";
import { IconButton, Modal, SectionNav, Button, Spinner, Switch, Tabs } from "./ui";
import { AtelierLazyIcon } from "./ui/AtelierLazyIcons";
import {
  useSettingsCenter,
  type AboutSubTab,
  type AccountSubTab,
  type SettingsCenterProps,
} from "./settings/useSettingsCenter";
import { AboutSection } from "./settings/SettingsAbout";
import { AccountTab } from "./settings/AccountTab";
import { ApiAccessTab } from "./settings/ApiAccessTab";
import { DesktopDevicesSection } from "./settings/DesktopDevicesSection";
import { FeedbackTab } from "./settings/FeedbackTab";
import { QqBindingCard } from "./settings/QqBindingCard";
import { BuiltinHotkeysTable, PreferencesTab } from "./settings/PreferencesTab";
import { LazyBoundary } from "./ChunkErrorBoundary";
import { createRetryableLazy } from "./ui/retryableLazy";
import {
  type SettingsSection,
  type SectionDef,
  MOBILE_SECTION_GROUPS,
  isAdminUser,
  themeSummaryLabel,
  userInitial,
} from "./settings/settingsNavigation";
import { domainViews } from "../hooks/domainViews";
export type { SettingsSection } from "./settings/settingsNavigation";
export { fetchServerBuild } from "./settings/SettingsAbout";

/**
 * 统一大设置中心（桌面端居中大圆角双栏浮窗 + 左导搜索/账号卡/分组图标；
 * 移动端原生全屏「一级分组首页 → 二级详情页」钻取导航，隐藏键盘快捷键）。
 * 不是 `/settings` 路由。教程深链仍走 `openSettings(section)`。
 */
export function SettingsCenter(props: SettingsCenterProps) {
  const { open, onClose, user, theme, auth } = props;
  const {
    desktop, isMobileDetail, isMobileHome, section, hasPendingAnchor, handleSelectSection, filteredGroups, extraGroups,
    accountHeaderSlot, currentSection, panelProps, sections, mobileDir, handleMobileDrillIn,
    handleMobileBack, subOpen, setSubOpen, onPaid,
  } = useSettingsCenter(props, SECTIONS);
  const tabpanelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!desktop || !open || hasPendingAnchor || !section) return;
    const el = tabpanelRef.current;
    if (!el) return;
    if (typeof el.scrollTo === "function") el.scrollTo(0, 0);
    else el.scrollTop = 0;
  }, [desktop, open, section, hasPendingAnchor]);
  const modalTitle = (
    <span className="inline-flex items-center gap-2.5">
      <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-md" aria-hidden="true">
        <AtelierLazyIcon name="settings" size={15} />
      </span>
      <span className="text-title font-semibold tracking-tight text-fg">设置</span>
    </span>
  );

  return (
    <>
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        title={isMobileDetail ? undefined : modalTitle}
        srTitle="设置"
        size="xl"
        fixedHeight
        mobile="fullscreen"
        className={cn(
          "oc-surface-popover md:rounded-2xl md:h-[min(88dvh,760px)] md:max-h-[min(88dvh,calc(var(--oc-visual-height,100dvh)-24px))] md:max-w-[min(1040px,calc(100vw-2rem))]",
          isMobileHome ? "bg-bg md:bg-surface" : "bg-surface",
        )}
        bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
      >
        {desktop ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-row">
            <SectionNav
              aria-label="设置分区"
              idBase="settings-nav"
              panelIdBase="settings-panel"
              value={section}
              onChange={handleSelectSection}
              groups={filteredGroups}
              extraGroups={extraGroups}
              headerSlot={accountHeaderSlot}
              showGroupHeaders={false}
              className="w-[184px] bg-sidebar lg:w-[228px]"
            />
            <div
              ref={tabpanelRef}
              role="tabpanel"
              id={`settings-panel-${section}`}
              aria-labelledby={`settings-nav-${section}`}
              tabIndex={0}
              className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-surface outline-none"
            >
              {currentSection && (
                <div className="border-b border-border/80 px-5 pt-5 pb-3.5 md:px-7 md:pt-6">
                  <h2 className="text-xl font-semibold tracking-tight text-fg">
                    {currentSection.heading ?? currentSection.label}
                  </h2>
                </div>
              )}
              <SettingsPanel {...panelProps} onCloseSettings={onClose} />
            </div>
          </div>
        ) : isMobileHome ? (
          <MobileSettingsHome
            user={user}
            theme={theme}
            sections={sections}
            animateBack={mobileDir === "back"}
            onSelect={handleMobileDrillIn}
          />
        ) : (
          <div
            key={section}
            className={cn(
              "flex min-h-0 min-w-0 flex-1 flex-col bg-surface",
              mobileDir === "in" && "oc-settings-drill-in",
            )}
          >
            <header
              data-testid="settings-mobile-detail-header"
              className="grid h-[52px] shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-border/80 bg-surface px-3"
            >
              <div className="flex items-center justify-start">
                <button
                  type="button"
                  onClick={handleMobileBack}
                  aria-label="返回设置"
                  className="inline-flex min-h-10 items-center gap-0.5 rounded-lg px-2 text-body font-medium text-accent transition-colors hover:bg-hover active:bg-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
                  <span>返回</span>
                </button>
              </div>
              <span
                id="settings-mobile-detail-title"
                data-testid="settings-mobile-detail-title"
                className="truncate text-title font-semibold tracking-tight text-fg"
              >
                {currentSection?.heading ?? currentSection?.label}
              </span>
              <div className="flex items-center justify-end">
                <IconButton aria-label="关闭" size="sm" shape="square" onClick={onClose}>
                  <X size={16} />
                </IconButton>
              </div>
            </header>
            <div
              ref={tabpanelRef}
              role="tabpanel"
              id={`settings-panel-${section}`}
              aria-labelledby="settings-mobile-detail-title"
              className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-surface outline-none"
            >
              <SettingsPanel {...panelProps} onCloseSettings={onClose} />
            </div>
          </div>
        )}
      </Modal>

      {auth && (
        <SubscriptionDialog
          open={subOpen}
          auth={auth}
          onClose={() => setSubOpen(false)}
          onPaid={onPaid}
        />
      )}
    </>
  );
}

const EmbeddedMemoryWorkspace = createRetryableLazy(() =>
  domainViews().memory().then((m) => ({ default: m.MemoryWorkspaceView })),
);

const LazyChatAppsDialog = createRetryableLazy(() => import("./settings/ChatAppsDialog"));

function MobileSettingsHome({
  user,
  theme,
  sections,
  animateBack,
  onSelect,
}: {
  user: User | null;
  theme: Theme;
  sections: SectionDef[];
  animateBack: boolean;
  onSelect: (section: SettingsSection) => void;
}) {
  const displayName = user?.displayName?.trim() || "未登录";
  const scopeLabel = user?.org ? user.org.name : "个人版";
  const subtitle = user ? `${scopeLabel} · 管理账户和账单` : "登录以同步设置";

  const grouped = useMemo(
    () =>
      MOBILE_SECTION_GROUPS.map((group) => ({
        ...group,
        items: sections.filter((s) => s.mobileGroup === group.id),
      })).filter((group) => group.items.length > 0),
    [sections],
  );

  return (
    <nav
      aria-label="设置分区"
      data-testid="settings-mobile-home"
      className={cn(
        "min-h-0 flex-1 overflow-y-auto bg-bg px-4 pt-3 pb-8",
        animateBack && "oc-settings-drill-back",
      )}
    >
      <div className="mx-auto flex max-w-lg flex-col gap-5 sm:max-w-2xl">
        <button
          type="button"
          onClick={() => onSelect("account")}
          data-testid="settings-mobile-account-card"
          data-mobile-section="account"
          data-product-feature={PRODUCT_CAPABILITIES.billing.id}
          className="flex w-full items-center gap-3.5 rounded-2xl border border-border/80 bg-surface p-3.5 text-left shadow-soft transition-colors hover:bg-hover/40 active:bg-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {user?.avatarUrl ? (
            <img
              src={user.avatarUrl}
              alt={displayName}
              className="size-11 shrink-0 rounded-full border border-border object-cover"
            />
          ) : (
            <span
              aria-hidden="true"
              className="flex size-11 shrink-0 items-center justify-center rounded-full bg-accent text-section font-semibold text-accent-fg"
            >
              {userInitial(user?.displayName)}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-section font-semibold leading-tight text-fg">
              {displayName}
            </div>
            <div className="mt-1 truncate text-meta leading-tight text-muted">{subtitle}</div>
          </div>
          <ChevronRight
            size={17}
            strokeWidth={1.75}
            className="shrink-0 text-faint"
            aria-hidden="true"
          />
        </button>

        {grouped.map((group) => (
          <section key={group.id} aria-label={group.label}>
            <div className="px-3 pb-1.5 text-caption font-medium tracking-wide text-faint">
              {group.label}
            </div>
            <div className="overflow-hidden rounded-2xl border border-border/80 bg-surface shadow-soft">
              {group.items.map((it, idx) => {
                const trailingSummary =
                  it.id === "preferences" ? themeSummaryLabel(theme) : null;
                return (
                  <div key={it.id}>
                    {idx > 0 && <div className="ml-[58px] h-px bg-border/70" aria-hidden="true" />}
                    <button
                      type="button"
                      onClick={() => onSelect(it.id)}
                      data-mobile-section={it.id}
                      data-product-feature={it.featureId}
                      className="flex min-h-[52px] w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/40 active:bg-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "flex size-8 shrink-0 items-center justify-center rounded-xl",
                          it.mobileIconClass ?? "bg-hover text-muted",
                        )}
                      >
                        {it.icon}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-section font-medium text-fg">
                        {it.label}
                      </span>
                      {trailingSummary && (
                        <span className="max-w-[110px] shrink-0 truncate text-meta text-faint">
                          {trailingSummary}
                        </span>
                      )}
                      <ChevronRight
                        size={16}
                        strokeWidth={1.75}
                        className="shrink-0 text-faint"
                        aria-hidden="true"
                      />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </nav>
  );
}

const ACCOUNT_SUBTABS: { value: AccountSubTab; label: string }[] = [
  { value: "billing", label: "总览" },
  { value: "usage", label: "用量明细" },
];

const ABOUT_SUBTABS: { value: AboutSubTab; label: string }[] = [
  { value: "about", label: "应用信息" },
  { value: "feedback", label: "意见反馈" },
];

function DeveloperModeSection({
  auth,
  user,
  canAccessDeveloperApi,
}: {
  auth: AuthSession;
  user: User | null;
  canAccessDeveloperApi: boolean;
}) {
  const [developerMode, setDeveloperMode] = useDeveloperMode();

  return (
    <div className="flex flex-col">
      <section
        id="settings-developer-mode"
        data-testid="settings-developer-mode-card"
        className="scroll-mt-4 border-b border-border/80 px-5 py-5 md:px-7"
      >
        <div className="flex items-start justify-between gap-4 rounded-xl border border-border bg-surface p-4">
          <div className="min-w-0">
            <div className="text-section font-semibold text-fg">开发者模式</div>
            <p className="mt-1 text-meta leading-relaxed text-muted">
              开启后显示技术明细、API、MCP/OpenAPI、源码模式与斜杠调试指令
            </p>
          </div>
          <Switch
            aria-label="开发者模式"
            data-testid="developer-mode-switch"
            checked={developerMode}
            onCheckedChange={setDeveloperMode}
          />
        </div>
      </section>

      {canAccessDeveloperApi ? (
        <ApiAccessTab auth={auth} isAdmin={isAdminUser(user)} canAccess={canAccessDeveloperApi} />
      ) : (
        <div className="px-5 py-5 md:px-7">
          <p className="text-caption text-faint">
            开发者 API 工作台暂未对当前账号开放，仅支持管理员或已开通权限的账号使用。
          </p>
        </div>
      )}
    </div>
  );
}

function ChannelsPanel({
  auth,
  agents,
  modelId,
  prefs,
  prefsLoading,
  prefsErr,
  onRetryPrefs,
  onPatch,
  onOpenChatApps,
}: {
  auth: AuthSession;
  agents: { id: string; name: string }[];
  modelId?: string;
  prefs: PrefsView | null;
  prefsLoading: boolean;
  prefsErr: string | null;
  onRetryPrefs: () => void;
  onPatch: (patch: Record<string, unknown>) => Promise<void>;
  onOpenChatApps?: () => void;
}) {
  void onOpenChatApps;
  const cfg = getCachedPublicConfig();
  const chatAppsEnabled = cfg?.featureChatApps !== false;

  if (!chatAppsEnabled) {
    return (
      <div
        data-testid="settings-channels-section"
        className="flex min-w-0 max-w-2xl flex-col gap-5 px-4 py-4 md:px-7 md:py-5"
      >
        {prefsLoading || !prefs ? (
          <div className="flex items-center justify-center px-5 py-14">
            {prefsErr ? (
              <div className="oc-callout oc-callout-danger flex w-full max-w-sm flex-col items-center gap-3 rounded-2xl px-5 py-5 text-center">
                <span
                  className="oc-icon-badge oc-icon-badge-danger size-9 rounded-xl"
                  aria-hidden="true"
                >
                  <AlertCircle size={17} strokeWidth={1.8} />
                </span>
                <span className="text-body font-medium text-danger">{prefsErr}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  className="oc-btn-tactile oc-btn-secondary-craft"
                  onClick={onRetryPrefs}
                >
                  重试
                </Button>
              </div>
            ) : (
              <div className="oc-surface-card inline-flex items-center gap-2.5 rounded-full px-4 py-2 text-body text-muted">
                <Spinner /> 加载消息渠道…
              </div>
            )}
          </div>
        ) : (
          <QqBindingCard auth={auth} prefs={prefs} onPatch={onPatch} />
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="settings-channels-section"
      className="flex min-w-0 max-w-2xl flex-col px-4 py-4 md:px-7 md:py-5"
    >
      <LazyBoundary
        fallback={
          <div className="flex items-center justify-center px-5 py-14">
            <div className="oc-surface-card inline-flex items-center gap-2.5 rounded-full px-4 py-2 text-body text-muted">
              <Spinner /> 加载消息渠道…
            </div>
          </div>
        }
      >
        <LazyChatAppsDialog embedded auth={auth} agents={agents as Agent[]} model={modelId} />
      </LazyBoundary>
    </div>
  );
}

function SettingsPanel({
  memorySession,
  activeSessionId,
  agentId,
  agents,
  modelId,
  section,
  desktop,
  auth,
  user,
  theme,
  accountSubTab,
  onSelectAccountSubTab,
  aboutSubTab,
  onSelectAboutSubTab,
  prefs,
  prefsLoading,
  privacySupport,
  autoDreamFeature,
  prefsErr,
  onRetryPrefs,
  onSetTheme,
  onPatch,
  onManageSub,
  ledgerReload,
  onRefreshMe,
  onOpenHelp,
  changelogVersion,
  onOpenChangelog,
  onOpenChatApps,
  feedbackContext,
  requestedUsageView,
  canAccessDeveloperApi,
  onOpenProjectSettings,
  onCloseSettings,
}: {
  memorySession?: SettingsCenterProps["memorySession"];
  activeSessionId?: string;
  agentId: string;
  agents: { id: string; name: string }[];
  modelId?: string;
  section: SettingsSection;
  desktop: boolean;
  auth: AuthSession | null;
  user: User | null;
  theme: Theme;
  accountSubTab: AccountSubTab;
  onSelectAccountSubTab: (next: AccountSubTab) => void;
  aboutSubTab: AboutSubTab;
  onSelectAboutSubTab: (next: AboutSubTab) => void;
  prefs: PrefsView | null;
  prefsLoading: boolean;
  privacySupport: PromptPrivacySupport;
  autoDreamFeature: AutoDreamFeatureView | null;
  prefsErr: string | null;
  onRetryPrefs: () => void;
  onSetTheme: (t: Theme) => void;
  onPatch: (patch: Record<string, unknown>) => Promise<void>;
  onManageSub: () => void;
  ledgerReload: number;
  onRefreshMe?: () => void;
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  changelogVersion?: string | null;
  onOpenChangelog?: () => void;
  onOpenChatApps?: () => void;
  feedbackContext?: { sessionId: string | null; requestId: string | null };
  requestedUsageView?: { view: UsageView; nonce: number } | null;
  canAccessDeveloperApi: boolean;
  onOpenProjectSettings?: () => void;
  onCloseSettings?: () => void;
}) {
  void desktop;
  if (!auth) {
    return (
      <div className="px-5 py-10">
        <div className="oc-surface-card mx-auto flex max-w-sm flex-col items-center gap-2.5 rounded-2xl px-6 py-8 text-center">
          <span className="oc-icon-badge size-10 rounded-xl" aria-hidden="true">
            <Lock size={17} strokeWidth={1.8} />
          </span>
          <p className="text-body text-muted">请先登录。</p>
        </div>
      </div>
    );
  }

  if (section === "account" || section === "usage") {
    return (
      <div className="flex flex-col" data-product-feature={PRODUCT_CAPABILITIES.billing.id}>
        <div
          className="border-b border-border/80 px-5 pt-2 md:px-7"
          data-testid="account-billing-subtabs"
        >
          <Tabs
            aria-label="账户子视图"
            variant="underline"
            value={accountSubTab}
            onValueChange={(v) => onSelectAccountSubTab(v as AccountSubTab)}
            items={ACCOUNT_SUBTABS}
            className="-mb-px"
          />
        </div>
        {accountSubTab === "usage" ? (
          <UsageTab
            auth={auth}
            onOpenProjectSettings={onOpenProjectSettings}
            requestedView={requestedUsageView}
          />
        ) : (
          <AccountTab
            auth={auth}
            user={user}
            onManageSub={onManageSub}
            reloadKey={ledgerReload}
            onRefreshMe={onRefreshMe}
          />
        )}
      </div>
    );
  }

  if (section === "api-access") {
    return (
      <DeveloperModeSection
        auth={auth}
        user={user}
        canAccessDeveloperApi={canAccessDeveloperApi}
      />
    );
  }

  if (section === "memory") {
    return (
      <LazyBoundary
        fallback={
          <div className="flex items-center justify-center px-5 py-14">
            <div className="oc-surface-card inline-flex items-center gap-2.5 rounded-full px-4 py-2 text-body text-muted">
              <Spinner /> 加载个性化设置…
            </div>
          </div>
        }
      >
        <EmbeddedMemoryWorkspace
          embedded
          memorySession={memorySession}
          auth={auth}
          agentId={agentId}
          agents={agents}
          onOpenHelp={onOpenHelp}
        />
      </LazyBoundary>
    );
  }

  if (section === "preferences") {
    return (
      <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.preferences.id}>
        {prefsLoading || !prefs ? (
          <div className="flex items-center justify-center px-5 py-14">
            {prefsErr ? (
              <div className="oc-callout oc-callout-danger flex w-full max-w-sm flex-col items-center gap-3 rounded-2xl px-5 py-5 text-center">
                <span
                  className="oc-icon-badge oc-icon-badge-danger size-9 rounded-xl"
                  aria-hidden="true"
                >
                  <AlertCircle size={17} strokeWidth={1.8} />
                </span>
                <span className="text-body font-medium text-danger">{prefsErr}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  className="oc-btn-tactile oc-btn-secondary-craft"
                  onClick={onRetryPrefs}
                >
                  重试
                </Button>
              </div>
            ) : (
              <div className="oc-surface-card inline-flex items-center gap-2.5 rounded-full px-4 py-2 text-body text-muted">
                <Spinner /> 加载通用设置…
              </div>
            )}
          </div>
        ) : (
          <PreferencesTab
            activeSessionId={activeSessionId}
            privacySupport={privacySupport}
            autoDreamFeature={autoDreamFeature}
            auth={auth}
            prefs={prefs}
            theme={theme}
            onSetTheme={onSetTheme}
            onPatch={onPatch}
          />
        )}
      </div>
    );
  }

  if (section === "devices") {
    return (
      <div className="flex min-w-0 max-w-3xl flex-col gap-6 px-4 py-4 md:px-7 md:py-5">
        <DesktopDevicesSection auth={auth} onCloseSettings={onCloseSettings} />
      </div>
    );
  }

  if (section === "channels") {
    return (
      <ChannelsPanel
        auth={auth}
        agents={agents}
        modelId={modelId}
        prefs={prefs}
        prefsLoading={prefsLoading}
        prefsErr={prefsErr}
        onRetryPrefs={onRetryPrefs}
        onPatch={onPatch}
        onOpenChatApps={onOpenChatApps}
      />
    );
  }

  if (section === "hotkeys") {
    return (
      <BuiltinHotkeysTable
        hotkeys={prefs?.hotkeys}
        onSaveHotkeys={(nextHotkeys) => onPatch({ hotkeys: nextHotkeys })}
      />
    );
  }

  if (section === "about" || section === "feedback") {
    return (
      <div className="flex flex-col">
        <div
          className="border-b border-border/80 px-5 pt-2 md:px-7"
          data-testid="about-section-subtabs"
        >
          <Tabs
            aria-label="关于子视图"
            variant="underline"
            value={aboutSubTab}
            onValueChange={(v) => onSelectAboutSubTab(v as AboutSubTab)}
            items={ABOUT_SUBTABS}
            className="-mb-px"
          />
        </div>
        {aboutSubTab === "feedback" ? (
          <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.feedback.id}>
            {user ? (
              <FeedbackTab auth={auth} userId={user.id} context={feedbackContext} />
            ) : (
              <div className="flex justify-center px-5 py-12">
                <div className="oc-surface-card inline-flex items-center gap-2 rounded-full px-4 py-2 text-body text-muted">
                  <Spinner /> 正在加载账号信息…
                </div>
              </div>
            )}
          </div>
        ) : (
          <AboutSection
            changelogVersion={changelogVersion}
            onOpenChangelog={onOpenChangelog}
          />
        )}
      </div>
    );
  }

  // 未知分区回落账户页。
  return (
    <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.billing.id}>
      <AccountTab
        auth={auth}
        user={user}
        onManageSub={onManageSub}
        reloadKey={ledgerReload}
        onRefreshMe={onRefreshMe}
      />
    </div>
  );
}

const SECTIONS: SectionDef[] = [
  {
    id: "preferences",
    label: "通用",
    heading: "通用",
    icon: <SlidersHorizontal size={16} strokeWidth={1.7} />,
    keywords: [
      "通用",
      "偏好",
      "主题",
      "外观",
      "深色",
      "浅色",
      "跟随系统",
      "模型",
      "思考",
      "思考深度",
      "发送",
      "交互",
      "输入预测",
      "字号",
      "通知",
      "提醒",
      "general",
      "theme",
    ],
    featureId: PRODUCT_CAPABILITIES.preferences.id,
    mobileGroup: "common",
    mobileIconClass: "bg-accent-soft text-accent",
  },
  {
    id: "account",
    label: "账户",
    heading: "账户",
    icon: <UserIcon size={16} strokeWidth={1.7} />,
    keywords: [
      "账户",
      "账单",
      "计费",
      "用量",
      "套餐",
      "积分",
      "余额",
      "统计",
      "明细",
      "按日",
      "模型",
      "邮箱",
      "组织",
      "account",
      "billing",
      "usage",
      "credits",
    ],
    featureId: PRODUCT_CAPABILITIES.billing.id,
  },
  {
    id: "memory",
    label: "个性化",
    heading: "个性化",
    icon: <Brain size={16} strokeWidth={1.7} />,
    keywords: [
      "个性化",
      "记忆",
      "长期记忆",
      "关于我",
      "个人画像",
      "项目记忆",
      "自动学习",
      "风格",
      "memory",
      "personalization",
    ],
    featureId: PRODUCT_CAPABILITIES.memory.id,
    mobileGroup: "common",
    mobileIconClass: "bg-info-soft text-info",
  },
  {
    id: "devices",
    label: "我的电脑",
    heading: "我的电脑",
    icon: <MonitorSmartphone size={16} strokeWidth={1.7} />,
    keywords: [
      "我的电脑",
      "电脑",
      "桌面",
      "设备",
      "配对",
      "本机",
      "绑定",
      "自动审批",
      "完全允许",
      "授权文件夹",
      "跨设备访问",
      "开机启动",
      "托盘",
      "切换服务器",
      "desktop",
      "devices",
      "Windows",
      "macOS",
      "下载",
    ],
    mobileGroup: "common",
    mobileIconClass: "bg-warning-soft text-warning",
  },
  {
    id: "channels",
    label: "消息渠道",
    heading: "消息渠道",
    icon: <MessagesSquare size={16} strokeWidth={1.7} />,
    keywords: [
      "渠道",
      "消息渠道",
      "微信",
      "飞书",
      "钉钉",
      "企业微信",
      "QQ",
      "聊天应用",
      "机器人",
      "channels",
    ],
    mobileGroup: "common",
    mobileIconClass: "bg-success-soft text-success",
  },
  {
    id: "hotkeys",
    label: "快捷键",
    heading: "快捷键",
    icon: <Keyboard size={16} strokeWidth={1.7} />,
    keywords: ["快捷键", "键盘", "录制", "绑定", "hotkeys", "shortcuts", "keyboard"],
  },
  {
    id: "api-access",
    label: "开发者",
    heading: "开发者",
    icon: <Code2 size={16} strokeWidth={1.7} />,
    keywords: [
      "开发者",
      "高级",
      "开发者模式",
      "API",
      "OpenAI",
      "Claude",
      "Anthropic",
      "Gemini",
      "MCP",
      "OpenAPI",
      "源码模式",
      "密钥",
      "key",
      "SDK",
      "Playground",
      "调试",
      "审计",
    ],
    mobileGroup: "support",
    mobileIconClass: "bg-info-soft text-info",
  },
  {
    id: "about",
    label: "关于",
    heading: "关于",
    icon: <Info size={16} strokeWidth={1.7} />,
    keywords: [
      "关于",
      "版本",
      "更新",
      "反馈",
      "意见反馈",
      "协议",
      "隐私",
      "公众号",
      "微信",
      "二维码",
      "about",
      "feedback",
    ],
    mobileGroup: "support",
    mobileIconClass: "bg-hover text-muted",
  },
];
