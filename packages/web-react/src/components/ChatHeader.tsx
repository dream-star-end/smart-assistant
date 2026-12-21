import type { CursorContextTier, ServiceTier } from "@openclaude/protocol/browser";
import {
  ExternalLink,
  FolderOpen,
  Loader2,
  Monitor,
  MoreHorizontal,
  Search,
  Share2,
} from "lucide-react";
import { memo, useState } from "react";
import { useClientEnv } from "../hooks/useClientEnv";
import type { SubscriptionSummary } from "../hooks/useSubscriptionSummary";
import type { SessionExecution } from "../hooks/useSessionExecution";
import type { Agent } from "../lib/agents";
import {
  buildOpenInDesktopUrl,
  triggerDesktopShellAction,
} from "../lib/desktopClientEnv";
import type { PreferenceEffort } from "../lib/modelPreferences";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import { desktopDeviceName } from "../lib/sessionExecution";
import type { LockedPublicModel, PublicModel } from "../lib/types";
import { cn } from "../lib/utils";
import { type LockedSelectInfo, compactMobileModelLabel } from "./ModelSelector";

export { compactMobileModelLabel };
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./ui";

// Same optical grid and touch target as the adjacent workspace controls.
const HEADER_ACTION = "oc-btn-tactile oc-spring-press oc-icon-nudge inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-lg text-meta font-medium text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:min-w-8 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11";

/** 可测导航缝：生产通过 window.location.assign 唤起 openclaude:// 协议。 */
export const chatHeaderNavigation = {
  openDesktopUrl(url: string): void {
    window.location.assign(url);
  },
};
import { SolarIcon } from "./ui/SolarIcons";
import { AssistantHeader, type AssistantHeaderProps } from "./chat/AssistantStatusCapsule";
import { WorkspaceShellHeader } from "./ui/WorkspaceShellHeader";

import { modKeyLabel, altKeyLabel } from "../lib/ui/modifierKeys";
export { modKeyLabel, altKeyLabel };

function ExecutionChip({ execution }: { execution: SessionExecution }) {
  const device = execution.devices.find((d) => d.id === execution.deviceId);
  const name = device ? desktopDeviceName(device) : "本机";
  const offline = execution.awaitingConfirmation;
  const label = `本机 · ${name}`;
  return (
    <span
      data-testid="chat-header-execution"
      data-offline={offline || undefined}
      title={offline ? `${label}（当前不可用）` : `此对话在「${name}」上运行`}
      className={cn(
        "inline-flex min-w-0 max-w-[12rem] shrink items-center gap-1 rounded-full bg-fg/[0.055] px-2 py-0.5 text-caption text-muted",
        offline && "text-faint",
      )}
    >
      <Monitor size={12} strokeWidth={1.8} aria-hidden className="shrink-0" />
      <span className="truncate">{label}</span>
      {offline && <span className="shrink-0">· 离线</span>}
    </span>
  );
}

function formatSubscriptionExpiryDate(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const isoDate = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (isoDate) return isoDate[1]!;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function buildSubscriptionEntryMeta(summary?: SubscriptionSummary | null): {
  paid: boolean;
  chipText: string;
  detailLabel: string;
} {
  if (!summary?.paid) {
    return {
      paid: false,
      chipText: "订阅",
      detailLabel: "查看订阅套餐与积分",
    };
  }
  const plan = summary.planName?.trim() || summary.planCode?.trim() || "已订阅";
  const parts = [`当前订阅：${plan}`];
  const expiry = formatSubscriptionExpiryDate(summary.periodEnd);
  if (expiry) parts.push(`到期 ${expiry}`);
  if (typeof summary.periodCredits === "number" && Number.isFinite(summary.periodCredits)) {
    parts.push(`本期剩余 ${summary.periodCredits.toLocaleString("zh-CN")} 积分`);
  }
  return {
    paid: true,
    chipText: plan,
    detailLabel: parts.join(" · "),
  };
}

export type ChatHeaderProps = {
  assistant?: AssistantHeaderProps;
  /** @deprecated OCV5-1068 顶栏不再展示专家选择按钮，保留可选类型兼容旧调用方。 */
  agent?: Agent;
  /** @deprecated OCV5-1068 顶栏不再展示专家选择按钮，保留可选类型兼容旧调用方。 */
  onAgentClick?: () => void;
  /** 对话模型列表（GET /api/public/models 驱动；省略则不渲染选择器）。 */
  models?: PublicModel[];
  /** 订阅门槛锁定行；永不并入 models。 */
  lockedModels?: LockedPublicModel[];
  selectedModelId?: string;
  onSelectModel?: (id: string) => void;
  onLockedSelect?: (info: LockedSelectInfo) => void;
  modelsLoading?: boolean;
  /** 压缩切换进行中时提供，放弃等待并保留原模型。 */
  onCancelModelSwitch?: () => void;
  /** 当前执行模型支持的思考档位（空/省略 = 模型不暴露档位,菜单内不渲染档位区块）。 */
  effortSupported?: readonly string[];
  /** 当前生效思考档（null/undefined = 跟随模型默认）。 */
  effortActive?: PreferenceEffort | null;
  /** 选择思考档；null = 跟随模型默认。透传给模型菜单的二级档位区块。 */
  onSelectEffort?: (value: PreferenceEffort | null) => void;
  /** Cursor Opus/Fable 上下文档位(300k 默认 / 1M);透传给模型菜单的「上下文」区块。 */
  contextTier?: CursorContextTier | null;
  onSelectContextTier?: (tier: CursorContextTier) => void;
  /** OCV5-434 GPT Fast(会话级,默认关)。 */
  serviceTier?: ServiceTier | null;
  onSelectServiceTier?: (tier: ServiceTier | null) => void;
  /** OCV5-843: 当前模型是否支持蜂群协作模式，透传给 ModelSelector。 */
  swarmSupported?: boolean;
  /** OCV5-843: 当前会话是否开启蜂群模式，透传给 ModelSelector。 */
  swarmMode?: boolean;
  /** OCV5-843: 当前会话是否有运行中的蜂群，透传给 ModelSelector。 */
  swarmRunning?: boolean;
  /** OCV5-843: 切换蜂群协作模式回调，透传给 ModelSelector。 */
  onSelectSwarmMode?: (enabled: boolean) => void;
  modelPickerOpen?: boolean;
  onModelPickerOpenChange?: (v: boolean) => void;
  /**
   * 团队模式已开启且当前会话是 main（队长引擎覆盖生效）。true 时模型旁显示
   * 「团队模式」chip（点击弹说明 + 关闭入口），并让 ModelSelector 切换到如实的
   * 队长引擎显示态。条件由 App 的 teamMode 单一状态推导，此处不持第二份状态。
   */
  teamModeActive?: boolean;
  /** 服务端 /api/public/models 下发的权威队长模型 id；省略时退回协议默认。 */
  teamLeaderModelId?: string;
  /** 关闭团队模式（直接翻转 App 的全局 flag；省略则 chip 弹层不渲染关闭按钮）。 */
  onDisableTeamMode?: () => void;
  advisorModeActive?: boolean;
  /** Frozen advisor model id from server config, not the chat model selector. */
  advisorModelLabel?: string | null;
  onDisableAdvisorMode?: () => void;
  /** @deprecated OCV5-843 已迁归侧栏左下角账号区，保留可选类型兼容旧调用方。 */
  credits?: string | null;
  /** @deprecated OCV5-843 已迁归侧栏左下角账号区，保留可选类型兼容旧调用方。 */
  onOpenBilling?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  /** @deprecated OCV5-844 顶栏不再渲染独立新建按钮，保留可选类型兼容旧调用方。 */
  onNew?: () => void;
  /** 移动端打开侧栏抽屉（窄屏侧栏不内联）。 */
  onOpenMobileNav?: () => void;
  /** OCV5-844: 点击顶栏右侧订阅入口回调；传入时渲染精致订阅入口。 */
  onOpenSubscription?: () => void;
  /** OCV5-844: 当前用户的订阅状态摘要（区分已付费套餐徽章与未付费订阅引导）。 */
  subscriptionSummary?: SubscriptionSummary | null;
  /** @deprecated OCV5-843 站内信已迁归侧栏左下角，保留可选类型兼容旧调用方。 */
  onOpenInbox?: () => void;
  /** 打开会话内查找条（省略则不渲染查找项，如 demo）。收敛在当前会话「更多操作」菜单中。 */
  onOpenFind?: () => void;
  /** 打开「分享会话」(长图 + 文字,OCV5-369;省略则不渲染,如 demo)。收敛在当前会话「更多操作」菜单中。 */
  onShare?: () => void;
  /** 开合同屏伴随「快问小窗」。省略则不渲染。 */
  onToggleQuickAsk?: () => void;
  quickAskOpen?: boolean;
  quickAskSending?: boolean;
  /** 开合详情面板(右侧第三栏 / 移动端 Workbench 入口)。省略则不渲染(demo / 空会话 / 任务看板)。 */
  onTogglePane?: () => void;
  paneOpen?: boolean;
  /** @deprecated OCV5-843 站内信已迁归侧栏左下角，保留可选类型兼容旧调用方。 */
  unreadCount?: number;
  /** 会话未读数（侧栏折叠/移动抽屉入口 6px 呼吸点）。 */
  sessionUnreadCount?: number;
  /** @deprecated OCV5-1001 顶栏不再渲染项目面包屑胶囊，保留可选类型兼容旧调用方。 */
  projectBreadcrumb?: { chatName?: string | null; workName?: string | null } | null;
  /** @deprecated 顶栏不再展示未分类会话推荐胶囊，保留可选类型兼容旧调用方。 */
  projectSuggestion?: { name: string; onAccept: () => void; onDismiss: () => void } | null;
  /** @deprecated OCV5-1001 顶栏与溢出菜单不再渲染项目跳转入口，保留可选类型兼容旧调用方。 */
  onOpenProjectScope?: () => void;
  /** 当前活跃会话 ID（用于 Web → 桌面端深链切流）。 */
  sessionId?: string | null;
  /** 当前会话运行位置：本机会话在标题旁显示「本机 · 设备名」，云端会话不占位。 */
  execution?: SessionExecution | null;
  /** 可选当前会话标题（桌面宽屏在模型区旁以安静层次展示，省略则不占空间）。 */
  sessionTitle?: string | null;
  /** @deprecated 顶栏不再展示纯展示型运行中胶囊，保留可选类型兼容旧调用方。 */
  running?: boolean;
  /** @deprecated 顶栏不再渲染常驻新版本通栏，保留可选类型兼容旧调用方。 */
  updateAvailable?: boolean;
  onReloadForUpdate?: () => void;
};

export const ChatHeader = memo(function ChatHeader({
  assistant, agent, onAgentClick,
  models,
  lockedModels,
  selectedModelId,
  onSelectModel,
  onLockedSelect,
  modelsLoading,
  onCancelModelSwitch,
  effortSupported,
  effortActive,
  onSelectEffort,
  contextTier,
  onSelectContextTier,
  serviceTier,
  onSelectServiceTier,
  swarmSupported,
  swarmMode,
  swarmRunning,
  onSelectSwarmMode,
  modelPickerOpen,
  onModelPickerOpenChange,
  teamModeActive,
  teamLeaderModelId,
  onDisableTeamMode,
  advisorModeActive,
  advisorModelLabel,
  onDisableAdvisorMode,
  sidebarCollapsed,
  onExpandSidebar,
  onOpenMobileNav,
  onOpenSubscription,
  subscriptionSummary,
  onOpenFind,
  onShare,
  onToggleQuickAsk,
  quickAskOpen = false,
  quickAskSending = false,
  onTogglePane,
  paneOpen = false,
  sessionUnreadCount,
  projectBreadcrumb,
  projectSuggestion,
  onOpenProjectScope,
  sessionId,
  execution,
  sessionTitle,
  running = false,
  updateAvailable = false,
  onReloadForUpdate,
}: ChatHeaderProps) {
  void agent;
  void onAgentClick;
  void projectBreadcrumb;
  void projectSuggestion;
  void onOpenProjectScope;
  void running;
  void selectedModelId;
  void onSelectModel;
  void onLockedSelect;
  void modelsLoading;
  void onCancelModelSwitch;
  void effortSupported;
  void effortActive;
  void onSelectEffort;
  void contextTier;
  void onSelectContextTier;
  void serviceTier;
  void onSelectServiceTier;
  void swarmSupported;
  void swarmMode;
  void swarmRunning;
  void onSelectSwarmMode;
  void modelPickerOpen;
  void onModelPickerOpenChange;
  void models;
  void lockedModels;
  void teamLeaderModelId;
  const clientEnv = useClientEnv();
  const trimmedSessionTitle = typeof sessionTitle === "string" ? sessionTitle.trim() : "";
  const showSessionTitle = Boolean(trimmedSessionTitle && trimmedSessionTitle !== "新对话");
  const hasWorkspaceToggles = Boolean(onToggleQuickAsk || onTogglePane);
  const hasSessionOverflowBase = Boolean(onOpenFind || onShare);
  const showOpenInDesktopItem =
    !clientEnv.isDesktopApp &&
    clientEnv.capabilities.canOpenInDesktop &&
    Boolean(sessionId || hasSessionOverflowBase);
  const showDesktopNativeItems = clientEnv.isDesktopApp;
  const hasDesktopOverflowTools = Boolean(
    hasSessionOverflowBase || showOpenInDesktopItem || showDesktopNativeItems,
  );
  const hasAnyOverflowTools = Boolean(onToggleQuickAsk || hasDesktopOverflowTools);
  const hasAnyOverflowItems = hasAnyOverflowTools;
  const hasDesktopOverflowItems = hasDesktopOverflowTools;
  const overflowTriggerVisibilityClass = !hasDesktopOverflowItems
    ? "sm:hidden"
    : !onToggleQuickAsk && !hasSessionOverflowBase && !showDesktopNativeItems && showOpenInDesktopItem
      ? "hidden sm:block"
      : undefined;
  const subscriptionMeta = buildSubscriptionEntryMeta(subscriptionSummary);
  // 团队模式说明弹层的受控开关：点「关闭团队模式」需要主动收起弹层（chip 随
  // teamModeActive 翻 false 一起卸载,不控 open 会留下无锚点的浮层）。
  const [teamPopoverOpen, setTeamPopoverOpen] = useState(false);
  const [advisorPopoverOpen, setAdvisorPopoverOpen] = useState(false);

  if (assistant?.session.enabled) return <AssistantHeader {...assistant} />;
  return (
    <WorkspaceShellHeader
      data-product-entry-scope="chat-header"
      onOpenMobileNav={onOpenMobileNav}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={onExpandSidebar}
      sessionUnreadCount={sessionUnreadCount}
      updateAvailable={updateAvailable}
      onReloadForUpdate={onReloadForUpdate}
      className="relative z-[var(--z-header)] border-x-0 border-t-0 border-b border-border/50 bg-bg/92 backdrop-blur-md"
      contentClassName="h-12 min-h-12 flex-nowrap items-center gap-1 px-2 py-1 sm:h-[52px] sm:min-h-[52px] sm:gap-1.5 sm:px-5 sm:py-1.5"
    >
      {/* 顶栏主位（OCV5-1068）：移除顶栏专家选择后扶正会话标题，并承接顾问/团队模式状态胶囊；
          移动端 <640px 居中展示并截断，桌面 sm+ 左对齐；新对话/空标题时干净留白，绝不挤压右侧操作区。 */}
      <div
        className="flex min-w-0 flex-1 items-center justify-center gap-1.5 sm:justify-start sm:gap-2"
        data-testid="chat-header-primary"
      >
        {showSessionTitle && (
          <span
            data-testid="chat-session-title"
            title={trimmedSessionTitle}
            className="min-w-0 truncate text-section font-medium text-fg"
          >
            {trimmedSessionTitle}
          </span>
        )}
        {execution?.deviceId && <ExecutionChip execution={execution} />}
        {advisorModeActive && (
            <Popover open={advisorPopoverOpen} onOpenChange={setAdvisorPopoverOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  data-product-feature={PRODUCT_CAPABILITIES.advisorMode.id}
                  aria-label="顾问模式已开启"
                  title="顾问模式已开启"
                  className="oc-btn-tactile oc-spring-press group flex min-h-11 min-w-9 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg min-[430px]:min-w-11 sm:min-h-8 sm:min-w-0 [@media(hover:none)]:min-h-11"
                >
                  <span className="oc-badge-craft flex items-center gap-1 rounded-full bg-accent-soft px-1.5 py-1 text-caption font-medium leading-none text-accent transition-colors group-hover:bg-accent/15 sm:px-2.5">
                    <SolarIcon name="advisor" size={13} tone="inherit" />
                    <span className="sr-only min-[430px]:not-sr-only sm:hidden">顾问</span>
                    <span className="hidden sm:inline">顾问模式</span>
                    {advisorModelLabel ? (
                      <span className="hidden max-w-[8rem] truncate @[720px]:inline" title={advisorModelLabel}>
                        · {advisorModelLabel}
                      </span>
                    ) : null}
                  </span>
                </button>
              </PopoverTrigger>
              <PopoverContent>
                <div className="flex items-start gap-2.5">
                  <span aria-hidden className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-7">
                    <SolarIcon name="advisor" size={15} tone="semantic" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-body font-semibold text-fg">顾问模式已开启</p>
                    <p className="mt-1 text-meta leading-relaxed text-muted">
                      顾问模式已开启：主模型不切换
                      {advisorModelLabel ? `；本回合固定使用 ${advisorModelLabel}` : ""}
                      。主模型可以向顾问提问；建议必须自行验证，不能替代审批或正式审查。咨询按实际顾问型号计费，不承诺更省。
                    </p>
                  </div>
                </div>
                {onDisableAdvisorMode && (
                  <Button
                    data-product-control
                    size="sm"
                    variant="secondary"
                    className="mt-3 w-full"
                    onClick={() => {
                      setAdvisorPopoverOpen(false);
                      onDisableAdvisorMode();
                    }}
                  >
                    关闭顾问模式
                  </Button>
                )}
              </PopoverContent>
            </Popover>
          )}
          {teamModeActive && (
            <Popover open={teamPopoverOpen} onOpenChange={setTeamPopoverOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  data-product-feature={PRODUCT_CAPABILITIES.teamMode.id}
                  aria-label="圆桌模式已开启"
                  title="圆桌模式已开启"
                  className="oc-btn-tactile oc-spring-press group flex min-h-11 min-w-9 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg min-[430px]:min-w-11 sm:min-h-8 sm:min-w-0 [@media(hover:none)]:min-h-11"
                >
                  <span className="oc-badge-craft flex items-center gap-1 rounded-full bg-accent-soft px-1.5 py-1 text-caption font-medium leading-none text-accent transition-colors group-hover:bg-accent/15 sm:px-2.5">
                    <SolarIcon name="team" size={13} tone="inherit" />
                    <span className="sr-only min-[430px]:not-sr-only sm:hidden">圆桌</span>
                    <span className="hidden sm:inline">圆桌模式</span>
                  </span>
                </button>
              </PopoverTrigger>
              <PopoverContent>
                <div className="flex items-start gap-2.5">
                  <span aria-hidden className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-7">
                    <SolarIcon name="team" size={15} tone="semantic" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-body font-semibold text-fg">圆桌模式已开启</p>
                    <p className="mt-1 text-meta leading-relaxed text-muted">
                      圆桌模式已开启：去中心化跨家族圆桌讨论，首轮独立盲投、多轮交锋辩论并由 Carbon 独立裁判沉淀共识与分歧，各席位按实际调用模型计费。
                    </p>
                  </div>
                </div>
                {onDisableTeamMode && (
                  <Button
                    data-product-control
                    size="sm"
                    variant="secondary"
                    className="mt-3 w-full"
                    onClick={() => {
                      setTeamPopoverOpen(false);
                      onDisableTeamMode();
                    }}
                  >
                    关闭圆桌模式
                  </Button>
                )}
              </PopoverContent>
            </Popover>
          )}
      </div>

      {/* 右侧操作区：助理 / 订阅 | 快问（桌面）/ 工作台 / 更多。 */}
      <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
        {assistant && (
          <button type="button" data-product-control data-testid="assistant-mode-toggle"
            onClick={assistant.session.enter} aria-label="个人助理" title="个人助理"
            className={cn(HEADER_ACTION, "@[550px]:px-2.5")}>
            <SolarIcon name="assistant" size={18} tone="inherit" />
            <span className="hidden @[550px]:inline">个人助理</span>
          </button>
        )}
        {onOpenSubscription && (
          <button
            type="button"
            data-product-feature={PRODUCT_CAPABILITIES.billing.id}
            data-testid="header-subscription-btn"
            data-paid={subscriptionMeta.paid ? "true" : "false"}
            onClick={onOpenSubscription}
            aria-label={subscriptionMeta.detailLabel}
            title={subscriptionMeta.detailLabel}
            className={cn(HEADER_ACTION, "sm:px-2.5")}
          >
            <SolarIcon name="subscription" size={18} tone="inherit" />
            <span className="hidden max-w-[5.5rem] truncate sm:inline">
              {subscriptionMeta.chipText}
            </span>
          </button>
        )}
        {onOpenSubscription && (hasWorkspaceToggles || hasDesktopOverflowItems) && (
          <span
            aria-hidden
            data-testid="header-actions-divider"
            className="mx-0.5 hidden h-4 w-px shrink-0 bg-border/60 sm:block"
          />
        )}
        {hasWorkspaceToggles && (
          <div className="flex items-center gap-0.5 sm:gap-1" data-testid="header-workspace-toggles">
            {onToggleQuickAsk && (
              <IconButton
                data-product-control="quick-ask"
                data-testid="quick-ask-toggle"
                onClick={onToggleQuickAsk}
                aria-label="快问小窗"
                aria-pressed={quickAskOpen}
                title={`${quickAskOpen ? "收起" : "打开"}快问小窗：并行问答不打断主线 (${altKeyLabel()}K)`}
                shape="square"
                className={cn(
                  "oc-btn-tactile oc-spring-press oc-icon-nudge hidden size-8 rounded-lg [@media(hover:none)]:size-11 sm:flex",
                  quickAskOpen
                    ? "oc-badge-craft bg-accent-soft text-accent"
                    : "text-muted hover:bg-hover hover:text-fg",
                )}
              >
                {quickAskSending && !quickAskOpen ? (
                  <Loader2 size={17} strokeWidth={1.65} className="animate-spin text-accent" />
                ) : (
                  <SolarIcon name="quickAsk" size={17} tone={quickAskOpen ? "inherit" : "semantic"} />
                )}
              </IconButton>
            )}
            {onTogglePane && (
              <IconButton
                data-product-control
                data-testid="detail-pane-toggle"
                onClick={onTogglePane}
                aria-label="会话工作区（产出、浏览器、计划）"
                aria-pressed={paneOpen}
                title={`${paneOpen ? "收起" : "打开"}会话工作区（产出、浏览器、计划） (${modKeyLabel()}\\)`}
                shape="square"
                className={cn(
                  "oc-btn-tactile oc-spring-press oc-icon-nudge size-8 rounded-lg [@media(hover:none)]:size-11",
                  paneOpen
                    ? "oc-badge-craft bg-accent-soft text-accent"
                    : "text-muted hover:bg-hover hover:text-fg",
                )}
              >
                <SolarIcon name="workbench" size={17} tone={paneOpen ? "inherit" : "semantic"} />
              </IconButton>
            )}
          </div>
        )}

        {hasAnyOverflowItems && (
        <div className={cn("relative", overflowTriggerVisibilityClass)}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton
                data-product-control
                data-testid="header-overflow-trigger"
                aria-label="更多操作"
                title="更多操作"
                shape="square"
                className="oc-btn-tactile oc-spring-press size-8 rounded-lg text-muted hover:bg-hover hover:text-fg [@media(hover:none)]:size-11"
              >
                <MoreHorizontal size={17} strokeWidth={1.65} />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[13.5rem] rounded-xl">
              {onToggleQuickAsk && (
                <DropdownMenuItem
                  data-product-control
                  data-testid="overflow-quick-ask-item"
                  onSelect={onToggleQuickAsk}
                  className="sm:hidden"
                >
                  {quickAskSending && !quickAskOpen ? (
                    <Loader2 size={15} strokeWidth={1.65} className="shrink-0 animate-spin text-accent" />
                  ) : (
                    <SolarIcon name="quickAsk" size={15} />
                  )}
                  <span className="flex-1">{quickAskOpen ? "收起快问小窗" : "快问小窗"}</span>
                  {quickAskSending && !quickAskOpen && (
                    <span
                      data-testid="overflow-quick-ask-sending"
                      className="text-caption font-medium text-accent"
                    >
                      回答中
                    </span>
                  )}
                </DropdownMenuItem>
              )}
              {onOpenFind && (
                <DropdownMenuItem
                  data-product-control
                  data-testid="overflow-find-item"
                  onSelect={onOpenFind}
                >
                  <Search size={15} strokeWidth={1.65} className="shrink-0 text-muted" />
                  <span className="flex-1">会话内查找</span>
                  <span
                    data-testid="overflow-find-shortcut"
                    className="hidden text-caption tabular-nums text-faint sm:inline"
                  >
                    {modKeyLabel()}F
                  </span>
                </DropdownMenuItem>
              )}
              {onShare && (
                <DropdownMenuItem
                  data-product-control
                  data-testid="overflow-share-item"
                  onSelect={onShare}
                >
                  <Share2 size={15} strokeWidth={1.65} className="shrink-0 text-muted" />
                  <span className="flex-1">分享会话</span>
                </DropdownMenuItem>
              )}
              {showOpenInDesktopItem && (
                <>
                  {hasSessionOverflowBase && <DropdownMenuSeparator className="hidden sm:block" />}
                  <DropdownMenuItem
                    data-product-control
                    data-testid="overflow-open-in-desktop-item"
                    className="hidden sm:flex"
                    onSelect={() => {
                      chatHeaderNavigation.openDesktopUrl(buildOpenInDesktopUrl({ sessionId }));
                    }}
                  >
                    <Monitor size={15} strokeWidth={1.65} className="shrink-0 text-muted" />
                    <span className="flex-1">在桌面端打开</span>
                  </DropdownMenuItem>
                </>
              )}
              {showDesktopNativeItems && (
                <>
                  {hasSessionOverflowBase && <DropdownMenuSeparator />}
                  <DropdownMenuItem
                    data-product-control
                    data-testid="overflow-open-in-browser-item"
                    onSelect={() => {
                      const path =
                        typeof location !== "undefined"
                          ? `${location.pathname || "/"}${location.search || ""}`
                          : sessionId
                            ? `/s/${sessionId}`
                            : "/";
                      triggerDesktopShellAction({ type: "open-in-browser", path });
                    }}
                  >
                    <ExternalLink size={15} strokeWidth={1.65} className="shrink-0 text-muted" />
                    <span className="flex-1">在浏览器中打开</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    data-product-control
                    data-testid="overflow-local-workspace-item"
                    onSelect={() => {
                      triggerDesktopShellAction("local-host");
                    }}
                  >
                    <FolderOpen size={15} strokeWidth={1.65} className="shrink-0 text-muted" />
                    <span className="flex-1">本机工作区</span>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        )}
      </div>
    </WorkspaceShellHeader>
  );
});
