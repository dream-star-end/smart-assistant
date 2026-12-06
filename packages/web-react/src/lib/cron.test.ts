import { describe, expect, it } from "vitest";
import {
  buildSchedule,
  cronHuman,
  describeNextRun,
  formatShanghaiTimeInLocal,
  scheduleToPreset,
} from "./cron";

describe("cronHuman", () => {
  it("每天定点", () => expect(cronHuman("0 9 * * *")).toBe("每天 09:00"));
  it("每周单日", () => expect(cronHuman("30 9 * * 1")).toBe("每周一 09:30"));
  it("每周多日", () => expect(cronHuman("0 9 * * 1,3,5")).toBe("每周一、三、五 09:00"));
  it("某月某日", () => expect(cronHuman("0 8 15 6 *")).toBe("6月15日 08:00"));
  it("每月某日", () => expect(cronHuman("0 8 1 * *")).toBe("每月1日 08:00"));
  it("非法回退原串", () => expect(cronHuman("nope")).toBe("nope"));
  it("空串", () => expect(cronHuman("")).toBe(""));
  // ── 步进（*/N）支持（仅日/月/周均为 * 的清晰形态）──
  it("时位步进带分钟(真实 skill-check 排程) → 每 N 小时的第 M 分", () =>
    expect(cronHuman("47 */6 * * *")).toBe("每 6 小时的第 47 分"));
  it("分位步进 → 每 N 分钟", () => expect(cronHuman("*/15 * * * *")).toBe("每 15 分钟"));
  it("分位步进(单数字) → 每 N 分钟", () => expect(cronHuman("*/5 * * * *")).toBe("每 5 分钟"));
  it("时位步进且分位 * → 每 N 小时", () => expect(cronHuman("* */6 * * *")).toBe("每 6 小时"));
  it("时位步进带分钟 0 → 每 N 小时的第 0 分(不臆测收整)", () =>
    expect(cronHuman("0 */2 * * *")).toBe("每 2 小时的第 0 分"));
  // ── 区间（a-b）支持：周位 / 时位（X-03：巡检排程此前整串回退）──
  it("周区间 → 每周一至五", () => expect(cronHuman("0 9 * * 1-5")).toBe("每周一至五 09:00"));
  it("周区间 + 单日混排", () => expect(cronHuman("0 9 * * 1-3,6")).toBe("每周一至三、六 09:00"));
  it("巡检排程：分位步进 + 时段 + 周区间", () =>
    expect(cronHuman("*/30 9-19 * * 1-5")).toBe("每周一至五 9–19 点每 30 分钟"));
  it("时段 + 分位整数 → 每小时第 M 分", () => expect(cronHuman("0 9-18 * * *")).toBe("每天 9–18 点每小时第 0 分"));
  it("时段 + 分位 * → 每分钟", () => expect(cronHuman("* 9-18 * * *")).toBe("每天 9–18 点每分钟"));
  it("分位步进 + 周区间（时位 *）", () => expect(cronHuman("*/30 * * * 1-5")).toBe("每周一至五 每 30 分钟"));
  it("时位步进 + 单个星期", () => expect(cronHuman("0 */2 * * 1")).toBe("每周一 每 2 小时的第 0 分"));
  // ── 无法明确表达的复杂形态 → 回退原串，不臆测 ──
  it("周区间倒序回退", () => expect(cronHuman("0 9 * * 5-1")).toBe("0 9 * * 5-1"));
  it("周区间越界回退", () => expect(cronHuman("0 9 * * 1-9")).toBe("0 9 * * 1-9"));
  it("时段倒序回退", () => expect(cronHuman("*/30 19-9 * * *")).toBe("*/30 19-9 * * *"));
  it("时段 + 固定日回退", () => expect(cronHuman("*/15 9-18 1 * *")).toBe("*/15 9-18 1 * *"));
  it("时段 + 分位复杂回退", () => expect(cronHuman("1-5 9-18 * * *")).toBe("1-5 9-18 * * *"));
  it("日与周同时限定回退（任一命中即执行，一句说不清）", () =>
    expect(cronHuman("0 8 15 6 1")).toBe("0 8 15 6 1"));
  it("分位步进 + 固定时位回退(歧义)", () => expect(cronHuman("*/15 9 * * *")).toBe("*/15 9 * * *"));
  it("时位步进 + 固定日回退", () => expect(cronHuman("0 */2 15 * *")).toBe("0 */2 15 * *"));
  it("日位 step 回退", () => expect(cronHuman("0 9 */2 * *")).toBe("0 9 */2 * *"));
  it("周位 step 回退", () => expect(cronHuman("0 9 * * */2")).toBe("0 9 * * */2"));
  it("步长越界回退(*/99 分钟)", () => expect(cronHuman("*/99 * * * *")).toBe("*/99 * * * *"));
  it("非 5 段回退", () => expect(cronHuman("0 9 * * * *")).toBe("0 9 * * * *"));
  it("越界数字回退", () => expect(cronHuman("60 25 * * *")).toBe("60 25 * * *"));
});

describe("buildSchedule", () => {
  // 用带偏移的绝对时刻，断言与运行机器时区无关：模拟北京时间 2026-06-28 09:25。
  const now = new Date("2026-06-28T09:25:00+08:00");

  it("daily → 重复", () =>
    expect(buildSchedule("daily", { time: "09:00" })).toEqual({ schedule: "0 9 * * *", oneshot: false }));
  it("weekdays → 工作日（周一至周五）", () =>
    expect(buildSchedule("weekdays", { time: "09:15" })).toEqual({
      schedule: "15 9 * * 1-5",
      oneshot: false,
    }));
  it("weekly → 带星期", () =>
    expect(buildSchedule("weekly", { time: "09:30", weekday: 1 })).toEqual({
      schedule: "30 9 * * 1",
      oneshot: false,
    }));
  it("monthly → 每月指定日", () =>
    expect(buildSchedule("monthly", { time: "10:00", monthday: 15 })).toEqual({
      schedule: "0 10 15 * *",
      oneshot: false,
    }));
  it("monthly 非法日期报错", () =>
    expect(() => buildSchedule("monthly", { time: "10:00", monthday: 32 })).toThrow(/1–31/));
  it("hourly → 每 N 小时", () =>
    expect(buildSchedule("hourly", { everyHours: 4, minute: 30 })).toEqual({
      schedule: "30 */4 * * *",
      oneshot: false,
    }));
  it("hourly 默认 0 分，非法小时报错", () => {
    expect(buildSchedule("hourly", { everyHours: 6 })).toEqual({
      schedule: "0 */6 * * *",
      oneshot: false,
    });
    expect(() => buildSchedule("hourly", { everyHours: 24 })).toThrow(/1–23/);
  });
  // after/once 换算成上海挂钟分量（Asia/Shanghai），与机器时区无关。
  it("after → 一次性，上海挂钟", () =>
    expect(buildSchedule("after", { minutes: 10, now })).toEqual({ schedule: "35 9 28 6 *", oneshot: true }));
  it("once → 一次性，上海挂钟", () =>
    expect(buildSchedule("once", { at: "2026-06-28T10:00:00+08:00", now })).toEqual({
      schedule: "0 10 28 6 *",
      oneshot: true,
    }));
  it("once 过去时间报错", () =>
    expect(() => buildSchedule("once", { at: "2026-06-28T09:00:00+08:00", now })).toThrow(/过去/));
  it("once 超过一年报错（5 段 cron 无年份）", () =>
    expect(() => buildSchedule("once", { at: "2027-07-01T10:00:00+08:00", now })).toThrow(/一年内/));
  it("after 超过一年报错", () =>
    expect(() => buildSchedule("after", { minutes: 600000, now })).toThrow(/一年内/));
  it("advanced 透传 + oneshot", () =>
    expect(buildSchedule("advanced", { cron: "0 9 * * 1", oneshot: true })).toEqual({
      schedule: "0 9 * * 1",
      oneshot: true,
    }));
  it("advanced 非 5 段报错", () => expect(() => buildSchedule("advanced", { cron: "0 9" })).toThrow(/5 段/));
  it("daily 缺时间报错", () => expect(() => buildSchedule("daily", {})).toThrow());
  it("weekly 非法星期报错", () =>
    expect(() => buildSchedule("weekly", { time: "09:00", weekday: 9 })).toThrow(/星期/));
  it("after 缺分钟报错", () => expect(() => buildSchedule("after", {})).toThrow(/分钟/));
});

describe("scheduleToPreset", () => {
  it("recovers daily/weekdays/weekly/monthly/hourly presets produced by buildSchedule", () => {
    expect(scheduleToPreset("30 9 * * *")).toEqual({ mode: "daily", time: "09:30", weekday: 1 });
    expect(scheduleToPreset("0 9 * * 1-5")).toEqual({ mode: "weekdays", time: "09:00" });
    expect(scheduleToPreset("0 18 * * 5")).toEqual({ mode: "weekly", time: "18:00", weekday: 5 });
    expect(scheduleToPreset("0 9 1 * *")).toEqual({ mode: "monthly", time: "09:00", monthday: 1 });
    expect(scheduleToPreset("15 */4 * * *")).toEqual({ mode: "hourly", everyHours: 4, minute: 15 });
  });

  it("refuses complex/out-of-range forms (edit form falls back to advanced)", () => {
    expect(scheduleToPreset("*/5 * * * *")).toBeNull();
    expect(scheduleToPreset("0 9 1 6 *")).toBeNull(); // 固定月日
    expect(scheduleToPreset("0 9 * * 1,3")).toBeNull(); // 多星期
    expect(scheduleToPreset("99 9 * * *")).toBeNull();
    expect(scheduleToPreset("")).toBeNull();
    expect(scheduleToPreset(undefined)).toBeNull();
  });
});

describe("formatShanghaiTimeInLocal", () => {
  const summerRef = new Date("2026-07-15T12:00:00Z");

  it("returns null when browser timezone is Asia/Shanghai", () => {
    expect(formatShanghaiTimeInLocal("09:00", "Asia/Shanghai", summerRef)).toBeNull();
  });

  it("converts Beijing time to UTC and Tokyo with local time preview", () => {
    expect(formatShanghaiTimeInLocal("09:00", "UTC", summerRef)).toEqual({
      hm: "01:00",
      dayOffset: 0,
      label: "约合你本地时间 01:00",
    });
    expect(formatShanghaiTimeInLocal("23:30", "Asia/Tokyo", summerRef)).toEqual({
      hm: "00:30",
      dayOffset: 1,
      label: "约合你本地时间 00:30（次日）",
    });
    expect(formatShanghaiTimeInLocal("09:00", "America/New_York", summerRef)).toEqual({
      hm: "21:00",
      dayOffset: -1,
      label: "约合你本地时间 21:00（前一日）",
    });
  });
});

describe("describeNextRun", () => {
  const now = Date.parse("2026-09-07T12:00:00.000Z");

  it("future → 下次 + 绝对 title", () => {
    const at = new Date(now + 2 * 60 * 60_000).toISOString();
    const d = describeNextRun(at, now);
    expect(d.kind).toBe("future");
    expect(d.label).toBe("下次");
    expect(d.title).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it("overdue < 5min → 即将执行", () => {
    const at = new Date(now - 2 * 60_000).toISOString();
    const d = describeNextRun(at, now);
    expect(d).toMatchObject({ kind: "soon", label: "即将执行" });
    expect(d.title).toBeTruthy();
  });

  it("overdue ≥ 5min → 已过点 · 原定 HH:mm", () => {
    const past = new Date(now - 90 * 60_000);
    const d = describeNextRun(past.toISOString(), now);
    const hh = String(past.getHours()).padStart(2, "0");
    const mm = String(past.getMinutes()).padStart(2, "0");
    expect(d.kind).toBe("overdue");
    expect(d.label).toBe(`已过点 · 原定 ${hh}:${mm}`);
    expect(d.title).toContain(`${hh}:${mm}`);
  });

  it("missing nextRunAt → 下次时间未知", () => {
    expect(describeNextRun(null, now)).toEqual({ kind: "unknown", label: "下次时间未知" });
    expect(describeNextRun(undefined, now)).toEqual({ kind: "unknown", label: "下次时间未知" });
    expect(describeNextRun("", now)).toEqual({ kind: "unknown", label: "下次时间未知" });
  });
});
