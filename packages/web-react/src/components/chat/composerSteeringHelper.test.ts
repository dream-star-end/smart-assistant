import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../Composer";
import { ComposerStatusStrip } from "./ComposerSteeringBars";
import * as steeringHelperModule from "./composerSteeringHelper";
import {
  availableSlashCommands,
  finiteAttachmentBytes,
  mediaKindOf,
} from "./composerSteeringHelper";

describe("composerSteeringHelper", () => {
  afterEach(() => {
    cleanup();
    sessionStorage.clear();
  });

  it("does not expose removed steering hint or interrupted recovery capsule APIs", () => {
    expect("COMPOSER_INFLIGHT_STEERING_HINT" in steeringHelperModule).toBe(false);
    expect("shouldShowInflightSteeringHint" in steeringHelperModule).toBe(false);
    expect("COMPOSER_RECOVER_INTERRUPTED_LABEL" in steeringHelperModule).toBe(false);
    expect("captureInterruptedComposerPrompt" in steeringHelperModule).toBe(false);
    expect("consumeInterruptedComposerPromptIntoDraft" in steeringHelperModule).toBe(false);
    expect("readComposerSteeringView" in steeringHelperModule).toBe(false);
    expect("recordComposerSubmittedPrompt" in steeringHelperModule).toBe(false);
    expect("shouldShowInterruptedRecoveryPill" in steeringHelperModule).toBe(false);

    const { container } = render(
      createElement(ComposerStatusStrip, {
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
    expect(screen.queryByTestId("composer-recover-interrupted-pill")).toBeNull();
    expect(screen.queryByTestId("composer-accept-prediction-touch")).toBeNull();
  });

  it("renders ComposerStatusStrip only when runtime notices are active", () => {
    const { rerender } = render(
      createElement(ComposerStatusStrip, {
        stopping: true,
        attachFailed: false,
        uploading: false,
        draftVolatile: false,
        valueLength: 0,
      }),
    );
    expect(screen.getByTestId("composer-status-strip")).toBeInTheDocument();
    expect(screen.getByTestId("composer-stopping-status")).toHaveTextContent("正在停止…");

    rerender(
      createElement(ComposerStatusStrip, {
        stopping: false,
        attachFailed: true,
        uploading: false,
        draftVolatile: true,
        valueLength: 2500,
      }),
    );
    expect(screen.getByTestId("composer-send-blocked-reason")).toHaveTextContent("有附件上传失败");
    expect(screen.getByTestId("composer-draft-volatile")).toHaveTextContent("草稿过长，刷新后不保留");
    expect(screen.getByText("2500 字")).toBeInTheDocument();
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

  it("keeps Composer status strip unmounted while busy and after manual Stop without rendering a recovery capsule", () => {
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

    expect(screen.queryByTestId("composer-recover-interrupted-pill")).toBeNull();
    expect(screen.queryByText("带入上轮未完要求")).toBeNull();
    expect(screen.queryByTestId("composer-status-strip")).toBeNull();
  });

  it("provides pure slash command and attachment helpers", () => {
    expect(finiteAttachmentBytes(1024)).toBe(1024);
    expect(finiteAttachmentBytes(-5)).toBe(0);
    expect(finiteAttachmentBytes(Number.NaN)).toBe(0);
    expect(mediaKindOf("image/png")).toBe("image");
    expect(mediaKindOf("audio/webm")).toBe("audio");
    expect(mediaKindOf("video/mp4")).toBe("video");
    expect(mediaKindOf("application/pdf")).toBe("file");

    const defaultCmds = availableSlashCommands({
      hasQuickAsk: true,
      swarmSupported: true,
      hasCompact: true,
      hasContextHealth: true,
      hasCollab: true,
      hasPersistent: true,
      developerMode: false,
    });
    expect(defaultCmds.map((c) => c.cmd)).toEqual([
      "/ask",
      "/advisor",
      "/team",
      "/solo",
      "/swarm",
    ]);
    expect(defaultCmds[0]?.title).toBe("快问小窗");
    expect(defaultCmds[0]?.aliases).toContain("/btw");
    expect(defaultCmds.map((c) => c.cmd)).not.toContain("/btw");
    expect(defaultCmds.map((c) => c.cmd)).not.toContain("/compact");
    expect(defaultCmds.map((c) => c.cmd)).not.toContain("/context");
    expect(defaultCmds.map((c) => c.cmd)).not.toContain("/persistent");

    const devCmds = availableSlashCommands({
      hasQuickAsk: true,
      swarmSupported: true,
      hasCompact: true,
      hasContextHealth: true,
      hasCollab: true,
      hasPersistent: true,
      developerMode: true,
    }).map((c) => c.cmd);
    expect(devCmds).toEqual([
      "/ask",
      "/advisor",
      "/team",
      "/solo",
      "/swarm",
      "/compact",
      "/context",
      "/persistent",
    ]);
    expect(devCmds).not.toContain("/swarm-playbook");
    expect(steeringHelperModule.parseCollabSlashCommand("/advisor")).toEqual({
      mode: "advisor",
      restText: "",
    });
    expect(steeringHelperModule.parseCollabSlashCommand("/team 评审架构方案")).toEqual({
      mode: "team",
      restText: "评审架构方案",
    });
    expect(steeringHelperModule.parseCollabSlashCommand("/solo   直接实现  ")).toEqual({
      mode: "solo",
      restText: "直接实现",
    });
    expect(steeringHelperModule.parseCollabSlashCommand("/swarm 任务")).toBeNull();

    const draft = "/swarm-playbook scientific-deep-audit [请填写待深审论文/代码路径]\n角色编排：@coordinator";
    const range = steeringHelperModule.findPlaybookPlaceholderRange(draft);
    expect(range).not.toBeNull();
    expect(draft.slice(range![0], range![1])).toBe("[请填写待深审论文/代码路径]");
  });
});
