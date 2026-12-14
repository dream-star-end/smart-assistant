import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { LiveBrowserState } from "../../lib/liveBrowserApi";
import type { AuthSession } from "../../lib/types";
import { ChatInteractionContext } from "../tool/context";
import { latestBrowserLink } from "./browserIntent";
import { LiveBrowserStage } from "./LiveBrowserStage";

const fetchState = vi.fn();
const action = vi.fn();
vi.mock("../../lib/liveBrowserApi", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/liveBrowserApi")>(),
  fetchLiveBrowserState: (...args: unknown[]) => fetchState(...args),
  sendLiveBrowserAction: (...args: unknown[]) => action(...args),
  requestLiveBrowserStreamTicket: async () => { throw new Error("HTTP fixture"); },
}));

const auth = {} as AuthSession;
const held: LiveBrowserState = {
  available: true, active: true, url: "https://example.org/page", humanTakeover: true,
  imageBase64: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", mimeType: "image/jpeg",
};
const sendUserText = vi.fn();
const draft = vi.fn();
function stage(sessionId: string) {
  return <ChatInteractionContext.Provider value={{ sendUserText, sessionId }}>
    <LiveBrowserStage agentId="main" auth={auth} suggestedUrl="https://example.org/abs/1" onHandBackToComposer={draft} />
  </ChatInteractionContext.Provider>;
}

beforeEach(() => {
  fetchState.mockReset().mockResolvedValue(held);
  action.mockReset();
  sendUserText.mockReset().mockResolvedValue(true);
  draft.mockReset();
});
afterEach(cleanup);

describe("browser assistance", () => {
  test("suggests only explicit complete user links, never tool output, auth links or prior tasks", () => {
    const user = { id: "1", ts: 1, role: "user" as const, text: "查看 https://example.org/news。" };
    expect(latestBrowserLink([user, { ...user, role: "tool", text: "https://bad.example" }])).toBe("https://example.org/news");
    for (const text of ["其他任务", "https://example.org/?to%6ben=private", "https://user:pw@example.org/",
      "https://example.org/#access_token=private", "https://example.org/?code=private"]) {
      expect(latestBrowserLink([user, { ...user, text }])).toBeUndefined();
    }
    expect(latestBrowserLink([{ ...user, _userPayloadDeferred: true }])).toBeUndefined();
  });

  test("AI-first idle action dispatches once without opening locally; declined requests become drafts", async () => {
    fetchState.mockResolvedValue({ available: true, active: false });
    sendUserText.mockResolvedValue(false);
    render(stage("ai-first"));
    const ask = await screen.findByTestId("live-browser-ask-agent-btn");
    expect(screen.getByTestId("live-browser-launch-input")).toHaveValue("");
    fireEvent.click(ask);
    await waitFor(() => expect(draft).toHaveBeenCalledWith(expect.stringContaining("https://example.org/abs/1")));
    fireEvent.change(screen.getByTestId("live-browser-launch-input"), { target: { value: "https://site.org/?access_token=private" } });
    fireEvent.click(ask);
    expect(await screen.findByTestId("live-browser-error")).toHaveTextContent("登录凭据");
    expect(sendUserText).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  });

  test("understands a task without a URL, never navigates to the words or shares a signed link", async () => {
    fetchState.mockResolvedValue({ available: true, active: false });
    render(stage("instruction"));
    const input = await screen.findByTestId("live-browser-launch-input");
    const ask = screen.getByTestId("live-browser-ask-agent-btn");
    fireEvent.change(input, { target: { value: "请看 https://example.org/?secret=private" } });
    fireEvent.click(ask);
    expect(sendUserText).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "对比两个方案并附上来源" } });
    expect(ask).toHaveTextContent("交给助手");
    expect(ask).toHaveAccessibleName("交给助手处理");
    expect(screen.queryByTestId("live-browser-suggested-open")).toBeNull();
    await act(async () => { fireEvent.click(ask); });
    expect(sendUserText).toHaveBeenCalledWith("请用云端浏览器处理：对比两个方案并附上来源");
    expect(action).not.toHaveBeenCalled();
  });

  test("a typed URL replaces the conversation link, and direct open never sends it to chat", async () => {
    fetchState.mockResolvedValue({ available: true, active: false });
    action.mockResolvedValue(held);
    render(stage("manual-open"));
    const input = await screen.findByTestId("live-browser-launch-input");
    const change = (value: string) => fireEvent.change(input, { target: { value } });
    const ask = screen.getByTestId("live-browser-ask-agent-btn");
    expect(ask).toHaveAccessibleName("交给助手打开 example.org");
    change("https://new.example/path");
    expect(ask).toHaveAccessibleName("交给助手打开 new.example");
    expect(screen.queryByTestId("live-browser-suggested-url")).toBeNull();
    change("");
    expect(screen.getByTestId("live-browser-suggested-open")).toHaveAccessibleName("直接打开 example.org");
    change("https://new.example/path");
    fireEvent.click(screen.getByTestId("live-browser-launch-btn"));
    await waitFor(() => expect(action).toHaveBeenCalledWith(auth, "main", { action: "open", url: "https://new.example/path" }));
    expect(sendUserText).not.toHaveBeenCalled();
  });

  test("pending grant stays read-only; release reconciliation never replays an action or continuation", async () => {
    let grant!: (value: LiveBrowserState) => void;
    action.mockReturnValueOnce(new Promise<LiveBrowserState>((resolve) => { grant = resolve; }))
      .mockRejectedValueOnce(new Error("lost response"));
    render(stage("lost"));
    fireEvent.click(await screen.findByTestId("live-browser-takeover-btn"));
    expect(screen.getByTestId("live-browser-control-phase-btn")).toBeDisabled();
    expect(screen.queryByTestId("live-browser-takeover-dock")).toBeNull();
    const reload = screen.getByRole("button", { name: "刷新页面" });
    expect(reload).toBeDisabled();
    fireEvent.click(reload);
    fireEvent.click(screen.getByTestId("live-browser-frame"));
    expect(action).toHaveBeenCalledTimes(1);
    await act(async () => { grant({ ...held, takeoverToken: "one" }); });
    fireEvent.click(await screen.findByTestId("live-browser-handback-btn"));
    const retry = await screen.findByTestId("live-browser-recheck-btn");
    expect(sendUserText).not.toHaveBeenCalled();
    expect(reload).toBeDisabled();
    fetchState.mockResolvedValue({ ...held, humanTakeover: false });
    fireEvent.click(retry);
    await waitFor(() => expect(sendUserText).toHaveBeenCalledTimes(1));
    expect(action.mock.calls.map((call) => call[2].action)).toEqual(["takeover", "takeover"]);
  });

  test("recovers a lost ACK automatically on server evidence without asking the person to repeat anything", async () => {
    action.mockResolvedValueOnce(held).mockRejectedValueOnce(new Error("lost ACK"));
    render(stage("recovered"));
    fireEvent.click(await screen.findByTestId("live-browser-takeover-btn"));
    const handBack = await screen.findByTestId("live-browser-handback-btn");
    fetchState.mockResolvedValue({ ...held, humanTakeover: false });
    fireEvent.click(handBack);
    await waitFor(() => expect(sendUserText).toHaveBeenCalledTimes(1));
    expect(fetchState).toHaveBeenCalledWith(auth, "main", expect.objectContaining({ includeFrame: false }));
    expect(screen.queryByTestId("live-browser-recheck-btn")).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
  });

  test("an unresolved handback cannot follow a new session", async () => {
    action.mockResolvedValueOnce(held).mockRejectedValueOnce(new Error("lost ACK"));
    const view = render(stage("before"));
    fireEvent.click(await screen.findByTestId("live-browser-takeover-btn"));
    const handBack = await screen.findByTestId("live-browser-handback-btn");
    let resolve!: (v: LiveBrowserState) => void;
    fetchState.mockReturnValueOnce(new Promise<LiveBrowserState>((r) => { resolve = r; }));
    fireEvent.click(handBack);
    await waitFor(() => expect(fetchState).toHaveBeenCalledWith(auth, "main", expect.objectContaining({ includeFrame: false })));
    view.rerender(stage("after"));
    await act(async () => { resolve({ ...held, humanTakeover: false }); });
    expect(sendUserText).not.toHaveBeenCalled();
    expect(draft).not.toHaveBeenCalled();
  });
});
