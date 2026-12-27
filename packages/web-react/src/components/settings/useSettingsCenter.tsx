import { DEFAULT_PROMPT_PRIVACY_SUPPORT, parsePromptPrivacySupport, type PromptPrivacySupport } from "@openclaude/protocol/promptPrivacy";
import { CornerDownRight, Search, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Theme } from "../../hooks/useTheme";
import { useMdViewport } from "../../hooks/useMdViewport";
import { api, apiErrorMessage, getCachedPublicConfig } from "../../lib/api";
import type { ManageTab } from "../../lib/manageTabs";
import type { ProductFeatureId } from "../../lib/productCapabilities";
import { applyIntelligentUiSnapshot } from "../../lib/intelligentUi";
import {
  type AutoDreamFeatureView,
  type PrefsView,
  extractAutoDreamFeature,
  extractPrefs,
} from "../../lib/modelPreferences";
import type { AuthSession, User } from "../../lib/types";
import type { UsageView } from "./UsageTab";

import {
  type SettingsSection,
  type SectionDef,
  type SubSectionDef,
  SETTINGS_SUBSECTIONS,
  matchesNavQuery,
  normalizeSettingsSection,
  isAdminUser,
  userInitial,
  useVisibleSections,
} from "./settingsNavigation";

export type AccountSubTab = "billing" | "usage";
export type AboutSubTab = "about" | "feedback";

export interface SettingsCenterProps {
  memorySession?: import("../manage/MemoryShared").MemorySessionNavigation;
  activeSessionId?: string;
  agentId?: string;
  agents?: { id: string; name: string }[];
  modelId?: string;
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
  /** @deprecated 消息渠道已独立为「设置 → 消息渠道」内嵌页，保留可选签名兼容调用方。 */
  onOpenChatApps?: () => void;
  /** 可选直达独立全屏工作区（兼容历史调用签名）。 */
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
}

export function useSettingsCenter({
  memorySession,
  activeSessionId,
  agentId = "main",
  agents = [],
  modelId,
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
  onOpenChatApps,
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
}: SettingsCenterProps, allSections: SectionDef[]) {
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
  const { sections, groups } = useVisibleSections(user, canAccessDeveloperApi, allSections);
  const resolvedInitialSection = normalizeSettingsSection(initialSection);
  const computedMobileInitialView: "home" | "detail" =
    mobileInitialView ??
    (subscribeOpenSignal > 0 || initialSection !== undefined ? "detail" : "home");
  const [section, setSection] = useState<SettingsSection>(() =>
    sections.some((s) => s.id === resolvedInitialSection) ? resolvedInitialSection : "account",
  );
  const [accountSubTab, setAccountSubTab] = useState<AccountSubTab>(() =>
    initialSection === "usage" ? "usage" : "billing",
  );
  const [aboutSubTab, setAboutSubTab] = useState<AboutSubTab>(() =>
    initialSection === "feedback" ? "feedback" : "about",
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

  // 通用偏好页、快捷键页以及旧版独立 QQ 绑定降级路径都需要 prefs；快捷键表即使 prefs 加载中/失败也立即可渲染默认表（审计 SET-02）。
  // 移动端停留在分组首页时不预拉取，点进对应二级详情页再按需加载。
  const showingSectionPanel = desktop || mobileView === "detail";
  const needsPreferences =
    showingSectionPanel &&
    (section === "preferences" ||
      section === "hotkeys" ||
      (section === "channels" && getCachedPublicConfig()?.featureChatApps === false));

  const onSubscribeSignalConsumedRef = useRef(onSubscribeSignalConsumed);
  onSubscribeSignalConsumedRef.current = onSubscribeSignalConsumed;

  const handleSelectSection = useCallback((next: SettingsSection) => {
    userSelectedSectionRef.current = true;
    setSection(normalizeSettingsSection(next));
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: sections 异步放开由下方 effect 单独处理，避免重置用户已切换的分区。
  useEffect(() => {
    if (open) {
      userSelectedSectionRef.current = false;
      setSection(
        sections.some((s) => s.id === resolvedInitialSection) ? resolvedInitialSection : "account",
      );
      setAccountSubTab(initialSection === "usage" ? "usage" : "billing");
      setAboutSubTab(initialSection === "feedback" ? "feedback" : "about");
      setMobileView(computedMobileInitialView);
      setMobileDir("none");
    } else {
      userSelectedSectionRef.current = false;
      setSection("account");
      setAccountSubTab("billing");
      setAboutSubTab("about");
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
  }, [open, initialSection, resolvedInitialSection, computedMobileInitialView]);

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
      // An existing anchor is immediately usable. For a missing preference
      // control, wait for hydration rather than exhausting retries on a spinner.
      if (section === "preferences" && prefsLoading && !prefs) return;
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
    const normalized = normalizeSettingsSection(sub.section);
    setSection(normalized);
    if (sub.usageView) {
      setAccountSubTab("usage");
      setRequestedUsageView({ view: sub.usageView, nonce });
    }
    if (normalized === "about") {
      setAboutSubTab("about");
    }
    setPendingAnchor({ section: normalized, anchorId: sub.anchorId, nonce });
  }, []);

  void onSwitchToManage;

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

    return out.length > 0 ? out : undefined;
  }, [normalizedQuery, sections, jumpToSubsection]);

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

  const panelProps = {
    memorySession,
    activeSessionId, agentId, agents, modelId, section, desktop, auth, user, theme,
    accountSubTab, onSelectAccountSubTab: setAccountSubTab,
    aboutSubTab, onSelectAboutSubTab: setAboutSubTab,
    prefs: activePrefs, privacySupport: activePrivacySupport, autoDreamFeature: activeAutoDreamFeature,
    prefsLoading, prefsErr, onRetryPrefs: () => setPrefsReloadTick((tick) => tick + 1),
    onSetTheme, onPatch: patchPref, onManageSub: () => setSubOpen(true), ledgerReload,
    onRefreshMe, onOpenHelp, changelogVersion,
    onOpenChangelog: onOpenChangelog ? () => leaveTo(onOpenChangelog) : undefined,
    onOpenChatApps,
    feedbackContext, requestedUsageView, canAccessDeveloperApi,
    onOpenProjectSettings: onOpenProjectSettings ? () => leaveTo(onOpenProjectSettings) : undefined,
  };
  return {
    desktop, isMobileDetail, isMobileHome, section, hasPendingAnchor: Boolean(pendingAnchor),
    handleSelectSection, filteredGroups, extraGroups,
    accountHeaderSlot, currentSection, panelProps, sections, mobileDir, handleMobileDrillIn,
    handleMobileBack, subOpen, setSubOpen, onPaid,
  };
}
