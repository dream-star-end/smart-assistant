import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api/http";
import { loadBeforeAll } from "../test/moduleLoad";
import { prefetchMarkdownImpl } from "./Markdown";

loadBeforeAll(prefetchMarkdownImpl);

const getPublicSessionShareMock = vi.fn();
vi.mock("../lib/api/sessionShareApi", () => ({
  getPublicSessionShare: (...args: unknown[]) => getPublicSessionShareMock(...args),
}));

import { SharedSessionPage } from "./SharedSessionPage";

afterEach(cleanup);
beforeEach(() => {
  getPublicSessionShareMock.mockReset();
});

describe("SharedSessionPage", () => {
  it("renders read-only shared conversation without login", async () => {
    getPublicSessionShareMock.mockResolvedValue({
      id: "share-1",
      title: "产品发布会大纲",
      agentName: "全能助手",
      createdAt: "2026-12-11T10:00:00Z",
      expiresAt: "2027-01-10T10:00:00Z",
      messages: [
        { role: "user", text: "帮我写一份发布会流程" },
        { role: "assistant", text: "好的，核心分为三个环节。" },
      ],
    });

    render(<SharedSessionPage token={"a".repeat(43)} />);

    expect(await screen.findByTestId("shared-session-content")).toBeInTheDocument();
    expect(screen.getByText("产品发布会大纲")).toBeInTheDocument();
    expect(screen.getByText("帮我写一份发布会流程")).toBeInTheDocument();
    expect(screen.getByText("好的，核心分为三个环节。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /导出 HTML/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /打印 \/ PDF/ })).toBeInTheDocument();
  });

  it("分享页不回显异常原文，重试仍能识别失效的分享", async () => {
    getPublicSessionShareMock
      .mockRejectedValueOnce(new ApiError({ status: 500, message: "HTTP 500: /srv/share/internal" }))
      .mockRejectedValueOnce(new ApiError({ status: 410, message: "expired", code: "SHARE_EXPIRED" }));
    render(<SharedSessionPage token={"d".repeat(43)} />);
    const error = await screen.findByTestId("shared-session-error");
    expect(error).toHaveTextContent("暂时无法加载分享内容");
    expect(error).not.toHaveTextContent(/HTTP|internal/);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByTestId("shared-session-gone")).toHaveTextContent("已超过有效期");
  });

  it("shows friendly notice for revoked and expired shares", async () => {
    getPublicSessionShareMock.mockRejectedValueOnce(
      new ApiError({ status: 410, message: "revoked", code: "SHARE_REVOKED" }),
    );
    render(<SharedSessionPage token={"b".repeat(43)} />);
    expect(await screen.findByTestId("shared-session-gone")).toHaveTextContent("已被创建者撤销");

    cleanup();
    getPublicSessionShareMock.mockRejectedValueOnce(
      new ApiError({ status: 410, message: "expired", code: "SHARE_EXPIRED" }),
    );
    render(<SharedSessionPage token={"c".repeat(43)} />);
    expect(await screen.findByTestId("shared-session-gone")).toHaveTextContent("已超过有效期");
  });
});
