import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import type { AuthSession, InboxMessage } from "../lib/types";

// api 网络层全 mock —— 验证抽屉与契约的交互（拉列表 / 单条已读 / 标未读 / 全部已读 / 分页）。
const listInboxMessages = vi.fn();
const markInboxRead = vi.fn();
const markInboxUnread = vi.fn();
const markAllInboxRead = vi.fn();
vi.mock("../lib/api", () => ({
  api: {
    listInboxMessages: (...a: unknown[]) => listInboxMessages(...a),
    markInboxRead: (...a: unknown[]) => markInboxRead(...a),
    markInboxUnread: (...a: unknown[]) => markInboxUnread(...a),
    markAllInboxRead: (...a: unknown[]) => markAllInboxRead(...a),
  },
  // 错误态直接回退到 fallback 文案，便于断言。
  apiErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

// Markdown 走懒加载 + Suspense；测试里替身为直渲 children，专注面板行为。
vi.mock("./Markdown", () => ({
  Markdown: ({
    children,
    signMedia,
    readOnly,
  }: {
    children: string;
    signMedia?: boolean;
    readOnly?: boolean;
  }) => (
    <div
      data-testid="md-body"
      data-sign-media={String(!!signMedia)}
      data-read-only={String(!!readOnly)}
    >
      {children}
    </div>
  ),
}));

import { InboxDialog } from "./InboxDialog";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

function mk(id: string, extra: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id,
    audience: "all",
    user_id: null,
    title: `标题${id}`,
    body_md: `正文 ${id} 内容`,
    level: "info",
    created_by: "1",
    created_at: new Date().toISOString(),
    expires_at: null,
    read: false,
    ...extra,
  };
}

describe("InboxDialog", () => {
  test("渲染列表（标题/摘要/未读加粗），打开后不自动标已读", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [
        mk("1", { level: "notice", read: false, body_md: "**加粗** 摘要一 <!-- ob:abc -->" }),
        mk("2", { read: true, body_md: "# 标题行\n摘要二正文" }),
      ],
      unread_count: 1,
    });
    const onUnreadChange = vi.fn();

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={onUnreadChange} />);

    const title1 = await screen.findByText("标题1");
    expect(screen.getByText("标题2")).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "站内信筛选" })).toHaveAttribute(
      "data-inbox-filters",
      "pills",
    );
    expect(title1.closest("ul")).toHaveClass("rounded-2xl");

    // 摘要剥掉 Markdown 标记与 ob 防重发 marker（不出现原始 ** 或 <!-- ob -->）。
    expect(screen.getByText("加粗 摘要一")).toBeInTheDocument();
    expect(screen.getByText("标题行 摘要二正文")).toBeInTheDocument();

    // 未读加粗、已读常规。
    expect(title1).toHaveClass("font-semibold");
    expect(screen.getByText("标题2")).toHaveClass("font-medium");

    // 关键：打开面板绝不自动标已读，且右侧展示空阅读引导态。
    await waitFor(() => expect(listInboxMessages).toHaveBeenCalled());
    expect(screen.getByText("选择一条消息查看详情")).toBeInTheDocument();
    expect(markInboxRead).not.toHaveBeenCalled();
    // 首屏拉取不带 unread_only（全部 Tab）。
    expect(listInboxMessages).toHaveBeenCalledWith(auth, { limit: 30, unreadOnly: false });
  });

  test("富消息以卡片标出图片/图表，展开后交给 Markdown 渲染", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [
        mk("rich", {
          body_md:
            "![趋势](/api/inbox-assets/550e8400-e29b-41d4-a716-446655440000)\n```chart\n{\"type\":\"bar\"}\n```",
        }),
      ],
      unread_count: 1,
    });
    markInboxRead.mockResolvedValue({ ok: true, already: false });
    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);

    await screen.findByText("标题rich");
    expect(screen.getByText("图片")).toBeInTheDocument();
    expect(screen.getByText("图表")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /标题rich/ }));
    const rendered = await screen.findByTestId("md-body");
    expect(rendered).toHaveTextContent("/api/inbox-assets/");
    expect(rendered).toHaveAttribute("data-sign-media", "true");
    expect(rendered).toHaveAttribute("data-read-only", "true");
  });

  test("展开未读条目：渲染全文 + 恰好一次单条已读 + 回调；已读条目展开不再标记", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [mk("1", { read: false }), mk("2", { read: true })],
      unread_count: 1,
    });
    markInboxRead.mockResolvedValue({ ok: true, already: false });
    const onUnreadChange = vi.fn();

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={onUnreadChange} />);
    await screen.findByText("标题1");

    // 展开未读条目 id=1。
    fireEvent.click(screen.getByRole("button", { name: /标题1/ }));
    expect(await screen.findByTestId("md-body")).toHaveTextContent("正文 1 内容");

    await waitFor(() => expect(markInboxRead).toHaveBeenCalledTimes(1));
    expect(markInboxRead).toHaveBeenCalledWith(auth, "1");
    await waitFor(() => expect(onUnreadChange).toHaveBeenCalledTimes(1));

    // 展开已读条目 id=2：不再触发单条已读。
    fireEvent.click(screen.getByRole("button", { name: /标题2/ }));
    await waitFor(() =>
      expect(screen.getAllByTestId("md-body").some((n) => n.textContent === "正文 2 内容")).toBe(
        true,
      ),
    );
    expect(markInboxRead).toHaveBeenCalledTimes(1);
  });

  test("全部已读：调 markAllInboxRead，本地全部置读，按钮转禁用", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [mk("1", { read: false }), mk("2", { read: false })],
      unread_count: 2,
    });
    markAllInboxRead.mockResolvedValue({ ok: true, inserted: 2 });
    const onUnreadChange = vi.fn();

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={onUnreadChange} />);
    await screen.findByText("标题1");

    const allBtn = screen.getByRole("button", { name: /全部已读/ });
    expect(allBtn).toBeEnabled();
    fireEvent.click(allBtn);

    await waitFor(() => expect(markAllInboxRead).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onUnreadChange).toHaveBeenCalledTimes(1));
    // 本地全部置读 → 标题转常规、按钮禁用。
    await waitFor(() => expect(screen.getByText("标题1")).toHaveClass("font-medium"));
    expect(screen.getByRole("button", { name: /全部已读/ })).toBeDisabled();
  });

  test("全部已读失败显式反馈且不清红点，可用同一按钮原地重试", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [mk("1", { read: false })],
      unread_count: 1,
    });
    markAllInboxRead
      .mockRejectedValueOnce(new Error("backend unavailable"))
      .mockResolvedValueOnce({ ok: true, inserted: 1 });

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);
    const title = await screen.findByText("标题1");
    const allBtn = screen.getByRole("button", { name: /全部已读/ });

    fireEvent.click(allBtn);
    expect(await screen.findByText("全部已读失败，请重试")).toBeInTheDocument();
    expect(title).toHaveClass("font-semibold");
    expect(allBtn).toBeEnabled();

    fireEvent.click(allBtn);
    await waitFor(() => expect(markAllInboxRead).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(allBtn).toBeDisabled());
    expect(screen.queryByText("全部已读失败，请重试")).not.toBeInTheDocument();
  });

  test("切到「未读」Tab：重新拉取且带 unreadOnly；Tab 标签带未读数（IB-03）", async () => {
    listInboxMessages.mockResolvedValue({ messages: [mk("1", { read: false })], unread_count: 1 });
    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);
    await screen.findByText("标题1");

    fireEvent.click(screen.getByRole("tab", { name: "未读 (1)" }));

    await waitFor(() =>
      expect(listInboxMessages).toHaveBeenCalledWith(auth, { limit: 30, unreadOnly: true }),
    );
  });

  test("未读 Tab 中点开变已读的条目留在当前列表，loadMore 按仍未读数计算 offset", async () => {
    const unreadPage = Array.from({ length: 30 }, (_, i) => mk(`u-${i}`, { read: false }));
    listInboxMessages
      .mockResolvedValueOnce({ messages: [mk("init", { read: false })], unread_count: 35 })
      .mockResolvedValueOnce({ messages: unreadPage, unread_count: 35 })
      .mockResolvedValueOnce({ messages: [mk("u-next", { read: false })], unread_count: 34 });
    markInboxRead.mockResolvedValue({ ok: true, already: false });

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);
    await screen.findByText("标题init");

    fireEvent.click(screen.getByRole("tab", { name: "未读 (35)" }));
    const firstTitle = await screen.findByText("标题u-0");

    // 点击第一条未读：留在当前列表但样式转为已读。
    fireEvent.click(screen.getByRole("button", { name: /标题u-0/ }));
    await waitFor(() => expect(markInboxRead).toHaveBeenCalledWith(auth, "u-0"));
    expect(firstTitle).toBeInTheDocument();
    expect(firstTitle).toHaveClass("font-medium");

    // 加载更多时 offset 应为 29（30 - 1 条本地已读），而非 30。
    fireEvent.click(await screen.findByRole("button", { name: "加载更多" }));
    await waitFor(() =>
      expect(listInboxMessages).toHaveBeenLastCalledWith(auth, {
        limit: 30,
        offset: 29,
        unreadOnly: true,
      }),
    );
  });

  test("加载更多：带 offset 的第二次请求并追加列表", async () => {
    const page1 = Array.from({ length: 30 }, (_, i) => mk(String(i), { read: true }));
    listInboxMessages
      .mockResolvedValueOnce({ messages: page1, unread_count: 0 })
      .mockResolvedValueOnce({ messages: [mk("m30", { read: true })], unread_count: 0 });

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);
    await screen.findByText("标题0");

    // 首页满 30 条 → 出现「加载更多」。
    fireEvent.click(await screen.findByRole("button", { name: "加载更多" }));

    await waitFor(() =>
      expect(listInboxMessages).toHaveBeenLastCalledWith(auth, {
        limit: 30,
        offset: 30,
        unreadOnly: false,
      }),
    );
    expect(await screen.findByText("标题m30")).toBeInTheDocument();
    // 原有条目仍在（追加而非替换）。
    expect(screen.getByText("标题0")).toBeInTheDocument();
  });

  test("空态：全部 Tab 显示「暂无消息」，未读为 0 时 Tab 不带数字", async () => {
    listInboxMessages.mockResolvedValue({ messages: [], unread_count: 0 });
    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);
    expect(await screen.findByText("暂无消息")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "未读" })).toBeInTheDocument();
  });

  // IB-01：展开态正文此前把 <!-- ob:xxx --> 防重发 marker 当文本交给 Markdown 渲染。
  test("展开正文剥掉 HTML 注释 marker，与摘要态一致", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [mk("1", { read: true, body_md: "正文第一段\n\n<!-- ob:release-2026-09 -->" })],
      unread_count: 0,
    });
    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);
    await screen.findByText("标题1");
    fireEvent.click(screen.getByRole("button", { name: /标题1/ }));
    const rendered = await screen.findByTestId("md-body");
    expect(rendered).toHaveTextContent("正文第一段");
    expect(rendered.textContent).not.toContain("ob:");
    expect(rendered.textContent).not.toContain("<!--");
  });

  test("错误态 + 重试：先报错，点重试后成功渲染", async () => {
    listInboxMessages
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ messages: [mk("1", { read: true })], unread_count: 0 });

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);
    expect(await screen.findByText("加载站内信失败")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(await screen.findByText("标题1")).toBeInTheDocument();
  });

  test("智能聚合叠卡 + 整组标已读与时间线展示", async () => {
    // Use a fixed local midday anchor so 5m/65m/125m offsets never cross midnight into two day buckets.
    const now = new Date(2026, 5, 15, 14, 0, 0).getTime();
    const diskMsgs = [
      mk("d3", {
        level: "warning",
        read: false,
        title: "[告警] compute_host 磁盘使用率超阈值",
        body_md: "节点 self (592e72d4-1111-4222-8333-123456f4992d) 根分区 / 使用率 86%，超过阈值 85%",
        created_at: new Date(now - 5 * 60_000).toISOString(),
      }),
      mk("d2", {
        level: "warning",
        read: false,
        title: "[告警] compute_host 磁盘使用率超阈值",
        body_md: "节点 self (592e72d4-1111-4222-8333-123456f4992d) 根分区 / 使用率 85%，超过阈值 85%",
        created_at: new Date(now - 65 * 60_000).toISOString(),
      }),
      mk("d1", {
        level: "warning",
        read: false,
        title: "[告警] compute_host 磁盘使用率超阈值",
        body_md: "节点 self (592e72d4-1111-4222-8333-123456f4992d) 根分区 / 使用率 85%，超过阈值 85%",
        created_at: new Date(now - 125 * 60_000).toISOString(),
      }),
    ];
    listInboxMessages.mockResolvedValue({ messages: diskMsgs, unread_count: 3 });
    markInboxRead.mockResolvedValue({ ok: true, already: false });
    markInboxUnread.mockResolvedValue({ ok: true, already: false });
    const onUnreadChange = vi.fn();

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={onUnreadChange} />);

    // 3 条同类告警自动折叠为 1 张叠卡。
    expect(await screen.findByText("×3 条同类合并")).toBeInTheDocument();
    expect(screen.getByText("2 条重复告警")).toBeInTheDocument();
    expect(markInboxRead).not.toHaveBeenCalled();

    // 点开叠卡：自动标整组 3 条为已读，展示聚合时间线与指标增量。
    fireEvent.click(screen.getByRole("button", { name: /×3 条同类合并/ }));
    expect(await screen.findByText("同类告警记录 (3)")).toBeInTheDocument();
    expect(screen.getByText("↑ +1%")).toBeInTheDocument();
    await waitFor(() => expect(markInboxRead).toHaveBeenCalledTimes(3));
    expect(markInboxRead).toHaveBeenCalledWith(auth, "d3");
    expect(markInboxRead).toHaveBeenCalledWith(auth, "d2");
    expect(markInboxRead).toHaveBeenCalledWith(auth, "d1");
    await waitFor(() => expect(onUnreadChange).toHaveBeenCalledTimes(1));

    // 标为未读后，底部出现「整组标已读」按钮；点击再次整组标已读。
    fireEvent.click(screen.getByRole("button", { name: /标为未读/ }));
    await waitFor(() => expect(markInboxUnread).toHaveBeenCalledTimes(3));
    const markGroupBtn = await screen.findByRole("button", { name: /整组标已读/ });
    fireEvent.click(markGroupBtn);
    await waitFor(() => expect(markInboxRead).toHaveBeenCalledTimes(6));
  });

  test("CRITICAL 独立分级、诊断卡与多维筛选", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [
        mk("crit-1", {
          level: "warning",
          read: false,
          title: "[selfhost 看护] CRITICAL watch_unit_failed openclaude-v5-pg-r2-backup.service",
          body_md:
            "看护任务检测到 openclaude-v5-pg-r2-backup.service 非 0 退出（watch_unit_failed），请尽快检查 R2 备份日志。",
        }),
        mk("warn-1", {
          level: "warning",
          read: false,
          title: "磁盘巡检提醒",
          body_md: "日志目录占用接近上限，请注意清理。",
        }),
        mk("sys-1", {
          level: "notice",
          read: true,
          title: "系统维护公告",
          body_md: "本周日凌晨进行例行维护。",
        }),
      ],
      unread_count: 2,
    });
    markInboxRead.mockResolvedValue({ ok: true, already: false });

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);

    const critBadge = await screen.findByText("CRITICAL");
    expect(critBadge.closest("li")).toHaveAttribute("data-severity", "critical");

    // 切到「严重」筛选：仅保留 CRITICAL。
    fireEvent.click(screen.getByRole("tab", { name: /严重/ }));
    expect(screen.getByText("CRITICAL")).toBeInTheDocument();
    expect(screen.queryByText("磁盘巡检提醒")).not.toBeInTheDocument();
    expect(screen.queryByText("系统维护公告")).not.toBeInTheDocument();

    // 点开 CRITICAL 消息：展示诊断卡与推荐排查命令。
    const critRowBtn = critBadge.closest("button");
    expect(critRowBtn).not.toBeNull();
    fireEvent.click(critRowBtn!);
    expect(await screen.findByText(/推荐排查命令/)).toBeInTheDocument();
    expect(
      screen.getByText(/systemctl status openclaude-v5-pg-r2-backup\.service/),
    ).toBeInTheDocument();

    // 切到「提醒」：仅保留普通 warning。
    fireEvent.click(screen.getByRole("tab", { name: /提醒/ }));
    expect(screen.getByText("磁盘巡检提醒")).toBeInTheDocument();
    expect(screen.queryByText("系统维护公告")).not.toBeInTheDocument();

    // 切到「系统」：仅保留 notice/info/change/success。
    fireEvent.click(screen.getByRole("tab", { name: "系统" }));
    expect(screen.getByText("系统维护公告")).toBeInTheDocument();
    expect(screen.queryByText("磁盘巡检提醒")).not.toBeInTheDocument();
  });

  test("搜索过滤：按标题/正文过滤，无结果时可一键重置", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [
        mk("s1", { title: "模型定价改动 · MiniMax-M4", body_md: "visibility: admin -> all" }),
        mk("s2", { title: "夜间巡检日报", body_md: "PostgreSQL 快照校验完成" }),
      ],
      unread_count: 2,
    });

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);
    await screen.findByText("夜间巡检日报");

    const searchInput = screen.getByRole("searchbox", { name: "搜索站内信" });
    fireEvent.change(searchInput, { target: { value: "MiniMax" } });
    expect(screen.queryByText("夜间巡检日报")).not.toBeInTheDocument();
    expect(screen.getByText(/MiniMax/)).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: "完全不存在的关键词" } });
    expect(screen.getByText("没有匹配的消息")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "查看全部消息" }));
    expect(screen.getByText("夜间巡检日报")).toBeInTheDocument();
  });

  test("标为未读与键盘快捷键 J/K/E 及 / 聚焦搜索", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [mk("1", { read: false }), mk("2", { read: false })],
      unread_count: 2,
    });
    markInboxRead.mockResolvedValue({ ok: true, already: false });
    markInboxUnread.mockResolvedValue({ ok: true, already: false });
    const onUnreadChange = vi.fn();

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={onUnreadChange} />);
    const title1 = await screen.findByText("标题1");

    // 按 J 选中第一条并标已读。
    fireEvent.keyDown(window, { key: "j" });
    expect(await screen.findByTestId("md-body")).toHaveTextContent("正文 1 内容");
    await waitFor(() => expect(markInboxRead).toHaveBeenCalledWith(auth, "1"));

    // 按 E 切换当前选中项为未读。
    fireEvent.keyDown(window, { key: "e" });
    await waitFor(() => expect(markInboxUnread).toHaveBeenCalledWith(auth, "1"));
    await waitFor(() => expect(title1).toHaveClass("font-semibold"));

    // 按 J 切到第二条，再按 K 回到第一条。
    fireEvent.keyDown(window, { key: "j" });
    expect(await screen.findByTestId("md-body")).toHaveTextContent("正文 2 内容");
    fireEvent.keyDown(window, { key: "k" });
    expect(await screen.findByTestId("md-body")).toHaveTextContent("正文 1 内容");

    // 按 / 聚焦搜索框，且输入框聚焦时按 e/j 不触发快捷键。
    const searchInput = screen.getByRole("searchbox", { name: "搜索站内信" });
    fireEvent.keyDown(window, { key: "/" });
    await waitFor(() => expect(searchInput).toHaveFocus());
    const unreadCallsBefore = markInboxUnread.mock.calls.length;
    fireEvent.keyDown(searchInput, { key: "e" });
    expect(markInboxUnread).toHaveBeenCalledTimes(unreadCallsBefore);
  });

  test("带入对话让助手排查：触发 onAskAssistant 并传入干净的排查提示词", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [
        mk("ask-1", {
          level: "warning",
          read: true,
          title: "数据库连接池告警",
          body_md: "连接数达到上限 95% <!-- ob:hidden-marker -->",
        }),
      ],
      unread_count: 0,
    });
    const onAskAssistant = vi.fn();

    render(
      <InboxDialog
        open
        auth={auth}
        onClose={() => {}}
        onUnreadChange={() => {}}
        onAskAssistant={onAskAssistant}
      />,
    );
    await screen.findByText("数据库连接池告警");

    fireEvent.click(screen.getByRole("button", { name: /数据库连接池告警/ }));
    const askBtn = await screen.findByRole("button", { name: /带入对话让助手排查/ });
    fireEvent.click(askBtn);

    expect(onAskAssistant).toHaveBeenCalledTimes(1);
    const prompt = onAskAssistant.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("数据库连接池告警");
    expect(prompt).toContain("连接数达到上限 95%");
    expect(prompt).not.toContain("ob:hidden-marker");
  });

  test("分类标签切换触发服务端按 category 拉取，并展示分类未读计数", async () => {
    listInboxMessages
      .mockResolvedValueOnce({
        messages: [mk("all-1", { category: "user", read: false })],
        unread_count: 6,
      })
      .mockResolvedValueOnce({
        messages: [mk("op-1", { category: "operations", title: "节点磁盘巡检", read: false })],
        unread_count: 6,
      });

    render(
      <InboxDialog
        open
        auth={auth}
        onClose={() => {}}
        onUnreadChange={() => {}}
        unreadByCategory={{ user: 1, operations: 5, billing: 0 }}
      />,
    );

    await screen.findByText("标题all-1");
    const catBar = screen.getByRole("tablist", { name: "站内信分类" });
    expect(catBar).toHaveAttribute("data-inbox-categories", "tabs");

    const opsTab = screen.getByRole("tab", { name: /运维/ });
    expect(opsTab).toHaveTextContent("5");
    fireEvent.click(opsTab);

    await waitFor(() =>
      expect(listInboxMessages).toHaveBeenLastCalledWith(auth, {
        limit: 30,
        unreadOnly: false,
        category: "operations",
      }),
    );
    expect(await screen.findByText("节点磁盘巡检")).toBeInTheDocument();
  });

  test("分类视图下的「本类已读」带 category 调用 markAllInboxRead，仅标本类已读并按本类扣减未读数", async () => {
    listInboxMessages
      .mockResolvedValueOnce({
        messages: [mk("init-1", { category: "user", read: false })],
        unread_count: 3,
      })
      .mockResolvedValueOnce({
        messages: [
          mk("op-1", { category: "operations", title: "运维告警 A", read: false }),
          mk("usr-1", { category: "user", title: "个人通知 B", read: false }),
        ],
        unread_count: 3,
      });
    markAllInboxRead.mockResolvedValue({ ok: true, inserted: 1 });
    const onUnreadChange = vi.fn();

    render(
      <InboxDialog
        open
        auth={auth}
        onClose={() => {}}
        onUnreadChange={onUnreadChange}
        unreadByCategory={{ operations: 1, user: 2 }}
      />,
    );

    await screen.findByText("标题init-1");
    fireEvent.click(screen.getByRole("tab", { name: /运维/ }));
    const opTitle = await screen.findByText("运维告警 A");
    const userTitle = screen.getByText("个人通知 B");

    const scopedBtn = screen.getByRole("button", { name: /本类已读/ });
    expect(scopedBtn).toBeEnabled();
    fireEvent.click(scopedBtn);

    await waitFor(() =>
      expect(markAllInboxRead).toHaveBeenCalledWith(auth, { category: "operations" }),
    );
    await waitFor(() => expect(onUnreadChange).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(opTitle).toHaveClass("font-medium"));
    expect(userTitle).toHaveClass("font-semibold");
    expect(screen.getByText("2 未读")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /本类已读/ })).toBeDisabled();
  });

  test("服务端折叠单行（thread_count > 1）仍渲染同类合并角标", async () => {
    listInboxMessages.mockResolvedValue({
      messages: [
        mk("collapsed-1", {
          category: "operations",
          level: "warning",
          title: "compute_host 磁盘告警 — self 86%",
          thread_key: "disk-alert:self",
          thread_count: 7,
          read: false,
        }),
      ],
      unread_count: 1,
    });

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);

    expect(await screen.findByText("×7 条同类合并")).toBeInTheDocument();
  });

  test("移动端详情页长路径 KV 不撑爆宽度，且切换消息时滚动条复位到顶部（OCV5-1059）", async () => {
    const longPath =
      "/opt/openclaude/openclaude-v5-selfhost-releases/rel-1a9230577-20261204-222210";
    listInboxMessages.mockResolvedValue({
      messages: [
        mk("watch-1", {
          category: "operations",
          level: "info",
          read: true,
          source_type: "selfhost-watch",
          title: "[selfhost 看护] INFO autorecover_closed",
          body_md: [
            "**[selfhost 看护] INFO autorecover_closed**",
            "",
            "自动恢复事件 ar-20261204T223414Z 已结束:train:tr-20261204T222158Z-36073d61130c;动作 1 次",
            "",
            "- host: v3-dev-sg",
            `- live: ${longPath}`,
          ].join("\n"),
        }),
        mk("watch-2", {
          category: "operations",
          level: "warning",
          read: true,
          title: "第二条消息",
          body_md: "第二条正文",
        }),
      ],
      unread_count: 0,
    });

    render(<InboxDialog open auth={auth} onClose={() => {}} onUnreadChange={() => {}} />);

    const dialog = await screen.findByRole("dialog", { name: "站内信" });
    expect(dialog.className).toContain("inset-0");
    expect(dialog.className).toContain("border-0");

    fireEvent.click(await screen.findByRole("button", { name: /autorecover_closed/ }));

    const detailPane = dialog.querySelector<HTMLElement>('[data-inbox-detail-pane="true"]');
    const detailBody = dialog.querySelector<HTMLElement>('[data-inbox-detail-body="true"]');
    const kvList = dialog.querySelector<HTMLElement>('[data-inbox-kv-list="true"]');
    const footer = dialog.querySelector<HTMLElement>('[data-inbox-detail-footer="true"]');

    expect(detailPane?.className).toContain("min-w-0");
    expect(detailPane?.className).toContain("overflow-hidden");
    expect(detailBody?.className).toContain("min-w-0");
    expect(detailBody?.className).toContain("overflow-x-hidden");
    expect(kvList?.className).toContain("min-w-0");
    expect(footer?.className).toContain("min-w-0");

    const liveValue = screen.getByTitle(longPath);
    expect(liveValue.className).toContain("min-w-0");
    expect(liveValue.className).toContain("break-all");
    expect(liveValue.className).toContain("[overflow-wrap:anywhere]");

    // 模拟滚动后再切换到另一条消息：详情正文滚动区应复位到顶部。
    if (detailBody) {
      detailBody.scrollTop = 120;
    }
    fireEvent.click(screen.getByRole("button", { name: /第二条消息/ }));
    await waitFor(() => expect(detailBody?.scrollTop).toBe(0));
  });
});

test("a committed-action revision refreshes the existing open list using reads without marking new arrivals", async () => {
  listInboxMessages
    .mockResolvedValueOnce({ messages: [mk("before")], unread_count: 1 })
    .mockResolvedValueOnce({ messages: [mk("later")], unread_count: 1 });
  const onUnreadChange = vi.fn();
  const view = render(
    <InboxDialog
      open
      auth={auth}
      onClose={() => {}}
      onUnreadChange={onUnreadChange}
      refreshRevision={0}
    />,
  );
  await screen.findByText("标题before");
  view.rerender(
    <InboxDialog
      open
      auth={auth}
      onClose={() => {}}
      onUnreadChange={onUnreadChange}
      refreshRevision={1}
    />,
  );
  await screen.findByText("标题later");
  expect(screen.queryByText("标题before")).not.toBeInTheDocument();
  expect(listInboxMessages).toHaveBeenCalledTimes(2);
  expect(markInboxRead).not.toHaveBeenCalled();
  expect(markAllInboxRead).not.toHaveBeenCalled();
});

test("a delayed old page cannot append unread rows or overwrite counts after a confirmed operation refresh", async () => {
  let resolvePage!: (value: { messages: InboxMessage[]; unread_count: number }) => void;
  listInboxMessages
    .mockResolvedValueOnce({
      messages: Array.from({ length: 30 }, (_, i) => mk(`first-${i}`)),
      unread_count: 31,
    })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePage = resolve;
        }),
    )
    .mockResolvedValueOnce({ messages: [mk("fresh", { read: true })], unread_count: 0 });
  const props = { open: true, auth, onClose: () => {}, onUnreadChange: vi.fn() };
  const view = render(<InboxDialog {...props} refreshRevision={0} />);
  await screen.findByText("标题first-0");
  fireEvent.click(await screen.findByRole("button", { name: "加载更多" }));
  await waitFor(() => expect(listInboxMessages).toHaveBeenCalledTimes(2));
  view.rerender(<InboxDialog {...props} refreshRevision={1} />);
  await screen.findByText("标题fresh");
  await act(async () => {
    resolvePage({ messages: [mk("stale")], unread_count: 31 });
  });
  expect(screen.queryByText("标题stale")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /全部已读/ })).toBeDisabled();
  expect(markInboxRead).not.toHaveBeenCalled();
  expect(markAllInboxRead).not.toHaveBeenCalled();
});
