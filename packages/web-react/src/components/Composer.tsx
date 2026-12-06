import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_UPLOAD_FILE_BYTES, MAX_UPLOAD_TOTAL_BYTES, attachmentTotalLimitMessage, uploadFailureCanContinue, uploadFileLimitMessage } from "@openclaude/protocol/browser";
import type { MessageReplyQuote, RoundtableHandoffPayload } from "@openclaude/protocol/browser";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import {
  ArrowUp,
  Check,
  Loader2,
  Mic,
  Paperclip,
  Square,
  X,
} from "lucide-react";
import {
  lazy,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import type { VoiceState } from "../hooks/useVoiceInput";
import { useComposerDraft } from "../hooks/useComposerDraft";
import { useOptionalAuth } from "../hooks/useProjectScope";
import type { Agent } from "../lib/agents";
import { apiErrorMessage } from "../lib/api";
import { appUpdate } from "../lib/appUpdate";
import { BRAND } from "../lib/brand";
import { clearDraft, readDraft, draftExceedsStorage } from "../lib/composerDraft";
import type { ExpertTeamPreset } from "../lib/expertCatalog";
import { completionFor, type InputPrediction } from "../lib/inputCompletion";
import { findStarterPlaceholderRange } from "../lib/starterPlaceholder";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import { useImageEditActions } from "./chat/imageEditActions";
import { visibleGoalOf, type GoalSaveResult, type GoalSetInput } from "../lib/goalPresentation";
import { LazyBoundary } from "./ChunkErrorBoundary";
import type { MediaRef } from "../lib/chat/frames";
import type { SessionContextPressureState } from "../lib/chat/model";
import type { RepoSelection, SkillSummary } from "../lib/types";
import { cn } from "../lib/utils";
import type { ComposerGoalCardMode } from "./composer/ComposerGoalCard";
import type { filterComposerSkills as FilterComposerSkillsFn } from "./composer/composerSkillsHelper";
import {
  ComposerPlusMenu,
  formatPluginKindLabel,
  type ComposerActivePluginSummary,
  type ComposerAuthInput,
  type ComposerLibraryFileRef,
  type ComposerRecentSession,
  type ComposerSkillRef,
} from "./ComposerPlusMenu";
import { ComposerStatusStrip } from "./chat/ComposerSteeringBars";
import { ComposerTrayBar } from "./chat/ComposerTrayBar";
import {
  COMPOSER_TRAY_PRIORITY,
  resolveComposerTrayItems,
  type ComposerTrayItem,
} from "./chat/composerTray";
import {
  availableSlashCommands,
  clipboardFiles,
  finiteAttachmentBytes,
  isImeComposing,
  isVoiceRecordingSupported,
  mediaKindOf,
  tryRunLocalComposerSlashCommand,
} from "./chat/composerSteeringHelper";
const RepoPill = lazy(() => import("./github/RepoPill").then((m) => ({ default: m.RepoPill })));
import { IconButton, useToast } from "./ui";
import { ExpertAvatar } from "./ui/ExpertAvatar";
import { SolarIcon } from "./ui/SolarIcons";

export type ComposerActiveExpert = {
  slug: string;
  name: string;
  avatarUrl?: string | null;
  avatarEmoji?: string | null;
  isTeam?: boolean;
};

export const WEBSITE_MODE_PLACEHOLDER = "描述你想构建的网站，功能、风格或参考…";
export const GOAL_DRAFT_PLACEHOLDER = "描述这次会话要持续推进的目标，发送即生效…";
const INLINE_GOAL_SLASH_RE = /^\/goal\s+([\s\S]+)$/i;
const MAX_GOAL_OBJECTIVE_CHARS = 8000;
const isNewDraftKey = (key: string | undefined) =>
  key === "new" || (typeof key === "string" && key.endsWith(":new"));

const composerActionsBarClass = (hasModelSlot: boolean) =>
  cn(
    "ml-auto flex max-w-full items-center justify-end gap-1 sm:gap-1.5",
    hasModelSlot ? "min-w-0 flex-1" : "shrink-0",
  );

/** 触屏端使用透明伪元素扩充命中热区至 44×44px，保持底栏圆按钮视觉紧凑（36px）与模型胶囊同高且单行不折行。 */
const COMPOSER_TOUCH_HIT_SLOP_CLASS =
  "relative [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-1 [@media(hover:none)]:before:content-['']";

const CIRCLE_TOOL_BTN_CLASS = cn(
  "oc-btn-tactile oc-spring-press inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted outline-none hover:border-border-strong hover:bg-hover hover:text-fg active:bg-active focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-9 [&_svg]:shrink-0",
  COMPOSER_TOUCH_HIT_SLOP_CLASS,
);

// Captured by one upload, not keyed by the reusable "new" draft name. Promotion
// moves this exact attachment's owner without redirecting future new drafts.
type AttachOwner = { key: string | undefined; epoch: number };
export type Attach = {
  id: string;
  name: string;
  size: number;
  kind: MediaRef["kind"];
  status: "uploading" | "done" | "error";
  media?: MediaRef;
  error?: string;
  /** 图片本地预览 URL（createObjectURL，选中即生成；移除/发送/卸载时 revoke 防泄漏）。 */
  previewUrl?: string;
  /** 原始 File 对象：上传失败后仍持有，供「重试」原地重传（不必删 chip 重选文件）。 */
  file?: File;
  /** 分片上传已发送字节，用于进度。 */
  sentBytes?: number;
};

const MAX_ATTACH = MAX_ATTACHMENTS_PER_MESSAGE;

const NoPrediction: typeof import("./ComposerPrediction").default = () => null;
const ComposerGoalCard = lazy(() =>
  import("./composer/ComposerGoalCard").then((module) => ({ default: module.ComposerGoalCard })),
);
const AttachChip = lazy(() => import("./ComposerAttachChip").then((module) => ({ default: module.AttachChip })));
const ComposerPrediction = lazy(() => import("./ComposerPrediction").catch(() => ({ default: NoPrediction })));
const ComposerImageLightbox = lazy(() => import("./ComposerImageLightbox"));
const ComposerVoiceController = lazy(() => import("./ComposerVoiceController"));

// 已经盖进输入框的预填(按对象认,跨卸载重挂保留;见预填 effect)。
export type ComposerPrefill = {
  text: string;
  nonce: number;
  mode?: "replace" | "append";
  selectPlaceholder?: boolean;
  libraryFiles?: ComposerLibraryFileRef[];
  roundtableHandoff?: RoundtableHandoffPayload;
};
const appliedPrefills = new WeakSet<ComposerPrefill>();

type OwnedAttach = Attach & { owner: AttachOwner };
const attachmentCache = new Map<string, OwnedAttach[]>();
let attachEpoch = 0;
let nextAttachId = 0;

/** Same-session identity promotion only. Ordinary session/account switches must not call this. */
export function moveComposerAttachments(from: string, to: string): void {
  if (!from || !to || from === to) return;
  const moving = attachmentCache.get(from) ?? [];
  const dest = attachmentCache.get(to) ?? [];
  for (const item of moving) item.owner.key = to;
  attachmentCache.set(to, dest.length ? [...dest, ...moving] : moving);
  attachmentCache.delete(from);
}

export function resetComposerAttachmentCache(): void {
  for (const items of attachmentCache.values()) {
    for (const a of items) {
      if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    }
  }
  attachmentCache.clear();
  attachEpoch += 1;
}

/** 时间假进度的预期时长;超过后不再假装「快好了」,切成不确定态(C-09)。 */
export const ENV_PREP_EXPECTED_MS = 20_000;
/** 语音错误提示的常驻时长(C-19):3s 来不及读完,改 6s 且下一次点麦克风即清除。 */
export const VOICE_MSG_TTL_MS = 6_000;

function EnvironmentPrepBar() {
  const [pct, setPct] = useState(8);
  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    const started = Date.now();
    const id = window.setInterval(() => {
      const elapsed = Date.now() - started;
      const next = Math.min(100, 8 + (elapsed / ENV_PREP_EXPECTED_MS) * 92);
      setPct(next);
      if (elapsed >= ENV_PREP_EXPECTED_MS) {
        // 冷启超过预期:进度条停在 100% 却写着「约 20 秒」是失真信号,改为不确定态脉动 + 诚实文案。
        setOverdue(true);
        window.clearInterval(id);
      }
    }, 200);
    return () => window.clearInterval(id);
  }, []);
  return (
    <div
      className="px-4 pt-3"
      data-testid="composer-env-prep"
      data-overdue={overdue ? "true" : "false"}
      role="status"
      aria-live="polite"
    >
      <div className="mb-1.5 text-meta text-muted">
        {overdue ? "仍在准备环境，请稍候…" : "环境准备中，约 20 秒"}
      </div>
      <div className="oc-surface-recessed h-1.5 overflow-hidden rounded-full" aria-hidden>
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-200",
            overdue ? "oc-indeterminate-bar" : "oc-progress-fill bg-accent",
          )}
          style={{ width: overdue ? "100%" : `${pct}%` }}
        />
      </div>
    </div>
  );
}

/** 蜂群模式紧凑单行占位文案（375–390px 手机不折出孤立省略号）。 */
export const SWARM_PLACEHOLDER = "输入蜂群协作任务，或用 /swarm 编排…";

export function Composer({
  onSend,
  busy,
  stopping,
  onStop,
  disabled,
  banner,
  placeholder,
  onUpload,
  getVoiceToken,
  prefill,
  repoSelection,
  onOpenRepo,
  goal,
  onSetGoal,
  onGoalAction,
  replyTo,
  onCancelReply,
  environmentPreparing,
  sendKey = "enter",
  fontSize = "default",
  lastUserText,
  draftKey,
  goalIntentRequest,
  onConsumeGoalIntent,
  trayItems,
  projectSlot,
  modelSlot,
  prediction, onQuickAskCommand,
  swarmSupported = false,
  swarmMode = false,
  onToggleSwarmMode,
  contextPressure,
  contextCompactBusy = false,
  hasActiveSession = false,
  onCompactCommand,
  onOpenContextHealth,
  onStartNewSession,
  recentSessions,
  auth,
  websiteMode,
  onToggleWebsiteMode,
  activeExpert,
  onClickExpertPill,
  onClearExpert,
  activePlugins,
  onOpenPluginsManage,
  knownAgents,
  currentAgentId,
  activeExpertTeamId,
  onSelectExpert,
  onSelectExpertTeam,
  onOpenExperts,
  onOpenPluginAuth,
}: {
  /** 发送：当前正文 + 可选已上传媒体 + 可选精确引用快照 + 可选物化目标会话 + 可选圆桌决议转交元数据。 */
  onSend: (
    text: string,
    media?: MediaRef[],
    replyTo?: MessageReplyQuote,
    target?: { sessionId: string; projectId?: string | null },
    roundtableHandoff?: RoundtableHandoffPayload,
  ) => unknown;
  busy?: boolean;
  /** The same send/stop control is settling an acknowledged Stop. */
  stopping?: boolean;
  onStop?: () => void;
  disabled?: boolean;
  /** 状态横幅插槽(渲染在输入框上方,Composer 根容器内)。移动端软键盘压缩视口时,
   *  外部流式布局里的横幅会被顶出可视区;挪进 Composer 让它钉在输入框旁始终可见。 */
  banner?: ReactNode;
  placeholder?: string;
  /** 上传单文件 → MediaRef（demo / 未登录省略 → 附件入口禁用）。 */
  onUpload?: (file: File, onProgress?: (sent: number, total: number) => void) => Promise<MediaRef>;
  /** 语音输入取 token（demo / 未登录省略 → 麦克风禁用）。 */
  getVoiceToken?: () => string | null;
  /** 外部预填(如「在对话中创建」模板或「引用到主线」):nonce 变化即触发；mode="append" 时追加而不覆盖现有草稿。 */
  prefill?: ComposerPrefill | null;
  /** 当前会话的 GitHub 仓库绑定（省略 onOpenRepo 则不渲染底部仓库入口，如 demo）。 */
  repoSelection?: RepoSelection | null;
  /** 打开 GitHub 仓库绑定 modal（入口在底部左侧）。 */
  onOpenRepo?: () => void;
  /** 当前会话目标快照（驱动「+」菜单角标与上方常驻目标卡片；省略 onSetGoal/onGoalAction 则不渲染目标入口，如 demo）。 */
  goal?: GoalStateSnapshot | null;
  /** 设定/更新会话目标。 */
  onSetGoal?: (input: GoalSetInput) => Promise<GoalSaveResult | void>;
  /** 目标状态流转（暂停/继续/完成/清除）。 */
  onGoalAction?: (action: "pause" | "resume" | "complete" | "clear") => Promise<void>;
  /** 当前会话 Composer 正在引用的精确消息快照。 */
  replyTo?: MessageReplyQuote | null;
  /** 取消当前引用，不影响已输入正文和附件。 */
  onCancelReply?: () => void;
  /** 容器冷启/未就绪：输入区展示「环境准备中，约 20 秒」进度条，避免静默等待。 */
  environmentPreparing?: boolean;
  /** 发送快捷键：enter = Enter 发送（⌘+Enter 保持发送）；mod-enter = ⌘/Ctrl+Enter 发送。 */
  sendKey?: "enter" | "mod-enter";
  /** 输入框字号。large 时 17.5px。 */
  fontSize?: "default" | "large";
  /** 时间线最后一条用户正文；空输入框按 ↑ 填入。 */
  lastUserText?: string;
  /** 会话级草稿键；切换时只还原该会话自己的草稿。 */
  draftKey?: string;
  /** 外部一次性请求触发目标输入标签或展开卡片编辑：消费后回调 onConsumeGoalIntent 清零。 */
  goalIntentRequest?: number;
  /** 消费 goalIntentRequest 后立即通知外层归零，避免跨视图重挂载误重放。 */
  onConsumeGoalIntent?: () => void;
  /** 外部各功能模块声明的输入框上方托盘条目（与 Composer 内置条目按 id 合并、按 priority 排序；全空时托盘隐藏）。 */
  trayItems?: readonly (ComposerTrayItem | null | undefined | false)[];
  /** 项目标识(ComposerProjectPill)。统一进入输入舱上方通用托盘。 */
  projectSlot?: ReactNode;
  /** 模型选择器插槽（OCV5-872：渲染在输入坞底栏右侧、语音与发送按钮左侧）。 */
  modelSlot?: ReactNode;
  /** 输入预测(lib/inputCompletion):空输入框显示 next(直接点发送就发出),输入中按 candidates 补全;Tab / → 填入。
   *  省略或 null = 关闭(设置里关掉、demo)。onQuickAskCommand 拦截 `/btw`、`/ask` 到同屏快问小窗。 */
  prediction?: InputPrediction | null;
  onQuickAskCommand?: (question: string) => void;
  /** Antigravity native swarm mode state (bottom model selector renders the active badge/switch). */
  swarmSupported?: boolean;
  swarmMode?: boolean;
  onToggleSwarmMode?: () => void;
  /** OCV5-840: 实时上下文窗口水位与治理入口（零重依赖，点击按需加载 ContextHealthPopover）。 */
  contextPressure?: SessionContextPressureState | null;
  contextCompactBusy?: boolean;
  hasActiveSession?: boolean;
  onCompactCommand?: (instructions?: string) => void;
  onOpenContextHealth?: () => void;
  onStartNewSession?: () => void;
  /** 最近会话列表，供「+」菜单「最近的任务」引用。 */
  recentSessions?: ComposerRecentSession[];
  /** 可选认证凭证/请求头，未传时自动读取 ProjectScope 的 AuthSession。 */
  auth?: ComposerAuthInput;
  /** 可选受控网站构建模式；省略时由输入舱内部自管开关态。 */
  websiteMode?: boolean;
  onToggleWebsiteMode?: () => void;
  /** OCV5-1040: 当前激活的非默认专家或专家团，在输入卡左上方渲染圆润专家药丸（参考图 6）。 */
  activeExpert?: ComposerActiveExpert | null;
  /** 点击专家药丸主体（打开专家选择器或跳转专家页切换）。 */
  onClickExpertPill?: () => void;
  /** 点击专家药丸 `×`（立即切回默认全能助手并清除专家团状态）。 */
  onClearExpert?: () => void;
  /** 当前已启用的插件 / Remote MCP / 连接器摘要（透传至「+」菜单「使用插件」二级面板）。 */
  activePlugins?: readonly ComposerActivePluginSummary[];
  /** 前往插件中心管理或安装更多插件。 */
  onOpenPluginsManage?: () => void;
  /** 已加载的专家列表，供「+」菜单「使用专家」二级面板首帧展示。 */
  knownAgents?: readonly Agent[];
  /** 当前会话激活的专家 id。 */
  currentAgentId?: string;
  /** 当前会话激活的专家团 id。 */
  activeExpertTeamId?: string | null;
  /** 在「+」菜单「使用专家」选择专家后原地切换当前会话专家。 */
  onSelectExpert?: (agent: Agent) => void;
  /** 在「+」菜单「使用专家」选择专家团后原地切换当前会话专家团。 */
  onSelectExpertTeam?: (team: ExpertTeamPreset, leadAgent?: Agent) => void;
  /** 前往专家广场发现更多专家。 */
  onOpenExperts?: () => void;
  /** 未就绪专家引导前往插件授权页。 */
  onOpenPluginAuth?: (agent: Agent) => void;
}) {
  // 图片编辑入口收口到 ImageEditActionsContext 单一权威(与聊天内图同源门控),
  // 不再经 App→Composer prop 平行下传 onAnnotateImage/reason(消除并行机制)。
  const { annotate, annotateUnavailableReason } = useImageEditActions();
  const contextAuth = useOptionalAuth();
  const effectiveAuth = auth ?? contextAuth;
  const [internalWebsiteMode, setInternalWebsiteMode] = useState(false);
  const effectiveWebsiteMode = websiteMode ?? internalWebsiteMode;
  const handleToggleWebsiteMode = useCallback(() => {
    if (onToggleWebsiteMode) onToggleWebsiteMode();
    else setInternalWebsiteMode((v) => !v);
  }, [onToggleWebsiteMode]);
  const [selectedSkills, setSelectedSkills] = useState<ComposerSkillRef[]>([]);
  const [selectedPlugins, setSelectedPlugins] = useState<ComposerActivePluginSummary[]>([]);
  const [selectedTasks, setSelectedTasks] = useState<ComposerRecentSession[]>([]);
  const [selectedLibraryFiles, setSelectedLibraryFiles] = useState<ComposerLibraryFileRef[]>([]);
  const [roundtableHandoff, setRoundtableHandoff] = useState<RoundtableHandoffPayload | null>(null);
  const selectedSkillNames = useMemo(() => new Set(selectedSkills.map((s) => s.name)), [selectedSkills]);
  const selectedPluginIds = useMemo(() => new Set(selectedPlugins.map((p) => p.id)), [selectedPlugins]);
  const selectedTaskIds = useMemo(() => new Set(selectedTasks.map((t) => t.id)), [selectedTasks]);
  const selectedLibraryIds = useMemo(() => new Set(selectedLibraryFiles.map((f) => f.id)), [selectedLibraryFiles]);
  const toggleSelectedSkill = useCallback((skill: ComposerSkillRef) => {
    setSelectedSkills((prev) =>
      prev.some((s) => s.name === skill.name)
        ? prev.filter((s) => s.name !== skill.name)
        : [...prev, skill],
    );
  }, []);
  const toggleSelectedPlugin = useCallback((plugin: ComposerActivePluginSummary) => {
    setSelectedPlugins((prev) =>
      prev.some((p) => p.id === plugin.id)
        ? prev.filter((p) => p.id !== plugin.id)
        : [...prev, plugin],
    );
  }, []);
  const addSelectedSkill = useCallback((skill: ComposerSkillRef) => {
    setSelectedSkills((prev) =>
      prev.some((s) => s.name === skill.name)
        ? prev.map((s) => (s.name === skill.name ? { ...s, ...skill } : s))
        : [...prev, skill],
    );
  }, []);
  const toggleSelectedTask = useCallback((sess: ComposerRecentSession) => {
    setSelectedTasks((prev) =>
      prev.some((t) => t.id === sess.id)
        ? prev.filter((t) => t.id !== sess.id)
        : [...prev, sess],
    );
  }, []);
  const toggleSelectedLibraryFile = useCallback((file: ComposerLibraryFileRef) => {
    setSelectedLibraryFiles((prev) =>
      prev.some((f) => f.id === file.id)
        ? prev.filter((f) => f.id !== file.id)
        : [...prev, file],
    );
  }, []);
  const [value, setValue] = useComposerDraft(draftKey);
  // 指针类型:粗指针(触屏/移动)下 Enter=换行(否则打不出多段消息),发送交给按钮;
  // 细指针(桌面鼠标)下 Enter=发送。指针类型运行期几乎不变,挂载读一次即可;
  // matchMedia 缺省(jsdom/SSR)回退细指针,保持桌面「Enter 发送」既有行为与测试稳定。
  const [coarsePointer] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: coarse)").matches,
  );
  const [attach, setAttach] = useState<{ key: string | undefined; items: OwnedAttach[] }>(() => ({
    key: draftKey,
    items: draftKey ? (attachmentCache.get(draftKey) ?? []) : [],
  }));
  const attachEpochRef = useRef(attachEpoch);
  const draftOwnerSettled = attach.key === draftKey && attachEpochRef.current === attachEpoch;
  if (!draftOwnerSettled) {
    const cacheWasReset = attachEpochRef.current !== attachEpoch;
    // Every mutation already updates the cache. Re-saving old React state here
    // would resurrect the old name after an explicit identity promotion.
    attachEpochRef.current = attachEpoch;
    const items = draftKey && !cacheWasReset ? (attachmentCache.get(draftKey) ?? []) : [];
    setAttach({ key: draftKey, items });
  }
  const attachments = attach.items;
  // 附件件数的同步镜像(C-22):onFiles 若读渲染闭包里的 attachments.length,同一帧内连续两次拖放
  // 会用同一个旧值算 room,合计可超 MAX_ATTACH(后端才拒)。每次渲染回写真值,onFiles 内就地累加。
  const attachCountRef = useRef(attachments.length);
  attachCountRef.current = attachments.length;
  const attachBytesRef = useRef(0);
  attachBytesRef.current = attachments.reduce((sum, item) => sum + finiteAttachmentBytes(item.size), 0);
  const [totalLimitNotice, setTotalLimitNotice] = useState<string | null>(null);
  const selectionOverTotal = attachBytesRef.current > MAX_UPLOAD_TOTAL_BYTES;
  const totalLimitMessage = selectionOverTotal
    ? attachmentTotalLimitMessage(attachBytesRef.current)
    : totalLimitNotice;
  const setAttachments = (next: SetStateAction<OwnedAttach[]>) => {
    setAttach((curr) => {
      const items = typeof next === "function" ? next(curr.items) : next;
      if (curr.key) attachmentCache.set(curr.key, items);
      return items === curr.items ? curr : { ...curr, items };
    });
  };
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const canGoal = !!onSetGoal && !!onGoalAction;
  const visibleGoal = visibleGoalOf(goal);
  const [goalDraftArmed, setGoalDraftArmed] = useState(false);
  const [goalCardMode, setGoalCardMode] = useState<ComposerGoalCardMode>("collapsed");
  const [goalEditFocusNonce, setGoalEditFocusNonce] = useState(0);
  const goalDraftActive = Boolean(goalDraftArmed && canGoal && !visibleGoal);

  const triggerGoalIntent = useCallback(() => {
    if (!canGoal || disabled) return;
    if (visibleGoal) {
      setGoalDraftArmed(false);
      setGoalCardMode("edit");
      setGoalEditFocusNonce((n) => n + 1);
      return;
    }
    setGoalDraftArmed(true);
    requestAnimationFrame(() => ref.current?.focus());
  }, [canGoal, disabled, visibleGoal]);

  const lastGoalIntentRef = useRef(0);
  useEffect(() => {
    const req = goalIntentRequest ?? 0;
    if (req <= 0) {
      lastGoalIntentRef.current = 0;
      return;
    }
    if (req === lastGoalIntentRef.current) return;
    lastGoalIntentRef.current = req;
    triggerGoalIntent();
    onConsumeGoalIntent?.();
  }, [goalIntentRequest, onConsumeGoalIntent, triggerGoalIntent]);

  useEffect(() => {
    if (visibleGoal) {
      setGoalDraftArmed(false);
    } else {
      setGoalCardMode("collapsed");
    }
  }, [visibleGoal]);
  // 「+」菜单受控开合:附件项须在 onSelect 里 preventDefault 阻止 Radix 同步关菜单
  // (卸载会杀掉 label 的原生激活,见附件项注释),菜单关闭改由我们在宏任务里手动触发。
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const toast = useToast();
  const [voiceMsg, setVoiceMsg] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  // 附件 file input 的稳定 id：供工具条回形针 <label htmlFor> 原生激活。
  const fileInputId = useId();
  // 已创建的 object URL 集合：卸载时统一 revoke（state 闭包在 cleanup 里是 stale，靠 ref 兜底）。
  const objectUrlsRef = useRef<Set<string>>(new Set());

  // 输入预测(OCV5-375):浅色字叠在正文后面,不进 value。
  // 输入法组字中、光标不在末尾、生成中(整句预测属于上一条回答)时不显示;Esc 收起本条整句预测。
  // 整句预测(空输入框)直接点发送就发出去;带附件或引用时不显示,免得发送按钮的含义说不清。
  // 打字后的补全只是提示,发送只发已输入的部分。
  const [ghostShown, setGhostShown] = useState<{ rest: string; px: number } | null>(null);
  const [textareaScrollTop, setTextareaScrollTop] = useState(0);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null);
  const slashMenuId = useId();
  const predictionHintId = useId();
  const [composing, setComposing] = useState(false);
  const [caretAtEnd, setCaretAtEnd] = useState(true);
  const [dismissedPrediction, setDismissedPrediction] = useState<string | null>(null);
  const prevDraftKeyRef = useRef(draftKey);
  useEffect(() => {
    const prev = prevDraftKeyRef.current;
    if (prev === draftKey) return;
    prevDraftKeyRef.current = draftKey;
    const isDraftMaterializing =
      prev === "new" || (typeof prev === "string" && prev.endsWith(":new"));
    setTotalLimitNotice(null);
    if (!isDraftMaterializing) {
      setGoalDraftArmed(false);
      setGoalCardMode("collapsed");
      setInternalWebsiteMode(false);
      setSelectedSkills([]);
      setSelectedPlugins([]);
      setSelectedTasks([]);
      setSelectedLibraryFiles([]);
      setRoundtableHandoff(null);
    }
    setPlusMenuOpen(false);
    setPreview(null);
    setVoiceMsg(null);
    if (voiceMsgTimerRef.current !== null) {
      window.clearTimeout(voiceMsgTimerRef.current);
      voiceMsgTimerRef.current = null;
    }
    setSlashDismissedFor(null);
    setDismissedPrediction(null);
  }, [draftKey]);
  // 删字时不叠预测(OCV5-642):框里留着上一轮发过的那句时,每按一次 Backspace 补全都把删掉的尾巴
  // 用浅色字补回来,整句纹丝不动;删空后又冒出整句预测 —— 看起来就是「草稿删不掉」。
  // 最后一次编辑是删除、之后没再改过 → 不显示任何预测。
  const [deletedTo, setDeletedTo] = useState<{ key: string | undefined; value: string } | null>(null);
  const afterDelete = deletedTo !== null && deletedTo.key === draftKey && deletedTo.value === value;
  const nextPrediction = prediction?.next?.text ?? null;
  const ghostRest =
    !prediction || disabled || composing || afterDelete || goalDraftActive || (value !== "" && !caretAtEnd)
      ? null
      : value === ""
        ? !busy && attachments.length === 0 && !replyTo && nextPrediction && nextPrediction !== dismissedPrediction
          ? nextPrediction
          : null
        : completionFor(value, prediction.candidates);
  // 只有浮层真的显示出来的那句才发(浮层是懒加载的,加载失败时什么都不显示,也就不能发)。
  const sendablePrediction = value === "" && ghostRest && ghostShown?.rest === ghostRest ? ghostRest : null;
  // 值没变就不调 setState(连「返回原值」的更新也不排):浮层的报告可能落在 commit 阶段,
  // 白排的同步更新会被 React 记成嵌套更新(#185)。
  const ghostShownRef = useRef(ghostShown);
  const onPredictionShown = useCallback((rest: string, px: number) => {
    const prev = ghostShownRef.current;
    if (prev && prev.rest === rest && prev.px === px) return;
    ghostShownRef.current = { rest, px };
    setGhostShown(ghostShownRef.current);
  }, []);
  const acceptPrediction = () => {
    if (!ghostRest) return;
    const next = value + ghostRest;
    setValue(next);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.length, next.length);
    });
  };

  // 版本握手 busy 探针:有未发送草稿/附件 → 软刷新推迟。正文草稿按 draftKey 写入
  // sessionStorage,但附件/引用仍只在内存,reload 会丢。
  const draftBusyRef = useRef(false);
  draftBusyRef.current = value.trim().length > 0 || attachments.length > 0 || !!replyTo;
  useEffect(() => appUpdate.registerBusyProbe(() => draftBusyRef.current), []);

  const makePreview = useCallback((file: File): string => {
    const u = URL.createObjectURL(file);
    objectUrlsRef.current.add(u);
    return u;
  }, []);
  const revoke = useCallback((u?: string) => {
    if (u) {
      URL.revokeObjectURL(u);
      objectUrlsRef.current.delete(u);
    }
  }, []);
  // 卸载：revoke 本实例创建且已不在模块 cache 里的 object URL（cache 跨 remount 仍有效）。
  useEffect(
    () => () => {
      const cached = new Set<string>();
      for (const items of attachmentCache.values()) {
        for (const a of items) {
          if (a.previewUrl) cached.add(a.previewUrl);
        }
      }
      for (const u of objectUrlsRef.current) {
        if (!cached.has(u)) URL.revokeObjectURL(u);
      }
      objectUrlsRef.current.clear();
    },
    [],
  );

  // 预填:nonce 变化 → 覆盖当前输入并聚焦(仅在用户显式点了「在对话中创建」时触发,
  // 不会与正常输入竞争;文本可改可删,发送权始终在用户)。
  // 用 layout effect:切会话与预填同一次点击时，预填必须在首个提交帧就盖住目标会话的旧草稿；
  // passive effect 在 React 19 下会晚于绘制，先闪一帧旧草稿(OCV5-355,composer-draft #9)。
  // 每个预填只用一次(OCV5-642):App 里的 prefill 一直不清空,输入框随视图切换(项目主页 / 任务板 ↔
  // 对话)卸载重挂时会把上次「编辑重发」等的文字再盖一遍,成了删过又回来的「上一轮草稿」。
  useLayoutEffect(() => {
    if (!prefill || appliedPrefills.has(prefill)) return;
    appliedPrefills.add(prefill);
    if (prefill.roundtableHandoff) {
      setRoundtableHandoff(prefill.roundtableHandoff);
    }
    if (prefill.libraryFiles?.length) {
      setSelectedLibraryFiles((prev) => {
        const existingIds = new Set(prev.map((f) => f.id));
        const next = [...prev];
        for (const file of prefill.libraryFiles ?? []) {
          if (!existingIds.has(file.id)) {
            existingIds.add(file.id);
            next.push(file);
          }
        }
        return next;
      });
    }
    if (prefill.mode === "append") {
      if (prefill.text) {
        setValue((cur) => (cur.trim() ? `${cur}\n\n${prefill.text}` : prefill.text));
      }
    } else if (prefill.text || !prefill.libraryFiles?.length) {
      setValue(prefill.text);
    }
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      if (prefill.selectPlaceholder && prefill.mode !== "append") {
        const range = findStarterPlaceholderRange(prefill.text);
        if (range) {
          el.setSelectionRange(range[0], range[1]);
        } else {
          const end = el.value.length;
          el.setSelectionRange(end, end);
        }
      }
    });
  }, [prefill, setValue]);

  useEffect(() => {
    if (!replyTo) return;
    requestAnimationFrame(() => ref.current?.focus());
  }, [replyTo]);

  const onVoiceText = useCallback(
    (text: string) => {
      setVoiceMsg(null);
      setValue((v) => (v.trim() ? `${v.trim()} ${text}` : text));
      // 回填后聚焦输入框
      setTimeout(() => ref.current?.focus(), 0);
    },
    [setValue],
  );
  // 语音错误此前 3s 就消失、且不走 live region,读屏听不到、肉眼也来不及读完(C-19):
  // 改为 6s 或下一次点麦克风时清除,并在底部以 role=status 播报。
  const voiceMsgTimerRef = useRef<number | null>(null);
  const onVoiceErr = useCallback((m: string) => {
    setVoiceMsg(m);
    if (voiceMsgTimerRef.current !== null) window.clearTimeout(voiceMsgTimerRef.current);
    voiceMsgTimerRef.current = window.setTimeout(() => {
      voiceMsgTimerRef.current = null;
      setVoiceMsg(null);
    }, VOICE_MSG_TTL_MS);
  }, []);
  useEffect(
    () => () => {
      if (voiceMsgTimerRef.current !== null) window.clearTimeout(voiceMsgTimerRef.current);
    },
    [],
  );
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [voiceToggleNonce, setVoiceToggleNonce] = useState(0);
  const voiceSupported = isVoiceRecordingSupported();
  const voiceEnabled = voiceSupported && !!getVoiceToken;
  // 不可用原因要说得出来(C-20):触屏没有 hover title,灰掉的麦克风等于没解释。
  const voiceUnavailableReason = !voiceSupported
    ? "当前浏览器不支持语音输入，请用 HTTPS 打开并允许使用麦克风"
    : !getVoiceToken
      ? "语音输入需登录后在正式会话中使用"
      : null;
  const onVoiceClick = () => {
    if (voiceUnavailableReason) {
      toast(voiceUnavailableReason, "info");
      return;
    }
    if (voiceMsgTimerRef.current !== null) {
      window.clearTimeout(voiceMsgTimerRef.current);
      voiceMsgTimerRef.current = null;
    }
    setVoiceMsg(null);
    setVoiceToggleNonce((n) => n + 1);
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    // 整句预测比空输入框长时会折行:按浅色字的高度撑开,别压到下面的工具行上。
    el.style.height = `${Math.min(Math.max(el.scrollHeight, ghostRest && ghostShown?.rest === ghostRest ? ghostShown.px : 0), 240)}px`;
  }, [value, ghostRest, ghostShown]);

  const uploading = attachments.some((a) => a.status === "uploading");
  const attachFailed = attachments.some((a) => a.status === "error");
  const failedAttaches = attachments.filter((a) => a.status === "error");
  const hardFailed = failedAttaches.filter((a) => !uploadFailureCanContinue(a.error));
  const attachFailTitle =
    failedAttaches.length > 0 && hardFailed.length === failedAttaches.length
      ? hardFailed[0]?.error || "有附件上传失败，请移除后再发送"
      : "有附件上传失败，请重试或移除后再发送";
  const doneMedia = attachments
    .filter((a) => a.status === "done" && a.media)
    .map((a) => a.media as MediaRef);
  const hasMountedContext =
    selectedSkills.length > 0 ||
    selectedPlugins.length > 0 ||
    selectedTasks.length > 0 ||
    selectedLibraryFiles.length > 0;
  // 仅基于用户主动输入/挂载的内容判定，绝不把 ghost prediction 预测文案算作待发草稿。
  const hasRunningDraft = Boolean(
    value.trim() ||
      attachments.length > 0 ||
      selectedSkills.length > 0 ||
      selectedPlugins.length > 0 ||
      selectedTasks.length > 0 ||
      selectedLibraryFiles.length > 0,
  );
  const showRunningSend = Boolean(busy && !stopping && hasRunningDraft);
  const showPrimaryStop = Boolean(busy && !stopping && !hasRunningDraft);
  // error 与 uploading 同等拦截：失败附件不得被静默丢掉后把正文发出去。
  const canSend =
    (value.trim().length > 0 || doneMedia.length > 0 || !!sendablePrediction || hasMountedContext) &&
    !uploading &&
    !attachFailed &&
    !selectionOverTotal;
  // 草稿超过 sessionStorage 上限后只留内存、刷新即丢,此前没有任何预警(C-21)。
  const draftVolatile = !!draftKey && draftExceedsStorage(value);

  const canAttach = !!onUpload;
  const hasBoundRepo = Boolean(onOpenRepo && repoSelection?.selected);

  const removeAttach = useCallback(
    (id: string) => {
      setTotalLimitNotice(null);
      setAttach((curr) => {
        const hit = curr.items.find((x) => x.id === id);
        if (hit) revoke(hit.previewUrl);
        const items = curr.items.filter((x) => x.id !== id);
        if (curr.key) attachmentCache.set(curr.key, items);
        return { ...curr, items };
      });
    },
    [revoke],
  );

  const submitOwnerKey = draftKey ?? "__default__";
  const submittingKeysRef = useRef<Set<string>>(new Set());
  const [submittingKeys, setSubmittingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const submitting = submittingKeys.has(submitOwnerKey);
  const ownerRevisionsRef = useRef<
    Map<string, { value: string; attachments: OwnedAttach[]; replyTo: MessageReplyQuote | null | undefined; revision: number }>
  >(new Map());
  const ownerRevisions = ownerRevisionsRef.current;
  const prevOwner = ownerRevisions.get(submitOwnerKey);
  let ownerRevision = prevOwner?.revision ?? 0;
  if (draftOwnerSettled) {
    const attachmentsChanged =
      prevOwner !== undefined &&
      prevOwner.attachments !== attachments &&
      (prevOwner.attachments.length > 0 || attachments.length > 0);
    ownerRevision = prevOwner
      ? prevOwner.revision +
        (prevOwner.value !== value || attachmentsChanged || prevOwner.replyTo !== replyTo ? 1 : 0)
      : 0;
    if (prevOwner) ownerRevisions.delete(submitOwnerKey);
    ownerRevisions.set(submitOwnerKey, { value, attachments, replyTo, revision: ownerRevision });
    while (ownerRevisions.size > 64) {
      const oldest = ownerRevisions.keys().next().value;
      if (oldest === undefined) break;
      ownerRevisions.delete(oldest);
    }
  }
  const latestSubmitRef = useRef({ value, attachments, draftKey, replyTo, ownerKey: submitOwnerKey, revision: ownerRevision });
  latestSubmitRef.current = { value, attachments, draftKey, replyTo, ownerKey: submitOwnerKey, revision: ownerRevision };
  const addSubmittingKey = (ownerKey: string) => {
    setSubmittingKeys((prev) => {
      if (prev.has(ownerKey)) return prev;
      const next = new Set(prev);
      next.add(ownerKey);
      return next;
    });
  };
  const makeResetSubmit = (ownerKey: string) => () => {
    if (!submittingKeysRef.current.delete(ownerKey)) return;
    setSubmittingKeys((prev) => {
      if (!prev.has(ownerKey)) return prev;
      const next = new Set(prev);
      next.delete(ownerKey);
      return next;
    });
  };
  // Keep the draft until asynchronous fee confirmation has accepted this send.
  // onAccepted runs only once onSend accepted it (a declined confirm returns false).
  const submit = (sendPrediction = false, onAccepted?: () => void, goalOnly = false) => {
    const ownerKey = submitOwnerKey;
    if (disabled || !canSend || submittingKeysRef.current.has(ownerKey)) return;
    const typed = value.trim().length > 0 || doneMedia.length > 0 || hasMountedContext;
    if (!typed && !sendPrediction) return;
    const rawText = typed ? value.trim() : (sendablePrediction ?? "").trim();
    const slashHandled = tryRunLocalComposerSlashCommand({
      typed, text: rawText, hasAttachments: attachments.length > 0, draftKey,
      clearInput: () => setValue(""),
      onAttachmentBlocked: () => toast("快问小窗暂不支持携带附件，请先移除附件", "info"),
      onQuickAskCommand, onCompactCommand, onOpenContextHealth,
      onGoalSlashCommand: canGoal ? triggerGoalIntent : undefined,
    });
    if (slashHandled) return;
    const inlineGoalMatch =
      typed && canGoal && !visibleGoal ? INLINE_GOAL_SLASH_RE.exec(rawText) : null;
    const isGoalSubmit = Boolean((goalDraftActive || inlineGoalMatch) && canGoal && !visibleGoal);
    const effectiveRawText = inlineGoalMatch ? inlineGoalMatch[1].trim() : rawText;
    if (isGoalSubmit) {
      if (!effectiveRawText) {
        toast("请输入会话目标内容后再发送", "info");
        requestAnimationFrame(() => ref.current?.focus());
        return;
      }
      if (effectiveRawText.length > MAX_GOAL_OBJECTIVE_CHARS) {
        toast("会话目标最多 8000 字，请精简后再发送", "info");
        return;
      }
    }
    const contextLines: string[] = [];
    if (effectiveWebsiteMode) {
      contextLines.push("[网站构建模式] 请以可预览、可发布的现代 Web 站点方式设计与实现以下需求。");
    }
    if (selectedSkills.length > 0) {
      contextLines.push(
        `[使用技能] ${selectedSkills.map((s) => `/${s.name}`).join("、")} — 请按对应技能规范执行。`,
      );
    }
    if (selectedPlugins.length > 0) {
      contextLines.push(
        `[使用插件] ${selectedPlugins
          .map((p) => `${p.name} (${formatPluginKindLabel(p.kind)})`)
          .join("、")} — 请优先使用上述插件工具完成本轮任务。`,
      );
    }
    if (selectedTasks.length > 0) {
      contextLines.push(
        `[引用最近任务] ${selectedTasks.map((t) => `《${t.title || "未命名会话"}》(id:${t.id})`).join("、")}`,
      );
    }
    if (selectedLibraryFiles.length > 0) {
      contextLines.push(
        `[引用资料库文件] ${selectedLibraryFiles
          .map((f) => `${f.name}${f.containerPath ? ` (${f.containerPath})` : f.url ? ` (${f.url})` : ""}`)
          .join("、")}`,
      );
    }
    const text =
      contextLines.length > 0
        ? effectiveRawText
          ? `${contextLines.join("\n")}\n\n${effectiveRawText}`
          : contextLines.join("\n")
        : effectiveRawText;
    const snapshot = latestSubmitRef.current;
    submittingKeysRef.current.add(ownerKey);
    const resetSubmit = makeResetSubmit(ownerKey);
    const clearSubmittedDraft = (clearContextAndMedia: boolean) => {
      if (latestSubmitRef.current.draftKey !== snapshot.draftKey) {
        const k = snapshot.draftKey;
        if (k && readDraft(k) === snapshot.value) clearDraft(k);
        if (clearContextAndMedia && k && attachmentCache.get(k) === snapshot.attachments) {
          attachmentCache.set(k, []);
          for (const a of snapshot.attachments) revoke(a.previewUrl);
        }
        const curKey = latestSubmitRef.current.draftKey;
        if (
          isNewDraftKey(k) &&
          !isNewDraftKey(curKey) &&
          latestSubmitRef.current.value === snapshot.value
        ) {
          if (curKey) clearDraft(curKey);
          setValue("");
          if (clearContextAndMedia) {
            setSelectedSkills([]);
            setSelectedPlugins([]);
            setSelectedTasks([]);
            setSelectedLibraryFiles([]);
            setRoundtableHandoff(null);
            for (const a of latestSubmitRef.current.attachments) revoke(a.previewUrl);
            setAttachments([]);
            onCancelReply?.();
          }
        }
        ownerRevisions.delete(ownerKey);
        return;
      }
      if (latestSubmitRef.current.revision !== snapshot.revision) return;
      if (clearContextAndMedia && !typed && sendablePrediction) setDismissedPrediction(sendablePrediction);
      setValue("");
      if (draftKey) clearDraft(draftKey);
      if (clearContextAndMedia) {
        setSelectedSkills([]);
        setSelectedPlugins([]);
        setSelectedTasks([]);
        setSelectedLibraryFiles([]);
        setRoundtableHandoff(null);
        for (const a of attachments) revoke(a.previewUrl);
        setAttachments([]);
        onCancelReply?.();
      }
      ownerRevisions.delete(ownerKey);
    };
    const finish = (sent: unknown) => {
      resetSubmit();
      if (sent === false) return;
      onAccepted?.();
      clearSubmittedDraft(true);
    };
    if (isGoalSubmit && onSetGoal) {
      addSubmittingKey(ownerKey);
      void (async () => {
        let saved: GoalSaveResult | void;
        try {
          saved = await onSetGoal({
            objective: effectiveRawText,
            tokenBudget: null,
            creditBudget: null,
            expectedStateRevision: goal?.stateRevision ?? 0,
          });
        } catch (err) {
          toast(apiErrorMessage(err, "保存会话目标失败"), "error");
          resetSubmit();
          return;
        }
        setGoalDraftArmed(false);
        if (goalOnly) {
          resetSubmit();
          clearSubmittedDraft(false);
          toast("会话目标已更新，后续将按新目标推进", "success");
          return;
        }
        const sendTarget =
          saved && typeof saved === "object" && "sessionId" in saved
            ? { sessionId: saved.sessionId, projectId: saved.projectId }
            : undefined;
        try {
          const mediaArg = doneMedia.length ? doneMedia : undefined;
          const replyArg = replyTo ?? undefined;
          const sent = roundtableHandoff
            ? await onSend(text, mediaArg, replyArg, sendTarget, roundtableHandoff)
            : sendTarget
              ? await onSend(text, mediaArg, replyArg, sendTarget)
              : await onSend(text, mediaArg, replyArg);
          finish(sent);
        } catch {
          resetSubmit();
        }
      })();
      return;
    }
    try {
      const mediaArg = doneMedia.length ? doneMedia : undefined;
      const replyArg = replyTo ?? undefined;
      const sent = roundtableHandoff
        ? onSend(text, mediaArg, replyArg, undefined, roundtableHandoff)
        : onSend(text, mediaArg, replyArg);
      if (sent && typeof (sent as Promise<unknown>).then === "function") {
        addSubmittingKey(ownerKey);
        void (sent as Promise<unknown>).then(finish, resetSubmit);
      } else finish(sent);
    } catch {
      resetSubmit();
    }
  };

  const handleStopTurn = () => {
    if (stopping || disabled) return;
    onStop?.();
  };

  /** 会话运行中发送内容统一进入待发送队列，由输入框上方 QueuedSendList 统一管理。 */
  const submitRunningQueue = () => {
    if (disabled || !canSend || stopping || !hasRunningDraft) return;
    submit(false, () => toast("已加入队列，本轮结束后发送", "info"), true);
  };

  // 单文件上传（首传与「重试」共用）：置 uploading（清旧错误）→ onUpload → done / error。
  // 复用原 File 对象，重试无需重选文件；成功后携带 media，供 doneMedia 汇总发送。
  const uploadOne = useCallback(
    async (id: string, file: File, owner: AttachOwner) => {
      if (!onUpload) return;
      const apply = (mapFn: (items: OwnedAttach[]) => OwnedAttach[]) => {
        setAttach((curr) => {
          if (owner.epoch !== attachEpoch) return curr;
          const target = owner.key;
          if (curr.key === target) {
            const items = mapFn(curr.items);
            if (curr.key) attachmentCache.set(curr.key, items);
            return { ...curr, items };
          }
          if (target) attachmentCache.set(target, mapFn(attachmentCache.get(target) ?? []));
          return curr;
        });
      };
      apply((prev) =>
        prev.map((a) => (a.id === id ? { ...a, status: "uploading", error: undefined } : a)),
      );
      try {
        const media = await onUpload(file, (sent, total) => {
          apply((prev) => prev.map((a) => (a.id === id ? { ...a, sentBytes: sent, size: total || a.size } : a)));
        });
        apply((prev) => prev.map((a) => (a.id === id ? { ...a, status: "done", media } : a)));
      } catch (e) {
        apply((prev) =>
          prev.map((a) => (a.id === id ? { ...a, status: "error", error: apiErrorMessage(e, "上传失败") } : a)),
        );
      }
    },
    [onUpload],
  );

  const onFiles = async (picked: File[]) => {
    if (!onUpload) return;
    if (fileRef.current) fileRef.current.value = ""; // 允许同名文件再次选择
    // webview 兜底:选择结果为空(取消/被就地清空/webview 返回空)时给出可见反馈,
    // 把"点了没反应"的静默失败变成可诊断的提示,而不是让用户以为功能坏了。
    if (picked.length === 0) {
      toast("未获取到所选文件，请重试", "info");
      return;
    }
    const oversized = picked.filter((file) => file.size > MAX_UPLOAD_FILE_BYTES);
    const accepted = picked.filter((file) => !(file.size > MAX_UPLOAD_FILE_BYTES));
    if (oversized.length > 0) {
      const message = uploadFileLimitMessage(oversized[0].size);
      setTotalLimitNotice(message);
      toast(message, "info");
    }
    if (accepted.length === 0) return;
    const pickedBytes = accepted.reduce((sum, file) => sum + finiteAttachmentBytes(file.size), 0);
    if (attachBytesRef.current + pickedBytes > MAX_UPLOAD_TOTAL_BYTES) {
      const message = attachmentTotalLimitMessage(attachBytesRef.current + pickedBytes);
      setTotalLimitNotice(message);
      toast(message, "info");
      return;
    }
    if (oversized.length === 0) setTotalLimitNotice(null);
    // 上限守卫前置:超出配额的文件**不上传**(此前 chip 有守卫但 onUpload 无条件执行 →
    // 超限文件白白上传后结果被丢弃),且截断有明确提示而非静默。
    const room = Math.max(0, MAX_ATTACH - attachCountRef.current);
    const arr = accepted.slice(0, room);
    const dropped = accepted.length - arr.length;
    if (dropped > 0) toast(`最多 ${MAX_ATTACH} 个附件，已忽略 ${dropped} 个`, "info");
    attachCountRef.current += arr.length;
    attachBytesRef.current += arr.reduce((sum, file) => sum + finiteAttachmentBytes(file.size), 0);
    for (const file of arr) {
      const id = `att-${nextAttachId++}`;
      const owner: AttachOwner = { key: draftKey, epoch: attachEpoch };
      const kind = mediaKindOf(file.type);
      // 图片:选中即生成本地预览 URL（无需等上传完成，chip 立刻显缩略图、可点开看大图）。
      const previewUrl = kind === "image" ? makePreview(file) : undefined;
      // 持有原始 File：失败后「重试」复用它原地重传，多文件混合状态各 chip 独立重试。
      setAttachments((prev) => [
        ...prev,
        { id, owner, name: file.name, size: file.size, kind, status: "uploading", previewUrl, file },
      ]);
      void uploadOne(id, file, owner);
    }
  };

  // 生成中也允许拖拽文件准备排队消息（与回形针选择、粘贴图片保持一致，不改变 <label htmlFor> 机制）。
  const canAcceptDrop = !disabled && !!onUpload;
  const isFileDrag = (e: { dataTransfer: DataTransfer | null }) =>
    Array.from(e.dataTransfer?.types ?? []).includes("Files");

  // OCV5-841 + OCV5-1044: Composer 内部不硬编码上下文水位横幅或常驻胶囊；由外部功能按需提交托盘条目。
  void contextPressure;
  void contextCompactBusy;
  void hasActiveSession;
  void onStartNewSession;
  void onToggleSwarmMode;

  const slashQuery =
    !disabled && value.startsWith("/") && !value.includes("\n") && !/\s/.test(value) ? value.toLowerCase() : null;
  const slashActive = slashQuery !== null;

  const [composerSkills, setComposerSkills] = useState<SkillSummary[]>([]);
  const composerSkillsReqIdRef = useRef(0);
  const slashActiveRef = useRef(slashActive);
  slashActiveRef.current = slashActive;
  const prevSlashActiveRef = useRef(false);
  const filterSkillsRef = useRef<typeof FilterComposerSkillsFn | null>(null);

  const refreshComposerSkills = useCallback(() => {
    if (!effectiveAuth) {
      setComposerSkills([]);
      return;
    }
    const reqId = ++composerSkillsReqIdRef.current;
    void import("./composer/composerSkillsHelper")
      .then(async (mod) => {
        filterSkillsRef.current = mod.filterComposerSkills;
        const list = await mod.fetchComposerSkillsWithAuth(effectiveAuth);
        if (composerSkillsReqIdRef.current !== reqId) return;
        setComposerSkills(list);
      })
      .catch(() => {
        // Fail-soft: slash built-in commands stay usable even if skills endpoint fails
      });
  }, [effectiveAuth]);

  useEffect(() => () => {
    composerSkillsReqIdRef.current += 1;
  }, []);

  useEffect(() => {
    if (!effectiveAuth) {
      setComposerSkills([]);
      return;
    }
    if (slashActive && !prevSlashActiveRef.current) {
      refreshComposerSkills();
    }
    prevSlashActiveRef.current = slashActive;
  }, [effectiveAuth, slashActive, refreshComposerSkills]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handler = () => {
      if (effectiveAuth) {
        refreshComposerSkills();
      }
    };
    window.addEventListener("openclaude:skills-changed", handler);
    return () => window.removeEventListener("openclaude:skills-changed", handler);
  }, [effectiveAuth, refreshComposerSkills]);

  type ComposerSlashItem =
    | { kind: "command"; cmd: string; label: string; desc: string }
    | { kind: "skill"; cmd: string; slug: string; title: string; summary: string; skill: SkillSummary };

  const slashMatches: ComposerSlashItem[] = useMemo(() => {
    if (slashQuery === null || slashDismissedFor === value) return [];
    const commands: ComposerSlashItem[] = availableSlashCommands({
      hasQuickAsk: Boolean(onQuickAskCommand),
      swarmSupported,
      hasCompact: Boolean(onCompactCommand),
      hasContextHealth: Boolean(onOpenContextHealth),
      hasGoal: canGoal,
    })
      .filter((item) => item.cmd.startsWith(slashQuery))
      .map((item) => ({ kind: "command", ...item }));

    const skills: ComposerSlashItem[] = (filterSkillsRef.current
      ? filterSkillsRef.current(composerSkills, slashQuery, { onlyEnabled: true })
      : [])
      .slice(0, 8)
      .map((item) => ({
        kind: "skill",
        cmd: `/${item.slug}`,
        slug: item.slug,
        title: item.title,
        summary: item.summary,
        skill: item.skill,
      }));

    return [...commands, ...skills];
  }, [
    slashQuery,
    slashDismissedFor,
    value,
    onQuickAskCommand,
    swarmSupported,
    onCompactCommand,
    onOpenContextHealth,
    canGoal,
    composerSkills,
  ]);
  const slashMenuOpen = slashMatches.length > 0;
  const activeSlashIndex = slashMenuOpen ? Math.min(slashIndex, slashMatches.length - 1) : 0;

  const applySlashCommand = (cmd: string) => {
    if (cmd === "/goal") {
      setValue("");
      setSlashDismissedFor(null);
      triggerGoalIntent();
      return;
    }
    const next = `${cmd} `;
    setValue(next);
    setSlashDismissedFor(null);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.length, next.length);
    });
  };

  const applySlashItem = (item: ComposerSlashItem) => {
    if (item.kind === "skill") {
      addSelectedSkill({
        name: item.slug,
        displayName: item.title,
        description: item.skill.description,
      });
      setValue("");
      setSlashDismissedFor(null);
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(0, 0);
      });
      return;
    }
    applySlashCommand(item.cmd);
  };

  const voiceStatus =
    voiceMsg != null ? (
      <span className="text-danger">{voiceMsg}</span>
    ) : voiceState === "recording" ? (
      <span className="text-danger">● 正在录音，点击麦克风停止</span>
    ) : voiceState === "connecting" ? (
      <span className="text-faint">正在打开麦克风…</span>
    ) : voiceState === "transcribing" ? (
      <span className="text-faint">正在转写…</span>
    ) : null;

  const effectivePlaceholder = goalDraftActive
    ? GOAL_DRAFT_PLACEHOLDER
    : (placeholder ??
      (swarmMode
        ? SWARM_PLACEHOLDER
        : effectiveWebsiteMode
          ? WEBSITE_MODE_PLACEHOLDER
          : `给${BRAND.name}发消息…`));
  const resolvedTrayItems = useMemo(() => {
    const builtinTrayItems: (ComposerTrayItem | null)[] = [
      effectiveWebsiteMode
        ? {
            id: "website-mode",
            priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 5,
            tone: "info",
            icon: <SolarIcon name="sites" size={14} />,
            label: "网站构建模式",
            detail: "按站点工程规范构建与预览",
            onDismiss: handleToggleWebsiteMode,
            dismissLabel: "关闭网站构建模式",
            testId: "composer-website-mode-tray",
          }
        : null,
      projectSlot
        ? {
            id: "project",
            priority: COMPOSER_TRAY_PRIORITY.CONTEXT + 5,
            label: "项目",
            render: () => (
              <span
                className="inline-flex min-w-0 max-w-full items-center empty:hidden"
                data-testid="composer-project-slot"
              >
                {projectSlot}
              </span>
            ),
          }
        : null,
      hasBoundRepo && onOpenRepo
        ? {
            id: "repo",
            priority: COMPOSER_TRAY_PRIORITY.CONTEXT,
            label: "GitHub 仓库",
            render: () => (
              <span className="inline-flex min-w-0 max-w-full items-center" data-testid="composer-repo-slot">
                <LazyBoundary fallback={null}>
                  <RepoPill selection={repoSelection ?? null} onClick={onOpenRepo} compact />
                </LazyBoundary>
              </span>
            ),
          }
        : null,
    ];
    return resolveComposerTrayItems(builtinTrayItems, trayItems);
  }, [
    effectiveWebsiteMode,
    handleToggleWebsiteMode,
    hasBoundRepo,
    onOpenRepo,
    projectSlot,
    repoSelection,
    trayItems,
  ]);
  const hasGoalCard = Boolean(visibleGoal && canGoal);
  const hasTray = resolvedTrayItems.length > 0 || hasGoalCard;
  const hasGuaranteedTrayItems = resolvedTrayItems.some((item) => item.id !== "project");
  const hasGuaranteedTray = hasGoalCard || hasGuaranteedTrayItems;
  const [trayExpanded, setTrayExpanded] = useState(false);
  const trayHiddenCount = Math.max(0, resolvedTrayItems.length - 1);
  const trayStackDepth =
    !trayExpanded && trayHiddenCount > 0 && hasGuaranteedTrayItems
      ? Math.min(2, trayHiddenCount)
      : 0;

  useEffect(() => {
    if (trayHiddenCount === 0 && trayExpanded) setTrayExpanded(false);
  }, [trayHiddenCount, trayExpanded]);

  const shellDragProps = {
    onDragEnter: (e: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(e) || !canAcceptDrop) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (!canAcceptDrop) {
        e.dataTransfer.dropEffect = "none";
        return;
      }
      e.dataTransfer.dropEffect = "copy";
      if (!dragActive) setDragActive(true);
    },
    onDragLeave: (e: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragActive(false);
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      if (!canAcceptDrop) return;
      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length > 0) void onFiles(files);
    },
  };

  const dockBody = (
    <>
      {environmentPreparing && <EnvironmentPrepBar />}
      {totalLimitMessage && (
        <output
          data-testid="composer-upload-total-limit"
          className="mx-3 mt-3 block text-caption text-danger sm:mx-4"
          aria-live="polite"
        >
          {totalLimitMessage}
        </output>
      )}
      {replyTo && (
        <div className="oc-surface-recessed mx-3 mt-3 flex items-start gap-2 rounded-xl px-3 py-2 text-left sm:mx-4">
          <div className="min-w-0 flex-1 border-l-2 border-accent pl-2.5">
            <div className="mb-0.5 text-caption font-semibold text-muted">
              正在引用 {replyTo.role === "assistant" ? BRAND.name : "你"}
            </div>
            <div className="line-clamp-2 whitespace-pre-wrap break-words text-meta leading-5 text-fg/80">
              {replyTo.text}
            </div>
          </div>
          <IconButton
            aria-label="取消引用"
            title="取消引用"
            size="sm"
            shape="round"
            className="oc-btn-tactile shrink-0 [@media(hover:none)]:size-11"
            onClick={onCancelReply}
          >
            <X size={14} strokeWidth={1.65} />
          </IconButton>
        </div>
      )}
      {/* 附件 chips */}
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3 pt-2.5 sm:px-4 sm:pt-3">
          <LazyBoundary
            fallback={attachments.map((a) => (
              <div
                key={a.id}
                aria-busy="true"
                className="flex items-center gap-1.5 rounded-xl border border-border bg-bg px-2.5 py-1.5 text-meta"
              >
                <span className="max-w-[160px] truncate">{a.name}</span>
                <IconButton aria-label={`移除 ${a.name}`} size="sm" shape="round" onClick={() => removeAttach(a.id)}>
                  <X size={13} strokeWidth={1.65} />
                </IconButton>
              </div>
            ))}
          >
            {attachments.map((a) => (
              <AttachChip
                key={a.id}
                a={a}
                onRemove={() => removeAttach(a.id)}
                onPreview={
                  a.kind === "image" && a.previewUrl
                    ? () => setPreview({ url: a.previewUrl as string, name: a.name })
                    : undefined
                }
                onRetry={
                  a.status === "error" && a.file
                    ? () => void uploadOne(a.id, a.file as File, a.owner)
                    : undefined
                }
                onAnnotate={
                  a.kind === "image" && a.previewUrl && a.status === "done" && annotate
                    ? () => annotate({ url: a.previewUrl as string, name: a.name })
                    : undefined
                }
                annotateDisabledReason={
                  a.kind === "image" && a.status === "done" ? annotateUnavailableReason : undefined
                }
              />
            ))}
          </LazyBoundary>
        </div>
      )}
      {/* 通过「+」菜单挂载的技能 / 插件 / 最近会话 / 资料库文件上下文胶囊 */}
      {hasMountedContext && (
        <div
          data-testid="composer-context-chips"
          className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5 sm:px-4 sm:pt-3"
        >
          {selectedSkills.map((skill) => (
            <span
              key={`skill:${skill.name}`}
              data-testid={`composer-skill-chip-${skill.name}`}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-accent/25 bg-accent-soft/70 py-0.5 pl-2.5 pr-1 text-caption font-medium text-accent"
            >
              <SolarIcon name="skills" size={13} tone="inherit" />
              <span className="truncate">
                {skill.displayName && skill.displayName !== skill.name ? skill.displayName : `/${skill.name}`}
              </span>
              {skill.displayName && skill.displayName !== skill.name && (
                <span className="shrink-0 font-mono text-micro opacity-75">/{skill.name}</span>
              )}
              <button
                type="button"
                aria-label={`移除技能 ${skill.name}`}
                onClick={() => toggleSelectedSkill(skill)}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-accent/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X size={11} strokeWidth={2} />
              </button>
            </span>
          ))}
          {selectedPlugins.map((plugin) => (
            <span
              key={`plugin:${plugin.id}`}
              data-testid={`composer-plugin-chip-${plugin.id}`}
              className="inline-flex max-w-[240px] items-center gap-1 rounded-full border border-info/25 bg-info-soft/70 py-0.5 pl-2.5 pr-1 text-caption font-medium text-info"
            >
              <SolarIcon name="plugins" size={13} tone="inherit" />
              <span className="truncate">{plugin.name}</span>
              <span className="shrink-0 text-micro opacity-75">
                {formatPluginKindLabel(plugin.kind)}
              </span>
              <button
                type="button"
                aria-label={`移除插件 ${plugin.name}`}
                onClick={() => toggleSelectedPlugin(plugin)}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-info/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X size={11} strokeWidth={2} />
              </button>
            </span>
          ))}
          {selectedTasks.map((task) => (
            <span
              key={`task:${task.id}`}
              data-testid={`composer-task-chip-${task.id}`}
              className="inline-flex max-w-[220px] items-center gap-1 rounded-full border border-border bg-bg py-0.5 pl-2.5 pr-1 text-caption font-medium text-fg"
            >
              <SolarIcon name="recent" size={13} />
              <span className="truncate">{task.title || "未命名会话"}</span>
              <button
                type="button"
                aria-label={`移除引用会话 ${task.title || task.id}`}
                onClick={() => toggleSelectedTask(task)}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X size={11} strokeWidth={2} />
              </button>
            </span>
          ))}
          {selectedLibraryFiles.map((file) => (
            <span
              key={`lib:${file.id}`}
              data-testid={`composer-library-chip-${file.id}`}
              className="inline-flex max-w-[220px] items-center gap-1 rounded-full border border-border bg-bg py-0.5 pl-2.5 pr-1 text-caption font-medium text-fg"
            >
              <SolarIcon name="library" size={13} />
              <span className="truncate">{file.name}</span>
              <button
                type="button"
                aria-label={`移除资料库文件 ${file.name}`}
                onClick={() => toggleSelectedLibraryFile(file)}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X size={11} strokeWidth={2} />
              </button>
            </span>
          ))}
        </div>
      )}
      {/* 输入区上方轻提示条：承接停止/上传状态、超长草稿与字数，确保 375px 底栏发送键永不溢出。 */}
      <ComposerStatusStrip
        stopping={stopping}
        attachFailed={attachFailed}
        uploading={uploading}
        draftVolatile={draftVolatile}
        valueLength={value.length}
      />
      {/* 两行式布局(C-01/C-14):第一行 textarea 通栏,第二行工具行(左=「+」/附件,右=模型/排队/语音/圆形发送)。 */}
      <div
        className="px-3 pb-2.5 pt-3 sm:px-4 sm:pt-3.5"
        data-product-entry-scope="composer-primary"
        data-product-feature={PRODUCT_CAPABILITIES.chatBasics.id}
      >
        {(activeExpert || goalDraftActive || roundtableHandoff) && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5" data-testid="composer-expert-pill-row">
            {activeExpert && (
              <span
                data-testid="composer-expert-pill"
                className="oc-composer-expert-pill inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-hover/80 py-0.5 pl-1 pr-2 text-body font-medium text-fg transition-colors hover:border-border-strong hover:bg-hover"
              >
                <button
                  type="button"
                  data-product-feature={PRODUCT_CAPABILITIES.agents.id}
                  data-testid="composer-expert-pill-trigger"
                  disabled={disabled}
                  onClick={onClickExpertPill}
                  aria-label={`当前专家：${activeExpert.name}，点击前往专家页切换`}
                  title={`当前专家：${activeExpert.name}（点击前往专家页切换）`}
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
                >
                  <ExpertAvatar
                    slug={activeExpert.slug}
                    name={activeExpert.name}
                    avatarUrl={activeExpert.avatarUrl}
                    fallbackEmoji={activeExpert.avatarEmoji}
                    size={22}
                    shape="circle"
                    className="shrink-0 ring-1 ring-black/5 dark:ring-white/10"
                  />
                  <span className="max-w-[12rem] truncate text-[13px] font-medium leading-tight text-fg">
                    {activeExpert.name}
                  </span>
                </button>
                {onClearExpert && (
                  <button
                    type="button"
                    data-product-control
                    data-testid="composer-expert-pill-clear"
                    aria-label={`取消专家 ${activeExpert.name}，切回全能助手`}
                    title="切回全能助手"
                    disabled={disabled}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClearExpert();
                    }}
                    className="oc-composer-expert-pill-close inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-fg/20 text-surface transition-colors hover:bg-fg/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-6"
                  >
                    <X size={10} strokeWidth={2.5} aria-hidden="true" />
                  </button>
                )}
              </span>
            )}
            {goalDraftActive && (
              <span
                data-testid="composer-goal-draft-chip"
                className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-accent/25 bg-accent-soft/80 py-0.5 pl-2.5 pr-1 text-[13px] font-medium text-accent"
              >
                <SolarIcon name="goal" size={14} tone="inherit" />
                <span className="truncate leading-tight">会话目标</span>
                <button
                  type="button"
                  data-testid="composer-goal-draft-dismiss"
                  aria-label="取消会话目标"
                  title="取消会话目标"
                  disabled={disabled}
                  onClick={() => {
                    setGoalDraftArmed(false);
                    requestAnimationFrame(() => ref.current?.focus());
                  }}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-accent/80 transition-colors hover:bg-accent/15 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-6"
                >
                  <X size={11} strokeWidth={2.25} aria-hidden="true" />
                </button>
              </span>
            )}
            {roundtableHandoff && (
              <span
                data-testid="composer-roundtable-handoff-chip"
                className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border-strong bg-surface py-0.5 pl-2.5 pr-1 text-[13px] font-medium text-fg shadow-xs"
              >
                <SolarIcon name="team" size={14} tone="semantic" />
                <span className="max-w-[16rem] truncate leading-tight">
                  引用决议：{roundtableHandoff.title}
                </span>
                <button
                  type="button"
                  data-testid="composer-roundtable-handoff-dismiss"
                  aria-label="取消引用决议"
                  title="取消引用决议"
                  disabled={disabled}
                  onClick={() => {
                    setRoundtableHandoff(null);
                    requestAnimationFrame(() => ref.current?.focus());
                  }}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-6"
                >
                  <X size={11} strokeWidth={2.25} aria-hidden="true" />
                </button>
              </span>
            )}
          </div>
        )}
        <div className="relative flex" data-testid="composer-input-row">
          <textarea
            data-product-feature={PRODUCT_CAPABILITIES.chatBasics.id}
            ref={ref}
            rows={1}
            value={value}
            disabled={disabled}
            role={slashMenuOpen ? "combobox" : undefined}
            aria-label="消息输入框"
            aria-autocomplete="list"
            aria-expanded={slashMenuOpen ? true : undefined}
            aria-controls={slashMenuOpen ? slashMenuId : undefined}
            aria-activedescendant={slashMenuOpen ? `${slashMenuId}-opt-${activeSlashIndex}` : undefined}
            aria-describedby={ghostRest ? predictionHintId : undefined}
            onChange={(e) => {
              setValue(e.target.value);
              setSlashIndex(0);
              setSlashDismissedFor(null);
              setCaretAtEnd(e.target.selectionEnd === e.target.value.length);
              const inputType = (e.nativeEvent as InputEvent).inputType ?? "";
              setDeletedTo(inputType.startsWith("delete") ? { key: draftKey, value: e.target.value } : null);
            }}
            onScroll={(e) => {
              setTextareaScrollTop(e.currentTarget.scrollTop);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              setCaretAtEnd(el.selectionStart === el.selectionEnd && el.selectionEnd === el.value.length);
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onPaste={(e) => {
              if (!onUpload) return;
              const files = clipboardFiles(e.clipboardData);
              if (files.length === 0) return;
              e.preventDefault();
              void onFiles(files);
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e, composing)) return;
              if (slashMenuOpen) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const step = e.key === "ArrowDown" ? 1 : -1;
                  setSlashIndex((i) => (i + step + slashMatches.length) % slashMatches.length);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSlashDismissedFor(value);
                  return;
                }
                if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
                  const hit = slashMatches[activeSlashIndex];
                  if (hit?.kind === "skill") {
                    e.preventDefault();
                    applySlashItem(hit);
                    return;
                  }
                  if (hit && hit.cmd !== value.toLowerCase()) {
                    e.preventDefault();
                    applySlashItem(hit);
                    return;
                  }
                  if (e.key === "Tab" && hit) {
                    e.preventDefault();
                    applySlashItem(hit);
                    return;
                  }
                }
              }
              // 采用预测:Tab,或光标在末尾时按 →。没有预测时 Tab 照常移动焦点。
              if (
                ghostRest &&
                (e.key === "Tab" || e.key === "ArrowRight") &&
                !e.shiftKey &&
                !e.altKey &&
                !e.ctrlKey &&
                !e.metaKey
              ) {
                e.preventDefault();
                acceptPrediction();
                return;
              }
              if (e.key === "ArrowUp" && value === "" && lastUserText) {
                e.preventDefault();
                setValue(lastUserText);
                requestAnimationFrame(() => {
                  const el = ref.current;
                  if (!el) return;
                  const end = lastUserText.length;
                  el.setSelectionRange(end, end);
                });
                return;
              }
              // 引用块只能点「×」取消(C-23):textarea 聚焦且不在生成中时 Esc 直接取消引用;
              // 生成中不拦,让全局 Esc 仍走「停止生成」(lib/hotkeys)。
              if (e.key === "Escape" && replyTo && onCancelReply && !busy) {
                e.preventDefault();
                onCancelReply();
                return;
              }
              if (
                e.key === "Backspace" &&
                value === "" &&
                goalDraftActive &&
                !e.shiftKey &&
                !e.altKey &&
                !e.ctrlKey &&
                !e.metaKey
              ) {
                e.preventDefault();
                setGoalDraftArmed(false);
                return;
              }
              // Esc 收起整句预测(不在生成中才会显示,不和全局「停止生成」抢键)。空框按 Backspace 同样
              // 收起:浅色整句像一段删不掉的旧草稿(OCV5-642)。
              if ((e.key === "Escape" || e.key === "Backspace") && value === "" && ghostRest) {
                e.preventDefault();
                setDismissedPrediction(ghostRest);
                return;
              }
              if (e.key === "Enter") {
                // 粗指针(移动/触屏):Enter=换行,发送交给按钮 —— 否则无法输入多段消息。
                if (coarsePointer) return;
                const mod = e.metaKey || e.ctrlKey;
                // enter 模式保持原行为：Enter / ⌘+Enter 都发送，仅 Shift+Enter 换行。
                const shouldSend = sendKey === "mod-enter" ? mod : !e.shiftKey;
                if (!shouldSend) return;
                e.preventDefault();
                if (busy) {
                  if (!stopping && hasRunningDraft) submitRunningQueue();
                } else {
                  submit();
                }
              }
            }}
            enterKeyHint={coarsePointer ? "enter" : "send"}
            placeholder={value === "" && ghostRest ? "" : effectivePlaceholder}
            className={cn(
              "max-h-[min(140px,28dvh)] min-h-[28px] w-full flex-1 resize-none bg-transparent py-0.5 leading-relaxed text-fg outline-none placeholder:text-faint disabled:opacity-50 sm:max-h-[240px]",
              fontSize === "large" ? "text-lg" : "text-base md:text-sm",
            )}
          />
          {ghostRest && (
            <LazyBoundary fallback={null}>
              <ComposerPrediction
                value={value}
                rest={ghostRest}
                large={fontSize === "large"}
                hintId={predictionHintId}
                scrollTop={textareaScrollTop}
                onShown={onPredictionShown}
              />
            </LazyBoundary>
          )}
        </div>
        <div
          className="mt-2.5 flex min-w-0 flex-nowrap items-center gap-1 sm:gap-1.5"
          data-testid="composer-tool-row"
        >
          {/* file input 用 sr-only(视觉隐藏但非 display:none)+ tabindex=-1,配合工具条
              <label htmlFor> 原生激活。国产内核(鸿蒙/华为/Quark)会把 display:none input 上的
              合成 click 静默吞掉,原生 label 激活是跨内核唯一可靠路径(实证 61de46e2/de16e2be)。
              不挂 accept 白名单(会灰掉国产内核选择器),类型判定与准入交给 onFiles/后端。
              禁止合成 input.click()。 */}
          <input
            data-product-feature={PRODUCT_CAPABILITIES.files.id}
            id={fileInputId}
            ref={fileRef}
            type="file"
            multiple
            disabled={disabled}
            tabIndex={-1}
            className="sr-only"
            // 结构红线(T4:type=file/无 accept/非 display:none/tabindex=-1)一项不动。
            aria-label="选择附件文件"
            onChange={(e) => onFiles(Array.from(e.currentTarget.files ?? []))}
          />
          <span className="inline-flex shrink-0 items-center">
            <ComposerPlusMenu
              open={plusMenuOpen}
              onOpenChange={setPlusMenuOpen}
              disabled={disabled}
              canGoal={canGoal}
              visibleGoal={visibleGoal}
              goalDraftArmed={goalDraftActive}
              onOpenGoal={triggerGoalIntent}
              onOpenRepo={onOpenRepo}
              repoSelection={repoSelection}
              auth={effectiveAuth}
              recentSessions={recentSessions}
              selectedSkillNames={selectedSkillNames}
              selectedPluginIds={selectedPluginIds}
              selectedTaskIds={selectedTaskIds}
              selectedLibraryIds={selectedLibraryIds}
              onSelectSkill={toggleSelectedSkill}
              onSelectPlugin={toggleSelectedPlugin}
              onOpenPluginsManage={onOpenPluginsManage}
              onSelectRecentSession={toggleSelectedTask}
              onSelectLibraryFile={toggleSelectedLibraryFile}
              websiteMode={effectiveWebsiteMode}
              onToggleWebsiteMode={handleToggleWebsiteMode}
              activePlugins={activePlugins}
              knownAgents={knownAgents}
              currentAgentId={currentAgentId ?? activeExpert?.slug}
              activeExpertName={activeExpert?.name ?? null}
              activeExpertIsTeam={Boolean(activeExpert?.isTeam)}
              activeExpertTeamId={activeExpertTeamId ?? (activeExpert?.isTeam ? activeExpert.slug : null)}
              onSelectExpert={onSelectExpert}
              onSelectExpertTeam={onSelectExpertTeam}
              onOpenExperts={onOpenExperts}
              onOpenPluginAuth={onOpenPluginAuth}
            />
          </span>
          {canAttach && (
            // 键盘可达(C-03):<label> 默认不在 Tab 序列,纯键盘/读屏用户无法触达附件。加 tabIndex/role,
            // Enter/Space 在 label 自身派发原生 click → 走 label 激活转发到 input(仍是原生路径,
            // 不是被禁止的合成 input.click();input 的 tabindex=-1 / 非 display:none / 无 accept 三条红线不动)。
            <label
              htmlFor={fileInputId}
              aria-label="添加附件"
              title="添加附件"
              role="button"
              tabIndex={disabled ? -1 : 0}
              aria-disabled={disabled || undefined}
              data-product-feature={PRODUCT_CAPABILITIES.files.id}
              onKeyDown={(e) => {
                if (disabled) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.currentTarget.click();
                }
              }}
              className={cn(
                CIRCLE_TOOL_BTN_CLASS,
                "cursor-pointer",
                disabled && "pointer-events-none opacity-50",
              )}
            >
              <Paperclip size={15} strokeWidth={1.65} />
            </label>
          )}
          <div className={composerActionsBarClass(Boolean(modelSlot))}>
            {modelSlot && (
              <div
                data-testid="composer-model-slot"
                className="flex min-w-0 max-w-full items-center gap-1"
              >
                {modelSlot}
              </div>
            )}
            {/* 不支持/未登录时不再 disabled 灰掉了事(C-20):保持可聚焦可点,点了用 toast 说明原因。 */}
            <IconButton
              data-product-feature={PRODUCT_CAPABILITIES.voice.id}
              aria-label={voiceState === "recording" ? "停止录音" : "语音输入"}
              title={voiceUnavailableReason ?? (voiceState === "recording" ? "停止录音" : "语音输入")}
              aria-disabled={voiceUnavailableReason ? true : undefined}
              data-voice-unavailable={voiceUnavailableReason ? "true" : undefined}
              disabled={disabled || voiceState === "transcribing"}
              onClick={onVoiceClick}
              className={cn(
                "oc-btn-tactile oc-spring-press size-8 shrink-0 rounded-full [@media(hover:none)]:size-9",
                COMPOSER_TOUCH_HIT_SLOP_CLASS,
                voiceState === "recording" && "oc-icon-badge-danger text-danger",
                voiceUnavailableReason && "text-faint",
              )}
            >
              {voiceState === "transcribing" ? (
                <Loader2 size={16} strokeWidth={1.75} className="animate-spin" />
              ) : voiceState === "recording" ? (
                <Square size={12} strokeWidth={1.75} className="fill-current" />
              ) : (
                <Mic size={16} strokeWidth={1.65} />
              )}
            </IconButton>
            {showRunningSend && !disabled && (
              <button
                type="button"
                data-product-control
                data-testid="composer-inline-stop-btn"
                aria-label="停止"
                title="停止生成"
                onClick={handleStopTurn}
                className={cn(
                  "oc-btn-tactile oc-spring-press inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted outline-none transition-colors hover:border-danger/35 hover:bg-danger-soft/80 hover:text-danger active:bg-danger-soft focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface [@media(hover:none)]:size-9",
                  COMPOSER_TOUCH_HIT_SLOP_CLASS,
                )}
              >
                <Square size={10} strokeWidth={2} aria-hidden className="shrink-0 fill-current" />
              </button>
            )}
            <button
              type="button"
              data-product-control
              aria-label={stopping ? "正在停止" : showPrimaryStop ? "停止" : "发送"}
              aria-busy={stopping || submitting || undefined}
              aria-describedby={!busy && sendablePrediction ? predictionHintId : undefined}
              title={
                totalLimitMessage
                  ? totalLimitMessage
                  : attachFailed
                    ? attachFailTitle
                    : uploading
                      ? "附件上传中"
                      : showRunningSend
                        ? "加入待发送队列，可在上方卡片中立即发送或编辑"
                        : showPrimaryStop
                          ? "停止生成"
                          : sendablePrediction
                            ? "发送这句预测"
                            : undefined
              }
              onClick={() => {
                if (showPrimaryStop) {
                  handleStopTurn();
                  return;
                }
                if (showRunningSend) {
                  submitRunningQueue();
                  return;
                }
                if (busy) return;
                submit(true);
              }}
              disabled={stopping || submitting || (!canSend && !showPrimaryStop) || disabled}
              className={cn(
                "oc-btn-tactile oc-spring-press oc-icon-nudge flex size-8 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface [@media(hover:none)]:size-9",
                COMPOSER_TOUCH_HIT_SLOP_CLASS,
                showPrimaryStop || stopping
                  ? "oc-btn-primary-craft bg-primary text-primary-fg"
                  : canSend
                    ? swarmMode
                      ? "oc-btn-accent-craft bg-accent text-accent-fg"
                      : "oc-btn-primary-craft bg-primary text-primary-fg"
                    : swarmMode
                      ? "border border-accent/25 bg-accent-soft/75 text-accent/70"
                      : "bg-hover text-faint",
              )}
            >
              {stopping || submitting ? (
                <Loader2 size={15} strokeWidth={2} className="animate-spin" />
              ) : showPrimaryStop ? (
                <Square size={11} strokeWidth={2} className="fill-current" />
              ) : (
                <ArrowUp size={16} strokeWidth={2.2} />
              )}
            </button>
          </div>
        </div>
      </div>
    </>
  );

  return (
    <div className="mx-auto w-full max-w-3xl px-3 sm:px-4">
      {banner}
      <div className="relative">
      {slashMenuOpen && (
        <div
          id={slashMenuId}
          role="listbox"
          aria-label="快捷指令与技能"
          data-testid="composer-slash-menu"
          className="oc-surface-popover absolute inset-x-0 bottom-full z-[var(--z-popover-inline)] mb-2 max-h-72 overflow-y-auto rounded-2xl p-1.5 animate-in"
        >
          {slashMatches.map((item, idx) => {
            const active = idx === activeSlashIndex;
            if (item.kind === "skill") {
              const alreadySelected = selectedSkillNames.has(item.slug);
              return (
                <button
                  key={`skill:${item.slug}`}
                  id={`${slashMenuId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-slash-cmd={item.cmd}
                  data-slash-skill={item.slug}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setSlashIndex(idx)}
                  onClick={() => applySlashItem(item)}
                  className={cn(
                    "flex min-h-9 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-meta transition-colors [@media(hover:none)]:min-h-11",
                    active
                      ? "bg-hover text-fg"
                      : "text-muted hover:bg-hover/70 hover:text-fg",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "oc-icon-badge size-6 shrink-0 rounded-md",
                      active && "oc-icon-badge-accent",
                    )}
                  >
                    <SolarIcon name="skills" size={14} tone={active ? "inherit" : "semantic"} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-1.5">
                      <span className="truncate font-semibold text-fg">{item.title}</span>
                      <span className="shrink-0 font-mono text-caption text-accent">{item.cmd}</span>
                    </span>
                    {item.summary && (
                      <span className="mt-0.5 block truncate text-caption text-muted">
                        {item.summary}
                      </span>
                    )}
                  </span>
                  {alreadySelected && (
                    <Check size={13} strokeWidth={2} aria-hidden className="shrink-0 text-accent" />
                  )}
                  {active && (
                    <kbd aria-hidden className="oc-kbd hidden shrink-0 sm:inline-flex">
                      ↵
                    </kbd>
                  )}
                </button>
              );
            }
            return (
              <button
                key={`cmd:${item.cmd}`}
                id={`${slashMenuId}-opt-${idx}`}
                type="button"
                role="option"
                aria-selected={active}
                data-slash-cmd={item.cmd}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setSlashIndex(idx)}
                onClick={() => applySlashItem(item)}
                className={cn(
                  "flex min-h-9 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-meta transition-colors [@media(hover:none)]:min-h-11",
                  active
                    ? "bg-hover text-fg"
                    : "text-muted hover:bg-hover/70 hover:text-fg",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "oc-icon-badge size-6 rounded-md font-mono text-caption font-semibold",
                    active && "oc-icon-badge-accent",
                  )}
                >
                  /
                </span>
                <span className="shrink-0 font-mono font-semibold text-accent">{item.label}</span>
                <span className="min-w-0 flex-1 truncate text-caption text-muted">{item.desc}</span>
                {active && (
                  <kbd aria-hidden className="oc-kbd hidden shrink-0 sm:inline-flex">
                    ↵
                  </kbd>
                )}
              </button>
            );
          })}
        </div>
      )}
      {hasTray ? (
        <div
          className={cn(
            "group/tray-stack relative isolate transition-[padding] duration-200 motion-reduce:transition-none",
            trayStackDepth === 1 && "pt-[8px]",
            trayStackDepth >= 2 && "pt-[14px]",
          )}
        >
          {trayStackDepth >= 2 && (
            <div
              aria-hidden="true"
              data-testid="composer-tray-peek-2"
              className="pointer-events-none absolute left-1/2 top-[1px] z-0 h-[22px] w-[calc(100%-68px)] -translate-x-1/2 rounded-t-[15px] border border-b-0 border-fg/[0.09] bg-[color-mix(in_srgb,var(--fg)_8.8%,var(--bg))] shadow-[inset_0_1px_0_rgba(255,255,255,0.55)] transition-transform duration-200 ease-out motion-reduce:transition-none dark:border-fg/[0.105] dark:bg-[color-mix(in_srgb,var(--fg)_10.5%,var(--sidebar))] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] [@media(hover:hover)]:group-has-[[data-testid=composer-tray-header]:hover]/tray-stack:-translate-y-[4px]"
            />
          )}
          {trayStackDepth >= 1 && (
            <div
              aria-hidden="true"
              data-testid="composer-tray-peek-1"
              className={cn(
                "pointer-events-none absolute left-1/2 z-[1] h-[26px] w-[calc(100%-34px)] -translate-x-1/2 rounded-t-[17px] border border-b-0 border-fg/[0.105] bg-[color-mix(in_srgb,var(--fg)_6%,var(--bg))] shadow-[0_-1px_4px_rgba(0,0,0,0.025),inset_0_1px_0_rgba(255,255,255,0.72)] transition-transform duration-200 ease-out motion-reduce:transition-none dark:border-fg/[0.13] dark:bg-[color-mix(in_srgb,var(--fg)_7.5%,var(--sidebar))] dark:shadow-[0_-1px_6px_rgba(0,0,0,0.22),inset_0_1px_0_rgba(255,255,255,0.08)] [@media(hover:hover)]:group-has-[[data-testid=composer-tray-header]:hover]/tray-stack:-translate-y-[2.5px]",
                trayStackDepth >= 2 ? "top-[7px]" : "top-[1px]",
              )}
            />
          )}
          <div
            data-testid="composer-shell"
            data-swarm={swarmMode ? "true" : undefined}
            className={cn(
              "oc-composer-tray relative z-[2] rounded-[22px] p-1",
              !hasGuaranteedTray &&
                "has-[[data-testid=composer-project-slot]:empty]:border-transparent has-[[data-testid=composer-project-slot]:empty]:bg-transparent has-[[data-testid=composer-project-slot]:empty]:p-0 has-[[data-testid=composer-project-slot]:empty]:shadow-none",
              dragActive && "ring-2 ring-ring",
            )}
            {...shellDragProps}
          >
            {resolvedTrayItems.length > 0 && (
              <ComposerTrayBar
                items={resolvedTrayItems}
                expanded={trayExpanded}
                onExpandedChange={setTrayExpanded}
                className={!hasGuaranteedTrayItems ? "has-[[data-testid=composer-project-slot]:empty]:hidden" : undefined}
              />
            )}
            {visibleGoal && onSetGoal && onGoalAction && (
              <LazyBoundary fallback={<div className="min-h-8" aria-hidden />}>
                <ComposerGoalCard
                  goal={visibleGoal}
                  mode={goalCardMode}
                  onModeChange={setGoalCardMode}
                  editFocusNonce={goalEditFocusNonce}
                  disabled={disabled}
                  onSet={onSetGoal}
                  onAction={onGoalAction}
                  className={resolvedTrayItems.length > 0 && hasGuaranteedTrayItems ? "border-t border-border/45" : undefined}
                />
              </LazyBoundary>
            )}
            <div
              data-swarm={swarmMode ? "true" : undefined}
              className="oc-composer-dock rounded-[18px] bg-surface"
            >
              {dockBody}
            </div>
          </div>
        </div>
      ) : (
        <div
          data-testid="composer-shell"
          data-swarm={swarmMode ? "true" : undefined}
          className={cn(
            "oc-composer-dock rounded-2xl bg-surface",
            dragActive && "ring-2 ring-ring",
          )}
          {...shellDragProps}
        >
          {dockBody}
        </div>
      )}
      </div>
      {/* 语音状态(录音/转写/错误)常驻 live region(C-19):容器随 voiceEnabled 常在、内容变化才被读屏播报;
          无内容时 sr-only 不占位。 */}
      {voiceEnabled && (
        <output
          aria-live="polite"
          data-testid="composer-voice-status"
          className={cn(
            "flex min-h-[30px] items-center justify-end px-1.5 py-1.5 text-caption",
            !voiceStatus && "sr-only",
          )}
        >
          {voiceStatus}
        </output>
      )}

      {voiceToggleNonce > 0 && (
        <LazyBoundary fallback={null}>
          <ComposerVoiceController
            toggleNonce={voiceToggleNonce}
            getToken={getVoiceToken}
            onText={onVoiceText}
            onError={onVoiceErr}
            onStateChange={setVoiceState}
          />
        </LazyBoundary>
      )}
      {/* 图片附件灯箱:点击缩略图才按需加载，不进首屏包。 */}
      {preview && (
        <LazyBoundary fallback={null}>
          <ComposerImageLightbox preview={preview} onClose={() => setPreview(null)} />
        </LazyBoundary>
      )}
    </div>
  );
}
