import { describe, expect, test } from "vitest";
import {
  isModelSwitchConfirmationNotice,
  isModelSwitchConfirmationReason,
  MODEL_SWITCH_CONFIRMATION_CTA_LABEL,
  modelSwitchConfirmationNotice,
  recoverySkippedNotice,
} from "./recoveryNotices.js";

describe("recoverySkippedNotice (OCV5-970)", () => {
  test("maps MODEL_SWITCH_* pause reasons to actionable messages instead of generic security failure", () => {
    for (const reason of [
      "MODEL_SWITCH_CONFIRMATION_REQUIRED",
      "MODEL_SWITCH_QUOTE_CHANGED",
      "MODEL_SWITCH_REQUEST_ID_REQUIRED",
    ]) {
      const msg = recoverySkippedNotice(reason);
      expect(msg).toContain("费用需要确认");
      expect(msg).not.toContain("服务端安全校验未通过");
      expect(isModelSwitchConfirmationReason(reason)).toBe(true);
      expect(isModelSwitchConfirmationReason(reason.toLowerCase())).toBe(true);
      expect(isModelSwitchConfirmationNotice({ text: msg, reason })).toBe(true);
      expect(isModelSwitchConfirmationNotice({ text: msg })).toBe(true);
      expect(modelSwitchConfirmationNotice(reason)).toContain(MODEL_SWITCH_CONFIRMATION_CTA_LABEL);
    }

    const balanceMsg = recoverySkippedNotice("MODEL_SWITCH_INSUFFICIENT_BALANCE");
    expect(balanceMsg).toContain("余额不足");
    expect(balanceMsg).not.toContain("服务端安全校验未通过");
    expect(isModelSwitchConfirmationReason("MODEL_SWITCH_INSUFFICIENT_BALANCE")).toBe(false);
    expect(
      isModelSwitchConfirmationNotice({
        text: balanceMsg,
        reason: "MODEL_SWITCH_INSUFFICIENT_BALANCE",
      }),
    ).toBe(false);
    expect(isModelSwitchConfirmationNotice({ text: "重连中，正在同步进度…" })).toBe(false);
  });

  test("maps MODEL_AUTHORITY_REJECTED and UNRESOLVED_AGENT_MODEL to model availability notice", () => {
    for (const reason of ["MODEL_AUTHORITY_REJECTED", "UNRESOLVED_AGENT_MODEL"]) {
      expect(recoverySkippedNotice(reason)).toContain("当前模型不可用或无权限");
    }
  });

  test("explains preserved progress without misleading '这句没有发出去' copy on skipped continuation (OCV5-1506)", () => {
    for (const reason of ["automatic_checkpoint_unsafe", "recovery_mode_mismatch"]) {
      const msg = recoverySkippedNotice(reason);
      expect(msg).toContain("原有进度已保留");
      expect(msg).not.toContain("这句没有发出去");
    }
    expect(recoverySkippedNotice("automatic_checkpoint_unsafe")).toContain("手动从进度继续");
    expect(recoverySkippedNotice("recovery_mode_mismatch")).toContain("从断点继续");
  });
});
