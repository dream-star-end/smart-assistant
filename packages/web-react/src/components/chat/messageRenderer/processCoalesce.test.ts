import { expect, test } from "vitest";
import type { ChatMessage } from "../../../lib/chat/model";
import { discloseProcess } from "./processCoalesce";
import { coalesceTeam } from "./teamCoalesce";

function tool(id: string, owner?: string): ChatMessage {
  return {
    id, role: "tool", text: "读取", ts: 10, toolName: "Read", inputJson: { file_path: "notes.md" },
    _turnOwnerId: owner, _source: "server", _turnTapeComplete: true, _completed: true,
  };
}

function project(rows: ChatMessage[], parents?: ReadonlyMap<string, string>) {
  return discloseProcess(
    coalesceTeam(rows, 0, true), rows, rows.map((m) => m.role === "assistant"), true, parents,
  );
}

const answer: ChatMessage = {
  id: "answer", role: "assistant", text: "已核对", ts: 12, _clientMessageId: "first", _turnTapeComplete: true,
};

test("分页缺少新提问：完整的旧答复和工作记录不被归入新轮，归属检查线性增长", () => {
  let reads = 0;
  const history = Array.from({ length: 160 }, (_, i) => {
    const row = tool(`step${i}`);
    Object.defineProperty(row, "_turnOwnerId", { get() { reads++; return "first"; } });
    return row;
  });
  const next = { ...tool("live", "next"), _completed: false, _turnTapeComplete: false };
  const items = project([...history, answer, next]);
  expect(items.map((item) => item.kind)).toEqual(["process", "single", "process"]);
  expect(items[0]).toMatchObject({ active: false });
  expect(items[1]).toMatchObject({ m: answer });
  expect(items[2]).toMatchObject({ active: true, members: [next] });
  expect(reads).toBeLessThan(history.length * 20);
});

test("不能只看最后一个 owner：中途异轮算分隔，恢复子轮和无归属行则不算", () => {
  const rows = [tool("start", "first"), answer, tool("other", "child"), tool("unknown"), tool("end", "first")];
  const visible = (parents?: ReadonlyMap<string, string>) =>
    project(rows, parents).some((item) => item.kind === "single" && item.m === answer);
  expect(visible()).toBe(true);
  expect(visible(new Map([["child", "first"]]))).toBe(false);
});
