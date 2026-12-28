import type { BrowserHandoffResumeWhen } from "@openclaude/protocol/browser";
import { createContext, useContext } from "react";
import type { ToolLike } from "../../components/tool/format";
import type { ChatMessage } from "./model";
import type { WorkbenchProjection } from "./workbenchProjection";

export {
  dispatchWorkbenchProjection,
  formatTableAsTsv,
  getSessionWorkbenchContentState,
  hasSessionWorkbenchContent,
  publishSessionWorkbenchEmpty,
  publishSessionWorkbenchMessages,
  publishSessionWorkbenchProjection,
  resetSessionWorkbenchContentStore,
  subscribeSessionWorkbenchContent,
  subscribeWorkbenchProjection,
  summarizeSessionWorkbenchContent,
  type SessionWorkbenchSummary,
  type WorkbenchCodeProjection,
  type WorkbenchProjection,
  type WorkbenchProjectionInput,
  type WorkbenchTableProjection,
} from "./workbenchProjection";

/** 右栏顶栏主分区（OCV5-844:「过程」降级为按需下钻的单步全文视图，不再作为顶栏常驻 Tab）。 */
export type PrimaryPaneTab = "outputs" | "plan" | "browser";

export type PaneTab = PrimaryPaneTab | "steps";

export type TargetOutputRequest = {
  path?: string;
  title?: string;
  manifestSrc?: string;
  previewUrl?: string;
  nonce: number;
};

/**
 * 从聊天流里的 `browser_handoff` 卡片一键打开实时云端浏览器并接管的意图参数。
 */
export type LiveBrowserHandoffRequest = {
  takeover?: boolean;
  expand?: boolean;
  url?: string;
  continuePrompt?: string;
  handoffId?: string;
  resumeWhen?: BrowserHandoffResumeWhen;
};

/**
 * 从面板外打开 / 定位面板的请求(工具卡入口、过程摘要上的「改动 N 个文件」、顶栏开关、
 * 对话文件卡/科研报告「工作台预览」)。
 * nonce 每次请求都换:同一条消息连点两次也会重新定位并把焦点移进面板。
 * tab 缺省 = 只开面板(停在上次的分区)。
 */
export type PaneRequest = {
  /**
   * "changes" 是 r1 的改动页:改动并进了产出页,旧入口 / 旧记忆按产出处理。
   * "steps" 仅配合具体 message 触发按需单步全文下钻；无 message 时回落到产出页。
   */
  tab?: PaneTab | "changes";
  /** steps / browser:要打开的那一步;outputs:这一轮里的任意一行(定位到它所在的那一轮)。 */
  message?: ToolLike | null;
  /** browser_handoff 卡片发起的实时接管/放大意图。 */
  liveBrowser?: LiveBrowserHandoffRequest;
  nonce: number;
  /** 发起请求时的会话;App 只把属于当前会话的请求交给面板(切会话后旧请求作废)。 */
  sessionId?: string | null;
  /** 定位打开的具体交付物路径(与 src/lib/workbenchOpen.ts 对齐)。 */
  targetPath?: string;
  /** 目标交付物的展示标题兜底。 */
  targetTitle?: string;
  /** 科研报告的引用接地 EvidenceManifest sidecar 路径/URL。 */
  manifestSrc?: string;
  /** 兜底预览 URL（如签名预览链接）。 */
  previewUrl?: string;
  /** 从对话代码块/宽表格一键投射到工作台的临时预览内容（与产出/浏览器/计划和平共存）。 */
  projection?: WorkbenchProjection | null;
};

/** 供 LiveBrowserStage 在不修改 BrowserView 签名的情况下读取 InspectorPanel 透传的停回合回调。 */
export const InspectorStopTurnContext = createContext<(() => void) | undefined>(undefined);

export function useInspectorStopTurn(): (() => void) | undefined {
  return useContext(InspectorStopTurnContext);
}

/** 会话级云端浏览器人工接管完成事件（严格按 sessionId + handoffId 精准同步对话内 BrowserHandoffBlock 卡片）。 */
export interface LiveBrowserHandbackEvent {
  sessionId: string | null;
  handoffId: string;
  agentId?: string;
  autoSent?: boolean;
  /** False when the user exited takeover without finishing ("仅交还"), true/undefined when completed ("交还并继续"). */
  completed?: boolean;
  ts: number;
}

/** 会话级云端浏览器人工接管打开阶段（严格按 sessionId + handoffId 隔离，与 handback 共用订阅通道）。 */
export type LiveBrowserHandoffPhase = "opening" | "active" | "blocked" | "error";

export interface LiveBrowserHandoffPhaseEvent {
  sessionId: string | null;
  handoffId: string;
  phase: LiveBrowserHandoffPhase;
  reason?: string;
  ts: number;
}

const MAX_LIVE_BROWSER_SYNC_ENTRIES = 64;
const liveBrowserHandbacks = new Map<string, LiveBrowserHandbackEvent>();
const liveBrowserHandoffPhases = new Map<string, LiveBrowserHandoffPhaseEvent>();
let liveBrowserHandbackVersion = 0;
const liveBrowserHandbackListeners = new Set<() => void>();

export interface LiveBrowserHandbackRequest {
  sessionId: string | null;
  handoffId: string;
  continueMessage?: string;
}

export interface LiveBrowserHandbackResult {
  handled: boolean;
  /** True when another active takeover owns the browser so this card must neither release nor auto-send. */
  blocked?: boolean;
  /** True when lease release failed so the caller must NOT send continue and should let the user retry. */
  failed?: boolean;
}

type LiveBrowserHandbackHandler = (
  req: LiveBrowserHandbackRequest,
) => Promise<LiveBrowserHandbackResult> | LiveBrowserHandbackResult;

const liveBrowserHandbackHandlers = new Set<LiveBrowserHandbackHandler>();

function handbackScopeKey(sessionId: string | null | undefined, handoffId: string): string {
  return `${sessionId ?? ""}::${handoffId}`;
}

function setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_LIVE_BROWSER_SYNC_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function emitLiveBrowserSync(): void {
  liveBrowserHandbackVersion += 1;
  for (const listener of liveBrowserHandbackListeners) {
    listener();
  }
}

export function notifyLiveBrowserHandback(
  evt: Omit<LiveBrowserHandbackEvent, "ts" | "sessionId" | "handoffId"> & {
    sessionId?: string | null;
    handoffId?: string | null;
  },
): void {
  if (!evt.handoffId) return;
  const sessionId = evt.sessionId ?? null;
  const key = handbackScopeKey(sessionId, evt.handoffId);
  liveBrowserHandoffPhases.delete(key);
  setBoundedMapEntry(liveBrowserHandbacks, key, {
    sessionId,
    handoffId: evt.handoffId,
    agentId: evt.agentId,
    autoSent: evt.autoSent,
    completed: evt.completed,
    ts: Date.now(),
  });
  emitLiveBrowserSync();
}

export function notifyLiveBrowserHandoffPhase(
  evt: Omit<LiveBrowserHandoffPhaseEvent, "ts" | "sessionId" | "handoffId"> & {
    sessionId?: string | null;
    handoffId?: string | null;
  },
): void {
  if (!evt.handoffId) return;
  const sessionId = evt.sessionId ?? null;
  const key = handbackScopeKey(sessionId, evt.handoffId);
  if (evt.phase === "opening") liveBrowserHandbacks.delete(key);
  setBoundedMapEntry(liveBrowserHandoffPhases, key, {
    sessionId,
    handoffId: evt.handoffId,
    phase: evt.phase,
    reason: evt.reason,
    ts: Date.now(),
  });
  emitLiveBrowserSync();
}

export function registerLiveBrowserHandbackHandler(
  handler: LiveBrowserHandbackHandler,
): () => void {
  liveBrowserHandbackHandlers.add(handler);
  return () => {
    liveBrowserHandbackHandlers.delete(handler);
  };
}

export function hasLiveBrowserHandbackHandler(): boolean {
  return liveBrowserHandbackHandlers.size > 0;
}

export async function requestLiveBrowserHandback(
  req: Omit<LiveBrowserHandbackRequest, "sessionId"> & { sessionId?: string | null },
): Promise<LiveBrowserHandbackResult> {
  const normalized: LiveBrowserHandbackRequest = {
    sessionId: req.sessionId ?? null,
    handoffId: req.handoffId,
    continueMessage: req.continueMessage,
  };
  for (const handler of [...liveBrowserHandbackHandlers]) {
    const res = await handler(normalized);
    if (res.handled || res.blocked || res.failed) return res;
  }
  return { handled: false };
}

export function subscribeLiveBrowserHandback(listener: () => void): () => void {
  liveBrowserHandbackListeners.add(listener);
  return () => {
    liveBrowserHandbackListeners.delete(listener);
  };
}

export function getLiveBrowserHandbackVersion(): number {
  return liveBrowserHandbackVersion;
}

export function getLiveBrowserHandbackFor(
  sessionId: string | null | undefined,
  handoffId: string | null | undefined,
): LiveBrowserHandbackEvent | null {
  if (!handoffId) return null;
  return liveBrowserHandbacks.get(handbackScopeKey(sessionId, handoffId)) ?? null;
}

export function getLiveBrowserHandoffPhaseFor(
  sessionId: string | null | undefined,
  handoffId: string | null | undefined,
): LiveBrowserHandoffPhaseEvent | null {
  if (!handoffId) return null;
  return liveBrowserHandoffPhases.get(handbackScopeKey(sessionId, handoffId)) ?? null;
}

/**
 * 大记录(>1 MiB)在历史里只是定位桩(`_payloadDeferred`),正文按需取。面板复用聊天区同一套
 * 取数(App 的 cardCallbacks:页面内缓存 + 校验),不另起请求通道。
 */
export type DeferredPayloadLoader = {
  peek?: (
    tapeId: string,
    recordOrdinal: number,
    expected: { recordId: string; role: string; contentSha256?: string },
  ) => ChatMessage[] | null;
  fetch?: (
    tapeId: string,
    recordOrdinal: number,
    expected: { recordId: string; role: string; contentSha256?: string },
    signal?: AbortSignal,
  ) => Promise<ChatMessage[] | null>;
};

/** 只把属于当前会话的请求交给面板:请求在切会话前发出、面板在切会话后挂载时,旧请求作废。 */
export function paneRequestForSession(request: PaneRequest | null, sessionId: string | null | undefined): PaneRequest | null {
  return request && (request.sessionId ?? null) === (sessionId ?? null) ? request : null;
}

export const PANE_TAB_STORAGE_KEY = "oc_v5_detail_pane_tab";
export const PANE_OPEN_STORAGE_KEY = "oc_v5_detail_pane_open";

/** 宽屏内联面板的宽度范围与记忆键(useResizableWidth;把手在面板左缘)。 */
export const DETAIL_PANE_WIDTH = {
  storageKey: "oc_v5_detail_pane_width",
  defaultWidth: 440,
  min: 320,
  max: 1120,
  edge: "left",
} as const;

const MIN_MAIN_CHAT_WIDTH = 420;
const MAX_VIEWPORT_RATIO = 0.62;
const SIDEBAR_RESIZE_HANDLE_SELECTOR = '[data-testid="sidebar-resize-handle"]';

/**
 * 动态读取当前桌面左侧栏实际占用宽度（折叠或移动端未挂载时返回 0），
 * 消除 268px 硬编码，避免侧栏拉宽时挤压主对话或折叠后白白浪费空间。
 */
export function measureDesktopSidebarWidth(): number {
  if (typeof document === "undefined") return 0;
  const handle = document.querySelector<HTMLElement>(SIDEBAR_RESIZE_HANDLE_SELECTOR);
  const aside = handle?.closest("aside");
  if (!aside) return 0;
  const rectWidth = aside.getBoundingClientRect().width;
  if (Number.isFinite(rectWidth) && rectWidth > 0) return Math.round(rectWidth);
  const inlineWidth = Number.parseFloat(aside.style.width);
  if (Number.isFinite(inlineWidth) && inlineWidth > 0) return Math.round(inlineWidth);
  const ariaVal = Number(handle?.getAttribute("aria-valuenow"));
  if (Number.isFinite(ariaVal) && ariaVal > 0) return Math.round(ariaVal);
  return 0;
}

/**
 * 按当前视口与真实侧栏宽度动态计算右侧 Workbench 最大允许宽度：
 *  - 大屏（1920px+）可放宽至 62vw（最高 DETAIL_PANE_WIDTH.max = 1120px），方便看宽表 / PDF / Diff；
 *  - 1100–1280px 窄宽屏严格为中间主对话保底 420px，防止三栏互相挤压；
 *  - 侧栏折叠时传入 0，完全释放被侧栏占用的宽度；侧栏拉宽时相应收敛上限。
 */
export function computeDynamicPaneMaxWidth(
  viewportWidth: number,
  sidebarWidth = 0,
): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return 720;
  const effectiveSidebar = Number.isFinite(sidebarWidth) ? Math.max(0, sidebarWidth) : 0;
  const ratioCap = Math.floor(viewportWidth * MAX_VIEWPORT_RATIO);
  const remainCap = Math.floor(viewportWidth - effectiveSidebar - MIN_MAIN_CHAT_WIDTH);
  return Math.max(DETAIL_PANE_WIDTH.min, Math.min(DETAIL_PANE_WIDTH.max, ratioCap, remainCap));
}

/** 宽屏面板是否展开(用户偏好,跨会话、跨刷新)。读不到存储 → 收起(与改版前一致)。 */
export function readDetailPaneOpen(): boolean {
  try {
    return localStorage.getItem(PANE_OPEN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeDetailPaneOpen(open: boolean): void {
  try {
    localStorage.setItem(PANE_OPEN_STORAGE_KEY, open ? "1" : "0");
  } catch {
    /* private mode / quota */
  }
}
