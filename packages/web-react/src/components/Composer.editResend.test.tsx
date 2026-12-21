import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetComposerAttachmentCache } from "../lib/composerAttachments";
import { teardownComposerDrafts } from "../lib/composerDraft";
import { ToastProvider } from "./ui";
import { Composer, type ComposerPrefill } from "./Composer";

afterEach(() => {
  cleanup();
  resetComposerAttachmentCache();
  teardownComposerDrafts();
});

describe("OCV5-1484 Composer 编辑重发保留附件与横幅提示", () => {
  it("展示「正在编辑第 N 条消息」并保留原消息附件，支持取消还原与带附件重新发送", async () => {
    const onSend = vi.fn().mockReturnValue(true);
    const media = [
      { kind: "image" as const, url: "https://example.com/a.png", filename: "design.png" },
      { kind: "file" as const, url: "/workspace/spec.pdf", filename: "spec.pdf" },
    ];
    const prefill: ComposerPrefill = {
      text: "请按附件重新生成方案",
      nonce: 1001,
      media,
      editingInfo: { messageId: "u-3", messageNumber: 3 },
    };

    const { rerender } = render(
      <ToastProvider>
        <Composer draftKey="test:s1" onSend={onSend} prefill={null} />
      </ToastProvider>,
    );

    const textarea = screen.getByRole("textbox", { name: "消息输入框" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "原草稿内容" } });
    expect(textarea.value).toBe("原草稿内容");

    // 触发编辑第 3 条消息
    rerender(
      <ToastProvider>
        <Composer draftKey="test:s1" onSend={onSend} prefill={prefill} />
      </ToastProvider>,
    );

    expect(screen.getByTestId("composer-editing-banner")).toHaveTextContent("正在编辑第 3 条消息");
    expect(textarea.value).toBe("请按附件重新生成方案");
    await waitFor(() => {
      expect(screen.getByText("design.png")).toBeInTheDocument();
      expect(screen.getByText("spec.pdf")).toBeInTheDocument();
    });

    // 点取消 → 关闭横幅并恢复原草稿
    fireEvent.click(screen.getByRole("button", { name: "取消编辑" }));
    expect(screen.queryByTestId("composer-editing-banner")).not.toBeInTheDocument();
    expect(textarea.value).toBe("原草稿内容");
    expect(screen.queryByText("design.png")).not.toBeInTheDocument();

    // 再次编辑并发送 → 携带原附件 media 一并发送，发送后横幅消失
    const prefill2: ComposerPrefill = {
      text: "修改后的文案",
      nonce: 1002,
      media,
      editingInfo: { messageId: "u-3", messageNumber: 3 },
    };
    rerender(
      <ToastProvider>
        <Composer draftKey="test:s1" onSend={onSend} prefill={prefill2} />
      </ToastProvider>,
    );
    expect(screen.getByTestId("composer-editing-banner")).toHaveTextContent("正在编辑第 3 条消息");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe("修改后的文案");
    expect(onSend.mock.calls[0]?.[1]).toEqual(media);
    expect(screen.queryByTestId("composer-editing-banner")).not.toBeInTheDocument();
  });
});
