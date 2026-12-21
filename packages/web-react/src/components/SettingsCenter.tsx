import type { PromptPrivacySupport } from "@openclaude/protocol/promptPrivacy";
import {
  ChevronLeft,
  X,
  Brain,
  Code2,
  Info,
  Keyboard,
  MonitorSmartphone,
  MessageSquare,
  SlidersHorizontal,
  Sparkles,
  User as UserIcon,
  AlertCircle,
  ChevronRight,
  Lock,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import type { Theme } from "../hooks/useTheme";
import { getCachedPublicConfig } from "../lib/api";
import { type ProductFeatureId, PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type { AutoDreamFeatureView, PrefsView } from "../lib/modelPreferences";
import type { AuthSession, User } from "../lib/types";
import { cn } from "../lib/utils";
import { SubscriptionDialog } from "./settings/SubscriptionDialog";
import { type UsageView, UsageTab } from "./settings/UsageTab";
import { IconButton, Modal, SectionNav, Button, Spinner } from "./ui";
import { AtelierLazyIcon } from "./ui/AtelierLazyIcons";
import { useSettingsCenter, type SettingsCenterProps } from "./settings/useSettingsCenter";
import { AboutSection, currentBuildId } from "./settings/SettingsAbout";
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
              showGroupHeaders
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
              <SettingsPanel {...panelProps} />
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
              <SettingsPanel {...panelProps} />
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
  const subtitle = user ? `${scopeLabel} · 管理账户与套餐` : "登录以同步账户与设置";
  const build = currentBuildId();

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
                  it.id === "preferences"
                    ? themeSummaryLabel(theme)
                    : it.id === "about" && build
                      ? build.slice(0, 12)
                      : null;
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

// The usage entry belongs to the common group on mobile and the account group on desktop.
const USAGE_SECTION: SectionDef = {
  id: "usage",
  label: "用量与计费",
  heading: "用量与计费",
  icon: <Sparkles size={16} strokeWidth={1.7} />,
  keywords: ["用量", "计费", "统计", "模型", "明细", "按日", "token", "积分", "usage", "credits"],
  featureId: PRODUCT_CAPABILITIES.billing.id,
  group: "account",
  mobileGroup: "common",
  mobileIconClass: "bg-warning-soft text-warning",
};

function SettingsPanel({
  activeSessionId,
  agentId,
  agents,
  section,
  auth,
  user,
  theme,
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
  feedbackContext,
  requestedUsageView,
  canAccessDeveloperApi,
  onOpenProjectSettings,
}: {
  activeSessionId?: string;
  agentId: string;
  agents: { id: string; name: string }[];
  section: SettingsSection;
  auth: AuthSession | null;
  user: User | null;
  theme: Theme;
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
  feedbackContext?: { sessionId: string | null; requestId: string | null };
  requestedUsageView?: { view: UsageView; nonce: number } | null;
  canAccessDeveloperApi: boolean;
  onOpenProjectSettings?: () => void;
}) {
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

  if (section === "account") {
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

  if (section === "usage") {
    return (
      <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.billing.id}>
        <UsageTab
          auth={auth}
          onOpenProjectSettings={onOpenProjectSettings}
          requestedView={requestedUsageView}
        />
      </div>
    );
  }

  if (section === "api-access") {
    return (
      <ApiAccessTab auth={auth} isAdmin={isAdminUser(user)} canAccess={canAccessDeveloperApi} />
    );
  }

  if (section === "memory") {
    return (
      <LazyBoundary
        fallback={
          <div className="flex items-center justify-center px-5 py-14">
            <div className="oc-surface-card inline-flex items-center gap-2.5 rounded-full px-4 py-2 text-body text-muted">
              <Spinner /> 加载记忆…
            </div>
          </div>
        }
      >
        <EmbeddedMemoryWorkspace
          embedded
          auth={auth}
          agentId={agentId}
          agents={agents}
          onOpenHelp={onOpenHelp}
        />
      </LazyBoundary>
    );
  }

  // 快捷键页立即渲染（不因 prefs 加载中/失败被挡住，审计 SET-02）；水合完成后支持写入 PATCH /api/me/preferences。
  if (section === "hotkeys") {
    return (
      <BuiltinHotkeysTable
        hotkeys={prefs?.hotkeys}
        onSaveHotkeys={(nextHotkeys) => onPatch({ hotkeys: nextHotkeys })}
      />
    );
  }

  if (section === "preferences") {
    const cfg = getCachedPublicConfig();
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
                <Spinner /> 加载偏好…
              </div>
            )}
          </div>
        ) : (
          <>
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
            {/* Compatibility only for editions without a Chat Apps entry. */}
            {cfg && !cfg.featureChatApps && (
              <QqBindingCard auth={auth} prefs={prefs} onPatch={onPatch} />
            )}
          </>
        )}
      </div>
    );
  }

  if (section === "feedback") {
    return (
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
    );
  }

  if (section === "devices") {
    return (
      <div className="min-w-0 max-w-3xl px-4 py-4 md:px-7 md:py-5">
        <DesktopDevicesSection auth={auth} />
      </div>
    );
  }

  if (section === "about") {
    return (
      <AboutSection
        changelogVersion={changelogVersion}
        onOpenChangelog={onOpenChangelog}
      />
    );
  }

  // 未知分区（含已删的 github/plugins）回落账户页。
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
    id: "account",
    label: "账户",
    heading: "账户",
    icon: <UserIcon size={16} strokeWidth={1.7} />,
    keywords: [
      "账户",
      "计费",
      "套餐",
      "积分",
      "余额",
      "邮箱",
      "ID",
      "组织",
      "账单",
      "account",
      "billing",
    ],
    featureId: PRODUCT_CAPABILITIES.billing.id,
    group: "account",
  },
  USAGE_SECTION,
  {
    id: "devices",
    label: "设备管理",
    heading: "设备管理",
    icon: <MonitorSmartphone size={16} strokeWidth={1.7} />,
    keywords: ["桌面", "电脑", "配对", "本机", "绑定", "解绑", "重命名", "执行环境", "离线", "desktop", "devices", "Windows", "macOS", "下载"],
    group: "account",
    mobileGroup: "common",
    mobileIconClass: "bg-info-soft text-info",
  },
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
      "模型",
      "思考",
      "发送",
      "交互",
      "输入预测",
      "字号",
      "通知",
      "提醒",
      "隐私",
      "记忆",
      "自动学习",
      "auto-dream",
      "general",
      "theme",
    ],
    featureId: PRODUCT_CAPABILITIES.preferences.id,
    group: "settings",
    mobileGroup: "common",
    mobileIconClass: "bg-accent-soft text-accent",
  },
  {
    id: "memory",
    label: "记忆",
    heading: "记忆",
    icon: <Brain size={16} strokeWidth={1.7} />,
    keywords: [
      "记忆",
      "长期记忆",
      "关于我",
      "个人画像",
      "项目记忆",
      "自动学习",
      "auto-dream",
      "memory",
      "personalization",
    ],
    featureId: PRODUCT_CAPABILITIES.memory.id,
    group: "settings",
    mobileGroup: "common",
    mobileIconClass: "bg-info-soft text-info",
  },
  {
    id: "hotkeys",
    label: "快捷键",
    heading: "键盘快捷键",
    icon: <Keyboard size={16} strokeWidth={1.7} />,
    keywords: ["快捷键", "键盘", "录制", "绑定", "shortcuts", "hotkeys", "keyboard"],
    group: "settings",
  },
  {
    id: "api-access",
    label: "开发者 API",
    heading: "开发者 API",
    icon: <Code2 size={16} strokeWidth={1.7} />,
    keywords: [
      "开发者",
      "API",
      "OpenAI",
      "GPT",
      "Claude",
      "Anthropic",
      "Gemini",
      "密钥",
      "key",
      "token",
      "SDK",
      "Playground",
      "调试",
      "审计",
    ],
    group: "developer",
    mobileGroup: "support",
    mobileIconClass: "bg-info-soft text-info",
  },
  {
    id: "feedback",
    label: "反馈",
    heading: "反馈",
    icon: <MessageSquare size={16} strokeWidth={1.7} />,
    keywords: ["反馈", "建议", "问题", "工单", "feedback"],
    featureId: PRODUCT_CAPABILITIES.feedback.id,
    group: "other",
    mobileGroup: "support",
    mobileIconClass: "bg-success-soft text-success",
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
      "协议",
      "隐私",
      "公众号",
      "微信",
      "二维码",
      "about",
      "wechat",
    ],
    group: "other",
    mobileGroup: "support",
    mobileIconClass: "bg-hover text-muted",
  },
];
