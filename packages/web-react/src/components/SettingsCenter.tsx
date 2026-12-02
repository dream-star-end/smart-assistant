import { DEFAULT_PROMPT_PRIVACY_SUPPORT, parsePromptPrivacySupport, type PromptPrivacySupport } from '@openclaude/protocol/browser'
import {
  AlertCircle,
  ArrowUpRight,
  Brain,
  Clock,
  Code2,
  Info,
  Keyboard,
  Lock,
  MessageSquare,
  Plug,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  User as UserIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Theme } from "../hooks/useTheme";
import { useMdViewport } from "../hooks/useMdViewport";
import { api, apiErrorMessage } from "../lib/api";
import { appUpdate } from "../lib/appUpdate";
import { BRAND } from "../lib/brand";
import { filedIcp } from "../lib/legal";
import type { ManageTab } from "../lib/manageTabs";
import {
  PRODUCT_CAPABILITIES,
  type ProductFeatureId,
  type SettingsDestinationSection,
} from "../lib/productCapabilities";
import { applyIntelligentUiSnapshot } from "../lib/intelligentUi";
import { type PrefsView, extractPrefs } from "../lib/modelPreferences";
import type { AuthSession, User } from "../lib/types";
import { cn } from "../lib/utils";
import { AccountTab } from "./settings/AccountTab";
import { ApiAccessTab } from "./settings/ApiAccessTab";
import { FeedbackTab } from "./settings/FeedbackTab";
import { BuiltinHotkeysTable, PreferencesTab } from "./settings/PreferencesTab";
import { SubscriptionDialog } from "./settings/SubscriptionDialog";
import { UsageTab } from "./settings/UsageTab";
import { Avatar, Button, Modal, SectionNav, Spinner, Tabs } from "./ui";
import { AtelierIcon } from "./ui/AtelierIcons";
import { AtelierLazyIcon } from "./ui/AtelierLazyIcons";

export type SettingsSection = SettingsDestinationSection;

type SectionDef = {
  id: SettingsSection;
  label: string;
  /** 右侧内容顶栏展示的大标题；缺省同 label。 */
  heading?: string;
  /** 窄屏宫格列宽有限，长标签提供紧凑短名避免截断。 */
  narrowLabel?: string;
  icon: ReactNode;
  keywords?: string[];
  featureId?: ProductFeatureId;
  group: "account" | "settings" | "developer" | "other";
};

const SECTION_GROUPS: { id: SectionDef["group"]; label: string }[] = [
  { id: "account", label: "账户" },
  { id: "settings", label: "设置" },
  { id: "developer", label: "开发者与集成" },
  { id: "other", label: "其他" },
];

const SECTIONS: SectionDef[] = [
  {
    id: "account",
    label: "账户",
    heading: "账户",
    narrowLabel: "账户",
    icon: <UserIcon size={16} strokeWidth={1.7} />,
    keywords: ["账户", "计费", "套餐", "积分", "余额", "邮箱", "ID", "组织", "账单", "account", "billing"],
    featureId: PRODUCT_CAPABILITIES.billing.id,
    group: "account",
  },
  {
    id: "usage",
    label: "用量与计费",
    heading: "用量与计费",
    narrowLabel: "用量",
    icon: <Sparkles size={16} strokeWidth={1.7} />,
    keywords: ["用量", "计费", "统计", "模型", "明细", "按日", "token", "积分", "usage", "credits"],
    featureId: PRODUCT_CAPABILITIES.billing.id,
    group: "account",
  },
  {
    id: "preferences",
    label: "通用",
    heading: "通用",
    narrowLabel: "偏好",
    icon: <SlidersHorizontal size={16} strokeWidth={1.7} />,
    keywords: ["通用", "偏好", "主题", "外观", "深色", "浅色", "模型", "思考", "发送", "通知", "隐私", "general", "theme"],
    featureId: PRODUCT_CAPABILITIES.preferences.id,
    group: "settings",
  },
  {
    id: "hotkeys",
    label: "快捷键",
    heading: "键盘快捷键",
    narrowLabel: "快捷键",
    icon: <Keyboard size={16} strokeWidth={1.7} />,
    keywords: ["快捷键", "键盘", "录制", "绑定", "shortcuts", "hotkeys", "keyboard"],
    group: "settings",
  },
  {
    id: "api-access",
    label: "开发者 API",
    heading: "开发者",
    narrowLabel: "API",
    icon: <Code2 size={16} strokeWidth={1.7} />,
    keywords: ["开发者", "API", "密钥", "key", "token", "cc switch", "claude code", "审计", "developers"],
    group: "developer",
  },
  {
    id: "feedback",
    label: "反馈",
    heading: "反馈",
    narrowLabel: "反馈",
    icon: <MessageSquare size={16} strokeWidth={1.7} />,
    keywords: ["反馈", "建议", "问题", "工单", "feedback"],
    featureId: PRODUCT_CAPABILITIES.feedback.id,
    group: "other",
  },
  {
    id: "about",
    label: "关于",
    heading: "关于",
    narrowLabel: "关于",
    icon: <Info size={16} strokeWidth={1.7} />,
    keywords: ["关于", "版本", "更新", "协议", "隐私", "about"],
    group: "other",
  },
];

const MANAGE_SHORTCUTS: { tab: ManageTab; label: string; icon: ReactNode; keywords: string[] }[] = [
  {
    tab: "skills",
    label: "技能",
    icon: <Puzzle size={16} strokeWidth={1.7} />,
    keywords: ["技能", "skills", "工作流"],
  },
  {
    tab: "cron",
    label: "自动化",
    icon: <Clock size={16} strokeWidth={1.7} />,
    keywords: ["自动化", "定时", "cron", "任务", "automations"],
  },
  {
    tab: "connectors",
    label: "连接器",
    icon: <Plug size={16} strokeWidth={1.7} />,
    keywords: ["连接器", "插件", "connectors", "plugins"],
  },
  {
    tab: "memory",
    label: "记忆",
    icon: <Brain size={16} strokeWidth={1.7} />,
    keywords: ["记忆", "上下文", "memory", "personalization"],
  },
];

function isAdminUser(user: User | null): boolean {
  return user?.role === "admin" || user?.roles.includes("admin") === true;
}

function userInitial(name?: string | null): string {
  const trimmed = name?.trim();
  if (!trimmed) return "U";
  return Array.from(trimmed)[0]?.toUpperCase() ?? "U";
}

function useVisibleSections() {
  return useMemo(() => {
    const groups = SECTION_GROUPS.map((g) => ({
      label: g.label,
      items: SECTIONS.filter((s) => s.group === g.id),
    })).filter((g) => g.items.length > 0);
    return {
      sections: SECTIONS,
      groups,
    };
  }, []);
}

/**
 * 统一大设置弹窗（Manus 2.0 居中大圆角双栏浮窗 + 桌面左导航搜索/账号卡/分组图标 + 窄屏宫格 tabs）。
 * 不是 `/settings` 路由。教程深链仍走 `openSettings(section)`。
 */
export function SettingsCenter({
  activeSessionId,
  open,
  auth,
  user,
  theme,
  demo,
  onClose,
  onSetTheme,
  onRefreshMe,
  onPreferencesChange,
  onOpenProjectSettings,
  onSwitchToManage,
  feedbackContext,
  initialSection = "account",
  subscribeOpenSignal = 0,
  onSubscribeSignalConsumed,
  preferencesRevision = 0,
}: {
  activeSessionId?: string;
  preferencesRevision?: number;
  open: boolean;
  auth: AuthSession | null;
  user: User | null;
  theme: Theme;
  demo?: boolean;
  onClose: () => void;
  onSetTheme: (t: Theme) => void;
  onRefreshMe?: () => void;
  onPreferencesChange?: (prefs: PrefsView, patch?: Record<string, unknown>) => void;
  /** 保留给 App 装配；GitHub/插件已从设置分区移除，教程深链走 openRepo/openManage。 */
  onOpenManage?: () => void;
  onOpenRepo?: () => void;
  /** 可选直达管理中心（技能 / 自动化 / 连接器 / 记忆），使设置与管理在左侧栏无缝打通。 */
  onSwitchToManage?: (tab: ManageTab) => void;
  /** 用量页 facade 未绑定：关设置后打开当前聊天项目设置。 */
  onOpenProjectSettings?: () => void;
  feedbackContext?: { sessionId: string | null; requestId: string | null };
  initialSection?: SettingsSection;
  /** Increment to programmatically open SubscriptionDialog on the account tab. */
  subscribeOpenSignal?: number;
  /** 消费完一次性 subscribeOpenSignal 后通知父级归零，避免组件卸载重挂时重复弹出订阅弹窗。 */
  onSubscribeSignalConsumed?: () => void;
}) {
  const desktop = useMdViewport();
  const { sections, groups } = useVisibleSections();
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [subOpen, setSubOpen] = useState(false);
  const lastSubscribeSignal = useRef(0);
  const [ledgerReload, setLedgerReload] = useState(0);

  const [prefs, setPrefs] = useState<PrefsView | null>(null);
  const [prefsEpoch, setPrefsEpoch] = useState<number | null>(null);
  const [privacySupport, setPrivacySupport] = useState<PromptPrivacySupport>({ ...DEFAULT_PROMPT_PRIVACY_SUPPORT });
  const currentEpoch = auth?.snapshot().epoch ?? null;
  const [prefsLoading, setPrefsLoading] = useState(false);
  const [prefsErr, setPrefsErr] = useState<string | null>(null);
  const [prefsReloadTick, setPrefsReloadTick] = useState(0);

  // 偏好页与自定义快捷键页都需要 prefs；快捷键页即使 prefs 加载中/失败也立即可渲染默认表（审计 SET-02）。
  const needsPreferences = section === "preferences" || section === "hotkeys";

  const onSubscribeSignalConsumedRef = useRef(onSubscribeSignalConsumed);
  onSubscribeSignalConsumedRef.current = onSubscribeSignalConsumed;

  useEffect(() => {
    if (open) {
      setSection(sections.some((s) => s.id === initialSection) ? initialSection : "account");
    } else {
      setSection("account");
      setSubOpen(false);
      setPrivacySupport({ ...DEFAULT_PROMPT_PRIVACY_SUPPORT });
    }
  }, [open, initialSection, sections]);

  // 独立消费一次性订阅直达信号：归零时不重置当前分区，且避免卸载重挂后重放历史信号（OCV5-845）。
  useEffect(() => {
    if (!open || subscribeOpenSignal <= 0) {
      lastSubscribeSignal.current = 0;
      return;
    }
    if (subscribeOpenSignal !== lastSubscribeSignal.current) {
      lastSubscribeSignal.current = subscribeOpenSignal;
      setSubOpen(true);
      onSubscribeSignalConsumedRef.current?.();
    }
  }, [open, subscribeOpenSignal]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: prefsReloadTick 是显式重试触发器。
  useEffect(() => {
    if (!open || demo || !auth || !needsPreferences) {
      return;
    }
    let alive = true;
    const requestEpoch = auth.snapshot().epoch;
    setPrivacySupport({ ...DEFAULT_PROMPT_PRIVACY_SUPPORT });
    setPrefsLoading(true);
    setPrefsErr(null);
    api
      .getPreferences(auth)
      .then((snap) => {
        if (!alive || auth.snapshot().epoch !== requestEpoch) return;
        const next = extractPrefs(snap);
        setPrefs(next);
        setPrefsEpoch(requestEpoch);
        setPrivacySupport(parsePromptPrivacySupport((snap as { features?: { prompt_privacy?: unknown } }).features?.prompt_privacy) ?? { ...DEFAULT_PROMPT_PRIVACY_SUPPORT });
        applyIntelligentUiSnapshot(snap);
        onPreferencesChange?.(next);
      })
      .catch((e) => {
        if (alive) setPrefsErr(apiErrorMessage(e, "加载偏好失败"));
      })
      .finally(() => {
        if (alive) setPrefsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, demo, auth, needsPreferences, onPreferencesChange, prefsReloadTick, preferencesRevision]);

  const patchPref = useCallback(
    async (patch: Record<string, unknown>) => {
      if (!auth) return;
      const requestEpoch = auth.snapshot().epoch;
      const snap = await api.patchPreferences(auth, patch);
      if (auth.snapshot().epoch !== requestEpoch) throw new Error("登录身份已改变，请重新查看设置。");
      const next = extractPrefs(snap);
      setPrefs(next);
      setPrefsEpoch(requestEpoch);
      setPrivacySupport(parsePromptPrivacySupport((snap as { features?: { prompt_privacy?: unknown } }).features?.prompt_privacy) ?? { ...DEFAULT_PROMPT_PRIVACY_SUPPORT });
      applyIntelligentUiSnapshot(snap);
      onPreferencesChange?.(next, patch);
    },
    [auth, onPreferencesChange],
  );

  const onPaid = useCallback(() => {
    onRefreshMe?.();
    setLedgerReload((n) => n + 1);
  }, [onRefreshMe]);

  const leaveTo = useCallback(
    (next?: () => void) => {
      onClose();
      next?.();
    },
    [onClose],
  );

  const extraGroups = useMemo(() => {
    if (!onSwitchToManage) return undefined;
    return [
      {
        label: "功能",
        items: MANAGE_SHORTCUTS.map((it) => ({
          id: `manage-${it.tab}`,
          label: it.label,
          icon: it.icon,
          keywords: it.keywords,
          onSelect: () => leaveTo(() => onSwitchToManage(it.tab)),
          trailing: (
            <ArrowUpRight
              size={13}
              strokeWidth={1.7}
              aria-hidden="true"
              className="shrink-0 text-faint opacity-0 transition-opacity group-hover:opacity-100"
            />
          ),
        })),
      },
    ];
  }, [onSwitchToManage, leaveTo]);

  const accountHeaderSlot = useMemo(() => {
    const displayName = user?.displayName?.trim() || "未登录";
    const scopeLabel = user?.org ? user.org.name : "个人版";
    return (
      <div
        className="flex items-center gap-2.5 rounded-xl px-1.5 py-1.5"
        data-testid="settings-account-card"
      >
        {user?.avatarUrl ? (
          <img
            src={user.avatarUrl}
            alt={displayName}
            className="size-8 shrink-0 rounded-full border border-border object-cover"
          />
        ) : (
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-caption font-semibold text-accent-fg"
          >
            {userInitial(user?.displayName)}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-body font-semibold leading-tight text-fg">
            {displayName}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5">
            <span className="truncate text-caption leading-tight text-muted">
              {scopeLabel}
            </span>
          </div>
        </div>
      </div>
    );
  }, [user]);

  const currentSection = sections.find((s) => s.id === section) ?? sections[0];
  const activePrefs = prefsEpoch === currentEpoch ? prefs : null;
  const activePrivacySupport =
    prefsEpoch === currentEpoch ? privacySupport : { ...DEFAULT_PROMPT_PRIVACY_SUPPORT };

  return (
    <>
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        title={
          <span className="inline-flex items-center gap-2.5">
            <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg" aria-hidden="true">
              <AtelierLazyIcon name="settings" size={15} />
            </span>
            <span className="text-title font-semibold tracking-tight text-fg">设置</span>
          </span>
        }
        size="xl"
        fixedHeight
        mobile="center"
        className="oc-surface-popover rounded-2xl bg-surface md:h-[min(86dvh,680px)] md:max-w-[min(1040px,calc(100vw-2rem))]"
        bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
      >
        <div className={cn("flex min-h-0 min-w-0 flex-1", desktop ? "flex-row" : "flex-col")}>
          {desktop ? (
            <SectionNav
              aria-label="设置分区"
              idBase="settings-nav"
              panelIdBase="settings-panel"
              value={section}
              onChange={setSection}
              groups={groups}
              extraGroups={extraGroups}
              headerSlot={accountHeaderSlot}
              searchable
              searchPlaceholder="搜索"
              className="w-[228px] bg-sidebar"
            />
          ) : (
            <div className="shrink-0 border-b border-border bg-surface px-4 py-3">
              <Tabs
                aria-label="设置分区"
                idBase="settings"
                layout="grid"
                value={section}
                onValueChange={(v) => setSection(v as SettingsSection)}
                items={sections.map((s) => ({
                  value: s.id,
                  label: s.narrowLabel ?? s.label,
                  featureId: s.featureId,
                }))}
                className="oc-surface-recessed [&_[role=tab]]:px-2.5"
              />
            </div>
          )}

          <div
            role="tabpanel"
            id={`settings-panel-${section}`}
            aria-labelledby={desktop ? `settings-nav-${section}` : `settings-tab-${section}`}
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
            <SettingsPanel
              activeSessionId={activeSessionId}
              section={section}
              auth={auth}
              user={user}
              theme={theme}
              prefs={activePrefs}
              privacySupport={activePrivacySupport}
              prefsLoading={prefsLoading}
              prefsErr={prefsErr}
              onRetryPrefs={() => setPrefsReloadTick((tick) => tick + 1)}
              onSetTheme={onSetTheme}
              onPatch={patchPref}
              onManageSub={() => setSubOpen(true)}
              ledgerReload={ledgerReload}
              onRefreshMe={onRefreshMe}
              feedbackContext={feedbackContext}
              onOpenProjectSettings={
                onOpenProjectSettings ? () => leaveTo(onOpenProjectSettings) : undefined
              }
            />
          </div>
        </div>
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

function SettingsPanel({
  activeSessionId,
  section,
  auth,
  user,
  theme,
  prefs,
  prefsLoading,
  privacySupport,
  prefsErr,
  onRetryPrefs,
  onSetTheme,
  onPatch,
  onManageSub,
  ledgerReload,
  onRefreshMe,
  feedbackContext,
  onOpenProjectSettings,
}: {
  activeSessionId?: string;
  section: SettingsSection;
  auth: AuthSession | null;
  user: User | null;
  theme: Theme;
  prefs: PrefsView | null;
  prefsLoading: boolean;
  privacySupport: PromptPrivacySupport;
  prefsErr: string | null;
  onRetryPrefs: () => void;
  onSetTheme: (t: Theme) => void;
  onPatch: (patch: Record<string, unknown>) => Promise<void>;
  onManageSub: () => void;
  ledgerReload: number;
  onRefreshMe?: () => void;
  feedbackContext?: { sessionId: string | null; requestId: string | null };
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
        <UsageTab auth={auth} onOpenProjectSettings={onOpenProjectSettings} />
      </div>
    );
  }

  if (section === "api-access") {
    return <ApiAccessTab auth={auth} isAdmin={isAdminUser(user)} />;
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
    return (
      <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.preferences.id}>
        {prefsLoading || !prefs ? (
          <div className="flex items-center justify-center px-5 py-14">
            {prefsErr ? (
              <div className="oc-callout oc-callout-danger flex w-full max-w-sm flex-col items-center gap-3 rounded-2xl px-5 py-5 text-center">
                <span className="oc-icon-badge oc-icon-badge-danger size-9 rounded-xl" aria-hidden="true">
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
          <PreferencesTab
            activeSessionId={activeSessionId}
            privacySupport={privacySupport}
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

  if (section === "about") return <AboutSection />;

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

/** 构建号来自 index.html 的 `<meta name="oc-build">`(FeedbackTab 同源);缺失时不显示该行。 */
function currentBuildId(): string | null {
  if (typeof document === "undefined") return null;
  const value = document.querySelector<HTMLMetaElement>('meta[name="oc-build"]')?.content.trim();
  return value || null;
}

const SERVER_BUILD_META_RE =
  /<meta\s+(?:[^>]*?\s)?name=["']oc-build["'][^>]*?\scontent=["']([^"']+)["']|<meta\s+(?:[^>]*?\s)?content=["']([^"']+)["'][^>]*?\sname=["']oc-build["']/i;

export async function fetchServerBuild(fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const res = await fetchImpl("/", { cache: "no-store", headers: { Accept: "text/html" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const m = SERVER_BUILD_META_RE.exec(html);
  const value = (m?.[1] ?? m?.[2] ?? "").trim();
  return value || null;
}

type UpdateCheck =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; build: string }
  | { kind: "unknown" }
  | { kind: "failed" };

function UpdateCheckRow({ clientBuild }: { clientBuild: string }) {
  const [state, setState] = useState<UpdateCheck>({ kind: "idle" });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function check() {
    setState({ kind: "checking" });
    try {
      const server = await fetchServerBuild();
      if (!alive.current) return;
      if (!server) setState({ kind: "unknown" });
      else if (server === clientBuild) setState({ kind: "latest" });
      else setState({ kind: "available", build: server });
    } catch {
      if (alive.current) setState({ kind: "failed" });
    }
  }

  const message =
    state.kind === "checking"
      ? "正在检查…"
      : state.kind === "latest"
        ? "已是最新版本"
        : state.kind === "available"
          ? `发现新版本 ${state.build}，刷新页面即可更新`
          : state.kind === "unknown"
            ? "暂时读不到服务端版本，请稍后再试"
            : state.kind === "failed"
              ? "检查失败，请检查网络后重试"
              : null;

  return (
    <div
      className={cn(
        "oc-callout mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3 text-caption",
        state.kind === "available" && "oc-callout-info",
        state.kind === "latest" && "oc-callout-success",
        state.kind === "failed" && "oc-callout-warning",
      )}
    >
      <Button
        type="button"
        size="sm"
        variant="secondary"
        className="oc-btn-tactile oc-btn-secondary-craft"
        onClick={() => void check()}
        disabled={state.kind === "checking"}
      >
        <RefreshCw
          size={13}
          strokeWidth={1.9}
          className={state.kind === "checking" ? "animate-spin" : undefined}
          aria-hidden="true"
        />
        检查更新
      </Button>
      <output className="break-all text-muted" aria-live="polite" data-testid="about-update-status">
        {message}
      </output>
      {state.kind === "available" && (
        <Button
          type="button"
          size="sm"
          variant="primary"
          className="oc-btn-tactile oc-btn-primary-craft ml-auto"
          onClick={() => appUpdate.reloadNow()}
        >
          立即刷新
        </Button>
      )}
    </div>
  );
}

function AboutSection() {
  const build = currentBuildId();
  return (
    <div className="max-w-2xl px-5 py-4 md:px-7 md:py-5">
      <div className="border-b border-border pb-5">
        <div className="flex items-center gap-3.5">
          <Avatar tone="brand" size="lg" shape="square" className="oc-icon-badge oc-icon-badge-accent shadow-soft">
            <AtelierIcon name="sparkles" size={21} />
          </Avatar>
          <div className="min-w-0">
            <div className="text-title font-semibold tracking-tight text-fg">{BRAND.name}</div>
            <div className="mt-0.5 text-caption text-faint">
              {BRAND.nameEn} · {BRAND.slogan}
            </div>
          </div>
        </div>
        <p className="mt-4 text-body leading-relaxed text-muted">{BRAND.intro}</p>
      </div>

      <dl className="divide-y divide-border text-body">
        <div className="flex items-center justify-between gap-4 py-3.5">
          <dt className="shrink-0 text-muted">运营主体</dt>
          <dd className="truncate font-medium text-fg">{BRAND.company}</dd>
        </div>
        {filedIcp(BRAND.icp) && (
          <div className="flex items-center justify-between gap-4 py-3.5">
            <dt className="shrink-0 text-muted">备案</dt>
            <dd className="truncate text-fg">{filedIcp(BRAND.icp)}</dd>
          </div>
        )}
        <div className="flex items-center justify-between gap-4 py-3.5">
          <dt className="shrink-0 text-muted">客户端</dt>
          <dd className="truncate text-fg">
            {BRAND.name} Web · © {BRAND.year}
          </dd>
        </div>
        {build && (
          <div className="flex items-center justify-between gap-4 py-3.5">
            <dt className="shrink-0 text-muted">版本</dt>
            <dd className="oc-kbd truncate font-mono text-fg" data-testid="about-build">
              {build}
            </dd>
          </div>
        )}
      </dl>

      {build && <UpdateCheckRow clientBuild={build} />}

      <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-border pt-4 text-caption">
        <a
          href="/terms"
          target="_blank"
          rel="noopener noreferrer"
          className="oc-btn-tactile inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg"
        >
          用户协议
          <ArrowUpRight size={12} strokeWidth={1.8} className="text-faint" aria-hidden="true" />
        </a>
        <a
          href="/privacy"
          target="_blank"
          rel="noopener noreferrer"
          className="oc-btn-tactile inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg"
        >
          隐私政策
          <ArrowUpRight size={12} strokeWidth={1.8} className="text-faint" aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}
