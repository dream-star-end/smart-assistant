import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { useComposerPrediction } from "./useComposerSlashAndPrefill";

function mountInput() {
  const el = document.createElement("textarea");
  el.style.minHeight = "28px";
  el.style.height = "28px";
  document.body.append(el);
  const textareaRef = { current: el };
  const reads: string[] = [];
  let measured = 28;
  Object.defineProperty(el, "scrollHeight", {
    get() {
      reads.push(el.style.height);
      return Math.max(measured, Number.parseFloat(el.style.height) || 0);
    },
  });
  const writes = new MutationObserver(() => {});
  writes.observe(el, { attributeFilter: ["style"] });
  onTestFinished(() => {
    writes.disconnect();
    el.remove();
  });
  const prediction = { next: { text: "继续", source: "agent" as const }, candidates: [] };
  const hook = renderHook(
    (value: string) => useComposerPrediction(
      value, "a", prediction, false, false, false, false, false, textareaRef, () => {},
    ),
    { initialProps: "第" },
  );
  return { ...hook, el, reads, writes, size: (px: number) => { measured = px; } };
}

afterEach(cleanup);

test("a minimum-height line is still measured, but typing does not rewrite its height", () => {
  const { rerender, reads, writes, size, el } = mountInput();
  writes.takeRecords();
  for (let i = 0; i < 20; i++) rerender(`第${i}`);
  expect(writes.takeRecords()).toHaveLength(0);
  expect(reads).toHaveLength(21);
  size(52);
  rerender("第一行\n第二行");
  expect(el.style.height).toBe("52px");
  size(28);
  rerender("缩回");
  expect(el.style.height).toBe("28px");
  expect(reads.at(-1)).toBe("0px");
});

test("changed CSS minimum, ghost height, the cap and deletion still use natural height", () => {
  const { rerender, el, reads, size, result } = mountInput();
  el.style.minHeight = "20px";
  size(20);
  rerender("短");
  expect(reads.at(-1)).toBe("0px");
  expect(el.style.height).toBe("20px");
  rerender("");
  act(() => result.current[10]("继续", 74));
  expect(el.style.height).toBe("74px");
  size(500);
  rerender("正文");
  expect(el.style.height).toBe("240px");
  size(20);
  rerender("已删除");
  expect(el.style.height).toBe("20px");
});
