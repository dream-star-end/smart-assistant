import { beforeEach, describe, expect, it } from "vitest";
import {
  COMPOSER_INFLIGHT_STEERING_HINT,
  COMPOSER_RECOVER_INTERRUPTED_LABEL,
  availableSlashCommands,
  captureInterruptedComposerPrompt,
  consumeInterruptedComposerPromptIntoDraft,
  dismissInterruptedComposerPrompt,
  finiteAttachmentBytes,
  mediaKindOf,
  mergeInterruptedPromptIntoDraft,
  peekInterruptedComposerPrompt,
  recordComposerSubmittedPrompt,
  resetComposerSteeringStateForTests,
  shouldShowInflightSteeringHint,
  shouldShowInterruptedRecoveryPill,
} from "./composerSteeringHelper";

describe("composerSteeringHelper", () => {
  beforeEach(() => {
    resetComposerSteeringStateForTests();
  });

  it("displays in-flight steering hint only while turn is actively running and not stopping", () => {
    expect(COMPOSER_INFLIGHT_STEERING_HINT).toBe(
      "运行中可直接输入补充要求自动排队接续，无需点停止",
    );
    expect(shouldShowInflightSteeringHint({ busy: true, stopping: false, disabled: false })).toBe(
      true,
    );
    expect(shouldShowInflightSteeringHint({ busy: false, stopping: false, disabled: false })).toBe(
      false,
    );
    expect(shouldShowInflightSteeringHint({ busy: true, stopping: true, disabled: false })).toBe(
      false,
    );
    expect(shouldShowInflightSteeringHint({ busy: true, stopping: false, disabled: true })).toBe(
      false,
    );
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
    expect(cmds).toEqual(["/compact", "/context", "/btw", "/ask", "/swarm"]);
  });
});
