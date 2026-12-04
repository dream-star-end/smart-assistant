import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../Composer";
import { ComposerStatusStrip } from "./ComposerSteeringBars";
import * as steeringHelperModule from "./composerSteeringHelper";
import {
  COMPOSER_RECOVER_INTERRUPTED_LABEL,
  availableSlashCommands,
  captureInterruptedComposerPrompt,
  consumeInterruptedComposerPromptIntoDraft,
  dismissInterruptedComposerPrompt,
  finiteAttachmentBytes,
  mediaKindOf,
  mergeInterruptedPromptIntoDraft,
  peekInterruptedComposerPrompt,
  readComposerSteeringView,
  recordComposerSubmittedPrompt,
  resetComposerSteeringStateForTests,
  shouldShowInterruptedRecoveryPill,
} from "./composerSteeringHelper";

describe("composerSteeringHelper", () => {
  beforeEach(() => {
    resetComposerSteeringStateForTests();
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
  });

  it("does not expose in-flight steering hint or render an empty status strip while turn is running", () => {
    expect("COMPOSER_INFLIGHT_STEERING_HINT" in steeringHelperModule).toBe(false);
    expect("shouldShowInflightSteeringHint" in steeringHelperModule).toBe(false);

    const view = readComposerSteeringView({
      draftKey: "sess-running",
      busy: true,
      stopping: false,
      disabled: false,
    });
    expect(view).toEqual({
      interruptedPrompt: null,
      showInterruptedPill: false,
    });
    expect("showSteeringHint" in view).toBe(false);

    const { container } = render(
      createElement(ComposerStatusStrip, {
        steering: view,
        onRecoverInterrupted: () => {},
        stopping: false,
        attachFailed: false,
        uploading: false,
        draftVolatile: false,
        valueLength: 0,
      }),
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("composer-status-strip")).toBeNull();
    expect(screen.queryByTestId("composer-inflight-steering-hint")).toBeNull();
    expect(screen.queryByTestId("composer-accept-prediction-touch")).toBeNull();
  });

  it("does not render touch 填入建议 button when prediction is present on coarse pointer", () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(pointer: coarse)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    try {
      render(
        createElement(Composer, {
          draftKey: "sess-touch-prediction",
          busy: false,
          stopping: false,
          onSend: () => {},
          prediction: {
            next: { text: "帮我看下移动端抽屉里的滑块宽度是否够宽", source: "agent" },
            candidates: [],
          },
        }),
      );
      expect(screen.queryByTestId("composer-accept-prediction-touch")).toBeNull();
      expect(screen.queryByText("填入建议")).toBeNull();
      expect(screen.queryByTestId("composer-status-strip")).toBeNull();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("keeps Composer status strip unmounted while busy without notices and preserves Stop recovery capsule", () => {
    const onStop = vi.fn();
    const { rerender } = render(
      createElement(Composer, {
        draftKey: "sess-stop-ui",
        busy: true,
        stopping: false,
        onSend: () => {},
        onStop,
        lastUserText: "帮我重构登录鉴权模块",
      }),
    );

    expect(screen.queryByTestId("composer-status-strip")).toBeNull();
    expect(screen.queryByTestId("composer-inflight-steering-hint")).toBeNull();
    expect(screen.queryByTestId("composer-recover-interrupted-pill")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(onStop).toHaveBeenCalledTimes(1);

    rerender(
      createElement(Composer, {
        draftKey: "sess-stop-ui",
        busy: false,
        stopping: false,
        onSend: () => {},
        onStop,
        lastUserText: "帮我重构登录鉴权模块",
      }),
    );

    const strip = screen.getByTestId("composer-status-strip");
    const pill = screen.getByTestId("composer-recover-interrupted-pill");
    expect(strip).toContainElement(pill);
    expect(pill).toHaveTextContent(COMPOSER_RECOVER_INTERRUPTED_LABEL);

    fireEvent.click(pill);
    expect(screen.getByLabelText("消息输入框")).toHaveValue("帮我重构登录鉴权模块");
    expect(screen.queryByTestId("composer-recover-interrupted-pill")).toBeNull();
    expect(screen.queryByTestId("composer-status-strip")).toBeNull();
  });

  it("captures interrupted prompt on Stop per session and merges cleanly into draft", () => {
    recordComposerSubmittedPrompt("sess-a", "帮我重构登录鉴权模块并补齐单测");
    recordComposerSubmittedPrompt("sess-b", "排查数据库慢查询");

    // Natural turn completion without Stop never exposes recovery pill
    expect(peekInterruptedComposerPrompt("sess-a")).toBeNull();
    expect(
      shouldShowInterruptedRecoveryPill({
        busy: false,
        stopping: false,
        disabled: false,
        interruptedPrompt: peekInterruptedComposerPrompt("sess-a"),
      }),
    ).toBe(false);

    // User clicks Stop on sess-a
    const captured = captureInterruptedComposerPrompt("sess-a");
    expect(captured).toBe("帮我重构登录鉴权模块并补齐单测");
    expect(COMPOSER_RECOVER_INTERRUPTED_LABEL).toBe("带入上轮未完要求");
    expect(peekInterruptedComposerPrompt("sess-b")).toBeNull();

    // Pill shows immediately while stopping and after busy clears
    expect(
      shouldShowInterruptedRecoveryPill({
        busy: true,
        stopping: true,
        disabled: false,
        interruptedPrompt: peekInterruptedComposerPrompt("sess-a"),
      }),
    ).toBe(true);
    expect(
      shouldShowInterruptedRecoveryPill({
        busy: false,
        stopping: false,
        disabled: false,
        interruptedPrompt: peekInterruptedComposerPrompt("sess-a"),
      }),
    ).toBe(true);

    // Clicking capsule merges interrupted requirement with user's new follow-up draft
    const merged = consumeInterruptedComposerPromptIntoDraft(
      "sess-a",
      "顺便把 OAuth 回调容错也加上",
    );
    expect(merged.consumed).toBe("帮我重构登录鉴权模块并补齐单测");
    expect(merged.mergedDraft).toBe(
      "帮我重构登录鉴权模块并补齐单测\n\n顺便把 OAuth 回调容错也加上",
    );
    expect(peekInterruptedComposerPrompt("sess-a")).toBeNull();
  });

  it("falls back to timeline lastUserText on mid-turn reload and avoids duplicate merges", () => {
    const captured = captureInterruptedComposerPrompt(
      "sess-reload",
      "  生成一份 Q4 财务分析报告  ",
    );
    expect(captured).toBe("生成一份 Q4 财务分析报告");

    expect(mergeInterruptedPromptIntoDraft("", captured!)).toBe("生成一份 Q4 财务分析报告");
    expect(
      mergeInterruptedPromptIntoDraft(
        "生成一份 Q4 财务分析报告，重点对比毛利率",
        captured!,
      ),
    ).toBe("生成一份 Q4 财务分析报告，重点对比毛利率");

    dismissInterruptedComposerPrompt("sess-reload");
    expect(peekInterruptedComposerPrompt("sess-reload")).toBeNull();
  });

  it("retains queued follow-up supplements if Stop is clicked afterwards", () => {
    recordComposerSubmittedPrompt("sess-q", "搭建全栈博客站点");
    recordComposerSubmittedPrompt("sess-q", "配色改成深色极简风", { queuedWhileBusy: true });

    const captured = captureInterruptedComposerPrompt("sess-q");
    expect(captured).toBe("搭建全栈博客站点\n配色改成深色极简风");

    // Submitting a brand-new turn clears prior interrupted state
    recordComposerSubmittedPrompt("sess-q", "全新的下一轮任务");
    expect(peekInterruptedComposerPrompt("sess-q")).toBeNull();
  });

  it("provides pure slash command and attachment helpers", () => {
    expect(finiteAttachmentBytes(1024)).toBe(1024);
    expect(finiteAttachmentBytes(-5)).toBe(0);
    expect(finiteAttachmentBytes(Number.NaN)).toBe(0);
    expect(mediaKindOf("image/png")).toBe("image");
    expect(mediaKindOf("audio/webm")).toBe("audio");
    expect(mediaKindOf("video/mp4")).toBe("video");
    expect(mediaKindOf("application/pdf")).toBe("file");

    const cmds = availableSlashCommands({
      hasQuickAsk: true,
      swarmSupported: true,
      hasCompact: true,
      hasContextHealth: true,
    }).map((c) => c.cmd);
    expect(cmds).toEqual(["/compact", "/context", "/btw", "/ask", "/swarm", "/swarm-playbook"]);

    const draft = "/swarm-playbook scientific-deep-audit [请填写待深审论文/代码路径]\n角色编排：@coordinator";
    const range = steeringHelperModule.findPlaybookPlaceholderRange(draft);
    expect(range).not.toBeNull();
    expect(draft.slice(range![0], range![1])).toBe("[请填写待深审论文/代码路径]");
  });
});
