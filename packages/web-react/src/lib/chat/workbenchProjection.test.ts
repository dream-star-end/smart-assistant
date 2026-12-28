import { describe, expect, it } from "vitest";
import type { ChatMessage } from "./model";
import {
  getSessionWorkbenchContentState,
  hasSessionWorkbenchContent,
  publishSessionWorkbenchMessages,
  resetSessionWorkbenchContentStore,
  summarizeSessionWorkbenchContent,
} from "./workbenchProjection";

const message = (role: ChatMessage["role"], extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: role, role, ts: 1, text: "", ...extra });

describe("workbench presence on long chat transcripts", () => {
  it("stops at the first output but the full summary still finds later plans and browser steps", () => {
    let reads = 0;
    const answer = message("assistant");
    Object.defineProperty(answer, "text", { get() { reads++; return "later text"; } });
    const rows = [
      message("tool", { toolName: "Read" }),
      answer,
      message("tool", { toolName: "TodoWrite" }),
      message("tool", { toolName: "Bash", inputJson: { command: "oc-browser open" } }),
    ];
    try {
      publishSessionWorkbenchMessages("early", rows);
      expect(getSessionWorkbenchContentState("early")).toBe(true);
      expect(reads).toBe(0);
      expect(summarizeSessionWorkbenchContent(rows)).toEqual({
        hasOutputs: true, hasPlan: true, hasBrowserSteps: true, hasAnyContent: true,
      });
      expect(reads).toBe(0);
      publishSessionWorkbenchMessages("early", [answer]);
      expect(getSessionWorkbenchContentState("early")).toBe(false);
      expect(reads).toBe(1);
    } finally {
      resetSessionWorkbenchContentStore();
    }
  });

  it("retains media, file, preview, tool and plan-only detection without treating plain chat as output", () => {
    const plain = [message("user", { text: "http://localhost:8080" }), message("assistant", { text: "plain" })];
    expect(hasSessionWorkbenchContent([])).toBe(false);
    expect(hasSessionWorkbenchContent(plain)).toBe(false);
    expect(hasSessionWorkbenchContent([message("plan", { steps: [] })])).toBe(false);
    for (const row of [
      message("assistant", { text: "/home/agent/.openclaude/generated/demo.md" }),
      message("assistant", { text: "http://127.0.0.1:8000/site" }),
      message("assistant", { _media: [{ kind: "image", url: "/sample.png" }] }),
      message("tool", { toolName: "Read" }),
      message("plan", { steps: [{ step: "test", status: "completed" }] }),
    ]) {
      const rows = [...plain, row];
      expect(hasSessionWorkbenchContent(rows)).toBe(true);
      expect(summarizeSessionWorkbenchContent(rows).hasAnyContent).toBe(true);
    }
  });
});
