import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Composer, resetComposerAttachmentCache } from "../Composer";
import { ToastProvider } from "../ui";
import {
  IMAGE_CAPABILITY_NOTICE_TEXT,
  ImageCapabilityNotice,
  modelLacksNativeImageInput,
} from "./ImageCapabilityNotice";

afterEach(() => {
  cleanup();
  resetComposerAttachmentCache();
  localStorage.clear();
});

describe("modelLacksNativeImageInput & ImageCapabilityNotice", () => {
  test("detects supports_vision === false and text-only multimodal engines (grok/zcode) without false-positiving vision-capable Antigravity models", () => {
    expect(modelLacksNativeImageInput({ id: "deepseek-v4-flash", engine: "ccb", supports_vision: false })).toBe(true);
    expect(modelLacksNativeImageInput({ id: "antigravity-gpt-oss-120b", engine: "antigravity", supports_vision: false })).toBe(true);
    expect(modelLacksNativeImageInput({ id: "grok-build-fast", engine: "grok" })).toBe(true);
    expect(modelLacksNativeImageInput({ id: "zcode-glm-5", engine: "zcode" })).toBe(true);
    expect(modelLacksNativeImageInput(null, "grok-build-fast")).toBe(true);

    expect(modelLacksNativeImageInput({ id: "antigravity-gemini-4-neon", engine: "antigravity", supports_vision: true })).toBe(false);
    expect(modelLacksNativeImageInput({ id: "antigravity-orchestrator-neon", engine: "antigravity", supports_vision: true })).toBe(false);
    expect(modelLacksNativeImageInput({ id: "antigravity-claude-opus-5.5", engine: "antigravity", supports_vision: true })).toBe(false);
    expect(modelLacksNativeImageInput(null, "antigravity-claude-opus-5.5")).toBe(false);
    expect(modelLacksNativeImageInput({ id: "gpt-6.2-sol", engine: "codex", supports_vision: true })).toBe(false);
    expect(modelLacksNativeImageInput({ id: "claude-sonnet-4-6", engine: "ccb", supports_vision: true })).toBe(false);
    expect(modelLacksNativeImageInput({ id: "pi-sonnet", engine: "pi", supports_vision: true })).toBe(false);
    expect(modelLacksNativeImageInput(null, null)).toBe(false);
  });

  test("renders gentle notice only when an image attachment is present and model lacks native vision", () => {
    const onSwitch = vi.fn();
    const { rerender } = render(
      <ImageCapabilityNotice
        attachments={[{ id: "1", kind: "image" }]}
        model={{ id: "antigravity-gpt-oss-120b", engine: "antigravity", supports_vision: false }}
        onSwitchModel={onSwitch}
      />,
    );
    expect(screen.getByTestId("composer-image-capability-notice")).toHaveTextContent(
      IMAGE_CAPABILITY_NOTICE_TEXT,
    );
    fireEvent.click(screen.getByTestId("composer-image-capability-switch"));
    expect(onSwitch).toHaveBeenCalledTimes(1);

    // Non-image file attachment does not trigger image warning
    rerender(
      <ImageCapabilityNotice
        attachments={[{ id: "2", kind: "file" }]}
        model={{ id: "antigravity-gpt-oss-120b", engine: "antigravity", supports_vision: false }}
      />,
    );
    expect(screen.queryByTestId("composer-image-capability-notice")).not.toBeInTheDocument();

    // Vision-capable Antigravity model hides warning
    rerender(
      <ImageCapabilityNotice
        attachments={[{ id: "1", kind: "image" }]}
        model={{ id: "antigravity-gemini-4-neon", engine: "antigravity", supports_vision: true }}
      />,
    );
    expect(screen.queryByTestId("composer-image-capability-notice")).not.toBeInTheDocument();

    // Vision-capable native model hides warning
    rerender(
      <ImageCapabilityNotice
        attachments={[{ id: "1", kind: "image" }]}
        model={{ id: "gpt-6.2-sol", engine: "codex", supports_vision: true }}
      />,
    );
    expect(screen.queryByTestId("composer-image-capability-notice")).not.toBeInTheDocument();
  });

  test("Composer mounts non-blocking notice on image upload for text-only model and still allows sending", async () => {
    const onSend = vi.fn();
    const onOpenModelPicker = vi.fn();
    const onUpload = vi.fn(async (file: File) => ({
      kind: "image" as const,
      url: `/api/file?name=${encodeURIComponent(file.name)}`,
      mimeType: file.type || "image/png",
      name: file.name,
      sizeBytes: file.size,
    }));

    const { container } = render(
      <ToastProvider>
        <Composer
          onSend={onSend}
          onUpload={onUpload}
          activeModel={{ id: "grok-build-fast", engine: "grok", supports_vision: false }}
          onOpenModelPicker={onOpenModelPicker}
        />
      </ToastProvider>,
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    const imgFile = new File([new Uint8Array([137, 80, 78, 71])], "diagram.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [imgFile] } });

    const notice = await screen.findByTestId("composer-image-capability-notice");
    expect(notice).toHaveTextContent(IMAGE_CAPABILITY_NOTICE_TEXT);

    fireEvent.click(screen.getByTestId("composer-image-capability-switch"));
    expect(onOpenModelPicker).toHaveBeenCalledTimes(1);

    // Non-blocking: user can still type and send
    const textarea = screen.getByRole("textbox", { name: "消息输入框" });
    fireEvent.change(textarea, { target: { value: "请分析这张图" } });
    await waitFor(() => expect(onUpload).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });
});
