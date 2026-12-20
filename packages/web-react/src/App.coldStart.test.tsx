import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "./App";
import * as views from "./appLazyViews";
import { setAuthHint } from "./lib/authHint";
import { loadBeforeAll } from "./test/moduleLoad";

loadBeforeAll(() => Promise.all([
  import("./AuthenticatedWorkspace"),
  import("./components/chat/AppChatLiveTimeline"),
  import("./components/AppDialogs"),
]));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

function deferredResponse() {
  let deliver!: (value: Response) => void;
  const response = new Promise<Response>((resolve) => { deliver = resolve; });
  return { request: vi.fn(() => response), deliver };
}

test.each(["deep link", "auto select", "history failure", "list failure"])(
  "cold chat: only schedule idle centers after the foreground request settles (%s)",
  async (scenario) => {
    const row = { id: "webhist01", agentId: "main", title: "历史会话", createdAt: 1, lastAt: 2, updatedAt: 2, messageCount: 1, pinned: false };
    const list = deferredResponse();
    const detail = deferredResponse();
    const prefetch = vi.spyOn(views, "prefetchLazyCentersOnIdle").mockReturnValue(() => {});
    window.history.replaceState({}, "", scenario === "auto select" ? "/" : "/s/webhist01");
    setAuthHint();
    vi.stubGlobal("fetch", async (url: string) => {
      switch (new URL(url, location.origin).pathname) {
        case "/api/auth/refresh": return Response.json({ access_token: "tok", access_exp: 1234, remember: true });
        case "/api/me": return Response.json({ user: { id: "u1", email: "a@b.com", role: "user", credits: "300" } });
        case "/api/agent/status": return Response.json({ runtime_ready: true, subscription: { status: "active" }, container: { status: "running" } });
        case "/api/public/models": return Response.json({ models: [{ id: "glm-5.2", display_name: "GLM-5.2" }] });
        case "/api/sessions/list": return list.request();
        case "/api/sessions/webhist01": return detail.request();
        default: return Response.json({});
      }
    });

    render(<App />);
    await waitFor(() => expect(list.request).toHaveBeenCalled());
    expect(prefetch).not.toHaveBeenCalled();
    const failure = Response.json({ error: { code: "VALIDATION", message: "读取失败" } }, { status: 400 });
    await act(async () => {
      list.deliver(scenario === "list failure" ? failure : Response.json({ sessions: [row] }));
    });
    if (scenario !== "list failure") {
      await waitFor(() => expect(detail.request).toHaveBeenCalledTimes(1));
      expect(prefetch).not.toHaveBeenCalled();
      await act(async () => {
        detail.deliver(scenario === "history failure" ? failure : Response.json({ ...row, messages: [] }));
      });
    } else {
      expect(detail.request).not.toHaveBeenCalled();
    }
    await waitFor(() => expect(prefetch).toHaveBeenCalledTimes(1));
  },
);
