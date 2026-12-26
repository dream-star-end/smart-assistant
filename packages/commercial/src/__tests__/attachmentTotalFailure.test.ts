import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { rejectedDispatchFailureCode } from "../dispatch/attachmentTotalFailure.js";

describe("attachment total failure code", () => {
  it("rejected dispatch keeps DISPATCH_NOT_ACCEPTED unless the attachment total code parses", () => {
    const plain = { kind: "ok", state: "rejected", outcome: "not_accepted" };
    const foreign = { kind: "ok", userFailureCode: "PLEASE_RETRY" };
    const unreachable = { kind: "unreachable", detail: "down", userFailureCode: "ATTACHMENT_TOTAL_EXCEEDED:1" };
    const over = { kind: "ok", userFailureCode: "ATTACHMENT_TOTAL_EXCEEDED:345649213" };
    assert.equal(rejectedDispatchFailureCode(plain), "DISPATCH_NOT_ACCEPTED");
    assert.equal(rejectedDispatchFailureCode(foreign), "DISPATCH_NOT_ACCEPTED");
    assert.equal(rejectedDispatchFailureCode(unreachable), "DISPATCH_NOT_ACCEPTED");
    assert.equal(rejectedDispatchFailureCode(over), "ATTACHMENT_TOTAL_EXCEEDED:345649213");
  });
});

it("idle rejection keeps its bounded remaining interval through the master allowlist", () => {
  assert.equal(rejectedDispatchFailureCode({ kind: "ok", userFailureCode: "IDLE_RECOVERY_PENDING:7" }), "IDLE_RECOVERY_PENDING:7");
  assert.equal(rejectedDispatchFailureCode({ kind: "ok", userFailureCode: "IDLE_RECOVERY_PENDING:999" }), "DISPATCH_NOT_ACCEPTED");
});

it("preserves only the exact privacy rejection on confirmed container responses", () => {
  const userFailureCode = "PROMPT_PRIVACY_UNAVAILABLE";
  assert.equal(rejectedDispatchFailureCode({ kind: "ok", userFailureCode }), userFailureCode);
  assert.equal(rejectedDispatchFailureCode({ kind: "unreachable", userFailureCode }), "DISPATCH_NOT_ACCEPTED");
  assert.equal(rejectedDispatchFailureCode({ kind: "ok", userFailureCode: userFailureCode + ":private" }), "DISPATCH_NOT_ACCEPTED");
});

it("preserves only an exact compaction refusal confirmed by the container", () => {
  const userFailureCode = "SESSION_COMPACT_IN_PROGRESS";
  assert.equal(rejectedDispatchFailureCode({ kind: "ok", userFailureCode }), userFailureCode);
  assert.equal(rejectedDispatchFailureCode({ kind: "unreachable", userFailureCode }), "DISPATCH_NOT_ACCEPTED");
  assert.equal(rejectedDispatchFailureCode({ kind: "ok", userFailureCode: userFailureCode + ":detail" }), "DISPATCH_NOT_ACCEPTED");
});
