import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { useState } from "react";
import type { ChatMessage } from "./chat/model";
import { useLiveTerminals } from "./liveTerminals";
import { resolveSidebarDot } from "./sessionStatus";
import type { Session } from "./types";

afterEach(cleanup);

describe("useLiveTerminals", () => {
  test("an idle tab accepts late recovery, rejects older history and yields to newer server outcomes", () => {
    let sending = true;
    let metaVersion = 1;
    const crash: ChatMessage = {
      id: "a1", role: "assistant", ts: 1000, text: "", _errorCode: "ENGINE_ERROR",
    };
    const messages = [crash];
    const session: Session = {
      id: "s1", title: "T", ownerUserId: "u", updatedAt: new Date(0).toISOString(),
      messageCount: 1, runState: "running",
    };
    const applied: string[] = [];
    const { result, rerender } = renderHook(() => useLiveTerminals({
      demo: false,
      chat: {
        version: metaVersion, metaVersion, isSending: () => sending, getSession: () => ({ messages }),
      },
      sessions: [session],
      applySessionTerminal: (_, terminal) => {
        if (!terminal) return;
        applied.push(terminal.lastOutcome);
        Object.assign(session, { runState: "idle", lastAt: terminal.endedAt,
          lastOutcome: terminal.lastOutcome, lastErrorCode: terminal.lastErrorCode });
      },
    }));
    const dot = () => resolveSidebarDot(result.current.liveTerminal("s1") ?? session);
    sending = false;
    metaVersion++;
    rerender();
    expect(dot()).toBe("error");
    // Server-expanded tape rows have a dispatch status outside the user-only ChatMessage.status union.
    const reply: ChatMessage = { id: "a2", role: "assistant", ts: 2000, text: "已恢复" };
    Object.assign(reply, { status: "completed" });
    messages.push(reply);
    metaVersion++;
    rerender();
    expect(dot()).toBe("none");
    expect(result.current.liveTerminal("s1")?.endedAt).toBe(2000);
    messages.pop();
    metaVersion++;
    rerender();
    expect(dot()).toBe("none");
    messages.push({ ...crash, id: "a3", ts: 3000 });
    metaVersion++;
    rerender();
    expect(dot()).toBe("error");
    Object.assign(session, { lastAt: 4000, lastOutcome: "completed", lastErrorCode: null });
    rerender();
    expect(result.current.liveTerminal("s1")).toBeUndefined();
    expect(dot()).toBe("none");
    expect(applied).toEqual(["executed_error", "completed", "executed_error"]);
  });

  test("terminating a session dispatches applySessionTerminal exactly once and keeps Map reference stable across subsequent sessions renders", () => {
    const applyCalls = vi.fn();
    let sending = true;
    const messages: ChatMessage[] = [
      { id: "u1", role: "user", text: "hi", ts: 1000 },
      { id: "a1", role: "assistant", text: "done", ts: 2000, _dispatchOutcome: "completed" },
    ];
    let version = 1;
    let metaVersion = 1;
    const makeChat = () => ({
      version,
      metaVersion,
      isSending: (id: string | undefined) => id === "s1" && sending,
      getSession: (id: string | undefined) => (id === "s1" ? { messages } : undefined),
    });

    const { result, rerender } = renderHook(
      ({ chat, extraTick }: { chat: ReturnType<typeof makeChat>; extraTick: number }) => {
        void extraTick;
        const [sessions, setSessions] = useState<Session[]>([
          {
            id: "s1",
            title: "T",
            ownerUserId: "u",
            createdAt: 1,
            updatedAt: new Date(1000).toISOString(),
            messageCount: 2,
            runState: "running",
          },
        ]);
        const apply = (id: string, terminal: { lastOutcome: Session["lastOutcome"]; lastErrorCode: string | null; endedAt: number } | null) => {
          applyCalls(id, terminal);
          // Even if caller clones array, useLiveTerminals must not re-fire applySessionTerminal!
          setSessions((cur) => cur.map((x) => (x.id === id ? { ...x, runState: "idle" } : x)));
        };
        return useLiveTerminals({ demo: false, chat, sessions, applySessionTerminal: apply });
      },
      { initialProps: { chat: makeChat(), extraTick: 0 } },
    );

    expect(applyCalls).toHaveBeenCalledTimes(0);

    // Transition s1 from sending -> idle (completed)
    sending = false;
    version += 1;
    metaVersion += 1;
    rerender({ chat: makeChat(), extraTick: 1 });

    expect(applyCalls).toHaveBeenCalledTimes(1);
    expect(applyCalls).toHaveBeenCalledWith("s1", {
      lastOutcome: "completed",
      lastErrorCode: null,
      endedAt: 2000,
    });
    const mapAfterComplete = result.current.liveTerminals;

    // Subsequent streaming ticks on another session or re-renders must NOT allocate new Map or re-fire applySessionTerminal
    version += 1;
    rerender({ chat: makeChat(), extraTick: 2 });
    version += 1;
    rerender({ chat: makeChat(), extraTick: 3 });

    expect(result.current.liveTerminals).toBe(mapAfterComplete);
    expect(applyCalls).toHaveBeenCalledTimes(1);

    // When s1 starts sending again, its terminal entry clears cleanly
    sending = true;
    version += 1;
    metaVersion += 1;
    rerender({ chat: makeChat(), extraTick: 4 });
    expect(result.current.liveTerminal("s1")).toBeUndefined();
    expect(applyCalls).toHaveBeenCalledTimes(1);
  });
});
