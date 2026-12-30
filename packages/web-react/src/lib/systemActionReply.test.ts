import type { SystemActionDetail } from "@openclaude/protocol/browser";
import { describe, expect, it, vi } from "vitest";
import type { SystemActionCardActions } from "./chat/tool/context";
import {
  confirmationFollowup,
  getReplyCardCount,
  isConfirmationReply,
  registerReplyCard,
  replyCard,
  sendSystemActionReply,
  subscribeReplyCardCount,
} from "./systemActionReply";

const id = "1cd58fa7-bce2-4c0e-9f07-e61639389a41";
const session = "web-test";
const agent = "editor";
const last = { role: "assistant", text: '详情\n```ui\n{"type":"system_action","proposalId":"' + id + '"}\n```' };

function fixture() {
  const detail: SystemActionDetail = {
    id, operationId: "admin.pools.antigravity-reverify", title: "复验", state: "prepared", executor: "master",
    createdAt: 1, updatedAt: 1, expiresAt: Date.now() + 60000, result: null,
    previewHash: "a".repeat(64), replySessionId: session, replyAgentId: agent,
    preview: {
      title: "复验", description: "一次", before: [], after: [], scope: "test",
      consequences: ["保留授权"], price: { kind: "usage", label: "按量", rates: [{ label: "上限", value: "1" }] },
      destructive: false, riskTier: "high",
    },
  };
  const actions: SystemActionCardActions = {
    identityKey: "fixture", getDetail: vi.fn(async () => detail), deny: vi.fn(),
    getConfirmation: vi.fn(async () => ({ detail, nonce: "single" })),
    confirm: vi.fn(async () => ({ ...detail, state: "succeeded" as const })),
  };
  const card = { detail, available: () => true, begin: vi.fn(), finish: vi.fn() };
  const remove = registerReplyCard(actions, card);
  const valid = () => replyCard(actions, session, agent, [last]) === card;
  return { detail, actions, card, remove, valid };
}

describe("user confirmation messages for the current agent's system actions", () => {
  it("accepts explicit whole instructions only and sends a lookup, not an approval credential", () => {
    for (const s of ["确认", "帮我确认", "请帮我确认。", "确认执行", "同意执行", "确认，继续", "Confirm!", "好的，确认", "确认吧", "确认恢复", "同意"])
      expect(isConfirmationReply(s)).toBe(true);
    for (const s of ["不确认", "确认？", "好", "好的", "我说的是我直接发送确认", "确认\n", "确认之前先暂停", "「确认」", ""])
      expect(isConfirmationReply(s)).toBe(false);
    const followup = confirmationFollowup("帮我确认", id);
    expect(followup).toContain("帮我确认\n");
    expect(followup).toContain(id);
    expect(followup).toContain("result");
    expect(followup).not.toMatch(/nonce|previewHash|prepare|token/i);
  });
  it("supports regular user actions, non-main agents, free and fixed-price proposals", async () => {
    const { detail, actions, card, valid } = fixture();
    detail.operationId = "preferences.update";
    detail.preview!.riskTier = "medium";
    detail.preview!.price = { kind: "none", label: "免费" };
    expect(valid()).toBe(true);
    detail.preview!.price = { kind: "fixed", label: "费用" };
    expect(valid()).toBe(false);
    detail.preview!.price = { kind: "fixed", label: "费用", unit: "credits", amountFen: "500" };
    expect(valid()).toBe(true);
    expect(await sendSystemActionReply(actions, card, valid)).toBe(true);
  });
  it("requires a mounted owner card in this session and allows confirming after follow-up Q&A or cron notices", () => {
    const { card, actions, valid, remove } = fixture();
    expect(valid()).toBe(true);
    expect(replyCard(actions, "other", agent, [last])).toBeNull();
    expect(replyCard(actions, session, "other", [last])).toBeNull();
    expect(replyCard({ ...actions }, session, agent, [last])).toBeNull();
    // Follow-up user questions, normal assistant answers, and cron pushes do not invalidate an unexpired card.
    expect(replyCard(actions, session, agent, [
      last,
      { role: "user", text: "这会扣费吗？" },
      { role: "assistant", text: "不会扣费，仅做只读校验。" },
    ])).toBe(card);
    expect(replyCard(actions, session, agent, [last, { role: "assistant", text: "定时提醒", cronPush: true }])).toBe(card);
    // Streaming, duplicate/forged proposalId, or standalone cancelled/cronPush rows must still fail closed.
    for (const row of [
      { ...last, _completed: false },
      { ...last, text: last.text + last.text },
      { ...last, text: last.text.replace('"proposalId"', '"args":{},"proposalId"') },
      { ...last, text: last.text.replace("```ui", "```example") },
    ]) expect(replyCard(actions, session, agent, [last, row])).toBeNull();
    for (const standalone of [
      { ...last, role: "user" },
      { ...last, cancelled: true },
      { ...last, cronPush: true },
    ]) expect(replyCard(actions, session, agent, [standalone])).toBeNull();
    const detach = registerReplyCard(actions, { ...card });
    expect(valid()).toBe(false);
    expect(getReplyCardCount(actions)).toBe(2);
    detach();
    expect(getReplyCardCount(actions)).toBe(1);
    remove();
    expect(getReplyCardCount(actions)).toBe(0);
    expect(valid()).toBe(false);
  });
  it("notifies subscribers when mounted reply card count changes", () => {
    const { actions, card, remove } = fixture();
    const listener = vi.fn();
    const unsubscribe = subscribeReplyCardCount(actions, listener);
    expect(getReplyCardCount(actions)).toBe(1);
    const detach = registerReplyCard(actions, { ...card });
    expect(getReplyCardCount(actions)).toBe(2);
    expect(listener).toHaveBeenCalledTimes(1);
    detach();
    expect(getReplyCardCount(actions)).toBe(1);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    remove();
    expect(listener).toHaveBeenCalledTimes(2);
  });
  it("does not allow unbound, inactive or incomplete previews", () => {
    for (const override of [
      { replyAgentId: undefined }, { replySessionId: undefined }, { executor: "browser" },
      { state: "expired" }, { expiresAt: Date.now() - 1 }, { preview: null },
    ]) {
      const { detail, valid } = fixture();
      Object.assign(detail, override);
      expect(valid()).toBe(false);
    }
    const { detail, valid } = fixture();
    detail.preview!.price.rates = [];
    expect(valid()).toBe(false);
  });
  it("consumes one challenge, not two simultaneous sends", async () => {
    const { actions, card, valid } = fixture();
    const first = sendSystemActionReply(actions, card, valid);
    expect(await sendSystemActionReply(actions, card, valid)).toBe(false);
    expect(await first).toBe(true);
    expect(actions.getConfirmation).toHaveBeenCalledExactlyOnceWith(id);
    expect(actions.confirm).toHaveBeenCalledExactlyOnceWith(id, { previewHash: card.detail.previewHash, nonce: "single" });
  });
  it("rejects stale identity, card unmount, price drift, session drift and lost replies without retry", async () => {
    for (const change of ["switch", "unmount", "price", "session", "agent", "lost"]) {
      const { actions, card, remove, valid, detail } = fixture();
      let active = true;
      vi.mocked(actions.getConfirmation).mockImplementationOnce(async () => {
        if (change === "switch") active = false;
        if (change === "unmount") remove();
        const next = { ...detail };
        if (change === "price") next.previewHash = "b".repeat(64);
        if (change === "session") next.replySessionId = "elsewhere";
        if (change === "agent") next.replyAgentId = "another";
        return { detail: next, nonce: "test" };
      });
      if (change === "lost") vi.mocked(actions.confirm).mockRejectedValueOnce(new Error("lost"));
      expect(await sendSystemActionReply(actions, card, () => active && valid())).toBe(false);
      expect(actions.confirm).toHaveBeenCalledTimes(change === "lost" ? 1 : 0);
      expect(card.finish).toHaveBeenCalledTimes(1);
    }
  });
});
