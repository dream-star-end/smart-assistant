import { describe, expect, test } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import {
  createFindTextMatcher, findMatches, indexFindHits, locateFindMatch, stepMatch, timelineMessageKey,
} from "./findInSession";

function mk(over: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role">): ChatMessage {
  return { text: "", ts: 1, ...over };
}

describe("timelineMessageKey", () => {
  test("优先 _timelineUnitKey，否则 id，空则 single-missing", () => {
    expect(timelineMessageKey({ id: "m1", _timelineUnitKey: "unit:1" })).toBe("unit:1");
    expect(timelineMessageKey({ id: "m1" })).toBe("m1");
    expect(timelineMessageKey({ id: "" })).toBe("single-missing");
    expect(timelineMessageKey(undefined)).toBe("single-missing");
  });
});

describe("findMatches", () => {
  const messages: ChatMessage[] = [
    mk({ id: "u1", role: "user", text: "Hello World" }),
    mk({ id: "a1", role: "assistant", text: "hello there", _timelineUnitKey: "unit:a1" }),
    mk({ id: "t1", role: "tool", text: "hello from tool" }),
    mk({ id: "u2", role: "user", text: "其他内容" }),
    mk({ id: "th1", role: "thinking", text: "hello thinking" }),
  ];

  test("空 query 无命中", () => {
    expect(findMatches(messages, "")).toEqual([]);
    expect(findMatches(messages, "   ")).toEqual([]);
  });

  test("只搜 user/assistant，大小写不敏感，key 走 timelineMessageKey", () => {
    expect(findMatches(messages, "HELLO")).toEqual([
      { index: 0, key: "u1" },
      { index: 1, key: "unit:a1" },
    ]);
  });

  test("角色筛选保留原始下标与时间线键，全部仍只搜问答", () => {
    expect(findMatches(messages, " hello ", "all")).toEqual(findMatches(messages, "hello"));
    expect(findMatches(messages, " HELLO ", "user")).toEqual([{ index: 0, key: "u1" }]);
    expect(findMatches(messages, " HELLO ", "assistant")).toEqual([{ index: 1, key: "unit:a1" }]);
    expect(findMatches(messages, "其他", "assistant")).toEqual([]);
  });

  test("不匹配 tool/thinking 即使正文包含 query", () => {
    expect(findMatches(messages, "tool")).toEqual([]);
    expect(findMatches(messages, "thinking")).toEqual([]);
  });

  test("无命中返回空数组", () => {
    expect(findMatches(messages, "zzz")).toEqual([]);
  });

  test("同一搜索换词与筛选按最新全文匹配，超出缓存也保留尾部命中", () => {
    const matchesText = createFindTextMatcher();
    const msg = mk({ id: "same", role: "assistant", text: "İstanbul ΣΟΣ 汉字".repeat(12) });
    for (const query of ["İST", "σος", "汉字"]) {
      expect(findMatches([msg], query, "assistant", matchesText)).toEqual([{ index: 0, key: "same" }]);
    }
    msg.text = "CHANGED".repeat(18);
    expect(findMatches([msg], "汉字", "all", matchesText)).toEqual([]);
    expect(findMatches([msg], "changed", "all", matchesText)).toEqual([{ index: 0, key: "same" }]);
    msg.text = `${"A".repeat(1024 * 1024)}最后一行END`;
    expect(findMatches([msg], "最后一行End", "all", matchesText)).toEqual([{ index: 0, key: "same" }]);
  });

  test("英文快速匹配不改变 Unicode 小写语义，含标点输入始终按字面查找", () => {
    const matcher = createFindTextMatcher();
    for (const [text, query] of [
      ["ABC-123", "abc"], ["İ", "i"], ["Kelvin", "KELVIN"], ["ſ", "s"], ["ı", "I"],
      ["axb", "a.b"], ["a.b", "A.B"], ["book", ".*"], ["example", "[a-z]"], ["a", "a+"],
    ]) {
      const msg = mk({ id: "s", role: "user", text });
      expect(findMatches([msg], query, "all", matcher)).toHaveLength(text.toLowerCase().includes(query.toLowerCase()) ? 1 : 0);
    }
  });

  test("纯汉字数字直接查找；混合大小写和小写展开仍按 Unicode 全文匹配", () => {
    const row = mk({ id: "a", role: "assistant", text: "第12轮 İTEM" });
    let reads = 0;
    const reader = (m: ChatMessage, needle: string) => { reads++; return m.text.toLowerCase().includes(needle); };
    expect(findMatches([row], "第12轮", "all", reader)).toHaveLength(1);
    expect(findMatches([row], "第13轮", "all", reader)).toHaveLength(0);
    expect(reads).toBe(0);
    expect(findMatches([row], "第12轮 i", "all", reader)).toHaveLength(1);
    expect(findMatches([row], "\u0307te", "all", reader)).toHaveLength(1);
    expect(reads).toBe(2);
  });
});

describe("stepMatch", () => {
  const matches = [
    { index: 0, key: "a" },
    { index: 2, key: "b" },
    { index: 5, key: "c" },
  ];

  test("空列表返回 -1", () => {
    expect(stepMatch([], 0, 1)).toBe(-1);
    expect(stepMatch([], 0, -1)).toBe(-1);
  });

  test("越界 current 时下一从 0、上一从末项", () => {
    expect(stepMatch(matches, -1, 1)).toBe(0);
    expect(stepMatch(matches, 99, 1)).toBe(0);
    expect(stepMatch(matches, -1, -1)).toBe(2);
  });

  test("环形步进", () => {
    expect(stepMatch(matches, 0, 1)).toBe(1);
    expect(stepMatch(matches, 2, 1)).toBe(0);
    expect(stepMatch(matches, 0, -1)).toBe(2);
    expect(stepMatch(matches, 1, -1)).toBe(0);
  });

  test("输入后游标在第一项时第一次下一处走向第二项", () => {
    expect(stepMatch(matches, 0, 1)).toBe(1);
  });
});

describe("locateFindMatch", () => {
  const { targets } = indexFindHits([
    { key: "team-a", memberKeys: ["g1", "g2"] },
    { key: "u-needle", memberKeys: ["u-needle"] },
    { key: "u-tail", memberKeys: ["u-tail"] },
  ], new Set(["u-needle", "u-tail", "g1", "g2", "filtered-out", "u-missing"]));

  test("相同键跨组出现：所有包含行都高亮，跳转只取首个匹配，不因排序覆盖", () => {
    const { targets, rowKeys } = indexFindHits([
      { key: "process:a", memberKeys: ["lead", "answer"] },
      { key: "answer", memberKeys: ["answer"] },
      { key: "process:b", memberKeys: ["answer", "next"] },
    ], new Set(["answer", "next"]));
    expect([...rowKeys]).toEqual(["process:a", "answer", "process:b"]);
    expect(locateFindMatch(targets, { index: 2, key: "answer" })).toEqual({
      renderIndex: 0, renderKey: "process:a", memberKey: "answer",
    });
    expect(locateFindMatch(targets, { index: 4, key: "next" })?.renderIndex).toBe(2);
  });

  test("按 key 映射到 coalesce 后的 renderIndex，不用原始下标", () => {
    const match = { index: 3, key: "u-needle" };
    expect(locateFindMatch(targets, match)).toEqual({
      renderIndex: 1,
      renderKey: "u-needle",
      memberKey: "u-needle",
    });
  });

  test("团队卡之后的可搜消息落到合并后的下一项，而不是原始 messages 下标", () => {
    expect(locateFindMatch(targets, { index: 2, key: "u-needle" })?.renderIndex).toBe(1);
    expect(locateFindMatch(targets, { index: 2, key: "u-needle" })?.renderIndex).not.toBe(2);
  });

  test("映射失败取消，不猜原始 index 指向的另一行", () => {
    expect(locateFindMatch(targets, { index: 0, key: "filtered-out" })).toBeNull();
    expect(locateFindMatch(targets, { index: 1, key: "u-missing" })).toBeNull();
    expect(locateFindMatch(targets, null)).toBeNull();
  });
});
