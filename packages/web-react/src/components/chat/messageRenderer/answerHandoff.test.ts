import { expect, test } from "vitest";
import type { ChatMessage } from "../../../lib/chat/model";
import { mountedAnswers } from "./answerHandoff";
import type { SingleRenderItem } from "./types";

const local: ChatMessage = { id: "a", role: "assistant", text: "完成", ts: 2, _clientMessageId: "turn" };
const item = (m: ChatMessage): SingleRenderItem => ({ kind: "single", m, idx: 0, isLast: true });
const server: ChatMessage = { ...local, _source: "server", _timelineRecord: true, _timelineUnitKey: "unit1" };

test("handoff uses the committed text, not a mutable message object or the next turn", () => {
  const m = { ...local };
  const prev = mountedAnswers([item(m)], "s:1", new Map());
  m.text = "edited";
  const adopted = mountedAnswers([item(server)], "s:1", prev);
  expect(adopted.get("a")?.reactKey).toEqual(prev.get("a")?.reactKey);
  expect(adopted.get("a")?.unit).toBe("unit1");
  expect(adopted.get("a")?.text).toBeUndefined();
  expect(mountedAnswers([item({ ...server, _timelineUnitKey: "unit2" })], "s:1", adopted).size).toBe(0);
  for (const changes of [
    { text: "edited" }, { id: "b" }, { _clientMessageId: "turn2" },
    { _payloadDeferred: true }, { _timelineRecord: false },
  ]) {
    expect(mountedAnswers([item({ ...server, ...changes })], "s:1", prev).size).toBe(0);
  }
  for (const scope of ["s:2", "other:1", undefined]) {
    expect(mountedAnswers([item(server)], scope, prev).size).toBe(0);
  }
});

test("duplicate IDs, history-only mounts and rows returning from outside the window keep canonical keys", () => {
  const prev = mountedAnswers([item(local)], "s:1", new Map());
  const one = item(server);
  const two = item({ ...server, _timelineUnitKey: "unit2" });
  expect(mountedAnswers([one, two], "s:1", prev).size).toBe(0);
  expect(mountedAnswers([two, one], "s:1", prev).size).toBe(0);
  const empty = mountedAnswers([], "s:1", prev);
  expect(mountedAnswers([one], "s:1", empty).size).toBe(0);
});
