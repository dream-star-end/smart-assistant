import { type ComponentProps, useState } from "react";
import { BootSplash } from "./components/BootSplash";
import { LazyBoundary } from "./components/ChunkErrorBoundary";
import { createRetryableLazy } from "./components/ui/retryableLazy";
import { readNetworkInformation, shouldPrefetchCenters } from "./lib/prefetchPolicy";
import {
  isConnectorsFeatureEnabled,
  isOrgFeatureEnabled,
  isSitesFeatureEnabled,
  isTaskboardEnabled,
} from "./lib/taskboardFeature";

import { registerDomainViews } from "./hooks/domainViews";
import { registerUiToMarkdownLoader } from "./lib/iuiPlainText";
import { Markdown } from "./components/Markdown";

// Both app shells share this wiring. Only the lightweight Markdown facade is
// synchronous; loading the actual renderer or a feature remains demand-driven.
const featureViews = {
  Markdown,
  media: () => import("./components/chat/media"),
  messages: () => import("./components/MessageRenderer"),
  cards: () => import("./components/chat/cards"),
  toolCard: () => import("./components/chat/toolCardSlot"),
  bodies: () => import("./components/tool/bodies"),
  imageViewer: () => import("./components/ImageViewer"),
  deliverable: () => import("./components/chat/DeliverableRichPreview"),
  liveBrowser: () => import("./components/chat/LiveBrowserStage"),
  iui: () => import("./components/iui/IuiBlock"),
  studioCards: () => import("./components/iui/StudioWorkflowBlocks"),
  studioMedia: () => import("./components/studio/MediaThumb"),
  containerPreview: () => import("./components/ContainerWebPreview"),
  openui: () => import("./components/iui/openui/OpenUiBlock"),
  swarm: () => import("./components/chat/SwarmViews"),
  agentGroup: () => import("./components/chat/AgentGroupCard"),
  processList: () => import("./components/chat/delegateProcessList"),
  team: () => import("./components/chat/TeamPanel"),
  delegates: () => import("./components/chat/PinnedDelegateTracker"),
  tasks: () => import("./components/chat/PinnedTaskTracker"),
  org: () => import("./components/org/CreateOrgWizard"),
  memory: () => import("./components/manage/MemoryWorkspaceView"),
  projectSkills: () => import("./components/manage/ProjectSkillOverlay"),
  projectMemory: () => import("./components/manage/MemoryProjectTab"),
  publish: () => import("./components/publish"),
  automation: () => import("./components/settings/KnowledgePlanetAutomationPanel"),
};
type AppViewLoaders = Omit<typeof featureViews, "liveBrowser">;

declare module "./hooks/domainViews" {
  interface DomainViewLoaders extends AppViewLoaders {}
}

registerDomainViews(featureViews);
registerUiToMarkdownLoader(() =>
  import("./components/iui/toMarkdown").then((m) => m.uiFencesToMarkdown),
);

// 首屏瘦身:营销首页 + 设置/管理/市场/组织/教程中心按需异步加载,移出 entry chunk。
// 命名导出 → default 适配。渲染点各自套 LazyBoundary（= chunk 加载失败兜底 + Suspense：
// 对话框仅在 open 时挂载 → 首屏零下载,首次打开拉块时短暂显 loading；解析后模块常驻,
// 再次打开无回退闪烁。发新版后旧标签页拉不到旧 chunk 时清缓存重建 lazy 并由 ChunkErrorBoundary 兜底）。
export const IdentityRecoveryNotice = createRetryableLazy(() => import("./components/AccountSwitchNotice").then((m) => ({ default: m.IdentityRecoveryNotice })));
export const AccountSwitchNotice = createRetryableLazy(() => import("./components/AccountSwitchNotice").then((m) => ({ default: m.AccountSwitchNotice })));
export const AuthGate = createRetryableLazy(() => import("./components/AuthGate").then((m) => ({ default: m.AuthGate })));
export const AgentGate = createRetryableLazy(() => import("./components/AgentGate").then((m) => ({ default: m.AgentGate })));
const RepoStatusBannerLazy = createRetryableLazy(() =>
  import("./components/github/RepoStatusBanner").then((m) => ({ default: m.RepoStatusBanner })),
);
const ErrorBannerLazy = createRetryableLazy(() =>
  import("./components/ErrorBanner").then((m) => ({ default: m.ErrorBanner })),
);
const UpdateBannerLazy = createRetryableLazy(() =>
  import("./components/UpdateBanner").then((m) => ({ default: m.UpdateBanner })),
);
const BackgroundTurnBannerLazy = createRetryableLazy(() =>
  import("./components/chat/BackgroundTurnBanner").then((m) => ({ default: m.BackgroundTurnBanner })),
);
const TurnCostReminderLazy = createRetryableLazy(() =>
  import("./components/chat/TurnCostReminder").then((m) => ({ default: m.TurnCostReminder })),
);
const PinnedHudStackLazy = createRetryableLazy(() =>
  import("./components/chat/PinnedHudStack").then((m) => ({ default: m.PinnedHudStack })),
);
const AppDialogsLazy = createRetryableLazy(() =>
  import("./components/AppDialogs").then((m) => ({ default: m.AppDialogsAdapter })),
);
export function RepoStatusBanner(props: ComponentProps<typeof RepoStatusBannerLazy>) {
  return <LazyBoundary fallback={null}><RepoStatusBannerLazy {...props} /></LazyBoundary>;
}
export function ErrorBanner(props: ComponentProps<typeof ErrorBannerLazy>) {
  return <LazyBoundary fallback={null}><ErrorBannerLazy {...props} /></LazyBoundary>;
}
export function UpdateBanner() {
  return <LazyBoundary fallback={null}><UpdateBannerLazy /></LazyBoundary>;
}
export function BackgroundTurnBanner(props: ComponentProps<typeof BackgroundTurnBannerLazy>) {
  return <LazyBoundary fallback={null}><BackgroundTurnBannerLazy {...props} /></LazyBoundary>;
}
export function TurnCostReminder(props: ComponentProps<typeof TurnCostReminderLazy>) {
  return <LazyBoundary fallback={null}><TurnCostReminderLazy {...props} /></LazyBoundary>;
}
export function PinnedHudStack(props: ComponentProps<typeof PinnedHudStackLazy>) {
  return <LazyBoundary fallback={null}><PinnedHudStackLazy {...props} /></LazyBoundary>;
}
export function AppDialogs(props: ComponentProps<typeof AppDialogsLazy>) {
  return <LazyBoundary fallback={null}><AppDialogsLazy {...props} /></LazyBoundary>;
}
export const Landing = createRetryableLazy(() => import("./components/Landing").then((m) => ({ default: m.Landing })));
export const DesktopEnrollPage = createRetryableLazy(() =>
  import("./components/DesktopEnrollPage").then((m) => ({ default: m.DesktopEnrollPage })),
);
export const TutorialCenter = createRetryableLazy(() =>
  import("./components/TutorialCenter").then((m) => ({ default: m.TutorialCenter })),
);
export const ContainerWebPreview = createRetryableLazy(() =>
  featureViews.containerPreview().then((m) => ({ default: m.ContainerWebPreview })),
);
// OCV5-593 媒体工作台:/studio 整页独立界面,只有进入时才下载。
export const StudioApp = createRetryableLazy(() => import("./components/studio/StudioApp").then((m) => ({ default: m.StudioApp })));
export const TaskboardView = createRetryableLazy(() =>
  import("./components/taskboard/TaskboardView").then((m) => ({ default: m.TaskboardView })),
);
export const SitesWorkspaceView = createRetryableLazy(() =>
  import("./components/sites/SitesWorkspaceView").then((m) => ({ default: m.SitesWorkspaceView })),
);
export const LibraryWorkspaceView = createRetryableLazy(() =>
  import("./components/library/LibraryWorkspaceView").then((m) => ({
    default: m.LibraryWorkspaceView,
  })),
);
export const ExpertsWorkspaceView = createRetryableLazy(() =>
  import("./components/manage/ExpertsWorkspaceView").then((m) => ({
    default: m.ExpertsWorkspaceView,
  })),
);
export const SkillsWorkspaceView = createRetryableLazy(() =>
  import("./components/manage/SkillsWorkspaceView").then((m) => ({
    default: m.SkillsWorkspaceView,
  })),
);
export const PluginsWorkspaceView = createRetryableLazy(() =>
  Promise.all([
    import("./components/manage/PluginsWorkspaceView"),
    import("./components/settings/ConnectorsTab"),
  ]).then(([ws, conn]) => ({
    default: function BoundPluginsWorkspaceView(
      props: Omit<ComponentProps<typeof ws.PluginsWorkspaceView>, "ConnectorsComponent">,
    ) {
      return <ws.PluginsWorkspaceView {...props} ConnectorsComponent={conn.ConnectorsTab} />;
    },
  })),
);
export const AutomationsWorkspaceView = createRetryableLazy(() =>
  import("./components/manage/AutomationsWorkspaceView").then((m) => ({
    default: m.AutomationsWorkspaceView,
  })),
);
export const MemoryWorkspaceView = createRetryableLazy(() =>
  import("./components/manage/MemoryWorkspaceView").then((m) => ({
    default: m.MemoryWorkspaceView,
  })),
);
export const OrgWorkspaceView = createRetryableLazy(() =>
  import("./components/org/OrgWorkspaceView").then((m) => ({
    default: m.OrgWorkspaceView,
  })),
);
export const AssistantClusterWorkspace = createRetryableLazy(
  () => import("./components/cluster/AssistantClusterWorkspace"),
);
// 2026-09-17 首屏体量门(first-screen-budget)超限修复:下列对话框/编辑器都是「点开才需要」的
// 覆盖层,此前静态 import 把它们(连同 ImageViewer 三模式、ProjectAssetsPanel 等)钉在入口静态
// 闭包里。改 createRetryableLazy 后由渲染点的挂载闸(useMountedOnce / 条件挂载)控制首次下载。
export const InspectorPanel = createRetryableLazy(() =>
  import("./components/InspectorPanel").then((m) => ({ default: m.InspectorPanel })),
);
export const InspectorPanelContent = createRetryableLazy(() =>
  import("./components/InspectorPanel").then((m) => ({ default: m.InspectorPanelContent })),
);
export const ImageAnnotationEditor = createRetryableLazy(() =>
  import("./components/ImageAnnotationEditor").then((m) => ({ default: m.ImageAnnotationEditor })),
);
// 项目主页(/p/<id>)是并列工作区,点开项目才需要;带着 ProjectAssetsPanel,不能进入口闭包。
export const ProjectHome = createRetryableLazy(() =>
  import("./components/project/ProjectHome").then((m) => ({ default: m.ProjectHome })),
);

// 同屏伴随快问小窗:按需加载,失败时清缓存并重建 lazy 工厂以便重试恢复。
export const QuickAskWindow = createRetryableLazy(() =>
  import("./components/chat/QuickAskWindow").then((m) => ({ default: m.QuickAskWindow })),
);

let lazyCentersPrefetchScheduled = false;

/** 测试辅助：重置懒块预取一次守卫。 */
export function _resetLazyCentersPrefetchForTest(): void {
  lazyCentersPrefetchScheduled = false;
}

export const PREFETCH_MAX_CONCURRENCY = 2;

// UX 体验对冲（红线:优化不得降低体验）:懒加载省首屏,但慢网下首开中心会多一个
// loading 瞬间。确认登录后（或 demo 工作区）在浏览器空闲且非省流模式下，按优先级限并发（≤2）
// 渐进预取懒块——避免十余个大 chunk 同时并发下载/解析争抢带宽与主线程。
export function prefetchLazyCentersOnIdle(): () => void {
  if (lazyCentersPrefetchScheduled) return () => {};
  lazyCentersPrefetchScheduled = true;
  let fired = false;
  let cancelled = false;
  let pendingIdleId: number | null = null;
  let pendingTimerId: ReturnType<typeof setTimeout> | null = null;

  const scheduleIdleStep = (fn: () => void, initial = false) => {
    if (cancelled || pendingIdleId !== null || pendingTimerId !== null) return;
    if (typeof requestIdleCallback === "function") {
      pendingIdleId = requestIdleCallback(
        () => {
          pendingIdleId = null;
          fn();
        },
        { timeout: initial ? 8000 : 1200 },
      );
      return;
    }
    pendingTimerId = setTimeout(
      () => {
        pendingTimerId = null;
        fn();
      },
      initial ? 3000 : 16,
    );
  };

  const prefetch = () => {
    if (cancelled || fired) return;
    fired = true;
    // 省流量模式 / 2G 下不在后台预取中心(shell 审计 S-16);API 缺席的浏览器照常预取。
    if (!shouldPrefetchCenters(readNetworkInformation())) return;

    const tasks: Array<() => Promise<unknown>> = [
      // Tier 1: 高频弹层与对话伴随浮层
      () =>
        import("./components/lazyModelSelectorPanel").then((m) =>
          m.preloadModelSelectorPanel(),
        ),
      () => import("./components/AppDialogs"),
      () => import("./components/ImageViewer"),
      () => import("./components/chat/PinnedHudStack"),
      // Tier 2: 高频中心弹窗
      () => import("./components/SettingsCenter"),
      () => import("./components/TutorialCenter"),
      () => import("./components/MediaTaskCenter"),
      // Tier 3: 独立全屏工作区（按运行时特性门控）
      () => import("./components/manage/ExpertsWorkspaceView"),
      () => import("./components/manage/SkillsWorkspaceView"),
      () => import("./components/library/LibraryWorkspaceView"),
      ...(isConnectorsFeatureEnabled()
        ? [() => import("./components/manage/PluginsWorkspaceView")]
        : []),
      ...(isSitesFeatureEnabled()
        ? [() => import("./components/sites/SitesWorkspaceView")]
        : []),
      ...(isTaskboardEnabled()
        ? [() => import("./components/taskboard/TaskboardView")]
        : []),
      ...(isOrgFeatureEnabled()
        ? [() => import("./components/org/OrgWorkspaceView")]
        : []),
    ];

    let cursor = 0;
    let inFlight = 0;

    const pump = () => {
      if (cancelled) return;
      if (!shouldPrefetchCenters(readNetworkInformation())) return;
      while (inFlight < PREFETCH_MAX_CONCURRENCY && cursor < tasks.length) {
        const task = tasks[cursor++]!;
        inFlight += 1;
        void Promise.resolve()
          .then(task)
          .catch(() => {})
          .finally(() => {
            inFlight -= 1;
            if (!cancelled && cursor < tasks.length && inFlight < PREFETCH_MAX_CONCURRENCY) {
              scheduleIdleStep(pump, false);
            }
          });
      }
    };

    pump();
  };

  scheduleIdleStep(prefetch, true);

  return () => {
    cancelled = true;
    if (pendingIdleId !== null && typeof cancelIdleCallback === "function") {
      cancelIdleCallback(pendingIdleId);
      pendingIdleId = null;
    }
    if (pendingTimerId !== null) {
      clearTimeout(pendingTimerId);
      pendingTimerId = null;
    }
    if (!fired) {
      lazyCentersPrefetchScheduled = false;
    }
  };
}

/** 全屏懒块加载态（营销首页 chunk 下载期）——与启动续期 splash 同视觉,不割裂。*/
export function SplashFallback() {
  return <BootSplash />;
}
/** 懒加载对话框的挂载闸:首次 open 之前不挂载(不下载 chunk);打开过一次后常驻返回 true,
 *  保持与原先「始终挂载、按 open 显隐」相同的状态保留/关闭语义。渲染期 setState 是 React
 *  认可的「由 props 派生状态」写法,只在 open 首次翻真时触发一次。 */
export function useMountedOnce(open: boolean): boolean {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return mounted || open;
}

