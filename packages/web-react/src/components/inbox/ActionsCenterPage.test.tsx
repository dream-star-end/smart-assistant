import "@testing-library/jest-dom/vitest";
import type { ListPendingDecisionsResponse, PendingDecisionItem } from "@openclaude/protocol/browser";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionsCenterPage as LazyActionsCenterPage } from "../../appLazyViews";
import { parseActionsPath, useActionsRoute, workspaceWantPath } from "../../hooks/useAppRoute";
import { useAppWorkspaceState } from "../../hooks/useAppWorkspaceState";
import { createMemoryAuthSession } from "../../lib/authSession";
import { ToastProvider } from "../ui";
import { ActionsCenterPage } from "./ActionsCenterPage";

function makeItem(overrides: Partial<PendingDecisionItem> = {}): PendingDecisionItem {
  return {
    id: "turn_permission:req-1",
    source: "turn_permission",
    sourceId: "req-1",
    userId: "42",
    sessionId: "sess-1",
    title: "工具授权: bash",
    summary: "运行部署前检查脚本",
    riskLevel: "high",
    status: "pending",
    metadata: {},
    createdAt: "2026-12-16T08:00:00Z",
    expiresAt: null,
    allowedActions: ["approve", "deny"],
    ...overrides,
  };
}

function listPayload(items: unknown[]): ListPendingDecisionsResponse {
  const valid = items as PendingDecisionItem[];
  return {
    items: valid,
    counts: {
      total: valid.length,
      bySource: {
        turn_permission: valid.filter((i) => i?.source === "turn_permission").length,
        connector_write: valid.filter((i) => i?.source === "connector_write").length,
        taskboard: valid.filter((i) => i?.source === "taskboard").length,
        browser_handoff: valid.filter((i) => i?.source === "browser_handoff").length,
      },
    },
    generatedAt: "2026-12-16T08:01:00Z",
  };
}

afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ActionsCenterPage · 行动中心 (/actions)", () => {
  it("空态展示提示并支持通过顶栏与空态按钮返回对话", async () => {
    const auth = createMemoryAuthSession(() => {}, "jwt-actions-empty");
    const onBackToChat = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(listPayload([]))));

    render(
      <ToastProvider>
        <ActionsCenterPage auth={auth} pollIntervalMs={0} onBackToChat={onBackToChat} />
      </ToastProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("actions-empty-state")).toBeInTheDocument());
    expect(screen.getByText("暂无待你拍板的事项")).toBeInTheDocument();
    expect(screen.getByTestId("actions-filter-all")).toHaveTextContent("全部0");

    fireEvent.click(screen.getByTestId("workspace-back-to-chat"));
    expect(onBackToChat).toHaveBeenCalledTimes(1);

    fireEvent.click(within(screen.getByTestId("actions-empty-state")).getByRole("button", { name: "返回对话" }));
    expect(onBackToChat).toHaveBeenCalledTimes(2);
  });

  it("4 源统计药丸过滤生效，并严格隔离 system_proposal / SystemActionBlock 脏数据", async () => {
    const auth = createMemoryAuthSession(() => {}, "jwt-actions-4src");
    const rawItems: unknown[] = [
      makeItem({ id: "turn_permission:p1", source: "turn_permission", title: "执行终端命令", riskLevel: "critical" }),
      makeItem({ id: "connector_write:c1", source: "connector_write", sourceId: "c1", title: "写入 GitHub PR 评论", riskLevel: "medium" }),
      makeItem({ id: "taskboard:t1", source: "taskboard", sourceId: "t1", title: "验收 OCV5-888", metadata: { identifier: "OCV5-888" }, riskLevel: "low" }),
      makeItem({ id: "browser_handoff:b1", source: "browser_handoff", sourceId: "b1", sessionId: "sess-bh", title: "完成 2FA 登录", metadata: { url: "https://example.com/login" }, riskLevel: "high" }),
      // 严禁混入的 system_proposal / SystemActionBlock 形态
      { id: "sys:prop-1", type: "system_action", source: "turn_permission", title: "不应出现的系统提案", previewHash: "abc123", allowedActions: ["approve"] },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(listPayload(rawItems))));

    render(
      <ToastProvider>
        <ActionsCenterPage auth={auth} pollIntervalMs={0} onBackToChat={vi.fn()} />
      </ToastProvider>,
    );

    await waitFor(() => expect(screen.getAllByTestId("actions-item")).toHaveLength(4));
    expect(screen.queryByText("不应出现的系统提案")).not.toBeInTheDocument();

    expect(screen.getByTestId("actions-filter-all")).toHaveTextContent("全部4");
    expect(screen.getByTestId("actions-filter-turn_permission")).toHaveTextContent("权限审批1");
    expect(screen.getByTestId("actions-filter-connector_write")).toHaveTextContent("连接器写操作1");
    expect(screen.getByTestId("actions-filter-taskboard")).toHaveTextContent("任务待拍板1");
    expect(screen.getByTestId("actions-filter-browser_handoff")).toHaveTextContent("浏览器接管1");

    fireEvent.click(screen.getByTestId("actions-filter-connector_write"));
    expect(screen.getAllByTestId("actions-item")).toHaveLength(1);
    expect(screen.getByText("写入 GitHub PR 评论")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("actions-filter-taskboard"));
    expect(screen.getAllByTestId("actions-item")).toHaveLength(1);
    expect(screen.getByText("验收 OCV5-888")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("actions-filter-all"));
    expect(screen.getAllByTestId("actions-item")).toHaveLength(4);
  });

  it("二元审批项点击批准调用 resolve 并展示提交中态，完成后同步移除", async () => {
    const auth = createMemoryAuthSession(() => {}, "jwt-actions-approve");
    const item = makeItem({ id: "connector_write:cw-9", source: "connector_write", sourceId: "cw-9", title: "发布 Notion 周报" });
    const sibling = makeItem({ id: "turn_permission:tp-2", source: "turn_permission", sourceId: "tp-2", title: "执行测试脚本" });
    let finishResolve!: (res: Response) => void;
    const resolveCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/resolve") && init?.method === "POST") {
          resolveCalls.push({ url, body: JSON.parse(String(init.body ?? "{}")) as Record<string, unknown> });
          return await new Promise<Response>((resolve) => {
            finishResolve = resolve;
          });
        }
        return Response.json(listPayload([item, sibling]));
      }),
    );

    render(
      <ToastProvider>
        <ActionsCenterPage auth={auth} pollIntervalMs={0} onBackToChat={vi.fn()} />
      </ToastProvider>,
    );

    await waitFor(() => expect(screen.getAllByTestId("actions-item")).toHaveLength(2));
    const approveButtons = screen.getAllByTestId("actions-item-approve");
    fireEvent.click(approveButtons[0]!);

    await waitFor(() => expect(resolveCalls).toHaveLength(1));
    expect(screen.getByTestId("actions-submitting-alert")).toHaveTextContent("正在提交批准决策");
    expect(screen.getByTestId("actions-item-approve")).toBeDisabled();
    expect(resolveCalls[0]!.url).toContain(encodeURIComponent(item.id));
    expect(resolveCalls[0]!.body.decision).toBe("approve");
    expect(resolveCalls[0]!.body.originChannel).toBe("web");

    await act(async () => {
      finishResolve(
        Response.json({
          id: item.id,
          source: item.source,
          sourceId: item.sourceId,
          decision: "approve",
          status: "approved",
          idempotentReplay: false,
          resolvedAt: "2026-12-16T08:05:00Z",
        }),
      );
    });

    await waitFor(() => expect(screen.queryByTestId("actions-submitting-alert")).not.toBeInTheDocument());
    expect(screen.getAllByTestId("actions-item")).toHaveLength(1);
    expect(screen.getByText("执行测试脚本")).toBeInTheDocument();
  });

  it("交互式直达项（browser_handoff / ask_user）绝不渲染批准按钮，仅提供「前往原会话处理」跳转", async () => {
    const auth = createMemoryAuthSession(() => {}, "jwt-actions-interactive");
    const onSelectSession = vi.fn();
    const onOpenLiveBrowser = vi.fn();
    const items = [
      makeItem({
        id: "turn_permission:ask-1",
        source: "turn_permission",
        sourceId: "ask-1",
        sessionId: "sess-ask",
        title: "交互式提问: 选择部署环境",
        metadata: { requiresInteractiveAnswer: true },
        allowedActions: ["approve", "deny"],
      }),
      makeItem({
        id: "browser_handoff:bh-2",
        source: "browser_handoff",
        sourceId: "bh-2",
        sessionId: "sess-bh",
        title: "需要人工完成扫码登录",
        metadata: { url: "https://example.com/auth", continuePrompt: "登录完成后继续抓取" },
        allowedActions: ["approve", "deny"],
      }),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(listPayload(items))));

    render(
      <ToastProvider>
        <ActionsCenterPage
          auth={auth}
          pollIntervalMs={0}
          onBackToChat={vi.fn()}
          onSelectSession={onSelectSession}
          onOpenLiveBrowser={onOpenLiveBrowser}
        />
      </ToastProvider>,
    );

    await waitFor(() => expect(screen.getAllByTestId("actions-item")).toHaveLength(2));
    expect(screen.queryByTestId("actions-item-approve")).not.toBeInTheDocument();
    expect(screen.queryByTestId("actions-item-deny")).not.toBeInTheDocument();

    const gotoButtons = screen.getAllByTestId("actions-item-goto");
    expect(gotoButtons).toHaveLength(2);
    expect(gotoButtons[0]).toHaveTextContent("前往原会话处理");
    expect(gotoButtons[1]).toHaveTextContent("前往原会话处理");

    fireEvent.click(gotoButtons[0]!);
    expect(onSelectSession).toHaveBeenCalledWith("sess-ask");

    fireEvent.click(gotoButtons[1]!);
    expect(onSelectSession).toHaveBeenCalledWith("sess-bh");
    expect(onOpenLiveBrowser).toHaveBeenCalledWith({
      url: "https://example.com/auth",
      sessionId: "sess-bh",
      handoffId: "bh-2",
      continuePrompt: "登录完成后继续抓取",
    });
  });

  it("加载失败展示错误提示，点击重试/刷新后可恢复", async () => {
    const auth = createMemoryAuthSession(() => {}, "jwt-actions-error");
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) return new Response(JSON.stringify({ error: "服务暂时不可用" }), { status: 500 });
        return Response.json(listPayload([makeItem({ id: "turn_permission:ok-1", title: "恢复后的权限项" })]));
      }),
    );

    render(
      <ToastProvider>
        <ActionsCenterPage auth={auth} pollIntervalMs={0} onBackToChat={vi.fn()} />
      </ToastProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("actions-error-alert")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("actions-refresh"));
    await waitFor(() => expect(screen.getByText("恢复后的权限项")).toBeInTheDocument());
    expect(screen.queryByTestId("actions-error-alert")).not.toBeInTheDocument();
  });
});

describe("ActionsCenterPage 路由与懒加载接线", () => {
  it("parseActionsPath / workspaceWantPath / useAppWorkspaceState / useActionsRoute 与懒加载包装契约", () => {
    expect(parseActionsPath("/actions")).toBe(true);
    expect(parseActionsPath("/actions/")).toBe(false);
    expect(parseActionsPath("/actions/123")).toBe(false);
    expect(workspaceWantPath("actions", "sess-1", false)).toBe("/actions");
    expect(typeof LazyActionsCenterPage.preload).toBe("function");

    window.history.replaceState({}, "", "/actions");
    const { result, unmount } = renderHook(() => useAppWorkspaceState());
    expect(result.current.actionsOpen).toBe(true);

    act(() => result.current.openLibrary());
    expect(result.current.actionsOpen).toBe(false);
    expect(result.current.libraryOpen).toBe(true);

    act(() => result.current.openActions());
    expect(result.current.actionsOpen).toBe(true);
    expect(result.current.libraryOpen).toBe(false);
    unmount();

    window.history.replaceState({}, "", "/s/sess-1");
    const openActions = vi.fn();
    const closeActions = vi.fn();
    const onPopToSession = vi.fn();
    const routeHook = renderHook(
      ({ actionsOpen }) =>
        useActionsRoute({
          enabled: true,
          inWorkspace: true,
          actionsOpen,
          openActions,
          closeActions,
          onPopToSession,
        }),
      { initialProps: { actionsOpen: false } },
    );

    routeHook.rerender({ actionsOpen: true });
    expect(window.location.pathname).toBe("/actions");

    window.history.replaceState({}, "", "/s/sess-1");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(closeActions).toHaveBeenCalledTimes(1);
    expect(onPopToSession).toHaveBeenCalledWith("sess-1");
    routeHook.unmount();
  });
});
