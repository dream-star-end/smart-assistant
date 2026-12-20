import { expect, test } from "vitest";
import type { ChatMessage } from "../../../lib/chat/model";
import { HIDDEN_REVIEWER_AGENT_ID } from "../../../lib/chat/render";
import { coalesceTeam } from "./teamCoalesce";

function delegate(id: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role: "agent-group", text: id, ts: 10, _delegate: true, _delegateAgentId: id, ...extra };
}

test("按用户、叙述阶段和物理页组队：保留首个出现位置、交错次序与迟到成本", () => {
  const rows: ChatMessage[] = [
    { id: "u1", role: "user", text: "分工", ts: 1 },
    delegate("skipped"),
    delegate("one"),
    delegate("two", { _historyPageKey: "p" }),
    delegate("review", { _delegateAgentId: HIDDEN_REVIEWER_AGENT_ID }),
    delegate("exact", { _timelineRecord: true }),
    { id: "push", role: "assistant", text: "定时消息", cronPush: true, ts: 12 },
    delegate("three"),
    delegate("four", { _historyPageKey: "p" }),
    { id: "mid", role: "assistant", text: "收到反馈", ts: 14 },
    delegate("next"),
    { id: "final", role: "assistant", text: "完成", ts: 16 },
    { id: "u2", role: "user", text: "新一轮", ts: 17 },
    delegate("solo", { _delegateAgentId: "one" }),
  ];
  const run = () => coalesceTeam(rows, 2, false);
  const first = run();
  expect(first.map((item) => item.kind === "single" ? item.m.id : item.members.map((m) => m.id))).toEqual([
    ["one", "three"], ["two", "four"], "review", "exact", "push", "mid", "next", "final", "u2", "solo",
  ]);
  rows[11]!.usage = { delegates: [{ agentId: "one", costCredits: "9007199254740993" }] };
  const updated = run();
  expect(updated[0]).toMatchObject({ kind: "team", delegateCosts: { one: "9007199254740993" } });
  if (updated[0]?.kind !== "team" || first[0]?.kind !== "team") throw new Error("missing team");
  expect(updated[0].sig).not.toBe(first[0].sig);
  expect(updated.at(-1)).toMatchObject({ kind: "single", delegateCost: undefined });
});

test("长委派历史：增加批次不应使每批都回扫全部行", () => {
  const batches = 80;
  const rows: ChatMessage[] = [];
  let reads = 0;
  for (let i = 0; i < batches; i++) {
    rows.push({ id: `q${i}`, role: "user", text: "问题", ts: i }, delegate(`a${i}`), delegate(`b${i}`));
  }
  for (const row of rows) {
    const role = row.role;
    Object.defineProperty(row, "role", { get() { reads++; return role; } });
  }
  const items = coalesceTeam(rows, 0, true);
  expect(items.filter((item) => item.kind === "team")).toHaveLength(batches);
  // Deterministic work budget, independent of CPU speed or CI contention.
  expect(reads).toBeLessThan(rows.length * 32);
});
