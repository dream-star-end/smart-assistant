import { describe, expect, test } from "vitest";
import type { InboxMessage } from "./types";
import {
  bucketInboxGroupsByDate,
  buildInboxAssistantPrompt,
  fmtInboxAbsTime,
  fmtInboxClockTime,
  fmtInboxRelativeTime,
  groupInboxMessages,
  matchesInboxFilter,
  parseInboxMessage,
  stripHtmlComments,
  stripMarkdownSummary,
} from "./inboxIntelligence";

function makeMsg(id: string, overrides: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id,
    audience: "user",
    user_id: "3",
    title: `标题${id}`,
    body_md: `正文 ${id} 内容`,
    level: "info",
    created_by: "1",
    created_at: "2026-12-05T05:00:00.000Z",
    expires_at: null,
    read: false,
    ...overrides,
  };
}

describe("stripHtmlComments & stripMarkdownSummary", () => {
  test("剥离 HTML 注释 marker 与 Markdown 语法并保持兼容", () => {
    expect(stripHtmlComments("正文第一段\n\n<!-- ob:release-2026-09 -->")).toBe("正文第一段");
    expect(stripMarkdownSummary("**加粗** 摘要一 <!-- ob:abc -->")).toBe("加粗 摘要一");
    expect(stripMarkdownSummary("# 标题行\n摘要二正文")).toBe("标题行 摘要二正文");
    expect(
      stripMarkdownSummary("查看 [文档](https://example.com) 与 `npm test`\n![图](/api/inbox-assets/1)\n```bash\nls\n```"),
    ).toBe("查看 文档 与 npm test");
  });

  test("超长摘要按 max 截断并加省略号", () => {
    const longText = "甲".repeat(30);
    expect(stripMarkdownSummary(longText, 10)).toBe(`${"甲".repeat(10)}…`);
  });
});

describe("parseInboxMessage", () => {
  test("解析真实 compute_host 磁盘告警：提取 metric、KV、mono 摘要与命令", () => {
    const uuid = "592e72d4-aaaa-bbbb-cccc-123456f4992d";
    const msg = makeMsg("disk-1", {
      level: "warning",
      title: "compute_host 磁盘告警 — self 86%",
      body_md: `host=self(${uuid})根分区 \`/\` 使用率 **86%** (阈值 warn=85% / critical=95%)。\n\n建议:登录该 host 排查 \`docker system df\` / 大日志 / 镜像堆积。`,
    });

    const parsed = parseInboxMessage(msg);
    expect(parsed.severity).toBe("warning");
    expect(parsed.categoryTag).toBe("提醒");
    expect(parsed.secondaryTag).toBe("磁盘容量");
    expect(parsed.displayTitle).toBe("compute_host 磁盘告警 · self");
    expect(parsed.hasStructuredView).toBe(true);
    expect(parsed.metric).toMatchObject({
      kind: "disk_usage",
      percent: 86,
      threshold: 85,
      mountPath: "/",
      hostName: "self",
      hostUuid: uuid,
    });
    expect(parsed.kvEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "目标节点", value: "self", copyValue: "self", mono: true }),
        expect.objectContaining({
          label: "Host UUID",
          value: "592e72d4…f4992d",
          copyValue: uuid,
          mono: true,
        }),
        expect.objectContaining({ label: "挂载路径", value: "/ (根分区)", copyValue: "/", mono: true }),
      ]),
    );
    expect(parsed.summarySegments).toEqual(
      expect.arrayContaining([
        { text: "self", mono: true },
        { text: "/", mono: true },
      ]),
    );
    expect(parsed.commandBlocks[0]?.commands).toContain("docker system df");
  });

  test("磁盘告急或 >= critical 阈值自动升为 critical", () => {
    const msg = makeMsg("disk-crit", {
      level: "warning",
      title: "compute_host 磁盘告急 — node-2 96%",
      body_md: "host=node-2(11111111-2222-3333-4444-555555555555)根分区 `/` 使用率 **96%** (阈值 warn=85% / critical=95%)。",
    });

    const parsed = parseInboxMessage(msg);
    expect(parsed.severity).toBe("critical");
    expect(parsed.categoryTag).toBe("CRITICAL");
    expect(parsed.metric?.percent).toBe(96);
  });

  test("解析 selfhost 看护 CRITICAL 单元失败：提取诊断卡与推荐排查命令", () => {
    const msg = makeMsg("watch-1", {
      level: "warning",
      source_type: "selfhost-watch",
      thread_key: "selfhost-watch:watch_unit_failed",
      title: "[selfhost 看护] CRITICAL watch_unit_failed",
      body_md:
        "**[selfhost 看护] CRITICAL watch_unit_failed**\n\n" +
        "看护单元 openclaude-v5-pg-r2-backup.service 非 0 退出。查: journalctl -u openclaude-v5-pg-r2-backup.service -n 50\n\n" +
        "- host: prod-1\n- live: /opt/openclaude/releases/20261205\n- time: 2026-12-05T04:30:12Z (UTC)",
    });

    const parsed = parseInboxMessage(msg);
    expect(parsed.severity).toBe("critical");
    expect(parsed.categoryTag).toBe("CRITICAL");
    expect(parsed.secondaryTag).toBe("看护巡检");
    expect(parsed.displayTitle).toBe("selfhost 看护 · openclaude-v5-pg-r2-backup.service 异常退出");
    expect(parsed.hasStructuredView).toBe(true);
    expect(parsed.diagItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "异常服务单元",
          value: "openclaude-v5-pg-r2-backup.service",
          tone: "danger",
        }),
        expect.objectContaining({ label: "事件类型", value: "watch_unit_failed", tone: "danger" }),
        expect.objectContaining({ label: "影响范围", value: "数据备份任务" }),
      ]),
    );
    expect(parsed.kvEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "目标主机", value: "prod-1", copyValue: "prod-1" }),
      ]),
    );
    expect(parsed.commandBlocks[0]?.commands).toEqual(
      expect.arrayContaining([
        "systemctl status openclaude-v5-pg-r2-backup.service --no-pager",
        "journalctl -u openclaude-v5-pg-r2-backup.service -n 50",
      ]),
    );
    expect(parsed.clusterKey).toBe("thread:selfhost-watch:watch_unit_failed");
  });

  test("解析模型定价改动：提取 JSON diffPreview、模型名与操作者", () => {
    const msg = makeMsg("price-1", {
      level: "warning",
      title: "模型定价改动",
      body_md:
        "admin #3 修改了 `MiniMax-M4` 的定价 —— " +
        "before={\"visibility\":\"admin\",\"enabled\":true} → after={\"visibility\":\"all\",\"enabled\":true}",
    });

    const parsed = parseInboxMessage(msg);
    expect(parsed.severity).toBe("change");
    expect(parsed.categoryTag).toBe("配置变更");
    expect(parsed.displayTitle).toBe("模型定价改动 · MiniMax-M4");
    expect(parsed.hasStructuredView).toBe(true);
    expect(parsed.diffPreview?.lines).toEqual(
      expect.arrayContaining([
        { kind: "del", text: "visibility: \"admin\"" },
        { kind: "add", text: "visibility: \"all\"" },
        { kind: "ctx", text: "enabled: true" },
      ]),
    );
    expect(parsed.summaryText).toContain("admin #3");
    expect(parsed.summaryText).toContain("visibility: admin → all");
  });

  test("解析箭头格式的配置变更", () => {
    const msg = makeMsg("cfg-2", {
      level: "info",
      title: "配置变更通知",
      body_md: "管理员 #7 调整了模型路由：visibility: admin -> all，model: gpt-4 -> gpt-5。",
    });
    const parsed = parseInboxMessage(msg);
    expect(parsed.severity).toBe("change");
    expect(parsed.diffPreview?.lines).toEqual(
      expect.arrayContaining([
        { kind: "del", text: "visibility: admin" },
        { kind: "add", text: "visibility: all" },
        { kind: "del", text: "model: gpt-4" },
        { kind: "add", text: "model: gpt-5" },
      ]),
    );
  });

  test("解析发布完成/巡检正常为 success，不误判 0 failed 为 critical", () => {
    const rel = parseInboxMessage(
      makeMsg("rel-1", {
        level: "info",
        title: "V5 个人版发布完成 · e20cb9b68",
        body_md: "自用槽位切流与健康检查通过，0 failed。",
      }),
    );
    expect(rel.severity).toBe("success");
    expect(rel.categoryTag).toBe("发布通知");
    expect(rel.hasStructuredView).toBe(false);
  });

  test("普通消息、富媒体与申诉 marker 优雅降级且不破坏原标题", () => {
    const normal = parseInboxMessage(
      makeMsg("1", {
        level: "notice",
        title: "标题1",
        body_md: "**加粗** 摘要一 <!-- ob:abc -->",
      }),
    );
    expect(normal.severity).toBe("notice");
    expect(normal.displayTitle).toBe("标题1");
    expect(normal.summaryText).toBe("加粗 摘要一");
    expect(normal.hasStructuredView).toBe(false);
    expect(normal.hasImage).toBe(false);
    expect(normal.hasChart).toBe(false);

    const rich = parseInboxMessage(
      makeMsg("rich", {
        level: "promo",
        title: "活动公告",
        body_md:
          "![banner](/api/inbox-assets/550e8400-e29b-41d4-a716-446655440000)\n" +
          "```chart\n{\"type\":\"bar\"}\n```\n<!-- oc-appeal:42 -->",
      }),
    );
    expect(rich.severity).toBe("promo");
    expect(rich.hasImage).toBe(true);
    expect(rich.hasChart).toBe(true);
    expect(rich.appealStrikeId).toBe("42");
    expect(rich.cleanBodyMd).not.toContain("oc-appeal");
  });
});

describe("groupInboxMessages", () => {
  const uuid = "592e72d4-aaaa-bbbb-cccc-123456f4992d";
  const disk3 = makeMsg("d3", {
    level: "warning",
    title: "compute_host 磁盘告警 — self 86%",
    body_md: `host=self(${uuid})根分区 \`/\` 使用率 **86%** (阈值 warn=85% / critical=95%)。`,
    created_at: "2026-12-05T05:00:00.000Z",
    read: false,
  });
  const disk2 = makeMsg("d2", {
    level: "warning",
    title: "compute_host 磁盘告警 — self 85%",
    body_md: `host=self(${uuid})根分区 \`/\` 使用率 **85%** (阈值 warn=85% / critical=95%)。`,
    created_at: "2026-12-05T04:04:00.000Z",
    read: false,
  });
  const disk1 = makeMsg("d1", {
    level: "warning",
    title: "compute_host 磁盘告警 — self 85%",
    body_md: `host=self(${uuid})根分区 \`/\` 使用率 **85%** (阈值 warn=85% / critical=95%)。`,
    created_at: "2026-12-05T03:04:00.000Z",
    read: true,
  });

  test("smartMerge=true 合并同日同类磁盘告警并计算 deltaText 与时间线", () => {
    const { groups, mergedCount } = groupInboxMessages([disk2, disk3, disk1], true);
    expect(mergedCount).toBe(2);
    expect(groups).toHaveLength(1);
    const g = groups[0]!;
    expect(g.lead.id).toBe("d3");
    expect(g.items.map((x) => x.id)).toEqual(["d3", "d2", "d1"]);
    expect(g.totalCount).toBe(3);
    expect(g.unreadCount).toBe(2);
    expect(g.unreadIds).toEqual(["d3", "d2"]);
    expect(g.allRead).toBe(false);
    expect(g.parsed.metric?.deltaText).toBe("↑ +1%");
    expect(g.timeline.map((t) => t.highlightValue)).toEqual(["86%", "85%", "85%"]);
  });

  test("smartMerge=false 不合并任何消息且 mergedCount=0", () => {
    const { groups, mergedCount } = groupInboxMessages([disk3, disk2, disk1], false);
    expect(mergedCount).toBe(0);
    expect(groups).toHaveLength(3);
    expect(groups[0]!.parsed.metric?.deltaText).toBeUndefined();
  });

  test("跨自然日的同类告警不误合并，普通非告警消息不误合并", () => {
    const yesterdayDisk = makeMsg("d0", {
      ...disk1,
      id: "d0",
      created_at: "2026-12-04T05:00:00.000Z",
    });
    const normal1 = makeMsg("n1", {
      level: "notice",
      title: "系统公告 A",
      body_md: "内容 A",
      created_at: "2026-12-05T05:00:00.000Z",
    });
    const normal2 = makeMsg("n2", {
      level: "notice",
      title: "系统公告 B",
      body_md: "内容 B",
      created_at: "2026-12-05T04:50:00.000Z",
    });

    const { groups, mergedCount } = groupInboxMessages(
      [disk3, yesterdayDisk, normal1, normal2],
      true,
    );
    expect(mergedCount).toBe(0);
    expect(groups).toHaveLength(4);
  });

  test("同日同 thread_key 优先按线程合并", () => {
    const t1 = makeMsg("t1", {
      thread_key: "cron:user:3",
      title: "定时日报 #1",
      created_at: "2026-12-05T05:10:00.000Z",
    });
    const t2 = makeMsg("t2", {
      thread_key: "cron:user:3",
      title: "定时日报 #2",
      created_at: "2026-12-05T04:10:00.000Z",
    });
    const { groups, mergedCount } = groupInboxMessages([t1, t2], true);
    expect(mergedCount).toBe(1);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.totalCount).toBe(2);
  });

  test("跨自然日同 thread_key 合并为同一线程组", () => {
    const day2 = makeMsg("td2", {
      level: "warning",
      thread_key: "disk-alert:self",
      title: "compute_host 磁盘告警 — self 88%",
      body_md: `host=self(${uuid})根分区 \`/\` 使用率 **88%** (阈值 warn=85% / critical=95%)。`,
      created_at: "2026-12-05T05:00:00.000Z",
      read: false,
    });
    const day1 = makeMsg("td1", {
      level: "warning",
      thread_key: "disk-alert:self",
      title: "compute_host 磁盘告警 — self 85%",
      body_md: `host=self(${uuid})根分区 \`/\` 使用率 **85%** (阈值 warn=85% / critical=95%)。`,
      created_at: "2026-12-03T05:00:00.000Z",
      read: false,
    });
    const { groups, mergedCount } = groupInboxMessages([day2, day1], true);
    expect(mergedCount).toBe(1);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.lead.id).toBe("td2");
    expect(groups[0]!.totalCount).toBe(2);
    expect(groups[0]!.unreadCount).toBe(2);
  });
});

describe("matchesInboxFilter & bucketInboxGroupsByDate", () => {
  test("筛选严格区分 critical / warning / system / unread 并支持多词 AND 搜索", () => {
    const msgs = [
      makeMsg("crit", {
        level: "warning",
        title: "[selfhost 看护] CRITICAL watch_unit_failed",
        body_md: "看护单元 pg-r2-backup.service 非 0 退出",
        read: false,
      }),
      makeMsg("warn", {
        level: "warning",
        title: "compute_host 磁盘告警 — self 86%",
        body_md: "host=self(592e72d4-aaaa-bbbb-cccc-123456f4992d)根分区 `/` 使用率 **86%** (阈值 warn=85%)",
        read: true,
      }),
      makeMsg("chg", {
        level: "warning",
        title: "模型定价改动",
        body_md: "admin #3 修改了 `MiniMax-M4` 的定价 —— before={\"visibility\":\"admin\"} → after={\"visibility\":\"all\"}",
        read: false,
      }),
      makeMsg("notice", {
        level: "notice",
        title: "产品更新公告",
        body_md: "站内信改版上线",
        read: true,
      }),
    ];
    const { groups } = groupInboxMessages(msgs, true);
    const [gCrit, gWarn, gChg, gNotice] = groups;

    expect(matchesInboxFilter(gCrit!, "critical", "")).toBe(true);
    expect(matchesInboxFilter(gCrit!, "warning", "")).toBe(false);
    expect(matchesInboxFilter(gWarn!, "warning", "")).toBe(true);
    expect(matchesInboxFilter(gWarn!, "critical", "")).toBe(false);
    expect(matchesInboxFilter(gWarn!, "unread", "")).toBe(false);
    expect(matchesInboxFilter(gChg!, "system", "")).toBe(true);
    expect(matchesInboxFilter(gNotice!, "system", "")).toBe(true);
    expect(matchesInboxFilter(gWarn!, "system", "")).toBe(false);

    // 多词 AND 搜索
    expect(matchesInboxFilter(gChg!, "all", "minimax visibility")).toBe(true);
    expect(matchesInboxFilter(gChg!, "all", "minimax 不存在词")).toBe(false);
    expect(matchesInboxFilter(gCrit!, "all", "pg-r2-backup 退出")).toBe(true);
  });

  test("按今天 / 昨天 / 更早分桶，省略空桶并统计未读组数", () => {
    const now = new Date(2026, 11, 5, 10, 0, 0);
    const todayIso = new Date(2026, 11, 5, 9, 30, 0).toISOString();
    const yesterdayIso = new Date(2026, 11, 4, 21, 0, 0).toISOString();
    const earlierIso = new Date(2026, 11, 1, 8, 0, 0).toISOString();

    const { groups } = groupInboxMessages(
      [
        makeMsg("1", { created_at: todayIso, read: false }),
        makeMsg("2", { created_at: todayIso, read: true }),
        makeMsg("3", { created_at: yesterdayIso, read: true }),
        makeMsg("4", { created_at: earlierIso, read: false }),
      ],
      false,
    );

    const buckets = bucketInboxGroupsByDate(groups, now);
    expect(buckets.map((b) => [b.key, b.label, b.totalGroupCount, b.unreadGroupCount])).toEqual([
      ["today", "今天", 2, 1],
      ["yesterday", "昨天", 1, 0],
      ["earlier", "更早", 1, 1],
    ]);

    const onlyToday = bucketInboxGroupsByDate([groups[0]!], now);
    expect(onlyToday).toHaveLength(1);
    expect(onlyToday[0]!.key).toBe("today");
  });
});

describe("buildInboxAssistantPrompt & time formatters", () => {
  test("生成结构化中文排查提示词且不含 HTML marker", () => {
    const uuid = "592e72d4-aaaa-bbbb-cccc-123456f4992d";
    const m1 = makeMsg("1", {
      level: "warning",
      title: "compute_host 磁盘告警 — self 86%",
      body_md: `host=self(${uuid})根分区 \`/\` 使用率 **86%** (阈值 warn=85%)。\n<!-- ob:secret-marker -->`,
      created_at: "2026-12-05T05:00:00.000Z",
    });
    const m2 = makeMsg("2", {
      level: "warning",
      title: "compute_host 磁盘告警 — self 85%",
      body_md: `host=self(${uuid})根分区 \`/\` 使用率 **85%** (阈值 warn=85%)。`,
      created_at: "2026-12-05T04:00:00.000Z",
    });
    const { groups } = groupInboxMessages([m1, m2], true);
    const prompt = buildInboxAssistantPrompt(groups[0]!);

    expect(prompt).toContain("compute_host 磁盘告警 · self");
    expect(prompt).toContain("共 2 条同类通知");
    expect(prompt).toContain("磁盘使用率 86%");
    expect(prompt).toContain("↑ +1%");
    expect(prompt).toContain(uuid);
    expect(prompt).not.toContain("ob:secret-marker");
    expect(prompt).not.toContain("<!--");
  });

  test("时间格式化输出稳定", () => {
    const now = new Date(2026, 11, 5, 10, 30, 0);
    const justNow = new Date(2026, 11, 5, 10, 29, 45).toISOString();
    const tenMinAgo = new Date(2026, 11, 5, 10, 20, 0).toISOString();
    const todayEarly = new Date(2026, 11, 5, 8, 5, 0).toISOString();
    const yesterday = new Date(2026, 11, 4, 21, 40, 0).toISOString();
    const earlier = new Date(2026, 10, 20, 7, 15, 0).toISOString();

    expect(fmtInboxRelativeTime(justNow, now)).toBe("刚刚");
    expect(fmtInboxRelativeTime(tenMinAgo, now)).toBe("10 分钟前");
    expect(fmtInboxRelativeTime(todayEarly, now)).toBe("今天 08:05");
    expect(fmtInboxRelativeTime(yesterday, now)).toBe("昨天 21:40");
    expect(fmtInboxRelativeTime(earlier, now)).toBe("2026-11-20 07:15");
    expect(fmtInboxAbsTime(todayEarly)).toBe("2026-12-05 08:05");
    expect(fmtInboxClockTime(todayEarly)).toBe("08:05");
    expect(fmtInboxAbsTime("not-a-date")).toBe("");
    expect(fmtInboxClockTime("not-a-date")).toBe("");
    expect(fmtInboxRelativeTime("not-a-date", now)).toBe("");
  });
});
