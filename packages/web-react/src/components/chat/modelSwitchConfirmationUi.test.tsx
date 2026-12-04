import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { retryModelSwitchConfirmationAction } from "../../hooks/retryModelSwitchConfirmationAction";
import type { ChatMessage } from "../../lib/chat/model";
import {
  MODEL_SWITCH_CONFIRMATION_CTA_LABEL,
  recoverySkippedNotice,
} from "../../lib/chat/recoveryNotices";
import { MessageList } from "../MessageRenderer";
import { UserCard } from "./cards";
import { projectTimelineMessages } from "./timelineProjection";
import { TurnStatusCard } from "./TurnErrorNotice";

afterEach(() => {
  cleanup();
});

function mk(role: ChatMessage["role"], overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `${role}-${Math.random().toString(36).slice(2, 8)}`,
    role,
    text: role === "user" ? "请继续排查这个问题" : "",
    ts: Date.now(),
    ...overrides,
  };
}

describe("MODEL_SWITCH_CONFIRMATION_REQUIRED UI & action flows", () => {
  test("blue transientNotice banner renders clickable retry-and-confirm CTA and forwards sourceClientMessageId", () => {
    const onRetryModelSwitchConfirmation = vi.fn();
    const user = mk("user", { id: "u-banner-1", status: "sent" });
    render(
      <MessageList
        messages={[user]}
        sending={false}
        transientNotice={{
          text: recoverySkippedNotice("MODEL_SWITCH_CONFIRMATION_REQUIRED"),
          ts: Date.now(),
          reason: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
          sourceClientMessageId: "u-banner-1",
        }}
        cb={{ onRetryModelSwitchConfirmation }}
        onRespondPermission={() => {}}
      />,
    );

    const banner = screen.getByTestId("transient-notice-banner");
    expect(banner).toHaveTextContent("请点击重试并确认费用后继续");
    const btn = screen.getByTestId("transient-notice-retry-btn");
    expect(btn).toHaveTextContent(MODEL_SWITCH_CONFIRMATION_CTA_LABEL);
    fireEvent.click(btn);
    expect(onRetryModelSwitchConfirmation).toHaveBeenCalledTimes(1);
    expect(onRetryModelSwitchConfirmation).toHaveBeenCalledWith({
      sourceClientMessageId: "u-banner-1",
    });
  });

  test("non-model-switch transientNotice does not render the fee confirmation CTA", () => {
    const onRetryModelSwitchConfirmation = vi.fn();
    render(
      <MessageList
        messages={[mk("user", { id: "u-reconnect" })]}
        sending={false}
        transientNotice={{ text: "重连中，正在同步进度…", ts: Date.now() }}
        cb={{ onRetryModelSwitchConfirmation }}
        onRespondPermission={() => {}}
      />,
    );

    expect(screen.getByTestId("transient-notice-banner")).toHaveTextContent("重连中，正在同步进度…");
    expect(screen.queryByTestId("transient-notice-retry-btn")).toBeNull();
  });

  test("AssistantCard with direct MODEL_SWITCH_CONFIRMATION_REQUIRED error renders friendly copy and confirm-retry CTA", async () => {
    const onRetryModelSwitchConfirmation = vi.fn();
    const user = mk("user", { id: "u-direct-1", status: "error" });
    const err = mk("assistant", {
      id: "a-direct-1",
      _clientMessageId: "u-direct-1",
      _errorCode: "model_switch_confirmation_required",
    });

    render(
      <MessageList
        messages={[user, err]}
        sending={false}
        cb={{ onRetryModelSwitchConfirmation }}
        onRespondPermission={() => {}}
      />,
    );

    expect(await screen.findByText("需要确认模型切换费用")).toBeInTheDocument();
    const btn = await screen.findByRole("button", { name: MODEL_SWITCH_CONFIRMATION_CTA_LABEL });
    fireEvent.click(btn);
    expect(onRetryModelSwitchConfirmation).toHaveBeenCalledWith({
      message: err,
      sourceClientMessageId: "u-direct-1",
    });
  });

  test("silent AssistantCard with recoverySkipped MODEL_SWITCH_CONFIRMATION_REQUIRED renders confirm-retry CTA", async () => {
    const onRetryModelSwitchConfirmation = vi.fn();
    const user = mk("user", { id: "u-silent-1", status: "error" });
    const err = mk("assistant", {
      id: "a-silent-1",
      _clientMessageId: "u-silent-1",
      _errorCode: "service_restart",
      _errorCardSnapshot: { disposition: "silent" },
      _recoverySkippedNotice: recoverySkippedNotice("MODEL_SWITCH_CONFIRMATION_REQUIRED"),
      _recoverySkippedReason: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
    });

    render(
      <MessageList
        messages={[user, err]}
        sending={false}
        cb={{ onRetryModelSwitchConfirmation }}
        onRespondPermission={() => {}}
      />,
    );

    const btn = await screen.findByRole("button", { name: MODEL_SWITCH_CONFIRMATION_CTA_LABEL });
    fireEvent.click(btn);
    expect(onRetryModelSwitchConfirmation).toHaveBeenCalledWith({
      message: err,
      sourceClientMessageId: "u-silent-1",
    });
  });

  test("TurnStatusCard with recoverySkipped MODEL_SWITCH_CONFIRMATION_REQUIRED shows notice and confirm-retry CTA", () => {
    const onRetryModelSwitchConfirmation = vi.fn();
    const statusRow = mk("system", {
      id: "status-ms-1",
      _turnStatusRecord: true,
      _errorCode: "engine_error",
      _clientMessageId: "u-status-1",
      _recoverySkippedNotice: recoverySkippedNotice("MODEL_SWITCH_CONFIRMATION_REQUIRED"),
      _recoverySkippedReason: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
    });

    render(
      <TurnStatusCard
        msg={statusRow}
        currentTurn={true}
        cb={{ onRetryModelSwitchConfirmation }}
      />,
    );

    expect(screen.getByTestId("recovery-skipped-notice")).toHaveTextContent("费用需要确认");
    const btn = screen.getByRole("button", { name: MODEL_SWITCH_CONFIRMATION_CTA_LABEL });
    fireEvent.click(btn);
    expect(onRetryModelSwitchConfirmation).toHaveBeenCalledWith({
      message: statusRow,
      sourceClientMessageId: "u-status-1",
    });
  });

  test("UserCard refused with MODEL_SWITCH_CONFIRMATION_REQUIRED renders confirm-retry CTA", () => {
    const onRetryModelSwitchConfirmation = vi.fn();
    const user = mk("user", {
      id: "u-refused-1",
      status: "error",
      _errorCode: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
    });

    render(<UserCard msg={user} cb={{ onRetryModelSwitchConfirmation }} />);

    const btn = screen.getByRole("button", { name: MODEL_SWITCH_CONFIRMATION_CTA_LABEL });
    fireEvent.click(btn);
    expect(onRetryModelSwitchConfirmation).toHaveBeenCalledWith({
      message: user,
      sourceClientMessageId: "u-refused-1",
    });
  });

  test("retryModelSwitchConfirmationAction routes direct refusal to retrySend, skipped recovery to continueInterrupted, and notice-only to sock.send", async () => {
    // 1. Pre-admission / direct user refusal -> retrySend
    const refusedUser = mk("user", {
      id: "u-refused",
      status: "error",
      _errorCode: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
      _routing: { model: "gpt-6-astra", teamMode: false, effortLevel: null },
    });
    const retrySend = vi.fn(async () => {});
    const continueInterrupted = vi.fn(async () => {});
    const send = vi.fn(async () => true);
    const sockSend = vi.fn(async () => true);
    const sockRef = {
      current: {
        getMessages: () => [refusedUser],
        getSession: () => ({ _selectedModelId: "gpt-6-astra" }),
        send: sockSend,
      },
    } as never;

    await retryModelSwitchConfirmationAction({
      activeId: "s1",
      demo: false,
      sockRef,
      send,
      agentId: "main",
      target: { sourceClientMessageId: "u-refused" },
      retrySend,
      continueInterrupted,
      loadExactOrToast: async (m) => m,
    });
    expect(retrySend).toHaveBeenCalledWith(refusedUser);
    expect(continueInterrupted).not.toHaveBeenCalled();

    // 2. Interrupted turn with recovery-skipped error row -> continueInterrupted
    const interruptedUser = mk("user", {
      id: "u-int",
      status: "sent",
      _routing: { model: "claude-opus-4-6", teamMode: false, effortLevel: null },
    });
    const interruptedErr = mk("assistant", {
      id: "a-int",
      _clientMessageId: "u-int",
      _errorCode: "engine_error",
      _recoverySkippedReason: "MODEL_SWITCH_CONFIRMATION_REQUIRED",
    });
    retrySend.mockClear();
    await retryModelSwitchConfirmationAction({
      activeId: "s1",
      demo: false,
      sockRef: {
        current: {
          getMessages: () => [interruptedUser, interruptedErr],
          getSession: () => ({ _selectedModelId: "gpt-6-astra" }),
          send: sockSend,
        },
      } as never,
      send,
      agentId: "main",
      target: { sourceClientMessageId: "u-int" },
      retrySend,
      continueInterrupted,
      loadExactOrToast: async (m) => m,
    });
    expect(continueInterrupted).toHaveBeenCalledWith(interruptedErr);

    // 3. Transient-notice-only fallback (no error row in rows) -> sock.send with selectedModel
    sockSend.mockClear();
    await retryModelSwitchConfirmationAction({
      activeId: "s1",
      demo: false,
      sockRef: {
        current: {
          getMessages: () => [interruptedUser],
          getSession: () => ({ _selectedModelId: "gpt-6-astra" }),
          send: sockSend,
        },
      } as never,
      send,
      agentId: "main",
      target: { sourceClientMessageId: "u-int" },
      retrySend,
      continueInterrupted,
      loadExactOrToast: async (m) => m,
    });
    expect(sockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        sessId: "s1",
        model: "gpt-6-astra",
        displayText: "继续",
      }),
    );
  });

  test("projectTimelineMessages filters out invisible zero-height silent error rows while keeping visible skipped-notice rows", () => {
    const user = mk("user", { id: "u-proj-1", status: "sent" });
    const emptySilent = mk("assistant", {
      id: "a-silent-empty",
      text: "",
      _clientMessageId: "u-proj-1",
      _errorCode: "service_restart",
      _errorCardSnapshot: { disposition: "silent" },
    });
    const hiddenFallback = mk("assistant", {
      id: "a-hidden-fallback",
      text: "unpublished",
      _hideUnpublishedFallback: true,
    });
    const silentWithNotice = mk("assistant", {
      id: "a-silent-notice",
      text: "",
      _clientMessageId: "u-proj-1",
      _errorCode: "service_restart",
      _errorCardSnapshot: { disposition: "silent" },
      _recoverySkippedNotice: recoverySkippedNotice("MODEL_SWITCH_CONFIRMATION_REQUIRED"),
    });
    const silentWithCharge = mk("assistant", {
      id: "a-silent-charge",
      text: "",
      _clientMessageId: "u-proj-1",
      _errorCode: "service_restart",
      _errorCardSnapshot: { disposition: "silent" },
      usage: { costCredits: "5", traceId: "t-1" },
    });

    const projection = projectTimelineMessages(
      [user, emptySilent, hiddenFallback, silentWithNotice, silentWithCharge],
      "s-proj",
    );
    const ids = projection.renderableMessages.map((m) => m.id);
    expect(ids).toContain("u-proj-1");
    expect(ids).not.toContain("a-silent-empty");
    expect(ids).not.toContain("a-hidden-fallback");
    expect(ids).toContain("a-silent-notice");
    expect(ids).toContain("a-silent-charge");
  });
});
