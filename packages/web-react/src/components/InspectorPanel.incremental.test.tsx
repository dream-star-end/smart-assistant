import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../lib/chat/model";
import { InspectorPanelContent, computeInspectorFingerprints } from "./InspectorPanel";
import * as workPane from "./chat/workPane";
import * as workTurns from "./chat/workTurns";
import * as todoExtract from "../lib/chat/todoExtract";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("OCV5-1484 InspectorPanel incremental fingerprint memo (P1)", () => {
  it("keeps stepsKey, todosKey, userLinkKey, and turnsKey stable across plain streaming assistant text deltas", () => {
    const baseMsgs: ChatMessage[] = [
      { id: "u1", role: "user", text: "帮我检查代码", ts: 1000 },
      {
        id: "t1",
        role: "tool",
        toolName: "Read",
        text: "",
        inputJson: '{"file_path":"/tmp/a.ts"}',
        output: "const x = 1;",
        _completed: true,
        ts: 1001,
      },
      { id: "a1", role: "assistant", text: "正在分析", ts: 1002 },
    ];

    const fp1 = computeInspectorFingerprints(baseMsgs, true);
    const streamedMsgs: ChatMessage[] = [
      baseMsgs[0]!,
      baseMsgs[1]!,
      { ...baseMsgs[2]!, text: "正在分析第一段、第二段、第三段详细说明文字，没有新工具或链接" },
    ];
    const fp2 = computeInspectorFingerprints(streamedMsgs, true);

    expect(fp2.stepsKey).toBe(fp1.stepsKey);
    expect(fp2.todosKey).toBe(fp1.todosKey);
    expect(fp2.userLinkKey).toBe(fp1.userLinkKey);
    expect(fp2.turnsKey).toBe(fp1.turnsKey);

    // Adding a new tool step must immediately change stepsKey & turnsKey
    const withTool: ChatMessage[] = [
      ...streamedMsgs,
      { id: "t2", role: "tool", toolName: "Write", text: "", inputJson: '{"file_path":"/tmp/b.ts"}', ts: 1003 },
    ];
    const fp3 = computeInspectorFingerprints(withTool, true);
    expect(fp3.stepsKey).not.toBe(fp2.stepsKey);
    expect(fp3.turnsKey).not.toBe(fp2.turnsKey);

    // Completing the turn (running=false) reflects final assistant text in turnsKey
    const fp4 = computeInspectorFingerprints(streamedMsgs, false);
    expect(fp4.turnsKey).not.toBe(fp2.turnsKey);
  });

  it("does not re-run collectPaneSteps / collectWorkTurns / extractLatestTodos during streaming prose deltas", () => {
    const stepsSpy = vi.spyOn(workPane, "collectPaneSteps");
    const turnsSpy = vi.spyOn(workTurns, "collectWorkTurns");
    const todosSpy = vi.spyOn(todoExtract, "extractLatestTodos");

    const baseMsgs: ChatMessage[] = [
      { id: "u1", role: "user", text: "写个总结", ts: 1000 },
      { id: "a1", role: "assistant", text: "第 1 句", ts: 1001 },
    ];

    const onClose = vi.fn();
    const { rerender } = render(
      <InspectorPanelContent messages={baseMsgs} running onClose={onClose} />,
    );
    const initialStepsCalls = stepsSpy.mock.calls.length;
    const initialTurnsCalls = turnsSpy.mock.calls.length;
    const initialTodosCalls = todosSpy.mock.calls.length;

    for (let i = 2; i <= 10; i += 1) {
      const nextMsgs: ChatMessage[] = [
        baseMsgs[0]!,
        { ...baseMsgs[1]!, text: `第 ${i} 句流式纯文本输出……` },
      ];
      rerender(<InspectorPanelContent messages={nextMsgs} running onClose={onClose} />);
    }

    expect(stepsSpy.mock.calls.length).toBe(initialStepsCalls);
    expect(turnsSpy.mock.calls.length).toBe(initialTurnsCalls);
    expect(todosSpy.mock.calls.length).toBe(initialTodosCalls);
  });
});
