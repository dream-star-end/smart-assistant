import {
  ArrowUpRight,
  CheckCircle2,
  LogIn,
  Plug,
  Settings2,
  Sparkles,
  TriangleAlert,
  Upload,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { marketplaceArtifactKind } from "../lib/marketplace";
import { PRODUCT_CAPABILITIES, type ProductFeatureId } from "../lib/productCapabilities";
import type { AuthSession, MarketplaceMyPublish } from "../lib/types";
import { BrowsePanel } from "./marketplace/BrowsePanel";
import { InstalledPanel } from "./marketplace/InstalledPanel";
import { PublishPanel } from "./marketplace/PublishPanel";
import { ReviewPanel } from "./marketplace/ReviewPanel";
import {
  type MarketplacePublishTransition,
  useMarketplacePublishes,
} from "./marketplace/useMarketplacePublishes";
import { useMarketplaceRevision } from "./marketplace/useMarketplaceRevision";
import { Alert, Badge, Button, EmptyState, Modal, Tabs, WorkspacePageShell, useToast } from "./ui";
import { AtelierLazyIcon } from "./ui/AtelierLazyIcons";

export type MarketplaceTab = "browse" | "installed" | "publish" | "review";
/** Legacy navigation/storage kind. Connector rows remain wire-compatible in PR1. */
export type MarketplaceKind = "skill" | "agent" | "connector";

function artifactLabel(item: Pick<MarketplaceMyPublish, "kind" | "artifactKind">): string {
  const kind = marketplaceArtifactKind(item);
  return kind === "plugin" ? "插件" : kind === "agent" ? "专家" : "技能";
}

function navigateWorkspacePath(path: "/experts" | "/skills" | "/plugins") {
  if (typeof window === "undefined") return;
  if (window.location.pathname !== path) {
    window.history.pushState({}, "", path);
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Tabs 的 id 前缀:tab ↔ 面板的 aria 关联(aria-controls / aria-labelledby)由它派生。 */
const TAB_ID_BASE = "marketplace";

function useMarketplaceShellState({
  enabled,
  tab,
  auth,
  isAdmin,
  initialBrowseKind,
  onTabChange,
  hideBrowseTab = false,
  onOpenStandaloneWorkspace,
}: {
  enabled: boolean;
  tab: MarketplaceTab;
  auth: AuthSession | null;
  isAdmin: boolean;
  initialBrowseKind: MarketplaceKind;
  onTabChange: (t: MarketplaceTab) => void;
  hideBrowseTab?: boolean;
  onOpenStandaloneWorkspace?: (target: "experts" | "skills" | "plugins") => void;
}) {
  const tabs: { value: MarketplaceTab; label: string; featureId?: ProductFeatureId }[] = [
    ...(hideBrowseTab
      ? []
      : [{ value: "browse" as const, label: "发现", featureId: PRODUCT_CAPABILITIES.marketplace.id }]),
    { value: "installed", label: "已安装", featureId: PRODUCT_CAPABILITIES.marketplace.id },
    { value: "publish", label: "发布", featureId: PRODUCT_CAPABILITIES.publish.id },
    ...(isAdmin ? [{ value: "review" as const, label: "审核" }] : []),
  ];
  // admin 关闭时若停在 review，在独立工坊模式回落到 installed，旧弹窗模式回落到 browse。
  const safeTab: MarketplaceTab =
    tab === "review" && !isAdmin ? (hideBrowseTab ? "installed" : "browse") : tab;

  const [browseKind, setBrowseKind] = useState<MarketplaceKind>(initialBrowseKind);
  const [browseRevision, setBrowseRevision] = useState(0);
  const [browseFocus, setBrowseFocus] = useState<{ slug: string; nonce: number } | null>(null);
  const [publishNotices, setPublishNotices] = useState<MarketplacePublishTransition[]>([]);
  const [publishDirty, setPublishDirty] = useState(false);

  const onPublishTransition = useCallback((transition: MarketplacePublishTransition) => {
    setBrowseRevision((revision) => revision + 1);
    setPublishNotices((notices) => [...notices, transition]);
  }, []);
  const publishes = useMarketplacePublishes({
    auth,
    enabled: enabled && !!auth,
    onTransition: onPublishTransition,
  });
  const onCatalogRevision = useCallback(() => {
    setBrowseRevision((revision) => revision + 1);
    publishes.refresh();
  }, [publishes.refresh]);
  useMarketplaceRevision({
    auth,
    enabled: enabled && !!auth,
    onChange: onCatalogRevision,
  });

  // when (re)opened or requested kind changes, honor the requested category (e.g. opened to 专家)
  useEffect(() => {
    if (enabled) setBrowseKind(initialBrowseKind);
    else {
      setPublishNotices([]);
      setBrowseFocus(null);
    }
  }, [enabled, initialBrowseKind]);

  const openApprovedPublish = (transition: MarketplacePublishTransition) => {
    setPublishNotices((notices) => notices.slice(1));
    if (hideBrowseTab && onOpenStandaloneWorkspace) {
      const target =
        transition.publish.kind === "agent"
          ? "experts"
          : transition.publish.kind === "connector"
            ? "plugins"
            : "skills";
      onOpenStandaloneWorkspace(target);
      return;
    }
    setBrowseKind(transition.publish.kind);
    setBrowseFocus({ slug: transition.publish.slug, nonce: Date.now() });
    onTabChange("browse");
  };

  const dismissPublishNotice = () => setPublishNotices((notices) => notices.slice(1));
  const consumeBrowseFocus = useCallback((nonce: number) => {
    setBrowseFocus((current) => (current?.nonce === nonce ? null : current));
  }, []);

  return {
    tabs,
    safeTab,
    browseKind,
    setBrowseKind,
    browseRevision,
    browseFocus,
    consumeBrowseFocus,
    publishNotices,
    publishNotice: publishNotices[0] ?? null,
    publishDirty,
    setPublishDirty,
    publishes,
    openApprovedPublish,
    dismissPublishNotice,
  };
}

function MarketplacePublishNoticeBar({
  publishNotice,
  totalCount,
  onOpenApproved,
  onOpenPublish,
  onDismiss,
}: {
  publishNotice: MarketplacePublishTransition;
  totalCount: number;
  onOpenApproved: (transition: MarketplacePublishTransition) => void;
  onOpenPublish: () => void;
  onDismiss: () => void;
}) {
  const noticeApproved = publishNotice.publish.status === "approved";
  return (
    <div className="shrink-0 border-b border-border/80 bg-surface/65 px-4 py-2.5 sm:px-6">
      <div className="mx-auto w-full max-w-[1280px]">
        <Alert
          density="compact"
          tone={noticeApproved ? "success" : "warning"}
          className="oc-callout rounded-xl"
          icon={
            <span
              className={
                noticeApproved
                  ? "oc-icon-badge oc-icon-badge-success size-6 rounded-md"
                  : "oc-icon-badge oc-icon-badge-warning size-6 rounded-md"
              }
              aria-hidden="true"
            >
              {noticeApproved ? <CheckCircle2 size={14} /> : <TriangleAlert size={14} />}
            </span>
          }
          title={
            <span className="flex flex-wrap items-center gap-1.5">
              {noticeApproved
                ? `${artifactLabel(publishNotice.publish)}已实时上架`
                : `${artifactLabel(publishNotice.publish)}未通过审核`}
              {totalCount > 1 && (
                <Badge tone="neutral" size="sm">
                  还有 {totalCount - 1} 条
                </Badge>
              )}
            </span>
          }
          action={
            <Button
              size="sm"
              variant="secondary"
              className="oc-btn-tactile oc-btn-secondary-craft"
              onClick={() => {
                if (noticeApproved) {
                  onOpenApproved(publishNotice);
                } else {
                  onDismiss();
                  onOpenPublish();
                }
              }}
            >
              {noticeApproved ? "在市场查看" : "查看我的发布"}
            </Button>
          }
          onDismiss={onDismiss}
        >
          「{publishNotice.publish.name}」v{publishNotice.publish.version}
          {noticeApproved
            ? " 已发布到市场。"
            : `：${publishNotice.publish.reviewNote || "请到「发布」页的「我的发布」查看并修改后重新提交。"}`}
        </Alert>
      </div>
    </div>
  );
}

function MarketplaceBrowseRedirectPanel({
  onOpenStandaloneWorkspace,
  onTabChange,
}: {
  onOpenStandaloneWorkspace: (target: "experts" | "skills" | "plugins") => void;
  onTabChange: (t: MarketplaceTab) => void;
}) {
  const destinations: ReadonlyArray<{
    target: "experts" | "skills" | "plugins";
    path: string;
    title: string;
    description: string;
    icon: typeof Sparkles;
  }> = [
    {
      target: "experts",
      path: "/experts",
      title: "探索专家",
      description: "浏览官方与社区领域专家、专家团，一键召唤进入对话。",
      icon: Sparkles,
    },
    {
      target: "skills",
      path: "/skills",
      title: "探索技能",
      description: "发现并管理可复用专业技能与评测模板。",
      icon: Wrench,
    },
    {
      target: "plugins",
      path: "/plugins",
      title: "探索插件",
      description: "连接外部工具与服务并统一管理账号授权。",
      icon: Plug,
    },
  ];

  return (
    <div
      data-testid="marketplace-browse-redirect"
      className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-8 sm:px-6"
    >
      <div className="flex flex-col gap-1.5">
        <h2 className="text-title font-semibold tracking-tight text-fg">
          能力发现已升级为三个独立工作区
        </h2>
        <p className="text-meta leading-relaxed text-muted">
          为了避免双套浏览体验割裂，专家、技能与插件的发现已迁至侧栏独立工作区；本页专注承载「已安装管理」与「社区发布工坊」。
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {destinations.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.target}
              type="button"
              data-testid={`marketplace-redirect-${item.target}`}
              onClick={() => onOpenStandaloneWorkspace(item.target)}
              className="oc-surface-card oc-surface-card-hover flex flex-col items-start gap-2.5 rounded-2xl p-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="oc-icon-badge oc-icon-badge-accent size-9 rounded-xl" aria-hidden="true">
                <Icon size={16} strokeWidth={1.85} />
              </span>
              <span className="flex w-full items-center justify-between gap-2">
                <span className="text-section font-semibold text-fg">{item.title}</span>
                <ArrowUpRight size={15} strokeWidth={1.85} aria-hidden="true" className="text-faint" />
              </span>
              <span className="text-caption leading-relaxed text-muted">{item.description}</span>
              <span className="font-mono text-micro text-faint">{item.path}</span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button variant="secondary" size="sm" onClick={() => onTabChange("installed")}>
          查看已安装能力
        </Button>
        <Button variant="primary" size="sm" onClick={() => onTabChange("publish")}>
          前往发布工坊
        </Button>
      </div>
    </div>
  );
}

function MarketplaceTabPanelBody({
  auth,
  isAdmin,
  safeTab,
  browseKind,
  setBrowseKind,
  browseRevision,
  browseFocus,
  consumeBrowseFocus,
  publishes,
  setPublishDirty,
  onCreateInChat,
  onAskAiInChat,
  onOpenConnectors,
  onRequireLogin,
  onTabChange,
  panelClassName,
  hideBrowseTab = false,
  onOpenStandaloneWorkspace,
}: {
  auth: AuthSession | null;
  isAdmin: boolean;
  safeTab: MarketplaceTab;
  browseKind: MarketplaceKind;
  setBrowseKind: (kind: MarketplaceKind) => void;
  browseRevision: number;
  browseFocus: { slug: string; nonce: number } | null;
  consumeBrowseFocus: (nonce: number) => void;
  publishes: ReturnType<typeof useMarketplacePublishes>;
  setPublishDirty: (dirty: boolean) => void;
  onCreateInChat?: (kind: MarketplaceKind) => void;
  onAskAiInChat?: (text: string) => void;
  onOpenConnectors?: (pluginSlug?: string) => void;
  onRequireLogin?: () => void;
  onTabChange: (t: MarketplaceTab) => void;
  panelClassName?: string;
  hideBrowseTab?: boolean;
  onOpenStandaloneWorkspace?: (target: "experts" | "skills" | "plugins") => void;
}) {
  const isRedirectPanel = hideBrowseTab && safeTab === "browse";
  return (
    <div
      role="tabpanel"
      id={`${TAB_ID_BASE}-panel-${safeTab}`}
      aria-labelledby={isRedirectPanel ? undefined : `${TAB_ID_BASE}-tab-${safeTab}`}
      className={panelClassName}
    >
      {!auth ? (
        <div className="px-4 py-10 sm:px-6">
          <div className="oc-surface-card mx-auto max-w-md rounded-2xl">
            <EmptyState
              icon={LogIn}
              title="登录后即可浏览市场"
              hint="你安装的技能与专家会跟随账号同步。"
              action={
                onRequireLogin ? (
                  <Button
                    size="sm"
                    variant="primary"
                    className="oc-btn-tactile oc-btn-primary-craft"
                    onClick={onRequireLogin}
                  >
                    去登录
                  </Button>
                ) : undefined
              }
            />
          </div>
        </div>
      ) : (
        <>
          {safeTab === "browse" && (
            <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.marketplace.id}>
              {hideBrowseTab && onOpenStandaloneWorkspace ? (
                <MarketplaceBrowseRedirectPanel
                  onOpenStandaloneWorkspace={onOpenStandaloneWorkspace}
                  onTabChange={onTabChange}
                />
              ) : (
                <BrowsePanel
                  auth={auth}
                  kind={browseKind}
                  onKindChange={setBrowseKind}
                  revision={browseRevision}
                  focusRequest={browseFocus}
                  onFocusRequestConsumed={consumeBrowseFocus}
                  onAskAiInChat={onAskAiInChat}
                  onCreateInChat={onCreateInChat ? () => onCreateInChat(browseKind) : undefined}
                  onGoPublish={() => onTabChange("publish")}
                  onOpenConnectors={onOpenConnectors}
                  detailPresentation="sheet"
                />
              )}
            </div>
          )}
          {safeTab === "installed" && (
            <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.marketplace.id}>
              <InstalledPanel
                auth={auth}
                onGoBrowse={() =>
                  hideBrowseTab && onOpenStandaloneWorkspace
                    ? onOpenStandaloneWorkspace("experts")
                    : onTabChange("browse")
                }
                onOpenConnectors={onOpenConnectors}
              />
            </div>
          )}
          {safeTab === "publish" && (
            <div className="contents" data-product-feature={PRODUCT_CAPABILITIES.publish.id}>
              <PublishPanel
                auth={auth}
                initialKind={browseKind}
                onCreateInChat={onCreateInChat}
                publishes={publishes.rows}
                publishesLoading={publishes.loading}
                publishesError={publishes.error}
                onRefreshPublishes={publishes.refresh}
                onMutePublishTransition={publishes.muteTransition}
                onDirtyChange={setPublishDirty}
              />
            </div>
          )}
          {safeTab === "review" && isAdmin && <ReviewPanel auth={auth} />}
        </>
      )}
    </div>
  );
}

export interface MarketplaceWorkspaceViewProps {
  tab: MarketplaceTab;
  auth: AuthSession | null;
  isAdmin: boolean;
  /** Which category the 发现 tab opens to (e.g. 'agent' when opened via「从市场添加智能体」). */
  initialBrowseKind?: MarketplaceKind;
  onTabChange: (t: MarketplaceTab) => void;
  onOpenMobileNav?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  sessionUnreadCount?: number;
  /** 「在对话中创建」:切回新会话并预填引导模板。 */
  onCreateInChat?: (kind: MarketplaceKind) => void;
  /** AI 导购入口:切回新会话并预填输入框(text 已拼好);不 autoSend。 */
  onAskAiInChat?: (text: string) => void;
  /** 安装连接器后跳到「插件与技能」完成账号绑定。 */
  onOpenConnectors?: (pluginSlug?: string) => void;
  /** 顶栏快捷跳往「专家」独立工作区。 */
  onOpenExperts?: () => void;
  /** 顶栏快捷跳往「插件与技能」工作区进行深度配置。 */
  onOpenPluginsSkills?: (tab?: "plugins" | "skills") => void;
  /** 未登录空态的「去登录」出口。 */
  onRequireLogin?: () => void;
}

/**
 * 能力市场发布 / 已安装 / 审核工坊（`/market/installed` | `/market/publish` | `/market/review`）：
 * - 统一 52px `WorkspacePageShell` 顶栏，左侧承载 2px 极简底线页签（`已安装 | 发布 | 审核`），
 *   旧「发现（browse）」Tab 已收口至独立一级工作区（`/experts`、`/skills`、`/plugins`），消除双套浏览体验回流；
 * - 发布结果通知留在顶栏下方吸顶 `subHeader`，滚动内容区时不丢失。
 */
export function MarketplaceWorkspaceView({
  tab,
  auth,
  isAdmin,
  initialBrowseKind = "skill",
  onTabChange,
  onOpenMobileNav,
  sidebarCollapsed,
  onExpandSidebar,
  sessionUnreadCount,
  onCreateInChat,
  onAskAiInChat,
  onOpenConnectors,
  onOpenExperts,
  onOpenPluginsSkills,
  onRequireLogin,
}: MarketplaceWorkspaceViewProps) {
  const handleOpenStandaloneWorkspace = useCallback(
    (target: "experts" | "skills" | "plugins") => {
      if (target === "experts") {
        if (onOpenExperts) onOpenExperts();
        else navigateWorkspacePath("/experts");
        return;
      }
      if (onOpenPluginsSkills) {
        onOpenPluginsSkills(target);
      } else {
        navigateWorkspacePath(target === "skills" ? "/skills" : "/plugins");
      }
    },
    [onOpenExperts, onOpenPluginsSkills],
  );

  const state = useMarketplaceShellState({
    enabled: true,
    tab,
    auth,
    isAdmin,
    initialBrowseKind,
    onTabChange,
    hideBrowseTab: true,
    onOpenStandaloneWorkspace: handleOpenStandaloneWorkspace,
  });

  const handleOpenPluginsConfig = () => {
    if (onOpenPluginsSkills) {
      onOpenPluginsSkills(state.browseKind === "skill" ? "skills" : "plugins");
    } else {
      onOpenConnectors?.();
    }
  };

  return (
    <WorkspacePageShell
      data-testid="marketplace-workspace"
      data-product-feature={
        state.safeTab === "publish"
          ? PRODUCT_CAPABILITIES.publish.id
          : PRODUCT_CAPABILITIES.marketplace.id
      }
      maxWidth="wide"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      headerContentClassName="py-0 sm:py-0 min-h-12 sm:min-h-[52px]"
      scrollClassName="overscroll-contain scroll-pt-28 [scrollbar-gutter:stable]"
      contentClassName="gap-0 px-0 py-0 sm:px-0 sm:py-0 xl:max-w-[1280px]"
      headerLeft={
        <Tabs
          variant="underline"
          size="header"
          bordered={false}
          aria-label="市场分区"
          idBase={TAB_ID_BASE}
          value={state.safeTab}
          onValueChange={(v) => onTabChange(v as MarketplaceTab)}
          items={state.tabs.map((t) => ({
            value: t.value,
            label: t.label,
            featureId: t.featureId,
          }))}
        />
      }
      headerRight={
        auth ? (
          <>
            {(onOpenPluginsSkills || onOpenConnectors) && (
              <Button
                size="sm"
                variant="secondary"
                aria-label="插件与技能配置"
                onClick={handleOpenPluginsConfig}
                className="shrink-0"
              >
                <Settings2 size={14} strokeWidth={1.75} aria-hidden="true" />
                <span aria-hidden="true" className="hidden sm:inline">
                  插件与技能配置
                </span>
                <span aria-hidden="true" className="sm:hidden">
                  配置
                </span>
              </Button>
            )}
            {state.safeTab !== "publish" && (
              <Button
                size="sm"
                variant="primary"
                onClick={() => onTabChange("publish")}
                className="shrink-0"
              >
                <Upload size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>发布</span>
              </Button>
            )}
          </>
        ) : undefined
      }
      subHeader={
        auth && state.publishNotice ? (
          <MarketplacePublishNoticeBar
            publishNotice={state.publishNotice}
            totalCount={state.publishNotices.length}
            onOpenApproved={state.openApprovedPublish}
            onOpenPublish={() => onTabChange("publish")}
            onDismiss={state.dismissPublishNotice}
          />
        ) : undefined
      }
    >
      <MarketplaceTabPanelBody
        auth={auth}
        isAdmin={isAdmin}
        safeTab={state.safeTab}
        browseKind={state.browseKind}
        setBrowseKind={state.setBrowseKind}
        browseRevision={state.browseRevision}
        browseFocus={state.browseFocus}
        consumeBrowseFocus={state.consumeBrowseFocus}
        publishes={state.publishes}
        setPublishDirty={state.setPublishDirty}
        onCreateInChat={onCreateInChat}
        onAskAiInChat={onAskAiInChat}
        onOpenConnectors={onOpenConnectors}
        onRequireLogin={onRequireLogin}
        onTabChange={onTabChange}
        panelClassName="marketplace-content min-h-0 flex-1"
        hideBrowseTab
        onOpenStandaloneWorkspace={handleOpenStandaloneWorkspace}
      />
    </WorkspacePageShell>
  );
}

/**
 * 向后兼容的弹窗壳导出（`App` 主工作区已升格使用 `MarketplaceWorkspaceView` 挂载在 `/market`）。
 */
export function MarketplaceCenter({
  open,
  tab,
  auth,
  isAdmin,
  initialBrowseKind = "skill",
  onCreateInChat,
  onAskAiInChat,
  onOpenConnectors,
  onRequireLogin,
  onTabChange,
  onClose,
}: {
  open: boolean;
  tab: MarketplaceTab;
  auth: AuthSession | null;
  isAdmin: boolean;
  /** Which category the 发现 tab opens to (e.g. 'agent' when opened via「从市场添加智能体」). */
  initialBrowseKind?: MarketplaceKind;
  /** 「在对话中创建」:关闭市场 → 新会话 → 输入框预填引导模板。 */
  onCreateInChat?: (kind: MarketplaceKind) => void;
  /** AI 导购入口(批3):关闭市场 → 新会话 → 输入框预填(text 已拼好);不 autoSend。 */
  onAskAiInChat?: (text: string) => void;
  /** 安装连接器后跳到管理中心完成账号绑定。 */
  onOpenConnectors?: (pluginSlug?: string) => void;
  /**
   * 未登录空态的「去登录」出口(K-24):与 ManageCenter 同款 —— 由壳外(App)负责关市场并切到登录;
   * 没传时回落为只关弹窗(改造前的行为),按钮文案与行为的错位留给接线补齐。
   */
  onRequireLogin?: () => void;
  onTabChange: (t: MarketplaceTab) => void;
  onClose: () => void;
}) {
  const state = useMarketplaceShellState({
    enabled: open,
    tab,
    auth,
    isAdmin,
    initialBrowseKind,
    onTabChange,
  });
  // 发布表单有未提交内容时关弹窗（Esc / 点遮罩 / ✕ / 切中心）：草稿已由 PublishPanel 落盘，
  // 这里只补一句"已暂存、下次接着填"，不拦截关闭（K-01）。
  const toast = useToast();
  const requestClose = () => {
    if (state.publishDirty) toast("发布草稿已暂存，下次打开「发布」可以接着填", "info");
    onClose();
  };

  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && requestClose()}
      mobile="center"
      size="xl"
      title={
        <span className="flex min-w-0 items-center gap-2.5">
          <span
            className="oc-icon-badge oc-icon-badge-accent size-7 shrink-0 rounded-lg"
            aria-hidden="true"
          >
            <AtelierLazyIcon name="market" size={15} />
          </span>
          <span className="truncate text-title font-semibold tracking-tight text-fg">
            AI 市场
          </span>
        </span>
      }
      toolbar={
        <Tabs
          aria-label="市场分区"
          idBase={TAB_ID_BASE}
          value={state.safeTab}
          onValueChange={(v) => onTabChange(v as MarketplaceTab)}
          items={state.tabs.map((t) => ({
            value: t.value,
            label: t.label,
            featureId: t.featureId,
          }))}
          className="oc-surface-recessed max-sm:w-full max-sm:[&>[role=tab]]:flex-1"
        />
      }
      className="marketplace-window [--oc-center-max-h:calc(var(--oc-visual-height,100dvh)-24px)] h-[calc(100dvh-24px)] w-[calc(100vw-16px)] max-w-[1120px] rounded-2xl sm:h-[min(91dvh,940px)] sm:w-[calc(100vw-32px)] lg:w-[calc(100vw-64px)]"
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
    >
      {/* 发布结果通知:留在滚动区外,滚动时不丢;多条时给出剩余计数,不再"看起来只有一条"。 */}
      {auth && state.publishNotice && (
        <MarketplacePublishNoticeBar
          publishNotice={state.publishNotice}
          totalCount={state.publishNotices.length}
          onOpenApproved={state.openApprovedPublish}
          onOpenPublish={() => onTabChange("publish")}
          onDismiss={state.dismissPublishNotice}
        />
      )}

      <MarketplaceTabPanelBody
        auth={auth}
        isAdmin={isAdmin}
        safeTab={state.safeTab}
        browseKind={state.browseKind}
        setBrowseKind={state.setBrowseKind}
        browseRevision={state.browseRevision}
        browseFocus={state.browseFocus}
        consumeBrowseFocus={state.consumeBrowseFocus}
        publishes={state.publishes}
        setPublishDirty={state.setPublishDirty}
        onCreateInChat={onCreateInChat}
        onAskAiInChat={onAskAiInChat}
        onOpenConnectors={onOpenConnectors}
        onRequireLogin={onRequireLogin ?? onClose}
        onTabChange={onTabChange}
        panelClassName="marketplace-content min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-pt-28 [scrollbar-gutter:stable]"
      />
    </Modal>
  );
}
