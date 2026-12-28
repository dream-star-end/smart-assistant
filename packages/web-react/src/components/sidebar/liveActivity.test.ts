import { describe, expect, it } from "vitest";
import type { ChatProject, Session } from "../../lib/types";
import {
  LIVE_BUCKET_META,
  collectLiveActivity,
  filterLiveActivityItems,
  formatRelativeDoneTime,
  liveActivityItemLabel,
  resolveEffectiveLiveFilter,
} from "./liveActivity";

function makeSession(over: Partial<Session> & { id: string }): Session {
  return {
    title: `会话 ${over.id}`,
    ownerUserId: "u1",
    updatedAt: "2026-11-20T04:00:00.000Z",
    messageCount: 2,
    ...over,
  };
}

function makeProject(id: string, name: string): ChatProject {
  return {
    id,
    name,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    sessionCount: 1,
  };
}

describe("liveActivity 纯聚合模型", () => {
  it("无活态会话时返回 total=0 与全 0 计数", () => {
    const summary = collectLiveActivity({
      sessions: [
        makeSession({ id: "s1", lastOutcome: "completed" }),
        makeSession({ id: "s2", lastOutcome: "crashed" }),
        makeSession({ id: "s3", archived: true, runState: "running" }),
      ],
    });
    expect(summary.total).toBe(0);
    expect(summary.items).toEqual([]);
    expect(summary.counts).toEqual({ all: 0, needs_you: 0, running: 0, unread_done: 0 });
  });

  it("按 待拍板(approval > answer) > 运行中 > 刚完成未读 稳定排序且单会话不重复入桶", () => {
    const sessions: Session[] = [
      makeSession({ id: "s-unread-old", title: "旧未读", updatedAt: "2026-11-20T01:00:00.000Z", lastOutcome: "completed" }),
      makeSession({ id: "s-unread-new", title: "新未读", updatedAt: "2026-11-20T02:00:00.000Z", lastOutcome: "completed" }),
      makeSession({ id: "s-err-unread", title: "报错未读不算完成", updatedAt: "2026-11-20T05:00:00.000Z", lastOutcome: "crashed" }),
      makeSession({ id: "s-run-old", title: "运行旧", updatedAt: "2026-11-20T03:00:00.000Z", runState: "running" }),
      makeSession({ id: "s-swarm", title: "蜂群协作", updatedAt: "2026-11-20T04:00:00.000Z", projectId: "p1", runState: "running" }),
      makeSession({ id: "s-answer", title: "待回复", updatedAt: "2026-11-20T06:00:00.000Z", runState: "running" }),
      makeSession({ id: "s-approval-old", title: "待拍板旧", updatedAt: "2026-11-20T04:00:00.000Z", runState: "running" }),
      makeSession({ id: "s-approval-new", title: "待拍板新", updatedAt: "2026-11-20T05:00:00.000Z" }),
    ];

    const summary = collectLiveActivity({
      sessions,
      projects: [makeProject("p1", "科研论文")],
      isSending: (id) => id === "s-approval-old",
      sessionNeedsYou: (id) => {
        if (id === "s-approval-old" || id === "s-approval-new") return "approval";
        if (id === "s-answer") return "answer";
        return null;
      },
      unreadIds: new Set(["s-unread-old", "s-unread-new", "s-err-unread", "s-run-old"]),
      swarmSessionIds: new Set(["s-swarm"]),
    });

    expect(summary.counts).toEqual({
      all: 7,
      needs_you: 3,
      running: 2,
      unread_done: 2,
    });
    expect(summary.items.map((i) => i.session.id)).toEqual([
      "s-approval-new",
      "s-approval-old",
      "s-answer",
      "s-swarm",
      "s-run-old",
      "s-unread-new",
      "s-unread-old",
    ]);
    expect(summary.byBucket.running[0]!.isSwarm).toBe(true);
    expect(summary.byBucket.running[0]!.projectName).toBe("科研论文");
    expect(liveActivityItemLabel(summary.byBucket.needs_you[0]!)).toBe("待确认");
    expect(liveActivityItemLabel(summary.byBucket.needs_you[2]!)).toBe("待回复");
    expect(liveActivityItemLabel(summary.byBucket.running[0]!)).toBe("协作中");
    expect(liveActivityItemLabel(summary.byBucket.running[1]!)).toBe("运行中");
    expect(liveActivityItemLabel(summary.byBucket.unread_done[0]!)).toBe("刚完成");
    expect(LIVE_BUCKET_META.running.shortLabel).toBe("运行");
    expect(LIVE_BUCKET_META.unread_done.shortLabel).toBe("完成");
    expect(LIVE_BUCKET_META.unread_done.label).toBe("刚完成未查看");
  });

  it("本轮已恢复的未读会话计入刚完成，中断不冒充完成", () => {
    const summary = collectLiveActivity({
      sessions: [
        makeSession({ id: "done", unread: true, lastOutcome: "crashed", lastErrorCode: "SERVICE_RESTART" }),
        makeSession({ id: "paused", unread: true, lastOutcome: "completed" }),
        makeSession({ id: "remote", unread: true, lastOutcome: "interrupted" }),
      ],
      liveTerminal: (id) => id === "remote" ? undefined : {
        lastOutcome: id === "done" ? "completed" : "interrupted", lastErrorCode: null,
      },
    });
    expect(summary.byBucket.unread_done.map(item => item.session.id)).toEqual(["done"]);
  });

  it("未传 unreadIds 时回退读取 session.unread；传空 Set 时清零未读", () => {
    const s = makeSession({ id: "s1", unread: true, lastOutcome: "completed" });
    expect(collectLiveActivity({ sessions: [s] }).counts.unread_done).toBe(1);
    expect(collectLiveActivity({ sessions: [s], unreadIds: new Set() }).counts.unread_done).toBe(0);
  });

  it("resolveEffectiveLiveFilter 在当前筛选桶清空后自动回落 all", () => {
    const summary = collectLiveActivity({
      sessions: [makeSession({ id: "s1", runState: "running" })],
    });
    expect(resolveEffectiveLiveFilter(summary, "running")).toBe("running");
    expect(resolveEffectiveLiveFilter(summary, "needs_you")).toBe("all");
    expect(filterLiveActivityItems(summary, "needs_you").map((i) => i.session.id)).toEqual(["s1"]);
  });

  it("已结束会话（runState=idle 且 isSending=false，或存在 liveTerminal）即使在 swarmSessionIds 中也不得进入 running 桶或挂 isSwarm", () => {
    const summary = collectLiveActivity({
      sessions: [
        makeSession({ id: "s-stale-idle", title: "已结束残留蜂群", runState: "idle", lastOutcome: "completed" }),
        makeSession({ id: "s-stale-terminal", title: "本 tab 已终态残留蜂群", runState: "running" }),
        makeSession({ id: "s-idle-needs-you", title: "已结束待回复残留蜂群", runState: "idle" }),
      ],
      isSending: () => false,
      liveTerminal: (id) =>
        id === "s-stale-terminal" ? { lastOutcome: "completed", lastErrorCode: null } : undefined,
      sessionNeedsYou: (id) => (id === "s-idle-needs-you" ? "answer" : null),
      swarmSessionIds: new Set(["s-stale-idle", "s-stale-terminal", "s-idle-needs-you"]),
    });

    expect(summary.counts.running).toBe(0);
    expect(summary.byBucket.running).toEqual([]);
    expect(summary.byBucket.needs_you).toHaveLength(1);
    expect(summary.byBucket.needs_you[0]!.session.id).toBe("s-idle-needs-you");
    expect(summary.byBucket.needs_you[0]!.isSwarm).toBeUndefined();
  });

  it("权威运行态（runState=running 或 isSending=true）叠加 swarmSessionIds 时正确进入 running 桶并显示「协作中」", () => {
    const summary = collectLiveActivity({
      sessions: [
        makeSession({ id: "s-server-run", title: "服务端运行中蜂群", runState: "running", updatedAt: "2026-11-20T05:00:00.000Z" }),
        makeSession({ id: "s-sending-run", title: "本地发送中蜂群", runState: "idle", updatedAt: "2026-11-20T04:00:00.000Z" }),
        makeSession({ id: "s-plain-run", title: "普通运行中", runState: "running", updatedAt: "2026-11-20T03:00:00.000Z" }),
      ],
      isSending: (id) => id === "s-sending-run",
      swarmSessionIds: new Set(["s-server-run", "s-sending-run"]),
    });

    expect(summary.counts.running).toBe(3);
    expect(summary.byBucket.running.map((i) => i.session.id)).toEqual([
      "s-server-run",
      "s-sending-run",
      "s-plain-run",
    ]);
    expect(summary.byBucket.running[0]!.isSwarm).toBe(true);
    expect(summary.byBucket.running[1]!.isSwarm).toBe(true);
    expect(summary.byBucket.running[2]!.isSwarm).toBeUndefined();
    expect(liveActivityItemLabel(summary.byBucket.running[0]!)).toBe("协作中");
    expect(liveActivityItemLabel(summary.byBucket.running[1]!)).toBe("协作中");
    expect(liveActivityItemLabel(summary.byBucket.running[2]!)).toBe("运行中");
  });

  it("支持可选 maxUnreadAgeMs 过滤陈年未读，缺省时保留隔夜长任务未读", () => {
    const nowMs = Date.parse("2026-11-21T10:00:00.000Z");
    const recentUnread = makeSession({
      id: "s-recent",
      updatedAt: "2026-11-21T09:50:00.000Z",
      lastOutcome: "completed",
      unread: true,
    });
    const overnightUnread = makeSession({
      id: "s-overnight",
      updatedAt: "2026-11-20T22:00:00.000Z",
      lastOutcome: "completed",
      unread: true,
    });

    const keepAll = collectLiveActivity({
      sessions: [recentUnread, overnightUnread],
      nowMs,
    });
    expect(keepAll.byBucket.unread_done.map((i) => i.session.id)).toEqual(["s-recent", "s-overnight"]);

    const capped = collectLiveActivity({
      sessions: [recentUnread, overnightUnread],
      maxUnreadAgeMs: 60 * 60 * 1000,
      nowMs,
    });
    expect(capped.byBucket.unread_done.map((i) => i.session.id)).toEqual(["s-recent"]);
  });

  it("formatRelativeDoneTime 按 <60s / <60m / <24h / >=24h 返回紧凑相对完成时间", () => {
    const nowMs = Date.parse("2026-11-21T10:00:00.000Z");
    expect(formatRelativeDoneTime("2026-11-21T09:59:25.000Z", nowMs)).toBe("刚刚");
    expect(formatRelativeDoneTime("2026-11-21T10:00:05.000Z", nowMs)).toBe("刚刚");
    expect(formatRelativeDoneTime("2026-11-21T09:57:00.000Z", nowMs)).toBe("3m前");
    expect(formatRelativeDoneTime("2026-11-21T08:00:00.000Z", nowMs)).toBe("2h前");
    expect(formatRelativeDoneTime("2026-11-20T09:59:59.000Z", nowMs)).toBe("更早");
    expect(formatRelativeDoneTime(undefined, nowMs)).toBe("");
    expect(formatRelativeDoneTime("invalid-date", nowMs)).toBe("");
  });
});
