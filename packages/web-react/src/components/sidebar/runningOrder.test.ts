import { describe, expect, it } from "vitest";
import type { Session } from "../../lib/types";
import {
  compareByUpdatedDesc,
  compareSessionsRunningThenUpdated,
  groupSessionsByRecency,
  partitionProjectsActiveFirst,
  partitionProjectsRunningFirst,
  sortSessionsRunningThenUpdated,
} from "./runningOrder";

function s(id: string, updatedAt: string) {
  return { id, updatedAt };
}

describe("compareByUpdatedDesc", () => {
  it("更新时间倒序；同时间按 id 升序，结果确定", () => {
    expect(compareByUpdatedDesc(s("a", "2026-01-02"), s("b", "2026-01-01"))).toBeLessThan(0);
    expect(compareByUpdatedDesc(s("a", "2026-01-01"), s("b", "2026-01-02"))).toBeGreaterThan(0);
    expect(compareByUpdatedDesc(s("a", "same"), s("b", "same"))).toBeLessThan(0);
    expect(compareByUpdatedDesc(s("b", "same"), s("a", "same"))).toBeGreaterThan(0);
    expect(compareByUpdatedDesc(s("a", "same"), s("a", "same"))).toBe(0);
  });
});

describe("sortSessionsRunningThenUpdated", () => {
  it("组内运行中置顶；多个运行中仍按更新时间倒序；空闲保持时间倒序", () => {
    const running = new Set(["run-old", "run-new"]);
    const ordered = sortSessionsRunningThenUpdated(
      [
        s("idle-new", "2026-08-20T12:00:00.000Z"),
        s("run-old", "2026-08-20T10:00:00.000Z"),
        s("idle-old", "2026-08-20T09:00:00.000Z"),
        s("run-new", "2026-08-20T11:00:00.000Z"),
      ],
      running,
    ).map((x) => x.id);
    expect(ordered).toEqual(["run-new", "run-old", "idle-new", "idle-old"]);
  });

  it("会话结束后回落到按时间该在的位置（不再因曾运行而粘在顶部）", () => {
    const list = [
      s("was-running", "2026-08-20T10:00:00.000Z"),
      s("newer-idle", "2026-08-20T12:00:00.000Z"),
    ];
    expect(sortSessionsRunningThenUpdated(list, new Set(["was-running"])).map((x) => x.id)).toEqual([
      "was-running",
      "newer-idle",
    ]);
    expect(sortSessionsRunningThenUpdated(list, new Set()).map((x) => x.id)).toEqual([
      "newer-idle",
      "was-running",
    ]);
  });

  it("同时间戳多次排序结果一致（稳定，不因输入顺序抖动）", () => {
    const running = new Set(["r"]);
    const a = [s("r", "t"), s("z", "t"), s("m", "t")];
    const b = [s("m", "t"), s("r", "t"), s("z", "t")];
    expect(sortSessionsRunningThenUpdated(a, running).map((x) => x.id)).toEqual(["r", "m", "z"]);
    expect(sortSessionsRunningThenUpdated(b, running).map((x) => x.id)).toEqual(["r", "m", "z"]);
  });

  it("比较函数与 sort 一致：运行中永远小于空闲", () => {
    const running = new Set(["r"]);
    expect(compareSessionsRunningThenUpdated(s("r", "old"), s("i", "new"), running)).toBeLessThan(0);
    expect(compareSessionsRunningThenUpdated(s("i", "new"), s("r", "old"), running)).toBeGreaterThan(0);
  });
});

describe("partitionProjectsRunningFirst", () => {
  it("含运行会话的真实项目上浮，其余保持既有相对序；无运行时不改序", () => {
    const projects = [{ id: "p-a" }, { id: "p-b" }, { id: "p-c" }];
    expect(partitionProjectsRunningFirst(projects, (id) => id === "p-c" || id === "p-b").map((p) => p.id)).toEqual([
      "p-b",
      "p-c",
      "p-a",
    ]);
    expect(partitionProjectsRunningFirst(projects, () => false).map((p) => p.id)).toEqual(["p-a", "p-b", "p-c"]);
  });

  it("多个运行项目之间保持传入的相对序（即既有 sortOrder / 拖拽覆盖）", () => {
    const projects = [{ id: "first" }, { id: "second" }, { id: "third" }];
    expect(partitionProjectsRunningFirst(projects, (id) => id === "first" || id === "third").map((p) => p.id)).toEqual([
      "first",
      "third",
      "second",
    ]);
  });
});

describe("partitionProjectsActiveFirst", () => {
  it("按分值降序稳定上浮：运行中(2) > 仅刚完成未读(1) > 其余(0)，同档维持原相对序", () => {
    const projects = [
      { id: "idle-1" },
      { id: "done-1" },
      { id: "run-1" },
      { id: "done-2" },
      { id: "idle-2" },
      { id: "run-2" },
    ];
    const score = (id: string) => (id.startsWith("run") ? 2 : id.startsWith("done") ? 1 : 0);
    expect(partitionProjectsActiveFirst(projects, score).map((p) => p.id)).toEqual([
      "run-1",
      "run-2",
      "done-1",
      "done-2",
      "idle-1",
      "idle-2",
    ]);
  });

  it("已满足活跃序或全同分时保持原数组顺序与引用不变", () => {
    const projects = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const same = partitionProjectsActiveFirst(projects, () => 0);
    expect(same).toBe(projects);
  });
});

describe("groupSessionsByRecency", () => {
  function makeSession(id: string, updatedAt: string): Session {
    return {
      id,
      title: `会话 ${id}`,
      ownerUserId: "u1",
      updatedAt,
      messageCount: 1,
    };
  }

  it("按本地日期分成 今天 / 昨天 / 近 7 天 / 更早 四个非空桶，且桶内保持输入顺序", () => {
    const now = new Date(2026, 10, 20, 15, 30, 0);
    const todayEarly = new Date(2026, 10, 20, 9, 0, 0).toISOString();
    const todayLate = new Date(2026, 10, 20, 14, 0, 0).toISOString();
    const yesterday = new Date(2026, 10, 19, 20, 0, 0).toISOString();
    const threeDaysAgo = new Date(2026, 10, 17, 12, 0, 0).toISOString();
    const sixDaysAgo = new Date(2026, 10, 14, 0, 1, 0).toISOString();
    const tenDaysAgo = new Date(2026, 10, 10, 12, 0, 0).toISOString();

    const groups = groupSessionsByRecency(
      [
        makeSession("today-run-first", todayEarly),
        makeSession("today-idle-second", todayLate),
        makeSession("yest-1", yesterday),
        makeSession("w-1", threeDaysAgo),
        makeSession("w-2", sixDaysAgo),
        makeSession("old-1", tenDaysAgo),
        makeSession("old-bad", "not-a-date"),
      ],
      now.getTime(),
    );

    expect(groups.map(([label, list]) => [label, list.map((x) => x.id)])).toEqual([
      ["今天", ["today-run-first", "today-idle-second"]],
      ["昨天", ["yest-1"]],
      ["近 7 天", ["w-1", "w-2"]],
      ["更早", ["old-1", "old-bad"]],
    ]);
  });

  it("空列表返回空数组且不生成空桶", () => {
    const now = new Date(2026, 10, 20, 15, 0, 0).getTime();
    expect(groupSessionsByRecency([], now)).toEqual([]);
    const onlyYesterday = groupSessionsByRecency(
      [makeSession("y1", new Date(2026, 10, 19, 10, 0, 0).toISOString())],
      now,
    );
    expect(onlyYesterday.map(([label]) => label)).toEqual(["昨天"]);
  });
});
