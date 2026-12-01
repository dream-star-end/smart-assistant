import { describe, expect, test } from "vitest";
import { recoverySkippedNotice } from "./recoveryNotices.js";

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
    }

    const balanceMsg = recoverySkippedNotice("MODEL_SWITCH_INSUFFICIENT_BALANCE");
    expect(balanceMsg).toContain("余额不足");
    expect(balanceMsg).not.toContain("服务端安全校验未通过");
  });

  test("maps MODEL_AUTHORITY_REJECTED and UNRESOLVED_AGENT_MODEL to model availability notice", () => {
    for (const reason of ["MODEL_AUTHORITY_REJECTED", "UNRESOLVED_AGENT_MODEL"]) {
      expect(recoverySkippedNotice(reason)).toContain("当前模型不可用或无权限");
    }
  });
});
