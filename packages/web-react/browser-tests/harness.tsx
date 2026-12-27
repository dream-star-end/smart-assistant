import { registerDomainViews } from "../src/hooks/domainViews";
import { registerUiToMarkdownLoader } from "../src/lib/iuiPlainText";
// browser-tests 挂载壳:在真浏览器里 mount **真实 Composer**(非复刻结构),
// 由 run.mjs 用受信点击驱动断言。背景(2026-07-18 附件事故):jsdom 的 label
// 激活查找走 ownerDocument 而非 tree scope、fireEvent 非受信不触发同步 flush,
// "点击→选择器弹出"这类交互契约在 jsdom 里物理上测不出真实结果,必须真浏览器。
//
// stub 原则:只 stub 网络/宿主副作用(上传/发送/目标提交),不 stub 任何 UI 结构;
// onUpload 立即 resolve → 附件 chip 无后端也能走到 done 态,CI 零外部依赖。
import { Markdown } from "../src/components/Markdown";
import { MessageList, MessageRenderer } from "../src/components/MessageRenderer";
import { PinnedTaskTracker } from "../src/components/chat/PinnedTaskTracker";
import { TeamPanel } from "../src/components/chat/TeamPanel";
import { MemoryWorkspaceView } from "../src/components/manage/MemoryWorkspaceView";
import { mountHudAndOrderProbes } from "./harness/mountHudAndOrderProbes";
import { mountScrollAndAnchorProbes } from "./harness/mountScrollAndAnchorProbes";
import { mountTimelineCardsProbes } from "./harness/mountTimelineCardsProbes";
import {
  mountCoreWorkspaceProbes,
  mountDensityAndSettingsProbes,
} from "./harness/mountWorkspaceProbes";
import {
  mountColdStartQueueProbe,
  mountReplayAndEntryProbes,
} from "./harness/replaySocketHarness";
import { initHarnessWindowGlobals } from "./harness/windowGlobals";

registerDomainViews({
  Markdown,
  media: () => import("../src/components/chat/media"),
  messages: () => Promise.resolve({ MessageList, MessageRenderer }),
  cards: () => import("../src/components/chat/cards"),
  toolCard: () => import("../src/components/chat/toolCardSlot"),
  bodies: () => import("../src/components/tool/bodies"),
  imageViewer: () => import("../src/components/ImageViewer"),
  deliverable: () => import("../src/components/chat/DeliverableRichPreview"),
  liveBrowser: () => import("../src/components/chat/LiveBrowserStage"),
  iui: () => import("../src/components/iui/IuiBlock"),
  studioCards: () => import("../src/components/iui/StudioWorkflowBlocks"),
  studioMedia: () => import("../src/components/studio/MediaThumb"),
  containerPreview: () => import("../src/components/ContainerWebPreview"),
  openui: () => import("../src/components/iui/openui/OpenUiBlock"),
  swarm: () => import("../src/components/chat/SwarmViews"),
  agentGroup: () => import("../src/components/chat/AgentGroupCard"),
  processList: () => import("../src/components/chat/delegateProcessList"),
  team: () => Promise.resolve({ TeamPanel }),
  delegates: () => import("../src/components/chat/PinnedDelegateTracker"),
  tasks: () => Promise.resolve({ PinnedTaskTracker }),
  org: () => import("../src/components/org/CreateOrgWizard"),
  memory: () => Promise.resolve({ MemoryWorkspaceView }),
  publish: () => import("../src/components/publish"),
} as never);
registerUiToMarkdownLoader(() =>
  import("../src/components/iui/toMarkdown").then((m) => m.uiFencesToMarkdown),
);

initHarnessWindowGlobals();
mountCoreWorkspaceProbes();
mountTimelineCardsProbes();
mountScrollAndAnchorProbes();
mountHudAndOrderProbes();
mountReplayAndEntryProbes();
mountDensityAndSettingsProbes();
mountColdStartQueueProbe();
