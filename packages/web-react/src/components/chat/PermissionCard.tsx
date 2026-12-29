/**
 * 权限卡（Aurora 全新设计）。
 *  - 状态展示：等待审批 / 已允许 / 已拒绝（lucide 图标 + 文案,含 server settled reason）。
 *  - 工具展示走 resolveToolMeta(中文标签 + 图标),常见工具做结构化参数摘要
 *    (Bash→命令、文件类→路径、浏览器→URL/动作),其余回落可折叠的格式化 JSON。
 *  - 审批 modal：普通工具 allow/deny；AskUserQuestion 走专用答题（单选/多选/其他/预览），
 *    提交把 `{ answers, annotations }` 经 updatedInput 回送（gateway 白名单校验）。
 *    ExitPlanMode 走计划确认框（markdown 计划书 + 按此执行/继续规划）；
 *    关闭/收起只关 UI，不批准也不拒绝，卡片和待答入口可重开。
 *    modal 窄屏均为贴底 sheet(mobile="sheet")。
 *  - 全部经 props.onRespond（= useChatSocket.respondPermission，已绑 sessId）。
 */
import { AlertTriangle, Check, Clock, HelpCircle, LoaderCircle, type LucideIcon, X } from "lucide-react";
import { type ComponentType, type KeyboardEvent as ReactKeyboardEvent, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { ChatMessage } from "../../lib/chat/model";
import { isRecoveryTurnClientMessageId } from "../../lib/chat/pure";
import { cn } from "../../lib/utils";
import { useDeveloperMode } from "../../lib/developerMode";
import { Markdown } from "../Markdown";
import { asStr } from "../tool/format";
import {
  activeModalRequest,
  dismissPermissionUi,
  isDocumentForeground,
  isPermissionUiDismissed,
  markPermissionDisplayed,
  reopenPermissionUi,
  shouldAutoOpenPermission,
  subscribePermissionCoordinator,
  yieldActiveModal,
  fetchPermissionFullInput,
} from "../../lib/chat/permissionPopupCoordinator";
import { isDesktopComputerTool, resolveToolMeta, toolSummary } from "../tool/meta";
import { Alert, Button, Modal } from "../ui";
import { AtelierIcon } from "../ui/AtelierIcons";
import { DesktopApprovalSession } from "./desktopApprovalSession";
import {
  DETACHED_ASK_USER_TTL_MS,
  PENDING_PERMISSION_TTL_MS,
  type PermissionRespond,
  extractExitPlanMarkdown,
  formatPermissionRemaining,
  isAwaitingPermissionPrompt,
  isDetachedAskUserCard,
  isExitPlanModeTool,
  permissionExpiresAt,
  permissionHasExpired,
  permissionRemainingMs,
  resetPermissionAutoOpenMemory,
} from "./permissionPromptState";

export {
  DETACHED_ASK_USER_TTL_MS,
  PENDING_PERMISSION_TTL_MS,
  type PermissionRespond,
  extractExitPlanMarkdown,
  formatPermissionRemaining,
  isAwaitingPermissionPrompt,
  isExitPlanModeTool,
  permissionHasExpired,
  resetPermissionAutoOpenMemory,
};

// ── AskUserQuestion wire 形态（inputJson.questions） ──
type AqOption = { label: string; description?: string; preview?: string };
type AqQuestion = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: AqOption[];
};
type AqInput = { questions: AqQuestion[] };

const OTHER = "__other__";

function rememberDismissedPermissionRequest(requestId: string | undefined): void {
  if (requestId) dismissPermissionUi(requestId);
}

// Only display the host-prepared summary. Never fall back to an input preview,
// typed text or an expandable JSON payload for a desktop action.
function computerApproval(tool: string, input: Record<string, unknown> | null, desktop = false) {
  if (!isDesktopComputerTool(tool) || (!desktop && !input?.computerReason)) return null;
  let hint = "";
  switch (input?.computerReason) {
    case "computer-access": hint = "授权仅限本次对话。请先收起不想分享的内容。"; break;
    case "computer-capture": hint = "当前窗口的画面会发送给本次对话的模型，可能包含私人信息。"; break;
    case "computer-critical": hint = "此操作可能对外发送内容或造成不可撤销的更改，请先核对目标。"; break;
    case "computer-risk": hint = "此操作会使用电脑的鼠标或键盘，请先核对目标。"; break;
  }
  const summary = input?.summary;
  if (!input || !hint || Object.keys(input).length !== 2 || typeof summary !== "string" ||
    !summary.trim() || summary.length > 200 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(summary)) {
    return { valid: false, summary: "操作详情不完整，请拒绝后重新发起。", hint: "" };
  }
  return { valid: true, summary: summary.trim(), hint };
}

/**
 * 待决卡的一行摘要(审计 PC-02):不开审批框也能看到智能体到底要做什么。
 * 与 PermissionInputSummary 同一套字段优先级(命令 > 文件 > 地址 > 内容 > meta 摘要),只取一条。
 */
function compactRequestSummary(
  toolName: string,
  input: Record<string, unknown> | null,
): { kind: "command"; value: string } | { kind: "row"; label: string; value: string } | null {
  const computer = computerApproval(toolName, input);
  if (computer) return { kind: "row", label: "操作", value: computer.summary };
  const command = asStr(input?.command);
  if (command) return { kind: "command", value: command };
  const filePath = asStr(input?.file_path) || asStr(input?.path) || asStr(input?.notebook_path);
  if (filePath) return { kind: "row", label: "文件", value: filePath };
  const url = asStr(input?.url);
  if (url) return { kind: "row", label: "地址", value: url };
  const prompt = asStr(input?.prompt) || asStr(input?.query) || asStr(input?.text);
  if (prompt) return { kind: "row", label: "内容", value: prompt };
  const metaSummary = toolSummary(toolName, input);
  if (metaSummary) return { kind: "row", label: "操作", value: metaSummary };
  return null;
}

function continueAskUserQuestion(
  questions: AqQuestion[],
  input: Record<string, unknown> | null,
  requestId: string,
  onRespond: PermissionRespond,
): void {
  // 继续只放开这一轮，不替用户选题。钱和权限必须本人点。
  void questions;
  void input;
  onRespond({ requestId, behavior: "deny", message: "User continued" });
}

function asAskUserQuestion(msg: ChatMessage): AqQuestion[] | null {
  if (msg.toolName !== "AskUserQuestion") return null;
  const input = msg.inputJson as AqInput | null | undefined;
  if (!input || !Array.isArray(input.questions)) return null;
  const qs = input.questions.filter((q) => q && typeof q.question === "string" && q.question.length > 0);
  return qs.length > 0 ? qs : null;
}

/** 消息上的 inputJson 收窄为对象(结构化摘要用);非对象 → null。 */
function permissionInput(msg: ChatMessage): Record<string, unknown> | null {
  const v = msg.inputJson;
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * 权限请求参数的结构化摘要(F5):常见工具展示语义字段(命令/路径/URL/内容),
 * 其余回落**可折叠**的格式化 JSON —— 不再直接 dump 原始参数。卡片与审批 modal 共用。
 */
function PermissionInputSummary({
  toolName,
  input,
  inputPreview,
  complete = false,
}: {
  toolName: string;
  input: Record<string, unknown> | null;
  inputPreview?: string;
  complete?: boolean;
}) {
  const computer = computerApproval(toolName, input, complete);
  if (computer) return (
    <div className="space-y-1 break-words">
      <p className="text-body text-fg">{computer.summary}</p>
      {computer.hint && <p className="text-meta text-muted">{computer.hint}</p>}
    </div>
  );
  const command = asStr(input?.command);
  const filePath = asStr(input?.file_path) || asStr(input?.path) || asStr(input?.notebook_path);
  const url = asStr(input?.url);
  const prompt = asStr(input?.prompt) || asStr(input?.query) || asStr(input?.text);
  // MCP/其余工具:meta 层的紧凑摘要(浏览器→URL/动作、媒体→prompt 等)。
  const metaSummary = toolSummary(toolName, input);
  const rows: { label: string; value: string }[] = [];
  if (filePath) rows.push({ label: "文件", value: filePath });
  if (url && !command) rows.push({ label: "地址", value: url });
  if (!command && !filePath && !url && prompt) rows.push({ label: "内容", value: complete ? prompt : prompt.slice(0, 400) });
  if (rows.length === 0 && !command && metaSummary) rows.push({ label: "操作", value: metaSummary });
  const hasStructured = !!command || rows.length > 0;
  let json = "";
  if (input) {
    try {
      json = JSON.stringify(input, null, 2);
    } catch {
      json = inputPreview ?? "";
    }
  } else {
    json = inputPreview ?? "";
  }
  if (!complete && json.length > 4000) json = `${json.slice(0, 4000)}\n…`;
  return (
    <div className="space-y-2.5">
      {command && (
        <pre className="oc-code-shell max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-code px-3 py-2.5 font-mono text-meta text-fg">
          <span className="select-none text-success">$ </span>
          {complete ? command : command.slice(0, 2000)}
        </pre>
      )}
      {rows.length > 0 && (
        <dl className="oc-surface-recessed flex flex-col gap-1.5 rounded-lg border border-border/70 px-3 py-2 text-meta">
          {rows.map((row) => (
            <div key={row.label} className="flex gap-2">
              <dt className="shrink-0 font-medium text-faint">{row.label}</dt>
              <dd className="min-w-0 break-all font-mono text-fg/90">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {json && json !== "{}" && (
        <details open={!hasStructured}>
          {/* 触屏下 summary 只有一行字高(16px,QA t-1232 复扫 permission-card-settled ×6 / pending-modal ×1):
              与 media#2 / messages#2 / taskboard#2 同一约定,hover:none 时补 py-3.5 撑到 44px,桌面零变化。 */}
          <summary className="cursor-pointer rounded text-caption font-medium text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:py-3.5">
            查看完整参数
          </summary>
          <pre className="oc-code-shell mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-code px-3 py-2 font-mono text-meta text-muted">
            {json}
          </pre>
        </details>
      )}
    </div>
  );
}

function isDesktopToolRequest(msg: ChatMessage) {
  return msg.role === "permission" && !!msg.requestId && msg.toolName !== "AskUserQuestion" &&
    !isDetachedAskUserCard(msg) && !isExitPlanModeTool(msg.toolName);
}

function usePermissionInputLoading(msg: ChatMessage) {
  const [fullReady, setFullReady] = useState(() => msg._inputTruncated !== true);
  useEffect(() => {
    const requestId = msg.requestId;
    if (msg._inputTruncated !== true || !requestId) {
      setFullReady(true);
      return;
    }
    setFullReady(false);
    let cancelled = false;
    void fetchPermissionFullInput(requestId).then((full) => {
      if (cancelled || !full || msg.requestId !== requestId) return;
      if (msg._inputTruncated) {
        msg.inputJson = full;
        msg._inputTruncated = false;
      }
      setFullReady(true);
    });
    return () => { cancelled = true; };
  }, [msg, msg.requestId, msg._inputTruncated]);
  return msg._inputTruncated === true && !fullReady;
}

type PermissionCardProps = {
  msg: ChatMessage;
  onRespond: PermissionRespond;
  /** 管理端会话查看等只读 surface：保留历史状态，但绝不弹框或提供审批动作。 */
  readOnly?: boolean;
  /** 当前会话、当前 in-flight turn 里待回答的活提问。历史/已结束会话必须传 false：
   *  只展示记录，绝不自动弹。默认 true 只为单卡单测保持「活卡挂载即弹」语义；
   *  列表层（MessageRenderer）始终传入 `inActiveTurn && sending`。 */
  livePrompt?: boolean;
  /** card = 时间线记录；modal = 数据驱动弹窗宿主；both = 单测默认。 */
  renderMode?: "card" | "modal" | "both";
};

export function PermissionCard(props: PermissionCardProps) {
  const desktopSession = useContext(DesktopApprovalSession);
  // The host survives virtual row unmounts and alone owns the pending action.
  // Restore the transcript row on submit/settlement, never show a second button.
  if (desktopSession && props.renderMode === "card" && !props.readOnly &&
    isDesktopToolRequest(props.msg) && !props.msg._resolved && !props.msg._controlPending) {
    return (
      <p className="text-caption text-muted">
        电脑操作请求 · {resolveToolMeta(props.msg.toolName || "", permissionInput(props.msg)).label}
      </p>
    );
  }
  return <PermissionCardBody {...props} />;
}

function PermissionCardBody({
  msg, onRespond, readOnly = false, livePrompt = true, renderMode = "both",
}: PermissionCardProps) {
  const [devMode] = useDeveloperMode();
  const exitPlanHeading = devMode ? "退出计划模式" : "确认执行计划";
  const questions = useMemo(() => asAskUserQuestion(msg), [msg, msg.inputJson, msg._inputTruncated]);
  const resolved = !!msg._resolved;
  const pending = msg._controlPending === true;
  const behavior = msg._behavior;
  const [open, setOpen] = useState(false);
  const isExitPlan = isExitPlanModeTool(msg.toolName);
  const input = permissionInput(msg);
  const planMarkdown = isExitPlan ? extractExitPlanMarkdown(input) : "";
  const inputTruncated = usePermissionInputLoading(msg);

  const [now, setNow] = useState(() => Date.now());
  // Read the current clock for gating; Host's exact deadline must not use a stale display tick.
  const expired = !resolved && permissionHasExpired(msg);
  const remainingMs = !resolved && !expired ? permissionRemainingMs(msg, now) : 0;
  const remainingUrgent = remainingMs > 0 && remainingMs < 2 * 60_000;
  const canAnswer = !resolved && !pending && !readOnly && (!expired || livePrompt) && !inputTruncated;

  useEffect(() => {
    if (resolved) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), remainingUrgent ? 1000 : 15_000);
    return () => window.clearInterval(id);
  }, [resolved, remainingUrgent, msg.requestId, msg.ts, msg._askUserExpiresAt]);

  // 自动弹窗：仅前台活提问。后台挂载不记已弹；真正展示后才 mark。
  // 关掉只关 UI，不批准/拒绝。未加载完整输入前不打开可答表单。
  useEffect(() => {
    if (renderMode === "card") return;
    if (!livePrompt || resolved || pending || readOnly || expired || inputTruncated) return;
    const requestId = msg.requestId;
    if (!requestId) return;
    if (!shouldAutoOpenPermission({ requestId, livePrompt })) return;
    setOpen(true);
  }, [resolved, pending, readOnly, expired, livePrompt, inputTruncated, msg.requestId]);

  useEffect(() => {
    // Timeline cards are card-only and must not auto-open or occupy the slot
    // (T3: visibilitychange would markDisplayed with no modal).
    if (renderMode === "card") return;
    if (!livePrompt || resolved || pending || readOnly || expired) return;
    const onVis = () => {
      const requestId = msg.requestId;
      if (!requestId || !shouldAutoOpenPermission({ requestId, livePrompt })) return;
      setOpen(true);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [resolved, pending, readOnly, expired, livePrompt, msg.requestId, renderMode]);

  useEffect(() => {
    if (renderMode === "card") return;
    if (open && isDocumentForeground() && msg.requestId) {
      markPermissionDisplayed(msg.requestId);
    }
  }, [open, msg.requestId, renderMode]);

  useEffect(() => {
    return subscribePermissionCoordinator(() => {
      const requestId = msg.requestId;
      if (!requestId) return;
      const active = activeModalRequest();
      if (active && active !== requestId) {
        setOpen(false);
        return;
      }
      if (renderMode === "card") return;
      if (shouldAutoOpenPermission({ requestId, livePrompt })) setOpen(true);
    });
  }, [livePrompt, msg.requestId, renderMode]);

  useEffect(() => {
    if (resolved && msg.requestId && renderMode !== "card") {
      yieldActiveModal(msg.requestId);
    }
  }, [resolved, msg.requestId, renderMode]);

  useEffect(() => {
    const requestId = msg.requestId;
    return () => {
      // Timeline cards are card-only and must not yield on virtualization
      // unmount (T5). Host/modal and standalone both-mode cards yield so a
      // settled or replaced request cannot occupy the singleton slot.
      if (requestId && renderMode !== "card") yieldActiveModal(requestId);
    };
  }, [msg.requestId, renderMode]);

  const handleDismissableOpenChange = (next: boolean) => {
    if (!next) rememberDismissedPermissionRequest(msg.requestId);
    setOpen(next);
  };

  // Standalone compatibility only. Real timeline cards and modal instances do
  // not own the pinned entry: PermissionPromptHost survives virtualization.
  const showPendingBar = renderMode === "both" && canAnswer && livePrompt &&
    !expired && !open && !isExitPlan && isPermissionUiDismissed(msg.requestId);

  // 状态图标(M7):lucide 替代 emoji。等待→Clock / 已允许→Check / 已拒绝→X。
  // 批准中(PC-16):本地已点允许、等 Master 回执的窗口里按钮已收走,只剩一行「正在提交…」灰字,
  // 与「等待审批…」同一枚静止时钟看不出还在动;换成与 HUD 同款的旋转 LoaderCircle。
  const StatusIcon = !resolved ? (pending ? LoaderCircle : Clock) : behavior === "allow" ? Check : X;
  const statusIconCls = !resolved
    ? pending ? "animate-spin text-accent" : "text-muted"
    : behavior === "allow" ? "text-success" : "text-danger";
  let statusText = "等待审批…";
  if (!resolved) {
    if (pending) statusText = "正在提交…";
    else if (expired && livePrompt && canAnswer) statusText = "等待时间较长";
    else if (expired) statusText = "已过期";
    else if (inputTruncated) statusText = "正在加载完整问题…";
    else if (questions) statusText = "等待回答…";
    else if (isExitPlan) statusText = "等待确认计划…";
  } else if (behavior === "allow") {
    statusText = questions ? "已提交" : isExitPlan ? "已确认计划" : "已允许";
  } else if (behavior === "deny") {
    statusText = questions ? "已跳过" : isExitPlan ? "继续规划" : "已拒绝";
  } else {
    statusText = "已受理";
  }

  // 工具中文标签 + 图标(F5):resolveToolMeta 单一权威;无 toolName → 「未知工具」。
  const meta = msg.toolName ? resolveToolMeta(msg.toolName, input) : null;
  const toolLabel = meta ? meta.label : "未知工具";
  const ToolIcon = meta?.icon ?? null;
  const pendingSummary = !resolved && !questions && !isExitPlan
    ? compactRequestSummary(msg.toolName || "", input)
    : null;

  const showCard = renderMode !== "modal";
  const showModal = renderMode !== "card";
  return (
    <div
      data-testid={showCard ? "permission-card" : "permission-modal-host"}
      data-permission-request={msg.requestId}
      className={cn(
        // OCV5-307 / Manus 2.0: 干净纯白单层卡片，克制系统级审批层次，去重套盒与多余脉冲光晕。
        showCard && "overflow-hidden rounded-2xl border bg-surface shadow-soft animate-in",
        showCard && (resolved ? "border-border/80" : "border-accent/45"),
      )}
    >
      {showCard ? <>
      {/* 卡头(审计 PC-01):390px 下标题 / 工具片 / 状态 / 倒计时四段挤一行会把「退出计划模式」竖排、
          把工具片截成半个字。改成可换行:标题与工具片不折字,状态 + 倒计时 ml-auto 整组挤不下就整组换到下一行右对齐。 */}
      <div className="flex min-h-11 flex-wrap items-center gap-x-2.5 gap-y-1.5 px-3.5 py-2.5">
        <span
          className={cn(
            "oc-icon-badge flex size-6 shrink-0 items-center justify-center rounded-md",
            resolved ? "text-muted" : "oc-icon-badge-accent",
          )}
        >
          {questions ? <HelpCircle size={13} strokeWidth={1.65} /> : <AtelierIcon name="shield" size={14} />}
        </span>
        <span className="whitespace-nowrap text-body font-semibold text-fg">
          {questions ? "用户问答" : isExitPlan ? exitPlanHeading : "权限请求"}
        </span>
        {/* ExitPlanMode 的工具标签与卡标题是同一句「退出计划模式」(PC-17):一行里连写两遍,窄屏还要为它折行,去掉工具片。 */}
        {!questions && !isExitPlan && (
          <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-border/70 bg-bg/70 px-2 py-0.5 text-caption font-medium text-muted">
            {ToolIcon && <ToolIcon size={12} strokeWidth={1.65} aria-hidden="true" className="shrink-0" />}
            <span className="truncate">{toolLabel}</span>
          </span>
        )}
        {/* 状态 + 倒计时作为一组 ml-auto 右靠:挤不下时整组换到下一行仍右对齐,而不是倒计时单独掉到左下角。 */}
        <span className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2.5 gap-y-1">
          {/* <output>(隐含 role=status,PC-05):等待审批 → 正在提交 → 已允许 的状态切换让读屏用户也能听到。 */}
          <output className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-meta text-muted">
            <StatusIcon size={13} strokeWidth={1.85} aria-hidden="true" className={statusIconCls} />
            {statusText}
          </output>
          {remainingMs > 0 && (
            <span
              className={cn(
                "flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-caption tabular-nums",
                remainingUrgent ? "font-medium text-warning" : "text-muted",
              )}
              title={remainingUrgent ? "即将过期，请尽快处理" : undefined}
            >
              {/* 临期不只靠颜色(PC-07):补一枚警示图标。 */}
              {remainingUrgent && <AlertTriangle size={12} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />}
              {formatPermissionRemaining(remainingMs)}
            </span>
          )}
        </span>
      </div>

      {/* 待决摘要(PC-02):问答卡露出第一题题干,普通权限卡露出命令 / 文件 / 地址一行 ——
          不打开审批框也知道智能体在等什么;历史里的过期卡同样受益。 */}
      {!resolved && !isExitPlan && !inputTruncated && (questions ? (
        <div
          data-testid="permission-pending-question"
          className="border-t border-border/70 px-3.5 py-2.5 text-body text-fg"
        >
          <span className="line-clamp-2">{questions[0].question}</span>
          {questions.length > 1 && (
            <span className="mt-0.5 block text-caption text-faint">共 {questions.length} 题</span>
          )}
        </div>
      ) : pendingSummary ? (
        <div data-testid="permission-pending-summary" className="border-t border-border/60 px-3.5 py-2.5">
          {pendingSummary.kind === "command" ? (
            <pre className="line-clamp-2 whitespace-pre-wrap break-all rounded-xl border border-border/70 bg-bg/70 px-3 py-2 font-mono text-meta text-fg">
              <span className="select-none text-success">$ </span>
              {pendingSummary.value.slice(0, 400)}
            </pre>
          ) : (
            <div className="flex gap-2 rounded-xl border border-border/70 bg-bg/70 px-3 py-1.5 text-meta">
              <span className="shrink-0 font-medium text-faint">{pendingSummary.label}</span>
              <span className="min-w-0 truncate font-mono text-fg/90">{pendingSummary.value}</span>
            </div>
          )}
        </div>
      ) : null)}

      {/* 待审批：普通审批/计划确认主按钮采用 Manus 纯墨黑 primary；问答卡保留 accent 主按钮与次要跳过按钮语义。 */}
      {canAnswer && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 bg-surface px-3.5 py-2.5">
          <Button
            size="sm"
            variant={questions ? "accent" : "primary"}
            shape="pill"
            className={cn("oc-spring-press", questions && "oc-btn-accent-craft")}
            onClick={() => {
              if (msg.requestId) reopenPermissionUi(msg.requestId);
              setOpen(true);
            }}
          >
            {questions ? "回答" : isExitPlan ? "审阅计划" : "审批"}
          </Button>
          {questions && msg.requestId && (
            <Button
              size="sm"
              variant="ghost"
              shape="pill"
              className="oc-btn-tactile text-muted hover:text-fg"
              onClick={() => continueAskUserQuestion(questions, input, msg.requestId!, onRespond)}
            >
              跳过提问
            </Button>
          )}
          {!questions && !isExitPlan && (
            // 拒绝是不可撤销动作,却长得像一段灰字(PC-08):改成描边按钮,触屏 44px 由 Button 原语兜底。
            <Button
              size="sm"
              variant="secondary"
              shape="pill"
              className="oc-btn-tactile oc-btn-secondary-craft"
              onClick={() => onRespond({ requestId: msg.requestId!, behavior: "deny" })}
            >
              拒绝
            </Button>
          )}
        </div>
      )}
      {!resolved && readOnly && (
        <div className="border-t border-border/70 px-3 py-2 text-caption text-faint">
          只读查看 · 需由用户在原会话中处理
        </div>
      )}
      {!resolved && !readOnly && expired && !livePrompt && (
        <div className="border-t border-border/70 px-3 py-2 text-caption text-faint">
          提问已过期，无法再作答
        </div>
      )}
      {/* 活提问的超时 fail-safe：任务仍在等待时保留可作答提交能力，避免误锁卡死。 */}
      {!resolved && !readOnly && expired && livePrompt && canAnswer && (
        <div
          data-testid="permission-expired-failsafe"
          className="border-t border-border/70 px-3 py-2 text-caption text-faint"
        >
          等待时间较长，仍可作答提交。
        </div>
      )}

      {!resolved && isExitPlan && planMarkdown && (
        <div
          data-testid="exit-plan-preview"
          className="relative max-h-28 overflow-hidden border-t border-border/70 px-3 py-2 text-meta text-muted"
        >
          <Markdown>{planMarkdown}</Markdown>
          {/* 预览被 max-h 截断时给一层渐隐(PC-09),而不是一刀切断;完整计划在「审阅计划」里。 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-surface to-transparent"
          />
        </div>
      )}

      {/* 已解析：AskUserQuestion 展示问答摘要；普通展示 inputPreview */}
      {resolved && questions && behavior === "allow" && (
        <div className="space-y-1.5 border-t border-border/70 px-3 py-2.5">
          {questions.map((q, i) => (
            <div key={i} className="text-body">
              <div className="text-muted">{q.question}</div>
              <div className="text-fg">→ {msg._answers?.[q.question] || "（未回答）"}</div>
            </div>
          ))}
        </div>
      )}
      {resolved && !questions && isExitPlan && planMarkdown && (
        <div
          data-testid="exit-plan-markdown"
          className="max-h-64 overflow-auto border-t border-border/70 px-3 py-2"
        >
          <Markdown>{planMarkdown}</Markdown>
        </div>
      )}
      {resolved && !questions && !isExitPlan && (input || msg.inputPreview) && (
        <div className="border-t border-border/70 px-3 py-2">
          <PermissionInputSummary
            toolName={msg.toolName || ""}
            input={input}
            inputPreview={msg.inputPreview}
          />
        </div>
      )}
      {resolved && msg._settledReason && msg._settledReason !== "remote" && (
        <div className="border-t border-border/70 px-3 py-1.5 text-caption text-faint">
          {settledReasonLabel(msg._settledReason)}
        </div>
      )}
      </> : null}
      {inputTruncated && !resolved && (
        <div
          data-testid="permission-input-loading"
          className="border-t border-border/70 px-3 py-2 text-caption text-faint"
        >
          完整问题仍在加载，加载完成前不能提交。
        </div>
      )}

      {/* 审批 modal */}
      {showModal && canAnswer && (
        <PermissionApprovalModal
          msg={msg}
          open={open}
          onOpenChange={handleDismissableOpenChange}
          questions={questions}
          isExitPlan={isExitPlan}
          planMarkdown={planMarkdown}
          input={input}
          toolLabel={toolLabel}
          ToolIcon={ToolIcon}
          onRespond={onRespond!}
        />
      )}
      {showPendingBar && <PendingApprovalBar requestId={msg.requestId!} onReopen={() => {
        reopenPermissionUi(msg.requestId!);
        setOpen(true);
      }} />}
    </div>
  );
}

function PermissionApprovalModal({
  msg,
  open,
  onOpenChange,
  questions,
  isExitPlan,
  planMarkdown,
  input,
  toolLabel,
  ToolIcon,
  onRespond,
}: {
  msg: PermissionCardProps["msg"];
  open: boolean;
  onOpenChange: (next: boolean) => void;
  questions: ReturnType<typeof asAskUserQuestion>;
  isExitPlan: boolean;
  planMarkdown: string;
  input: Record<string, unknown> | null;
  toolLabel: string;
  ToolIcon: LucideIcon | null;
  onRespond: PermissionRespond;
}) {
  if (questions) {
    return (
      <AskUserQuestionModal
        key={msg.requestId}
        open={open}
        onOpenChange={onOpenChange}
        requestId={msg.requestId!}
        questions={questions}
        inputJson={(msg.inputJson as AqInput) ?? { questions }}
        onRespond={onRespond}
      />
    );
  }
  if (isExitPlan) {
    return (
      <ExitPlanModeModal
        key={msg.requestId}
        open={open}
        onOpenChange={onOpenChange}
        requestId={msg.requestId!}
        plan={planMarkdown}
        planFilePath={asStr(input?.planFilePath)}
        onRespond={onRespond}
      />
    );
  }
  return (
    <GenericPermissionModal
      key={msg.requestId}
      open={open}
      onOpenChange={onOpenChange}
      requestId={msg.requestId!}
      toolName={msg.toolName || ""}
      toolLabel={toolLabel}
      toolIcon={ToolIcon}
      input={input}
      inputPreview={msg.inputPreview}
      onRespond={onRespond}
    />
  );
}

/** Presentation only; click bubbles from the button exactly once. */
function PendingApprovalBar({
  requestId,
  onReopen,
  count = 1,
}: {
  requestId: string;
  onReopen: () => void;
  /** 本会话还在等的提问总数(PC-10):多卡并发时告诉用户不止这一条。 */
  count?: number;
}) {
  const bar = (
    <Alert tone="warning" density="compact" data-testid="pending-approval-bar"
      data-request-id={requestId} className="cursor-pointer" onClick={onReopen}
      action={<Button size="sm" variant="secondary">打开</Button>}>
      {/* 正文不再重复按钮字样「· 打开」(PC-11)。 */}
      {count > 1 ? `专家在等你确认 · 共 ${count} 项待处理` : "专家在等你确认"}
    </Alert>
  );
  const slot = typeof document !== "undefined" ? document.getElementById("pending-approval-bar-slot") : null;
  return slot ? createPortal(bar, slot) : bar;
}

function isInlinePermissionCardVisible(
  scrollParent: HTMLElement | null | undefined,
  requestId: string | undefined,
): boolean {
  if (!scrollParent || !requestId) return false;
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(requestId)
      : requestId.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const card = scrollParent.querySelector(
    `[data-testid="permission-card"][data-permission-request="${escaped}"]`,
  );
  if (!(card instanceof HTMLElement)) return false;
  const view = scrollParent.getBoundingClientRect();
  const rect = card.getBoundingClientRect();
  if (view.height <= 0 || rect.height <= 0) return false;
  return rect.bottom > view.top + 4 && rect.top < view.bottom - 4;
}

function subscribeVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** One live computer operation at a time. No native bridge or separate approval policy:
 * decisions use the original session-bound permission response, including on Web. */
function DesktopApprovalDock({ sessionId, msg, count, onRespond }: {
  sessionId: string;
  msg: ChatMessage;
  count: number;
  onRespond: PermissionRespond;
}) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const loading = usePermissionInputLoading(msg);
  useLayoutEffect(() => {
    // The composer can mount in the same commit as this lazy timeline.
    const target = document.getElementById("pending-approval-bar-slot");
    if (target?.dataset.sessionId === sessionId) setSlot(target);
  }, [sessionId]);
  const requestId = msg.requestId;
  if (!slot || !requestId || slot.dataset.sessionId !== sessionId) return null;
  const input = permissionInput(msg);
  const toolName = msg.toolName || "";
  const invalid = computerApproval(toolName, input, true)?.valid === false;
  const respond = (behavior: "allow" | "deny") => {
    if (!slot.isConnected || slot.dataset.sessionId !== sessionId || msg.requestId !== requestId ||
      msg._inputTruncated || !isAwaitingPermissionPrompt(msg) || (invalid && behavior === "allow")) return;
    onRespond({ requestId, behavior });
  };
  return createPortal(
    <section data-testid="desktop-permission" data-request-id={requestId} aria-label="电脑操作确认"
      className="oc-surface-card overflow-hidden rounded-2xl border border-accent/40 text-body">
      <div className="flex flex-wrap items-center gap-2 px-3.5 pt-3">
        <AtelierIcon name="shield" size={16} className="text-accent" />
        <h3 className="font-semibold text-fg">允许在电脑上执行此操作？</h3>
        <span className="min-w-0 truncate text-meta text-muted">{resolveToolMeta(toolName, input).label}</span>
        {count > 1 && <span className="ml-auto text-caption text-muted">共 {count} 项待确认</span>}
      </div>
      {loading ? <output className="block p-3.5 text-meta text-muted">正在加载完整操作，暂时无法确认。</output> : (
        <>
          <div className="mt-2 max-h-[min(24dvh,12rem)] overflow-auto overscroll-contain px-3.5">
            <PermissionInputSummary toolName={toolName} input={input} inputPreview={msg.inputPreview} complete />
          </div>
          <div className="flex flex-wrap justify-end gap-2 px-3.5 py-2.5">
            <Button size="sm" variant="secondary" shape="pill" onClick={() => respond("deny")}>拒绝</Button>
            {!invalid && <Button size="sm" variant="primary" shape="pill" onClick={() => respond("allow")}>允许本次</Button>}
          </div>
        </>
      )}
    </section>, slot,
  );
}

export function PermissionPromptHost({
  messages,
  onRespond,
  readOnly = false,
  sending = false,
  sessionId,
  scrollParent,
}: {
  messages: ChatMessage[];
  onRespond: PermissionRespond;
  readOnly?: boolean;
  sending?: boolean;
  sessionId?: string;
  scrollParent?: HTMLElement | null;
}) {
  const [tick, setTick] = useState(0);
  useEffect(() => subscribePermissionCoordinator(() => {
    setTick((n) => n + 1);
  }), []);
  // A pending request mounts the Host lazily. Recheck visibility on subscription
  // so a foreground transition between render and commit cannot be missed.
  const foreground = useSyncExternalStore(subscribeVisibility, isDocumentForeground, isDocumentForeground);
  // One deadline, not polling; use exactly the card's expiry boundary.
  useEffect(() => {
    if (readOnly) return;
    const now = Date.now();
    const next = Math.min(...messages.filter((m) => isAwaitingPermissionPrompt(m, now)).map(permissionExpiresAt));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.min(next - now, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [messages, readOnly, tick, foreground]);
  const desktopSession = useContext(DesktopApprovalSession);
  const awaiting = readOnly
    ? []
    : messages.filter(
        (message) =>
          message.role === "permission" &&
          isAwaitingPermissionPrompt(message) &&
          typeof message.requestId === "string" &&
          message.requestId.length > 0,
      );
  const desktop = desktopSession && desktopSession === sessionId;
  const operations = desktop ? awaiting.filter(isDesktopToolRequest) : [];
  const pending = desktop ? awaiting.filter(m => !isDesktopToolRequest(m)) : awaiting;
  const active = activeModalRequest();
  const activeMsg = pending.find((message) => message.requestId === active);
  const isLive = (message: ChatMessage) =>
    sending || isRecoveryTurnClientMessageId(message._turnOwnerId);
  const autoMsg = pending.find((message) =>
    foreground && isLive(message) && shouldAutoOpenPermission({ requestId: message.requestId!, livePrompt: true }),
  );
  const msg = activeMsg ?? autoMsg;
  const minimizedCandidate = !msg
    ? pending.find((message) =>
        (!isExitPlanModeTool(message.toolName) || Boolean(scrollParent)) &&
        (isPermissionUiDismissed(message.requestId) || isLive(message) || Boolean(scrollParent)),
      )
    : undefined;
  const minimizedId = minimizedCandidate?.requestId;
  const [inlineVisible, setInlineVisible] = useState(false);
  useEffect(() => {
    if (!scrollParent || !minimizedId) {
      setInlineVisible(false);
      return;
    }
    const sync = () => {
      const next = isInlinePermissionCardVisible(scrollParent, minimizedId);
      setInlineVisible((prev) => (prev === next ? prev : next));
    };
    sync();
    scrollParent.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync, { passive: true });
    return () => {
      scrollParent.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, [scrollParent, minimizedId, messages.length, tick, foreground]);
  if (readOnly) return null;
  const minimized = minimizedCandidate && !inlineVisible ? minimizedCandidate : undefined;
  return (
    <>
    {desktopSession && operations.length > 0 && <DesktopApprovalDock
      key={`desktop:${desktopSession}:${operations[0].requestId}`}
      sessionId={desktopSession}
      msg={operations[0]}
      count={operations.length}
      onRespond={onRespond}
    />}
    {msg && <PermissionCard
      key={`${sessionId ?? ""}:${msg.requestId}`}
      msg={msg}
      onRespond={onRespond}
      livePrompt
      renderMode="modal"
    />}
    {minimized && <PendingApprovalBar requestId={minimized.requestId!} count={pending.length}
      onReopen={() => reopenPermissionUi(minimized.requestId!, sessionId)} />}
    </>
  );
}

function settledReasonLabel(reason: string): string {
  switch (reason) {
    case "accepted":
      return "已受理（尚未确认执行）";
    case "timeout":
      return "审批超时，已自动拒绝";
    case "disconnect":
      return "连接断开，已自动拒绝";
    case "crashed":
      return "进程异常，已自动拒绝";
    case "user_stop":
      return "本轮已停止，提问已关闭";
    case "already_settled":
      return "请求已处理";
    default:
      return reason;
  }
}

// ═══════════════ 普通权限审批框 ═══════════════
function GenericPermissionModal({
  open,
  onOpenChange,
  requestId,
  toolName,
  toolLabel,
  toolIcon: ToolIcon,
  input,
  inputPreview,
  onRespond,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  requestId: string;
  toolName: string;
  toolLabel: string;
  toolIcon: ReturnType<typeof resolveToolMeta>["icon"] | null;
  input: Record<string, unknown> | null;
  inputPreview?: string;
  onRespond: PermissionRespond;
}) {
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      mobile="sheet"
      title="工具权限请求"
      description="专家请求执行以下工具，请确认是否允许。"
      footer={
        <>
          <Button
            variant="secondary"
            className="oc-btn-tactile oc-btn-secondary-craft"
            onClick={() => {
              onRespond({ requestId, behavior: "deny" });
              onOpenChange(false);
            }}
          >
            拒绝
          </Button>
          <Button
            variant="primary"
            className="oc-spring-press"
            onClick={() => {
              onRespond({ requestId, behavior: "allow" });
              onOpenChange(false);
            }}
          >
            允许
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="oc-surface-recessed inline-flex items-center gap-2 rounded-lg border border-border/70 px-2.5 py-1.5 text-body font-medium text-fg">
          {ToolIcon && (
            <span className="oc-icon-badge oc-icon-badge-accent flex size-5 shrink-0 items-center justify-center rounded-sm">
              <ToolIcon size={12} strokeWidth={1.75} aria-hidden="true" />
            </span>
          )}
          {toolLabel}
        </div>
        <PermissionInputSummary toolName={toolName} input={input} inputPreview={inputPreview} />
      </div>
    </Modal>
  );
}

// ═══════════════ ExitPlanMode 计划确认框 ═══════════════
function ExitPlanModeModal({
  open,
  onOpenChange,
  requestId,
  plan,
  planFilePath,
  onRespond,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  requestId: string;
  plan: string;
  planFilePath?: string;
  onRespond: PermissionRespond;
}) {
  const [devMode] = useDeveloperMode();
  const decide = (behavior: "allow" | "deny") => {
    onRespond({
      requestId,
      behavior,
      ...(behavior === "deny" ? { message: "User rejected the plan" } : {}),
    });
    onOpenChange(false);
  };
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      mobile="sheet"
      size="lg"
      fixedHeight
      title={devMode ? "退出计划模式" : "确认执行计划"}
      description="关掉窗口不会批准或拒绝计划，执行侧仍在等待。可从卡片或待答入口重新打开。"
      footer={
        <>
          <Button variant="ghost" onClick={() => decide("deny")}>
            继续规划
          </Button>
          <Button
            variant="primary"
            className="oc-spring-press"
            onClick={() => decide("allow")}
          >
            按此计划执行
          </Button>
        </>
      }
    >
      <div className="space-y-2">
        {plan ? (
          <div
            data-testid="exit-plan-markdown"
            className="max-h-[min(56dvh,28rem)] overflow-auto rounded-md border border-border bg-surface px-3 py-2"
          >
            <Markdown>{plan}</Markdown>
          </div>
        ) : (
          <p data-testid="exit-plan-missing" className="text-body text-muted">
            计划文件已写好，但这次审批请求没有带上正文。批准后模型会按计划文件执行。
          </p>
        )}
        {planFilePath ? (
          <p className="truncate font-mono text-caption text-faint">{planFilePath}</p>
        ) : null}
      </div>
    </Modal>
  );
}

// ═══════════════ AskUserQuestion 答题框 ═══════════════
type QState = { selected: string[]; other: string };

function AskUserQuestionModal({
  open,
  onOpenChange,
  requestId,
  questions,
  inputJson,
  onRespond,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  requestId: string;
  questions: AqQuestion[];
  inputJson: AqInput;
  onRespond: PermissionRespond;
}) {
  const [state, setState] = useState<Record<string, QState>>(() => {
    const init: Record<string, QState> = {};
    for (const q of questions) init[q.question] = { selected: [], other: "" };
    return init;
  });
  const [error, setError] = useState<number | null>(null);
  const sectionRefs = useRef<(HTMLElement | null)[]>([]);

  useEffect(() => {
    const init: Record<string, QState> = {};
    for (const q of questions) init[q.question] = { selected: [], other: "" };
    setState(init);
    setError(null);
  }, [requestId]);

  // 校验失败时把焦点送到出错那题的第一个选项并滚进视口(PC-13):此前只有一圈红边,
  // 读屏用户听不到、三题的长表单里也看不见。
  useEffect(() => {
    if (error === null) return;
    const section = sectionRefs.current[error];
    if (!section) return;
    section.scrollIntoView?.({ block: "nearest" });
    section.querySelector<HTMLElement>('[role="radio"],[role="checkbox"]')?.focus();
  }, [error]);

  const setQ = (qtext: string, next: Partial<QState>) => {
    setState((s) => ({ ...s, [qtext]: { ...s[qtext], ...next } }));
    // 用户一动作就撤掉错误提示,不必等再次点提交。
    setError(null);
  };

  const toggle = (q: AqQuestion, label: string) => {
    const cur = state[q.question] ?? { selected: [], other: "" };
    if (q.multiSelect) {
      const has = cur.selected.includes(label);
      setQ(q.question, { selected: has ? cur.selected.filter((l) => l !== label) : [...cur.selected, label] });
    } else {
      setQ(q.question, { selected: [label], other: label === OTHER ? cur.other : "" });
    }
  };

  // 选项组键盘导航(PC-12,WAI-ARIA radiogroup / group 模式):方向键在选项间移动焦点,
  // 单选题移动即选中;Home / End 到首末。此前每个选项都是独立 Tab 停靠点,三题十二项要按十二次 Tab。
  const onOptionsKeyDown = (q: AqQuestion) => (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const forward = e.key === "ArrowDown" || e.key === "ArrowRight";
    const backward = e.key === "ArrowUp" || e.key === "ArrowLeft";
    if (!forward && !backward && e.key !== "Home" && e.key !== "End") return;
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"],[role="checkbox"]'),
    );
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = idx;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (forward) next = idx < 0 ? 0 : (idx + 1) % items.length;
    else next = idx <= 0 ? items.length - 1 : idx - 1;
    e.preventDefault();
    items[next].focus();
    if (!q.multiSelect) items[next].click();
  };
  /** 单选题只让「已选 / 无选择时的第一项」进 Tab 序列(roving tabindex);多选题按 checkbox 惯例各自可 Tab。 */
  const optionTabIndex = (q: AqQuestion, qs: QState, label: string, first: boolean) => {
    if (q.multiSelect) return 0;
    if (qs.selected.length === 0) return first ? 0 : -1;
    return qs.selected.includes(label) ? 0 : -1;
  };

  const submit = () => {
    const answers: Record<string, string> = {};
    const annotations: Record<string, { preview: string }> = {};
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const qs = state[q.question] ?? { selected: [], other: "" };
      if (qs.selected.length === 0) {
        setError(i);
        return;
      }
      if (q.multiSelect) {
        answers[q.question] = qs.selected.join(", ");
      } else {
        const only = qs.selected[0];
        if (only === OTHER) {
          const text = qs.other.trim();
          if (!text) {
            setError(i);
            return;
          }
          answers[q.question] = text;
        } else {
          answers[q.question] = only;
          const opt = (q.options ?? []).find((o) => o && o.label !== OTHER && o.label === only);
          if (opt?.preview) annotations[q.question] = { preview: opt.preview };
        }
      }
    }
    onRespond({
      requestId,
      behavior: "allow",
      updatedInput: {
        ...inputJson,
        answers,
        ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
      },
    });
    onOpenChange(false);
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      mobile="sheet"
      title="用户问答"
      description={questions.length > 1 ? `共 ${questions.length} 题` : "请回答以下问题"}
      className="max-w-xl"
      footer={
        <>
          <Button
            variant="ghost"
            onClick={() => {
              onRespond({ requestId, behavior: "deny", message: "User skipped" });
              onOpenChange(false);
            }}
          >
            暂不回答，让它继续
          </Button>
          <Button
            variant="primary"
            className="oc-spring-press"
            onClick={submit}
          >
            提交
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {questions.map((q, idx) => {
          const qs = state[q.question] ?? { selected: [], other: "" };
          const hasPreview = !q.multiSelect && (q.options ?? []).some((o) => !!o.preview);
          const safeOptions = (q.options ?? []).filter((o) => o && o.label !== OTHER);
          const showOther = !hasPreview && !q.multiSelect;
          const preview = qs.selected[0]
            ? safeOptions.find((o) => o.label === qs.selected[0])?.preview
            : undefined;
          const errorId = `aq-error-${idx}`;
          return (
            <section
              key={idx}
              ref={(el) => {
                sectionRefs.current[idx] = el;
              }}
              className={cn("space-y-2", error === idx && "rounded-lg ring-2 ring-danger ring-offset-2 ring-offset-elevated")}
            >
              {/* 多题时给序号(PC-14):底部只写「共 N 题」,滚到中间不知道答到第几题。 */}
              {(q.header || questions.length > 1) && (
                <div className="flex items-baseline justify-between gap-2 text-caption font-medium text-faint">
                  <span className="uppercase tracking-wide">{q.header}</span>
                  {questions.length > 1 && (
                    <span className="shrink-0 tabular-nums">
                      {idx + 1} / {questions.length}
                    </span>
                  )}
                </div>
              )}
              <div className="text-title font-medium text-fg">{q.question}</div>
              <div
                className="grid gap-1.5"
                role={q.multiSelect ? "group" : "radiogroup"}
                aria-label={q.question}
                aria-describedby={error === idx ? errorId : undefined}
                onKeyDown={onOptionsKeyDown(q)}
              >
                {safeOptions.map((opt, optIdx) => {
                  const sel = qs.selected.includes(opt.label);
                  return (
                    <button
                      type="button"
                      key={opt.label}
                      role={q.multiSelect ? "checkbox" : "radio"}
                      aria-checked={sel}
                      tabIndex={optionTabIndex(q, qs, opt.label, optIdx === 0)}
                      onClick={() => toggle(q, opt.label)}
                      className={cn(
                        "oc-btn-tactile flex min-h-11 items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition-[background-color,border-color,color,opacity] duration-150",
                        sel
                          ? "border-accent bg-accent-soft/75"
                          : "border-border bg-surface hover:border-border-strong hover:bg-hover",
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex size-4 shrink-0 items-center justify-center border transition-colors",
                          sel ? "border-accent bg-accent text-accent-fg" : "border-border-strong",
                          q.multiSelect ? "rounded-xs" : "rounded-full",
                        )}
                      >
                        {sel && <Check size={11} strokeWidth={2.2} />}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-section font-medium text-fg">{opt.label}</span>
                        {opt.description && (
                          <span className="mt-0.5 block text-meta text-muted">{opt.description}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
                {showOther && (
                  // biome-ignore lint/a11y/useSemanticElements: 富样式选项卡沿用 button,按 WAI-ARIA radio 模式补语义(M12)
                  <button
                    type="button"
                    role="radio"
                    aria-checked={qs.selected.includes(OTHER)}
                    tabIndex={optionTabIndex(q, qs, OTHER, safeOptions.length === 0)}
                    onClick={() => toggle(q, OTHER)}
                    className={cn(
                      "oc-btn-tactile flex min-h-11 items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition-[background-color,border-color,color,opacity] duration-150",
                      qs.selected.includes(OTHER)
                        ? "border-accent bg-accent-soft/75"
                        : "border-border bg-surface hover:border-border-strong hover:bg-hover",
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                        qs.selected.includes(OTHER) ? "border-accent bg-accent text-accent-fg" : "border-border-strong",
                      )}
                    >
                      {qs.selected.includes(OTHER) && <Check size={11} strokeWidth={2.2} />}
                    </span>
                    <span className="text-section font-medium text-fg">其他（自行输入）</span>
                  </button>
                )}
              </div>
              {showOther && qs.selected.includes(OTHER) && (
                <input
                  type="text"
                  value={qs.other}
                  autoFocus
                  onChange={(e) => setQ(q.question, { other: e.target.value })}
                  // 输入框里回车直接提交(PC-15),不必再去找底部按钮。
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    submit();
                  }}
                  // placeholder 不构成可访问名(探针 label=null),读屏需要显式名字。
                  aria-label="其他答案"
                  placeholder="输入你的答案…"
                  className="oc-field-control w-full rounded-lg border border-border-control/30 px-3 py-2 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-section"
                />
              )}
              {hasPreview && preview && (
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-code px-3 py-2 text-meta text-muted">
                  {preview}
                </pre>
              )}
              {error === idx && (
                <div id={errorId} role="alert" className="text-meta text-danger">
                  请先回答此题
                </div>
              )}
            </section>
          );
        })}
      </div>
    </Modal>
  );
}
