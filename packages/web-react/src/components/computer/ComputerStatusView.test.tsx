import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentStatus, AuthSession } from "../../lib/types";
import {
  COMPUTER_SCENARIOS,
  ComputerStatusView,
  resolveComputerVisualState,
} from "./ComputerStatusView";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-computer-test",
    epoch: 1,
  }),
  getAccessGeneration: () => 1,
  subscribeAccessGeneration: () => () => {},
  beginIdentity: () => 1,
  commitToken: () => true,
  expire: () => true,
};

function okJson(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeWireStatus(containerStatus: string | null) {
  return {
    runtime_ready: true,
    ondemand: true,
    subscription: null,
    container: containerStatus
      ? {
          id: "cnt-1",
          subscription_id: null,
          docker_id: "abc123def456",
          docker_name: "oc-u1-sandbox",
          image: "openclaude/sandbox:v5.2",
          status: containerStatus,
          last_started_at: "2026-10-21T08:30:00.000Z",
          last_stopped_at: null,
          volume_gc_at: null,
          last_error: containerStatus === "error" ? "OOMKilled" : null,
        }
      : null,
  };
}

describe("resolveComputerVisualState", () => {
  const base: AgentStatus = {
    runtimeReady: true,
    ondemand: true,
    subscription: null,
    container: {
      id: "c1",
      subscriptionId: null,
      dockerId: null,
      dockerName: "box",
      image: "img:1",
      status: "running",
      lastStartedAt: null,
      lastStoppedAt: null,
      volumeGcAt: null,
      lastError: null,
    },
  };

  test("maps running / stopped / provisioning / error / unstarted states", () => {
    expect(resolveComputerVisualState(base)).toMatchObject({ state: "running", label: "运行中" });
    expect(
      resolveComputerVisualState({
        ...base,
        container: { ...base.container!, status: "stopped" },
      }),
    ).toMatchObject({ state: "sleeping", label: "休眠中" });
    expect(
      resolveComputerVisualState({
        ...base,
        container: { ...base.container!, status: "provisioning" },
      }),
    ).toMatchObject({ state: "starting", label: "启动中" });
    expect(
      resolveComputerVisualState({
        ...base,
        container: { ...base.container!, status: "error", lastError: "Disk full" },
      }),
    ).toMatchObject({ state: "error", label: "状态异常", detail: "Disk full" });
    expect(resolveComputerVisualState({ ...base, container: null })).toMatchObject({
      state: "stopped",
      label: "未启动",
    });
  });
});

describe("ComputerStatusView", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/agent/status") {
        return okJson(makeWireStatus("running"));
      }
      return okJson({ error: { message: "not found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test("loads real sandbox status, displays runtimes & persistent path, and refreshes state", async () => {
    let phase: "stopped" | "running" = "stopped";
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/agent/status") {
        return okJson(makeWireStatus(phase));
      }
      return okJson({ error: { message: "not found" } }, 404);
    });

    render(<ComputerStatusView auth={AUTH} />);

    const statusPill = await screen.findByTestId("computer-status-pill");
    expect(statusPill).toHaveTextContent("休眠中");
    expect(statusPill).toHaveAttribute("data-status", "sleeping");
    expect(screen.getByText("openclaude/sandbox:v5.2")).toBeInTheDocument();
    expect(screen.getAllByText("/home/agent/.openclaude/").length).toBeGreaterThanOrEqual(1);
    for (const tag of ["Node", "Python", "Playwright", "GNU Octave", "Pandoc"]) {
      expect(screen.getAllByText(tag).length).toBeGreaterThanOrEqual(1);
    }

    // Refresh transitions sleeping -> running
    phase = "running";
    fireEvent.click(screen.getByRole("button", { name: /刷新状态/ }));
    await waitFor(() => {
      expect(screen.getByTestId("computer-status-pill")).toHaveTextContent("运行中");
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("renders 6 scenario cards and invokes sites, automation, and chat prompt callbacks", async () => {
    const onOpenSites = vi.fn();
    const onOpenAutomation = vi.fn();
    const onStartChatWithPrompt = vi.fn();

    render(
      <ComputerStatusView
        auth={AUTH}
        onOpenSites={onOpenSites}
        onOpenAutomation={onOpenAutomation}
        onStartChatWithPrompt={onStartChatWithPrompt}
      />,
    );

    expect(await screen.findByTestId("computer-scenarios-grid")).toBeInTheDocument();
    expect(COMPUTER_SCENARIOS).toHaveLength(6);

    fireEvent.click(screen.getByTestId("computer-scenario-sites"));
    expect(onOpenSites).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("computer-scenario-automation"));
    expect(onOpenAutomation).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("computer-scenario-science"));
    expect(onStartChatWithPrompt).toHaveBeenLastCalledWith(expect.stringContaining("Python"));

    fireEvent.click(screen.getByTestId("computer-scenario-browser"));
    expect(onStartChatWithPrompt).toHaveBeenLastCalledWith(expect.stringContaining("浏览器"));

    fireEvent.click(screen.getByTestId("computer-scenario-office"));
    expect(onStartChatWithPrompt).toHaveBeenLastCalledWith(expect.stringContaining("文档"));

    fireEvent.click(screen.getByTestId("computer-scenario-engineering"));
    expect(onStartChatWithPrompt).toHaveBeenLastCalledWith(expect.stringContaining("代码工程"));
  });
});
