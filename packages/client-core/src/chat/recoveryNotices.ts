/** User-facing reasons for rejected server-authoritative recovery. */
export const MODEL_SWITCH_CONFIRMATION_CTA_LABEL = "重试并确认费用";

export type TransientNotice = {
  text: string;
  ts: number;
  reason?: string;
  sourceClientMessageId?: string;
};

const MODEL_SWITCH_CONFIRMATION_REASONS = new Set([
  "MODEL_SWITCH_CONFIRMATION_REQUIRED",
  "MODEL_SWITCH_QUOTE_CHANGED",
  "MODEL_SWITCH_REQUEST_ID_REQUIRED",
]);

export function isModelSwitchConfirmationReason(code: unknown): boolean {
  if (typeof code !== "string") return false;
  return MODEL_SWITCH_CONFIRMATION_REASONS.has(code.trim().toUpperCase());
}

export function isModelSwitchConfirmationNotice(
  notice: { text?: string; reason?: string } | null | undefined,
): boolean {
  if (!notice) return false;
  if (isModelSwitchConfirmationReason(notice.reason)) return true;
  return (
    typeof notice.text === "string" &&
    (notice.text.includes("确认费用") || notice.text.includes("首轮费用需要"))
  );
}

export function modelSwitchConfirmationNotice(code: unknown): string {
  const normalized = typeof code === "string" ? code.trim().toUpperCase() : "";
  if (normalized === "MODEL_SWITCH_QUOTE_CHANGED") {
    return "上下文或模型费用已变化，原消息已保留。请点击「重试并确认费用」重新确认后发送。";
  }
  if (normalized === "MODEL_SWITCH_REQUEST_ID_REQUIRED") {
    return "模型切换首轮费用需要重新确认，原消息已保留。请点击「重试并确认费用」继续。";
  }
  return "模型切换首轮费用需要确认，原消息已保留。请点击「重试并确认费用」确认费用后发送。";
}

export function modelSwitchConfirmationErrorPresentation(normalized: string, ref?: string) {
  return {
    code: normalized,
    fixedMessage: true,
    title: "需要确认模型切换费用",
    message: modelSwitchConfirmationNotice(normalized),
    ...(ref ? { detail: `请求 ID：${ref}` } : {}),
    waived: false,
  };
}

/** Human feedback for a server-authoritative recovery rejection. Keep the
 * optimistic child disposable, but never make the user's click look inert. */
export function recoverySkippedNotice(reason?: string): string {
  switch (reason) {
    case "source_not_latest":
      return "未从断点继续：会话已有更新，原任务仍已保留。请在最新消息后再试。";
    case "source_not_recoverable":
    case "source_tape_completed":
      return "未从断点继续：服务端没有确认到可恢复的中断断点，原任务仍已保留。";
    case "completed_replay_forbidden":
    case "automatic_replay_not_proven":
    case "source_not_safely_replayable":
      return "没有重放原请求：服务端无法证明它尚未执行。原任务仍已保留，可从已保存的断点继续。";
    case "source_tape_malformed":
      return "没法从保存的进度继续。任务内容还在，请刷新后再试。";
    case "recovery_mode_mismatch":
      return "没法从断点继续，原有进度已保留。请刷新后重试，或重新发送一次。";
    case "automatic_checkpoint_unsafe":
      return "自动续跑已跳过，原有进度已保留。请手动从进度继续，或重新发送一次。";
    case "automatic_retry_exhausted":
      return "自动恢复已达到次数上限，原任务仍已保留。请在错误卡上手动重试。";
    case "capability_unavailable":
      return "暂时无法从断点继续：当前服务版本不支持这次恢复。原任务仍已保留，请刷新后再试。";
    case "invalid_lineage":
    case "identity_mismatch":
    case "identity_reused":
    case "automatic_lineage_mismatch":
    case "automatic_attempt_mismatch":
      return "未从断点继续：这次恢复请求已经过期或与当前会话不一致。原任务仍已保留，请刷新后再试。";
    case "MODEL_SWITCH_CONFIRMATION_REQUIRED":
    case "MODEL_SWITCH_QUOTE_CHANGED":
    case "MODEL_SWITCH_REQUEST_ID_REQUIRED":
      return "自动恢复已暂停：模型切换首轮费用需要确认，原任务仍已保留。请点击重试并确认费用后继续。";
    case "MODEL_SWITCH_INSUFFICIENT_BALANCE":
      return "自动恢复已暂停：可用余额不足以覆盖模型切换首轮预估，原任务仍已保留。请充值后在错误卡上继续。";
    case "INSUFFICIENT_CREDITS":
    case "ERR_INSUFFICIENT_CREDITS":
    case "insufficient_credits":
      return "自动恢复已暂停：账户可用积分不足，原任务仍已保留。请充值后在错误卡上继续。";
    case "UNAUTHORIZED_MODEL":
    case "MODEL_NOT_AVAILABLE":
    case "MODEL_AUTHORITY_REJECTED":
    case "UNRESOLVED_AGENT_MODEL":
    case "ERR_MODEL_UNAUTHORIZED":
    case "antigravity_authority_rejected":
      return "自动恢复已暂停：当前模型不可用或无权限，原任务仍已保留。请切换模型后继续。";
    default:
      return "未从断点继续：服务端安全校验未通过。原任务仍已保留，请刷新后再试。";
  }
}
