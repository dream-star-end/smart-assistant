import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatLiveContext, type ChatLiveSource } from "../../hooks/chatLiveContext";
import { AppModePreviewRail } from "../../components/composer/AppModePreviewRail";
import * as appDeviceRequests from "../../components/composer/appDeviceRequests";
import { DEFAULT_MAX_COMPLETED, DeferredPayloadQueue } from "./deferredPayloadQueue";
import type { ChatMessage } from "./model";

const { post, auth } = vi.hoisted(() => ({
  post: vi.fn(),
  auth: { snapshot: () => ({ epoch: 1 }) },
}));
vi.mock("../../hooks/useProjectScope", () => ({ useOptionalAuth: () => auth }));
vi.mock("../../lib/api/http", () => ({
  fetchAuthenticatedJson: post,
  fetchAuthenticated: vi.fn(),
}));

afterEach(() => {
  cleanup();
  post.mockReset();
  appDeviceRequests.resetDevicePreviewStoreForTests();
  vi.restoreAllMocks();
});

describe("P0 Web perf & stability guards (W6)", () => {
  it("DeferredPayloadQueue evicts oldest completed entries FIFO at maxCompleted cap", async () => {
    expect(DEFAULT_MAX_COMPLETED).toBe(500);
    const queue = new DeferredPayloadQueue<string>(2, 3);
    for (const k of ["k1", "k2", "k3"]) {
      await expect(queue.request(k, async () => `v-${k}`)).resolves.toBe(`v-${k}`);
    }
    expect(queue.peek("k1")).toBe("v-k1");
    expect(queue.peek("k2")).toBe("v-k2");
    expect(queue.peek("k3")).toBe("v-k3");

    // Adding a 4th item evicts oldest ("k1") while keeping k2/k3/k4 resident.
    await expect(queue.request("k4", async () => "v-k4")).resolves.toBe("v-k4");
    expect(queue.peek("k1")).toBeNull();
    expect(queue.peek("k2")).toBe("v-k2");
    expect(queue.peek("k3")).toBe("v-k3");
    expect(queue.peek("k4")).toBe("v-k4");

    // Evicted key can be fetched again cleanly and evicts the next oldest ("k2").
    const refetch = vi.fn(async () => "v-k1-fresh");
    await expect(queue.request("k1", refetch)).resolves.toBe("v-k1-fresh");
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(queue.peek("k2")).toBeNull();
    expect(queue.peek("k1")).toBe("v-k1-fresh");
  });

  it("AppModePreviewRail skips deviceRequests scan during normal streaming deltas and still opens on split receipt", async () => {
    post.mockResolvedValue({ available: false, setup: "缺少 KVM" });
    const scanSpy = vi.spyOn(appDeviceRequests, "deviceRequests");

    let rows: ChatMessage[] = [
      { id: "u0", role: "user", text: "写一段普通回答", ts: Date.now() - 10 },
    ];
    let streamingAssistant: ChatMessage | undefined;
    let liveVersion = 0;
    const listeners = new Set<() => void>();
    const emit = () => {
      liveVersion += 1;
      for (const listener of listeners) listener();
    };

    const source = {
      subscribeLive: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getLiveVersion: () => liveVersion,
      getMessages: () => rows,
      getSession: () => ({ _streamingAssistant: streamingAssistant }),
      getTransientNotice: () => null,
    } as unknown as ChatLiveSource;

    render(
      createElement(
        ChatLiveContext.Provider,
        { value: { source, activeId: "sess-perf", demo: false } },
        createElement(AppModePreviewRail),
      ),
    );
    expect(scanSpy).not.toHaveBeenCalled();

    // Stream thinking + in-flight tool + 40 normal assistant delta frames: zero deviceRequests calls.
    const afterMountTs = Date.now() + 100;
    const thinking: ChatMessage = { id: "th1", role: "thinking", text: "思考中", ts: afterMountTs + 1 };
    rows = [...rows, thinking];
    act(emit);
    for (let i = 0; i < 10; i += 1) {
      thinking.text += ` 步骤${i}`;
      act(emit);
    }

    const tool: ChatMessage = {
      id: "t1",
      role: "tool",
      text: "Read",
      toolName: "Read",
      _completed: false,
      error: false,
      ts: afterMountTs + 2,
    };
    rows = [...rows, tool];
    act(emit);
    tool.output = "ordinary file output";
    tool._completed = true;
    act(emit);

    const assistant: ChatMessage = {
      id: "a1",
      role: "assistant",
      text: "普通回复开始",
      ts: afterMountTs + 3,
    };
    streamingAssistant = assistant;
    rows = [...rows, assistant];
    act(emit);
    for (let i = 0; i < 40; i += 1) {
      assistant.text += ` 增量内容${i}`;
      act(emit);
    }

    expect(scanSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("composer-app-preview-rail")).toBeNull();

    // Now simulate a real preview receipt arriving split across chunks in a fresh turn.
    const digest = "c".repeat(64);
    const previewMsg: ChatMessage = {
      id: "a2",
      role: "assistant",
      text: "构建完成\n【设备",
      ts: afterMountTs + 20,
    };
    streamingAssistant = previewMsg;
    rows = [...rows, previewMsg];
    act(emit);
    previewMsg.text += `预览：鸿蒙#${digest}】\n已就绪`;
    act(emit);
    streamingAssistant = undefined;
    act(emit);

    expect(scanSpy).toHaveBeenCalled();
    expect(
      await screen.findByRole("complementary", { name: "应用开发右侧预览工作台" }),
    ).toBeVisible();
  });
});
