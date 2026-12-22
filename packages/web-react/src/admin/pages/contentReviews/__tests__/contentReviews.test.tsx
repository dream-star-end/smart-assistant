import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../components/ui";
import ContentReviewsPage from "../index";

const { adminGet, adminSend } = vi.hoisted(() => ({
  adminGet: vi.fn(),
  adminSend: vi.fn(),
}));

vi.mock("../../../lib/adminApi", () => ({
  adminGet,
  adminSend,
  ApiError: class ApiError extends Error {},
  apiErrorMessage: (err: unknown, fallback: string) =>
    err instanceof Error && err.message ? err.message : fallback,
}));

const REVIEWS = [
  {
    id: 101,
    createdAt: Date.parse("2026-07-01T10:00:00Z"),
    userId: "42",
    sessionKey: "sess-1",
    excerpt: "疑似违规摘录示例内容",
    choice: "unsafe",
    confidence: 0.94,
    thresholdMet: true,
    bannedAt: null,
  },
  {
    id: 102,
    createdAt: Date.parse("2026-07-01T11:00:00Z"),
    userId: "43",
    sessionKey: "sess-2",
    excerpt: "正常讨论内容",
    choice: "safe",
    confidence: 0.12,
    thresholdMet: false,
    bannedAt: null,
  },
];

const APPEALS = [
  {
    id: "ap-1",
    userId: "42",
    statement: "这是测试误判，请复核",
    excerpt: "疑似违规摘录示例内容",
  },
];

function renderPage() {
  adminGet.mockImplementation(async (path: string) => {
    if (path === "/api/admin/content-reviews") return { items: REVIEWS };
    if (path === "/api/admin/content-appeals") return { items: APPEALS };
    return { items: [] };
  });
  adminSend.mockResolvedValue({ accountBanned: false });

  return render(
    <ToastProvider>
      <TooltipProvider>
        <ContentReviewsPage />
      </TooltipProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  adminGet.mockReset();
  adminSend.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("ContentReviewsPage", () => {
  test("渲染违规记录与待审申诉列表，并支持刷新与关键词过滤", async () => {
    renderPage();

    expect(await screen.findByText("正常讨论内容")).toBeInTheDocument();
    expect(screen.getByText("这是测试误判，请复核")).toBeInTheDocument();
    expect(screen.getByText(/unsafe 0\.94 · 达阈值/)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("搜索用户 ID、判定或内容摘录…"), {
      target: { value: "unsafe" },
    });
    await waitFor(() => expect(screen.queryByText("正常讨论内容")).not.toBeInTheDocument());
    expect(screen.getByText(/unsafe 0\.94/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(adminGet).toHaveBeenCalledWith("/api/admin/content-reviews"));
  });

  test("发送违规说明触发强确认拦截：取消不发请求，确认后才 POST notify", async () => {
    renderPage();
    await screen.findByText("正常讨论内容");

    const buttons = screen.getAllByRole("button", { name: "发送违规说明" });
    // 第 1 条达阈值可点，第 2 条未达阈值置灰
    expect(buttons[0]).not.toBeDisabled();
    expect(buttons[1]).toBeDisabled();

    // 点击先弹出强确认弹窗，明确警示累计 3 次自动封禁
    fireEvent.click(buttons[0]!);
    const dialog = await screen.findByRole("dialog", { name: "确认发送违规说明并记录违规？" });
    expect(within(dialog).getByText(/累计 3 次将自动封禁账号/)).toBeInTheDocument();

    // 点取消 → 不发 POST
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(adminSend).not.toHaveBeenCalled();

    // 再次点击并确认 → 命中 notify 端点
    fireEvent.click(buttons[0]!);
    const confirmDialog = await screen.findByRole("dialog", {
      name: "确认发送违规说明并记录违规？",
    });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "确认发送并记次" }));

    await waitFor(() =>
      expect(adminSend).toHaveBeenCalledWith("POST", "/api/admin/content-reviews/101/notify"),
    );
  });
});
