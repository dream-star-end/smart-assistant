/**
 * P5 非工具卡（Aurora 全新设计）。消费 lib/chat/model.ts 的 ChatMessage，复用
 * Markdown / ui 原语 / 设计 token。tool 卡委托 ToolCardSlot（另一 agent 实现），
 * agent-group / permission 在各自文件。
 */
import {
  AlertTriangle,
  BookmarkPlus,
  Brain,
  ChevronRight,
  Check,
  Copy,
  FileText,
  Globe,
  Hash,
  History,
  Info,
  ListTodo,
  RotateCcw,
  Sparkles,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Quote,
  Square,
  Target,
  Type,
  Volume2,
  Wallet,
  Wand2,
  X,
} from "lucide-react";
import { normalizeTurnErrorCode } from "@openclaude/protocol/turnErrorTaxonomy";
import { createContext, memo, useContext, useEffect, useId, useRef, useState } from "react";
import type { BlankProbeReport as TimelineBlankReport } from "../../lib/chat/timelineBlankProbe";
import type { ChatMessage } from "../../lib/chat/model";
import {
  formatDurationSeconds,
  insufficientCreditsCopy,
  isSilentTurnErrorCode,
  isSystemCallbackUserTurn,
  problemCardPresentation,
  speechLangFor,
  summarizeSystemCallbackUserTurn,
} from "../../lib/chat/pure";
import {
  isModelSwitchConfirmationNotice,
  isModelSwitchConfirmationReason,
  MODEL_SWITCH_CONFIRMATION_CTA_LABEL,
} from "../../lib/chat/recoveryNotices";
import { BRAND } from "../../lib/brand";
import { STATUS } from "../../lib/ui/statusTone";
import {
  CONTINUE_PROMPT,
  defaultCollapsed,
  errorPresentation,
  isErrorCardHeld,
  isLegacyRequestTooLargeDiagnostic,
  isLive,
  isSealedDispatchFailure,
  isStaleSoftBoxReplaySnapshot,
  stripMarkdown,
} from "../../lib/chat/render";
import { contextRebuiltDividerLabel } from "../../lib/chat/contextRebuilt";
import { canRenderPrimaryAssistantMarkdown, normalizeLegacyVisibleFallback } from "../../lib/chat/sanitizeChatMessages";
import { readUserError } from "../../lib/userErrorView";
// 从 lib 取(不是 settings/SubscriptionDialog):红卡在首屏同步渲染,静态引订阅弹窗会把弹窗 +
// 支付入口一并钉进入口闭包(2026-09-17 first-screen-budget 超限修复)。
import { lastKnownSubscriptionPaid } from "../../lib/subscribeIntent";
import { thinkingSegments, thinkingSummaryTitle } from "../../lib/thinkingText";
import { reportClientFrictionOnce } from "../../lib/clientFriction";
import { cn, groupDigits } from "../../lib/utils";
import { useUiPlainText } from "../../lib/iuiPlainText";
import { Markdown } from "../Markdown";
import { hasMarkdownDefinitions, hasStatefulBlock, splitLiveMarkdown } from "./liveMarkdownChunks";
import { OptionsGroupFooter, OptionsGroupProvider } from "../optionsGroup";
import {
  Alert,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  TimeAgo,
  useToast,
} from "../ui";
import { Notice } from "../ui/Notice";
import { formatDate } from "../ui/TimeAgo";
import type { ErrorNoticeActionsInput } from "./errorNoticeActions";
import { ErrorNotice } from "./lazyTurnErrorNotice";
import { mergedFailureCauseNote, mergedFailureTechnicalDetail } from "./recoveryTimelineReconcile";
import { agentDisplayName } from "./agentNames";
import { DelegateProcessListLazy } from "./lazyTimelineCards";
import { Media } from "./media";
import { useProcessStep } from "./processStep";
import { StepMetaBadge } from "./stepDuration";
import { ResponseRatingCard } from "./ResponseRating";
import { TurnActivity, type TurnActivityInfo } from "./TurnActivity";
import {
  delegateTokenUsage,
  TokenUsageBadge,
  type DisplayTokenUsage,
} from "./tokenUsage";
import {
  parseUserContextChips,
  type UserContextChip,
} from "./userContextChips";

export { parseUserContextChips, type ParsedUserContext, type UserContextChip, type UserContextChipKind } from "./userContextChips";

/** 渲染上下文。turnActivity=当前活跃会话本轮活动快照（流式空正文分支的阶段反馈源）。*/
export type RenderCtx = {
  isLast: boolean;
  sending: boolean;
  turnActivity?: TurnActivityInfo | null;
  /** 是否属于当前活跃段(最后一条 user 之后)。与 sending 联合门控 MetaRow:团队模式下
   *  队长引擎收笔后 gateway 还要跑审查编排,积分/请求ID 尾注若此刻就出现会制造"回合已
   *  结束"的错觉(2026-07-07 boss 反馈)——终态帧到达(sending=false)才渲染。 */
  inActiveTurn?: boolean;
  /** 该行是否为「所在轮末条 assistant 正文」(轮边界判定收口在 turnSegment.ts)。仅它渲染
   *  评价反馈行 —— 一轮里穿插的中间文本回复不再各自带"这条回复怎么样?"(boss 07-11)。
   *  缺省 false(非 assistant / 单条兜底路径不渲染评价行,与历史一致)。 */
  turnFinalAssistant?: boolean;
  /** MessageList 以稳定 footer 独占本轮活动提示，避免 assistant/tool/thinking
   *  角色切换时反复挂卸同一行。单卡调用方缺省仍保留原行为。 */
  activityInFooter?: boolean;
};

/** 逐条反馈上下文（请求ID + 关联键 + 可见短摘录），由消息反馈弹窗按白名单消费。 */
export type FeedbackContext = {
  traceId: string | null;
  messageId: string;
  role: string;
  errorCode: string | null;
  textPreview: string;
};

export type CardCallbacks = {
  onRegenerate?: () => void;
  onContinue?: () => void;
  onTopUp?: () => void;
  /** 当前是否付费订阅。缺省按免费用户引导开通 Lite。 */
  subscriptionPaid?: boolean;
  /** Optional access token for conversion-funnel telemetry (exhausted card/CTA). */
  getToken?: () => string | null | undefined;
  /** context_too_long 类:在新会话中延续目标(导航非重发,同 onTopUp 不受末轮门控)。 */
  onStartNewSession?: () => void;
  /** OCV5-840: context_too_long 类主动作 — 一键压缩当前会话并继续。 */
  onCompactSession?: () => void;
  onFeedback?: (ctx: FeedbackContext) => void;
  onFirstTextPaint?: (input: {
    traceId: string;
    sessionId: string;
    clientMessageId: string;
    latencyMs: number;
    backgroundAtFrame: boolean;
    visibilityState?: DocumentVisibilityState;
    wasHidden?: boolean;
    hiddenDurationMs?: number;
    visibleLatencyMs?: number;
    visibilityPath?:
      | "visible"
      | "hidden_during_wait"
      | "hidden_at_frame"
      | "hidden_during_paint"
      | "hidden_at_paint";
    visibilityReason?: string;
  }) => void;
  /** INC-20260905-TIMELINE-BLANK: viewport had no painted timeline row for
   *  several consecutive samples. Bounded geometry only, never message text. */
  onTimelineBlank?: (input: { sessionId?: string; report: TimelineBlankReport }) => void;
  /** 重试一条发送失败的用户消息（复用原 payload 走既有发送入口原地重发）。*/
  onRetrySend?: (msg: ChatMessage) => void;
  /** 模型切换首轮费用确认被拒/暂停时的一键重试并确认费用入口。 */
  onRetryModelSwitchConfirmation?: (target?: {
    sourceClientMessageId?: string;
    message?: ChatMessage;
  }) => void;
  /** Resume an executed interrupted turn as one new, deduplicated user turn. */
  onContinueInterrupted?: (error: ChatMessage) => void;
  /** Truthful checkpoint gate: original routing + durable process evidence. */
  resolveInterruptedContinuation?: (error: ChatMessage) => ChatMessage | undefined;
  /** 把 user / assistant 消息的精确快照带回 Composer。 */
  onQuote?: (msg: ChatMessage) => void;
  /** 把用户原文放回输入框，改完发送即新 turn（不删原消息、不原地替换）。 */
  onEditResend?: (msg: ChatMessage) => void;
  /** 排队中的消息：收回输入框，并从队列里拿掉，避免稍后又自动发出。 */
  onEditQueued?: (msg: ChatMessage) => void;
  /** 排队中的消息：直接从队列里删掉，不发了。 */
  onDeleteQueued?: (msg: ChatMessage) => void;
  /** 排队中的消息：停掉当前这轮，马上发这一条。 */
  onSendQueuedNow?: (msg: ChatMessage) => void;
  /** 打开顶栏模型选择器（红卡「切换模型」）。 */
  onOpenModelPicker?: () => void;
  /** 按需读取并验证一条超大 immutable record；可能展开为多个 runtime events。 */
  onFetchTapeRecordPayload?: (
    tapeId: string,
    recordOrdinal: number,
    expected: { recordId: string; role: string; contentSha256?: string },
    signal?: AbortSignal,
  ) => Promise<ChatMessage[] | null>;
  /** 同一页面内已校验 tape payload；虚拟行 remount 首帧直接复用。 */
  onPeekTapeRecordPayload?: (
    tapeId: string,
    recordOrdinal: number,
    expected: { recordId: string; role: string; contentSha256?: string },
  ) => ChatMessage[] | null;
  /** 按需读取并校验一条超长 user 消息；不要求 tape id/ordinal。 */
  onFetchUserMessagePayload?: (
    messageId: string,
    expected: { recordId: string; role: string; contentSha256?: string },
    signal?: AbortSignal,
  ) => Promise<ChatMessage[] | null>;
  /** 同一页面内已校验 user payload；虚拟行 remount 首帧直接复用。 */
  onPeekUserMessagePayload?: (
    messageId: string,
    expected: { recordId: string; role: string; contentSha256?: string },
  ) => ChatMessage[] | null;
  /** Locate the exact failed source for editing. Error execution uses the
   * continuation resolver and never falls back to regenerating another task. */
  resolveRetryTarget?: (clientMessageId: string) => ChatMessage | undefined;
  /** P5b:把一条已完成的回答存到所在项目（「记住这条」= 项目记忆，「存为项目技能」）。
   *  App 只在 OC_P5_CHIPS 打开、会话属于有看板的项目、非 demo 时提供；缺省不出这两个入口。 */
  onSaveToProject?: (msg: ChatMessage, kind: "memory" | "skill") => void;
};

function buildFeedbackCtx(m: ChatMessage): FeedbackContext {
  return {
    traceId: m.usage?.traceId ?? m._mergedFailureCause?.requestId ?? null,
    messageId: m.id,
    role: m.role,
    errorCode: m._errorCode ?? m._mergedFailureCause?.errorCode ?? readUserError(m._userError)?.code ?? null,
    textPreview: (m.text || "").slice(0, 120),
  };
}

/** 剪贴板不可用(http 非安全上下文 / 权限被拒)时给用户一句可行动的提示,不再静默吞掉。 */
export const COPY_FAILED_TOAST = "复制失败，请手动选中文本复制";

// ─── 复制按钮（富文本 / 纯文本） ───────────────────────────────────────
function CopyIconButton({
  getText,
  label,
  icon,
  variant,
}: {
  getText: () => string;
  label: string;
  icon: React.ReactNode;
  /** 助手动作条用 muted,与 👍👎 / 更多同一灰度。 */
  variant?: "ghost" | "muted";
}) {
  const [done, setDone] = useState(false);
  const toast = useToast();
  return (
    <IconButton
      aria-label={label}
      title={label}
      size="sm"
      shape="square"
      variant={variant}
      className={cn(
        "oc-btn-tactile [@media(hover:none)]:size-11",
        done && "text-success hover:text-success",
      )}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(getText());
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          toast(COPY_FAILED_TOAST, "error");
        }
      }}
    >
      {done ? <Check size={15} strokeWidth={2} className="oc-check-pop" /> : icon}
    </IconButton>
  );
}

// ─── 请求ID 芯片 + 计费 meta ───────────────────────────────────────────
function ReqIdChip({ traceId }: { traceId: string }) {
  const [copied, setCopied] = useState(false);
  const toast = useToast();
  return (
    <button
      type="button"
      title={`请求ID ${traceId}（点击复制，用于反馈/排查）`}
      aria-label={`复制请求ID ${traceId}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(traceId);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          toast(COPY_FAILED_TOAST, "error");
        }
      }}
      // 触屏 44px 命中(a11y-B messages#2);桌面维持 20px 胶囊。
      className={cn(
        "oc-btn-tactile -mx-1.5 inline-flex items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 font-mono text-caption transition-colors [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3",
        copied
          ? "border-success/30 bg-success-soft text-success"
          : "text-faint hover:border-border/70 hover:bg-hover hover:text-muted",
      )}
    >
      {copied ? <Check size={11} strokeWidth={2} className="oc-check-pop" /> : null}
      {copied ? "已复制" : `#${traceId.slice(0, 8)}`}
    </button>
  );
}

/** 时间 · 积分 · 请求ID 同一行。时间用 caption:超过 30 天的绝对日期不能继承正文 16px。
 *  token 计数留在消息上给定价和上下文，最终回答底部不再打印。
 *  OCV5-359:有动作条时它只在桌面 hover 时于行尾淡显(明细常驻「更多」菜单);
 *  没有动作条的行(空正文错误 / 静默卡)仍常显。 */
function MetaRow({ msg }: { msg: ChatMessage }) {
  const { traceId, credits, showCredits, waived, showTime } = metaFacts(msg);
  if (!traceId && !showCredits && !waived && !showTime) return null;
  return (
    <div data-testid="assistant-meta" className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-faint">
      {showTime && (
        <time dateTime={new Date(msg.ts).toISOString()} className="whitespace-nowrap text-caption">
          <TimeAgo value={msg.ts} format="relative" tooltip className="text-caption text-faint" />
        </time>
      )}
      {waived && (
        <Badge tone="success" aria-label="本轮已免单">
          <Wallet size={11} /> 已免单
        </Badge>
      )}
      {showCredits && (
        <span aria-label={`消耗 ${credits} 积分`} className="inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
          <Wallet size={11} aria-hidden="true" /> {groupDigits(credits!)} 积分
        </span>
      )}
      {traceId && <ReqIdChip traceId={traceId} />}
    </div>
  );
}

// ─── 朗读（浏览器原生 SpeechSynthesis，无后端 TTS 依赖；不支持的浏览器不出这一项） ───
// 状态挂在动作条上(不在菜单项里):菜单关闭后菜单内容会卸载,朗读却要继续,
// 正在念时动作条另露一个「停止朗读」图标,用户不必再打开菜单去找。
function useSpeech(getText: () => string) {
  const [speaking, setSpeaking] = useState(false);
  const speechRun = useRef(0);
  const supported = typeof window !== "undefined" && "speechSynthesis" in window;
  // 卸载时停掉本条朗读，避免离开后还在念。
  useEffect(() => {
    return () => {
      speechRun.current += 1;
      if (supported) window.speechSynthesis.cancel();
    };
  }, [supported]);
  const toggle = () => {
    if (!supported) return;
    const synth = window.speechSynthesis;
    if (speaking) {
      speechRun.current += 1;
      synth.cancel();
      setSpeaking(false);
      return;
    }
    const text = getText().trim();
    if (!text) return;
    const run = speechRun.current + 1;
    speechRun.current = run;
    synth.cancel(); // 停掉其它正在念的消息（全局单例）
    setSpeaking(true);
    const speakFrom = (start: number) => {
      if (speechRun.current !== run) return;
      if (start >= text.length) {
        setSpeaking(false);
        return;
      }
      let end = Math.min(start + 1_500, text.length);
      // 不在 UTF-16 代理对中间切块。块长只是浏览器队列的传输量子，不是总量上限。
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end -= 1;
      const utterance = new SpeechSynthesisUtterance(text.slice(start, end));
      // 英文回答用中文语音会逐字母拼读;按正文语言粗判(lib/chat/pure.speechLangFor)。
      utterance.lang = speechLangFor(text);
      utterance.onend = () => speakFrom(end);
      utterance.onerror = () => {
        if (speechRun.current === run) setSpeaking(false);
      };
      synth.speak(utterance);
    };
    speakFrom(0);
  };
  return { supported, speaking, toggle };
}

// ─── 触屏动作行折叠 ───────────────────────────────────────────────────────
// 桌面:hover 露出整排动作(无预留高度以外的视觉噪音)。触屏没有 hover,原先整排 44px 图标
// 对**每条**消息常显,长会话里 1 行正文配 3 行 chrome。现在触屏默认只露一个 44px「更多」开关,
// 点开才展开整排。现在只剩用户气泡在用;助手回复改走下方 MessageActions 的「更多」菜单(OCV5-359)。
// jsdom 无 CSS,开关与整排同时存在于 DOM,既有按钮断言不受影响。
function TouchActionRow({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const [open, setUserOpen] = useState(false);
  return (
    <div className={cn("mt-1.5 flex items-center gap-0.5", className)}>
      <IconButton
        aria-label={open ? "收起操作" : "更多操作"}
        title={open ? "收起操作" : "更多操作"}
        aria-expanded={open}
        size="sm"
        shape="square"
        className="oc-btn-tactile hidden [@media(hover:none)]:inline-flex"
        onClick={() => setUserOpen(!open)}
      >
        {open ? <X size={15} strokeWidth={1.75} /> : <MoreHorizontal size={15} strokeWidth={1.75} />}
      </IconButton>
      <div
        className={cn(
          "flex items-center gap-0.5 rounded-md opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:hover)]:border [@media(hover:hover)]:border-border/75 [@media(hover:hover)]:bg-surface/95 [@media(hover:hover)]:p-0.5",
          open ? "[@media(hover:none)]:opacity-100" : "[@media(hover:none)]:hidden",
        )}
      >
        {children}
      </div>
    </div>
  );
}

// ─── 助手回复动作条（OCV5-359） ─────────────────────────────────────────────
// 一条安静的图标行:复制 · 👍 · 👎 · 更多(⋯)。其余一律收进「更多」菜单:
//   复制纯文本 / 朗读 / 引用 / 重新生成 / 反馈 → 存到项目(记住这条 / 存为项目技能,P5 开关门控)
//   → 本条明细(时间 · 积分 · 请求ID,可复制)。
// 原先两行(动作 + 两个常显药丸 / 时间 · 积分 · #id · 「这条回复怎么样?」 + 👍👎)对每条回答都铺开,
// 运营反馈「太多了，不太友好」。
//
// 显隐:最新一条回答(末轮末条)常显;更早的回答在桌面(能 hover 的设备)默认透明,
// hover / 键盘焦点进入 / 菜单打开 / 点踩补充区展开时显出。只改 opacity、不改 display,
// 行高始终预留,出现时不跳。触屏没有 hover:整行常显 —— 现在只剩 4 个淡色图标,
// 「点一下消息才露出」既难发现、又会和选字/点链接抢手势,收益不抵代价。
// 时间 · 积分 · 请求ID 在桌面 hover 时于行尾淡显,触屏只在菜单里。
type MetaFacts = {
  traceId?: string;
  credits?: string;
  showCredits: boolean;
  waived: boolean;
  showTime: boolean;
  any: boolean;
};

function metaFacts(msg: ChatMessage): MetaFacts {
  const traceId = msg.usage?.traceId || undefined;
  const credits = msg.usage?.costCredits;
  const waived = msg.usage?.waived === true;
  // 计费仅在有正向扣费时展示（"0"/负数/缺省不展示）；免单轮改展示「已免单」。
  const showCredits = !waived && !!credits && /^\d+$/.test(credits) && credits !== "0";
  const showTime = Boolean(msg.ts);
  return {
    traceId,
    credits,
    showCredits,
    waived,
    showTime,
    any: Boolean(traceId) || showCredits || waived || showTime,
  };
}

/** 「更多」菜单底部的本条明细:一行 caption(时间 · 积分),下面一项「复制请求 ID」。 */
function MetaMenuSection({ msg }: { msg: ChatMessage }) {
  const f = metaFacts(msg);
  const toast = useToast();
  const facts: React.ReactNode[] = [];
  if (f.showTime) {
    facts.push(
      <time key="t" dateTime={new Date(msg.ts).toISOString()} title={formatDate(msg.ts, "full")}>
        {formatDate(msg.ts, "relative")}
      </time>,
    );
  }
  if (f.waived) facts.push(<span key="w">已免单</span>);
  if (f.showCredits) {
    facts.push(
      <span key="c" aria-label={`消耗 ${f.credits} 积分`}>
        {groupDigits(f.credits!)} 积分
      </span>,
    );
  }
  return (
    <>
      {facts.length > 0 && (
        <div
          data-testid="assistant-meta-menu"
          className="flex flex-wrap items-center gap-x-1.5 px-2.5 pb-1 pt-1.5 text-caption tabular-nums text-faint"
        >
          {facts.map((node, i) => (
            <span key={i} className="inline-flex items-center gap-x-1.5">
              {i > 0 && <span aria-hidden="true">·</span>}
              {node}
            </span>
          ))}
        </div>
      )}
      {f.traceId && (
        <DropdownMenuItem
          aria-label={`复制请求ID ${f.traceId}`}
          title={`请求ID ${f.traceId}（用于反馈/排查）`}
          className="text-meta text-muted"
          onSelect={async () => {
            try {
              await navigator.clipboard.writeText(f.traceId!);
              toast("已复制请求ID", "success");
            } catch {
              toast(COPY_FAILED_TOAST, "error");
            }
          }}
        >
          <Hash size={13} className="shrink-0 text-faint" aria-hidden="true" />
          复制请求 ID
          <span className="ml-auto font-mono text-caption text-faint">{f.traceId.slice(0, 8)}</span>
        </DropdownMenuItem>
      )}
    </>
  );
}

const MENU_ICON = "shrink-0 text-muted";

function MessageActions({
  msg,
  cb,
  showRegen,
  text,
  minimal = false,
  readOnly = false,
  latest = false,
  rating,
  onSaveToProject,
  meta = false,
  className,
}: {
  msg: ChatMessage;
  cb: CardCallbacks;
  showRegen: boolean;
  /** 复制/朗读用的正文(缺省 msg.text;失败轮的合法部分回答传 errorPresentation.bodyText)。 */
  text?: string;
  /** 只留复制/纯文本/引用(已停止 / 失败但有部分回答的行),不出朗读/重新生成/反馈/存到项目。 */
  minimal?: boolean;
  /** 只读面(教程回放 / 后台会话查看器):不出引用/重新生成/反馈/存到项目这类会写回的动作。 */
  readOnly?: boolean;
  /** 最新一条回答:动作条常显;否则桌面端 hover / 焦点时才显出(见上方注释)。 */
  latest?: boolean;
  /** 👍👎(ResponseRatingCard),只有所在轮末条回答才有。 */
  rating?: React.ReactNode;
  /** P5b「记住这条 / 存为项目技能」—— 只放在「更多」菜单里,不再常显药丸。 */
  onSaveToProject?: (msg: ChatMessage, kind: "memory" | "skill") => void;
  /** 是否带出时间 · 积分 · 请求ID(终态帧到达后才有,见 RenderCtx.inActiveTurn)。 */
  meta?: boolean;
  className?: string;
}) {
  // Intelligent UI(OCV5-361):复制/朗读拿到的是 ```ui 组件的 Markdown 版本,不是原始 JSON。
  const body = useUiPlainText(text ?? msg.text ?? "");
  const toast = useToast();
  const speech = useSpeech(() => stripMarkdown(body));
  const [menuOpen, setMenuOpen] = useState(false);
  const facts = metaFacts(msg);
  const showMeta = meta && facts.any;
  const canSpeak = !minimal && speech.supported;
  const canQuote = !readOnly && !!cb.onQuote;
  const canRegen = !minimal && !readOnly && showRegen && !!cb.onRegenerate;
  const canFeedback = !minimal && !readOnly && !!cb.onFeedback;
  const canSave = !minimal && !readOnly && !!onSaveToProject;
  const copyPlain = async () => {
    try {
      await navigator.clipboard.writeText(stripMarkdown(body));
      toast("已复制纯文本", "success");
    } catch {
      toast(COPY_FAILED_TOAST, "error");
    }
  };
  return (
    <div
      data-testid="assistant-actions"
      data-latest={latest ? "true" : "false"}
      className={cn(
        "flex min-w-0 flex-1 flex-wrap items-center gap-0.5 transition-opacity duration-150",
        // 非最新回答:桌面透明待 hover / 焦点;触屏(hover:none)恒显。菜单开着时强制可见,
        // 否则焦点进了 portal 里的菜单、鼠标一移开,触发按钮就跟着淡出。
        !latest &&
          !menuOpen &&
          !speech.speaking &&
          "opacity-0 group-hover:opacity-100 focus-within:opacity-100 has-[[data-rating-panel]]:opacity-100 [@media(hover:none)]:opacity-100",
        className,
      )}
    >
      <CopyIconButton getText={() => body} label="复制" icon={<Copy size={15} strokeWidth={1.75} />} variant="muted" />
      {latest && canQuote && (
        <IconButton
          aria-label="引用"
          title="引用"
          size="sm"
          shape="square"
          variant="muted"
          className="oc-btn-tactile [@media(hover:none)]:size-11"
          onClick={() => cb.onQuote?.(text !== undefined ? { ...msg, text } : msg)}
        >
          <Quote size={15} strokeWidth={1.75} />
        </IconButton>
      )}
      {latest && canRegen && (
        <IconButton
          aria-label="重新生成"
          title="重新生成"
          size="sm"
          shape="square"
          variant="muted"
          className="oc-btn-tactile [@media(hover:none)]:size-11"
          onClick={() => cb.onRegenerate?.()}
        >
          <RotateCcw size={15} strokeWidth={1.75} />
        </IconButton>
      )}
      {rating}
      {speech.speaking && (
        <IconButton
          aria-label="停止朗读"
          title="停止朗读"
          size="sm"
          shape="square"
          variant="muted"
          className="oc-btn-tactile bg-accent-soft text-accent hover:bg-accent-soft hover:text-accent"
          onClick={speech.toggle}
        >
          <Square size={13} strokeWidth={1.75} className="fill-current" />
        </IconButton>
      )}
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <IconButton aria-label="更多操作" title="更多操作" size="sm" shape="square" variant="muted" className="oc-btn-tactile">
            <MoreHorizontal size={15} strokeWidth={1.75} />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56" aria-label="消息操作">
          <DropdownMenuItem onSelect={copyPlain}>
            <Type size={14} className={MENU_ICON} aria-hidden="true" />
            复制纯文本
          </DropdownMenuItem>
          {canSpeak && (
            <DropdownMenuItem onSelect={speech.toggle}>
              {speech.speaking ? (
                <Square size={13} className={cn(MENU_ICON, "fill-current")} aria-hidden="true" />
              ) : (
                <Volume2 size={14} className={MENU_ICON} aria-hidden="true" />
              )}
              {speech.speaking ? "停止朗读" : "朗读"}
            </DropdownMenuItem>
          )}
          {canQuote && (
            <DropdownMenuItem
              // The quote carries the text this row copies (partial answer / stopped turn's text).
              onSelect={() => cb.onQuote?.(text !== undefined ? { ...msg, text } : msg)}
            >
              <Quote size={14} className={MENU_ICON} aria-hidden="true" />
              引用
            </DropdownMenuItem>
          )}
          {canRegen && (
            <DropdownMenuItem onSelect={() => cb.onRegenerate?.()}>
              <RotateCcw size={14} className={MENU_ICON} aria-hidden="true" />
              重新生成
            </DropdownMenuItem>
          )}
          {canFeedback && (
            <DropdownMenuItem onSelect={() => cb.onFeedback?.(buildFeedbackCtx(msg))}>
              <MessageSquare size={14} className={MENU_ICON} aria-hidden="true" />
              反馈
            </DropdownMenuItem>
          )}
          {canSave && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid="project-save-memory"
                onSelect={() => onSaveToProject?.(msg, "memory")}
              >
                <BookmarkPlus size={14} className={MENU_ICON} aria-hidden="true" />
                记住这条
              </DropdownMenuItem>
              <DropdownMenuItem
                data-testid="project-save-skill"
                onSelect={() => onSaveToProject?.(msg, "skill")}
              >
                <Wand2 size={14} className={MENU_ICON} aria-hidden="true" />
                存为项目技能
              </DropdownMenuItem>
            </>
          )}
          {showMeta && (
            <>
              <DropdownMenuSeparator />
              <MetaMenuSection msg={msg} />
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {/* 桌面:时间 · 积分 · #id 在行尾淡显,只在 hover / 键盘焦点时出现(opacity,不占新行);
          触屏没有 hover,整块 display:none,明细只在「更多」菜单里。 */}
      {showMeta && (
        <div className="ml-auto hidden min-w-0 pl-3 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:hover)]:flex">
          <MetaRow msg={msg} />
        </div>
      )}
    </div>
  );
}

// ═══════════════ user ═══════════════
// 只标注**过渡态**与失败:「已回复」是每条历史用户消息的终态,助手回复本身就是证据,再标一遍
// 只剩噪音;「已读」同理。只有容器接单确认后才显示「已送达」。
// status=sent 不足以说明这一点:停止、服务重启中断、重复受理、自动恢复源轮都把行落定成 sent,
// 回复开始后的软重试 / 停止收尾也会把 read 写回 sent。所以「已送达」另由调用方给 awaitingReply。
const USER_STATUS_LABEL: Record<string, string> = {
  sending: "发送中",
  queued: "还在等上一项",
  sent: "已受理",
  error: "发送失败",
};

function UserContextChipsRow({
  chips,
  hasBody,
}: {
  chips: readonly UserContextChip[];
  hasBody: boolean;
}) {
  return (
    <div
      data-testid="user-context-chips"
      className={cn("flex flex-wrap items-center gap-1.5", hasBody && "mb-2")}
    >
      {chips.map((chip, idx) => {
        const toneClass =
          chip.kind === "website"
            ? "border-info/30 bg-info-soft/80 text-info"
            : chip.kind === "skill"
              ? "border-accent/25 bg-accent-soft/80 text-accent"
              : "border-border/80 bg-surface/80 text-fg/85";
        return (
          <span
            key={`${chip.kind}:${chip.label}:${idx}`}
            data-testid="user-context-chip"
            data-chip-kind={chip.kind}
            title={chip.label}
            className={cn(
              "inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-caption font-medium leading-snug",
              toneClass,
            )}
          >
            {chip.kind === "website" ? (
              <Globe size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
            ) : chip.kind === "skill" ? (
              <Sparkles size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
            ) : chip.kind === "session" ? (
              <History size={11} strokeWidth={1.75} aria-hidden className="shrink-0 text-muted" />
            ) : (
              <FileText size={11} strokeWidth={1.75} aria-hidden className="shrink-0 text-muted" />
            )}
            <span className="truncate">{chip.label}</span>
          </span>
        );
      })}
    </div>
  );
}

function ReplyQuoteBlock({
  role,
  text,
}: {
  role: "user" | "assistant";
  text: string;
}) {
  const parsed = role === "user" ? parseUserContextChips(text) : null;
  const quoteText =
    parsed && parsed.chips.length > 0
      ? parsed.body || parsed.chips.map((c) => c.label).join(" · ")
      : text;
  return (
    <div
      className="mb-2 rounded-lg border-l-2 border-accent/55 bg-surface/55 px-2.5 py-1.5 text-left text-fg/80"
      data-testid="message-reply-quote"
    >
      <div className="mb-0.5 text-caption font-medium text-muted">
        {role === "assistant" ? BRAND.name : "你"}
      </div>
      <div className="line-clamp-2 whitespace-pre-wrap break-words text-meta leading-5 [overflow-wrap:anywhere]">
        {quoteText}
      </div>
    </div>
  );
}
// 叶子卡一律不 memo:重渲防抖的唯一权威是上层 MessageRenderer 的 messageSignature 比较层。
// reducer/socket 对 msg 就地 mutate(同引用),叶子层 {msg} 浅比较要么永不重渲(状态标签
// 卡死在首帧,如 user status),要么因 ctx 每帧新对象而形同虚设 —— 三种 memo 策略并存徒增
// 认知负担。sig 层已捕获全部渲染所读字段(render.ts messageSignature),叶子直接裸函数。
function SystemCallbackNoticeCard({ msg, readOnly = false }: { msg: ChatMessage; readOnly?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const summary = summarizeSystemCallbackUserTurn(msg).replace(/^系统回调\s*·\s*/, "");
  return (
    <div
      className="flex min-w-0 flex-col items-center py-2 animate-in"
      data-testid="system-callback-row"
    >
      <div className="flex w-full max-w-[85%] items-center gap-3 text-caption text-faint">
        <span aria-hidden className="h-px flex-1 bg-border/60" />
        {readOnly && msg.text ? (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="inline-flex min-w-0 items-center gap-1 text-caption leading-snug text-faint transition-colors hover:text-muted [@media(hover:none)]:min-h-11"
            data-testid="system-callback-summary"
          >
            <span className="truncate">{summary}</span>
            <ChevronRight
              size={12}
              strokeWidth={1.75}
              className={cn("shrink-0 transition-transform duration-200 ease-[var(--ease-spring)]", expanded && "rotate-90")}
            />
          </button>
        ) : (
          <span className="truncate leading-snug" data-testid="system-callback-summary">
            {summary}
          </span>
        )}
        <span aria-hidden className="h-px flex-1 bg-border/60" />
      </div>
      {readOnly && expanded && msg.text && (
        <div
          className="oc-surface-recessed mt-1.5 min-w-0 max-w-full whitespace-pre-wrap break-words rounded-xl border border-border/70 px-3.5 py-2 text-left text-caption leading-relaxed text-muted sm:max-w-[80%] [overflow-wrap:anywhere]"
          data-testid="message-text"
        >
          {msg.text}
        </div>
      )}
    </div>
  );
}

export function UserCard({
  msg,
  cb,
  failurePresentedBelow = false,
  readOnly = false,
  awaitingReply = false,
}: {
  msg: ChatMessage;
  cb?: CardCallbacks;
  /** 同一轮已有可见终态错误卡时，错误说明与重试出口由该卡独占。 */
  failurePresentedBelow?: boolean;
  /** 只读面(教程回放 / 后台会话查看器):不出「编辑」「引用」这类会写回 Composer 的动作。 */
  readOnly?: boolean;
  /** 这一轮还在进行,且这条消息下面还没有任何内容。只有这时 sent 才显示「已送达」。 */
  awaitingReply?: boolean;
}) {
  if (isSystemCallbackUserTurn(msg)) {
    return <SystemCallbackNoticeCard msg={msg} readOnly={readOnly} />;
  }
  const status = msg.status;
  // 终态标签(replied/read)不在 USER_STATUS_LABEL 里 → 不渲染。
  // 用户自己停止的待发消息保留中性说明，通过当前来源门继续。
  const cancelledByUser = status === "error" && msg._sendCancelled === true;
  const statusLabel = cancelledByUser
    ? (msg._errorDetail || "发送已取消")
    : status && (status !== "sent" || awaitingReply)
      ? status === "sent" && msg._deliveryState === "accepted" ? "已送达" : USER_STATUS_LABEL[status]
      : undefined;
  const showStatus = Boolean(statusLabel) && !(status === "error" && failurePresentedBelow);
  const needsModelSwitchConfirm = status === "error" && isModelSwitchConfirmationReason(msg._errorCode);
  const canRetrySwitchConfirm =
    needsModelSwitchConfirm &&
    !failurePresentedBelow &&
    Boolean(cb?.onRetryModelSwitchConfirmation || cb?.onRetrySend || cb?.onContinueInterrupted);
  const canContinue = status === "error" && !failurePresentedBelow && Boolean(cb?.onContinueInterrupted) &&
    (!cb?.resolveInterruptedContinuation || !!cb.resolveInterruptedContinuation(msg));
  const canQuote = !readOnly && status !== "error" && Boolean(cb?.onQuote);
  const canEdit = !readOnly && Boolean(cb?.onEditResend);
  const parsedContext = parseUserContextChips(msg.text || "");
  const hasContextChips = parsedContext.chips.length > 0;
  const displayBody = hasContextChips ? parsedContext.body : msg.text;
  const copyText = hasContextChips && parsedContext.body ? parsedContext.body : (msg.text || "");
  return (
    // OCV5-307 节奏:每轮从用户提问开始,上方多留一点呼吸(pt-3),问与答之间收紧。
    // 桌面(hover:hover)上动作条贴在气泡左侧底边、绝对定位不占高度 —— 原先它在气泡下方
    // 预留整整一行(opacity-0 也占位),问题和自己的回答之间被撑开一大段空白。触屏照旧在下方。
    // 长消息(定时续跑代发的整段提示、会话键、路径、URL)里的无空格长串:`break-words` 只在溢出时
    // 折行,不降低 min-content,items-end 的 flex 子项会被最长串撑宽、向左溢出屏幕被裁掉。
    // `overflow-wrap:anywhere` 让长串参与 min-content 计算,配合 min-w-0/max-w-full 把气泡锁在屏内。
    <div className="group flex min-w-0 flex-col items-end pt-3 animate-in" data-testid="user-row">
      <div className="relative flex min-w-0 max-w-[78%] flex-col items-end">
        <div
          className="min-w-0 max-w-full whitespace-pre-wrap break-words rounded-xl rounded-br-xs border border-border/75 bg-bubble px-4 py-2.5 text-title leading-relaxed text-fg [overflow-wrap:anywhere]"
          data-testid="message-text"
        >
          {msg._replyTo && (
            <ReplyQuoteBlock role={msg._replyTo.role} text={msg._replyTo.text} />
          )}
          {hasContextChips ? (
            <>
              <UserContextChipsRow chips={parsedContext.chips} hasBody={Boolean(displayBody)} />
              {displayBody && <div data-testid="user-message-body">{displayBody}</div>}
            </>
          ) : (
            msg.text
          )}
        </div>
        {status !== "sending" && status !== "queued" && (
          <TouchActionRow className="mt-1 [@media(hover:hover)]:absolute [@media(hover:hover)]:bottom-0.5 [@media(hover:hover)]:right-full [@media(hover:hover)]:mr-2 [@media(hover:hover)]:mt-0">
            <CopyIconButton getText={() => copyText} label="复制" icon={<Copy size={15} strokeWidth={1.75} />} />
            {canQuote && (
              <IconButton
                aria-label="引用"
                title="引用"
                size="sm"
                shape="square"
                className="oc-btn-tactile [@media(hover:none)]:size-11"
                onClick={() => cb?.onQuote?.(msg)}
              >
                <Quote size={15} strokeWidth={1.75} />
              </IconButton>
            )}
            {canEdit && (
              <IconButton
                aria-label="编辑"
                title="编辑并重新发送"
                size="sm"
                shape="square"
                className="oc-btn-tactile [@media(hover:none)]:size-11"
                onClick={() => cb?.onEditResend?.(msg)}
              >
                <Pencil size={15} strokeWidth={1.75} />
              </IconButton>
            )}
          </TouchActionRow>
        )}
      </div>
      {msg._media && msg._media.length > 0 && (
        <Media media={msg._media} className="justify-end" />
      )}
      {showStatus && (
        <div
          className={cn(
            "mt-1 flex items-center gap-2 text-caption",
            status === "error" && !cancelledByUser ? "text-danger" : "text-faint",
          )}
        >
          <span>{statusLabel}</span>
          {status === "queued" && cb?.onEditQueued && (
            <button
              type="button"
              onClick={() => cb.onEditQueued?.(msg)}
              className="inline-flex items-center rounded-full bg-card px-2 py-0.5 font-medium text-fg transition-colors hover:brightness-95 [@media(hover:none)]:min-h-11"
            >
              修改
            </button>
          )}
          {status === "queued" && cb?.onSendQueuedNow && (
            <button
              type="button"
              onClick={() => cb.onSendQueuedNow?.(msg)}
              className="inline-flex items-center rounded-full bg-card px-2 py-0.5 font-medium text-fg transition-colors hover:brightness-95 [@media(hover:none)]:min-h-11"
            >
              立即发送
            </button>
          )}
          {/* 仅当前仍可恢复的来源提供同会话继续；费用确认拒绝直达确认重试入口。 */}
          {status === "error" && (canRetrySwitchConfirm || canContinue) && (
            <button
              type="button"
              onClick={() => {
                if (canRetrySwitchConfirm) {
                  if (cb?.onRetryModelSwitchConfirmation) {
                    cb.onRetryModelSwitchConfirmation({ message: msg, sourceClientMessageId: msg.id });
                  } else if (cb?.onRetrySend) {
                    cb.onRetrySend(msg);
                  } else {
                    cb?.onContinueInterrupted?.(msg);
                  }
                  return;
                }
                cb?.onContinueInterrupted?.(msg);
              }}
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors hover:brightness-95 [@media(hover:none)]:min-h-11",
                cancelledByUser ? "bg-card text-fg" : "bg-danger-soft text-danger",
              )}
            >
              <RotateCcw size={11} /> {canRetrySwitchConfirm ? MODEL_SWITCH_CONFIRMATION_CTA_LABEL : "继续"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export { TurnStatusCard } from "./lazyTurnErrorNotice";

const LONG_MARKDOWN_STEP = 128 * 1024;
const LIVE_MARKDOWN_TAIL = 64 * 1024;

/** caret=流式光标内联在**正文最后一个文本块末尾**(Markdown 的 rehype 注入),不再作为块级容器之后
 *  的兄弟节点单独占一行。分段(hasLiveGap)时只有尾段带光标。 */
export function ProgressiveMarkdown({
  text,
  live = false,
  caret = false,
  readOnly = false,
}: {
  text: string;
  live?: boolean;
  caret?: boolean;
  readOnly?: boolean;
}) {
  const [visibleChars, setVisibleChars] = useState(LONG_MARKDOWN_STEP);
  // OCV5-421: 这条正文出生时在流式 → 一直按顶层块分段渲染(结构从挂载起不变,生成结束也不重挂)。
  // 已写完的块是独立的 memo 段,后续 delta 只重解析最后一段;段共用一个 .prose,DOM 与整段渲染相同。
  const [streamed] = useState(live);
  const headEnd = Math.min(visibleChars, text.length);
  const hasLiveGap = live && text.length > headEnd + LIVE_MARKDOWN_TAIL;
  const liveTailStart = hasLiveGap ? text.length - LIVE_MARKDOWN_TAIL : text.length;
  const primaryEnd = live && !hasLiveGap ? text.length : headEnd;
  const primary = text.slice(0, primaryEnd);
  let primaryView: React.ReactNode;
  if (streamed) {
    // 脚注 / 引用定义要整篇解析:生成结束后合回单次渲染(沿用首段 key,首段内容不重挂)。但首段之后
    // 若有选项卡 / 智能 UI / HTML 预览这类带状态的块,合并会把它们重挂、清掉用户的选择 —— 那就保持
    // 分段(脚注在重新打开会话时按整篇解析)。
    const live0 = splitLiveMarkdown(primary);
    const mergeForDefinitions = !live && live0.length > 1 && hasMarkdownDefinitions(primary)
      && !hasStatefulBlock(primary.slice(live0[0].length));
    const chunks = mergeForDefinitions ? [primary] : live0;
    let offset = 0;
    primaryView = (
      <div className="prose">
        {chunks.map((chunk, i) => {
          const key = offset;
          offset += chunk.length;
          const tail = i === chunks.length - 1;
          return (
            // 流式中的尾段不做无语言代码块的语言探测(同步跑全部语法,随长度平方增长);块一写完
            // 就进前段,按原规则高亮。
            <Markdown readOnly={readOnly} key={key} bare signMedia live={live} caret={tail && caret && !hasLiveGap}
              autoDetectCode={!(live && tail)}>
              {chunk}
            </Markdown>
          );
        })}
      </div>
    );
  } else {
    primaryView = (
      <Markdown readOnly={readOnly} signMedia live={live} caret={caret && !hasLiveGap}>
        {primary}
      </Markdown>
    );
  }
  return (
    <>
      {primaryView}
      {(hasLiveGap || (!live && headEnd < text.length)) && (
        <button
          type="button"
          onClick={() => setVisibleChars((value) => value + LONG_MARKDOWN_STEP)}
          className="mt-2 rounded-full bg-hover px-3 py-1 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11"
        >
          {hasLiveGap
            ? `继续显示中间正文（还有 ${(liveTailStart - headEnd).toLocaleString()} 个字符）`
            : "继续显示正文"}
        </button>
      )}
      {hasLiveGap && (
        <Markdown readOnly={readOnly} signMedia live caret={caret}>
          {text.slice(liveTailStart)}
        </Markdown>
      )}
    </>
  );
}

// ═══════════════ assistant ═══════════════
/** OCV5-307: set by ProcessDisclosure around an error card the turn already continued past (history only). */
export const RecoveredStepContext = createContext(false);

export function AssistantCard({
  msg: rawMsg,
  ctx,
  cb,
  tokenUsage,
  readOnly = false,
}: {
  msg: ChatMessage;
  ctx: RenderCtx;
  cb: CardCallbacks;
  tokenUsage?: DisplayTokenUsage;
  /** 只读面(教程回放 / 后台会话查看器):动作行只留复制/朗读,不出引用/重新生成/反馈。 */
  readOnly?: boolean;
}) {
  const recoveredStep = useContext(RecoveredStepContext);
  const msg = normalizeLegacyVisibleFallback(rawMsg);
  const live = isLive(msg, ctx);
  if (msg._hideUnpublishedFallback === true) return null;
  const errorCardHeld = isErrorCardHeld(msg);
  const hasError = !!msg._errorCode;
  const legacySize = isLegacyRequestTooLargeDiagnostic(msg._errorCode, msg.text);
  const effectiveCode = legacySize ? "request_too_large" : msg._errorCode;
  // Display-only compatibility. Keep persisted snapshots monotone for every other error.
  const effectiveDetail = legacySize
    ? [msg._errorDetail, msg._errorCardSnapshot?.disposition === "card"
      ? msg._errorCardSnapshot.detail : undefined].filter((value): value is string =>
      typeof value === "string" && value.length > 0).join("\n")
    : msg._errorDetail;
  const presentedError = hasError
    ? errorPresentation(effectiveCode, msg.text, effectiveDetail, msg.usage?.waived === true, {
        turnTapeComplete: msg._turnTapeComplete,
        dispatchOutcome: msg._dispatchOutcome,
      })
    : null;
  if (errorCardHeld && !presentedError?.bodyText) return null;
  // 没有错误码、只带 userError 的终态行(服务端「自动重试已停止」卡):正文换成同样的人话提示。
  const standaloneError = hasError ? undefined : readUserError(msg._userError);
  const isSyntheticEmptyNotice =
    !hasError && (msg.text ?? "").trim() === "本轮未能产出可见回复，已结束，可重试或继续";

  // ── 红卡重试 CTA 硬门(任务④)────────────────────────────────────────────────────
  // 语义(retryable/cta)从 protocol taxonomy 派生,不在组件里手写码判断。
  const normalizedCode = normalizeTurnErrorCode(effectiveCode);
  const isEmptyNoReply =
    normalizedCode === "no_response" || normalizedCode === "phantom_turn";
  // Same narrow exception as legacy size: a sealed failure must not keep
  // a frozen「结果正在收尾」title. Every other snapshot stays monotone.
  const ignoreStaleSoftSnapshot =
    isSealedDispatchFailure(msg) && isStaleSoftBoxReplaySnapshot(msg._errorCardSnapshot);
  const frozenCard = !legacySize && !ignoreStaleSoftSnapshot && msg._errorCardSnapshot?.disposition === "card"
    ? msg._errorCardSnapshot
    : undefined;
  const errorTone = frozenCard
    ? (frozenCard.tone === "yellow" ? "warning" : "danger")
    : (problemCardPresentation(normalizedCode, presentedError?.waived === true) === "yellow"
      ? "warning"
      : "danger");
  const isUserCancelled = normalizedCode === "stopped" || normalizedCode === "user_cancelled";
  const suppressErrorAlert =
    !isUserCancelled &&
    ((!legacySize && msg._errorCardSnapshot?.disposition === "silent") ||
      (!frozenCard && isSilentTurnErrorCode(normalizedCode)));
  const hasDisplayableBody = Boolean(
    (msg.text && !hasError) || (hasError && presentedError?.bodyText),
  );
  const isInsufficient = normalizedCode === "insufficient_credits";
  const shownTitle = isEmptyNoReply
    ? "这轮没有回复"
    : (frozenCard?.title ?? presentedError?.title);
  const creditsCopy = insufficientCreditsCopy(
    cb.subscriptionPaid ?? lastKnownSubscriptionPaid() ?? false,
  );
  const shownMessage = isEmptyNoReply
    ? "模型没有生成新回复。可以在当前会话继续，已完成的调用按实际用量计费。"
    : (frozenCard?.message ?? presentedError?.message);
  // W3:正文用错误目录的人话 —— 帧带的 userError 优先,否则由懒加载的错误卡按码查目录;免单 /
  // 未计费 / 收尾 / 开通引导 / 恢复被跳过这类这一轮特有的说法用 fixedBody。冻结快照按提交时的
  // userError / 目录码;旧快照没有这两项,用它当时的正文。
  const cardUserError = frozenCard ? frozenCard.userError : readUserError(msg._userError);
  const cardCode = frozenCard ? frozenCard.catalogCode : presentedError?.code;
  const cardFixedBody = frozenCard
    ? (frozenCard.userError || frozenCard.catalogCode ? undefined : frozenCard.message)
    : msg._recoverySkippedNotice ?? (isInsufficient
      ? creditsCopy.message
      : isEmptyNoReply || presentedError?.fixedMessage ? shownMessage : undefined);
  const shownDetail = frozenCard ? frozenCard.detail : presentedError?.detail;
  // Editing may reuse the exact failed source. Execution is available only for
  // the current unfinished turn, never a historical error from another task.
  const sourceUser = msg._clientMessageId ? cb.resolveRetryTarget?.(msg._clientMessageId) : undefined;
  const isLastTurn = ctx.inActiveTurn === true && !recoveredStep;
  const interruptedContinuationTarget =
    isLastTurn && !ctx.sending
      ? cb.resolveInterruptedContinuation?.(msg)
      : undefined;
  const showInterruptedContinuation =
    !!interruptedContinuationTarget &&
    !!cb.onContinueInterrupted &&
    presentedError?.code !== "attachment_total_exceeded";
  useEffect(() => {
    if (!isInsufficient) return;
    reportClientFrictionOnce(
      `chat:exhausted_card:${msg.id}`,
      {
        surface: "chat",
        stage: "exhausted_card",
        code: "EXHAUSTED_CARD",
        outcome: "succeeded",
      },
      cb.getToken?.(),
    );
  }, [isInsufficient, msg.id, cb]);
  const needsModelSwitchConfirm =
    isModelSwitchConfirmationReason(msg._recoverySkippedReason) ||
    isModelSwitchConfirmationReason(normalizedCode) ||
    isModelSwitchConfirmationNotice({
      text: msg._recoverySkippedNotice,
      reason: msg._recoverySkippedReason,
    });
  const retrySwitchConfirm =
    needsModelSwitchConfirm && isLastTurn && !ctx.sending
      ? cb.onRetryModelSwitchConfirmation
        ? () =>
            cb.onRetryModelSwitchConfirmation?.({
              message: msg,
              sourceClientMessageId: msg._clientMessageId,
            })
        : showInterruptedContinuation
          ? () => cb.onContinueInterrupted?.(msg)
          : sourceUser && cb.onRetrySend
            ? () => cb.onRetrySend?.(sourceUser)
            : undefined
      : undefined;
  const errorActions: Omit<ErrorNoticeActionsInput, "userError"> = {
      msg,
      cb,
      isLastTurn,
      waived: presentedError?.waived === true,
      editTarget: sourceUser,
      continueInterrupted: retrySwitchConfirm
        ? retrySwitchConfirm
        : showInterruptedContinuation
          ? () => cb.onContinueInterrupted?.(msg)
          : undefined,
      retryLabel: retrySwitchConfirm ? MODEL_SWITCH_CONFIRMATION_CTA_LABEL : undefined,
      topUp: isInsufficient && cb.onTopUp
        ? { label: creditsCopy.cta, intent: creditsCopy.intent }
        : undefined,
      contactAdmin: cb.onFeedback ? () => cb.onFeedback?.(buildFeedbackCtx(msg)) : undefined,
    };
  // 错误码、请求 ID、消息 ID 只进「技术详情」,默认收起。
  const mergedCauseNote = standaloneError ? mergedFailureCauseNote(msg._mergedFailureCause) : undefined;
  const technicalDetails = presentedError || standaloneError
    ? {
        code: standaloneError?.code ?? msg._errorCode,
        requestId: msg.usage?.traceId ?? msg._mergedFailureCause?.requestId,
        clientMessageId: msg._clientMessageId,
        detail: mergedFailureTechnicalDetail(msg._mergedFailureCause, standaloneError?.code ?? msg._errorCode, msg._clientMessageId, shownDetail),
      }
    : undefined;
  // Finalized immutable tapes may contain a deferred runtime batch after the
  // canonical assistant row. That transport row must still mount and decode,
  // but it must not take the current turn's regenerate action away from the
  // genuine final assistant. Direct/single-card callers retain the old
  // `isLast` fallback when no turn-final annotation is available.
  const showRegenerate = isLastTurn && (ctx.turnFinalAssistant ?? ctx.isLast);
  // MetaRow(时间 · 积分 · token · 请求ID)只在终态帧到达后出现(见 RenderCtx.inActiveTurn 注释)。
  const metaVisible = !live && !(ctx.sending && ctx.inActiveTurn);
  const positiveCharge =
    msg.usage?.waived !== true &&
    !!msg.usage?.costCredits &&
    /^\d+$/.test(msg.usage.costCredits) &&
    msg.usage.costCredits !== "0";
  // 空正文 + 静默错误卡（不画 Alert）+ 无正向扣费：底栏只剩时间/免单/trace，不挂。
  const hideOrphanSilentMeta = suppressErrorAlert && !hasDisplayableBody && !positiveCharge;
  const speakerId = (msg.agentId || msg._delegateAgentId || "").trim();
  const speaker = speakerId && speakerId !== "main" ? agentDisplayName(speakerId) : "";

  return (
    <div className="group min-w-0 animate-in" data-testid="assistant-row">
      <div className="min-w-0">
        {speaker ? (
          <p className="mb-1 text-xs text-muted" data-testid="assistant-speaker">{speaker}</p>
        ) : null}
        {msg.cronPush && (
          <div className="mb-1.5">
            <Badge tone="accent" className="max-w-full shrink whitespace-normal text-left [overflow-wrap:anywhere]">
              <Info size={11} className="shrink-0" /> {msg.cronLabel || "定时推送"}
            </Badge>
          </div>
        )}

        {/* 正文：
            - 正常回复(无 error)→ Markdown 渲染 msg.text;
            - 失败轮但模型已产出**合法部分回答**(R6:errorPresentation.bodyText,已剥离尾部终止器/
              内部串)→ 同样 Markdown 正常渲染,红卡在其下方(与 live 双卡形态一致);终止器/JSON
              内部串类正文不进这里(bodyText 为空),只由下方红卡按码文案承载;
            - 用户主动停止同样走 bodyText：已经产生的部分回答必须可见，不能因为
              stopped/user_cancelled 就整段藏掉（费用和过程都是真实发生过的）。
            - 流式已起但正文尚空 → 本轮活动指示取代裸三点。 */}
        {canRenderPrimaryAssistantMarkdown(msg, hasError, isSyntheticEmptyNotice, Boolean(standaloneError)) ? (
          <OptionsGroupProvider live={live}>
            {/* 流式光标由 Markdown(caret)内联注入到最后一个文本块末尾,不再落在正文下一行。 */}
            <ProgressiveMarkdown text={msg.text} live={live} caret={live} readOnly={readOnly} />
            <OptionsGroupFooter />
          </OptionsGroupProvider>
        ) : hasError && presentedError?.bodyText ? (
          <OptionsGroupProvider>
            <ProgressiveMarkdown text={presentedError.bodyText} readOnly={readOnly} />
            <OptionsGroupFooter />
          </OptionsGroupProvider>
        ) : live && !hasError && !ctx.activityInFooter ? (
          ctx.turnActivity ? <TurnActivity info={ctx.turnActivity} /> : <TypingDots />
        ) : null}

        {/* 合并空回复兜底卡；存量历史 _emptyTurnTimeout 若非末轮直接隐藏，不再提示过时的「刷新或同步后可见」。 */}
        {!live && (isSyntheticEmptyNotice || (msg._emptyTurn && (!msg._emptyTurnTimeout || isLastTurn))) && (
          <Alert
            tone="info"
            density="compact"
            className="oc-callout mt-2.5"
            icon={<Info size={16} strokeWidth={1.75} />}
            data-testid="empty-turn-notice"
          >
            <div className="min-w-0">
              <p className="text-body leading-5 text-fg/90">
                {msg._emptyTurnTimeout
                  ? "本轮连接曾短暂中断，未收到新回复，可直接继续对话。"
                  : "模型本轮没有产生新内容，可直接继续对话。"}
              </p>
              {isSyntheticEmptyNotice && isLastTurn && showInterruptedContinuation && (
                <div className="mt-2.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    shape="pill"
                    className="oc-btn-tactile oc-btn-secondary-craft"
                    onClick={() => cb.onContinueInterrupted?.(msg)}
                  >
                    <RotateCcw size={14} strokeWidth={1.75} /> 继续
                  </Button>
                </div>
              )}
            </div>
          </Alert>
        )}

        {/* 截断续写 banner */}
        {msg._truncated && !live && (
          <Alert tone="warning" className="oc-callout mt-2.5" icon={<AlertTriangle size={16} strokeWidth={1.75} />}>
            <div className="flex flex-1 flex-wrap items-center justify-between gap-2">
              <span>
                {msg._truncated === "pause_turn"
                  ? "模型暂停了本轮（通常因长任务超时），可让它继续。"
                  : "回复达到长度上限被截断，可让模型继续写。"}
              </span>
              {isLastTurn && (ctx.turnFinalAssistant ?? ctx.isLast) && cb.onContinue && (
                <Button
                  size="sm"
                  variant="secondary"
                  shape="pill"
                  className="oc-btn-tactile oc-btn-secondary-craft"
                  onClick={cb.onContinue}
                >
                  继续
                </Button>
              )}
            </div>
          </Alert>
        )}

        {/* 终态错误卡：自动免单用温和提示，不把平台 JSON/英文堆栈甩给用户。 */}
        {errorCardHeld ? null : isUserCancelled ? (
          // UI-3:已停止是本轮末尾的一条时间线提示(实心停止块)。当前未完成轮的「继续」留在同一条状态上。
          <output className="mt-2.5 block" aria-label="已停止生成">
            <Notice tone="stopped" title={STATUS.stopped.label} />
            {showInterruptedContinuation && (
              <div className="mt-2">
                <Button size="sm" variant="secondary" shape="pill" onClick={() => cb.onContinueInterrupted?.(msg)}>
                  继续
                </Button>
              </div>
            )}
          </output>
        ) : recoveredStep ? (
          // 本轮已恢复/越过的过程错误不再用黄色安慰横幅打扰用户。
          null
        ) : suppressErrorAlert && msg._recoverySkippedNotice ? (
          <ErrorNotice
            role="alert"
            tone="attention"
            className="mt-2.5 max-w-full [overflow-wrap:anywhere]"
            title="这句没有发出去"
            actions={() =>
              retrySwitchConfirm
                ? [{ label: MODEL_SWITCH_CONFIRMATION_CTA_LABEL, onClick: retrySwitchConfirm }]
                : showInterruptedContinuation
                  ? [{ label: "继续", onClick: () => cb.onContinueInterrupted?.(msg) }]
                  : []
            }
            details={technicalDetails}
            fixedBody={msg._recoverySkippedNotice}
          />
        ) : !suppressErrorAlert && presentedError ? (
          // 终态错误卡(W3):一句标题 + 人话正文 + 最多两个建议动作 + 收起的技术详情。
          <ErrorNotice
            role="alert"
            tone={errorTone === "danger" ? "failed" : "attention"}
            className="mt-2.5 max-w-full [overflow-wrap:anywhere]"
            title={isInsufficient && !frozenCard ? creditsCopy.title : shownTitle}
            userError={cardUserError}
            code={cardCode ?? presentedError.code}
            fixedBody={cardFixedBody}
            note={frozenCard && msg._recoverySkippedNotice && msg._recoverySkippedNotice !== shownMessage ? (
              <p data-testid="recovery-skipped-notice" className="mt-1.5">
                {msg._recoverySkippedNotice}
              </p>
            ) : undefined}
            actions={errorActions}
            details={technicalDetails}
          />
        ) : standaloneError && !live ? (
          <ErrorNotice
            role="alert"
            tone="attention"
            className="mt-2.5 max-w-full [overflow-wrap:anywhere]"
            userError={standaloneError}
            note={mergedCauseNote ? <p data-testid="merged-failure-cause" className="mt-1.5 text-muted">{mergedCauseNote}</p> : undefined}
            actions={errorActions}
            details={technicalDetails}
          />
        ) : null}

        {/* 动作条（流式中不显示，避免抖动）。OCV5-359:一条安静的图标行 —— 复制 · 👍 · 👎 · 更多;
            存到项目、时间 · 积分 · 请求ID 都收进「更多」菜单(桌面 hover 时 meta 另在行尾淡显)。
            没有动作条可挂的行(空正文的错误 / 静默卡)仍把 meta 常显在这里,否则积分无处可看。 */}
        {(() => {
          // OCV5-390: copy / more sit with the rating — once per turn, on its final answer. Text the
          // model wrote before a tool, or before the error the turn ended on, carries no action row.
          // OCV5-1101: an intermediate deliverable (e.g. htmlpreview) stays visible outside
          // ProcessDisclosure while subsequent tools are still running (`live=false`,
          // `turnFinalAssistant=true`). Keep the action row hidden until the active turn settles.
          const showActions = !live && !hasError && !standaloneError && !!msg.text && !isSyntheticEmptyNotice &&
            !recoveredStep && !(ctx.sending && ctx.inActiveTurn) &&
            (ctx.turnFinalAssistant ?? ctx.isLast ?? true);
          // OCV5-459: a user-stop row whose text went into the steps keeps copy / more like any
          // finished message; copy takes the turn's last text (_stopCopyText, view-only).
          // OCV5-1015: never show minimal actions on recovered steps inside ProcessDisclosure or
          // while the active turn is still running (e.g. automatic/manual recovery in flight).
          const minimalText = presentedError?.bodyText || (isUserCancelled ? msg._stopCopyText : undefined);
          const showMinimalActions =
            !live && hasError && !!minimalText && !recoveredStep && !(ctx.sending && ctx.inActiveTurn);
          // 中断轮仍要露出 requestId / 积分：这是 server usage 上的持久字段，
          // 刷新后跟 server-wins 回显，不能因为 stopped 就整行藏掉。
          const showMeta = metaVisible && !hideOrphanSilentMeta && !recoveredStep;
          // 逐条评价(👍👎):仅对有正文、非 error 的 assistant 回复出现,且**只挂在所在轮的末条
          // assistant 正文上**(turnFinalAssistant,轮边界判定在 turnSegment.ts)—— 一轮里穿插的
          // 中间文本回复不各自带评价(boss 07-11)。流式中 / 团队编排未终态时不出;历史各轮末条各自可评。
          // 未登录/demo 由卡内 Context 兜底隐藏。
          const showRating =
            !live && !hasError && !standaloneError && !!msg.text && !isSyntheticEmptyNotice && !isEmptyNoReply &&
            !!ctx.turnFinalAssistant && !(ctx.sending && ctx.inActiveTurn);
          // P5b：完成态（非流式、本轮已收笔）、非只读、所在轮末条回答，且 App 给了入口才进菜单。
          const showProjectSave =
            showActions && !readOnly && !!cb.onSaveToProject && !!ctx.turnFinalAssistant &&
            !(ctx.sending && ctx.inActiveTurn);
          const hasActions = showActions || showMinimalActions;
          return (
            <div
              data-testid="assistant-footer"
              className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 empty:hidden"
            >
              {showActions && (
                <MessageActions
                  msg={msg}
                  cb={cb}
                  showRegen={showRegenerate && !hasError}
                  readOnly={readOnly}
                  latest={showRegenerate}
                  meta={showMeta}
                  onSaveToProject={showProjectSave ? cb.onSaveToProject : undefined}
                  rating={
                    showRating ? (
                      <ResponseRatingCard messageId={msg.id} traceId={msg.usage?.traceId ?? null} />
                    ) : null
                  }
                  className="-ml-1.5"
                />
              )}
              {/* 用户主动停止 / 失败但模型已产出合法部分回答:正文可见就必须可留存 —— 精简动作行
                  (复制;菜单里纯文本 / 引用),不出朗读、重新生成、反馈、存到项目(那些属于完整回答)。 */}
              {showMinimalActions && (
                <MessageActions
                  msg={msg}
                  cb={cb}
                  showRegen={false}
                  text={minimalText}
                  minimal
                  readOnly={readOnly}
                  latest={isLastTurn}
                  meta={showMeta}
                  className="-ml-1.5"
                />
              )}
              {!hasActions && showMeta && <MetaRow msg={msg} />}
            </div>
          );
        })()}
      </div>
    </div>
  );
}

function TypingDots() {
  return (
    <div className="flex items-center py-1.5 text-muted" aria-label="生成中">
      <span className="oc-dots" aria-hidden>
        <span />
        <span />
        <span />
      </span>
    </div>
  );
}
export { TypingDots };

// ═══════════════ thinking（💭 折叠，多段合并） ═══════════════
// **连续的 role=thinking 行由渲染层(MessageRenderer.coalesceTeam)合并成一组**传入 `msgs`：
// 每条消息一段，逐段 sanitize（剥 `<!-- -->` 噪音）、丢空段，正文走仓内 Markdown（`**标题**`
// 渲染为粗体而非裸星号，色/字号收敛到 muted）。折叠态标题取最新段首个粗体标题作摘要。
// memo 比较键 = sig（组内各成员签名拼接，编入文本 + 流式态），reducer 就地 mutate 下防漏渲/防闪。
export const ThinkingCard = memo(
  function ThinkingCard({
    msgs,
    ctx,
    tokenUsage,
  }: {
    msgs: ChatMessage[];
    ctx: RenderCtx;
    tokenUsage?: DisplayTokenUsage;
    /** 分组渲染签名(memo 比较键)。所有调用方必须传，否则 memo 会误判为无变化。*/
    sig?: string;
  }) {
    // 组内任一行流式中 → 整卡"思考中"。thinking 的 isLive 只看 isLast&&sending（末条 thinking
    // 才可能在流；被后续内容挤下末位的 thinking 自动转完成态），故取组末条判定即代表整组。
    const live = isLive(msgs[msgs.length - 1] ?? { role: "thinking" }, ctx);
    const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
    // 默认折叠态权威仍走 render 层 defaultCollapsed（thinking：流式展开、完成折叠）；用户手动切换后本地锁定。
    // 过程时间轴里(step)默认只露「正在思考 · 标题」,思考全文要点开才看。
    const step = useProcessStep();
    const collapsed = userCollapsed ?? (step ? true : defaultCollapsed({ role: "thinking" }, ctx));
    const segments = thinkingSegments(msgs.map((m) => m.text));
    // 折叠态摘要：完成后取最新段首个粗体标题；流式中保持稳定的"思考过程"
    // （不随 delta/角色切换闪烁）。
    const summary = live ? null : thinkingSummaryTitle(segments);
    const headline = live ? "思考过程" : summary ? `已思考 · ${summary}` : "已思考";
    const bodyId = useId();
    const hasBody = segments.length > 0;
    if (step) {
      // OCV5-310 过程时间轴里的一行:节点(脑图标)由时间轴画;这里是「思考 · 最新小标题」,
      // 展开后正文直接落在内容列,左侧一道细线与工具输出面板区分开。
      const label = live ? "正在思考" : "思考";
      return (
        <div data-testid="thinking-step" className="min-w-0">
          <button
            type="button"
            onClick={() => setUserCollapsed(!collapsed)}
            aria-expanded={!collapsed}
            aria-controls={!collapsed && hasBody ? bodyId : undefined}
            className="group/step -mx-2 flex min-h-9 w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors duration-150 hover:bg-hover/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <span className={cn("shrink-0 text-body font-medium", live ? "text-muted" : "text-faint")}>
              {label}
            </span>
            {summary ? (
              <span className="min-w-0 truncate text-body text-faint" title={summary}>
                {summary}
              </span>
            ) : null}
            <span className="ml-auto flex shrink-0 items-center gap-2 pl-1">
              <StepMetaBadge ids={msgs.map((m) => m.id)} tokenUsage={tokenUsage} />
              {hasBody ? (
                <ChevronRight
                  size={14}
                  aria-hidden
                  className={cn(
                    "text-faint transition-[transform,opacity] duration-200 ease-[var(--ease-spring)]",
                    !collapsed ? "rotate-90 opacity-100" : "opacity-0 group-hover/step:opacity-100 group-focus-visible/step:opacity-100 [@media(hover:none)]:opacity-100",
                  )}
                />
              ) : null}
            </span>
          </button>
          {!collapsed && hasBody && (
            <div id={bodyId} className={cn("oc-reveal mb-1.5 mt-0.5 border-l-2 pl-3", live ? "border-accent/40" : "border-border")}>
              {segments.map((seg, i) => (
                <div
                  key={i}
                  className={cn(
                    "text-section leading-relaxed text-muted [&_.prose]:text-section [&_.prose]:leading-relaxed [&_.prose]:text-inherit [&_.prose_p]:mb-1.5 [&_.prose_p:last-child]:mb-0 [&_.prose_strong]:font-medium [&_.prose_strong]:text-inherit [&_.prose_h1]:text-section [&_.prose_h2]:text-section [&_.prose_h3]:text-section [&_.prose_h1]:font-medium [&_.prose_h2]:font-medium [&_.prose_h3]:font-medium [&_.prose_h1]:text-inherit [&_.prose_h2]:text-inherit [&_.prose_h3]:text-inherit",
                    i > 0 && "mt-2",
                  )}
                >
                  <ProgressiveMarkdown text={seg} live={live} caret={live && i === segments.length - 1} />
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }
    return (
      <div className="oc-surface-card overflow-hidden rounded-lg animate-in">
        {/* 折叠开关暴露展开态(aria-expanded,与 DelegateProgressCard / RuntimeEventCard 一致);
            触屏下头部加高到 44px 触控靶。 */}
        <button
          type="button"
          onClick={() => setUserCollapsed(!collapsed)}
          aria-expanded={!collapsed}
          aria-controls={!collapsed && hasBody ? bodyId : undefined}
          className="flex min-h-10 w-full items-center gap-2.5 px-3.5 py-2 text-left text-body text-muted transition-colors hover:bg-hover/60 [@media(hover:none)]:min-h-11"
        >
          {/* 与工具卡同一列 24px 图标格,思考/工具在过程里左缘对齐成一条线。 */}
          <span className={cn("oc-icon-badge flex size-6 shrink-0 items-center justify-center rounded-sm", live && "oc-icon-badge-accent")}>
            <Brain size={13} strokeWidth={1.75} />
          </span>
          <span className={cn("min-w-0 truncate font-medium", live && "oc-live-status-shine")} title={headline}>
            {headline}
          </span>
          <StepMetaBadge ids={msgs.map((m) => m.id)} tokenUsage={tokenUsage} />
          <ChevronRight
            size={14}
            strokeWidth={1.75}
            className={cn("ml-auto shrink-0 text-faint transition-transform duration-200 ease-[var(--ease-spring)]", !collapsed && "rotate-90")}
          />
        </button>
        {!collapsed && hasBody && (
          <div id={bodyId} className="oc-surface-recessed border-t border-border/70 px-3.5 py-2.5">
            {segments.map((seg, i) => (
              <div
                key={i}
                className={cn(
                  // muted 色 + 13.5px 收敛 prose 到思考卡语境；段间轻分隔线。
                  // strong 压平(boss 07-11:黑粗体与思考卡低调气质不搭):codex 摘要通篇是
                  // `**标题**`,prose 默认 strong 近黑加粗喧宾夺主 → 收敛为 font-medium + 继承
                  // muted 色,只留轻微强调;标题信息已由折叠态摘要承载,正文不需要重锤。
                  "text-section leading-relaxed text-muted [&_.prose]:text-section [&_.prose]:leading-relaxed [&_.prose]:text-inherit [&_.prose_p]:mb-1.5 [&_.prose_p:last-child]:mb-0 [&_.prose_strong]:font-medium [&_.prose_strong]:text-inherit [&_.prose_h1]:text-section [&_.prose_h2]:text-section [&_.prose_h3]:text-section [&_.prose_h1]:font-medium [&_.prose_h2]:font-medium [&_.prose_h3]:font-medium [&_.prose_h1]:text-inherit [&_.prose_h2]:text-inherit [&_.prose_h3]:text-inherit",
                  i > 0 && "mt-2.5 border-t border-border/60 pt-2.5",
                )}
              >
                {/* 光标只挂在最后一段的末尾文本块内(随 muted 色,bg-current)。 */}
                <ProgressiveMarkdown text={seg} live={live} caret={live && i === segments.length - 1} />
              </div>
            ))}
          </div>
        )}
      </div>
    );
  },
  (a, b) =>
    a.sig === b.sig &&
    a.tokenUsage?.totalTokens === b.tokenUsage?.totalTokens,
);

// ═══════════════ plan ═══════════════
const STEP_DOT: Record<string, string> = {
  completed: "bg-success",
  inProgress: "oc-alive-dot bg-accent",
  pending: "bg-faint",
};
// 不外包 memo:只收 {msg} + reducer 就地 mutate → 默认浅比较永不重渲(plan 步骤流式更新会丢)。
// 重渲由上层 MessageRenderer 的 messageSignature memo 把关。
export function PlanCard({
  msg,
  tokenUsage,
}: {
  msg: ChatMessage;
  tokenUsage?: DisplayTokenUsage;
}) {
  const steps = (msg.steps ?? []).filter(
    (s): s is { step: string; status: "pending" | "inProgress" | "completed" } =>
      !!s && typeof s === "object" && typeof s.step === "string" && typeof s.status === "string",
  );
  return (
    <div className="oc-surface-card overflow-hidden rounded-lg animate-in">
      <div className="flex items-center gap-2.5 border-b border-border/70 px-3.5 py-2.5">
        <span className="oc-icon-badge oc-icon-badge-accent flex size-6 shrink-0 items-center justify-center rounded-sm">
          <ListTodo size={13} strokeWidth={1.75} />
        </span>
        <span
          className="min-w-0 flex-1 truncate text-body font-semibold text-fg"
          title={msg.text || "执行计划"}
        >
          {msg.text || "执行计划"}
        </span>
        <StepMetaBadge ids={[msg.id]} tokenUsage={tokenUsage} />
        {msg._partial && <Badge tone="accent">编制中</Badge>}
      </div>
      <div className="px-3.5 py-2.5">
        {msg.explanation && (
          <p className="mb-2 text-body leading-relaxed text-muted">{msg.explanation}</p>
        )}
        <ol className="space-y-1.5">
          {steps.map((s, i) => (
            <li key={i} className="flex items-start gap-2.5 text-section text-fg">
              <span className={cn("mt-[7px] size-2 shrink-0 rounded-full", STEP_DOT[s.status] ?? "bg-faint")} />
              <span className={cn("leading-relaxed", s.status === "completed" && "text-muted line-through")}>
                {s.step}
              </span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

// Engine diagnostic record. Platform controls and authoritative budgets
// live in the goal dialog opened from the composer "+" menu; this row simply
// makes native goal updates visible and updates in place through its stable block id.
export function GoalCard({ msg }: { msg: ChatMessage }) {
  const status = msg.cleared ? "已清除" : msg.goalStatus || "已同步";
  return (
    <div className="oc-surface-card rounded-lg px-3.5 py-3 animate-in">
      <div className="flex items-center gap-2.5">
        <span className="oc-icon-badge oc-icon-badge-accent flex size-6 shrink-0 items-center justify-center rounded-sm">
          <Target size={13} strokeWidth={1.75} />
        </span>
        <span className="text-body font-semibold text-fg">{msg.text || "会话目标"}</span>
        <Badge tone={msg.cleared ? "neutral" : "accent"}>{status}</Badge>
      </div>
      {!msg.cleared && (
        <p className="mt-2 text-caption text-muted tabular-nums">
          Token {groupDigits(String(msg.tokensUsed ?? 0))}{msg.tokenBudget == null ? "" : ` / ${groupDigits(String(msg.tokenBudget))}`}
          {/* 用时走人类可读格式(1260s → 21 分钟),不再裸秒数。 */}
          {typeof msg.timeUsedSeconds === "number" && formatDurationSeconds(msg.timeUsedSeconds)
            ? ` · ${formatDurationSeconds(msg.timeUsedSeconds)}`
            : ""}
        </p>
      )}
    </div>
  );
}

const DELEGATE_SUMMARY_STEP = 64 * 1024;

function DelegateSummaryPlainText({ text, className }: { text: string; className?: string }) {
  const [visibleChars, setVisibleChars] = useState(DELEGATE_SUMMARY_STEP);
  return (
    <div className={className}>
      <div className="whitespace-pre-wrap break-words">{text.slice(0, visibleChars)}</div>
      {visibleChars < text.length && (
        <button
          type="button"
          onClick={() => setVisibleChars((value) => value + DELEGATE_SUMMARY_STEP)}
          className="oc-btn-tactile mt-2 rounded-full bg-hover px-2.5 py-1 text-caption text-muted hover:text-fg [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
        >
          继续显示完整结果
        </button>
      )}
    </div>
  );
}

// ═══════════════ delegate-progress（委派进度兜底卡） ═══════════════
// 不外包 memo(同 PlanCard:就地 mutate + {msg} 会永不重渲)。可折叠:进行中默认展开(看实时进度)、
// 完成默认折叠(收成一行摘要),与 AgentGroupCard 同款头部 chevron 交互;用户点击后本地锁定。
export function DelegateProgressCard({ msg }: { msg: ChatMessage }) {
  const entries = (msg.entries ?? []).filter((e) => e.phase !== "start" && e.phase !== "done");
  const children = msg.childBlocks ?? [];
  const done = !!msg._completed;
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const [visibleEntries, setVisibleEntries] = useState(100);
  const collapsed = userCollapsed ?? done;
  const tokenUsage = delegateTokenUsage(msg);
  return (
    <div className="oc-surface-card overflow-hidden rounded-lg animate-in">
      <button
        type="button"
        onClick={() => setUserCollapsed(!collapsed)}
        aria-expanded={!collapsed}
        className="flex min-h-10 w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60 [@media(hover:none)]:min-h-11"
      >
        <span className="oc-icon-badge oc-icon-badge-accent flex size-6 shrink-0 items-center justify-center rounded-sm">
          <Sparkles size={13} strokeWidth={1.75} />
        </span>
        <span className="min-w-0 truncate text-body font-semibold text-fg">{msg.text || "委派子任务"}</span>
        <span className="ml-auto flex items-center gap-2">
          <TokenUsageBadge usage={tokenUsage} label="子 Agent 合计" />
          {done ? (
            <Badge tone={msg.cancelled ? "neutral" : msg._isError ? "danger" : "success"}>{msg.cancelled ? "已取消" : msg._isError ? "失败" : "完成"}</Badge>
          ) : (
            <Badge tone="accent">进行中</Badge>
          )}
          <ChevronRight
            size={15}
            strokeWidth={1.75}
            className={cn("text-faint transition-transform duration-200 ease-[var(--ease-spring)]", !collapsed && "rotate-90")}
          />
        </span>
      </button>
      {!collapsed && children.length > 0 && (
        <div className="border-t border-border/70">
          <DelegateProcessListLazy childBlocks={children} />
        </div>
      )}
      {!collapsed && entries.length > 0 && (
        <ul className="oc-surface-recessed border-t border-border/70 px-3.5 py-2 text-meta text-muted">
          {entries.slice(0, visibleEntries).map((e, i) => (
            <li key={i} className="whitespace-pre-wrap break-words">
              <span className="text-faint">[{e.phase}]</span> {e.text}
            </li>
          ))}
          {visibleEntries < entries.length && (
            <li>
              <button
                type="button"
                onClick={() => setVisibleEntries((value) => value + 100)}
                className="oc-btn-tactile mx-auto mt-2 block rounded-full bg-hover px-3 py-1 text-caption font-medium text-muted hover:text-fg [@media(hover:none)]:min-h-11"
              >
                继续加载委派记录（还有 {entries.length - visibleEntries} 条）
              </button>
            </li>
          )}
        </ul>
      )}
      {!collapsed && done && msg.summary && (
        <DelegateSummaryPlainText
          text={msg.summary}
          className="border-t border-border/70 px-3.5 py-2 text-meta text-muted"
        />
      )}
      {/* 折叠态展示结果摘要（完成后）——与 AgentGroupCard 折叠页脚一致;图标跟终态语义
          (失败 → 红 X,不再对着「失败」徽记画绿勾)。 */}
      {collapsed && done && msg.summary && (
        <div className="flex items-start gap-1.5 border-t border-border/70 bg-bg/35 px-3.5 py-2 text-meta text-muted">
          {msg.cancelled ? (
            <X size={13} strokeWidth={2} className="mt-0.5 shrink-0 text-muted" data-testid="delegate-summary-icon" />
          ) : msg._isError ? (
            <X size={13} strokeWidth={2} className="mt-0.5 shrink-0 text-danger" data-testid="delegate-summary-icon" />
          ) : (
            <Check size={13} strokeWidth={2} className="mt-0.5 shrink-0 text-success" data-testid="delegate-summary-icon" />
          )}
          <span className="line-clamp-2">
            {msg.summary.slice(0, 500)}{msg.summary.length > 500 ? "…" : ""}
          </span>
        </div>
      )}
    </div>
  );
}

// ═══════════════ system ═══════════════
export function SystemCard({ msg }: { msg: ChatMessage }) {
  const [expanded, setExpanded] = useState(false);
  if (!msg.text) return null;
  const compact = msg._contextCompaction;
  if (compact) {
    // P2-3: 自动上下文压缩后台静默，仅保留用户手动触发的整理回执。
    const isManual =
      (typeof msg.id === "string" && msg.id.includes("-rcompact:")) ||
      !msg.text.includes("已自动整理");
    if (!isManual) return null;
    return (
      <div className="flex min-w-0 justify-center animate-in" data-testid="context-compacted-receipt">
        <div className="oc-surface-recessed min-w-0 max-w-full rounded-xl border border-border/65 px-3.5 py-1.5 text-caption leading-relaxed text-faint sm:max-w-[80%]">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="inline-flex max-w-full items-center gap-1.5 text-left outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            <span className="break-words [overflow-wrap:anywhere]">{msg.text}</span>
            <ChevronRight
              size={12}
              strokeWidth={1.75}
              aria-hidden
              className={cn("shrink-0 transition-transform duration-150", expanded && "rotate-90")}
            />
          </button>
          {expanded && (
            <div className="mt-1.5 space-y-1 border-t border-border/60 pt-1.5 text-left text-caption text-muted">
              <p>系统已自动保留近期对话与关键决策，完整聊天记录仍在上方可见。</p>
              {compact.summaryPreview && (
                <p className="line-clamp-3 whitespace-pre-wrap break-words text-faint">
                  {compact.summaryPreview}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }
  const rebuiltLabel = contextRebuiltDividerLabel(msg);
  if (rebuiltLabel) {
    return (
      <div
        className="flex min-w-0 items-center gap-3 py-1.5 text-caption text-faint animate-in"
        role="separator"
        data-testid="context-rebuilt-divider"
      >
        <span aria-hidden className="h-px flex-1 bg-border/60" />
        <span className="shrink-0">{rebuiltLabel}</span>
        <span aria-hidden className="h-px flex-1 bg-border/60" />
      </div>
    );
  }
  return (
    <div className="flex min-w-0 justify-center animate-in">
      <div className="oc-surface-recessed min-w-0 max-w-full whitespace-pre-wrap break-words rounded-xl border border-border/65 px-3.5 py-1.5 text-left text-caption leading-relaxed text-faint sm:max-w-[80%] sm:text-center [overflow-wrap:anywhere]">
        {msg.text}
      </div>
    </div>
  );
}
