/**
 * 终态错误卡(W3 FE-errors)。懒加载块:它按错误码查 protocol 错误目录(约 7KB gzip),
 * 目录不进首屏(first-screen-budget)。入口见 lazyTurnErrorNotice.tsx。
 *
 * 正文:服务端给的 userError 优先,否则按码查目录;这一轮特有的说法(计费事实、白名单原因、
 * 冻结的旧快照正文)由调用方作为 fixedBody 传入。动作按目录建议,执行入口由调用方给。
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { parseAttachmentTotalExceeded } from "@openclaude/protocol/uploadLimits";
import { parseIdleRecoveryPending } from "@openclaude/protocol/idleRecoveryError";
import type { ChatMessage } from "../../lib/chat/model";
import {
  isModelSwitchConfirmationNotice,
  isModelSwitchConfirmationReason,
  MODEL_SWITCH_CONFIRMATION_CTA_LABEL,
} from "../../lib/chat/recoveryNotices";
import { resolveTurnErrorCard } from "@openclaude/client-core/chat/turnErrorCardResolver";
import { type ErrorNoticeAction, type UserError, userFacingError } from "../../lib/userErrorView";
import type { CardCallbacks } from "./cards";
import { errorTechnicalDetails, standaloneErrorTitle } from "../../lib/chat/userErrorNotice";
import { resolveUserError } from "../../lib/chat/userErrorLookup";
import type { NoticeTone } from "../../lib/ui/statusTone";
import { ErrorTechDetails } from "../ErrorTechDetails";
import { Notice } from "../ui/Notice";
import { errorNoticeActions, type ErrorNoticeActionsInput, noticeActions } from "./errorNoticeActions";
import { renderDeferredTurnStatus } from "./deferredTurnStatus";

export { ErrorTechDetails };

export const BOX_CAPACITY_HELD_WAIT_SECONDS = 15;
const autoContinuedBoxHoldKeys = new Set<string>();

export function _resetBoxCapacityHoldAutoContinueForTest(): void {
  autoContinuedBoxHoldKeys.clear();
}

const RATE_LIMIT_OR_MODEL_UNAVAILABLE_CODES = new Set([
  "rate_limited",
  "rate_limit",
  "model_capacity",
  "remote_node_profile_capacity_exhausted",
  "remote_lane_capacity_exhausted",
  "model_not_available",
  "model_unavailable",
  "unresolved_agent_model",
  "unauthorized_model",
  "desktop_requires_remote_pool_model",
  "upstream_overloaded",
  "provider_overloaded",
  "service_unavailable",
]);

function isRateLimitOrModelUnavailable(userError: UserError, rawCode?: string): boolean {
  const code = (userError.code || rawCode || "").toLowerCase();
  if (code === "box_capacity_held") return false;
  if (RATE_LIMIT_OR_MODEL_UNAVAILABLE_CODES.has(code)) return true;
  return userError.category === "capacity" || userError.category === "model";
}

export type TurnErrorNoticeProps = {
  role: "alert" | "status";
  tone: NoticeTone;
  title?: ReactNode;
  className?: string;
  /** 服务端给的人话错误(错误帧 / 提交时的快照);没有就按 code 查目录。 */
  userError?: UserError;
  code?: string;
  /** 这一轮特有的正文;有它就不用目录正文。 */
  fixedBody?: string;
  /** 正文下的补充说明。 */
  note?: ReactNode;
  /** 目录建议 → 可执行的按钮(最多两个)。终态卡传门控输入,由本块按目录排出按钮(errorNoticeActions)。 */
  actions: ((userError: UserError) => readonly ErrorNoticeAction[]) | Omit<ErrorNoticeActionsInput, "userError">;
  /** 技术详情(码、请求 ID、消息 ID),默认收起。 */
  details?: string | Parameters<typeof errorTechnicalDetails>[0];
  /** OCV5-734: 唯一消息键,保证 box_capacity_held 释放后自动继续至多触发一次。 */
  holdKey?: string;
  /** 可选：限流 / 模型不可用时引导切换备用模型的回调（未传时优先复用 actions.cb.onOpenModelPicker）。 */
  onOpenModelPicker?: () => void;
};

function sanitizeTurnErrorCopy(text: string | undefined, isBoxCapacityHeld: boolean): string | undefined {
  if (!text) return text;
  if (isBoxCapacityHeld) {
    return "前一步执行仍在收尾，已有进度已保留，请稍后继续。";
  }
  return text.replace(/在\s*Box\s*上的?/gi, "").replace(/\bBox\b/gi, "服务端");
}

function BoxCapacityWaitingStatus({
  secondsLeft,
  onContinueNow,
}: {
  secondsLeft: number;
  onContinueNow: () => void;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="box-capacity-waiting-status"
      className="flex flex-wrap items-center gap-2.5 py-1.5 text-body text-muted"
    >
      <span className="oc-dots" aria-hidden>
        <span />
        <span />
        <span />
      </span>
      <span className="min-w-0 break-words">上一步仍在收尾，约 {secondsLeft} 秒后自动继续…</span>
      <button
        type="button"
        onClick={onContinueNow}
        className="oc-btn-tactile inline-flex items-center rounded-md text-caption font-medium text-accent underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-2"
      >
        立即继续
      </button>
    </div>
  );
}

export function TurnErrorNotice(p: TurnErrorNoticeProps) {
  const userError = resolveUserError(p.userError, p.code);
  const details = typeof p.details === "string" ? p.details : p.details ? errorTechnicalDetails(p.details) : undefined;
  const baseActions = typeof p.actions === "function" ? p.actions(userError) : errorNoticeActions({ ...p.actions, userError });
  const isBoxCapacityHeld = userError.code === "box_capacity_held" || p.code === "box_capacity_held";
  const retryAction = isBoxCapacityHeld ? baseActions.find((a) => a.label === "继续") : undefined;
  const holdKey = p.holdKey
    ?? (typeof p.actions !== "function" ? p.actions.msg.id : undefined)
    ?? (typeof p.details === "object" && p.details ? (p.details.clientMessageId ?? p.details.requestId) : undefined)
    ?? "box_capacity_held";
  const retryOnClickRef = useRef(retryAction?.onClick);
  retryOnClickRef.current = retryAction?.onClick;
  const canAutoWait = isBoxCapacityHeld && !!retryAction;
  const [secondsLeft, setSecondsLeft] = useState(() =>
    canAutoWait && !autoContinuedBoxHoldKeys.has(holdKey) ? BOX_CAPACITY_HELD_WAIT_SECONDS : 0,
  );

  useEffect(() => {
    if (!canAutoWait) return;
    if (autoContinuedBoxHoldKeys.has(holdKey)) {
      setSecondsLeft(0);
      return;
    }
    if (secondsLeft <= 0) {
      autoContinuedBoxHoldKeys.add(holdKey);
      retryOnClickRef.current?.();
      return;
    }
    const timer = window.setTimeout(() => {
      setSecondsLeft((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [canAutoWait, holdKey, secondsLeft]);

  // 短暂自动等待期不弹中断告警卡，改为静默轻等待；仅自动继续仍未恢复或已过自动重试时才展示温和提示。
  if (canAutoWait && secondsLeft > 0) {
    return (
      <BoxCapacityWaitingStatus
        secondsLeft={secondsLeft}
        onContinueNow={() => {
          autoContinuedBoxHoldKeys.add(holdKey);
          setSecondsLeft(0);
          retryOnClickRef.current?.();
        }}
      />
    );
  }

  const openModelPicker =
    p.onOpenModelPicker ??
    (typeof p.actions !== "function" && p.actions.isLastTurn ? p.actions.cb.onOpenModelPicker : undefined);
  const alreadyHasSwitchModel = baseActions.some(
    (a) => a.label === "切换模型" || a.label === "切换备用模型继续",
  );
  const wantFallbackModelCta =
    Boolean(openModelPicker) &&
    !alreadyHasSwitchModel &&
    isRateLimitOrModelUnavailable(userError, p.code);

  const effectiveActions =
    wantFallbackModelCta && baseActions.length < 2
      ? [...baseActions, { label: "切换备用模型继续", onClick: openModelPicker! }]
      : baseActions;
  const inlineFallbackCta =
    wantFallbackModelCta && baseActions.length >= 2 ? (
      <div className="mt-1.5">
        <button
          type="button"
          onClick={openModelPicker}
          className="oc-btn-tactile inline-flex items-center rounded-md text-caption font-medium text-accent underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          切换备用模型继续
        </button>
      </div>
    ) : null;

  // 历史快照与旧服务的 userError 也可能带原始异常。仅在呈现边界兜底；
  // 不改快照、动作、错误性质或技术详情，按对应目录保留认证/额度等具体原因。
  const bodyText = userFacingError(
    sanitizeTurnErrorCopy(p.fixedBody ?? userError.message, isBoxCapacityHeld),
    resolveUserError(undefined, userError.code === "unexpected_error" ? p.code : userError.code).message,
  );
  const fallbackTitle = standaloneErrorTitle(userError);

  return (
    <Notice
      role={isBoxCapacityHeld ? "status" : p.role}
      tone={isBoxCapacityHeld ? "progress" : p.tone}
      className={p.className}
      title={typeof p.title === "string" ? userFacingError(p.title, fallbackTitle) : p.title ?? fallbackTitle}
      actions={noticeActions(effectiveActions)}
      details={details ? <ErrorTechDetails text={details} /> : undefined}
    >
      {bodyText}
      {p.note}
      {inlineFallbackCta}
    </Notice>
  );
}

/** Durable dispatch failure rendered as status, never as Agent-authored text. */
export function TurnStatusCard({
  msg,
  cb,
  currentTurn,
}: {
  msg: ChatMessage;
  cb: CardCallbacks;
  currentTurn: boolean;
}) {
  const resolved = resolveTurnErrorCard(msg);
  if (resolved.kind === "held" || resolved.kind === "silent" || resolved.kind === "none") {
    return null;
  }
  const card = resolved.card;
  const presented = resolved.presented;
  const effectiveCode = card?.code ?? presented?.code ?? msg._errorCode;
  const attachmentTotalBlocked = parseAttachmentTotalExceeded(msg._errorCode) !== null
    || effectiveCode === "attachment_total_exceeded";
  const source = !attachmentTotalBlocked && !parseIdleRecoveryPending(msg._errorCode) && currentTurn ? cb.resolveInterruptedContinuation?.(msg) : undefined;
  const needsModelSwitchConfirm =
    isModelSwitchConfirmationReason(msg._recoverySkippedReason) ||
    isModelSwitchConfirmationReason(msg._errorCode) ||
    isModelSwitchConfirmationNotice({
      text: msg._recoverySkippedNotice,
      reason: msg._recoverySkippedReason,
    });
  const retry =
    needsModelSwitchConfirm && currentTurn
      ? cb.onRetryModelSwitchConfirmation
        ? {
            label: MODEL_SWITCH_CONFIRMATION_CTA_LABEL,
            onClick: () =>
              cb.onRetryModelSwitchConfirmation?.({
                message: msg,
                sourceClientMessageId: msg._clientMessageId,
              }),
          }
        : source && cb.onContinueInterrupted
          ? {
              label: MODEL_SWITCH_CONFIRMATION_CTA_LABEL,
              onClick: () => cb.onContinueInterrupted?.(msg),
            }
          : undefined
      : source && cb.onContinueInterrupted
        ? { label: "继续", onClick: () => cb.onContinueInterrupted?.(msg) }
        : undefined;
  const deferred = renderDeferredTurnStatus(msg, resolved, currentTurn, retry?.onClick);
  if (deferred) return deferred;
  const details = {
    code: msg._errorCode,
    requestId: msg.usage?.traceId,
    clientMessageId: msg._clientMessageId,
    detail: card?.detail ?? presented?.detail,
  };
  if (resolved.kind === "stopped") {
    const techDetails = errorTechnicalDetails(details);
    return (
      <Notice
        role="status"
        tone="stopped"
        className="animate-in"
        title={presented?.title ?? "已停止本轮生成"}
        actions={noticeActions(currentTurn && retry ? [retry] : [])}
        details={techDetails ? <ErrorTechDetails text={techDetails} /> : undefined}
      />
    );
  }
  if (!card) return null;
  return (
    <TurnErrorNotice
      role="status"
      tone={card.tone}
      className="animate-in"
      title={card.title}
      userError={card.userError}
      code={card.code}
      fixedBody={card.fixedBody}
      note={
        card.recoverySkippedNote ? (
          <p data-testid="recovery-skipped-notice" className="mt-1.5">
            {userFacingError(card.recoverySkippedNote, "未能自动继续。")}
          </p>
        ) : undefined
      }
      actions={() => (currentTurn && retry ? [retry] : [])}
      onOpenModelPicker={currentTurn ? cb.onOpenModelPicker : undefined}
      details={details}
      holdKey={msg.id}
    />
  );
}
