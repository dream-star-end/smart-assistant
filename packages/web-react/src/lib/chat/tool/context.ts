/**
 * ToolCard 的「上下文动作」可选回调。
 *
 * 现网 memory / scansci 工具卡带「打开记忆中心 / 技能库 / 定时任务」与论文「下载 PDF /
 * 生成引用」等动作按钮（vanilla 走全局 `_openMemoryModal?.()` 等可选钩子）。Aurora 把它们
 * 收敛成一个 React context：**有 provider 才渲染按钮，无则静默隐藏**。
 *
 * 这样 ToolCard 的数据契约保持纯净（只吃单个 tool 对象，见 ToolCard.tsx），交互能力按需
 * 由上层 App/MessageRenderer 注入，不污染 props，也不引入第二套传参机制。
 */
import { createContext, type ReactNode, useContext } from "react";
import type { AuthSession, CommunityTutorialCategory, CommunityTutorialMine, CommunityBlogPrecheck } from "../../types";
import type { ConnectorConfirmationDetail, ConnectorDecisionResult } from "../../connectors";
import type { Ticket } from "../../taskboard";
import type { LiveBrowserHandoffRequest } from "../inspectorState";
import type { ToolLike } from "./format";

import type { RoundtableHandoffPayload, SwarmSnapshot, SystemActionDetail, SystemActionSummary } from '@openclaude/protocol/browser';

export type SystemActionCardActions = {
  identityKey: string;
  getDetail: (id: string) => Promise<SystemActionDetail>;
  getConfirmation: (id: string) => Promise<{ detail: SystemActionDetail; nonce: string }>;
  confirm: (id: string, proof: { nonce: string; previewHash: string }) => Promise<SystemActionSummary>;
  deny: (id: string) => Promise<SystemActionSummary>;
  /** Check a committed receipt only; never resubmit the business write. */
  reconcile?: (id: string) => Promise<SystemActionSummary>;
  /** Native gestures are rendered by fixed, trusted adapters; never model-provided DOM/JS. */
  renderContinuation?: (id: string) => ReactNode;
};

export type LiteratureArtifactMeta = { expiresAt: string; bytes: number; saved: boolean };

export type ToolCardActions = {
  /** First-party server-verified system action approvals. Optional in history/demo/unauthenticated views. */
  systemActions?: SystemActionCardActions;
  /** 打开记忆中心（memory / archival / session_search 类）。 */
  onOpenMemory?: () => void;
  /** 打开技能库（skill_* 类）。 */
  onOpenSkills?: () => void;
  /** 打开定时任务（create_reminder）。 */
  onOpenTasks?: () => void;
  /** 论文卡动作（scansci 下载 PDF / 生成引用）。 */
  onPaperAction?: (action: "download" | "citation", identifier: string) => void;
  /** 文献数据库插件 PDF 产物受鉴权下载（返回 Blob 触发浏览器保存）。 */
  downloadLiteratureArtifact?: (artifactId: string) => Promise<Blob>;
  /** 文献 PDF 保存期限（OCV5-585）；已过期或已被清理时返回 null。 */
  literatureArtifactMeta?: (artifactId: string) => Promise<LiteratureArtifactMeta | null>;
  /**
   * 连接器写操作确认卡（oc-connect，human-in-the-loop）：详情拉取 + 批准/拒绝。
   * 需登录鉴权（Bearer），由 App 绑定 authRef 注入；无 provider（demo/未登录）时
   * 卡片降级为纯展示（同本 context 其余动作的哲学）。
   */
  connectorConfirm?: {
    getDetail: (id: string) => Promise<ConnectorConfirmationDetail>;
    decide: (id: string, decision: "approve" | "deny") => Promise<ConnectorDecisionResult>;
  };
  /**
   * 任务单对话审批卡：详情 GET + 通过/打回。动作走用户浏览器鉴权,
   * 与任务面板 inbox 同一套 /api/board(人是闸门)。demo/未登录不注入。
   */
  taskApproval?: {
    getTicket: (id: string) => Promise<Ticket>;
    approve: (id: string, expectedVersion: number) => Promise<{ ticket: Ticket }>;
    reject: (id: string, expectedVersion: number, reason: string) => Promise<{ ticket: Ticket }>;
  };
  /** 打开任务面板(可选定位到 identifier)。 */
  onOpenTaskboard?: (identifier?: string) => void;
  /** 打开 Antigravity 原生蜂群看板抽屉（OCV5-809）。 */
  onOpenSwarmBoard?: (req: import("../swarmDetect").SwarmOpenRequest) => void;
  /** 当前会话蜂群模式状态与一键切回单兵回调（供完工后的 SwarmInlineCard 提供快捷切回单兵入口）。 */
  swarmMode?: boolean;
  onExitSwarmMode?: () => void;
  /** 圆桌结案无缝转执行（方案 A 预填确认）与存为任务待办（OCV5-1113）。 */
  onRoundtableHandoff?: (handoff: RoundtableHandoffPayload, targetMode: "swarm" | "solo") => void;
  onSaveRoundtableTicket?: (snapshot: SwarmSnapshot) => Promise<void> | void;
  /**
   * 对话写博客（经验分享草稿卡，OCV5-577 跟进）：全部走用户浏览器登录态，与「写一篇经验」同一套接口；
   * Agent 没有任何投稿能力。经验分享开关关闭、demo、未登录时不注入，草稿卡降级为只读预览。
   */
  communityBlog?: CommunityBlogActions;
  /** 媒体工坊普通对话智能 UI 鉴权访问器（仅登录且身份已核验时注入，零首屏包体积增长）。 */
  studio?: {
    getAuth: () => AuthSession | null;
  };
};

export type CommunityBlogDraftPayload = {
  title: string;
  summary: string;
  category: CommunityTutorialCategory;
  bodyMarkdown: string;
};

export type CommunityBlogBusinessActions = {
  precheck: (draft: CommunityBlogDraftPayload) => Promise<CommunityBlogPrecheck>;
  /** 读容器里的图片文件（经媒体签名）。 */
  readContainerImage: (path: string) => Promise<Blob>;
  uploadImage: (image: Blob) => Promise<{ sha256: string }>;
  submit: (draft: CommunityBlogDraftPayload) => Promise<{ id: string }>;
  getMine: (id: string) => Promise<CommunityTutorialMine>;
  /** 文章的站内链接（与经验分享详情页「复制链接」同一写法）。 */
  postUrl: (id: string) => string;
  openPost: (id: string) => void;
  openMine: () => void;
  openEditor: (draft: CommunityBlogDraftPayload) => void;
};

type BlogNavigationKey = 'postUrl' | 'openPost' | 'openMine' | 'openEditor';
export type CommunityBlogActions = Pick<CommunityBlogBusinessActions, BlogNavigationKey> & Partial<Omit<CommunityBlogBusinessActions, BlogNavigationKey>>;

/** Navigation stays available while actual business I/O awaits verified identity. */
export function communityBlogBusinessActions(actions?: CommunityBlogActions): CommunityBlogBusinessActions | undefined {
  return actions?.precheck && actions.readContainerImage && actions.uploadImage && actions.submit && actions.getMine
    ? actions as CommunityBlogBusinessActions : undefined;
}

export const ToolCardActionsContext = createContext<ToolCardActions>({});

export function useToolCardActions(): ToolCardActions {
  return useContext(ToolCardActionsContext);
}

/**
 * 对话交互 context —— 让消息渲染层的交互块(如 ```options 选择卡片)能替用户
 * 发送一条消息。与 ToolCardActions 同一注入哲学:有 provider 才可交互,无则降级
 * 为纯展示。busy = 正在流式/发送中,交互块应禁用点击。
 */
export type ChatInteraction = {
  /**
   * 替用户发送一条文本消息。
   * 兼容返回 `void` 的测试桩、返回 `boolean` 的同步实现以及真实异步发送器
   * （`useChatCardActions` 返回 `Promise<boolean>` / `Promise<unknown>`，未受理时返回 `false`）。
   */
  sendUserText?: (text: string) => unknown;
  assistBrowser?: () => void;
  busy?: boolean;
  sessionId?: string | null;
  /**
   * 没有 sendUserText 时,交互块拿它向用户解释「为什么点不了」(misc-p3 D-08):
   * "demo" = ?demo=1 演示模式(离线 fixture,没有真实会话可投递)。
   * 不传 = 历史 / 只读等一般情形,交互块用通用文案。
   */
  reason?: ChatInteractionUnavailableReason;
};

export type ChatInteractionUnavailableReason = "demo";

/** 交互块在没有发送能力时给用户看的一句话;按 reason 分,不写死在各个块里。 */
export function chatInteractionUnavailableText(reason?: ChatInteractionUnavailableReason): string {
  return reason === "demo" ? "(演示模式仅供浏览,登录后可在真实会话中点选)" : "(此会话中不可交互)";
}

export const ChatInteractionContext = createContext<ChatInteraction>({});

export function useChatInteraction(): ChatInteraction {
  return useContext(ChatInteractionContext);
}

/**
 * 产物详情列(inspector)—— Codex 桌面版式的第三列:点击会话中的产物
 * (工具卡/diff/输出等)在主消息流右侧弹出详情面板,展示未截断的完整内容。
 *
 * 注入哲学同上:App 提供 open 回调才渲染入口,无 provider(测试/独立挂载)静默降级。
 * target 持消息对象引用 —— reducer 就地 mutate 同一对象,App 随 version 重渲时
 * 面板自然读到最新字段,无需订阅第二套状态。
 */
export type ArtifactInspectTarget = { kind: "tool"; message: ToolLike };

export type ArtifactInspect = {
  open?: (target: ArtifactInspectTarget) => void;
  /**
   * 打开详情面板的某个分区(过程摘要上的「改动 N 个文件」/「在详情面板查看步骤」)。
   * outputs 带上这一轮里的任意一行,面板定位到那一轮的产出。
   */
  openPane?: (tab: "steps" | "outputs", message?: ToolLike | null) => void;
  /**
   * 打开实时云端浏览器并可选一键放大/进入人工接管（由 `browser_handoff` 智能 UI 卡片触发）。
   */
  openLiveBrowser?: (opts?: LiveBrowserHandoffRequest) => void;
};

export const ArtifactInspectContext = createContext<ArtifactInspect>({});

export function useArtifactInspect(): ArtifactInspect {
  return useContext(ArtifactInspectContext);
}

/**
 * 当前正在详情面板里查看的那条 tool 消息(tools 审计 T-18 选中态)。
 *
 * 刻意与 {@link ArtifactInspectContext} 分开:open 回调引用稳定(App 里 `useMemo(…, [])`),
 * 才不会打穿 MessageList 的 sig-memo;而「当前查看的是哪条」会随面板开合变化。拆成独立
 * context 后,面板开合只让消费它的 ToolCard 重渲,不动 open 回调那条链。
 * App 接线:`<ArtifactInspectActiveContext.Provider value={inspectTarget?.message ?? null}>`;
 * 无 provider(测试/独立挂载)= 无选中态。
 */
export const ArtifactInspectActiveContext = createContext<ToolLike | null>(null);

export function useArtifactInspectActive(): ToolLike | null {
  return useContext(ArtifactInspectActiveContext);
}

/**
 * 工具卡表头当前显示的标签文案(「文献检索」「研究报告」…)。
 * 专属卡的 CardShell 据此判断自己的小标题是否与表头重复(T-15):重复则只保留右侧
 * subtitle 徽标,不再在卡内再写一遍同词标题。无 provider(直接渲染专属卡)= 照常显示标题。
 */
export const ToolHeaderLabelContext = createContext<string>("");

export function useToolHeaderLabel(): string {
  return useContext(ToolHeaderLabelContext);
}

/**
 * 卡内截断视图 → 「查看全文」的逐卡回调。由 ToolCard 绑定自己的 message 后提供,
 * DiffView/OutputBlock 等截断点消费;详情面板内不提供(全文模式无需再跳)。
 */
export const ToolInspectOpenContext = createContext<(() => void) | null>(null);

/**
 * 全文渲染模式:详情面板置 true,工具体各截断上限(diff 行数/输出长度/max-height)
 * 放开。消息流内保持 false,卡片依旧紧凑。
 */
export const ToolBodyFullContext = createContext<boolean>(false);

