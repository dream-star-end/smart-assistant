import { DEFAULT_PROMPT_PRIVACY_SUPPORT, parsePromptPrivacySupport, type PromptPrivacySupport } from "@openclaude/protocol/promptPrivacy";
import {
  AlertCircle,
  ArrowUpRight,
  Brain,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  CornerDownRight,
  Info,
  Keyboard,
  MonitorSmartphone,
  Lock,
  MessageSquare,
  Plug,
  Puzzle,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  User as UserIcon,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Theme } from "../hooks/useTheme";
import { formatChangelogVersion } from "../hooks/useChangelog";
import { useMdViewport } from "../hooks/useMdViewport";
import { api, apiErrorMessage, getCachedPublicConfig } from "../lib/api";
import { appUpdate } from "../lib/appUpdate";
import { BRAND } from "../lib/brand";
import { isRunningInDesktopApp } from "../lib/desktopClientEnv";
import { filedIcp } from "../lib/legal";
import type { ManageTab } from "../lib/manageTabs";
import {
  PRODUCT_CAPABILITIES,
  type ProductFeatureId,
  type SettingsDestinationSection,
} from "../lib/productCapabilities";
import { applyIntelligentUiSnapshot } from "../lib/intelligentUi";
import {
  type AutoDreamFeatureView,
  type PrefsView,
  extractAutoDreamFeature,
  extractPrefs,
} from "../lib/modelPreferences";
import type { AuthSession, User } from "../lib/types";
import { cn } from "../lib/utils";
import { AccountTab } from "./settings/AccountTab";
import { ApiAccessTab } from "./settings/ApiAccessTab";
import { DesktopDevicesSection } from "./settings/DesktopDevicesSection";
import { FeedbackTab } from "./settings/FeedbackTab";
import { QqBindingCard } from "./settings/QqBindingCard";
import { BuiltinHotkeysTable, PreferencesTab } from "./settings/PreferencesTab";
import { SubscriptionDialog } from "./settings/SubscriptionDialog";
import { UsageTab, type UsageView } from "./settings/UsageTab";
import { LazyBoundary } from "./ChunkErrorBoundary";
import { WechatAboutCard } from "./WechatFollowCard";
import { Avatar, Button, IconButton, Modal, SectionNav, Spinner } from "./ui";
import { AtelierIcon } from "./ui/AtelierIcons";
import { AtelierLazyIcon } from "./ui/AtelierLazyIcons";
import { createRetryableLazy } from "./ui/retryableLazy";

const EmbeddedMemoryWorkspace = createRetryableLazy(() =>
  import("./manage/MemoryWorkspaceView").then((m) => ({ default: m.MemoryWorkspaceView })),
);

export type SettingsSection = SettingsDestinationSection;

type SectionDef = {
  id: SettingsSection;
  label: string;
  /** 右侧内容顶栏 / 移动端二级顶栏展示的标题；缺省同 label。 */
  heading?: string;
  icon: ReactNode;
  keywords?: string[];
  featureId?: ProductFeatureId;
  group: "account" | "settings" | "developer" | "other";
  /** 移动端分组列表首页归属；未设置则不在移动端首页列表中展示（如 account 走顶部主卡、hotkeys 在移动端隐藏）。 */
  mobileGroup?: "common" | "support";
  /** 移动端首页行左侧圆角图标块的语义色盘。 */
  mobileIconClass?: string;
};

const MOBILE_SECTION_GROUPS: { id: NonNullable<SectionDef["mobileGroup"]>; label: string }[] = [
  { id: "common", label: "常用设置" },
  { id: "support", label: "开发与支持" },
];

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
  {
    id: "usage",
    label: "用量与计费",
    heading: "用量与计费",
    icon: <Sparkles size={16} strokeWidth={1.7} />,
    keywords: ["用量", "计费", "统计", "模型", "明细", "按日", "token", "积分", "usage", "credits"],
    featureId: PRODUCT_CAPABILITIES.billing.id,
    group: "account",
    mobileGroup: "common",
    mobileIconClass: "bg-warning-soft text-warning",
  },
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

const MANAGE_SHORTCUTS: { tab: ManageTab; label: string; icon: ReactNode; keywords: string[] }[] = [
  {
    tab: "skills",
    label: "技能",
    icon: <Puzzle size={16} strokeWidth={1.7} />,
    keywords: ["技能", "skills", "工作流"],
  },
  {
    tab: "cron",
    label: "定时任务",
    icon: <Clock size={16} strokeWidth={1.7} />,
    keywords: ["定时任务", "定时", "cron", "我的任务", "自动化", "scheduled"],
  },
  {
    tab: "connectors",
    label: "插件",
    icon: <Plug size={16} strokeWidth={1.7} />,
    keywords: ["插件", "连接器", "connectors", "plugins"],
  },
];

type SubSectionDef = {
  id: string;
  section: SettingsSection;
  anchorId: string;
  label: string;
  sectionLabel: string;
  keywords: string[];
  usageView?: UsageView;
};

const SETTINGS_SUBSECTIONS: readonly SubSectionDef[] = [
  {
    id: "sub-pref-theme",
    section: "preferences",
    anchorId: "settings-pref-theme",
    label: "外观与主题",
    sectionLabel: "通用",
    keywords: ["外观", "主题", "深色", "浅色", "自动", "暗黑", "theme", "dark", "light"],
  },
  {
    id: "sub-pref-model",
    section: "preferences",
    anchorId: "settings-pref-model",
    label: "默认模型与思考深度",
    sectionLabel: "通用",
    keywords: ["默认模型", "模型", "思考", "思考深度", "effort", "model"],
  },
  {
    id: "sub-pref-iui",
    section: "preferences",
    anchorId: "settings-pref-iui",
    label: "智能交互与输入预测",
    sectionLabel: "通用",
    keywords: ["交互", "智能交互", "交互式回答", "输入预测", "补全", "iui", "prediction"],
  },
  {
    id: "sub-pref-privacy",
    section: "preferences",
    anchorId: "settings-pref-privacy",
    label: "隐私与助手",
    sectionLabel: "通用",
    keywords: [
      "隐私",
      "系统助手",
      "称呼",
      "自动学习",
      "记忆",
      "auto-dream",
      "autodream",
      "privacy",
    ],
  },
  {
    id: "sub-pref-send-key",
    section: "preferences",
    anchorId: "settings-pref-send-key",
    label: "发送键与字号",
    sectionLabel: "通用",
    keywords: ["发送键", "发送", "编辑", "enter", "换行", "字号", "输入"],
  },
  {
    id: "sub-pref-notify",
    section: "preferences",
    anchorId: "settings-pref-notify",
    label: "通知提醒",
    sectionLabel: "通用",
    keywords: ["通知", "提醒", "桌面通知", "邮件通知", "notify"],
  },
  {
    id: "sub-pref-hotkeys",
    section: "hotkeys",
    anchorId: "settings-pref-hotkeys",
    label: "键盘快捷键",
    sectionLabel: "快捷键",
    keywords: ["快捷键", "键盘", "录制", "绑定", "hotkeys", "shortcuts"],
  },
  {
    id: "sub-usage-daily",
    section: "usage",
    anchorId: "settings-usage-daily",
    label: "按日用量明细",
    sectionLabel: "用量与计费",
    keywords: ["按日", "每日", "按日明细", "按日查看", "日消耗", "积分历史", "daily"],
    usageView: "daily",
  },
  {
    id: "sub-usage-by-model",
    section: "usage",
    anchorId: "settings-usage-by-model",
    label: "按模型用量",
    sectionLabel: "用量与计费",
    keywords: ["按模型", "模型用量", "模型消耗"],
    usageView: "by-model",
  },
];

function matchesNavQuery(
  query: string,
  groupLabel: string,
  item: { label: string; keywords?: readonly string[] },
): boolean {
  if (!query) return true;
  if (item.label.toLowerCase().includes(query)) return true;
  if (groupLabel.toLowerCase().includes(query)) return true;
  if (item.keywords?.some((kw) => kw.toLowerCase().includes(query))) return true;
  return false;
}

function isAdminUser(user: User | null): boolean {
  return user?.role === "admin" || user?.roles.includes("admin") === true;
}

function themeSummaryLabel(theme: Theme): string {
  if (theme === "dark") return "深色";
  if (theme === "light") return "浅色";
  return "自动";
}

function userInitial(name?: string | null): string {
  const trimmed = name?.trim();
  if (!trimmed) return "U";
  return Array.from(trimmed)[0]?.toUpperCase() ?? "U";
}

function useVisibleSections(user: User | null, canAccessDeveloperApi: boolean) {
  const admin = isAdminUser(user);
  const showDeveloperApi = admin || canAccessDeveloperApi;
  return useMemo(() => {
    const visible = showDeveloperApi ? SECTIONS : SECTIONS.filter((s) => s.id !== "api-access");
    const groups = SECTION_GROUPS.map((g) => ({
      label: g.label,
      items: visible.filter((s) => s.group === g.id),
    })).filter((g) => g.items.length > 0);
    return {
      sections: visible,
      groups,
    };
  }, [showDeveloperApi]);
}

/**
 * 统一大设置中心（桌面端居中大圆角双栏浮窗 + 左导搜索/账号卡/分组图标；
 * 移动端原生全屏「一级分组首页 → 二级详情页」钻取导航，隐藏键盘快捷键）。
 * 不是 `/settings` 路由。教程深链仍走 `openSettings(section)`。
 */
export function SettingsCenter({
  activeSessionId,
  agentId = "main",
  agents = [],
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
  onOpenHelp,
  changelogVersion,
  onOpenChangelog,
  feedbackContext,
  initialSection,
  mobileInitialView,
  subscribeOpenSignal = 0,
  onSubscribeSignalConsumed,
  preferencesRevision = 0,
  developerApiPublic,
}: {
  activeSessionId?: string;
  agentId?: string;
  agents?: { id: string; name: string }[];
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
  onOpenRepo?: () => void;
  /** 可选直达独立全屏工作区（技能 / 定时任务 / 插件），仅在搜索有输入时作为动态「工作区直达」结果呈现。 */
  onSwitchToManage?: (tab: ManageTab) => void;
  /** 可选打开对应能力的帮助教程（供内嵌记忆工作区使用）。 */
  onOpenHelp?: (featureId: ProductFeatureId) => void;
  /** 产品最新版本号（用于在「关于」页展示产品版本）。 */
  changelogVersion?: string | null;
  /** 可选回调：点击「查看更新日志」时先关闭设置弹窗再打开更新日志弹窗。 */
  onOpenChangelog?: () => void;
  /** 用量页 facade 未绑定：关设置后打开当前聊天项目设置。 */
  onOpenProjectSettings?: () => void;
  feedbackContext?: { sessionId: string | null; requestId: string | null };
  initialSection?: SettingsSection;
  /** 移动端打开时的初始视图：home = 分组列表首页，detail = 直达 initialSection 二级详情页。 */
  mobileInitialView?: "home" | "detail";
  /** Increment to programmatically open SubscriptionDialog on the account tab. */
  subscribeOpenSignal?: number;
  /** 消费完一次性 subscribeOpenSignal 后通知父级归零，避免组件卸载重挂时重复弹出订阅弹窗。 */
  onSubscribeSignalConsumed?: () => void;
  /** 显式覆盖开发者 API 对全体登录用户开放开关；缺省时按 /api/public/config 判定。 */
  developerApiPublic?: boolean;
}) {
  const desktop = useMdViewport();
  const admin = isAdminUser(user);
  const [fetchedDevApiPublic, setFetchedDevApiPublic] = useState<boolean | null>(
    () => getCachedPublicConfig()?.featureDeveloperApiPublic ?? null,
  );

  useEffect(() => {
    if (!open || demo || !auth || admin || developerApiPublic !== undefined) return;
    const cached = getCachedPublicConfig();
    if (cached) {
      setFetchedDevApiPublic(cached.featureDeveloperApiPublic === true);
      return;
    }
    let alive = true;
    api
      .getPublicConfig()
      .then((cfg) => {
        if (alive) setFetchedDevApiPublic(cfg.featureDeveloperApiPublic === true);
      })
      .catch(() => {
        if (alive) setFetchedDevApiPublic(false);
      });
    return () => {
      alive = false;
    };
  }, [open, demo, auth, admin, developerApiPublic]);

  const effectiveDeveloperApiPublic = developerApiPublic ?? fetchedDevApiPublic ?? false;
  const canAccessDeveloperApi = admin || (Boolean(auth) && effectiveDeveloperApiPublic);
  const { sections, groups } = useVisibleSections(user, canAccessDeveloperApi);
  const resolvedInitialSection = initialSection ?? "account";
  const computedMobileInitialView: "home" | "detail" =
    mobileInitialView ??
    (subscribeOpenSignal > 0 || initialSection !== undefined ? "detail" : "home");
  const [section, setSection] = useState<SettingsSection>(() =>
    sections.some((s) => s.id === resolvedInitialSection) ? resolvedInitialSection : "account",
  );
  const userSelectedSectionRef = useRef(false);
  const [mobileView, setMobileView] = useState<"home" | "detail">(computedMobileInitialView);
  const [mobileDir, setMobileDir] = useState<"none" | "in" | "back">("none");
  const prevDesktopRef = useRef(desktop);
  const [searchQuery, setSearchQuery] = useState("");
  const [requestedUsageView, setRequestedUsageView] = useState<{
    view: UsageView;
    nonce: number;
  } | null>(null);
  const [pendingAnchor, setPendingAnchor] = useState<{
    section: SettingsSection;
    anchorId: string;
    nonce: number;
  } | null>(null);
  const highlightCleanupRef = useRef<(() => void) | null>(null);
  const prefsMutationSeqRef = useRef(0);
  const [subOpen, setSubOpen] = useState(false);
  const lastSubscribeSignal = useRef(0);
  const [ledgerReload, setLedgerReload] = useState(0);

  const [prefs, setPrefs] = useState<PrefsView | null>(null);
  const [prefsEpoch, setPrefsEpoch] = useState<number | null>(null);
  const [privacySupport, setPrivacySupport] = useState<PromptPrivacySupport>({
    ...DEFAULT_PROMPT_PRIVACY_SUPPORT,
  });
  const [autoDreamFeature, setAutoDreamFeature] = useState<AutoDreamFeatureView | null>(null);
  const currentEpoch = auth?.snapshot().epoch ?? null;
  const [prefsLoading, setPrefsLoading] = useState(false);
  const [prefsErr, setPrefsErr] = useState<string | null>(null);
  const [prefsReloadTick, setPrefsReloadTick] = useState(0);

  // 偏好页与自定义快捷键页都需要 prefs；快捷键页即使 prefs 加载中/失败也立即可渲染默认表（审计 SET-02）。
  // 移动端停留在分组首页时不预拉取，点进对应二级详情页再按需加载。
  const showingSectionPanel = desktop || mobileView === "detail";
  const needsPreferences =
    showingSectionPanel && (section === "preferences" || section === "hotkeys");

  const onSubscribeSignalConsumedRef = useRef(onSubscribeSignalConsumed);
  onSubscribeSignalConsumedRef.current = onSubscribeSignalConsumed;

  const handleSelectSection = useCallback((next: SettingsSection) => {
    userSelectedSectionRef.current = true;
    setSection(next);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: sections 异步放开由下方 effect 单独处理，避免重置用户已切换的分区。
  useEffect(() => {
    if (open) {
      userSelectedSectionRef.current = false;
      setSection(
        sections.some((s) => s.id === resolvedInitialSection) ? resolvedInitialSection : "account",
      );
      setMobileView(computedMobileInitialView);
      setMobileDir("none");
    } else {
      userSelectedSectionRef.current = false;
      setSection("account");
      setMobileView("home");
      setMobileDir("none");
      setSearchQuery("");
      setPendingAnchor(null);
      setRequestedUsageView(null);
      highlightCleanupRef.current?.();
      highlightCleanupRef.current = null;
      setSubOpen(false);
      setPrivacySupport({ ...DEFAULT_PROMPT_PRIVACY_SUPPORT });
      setAutoDreamFeature(null);
    }
  }, [open, resolvedInitialSection, computedMobileInitialView]);

  useEffect(() => {
    if (!open) return;
    if (!userSelectedSectionRef.current && sections.some((s) => s.id === resolvedInitialSection)) {
      setSection(resolvedInitialSection);
      return;
    }
    setSection((curr) => (sections.some((s) => s.id === curr) ? curr : "account"));
  }, [open, sections, resolvedInitialSection]);

  // 桌面缩窄到移动视口时保留当前正在浏览的分区，不把编辑中的表单突然切回首页。
  useEffect(() => {
    if (prevDesktopRef.current && !desktop && open) {
      setMobileView("detail");
      setMobileDir("none");
    }
    prevDesktopRef.current = desktop;
  }, [desktop, open]);

  // 搜索直达二级设置子区块：等待目标锚点挂载后平滑滚动居中并施加 1.5s 柔和 highlight 环反馈。
  useEffect(() => {
    if (!open || !pendingAnchor || section !== pendingAnchor.section) return;
    let cancelled = false;
    let attempts = 0;
    let timerId: number | undefined;

    const applyHighlight = (el: HTMLElement) => {
      highlightCleanupRef.current?.();
      el.scrollIntoView?.({ behavior: "smooth", block: "center" });
      el.classList.add("oc-settings-anchor-highlight");
      el.setAttribute("data-search-highlight", "true");
      const removeTimer = window.setTimeout(() => {
        el.classList.remove("oc-settings-anchor-highlight");
        el.removeAttribute("data-search-highlight");
      }, 1500);
      highlightCleanupRef.current = () => {
        window.clearTimeout(removeTimer);
        el.classList.remove("oc-settings-anchor-highlight");
        el.removeAttribute("data-search-highlight");
      };
      setPendingAnchor(null);
    };

    const tryFind = () => {
      if (cancelled) return;
      const el = document.getElementById(pendingAnchor.anchorId);
      if (el) {
        applyHighlight(el);
        return;
      }
      attempts += 1;
      if (attempts < 40) {
        timerId = window.setTimeout(tryFind, 50);
      } else {
        setPendingAnchor(null);
      }
    };

    tryFind();
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [open, pendingAnchor, section, prefsLoading, prefs]);

  useEffect(() => {
    return () => {
      highlightCleanupRef.current?.();
      highlightCleanupRef.current = null;
    };
  }, []);

  // 独立消费一次性订阅直达信号：归零时不重置当前分区，且避免卸载重挂后重放历史信号（OCV5-845）。
  useEffect(() => {
    if (!open || subscribeOpenSignal <= 0) {
      lastSubscribeSignal.current = 0;
      return;
    }
    if (subscribeOpenSignal !== lastSubscribeSignal.current) {
      lastSubscribeSignal.current = subscribeOpenSignal;
      setMobileView("detail");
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
    const seqAtStart = prefsMutationSeqRef.current;
    setPrivacySupport({ ...DEFAULT_PROMPT_PRIVACY_SUPPORT });
    setAutoDreamFeature(null);
    setPrefsLoading(true);
    setPrefsErr(null);
    api
      .getPreferences(auth)
      .then((snap) => {
        if (
          !alive ||
          auth.snapshot().epoch !== requestEpoch ||
          prefsMutationSeqRef.current !== seqAtStart
        )
          return;
        const next = extractPrefs(snap);
        setPrefs(next);
        setPrefsEpoch(requestEpoch);
        setPrivacySupport(
          parsePromptPrivacySupport(
            (snap as { features?: { prompt_privacy?: unknown } }).features?.prompt_privacy,
          ) ?? { ...DEFAULT_PROMPT_PRIVACY_SUPPORT },
        );
        setAutoDreamFeature(extractAutoDreamFeature(snap));
        applyIntelligentUiSnapshot(snap);
        onPreferencesChange?.(next);
      })
      .catch((e) => {
        if (alive && prefsMutationSeqRef.current === seqAtStart)
          setPrefsErr(apiErrorMessage(e, "加载偏好失败"));
      })
      .finally(() => {
        if (alive) setPrefsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [
    open,
    demo,
    auth,
    needsPreferences,
    onPreferencesChange,
    prefsReloadTick,
    preferencesRevision,
  ]);

  const patchPref = useCallback(
    async (patch: Record<string, unknown>) => {
      if (!auth) return;
      const requestEpoch = auth.snapshot().epoch;
      const mySeq = ++prefsMutationSeqRef.current;
      const snap = await api.patchPreferences(auth, patch);
      if (auth.snapshot().epoch !== requestEpoch)
        throw new Error("登录身份已改变，请重新查看设置。");
      if (prefsMutationSeqRef.current !== mySeq) return;
      const next = extractPrefs(snap);
      setPrefs(next);
      setPrefsEpoch(requestEpoch);
      setPrivacySupport(
        parsePromptPrivacySupport(
          (snap as { features?: { prompt_privacy?: unknown } }).features?.prompt_privacy,
        ) ?? { ...DEFAULT_PROMPT_PRIVACY_SUPPORT },
      );
      setAutoDreamFeature(extractAutoDreamFeature(snap));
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

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredGroups = useMemo(() => {
    if (!normalizedQuery) return groups;
    return groups
      .map((group) => ({
        ...group,
        items: group.items.filter((it) => matchesNavQuery(normalizedQuery, group.label, it)),
      }))
      .filter((group) => group.items.length > 0);
  }, [groups, normalizedQuery]);

  const jumpToSubsection = useCallback((sub: SubSectionDef) => {
    const nonce = Date.now();
    userSelectedSectionRef.current = true;
    setSection(sub.section);
    if (sub.usageView) {
      setRequestedUsageView({ view: sub.usageView, nonce });
    }
    setPendingAnchor({ section: sub.section, anchorId: sub.anchorId, nonce });
  }, []);

  const extraGroups = useMemo(() => {
    const out: {
      label: string;
      items: {
        id: string;
        label: string;
        icon?: ReactNode;
        keywords?: string[];
        onSelect: () => void;
        trailing?: ReactNode;
      }[];
    }[] = [];

    if (normalizedQuery) {
      const visibleIds = new Set(sections.map((s) => s.id));
      const matchedSubs = SETTINGS_SUBSECTIONS.filter(
        (sub) =>
          visibleIds.has(sub.section) && matchesNavQuery(normalizedQuery, sub.sectionLabel, sub),
      );
      if (matchedSubs.length > 0) {
        out.push({
          label: "直达设置项",
          items: matchedSubs.map((sub) => ({
            id: sub.id,
            label: sub.label,
            icon: <CornerDownRight size={14} strokeWidth={1.75} />,
            keywords: sub.keywords,
            onSelect: () => jumpToSubsection(sub),
            trailing: <span className="shrink-0 text-caption text-faint">{sub.sectionLabel}</span>,
          })),
        });
      }
    }

    if (normalizedQuery.length > 0 && onSwitchToManage) {
      const manageItems = MANAGE_SHORTCUTS.filter((it) =>
        matchesNavQuery(normalizedQuery, "工作区直达", it),
      ).map((it) => ({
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
      }));
      if (manageItems.length > 0) {
        out.push({
          label: "工作区直达",
          items: manageItems,
        });
      }
    }

    return out.length > 0 ? out : undefined;
  }, [normalizedQuery, sections, jumpToSubsection, onSwitchToManage, leaveTo]);

  const accountHeaderSlot = useMemo(() => {
    const displayName = user?.displayName?.trim() || "未登录";
    const scopeLabel = user?.org ? user.org.name : "个人版";
    return (
      <div className="flex flex-col gap-2">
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
              <span className="truncate text-caption leading-tight text-muted">{scopeLabel}</span>
            </div>
          </div>
        </div>
        <div className="relative flex items-center pb-0.5">
          <Search
            size={14}
            strokeWidth={1.75}
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 text-faint"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索"
            aria-label="搜索"
            className="oc-field-control h-8 w-full rounded-lg border border-border-control/30 pl-8 pr-7 text-body text-fg outline-none placeholder:text-fg/40 focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 [&::-webkit-search-cancel-button]:hidden"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              aria-label="清空搜索"
              className="absolute right-1.5 flex size-5 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X size={12} strokeWidth={2} />
            </button>
          )}
        </div>
      </div>
    );
  }, [user, searchQuery]);

  const handleMobileDrillIn = useCallback((nextSection: SettingsSection) => {
    userSelectedSectionRef.current = true;
    setSection(nextSection);
    setMobileDir("in");
    setMobileView("detail");
  }, []);

  const handleMobileBack = useCallback(() => {
    setMobileDir("back");
    setMobileView("home");
  }, []);

  const currentSection = sections.find((s) => s.id === section) ?? sections[0];
  const activePrefs = prefsEpoch === currentEpoch ? prefs : null;
  const activePrivacySupport =
    prefsEpoch === currentEpoch ? privacySupport : { ...DEFAULT_PROMPT_PRIVACY_SUPPORT };
  const activeAutoDreamFeature = prefsEpoch === currentEpoch ? autoDreamFeature : null;
  const isMobileDetail = !desktop && mobileView === "detail";
  const isMobileHome = !desktop && mobileView === "home";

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
              <SettingsPanel
                activeSessionId={activeSessionId}
                agentId={agentId}
                agents={agents}
                section={section}
                auth={auth}
                user={user}
                theme={theme}
                prefs={activePrefs}
                privacySupport={activePrivacySupport}
                autoDreamFeature={activeAutoDreamFeature}
                prefsLoading={prefsLoading}
                prefsErr={prefsErr}
                onRetryPrefs={() => setPrefsReloadTick((tick) => tick + 1)}
                onSetTheme={onSetTheme}
                onPatch={patchPref}
                onManageSub={() => setSubOpen(true)}
                ledgerReload={ledgerReload}
                onRefreshMe={onRefreshMe}
                onOpenHelp={onOpenHelp}
                changelogVersion={changelogVersion}
                onOpenChangelog={onOpenChangelog ? () => leaveTo(onOpenChangelog) : undefined}
                feedbackContext={feedbackContext}
                requestedUsageView={requestedUsageView}
                canAccessDeveloperApi={canAccessDeveloperApi}
                onOpenProjectSettings={
                  onOpenProjectSettings ? () => leaveTo(onOpenProjectSettings) : undefined
                }
              />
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
              role="tabpanel"
              id={`settings-panel-${section}`}
              aria-labelledby="settings-mobile-detail-title"
              className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-surface outline-none"
            >
              <SettingsPanel
                activeSessionId={activeSessionId}
                agentId={agentId}
                agents={agents}
                section={section}
                auth={auth}
                user={user}
                theme={theme}
                prefs={activePrefs}
                privacySupport={activePrivacySupport}
                autoDreamFeature={activeAutoDreamFeature}
                prefsLoading={prefsLoading}
                prefsErr={prefsErr}
                onRetryPrefs={() => setPrefsReloadTick((tick) => tick + 1)}
                onSetTheme={onSetTheme}
                onPatch={patchPref}
                onManageSub={() => setSubOpen(true)}
                ledgerReload={ledgerReload}
                onRefreshMe={onRefreshMe}
                onOpenHelp={onOpenHelp}
                changelogVersion={changelogVersion}
                onOpenChangelog={onOpenChangelog ? () => leaveTo(onOpenChangelog) : undefined}
                feedbackContext={feedbackContext}
                requestedUsageView={requestedUsageView}
                canAccessDeveloperApi={canAccessDeveloperApi}
                onOpenProjectSettings={
                  onOpenProjectSettings ? () => leaveTo(onOpenProjectSettings) : undefined
                }
              />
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

function AboutSection({
  changelogVersion,
  onOpenChangelog,
}: {
  changelogVersion?: string | null;
  onOpenChangelog?: () => void;
}) {
  const build = currentBuildId();
  const formattedVersion = formatChangelogVersion(changelogVersion);
  const clientLabel = isRunningInDesktopApp() ? `${BRAND.name} 桌面端` : `${BRAND.name} Web`;
  return (
    <div className="max-w-2xl px-5 py-4 md:px-7 md:py-5">
      <div className="border-b border-border pb-5">
        <div className="flex items-center gap-3.5">
          <Avatar
            tone="brand"
            size="lg"
            shape="square"
            className="oc-icon-badge oc-icon-badge-accent rounded-xl shadow-soft"
          >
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
          <dd className="truncate text-fg" data-testid="about-client-label">
            {clientLabel} · © {BRAND.year}
          </dd>
        </div>
        {(formattedVersion || onOpenChangelog) && (
          <div className="flex flex-wrap items-center justify-between gap-3 py-3.5">
            <dt className="shrink-0 text-muted">产品版本</dt>
            <dd className="flex flex-wrap items-center gap-2.5">
              {formattedVersion && (
                <span
                  data-testid="about-product-version"
                  className="rounded-md border border-border bg-bg px-2 py-0.5 font-mono text-caption tabular-nums text-fg"
                >
                  {formattedVersion}
                </span>
              )}
              {onOpenChangelog && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="oc-btn-tactile oc-btn-secondary-craft [@media(hover:none)]:min-h-11"
                  onClick={onOpenChangelog}
                >
                  查看更新日志
                </Button>
              )}
            </dd>
          </div>
        )}
        {build && (
          <div className="flex items-center justify-between gap-4 py-3.5">
            <dt className="shrink-0 text-muted">版本</dt>
            <dd
              className="truncate rounded-md border border-border bg-bg px-2 py-0.5 font-mono text-caption text-muted"
              data-testid="about-build"
            >
              {build}
            </dd>
          </div>
        )}
      </dl>

      {build && <UpdateCheckRow clientBuild={build} />}


      <WechatAboutCard info={BRAND.wechatMp} />

      <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-border pt-4 text-caption">
        <a
          href="/terms"
          target="_blank"
          rel="noopener noreferrer"
          className="oc-btn-tactile inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          用户协议
          <ArrowUpRight size={12} strokeWidth={1.8} className="text-faint" aria-hidden="true" />
        </a>
        <a
          href="/privacy"
          target="_blank"
          rel="noopener noreferrer"
          className="oc-btn-tactile inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
        >
          隐私政策
          <ArrowUpRight size={12} strokeWidth={1.8} className="text-faint" aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}
