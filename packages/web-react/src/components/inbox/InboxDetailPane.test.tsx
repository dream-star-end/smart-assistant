import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { createMemoryAuthSession } from "../../lib/authSession";
import { groupInboxMessages } from "../../lib/inboxIntelligence";
import type { InboxMessage } from "../../lib/types";
import { api } from "../../lib/api";
import { InboxDetailPane } from "./InboxDetailPane";
import { InboxFilterBars, InboxListPane, InboxSearchInput } from "./InboxDialogPanes";

vi.mock("../Markdown", () => ({
  Markdown: ({ children }: { children: string }) => <div data-testid="md-body">{children}</div>,
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const auth = createMemoryAuthSession(() => {}, "tok");

function makeMsg(id: string, over: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id,
    audience: "user",
    user_id: "1",
    title: "内容审核通知",
    body_md: "你的内容触发了审核规则。<!-- oc-appeal:42 -->",
    level: "warning",
    created_by: "system",
    created_at: new Date().toISOString(),
    expires_at: null,
    read: false,
    ...over,
  };
}

describe("InboxDetailPane & InboxDialogPanes UX fixes", () => {
  it("P0-1: 申诉使用站内多行 Modal 弹窗而非 window.prompt", async () => {
    const promptSpy = vi.spyOn(window, "prompt").mockReturnValue("should-not-be-called");
    const appealSpy = vi
      .spyOn(api, "appealContentStrike")
      .mockResolvedValue({ ok: true } as never);
    const { groups } = groupInboxMessages([makeMsg("m1")], true);

    render(
      <InboxDetailPane
        group={groups[0]!}
        auth={auth}
        unreadCount={1}
        onMarkGroupRead={() => {}}
        onToggleGroupRead={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "申诉" }));
    expect(promptSpy).not.toHaveBeenCalled();

    const textarea = await screen.findByLabelText("申诉说明");
    fireEvent.change(textarea, { target: { value: "第一行说明\n第二行补充" } });
    fireEvent.click(screen.getByRole("button", { name: "提交申诉" }));

    await waitFor(() =>
      expect(appealSpy).toHaveBeenCalledWith(auth, "42", "第一行说明\n第二行补充"),
    );
    expect(await screen.findByText("申诉已提交，等待审核。")).toBeInTheDocument();
  });

  it("P1-1 & P1-3: 普通用户隐藏运维页签与运维黑话，报错重试文案为「重试」", () => {
    const inputRef = createRef<HTMLInputElement>();
    const tabRefs = { current: [] as Array<HTMLButtonElement | null> };
    const onRetry = vi.fn();
    const onLoadMore = vi.fn();

    render(
      <>
        <InboxSearchInput
          searchInputRef={inputRef}
          searchQuery=""
          mobileSearchOpen
          onChange={() => {}}
          onClear={() => {}}
        />
        <InboxFilterBars
          category="all"
          localUnreadByCategory={{ user: 1, operations: 0 }}
          smartMerge
          mergedCount={2}
          markAllErr={null}
          categoryTabRefs={tabRefs}
          onSelectCategory={() => {}}
          onCategoryKeyDown={() => {}}
          filterPills={<div />}
        />
        <InboxListPane
          auth={auth}
          loading={false}
          err="网络失败"
          unreadOnly={false}
          messageCount={0}
          smartMerge
          mergedCount={0}
          hasQuery={false}
          visibleGroupCount={0}
          dateBuckets={[]}
          selectedGroupId={null}
          canMarkUnread
          moreErr={false}
          hasMore={false}
          loadingMore={false}
          showDetailOnMobile={false}
          onRetry={onRetry}
          onToggleSmartMerge={() => {}}
          onClearSearch={() => {}}
          onResetFilters={() => {}}
          onSelectGroup={() => {}}
          onToggleGroupRead={() => {}}
          onLoadMore={onLoadMore}
        />
      </>,
    );

    expect(screen.getByPlaceholderText("搜索标题或正文…")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /运维/ })).toBeNull();
    expect(screen.getByText("已自动折叠 2 条相似通知")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("P1-1: 翻页加载失败显示「加载失败，点击重试」", () => {
    const onLoadMore = vi.fn();
    render(
      <InboxListPane
        auth={auth}
        loading={false}
        err={null}
        unreadOnly={false}
        messageCount={1}
        smartMerge
        mergedCount={2}
        hasQuery={false}
        visibleGroupCount={1}
        dateBuckets={[]}
        selectedGroupId={null}
        canMarkUnread
        moreErr
        hasMore
        loadingMore={false}
        showDetailOnMobile={false}
        onRetry={() => {}}
        onToggleSmartMerge={() => {}}
        onClearSearch={() => {}}
        onResetFilters={() => {}}
        onSelectGroup={() => {}}
        onToggleGroupRead={() => {}}
        onLoadMore={onLoadMore}
      />,
    );

    expect(screen.getByText("2 条相似通知")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "加载失败，点击重试" }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });
});
