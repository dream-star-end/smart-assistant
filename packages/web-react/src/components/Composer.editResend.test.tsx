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

describe("Composer 编辑重发", () => {
  it("编辑不显示序号或横幅，输入框可取消还原，重新发送保留原附件", async () => {
    const onSend = vi.fn().mockReturnValue(true);
    const media = [
      { kind: "image" as const, url: "https://example.com/a.png", filename: "design.png" },
      { kind: "file" as const, url: "/workspace/spec.pdf", filename: "spec.pdf" },
    ];
    const prefill: ComposerPrefill = {
      text: "请按附件重新生成方案",
      nonce: 1001,
      media,
      editingInfo: { messageId: "u-3" },
    };

    const { rerender } = render(
      <ToastProvider>
        <Composer draftKey="test:s1" onSend={onSend} prefill={null} />
      </ToastProvider>,
    );

    const textarea = screen.getByRole("textbox", { name: "消息输入框" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "原草稿内容" } });
    expect(textarea.value).toBe("原草稿内容");

    expect(screen.queryByRole("button", { name: "取消编辑" })).not.toBeInTheDocument();
    rerender(
      <ToastProvider>
        <Composer draftKey="test:s1" onSend={onSend} prefill={prefill} />
      </ToastProvider>,
    );

    expect(screen.queryByText(/正在编辑第/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("composer-editing-banner")).not.toBeInTheDocument();
    const cancel = screen.getByRole("button", { name: "取消编辑" });
    expect(screen.getByTestId("composer-input-row")).toContainElement(cancel);
    expect(screen.getByTestId("composer-tool-row")).not.toContainElement(cancel);
    expect(cancel).toHaveTextContent(/^$/);
    expect(cancel).toHaveClass("oc-mobile-target");
    expect(textarea.value).toBe("请按附件重新生成方案");
    await waitFor(() => {
      expect(screen.getByText("design.png")).toBeInTheDocument();
      expect(screen.getByText("spec.pdf")).toBeInTheDocument();
    });

    fireEvent.click(cancel);
    expect(screen.queryByRole("button", { name: "取消编辑" })).not.toBeInTheDocument();
    expect(textarea.value).toBe("原草稿内容");
    expect(screen.queryByText("design.png")).not.toBeInTheDocument();

    // 再次编辑并发送 → 携带原附件 media 一并发送，发送后退出编辑
    const prefill2: ComposerPrefill = {
      text: "修改后的文案",
      nonce: 1002,
      media,
      editingInfo: { messageId: "u-3" },
    };
    rerender(
      <ToastProvider>
        <Composer draftKey="test:s1" onSend={onSend} prefill={prefill2} />
      </ToastProvider>,
    );
    expect(screen.getByRole("button", { name: "取消编辑" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe("修改后的文案");
    expect(onSend.mock.calls[0]?.[1]).toEqual(media);
    expect(screen.queryByRole("button", { name: "取消编辑" })).not.toBeInTheDocument();
  });

  it("Esc 可退出编辑并恢复草稿，中文输入法组字时不误取消", () => {
    const onSend = vi.fn();
    const { rerender } = render(<Composer draftKey="test:esc" onSend={onSend} />);
    const textarea = screen.getByRole("textbox", { name: "消息输入框" });
    fireEvent.change(textarea, { target: { value: "保留草稿" } });
    rerender(
      <Composer
        draftKey="test:esc"
        onSend={onSend}
        prefill={{ text: "原文", nonce: 1, editingInfo: { messageId: "u-1" } }}
      />,
    );
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(textarea).toHaveValue("原文");
    fireEvent.compositionEnd(textarea);
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(textarea).toHaveValue("保留草稿");
    expect(screen.queryByRole("button", { name: "取消编辑" })).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("跨环境新建对话预填挂载原会话引用胶囊时，不因 draftKey 切换被清空且发送时携带上下文", async () => {
    const onSend = vi.fn().mockReturnValue(true);
    const { rerender } = render(
      <ToastProvider>
        <Composer draftKey="u1:sess-origin" onSend={onSend} prefill={null} />
      </ToastProvider>,
    );

    const handoffPrefill: ComposerPrefill = {
      text: "接着「产品评审」继续：\n",
      nonce: 2001,
      mode: "append",
      mountedTasks: [{ id: "sess-origin", title: "产品评审" }],
    };

    rerender(
      <ToastProvider>
        <Composer draftKey="u1:new" onSend={onSend} prefill={handoffPrefill} />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("产品评审")).toBeInTheDocument();
    });
    const textarea = screen.getByRole("textbox", { name: "消息输入框" }) as HTMLTextAreaElement;
    expect(textarea.value).toBe("接着「产品评审」继续：\n");

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    const sentText = String(onSend.mock.calls[0]?.[0] ?? "");
    expect(sentText).toContain("sess-origin");
    expect(sentText).toContain("接着「产品评审」继续：");
  });
});
