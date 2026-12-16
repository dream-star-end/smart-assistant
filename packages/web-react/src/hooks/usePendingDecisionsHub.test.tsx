import "@testing-library/jest-dom/vitest";
import type {
  ListPendingDecisionsResponse,
  PendingDecisionItem,
} from "@openclaude/protocol/browser";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PendingDecisionsDock } from "../components/sidebar/PendingDecisionsDock";
import { ToastProvider } from "../components/ui";
import { createMemoryAuthSession } from "../lib/authSession";
import { useAssistantPendingDecisions } from "./useAssistantPendingDecisions";
import { usePendingDecisionsHub } from "./usePendingDecisionsHub";

function makeItem(overrides: Partial<PendingDecisionItem> = {}): PendingDecisionItem {
  return {
    id: "connector_write:cw-1",
    source: "connector_write",
    sourceId: "cw-1",
    userId: "42",
    sessionId: "sess-1",
    title: "写入 Notion 文档",
    summary: "发布会议纪要",
    riskLevel: "medium",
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("usePendingDecisionsHub · 单源共享、零重复轮询与跨面同步", () => {
  it("PendingDecisionsDock 与 useAssistantPendingDecisions 同挂只发 1 份请求，且批准后两面即时同步", async () => {
    const auth = createMemoryAuthSession(() => {}, "jwt-shared-1");
    const item = makeItem();
    let listCalls = 0;

    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/me/pending-decisions") && init?.method === "GET") {
        listCalls += 1;
        return Response.json(listPayload([item]));
      }
      if (url.includes("/resolve") && init?.method === "POST") {
        return Response.json({
          id: item.id,
          source: item.source,
          sourceId: item.sourceId,
          decision: "approve",
          status: "approved",
          idempotentReplay: false,
          resolvedAt: "2026-12-16T08:02:00Z",
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);

    const assistantItemsHistory: string[][] = [];
    function DualSurfaceHarness() {
      const assistant = useAssistantPendingDecisions({
        enabled: true,
        auth,
        wsConnected: true,
      });
      assistantItemsHistory.push(assistant.items.map((i) => i.id));
      return (
        <ToastProvider>
          <div data-testid="assistant-count">{assistant.items.length}</div>
          <PendingDecisionsDock auth={auth} defaultCollapsed={false} />
        </ToastProvider>
      );
    }

    render(<DualSurfaceHarness />);

    await waitFor(() => {
      expect(screen.getByTestId("assistant-count")).toHaveTextContent("1");
      expect(screen.getByTestId("pending-decisions-count")).toHaveTextContent("1");
    });
    // 核心断言：Dock + Assistant 双消费者同时挂载仅发出 1 次 GET 请求
    expect(listCalls).toBe(1);

    // 在 Dock 中点击批准 -> 两面立即同步清零，无需额外 GET
    fireEvent.click(screen.getByTestId("pending-decision-approve"));
    await waitFor(() => {
      expect(screen.getByTestId("assistant-count")).toHaveTextContent("0");
      expect(screen.queryByTestId("pending-decisions-dock")).toBeNull();
    });
    expect(listCalls).toBe(1);
  });

  it("合并双消费者为单一自适应定时器，切后台暂停轮询，回前台立即刷新", async () => {
    vi.useFakeTimers();
    let hidden = false;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });

    const auth = createMemoryAuthSession(() => {}, "jwt-vis-1");
    let listCalls = 0;
    const fetcher = vi.fn(async () => {
      listCalls += 1;
      return Response.json(listPayload([makeItem()]));
    });
    vi.stubGlobal("fetch", fetcher);

    function DualPoller() {
      usePendingDecisionsHub({ auth, enabled: true, pollIntervalMs: 30_000 });
      useAssistantPendingDecisions({ enabled: true, auth, wsConnected: true });
      return null;
    }

    render(<DualPoller />);
    await act(async () => {});
    expect(listCalls).toBe(1);

    // 合并后按 min(30s, 60s) = 30s 仅跑 1 条定时器（不再 30s + 60s 双发）
    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(listCalls).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(listCalls).toBe(2);

    // 切后台暂停所有轮询（2 分钟内 0 次请求）
    hidden = true;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(listCalls).toBe(2);

    // 回前台立即触发 1 次刷新
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(listCalls).toBe(3);
  });

  it("authEpoch 切换立即清空旧账号数据、丢弃旧 epoch 在途响应，并隔离 SystemActionBlock", async () => {
    const auth = createMemoryAuthSession(() => {}, "jwt-user-a");
    const itemA = makeItem({ id: "connector_write:user-a", sourceId: "user-a", title: "账号 A 审批" });
    const itemB = makeItem({ id: "taskboard:user-b", source: "taskboard", sourceId: "user-b", title: "账号 B 审批" });

    let resolveLateA: ((res: Response) => void) | null = null;
    let callIdx = 0;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      callIdx += 1;
      const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
      if (callIdx === 1) {
        // 混入非法 SystemActionBlock 与 system_proposal，验证严格剔除
        return Response.json(
          listPayload([
            itemA,
            {
              id: "system_proposal:sp-9",
              source: "system_proposal",
              sourceId: "sp-9",
              status: "pending",
              title: "不得混入",
            },
            {
              id: "turn_permission:spoof",
              source: "turn_permission",
              type: "system_action",
              previewHash: "abc123",
              status: "pending",
            },
          ]),
        );
      }
      if (callIdx === 2 && authHeader.includes("jwt-user-a")) {
        return new Promise<Response>((resolve) => {
          resolveLateA = resolve;
        });
      }
      return Response.json(listPayload([itemB]));
    });
    vi.stubGlobal("fetch", fetcher);

    const { result } = renderHook(() =>
      usePendingDecisionsHub({ auth, enabled: true, pollIntervalMs: 0 }),
    );

    await waitFor(() => expect(result.current.items.map((i) => i.id)).toEqual([itemA.id]));

    // 发起一条账号 A 的在途刷新
    act(() => {
      void result.current.refresh({ force: true });
    });

    // 切换账号：beginIdentity 立刻清零旧态
    let nextEpoch = 0;
    act(() => {
      nextEpoch = auth.beginIdentity();
    });
    expect(result.current.items).toEqual([]);

    // 账号 A 的迟到响应到达：被严格丢弃，绝不串台
    await act(async () => {
      resolveLateA?.(Response.json(listPayload([itemA])));
    });
    expect(result.current.items).toEqual([]);

    // 提交账号 B token：自动拉取账号 B 数据
    act(() => {
      auth.commitToken(nextEpoch, "jwt-user-b");
    });
    await waitFor(() => expect(result.current.items.map((i) => i.id)).toEqual([itemB.id]));
  });

  it("401 自动通过 http.ts 唯一刷新通道续期重放，且同 itemKey 并发 resolve 仅发 1 次 POST", async () => {
    const auth = createMemoryAuthSession(() => {}, "jwt-expired");
    const item = makeItem();
    let listAttempts = 0;
    let resolvePosts = 0;
    let releaseResolve!: (res: Response) => void;

    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/refresh" && init?.method === "POST") {
        return Response.json({
          access_token: "jwt-fresh",
          access_exp: Math.floor(Date.now() / 1000) + 900,
          remember: true,
        });
      }
      if (url.startsWith("/api/me/pending-decisions") && init?.method === "GET") {
        listAttempts += 1;
        const header = (init.headers as Record<string, string> | undefined)?.Authorization;
        if (header === "Bearer jwt-expired") {
          return new Response(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "expired" } }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return Response.json(listPayload([item]));
      }
      if (url.includes("/resolve") && init?.method === "POST") {
        resolvePosts += 1;
        return new Promise<Response>((resolve) => {
          releaseResolve = resolve;
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);

    const { result } = renderHook(() =>
      usePendingDecisionsHub({ auth, enabled: true, pollIntervalMs: 0 }),
    );

    await waitFor(() => expect(result.current.items.map((i) => i.id)).toEqual([item.id]));
    expect(listAttempts).toBe(2);
    expect(auth.snapshot().token).toBe("jwt-fresh");

    // 同 itemKey 连续双击 approve：去重为 1 次 POST
    let p1!: ReturnType<typeof result.current.resolve>;
    let p2!: ReturnType<typeof result.current.resolve>;
    act(() => {
      p1 = result.current.resolve(item.id, "approve");
      p2 = result.current.resolve(item.id, "approve");
    });
    expect(resolvePosts).toBe(1);
    expect(result.current.items).toEqual([]);

    await act(async () => {
      releaseResolve(
        Response.json({
          id: item.id,
          source: item.source,
          sourceId: item.sourceId,
          decision: "approve",
          status: "approved",
          idempotentReplay: false,
          resolvedAt: "2026-12-16T08:03:00Z",
        }),
      );
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r2.deduplicated).toBe(true);
    });
  });
});
