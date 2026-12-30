import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { exportSessionMarkdown } from "../../lib/chat/exportMarkdown";
import type { ChatMessage } from "../../lib/chat/model";
import { prepareShareMessages } from "../../lib/chat/shareCard";
import { __resetIntelligentUiForTests, setIntelligentUiPref } from "../../lib/intelligentUi";
import MarkdownImpl from "../MarkdownImpl";
import { IuiBlock } from "./IuiBlock";
import { IUI_TYPES, LIMITS, validateSpec } from "./schema";
import { uiCodeToMarkdown, uiFencesToMarkdown } from "./toMarkdown";

const comparison = {
  type: "compare",
  title: "画布导演两条架构路线对比",
  left: { title: "独立导演", items: ["优点：无需容器", "缺点：重复维护"] },
  right: { title: "统一引擎", items: ["优点：工具复用", "注意：保留轻量回退"] },
};
const fence = (value: unknown) => ["```ui", JSON.stringify(value), "```"].join("\n");

afterEach(() => {
  cleanup();
  __resetIntelligentUiForTests();
});

describe("model-written display cards", () => {
  it("renders both named sides in order through the chat renderer, including read-only replay", async () => {
    const { container } = render(<MarkdownImpl readOnly>{fence(comparison)}</MarkdownImpl>);
    await waitFor(() => expect(container.querySelectorAll(".oc-iui-compare-card")).toHaveLength(2));
    expect(container.querySelector("details")).toBeNull();
    expect(screen.getByLabelText("独立导演")).toHaveTextContent("缺点：重复维护");
    expect(screen.getByLabelText("统一引擎")).toHaveTextContent("注意：保留轻量回退");
  });

  it("retains the same points in Markdown, disabled UI, sharing and session export", async () => {
    const doc = fence(comparison);
    const md = uiFencesToMarkdown(doc);
    expect(md).toMatch(/独立导演[\s\S]+无需容器[\s\S]+重复维护[\s\S]+统一引擎[\s\S]+工具复用[\s\S]+保留轻量回退/);
    expect(md).not.toContain("```");
    setIntelligentUiPref(false);
    const { container } = render(<MarkdownImpl>{doc}</MarkdownImpl>);
    expect(container.querySelector("figure")).toBeNull();
    expect(container).toHaveTextContent("优点：工具复用");
    const msgs = [{ role: "assistant", text: doc, ts: 0 } as ChatMessage];
    expect(await exportSessionMarkdown(msgs)).toContain(md);
    expect(await prepareShareMessages(msgs)).toEqual([{ role: "assistant", text: md }]);
  });

  it("uses the same validation in tabs, including the original list limits", () => {
    const items = Array.from({ length: LIMITS.compareList + 1 }, (_, i) => String(i));
    const block = { ...comparison, left: { title: "方案", items } };
    const result = validateSpec({ type: "tabs", tabs: [{ label: "路线", block }] }, false);
    expect(result).toMatchObject({ ok: true, spec: { tabs: [{ block: { type: "compare", items: [
      { name: "方案", points: items.slice(0, -1) }, { name: "统一引擎" },
    ] } }] }, notes: [expect.stringContaining("要点")] });
  });

  it("preserves canonical fields over aliases and never drops scalar pros or cons", () => {
    const spec = { ...comparison, items: [{ name: "正式", points: ["首选"], items: ["次选"], pros: "轻量", cons: "需联网" }] };
    expect(validateSpec(spec, false)).toMatchObject({ ok: true, spec: { items: [
      { name: "正式", points: ["首选"], pros: ["轻量"], cons: ["需联网"] },
    ] } });
    expect(uiCodeToMarkdown(JSON.stringify({ type: "compare", items: [comparison.left] }))).toContain("缺点：重复维护");
  });

  it("does not silently present half a comparison as complete", () => {
    const incomplete = { ...comparison, right: { items: ["仍要看见"] } };
    const { container } = render(<IuiBlock code={JSON.stringify(incomplete)} />);
    expect(container.querySelector(".oc-iui-compare-card")).toBeNull();
    expect(container.querySelector(".oc-iui-body")).toHaveTextContent("仍要看见");
    expect(container.querySelector(".oc-iui-body")).toHaveTextContent("重复维护");
  });

  it("handles an array of named columns, but never turns matrix headers into empty comparison cards", () => {
    const columns = [comparison.left, comparison.right];
    expect(validateSpec({ type: "comparison", columns }, false)).toMatchObject({
      ok: true, spec: { type: "compare", items: [{ points: comparison.left.items }, { points: comparison.right.items }] },
    });
    expect(validateSpec({ type: "compare", columns, rows: [["甲", "乙"]] }, false).ok).toBe(false);
  });

  it("keeps streaming recoverable until the second side arrives", () => {
    const { container, rerender } = render(<IuiBlock live code='{"type":"compare","left":{' />);
    expect(container.querySelector("[data-iui-skeleton]")).toBeTruthy();
    rerender(<IuiBlock code={JSON.stringify(comparison)} />);
    expect(container.querySelectorAll(".oc-iui-compare-card")).toHaveLength(2);
  });
});

describe("other static cards: no empty rows, missing labels or value coercion", () => {
  it.each([
    [{ type: "table", headers: ["项目", "状态"], data: [["服务", false]] }, ["项目", "服务", "否"]],
    [{ type: "stats", metrics: [{ title: "总数", value: 0 }] }, ["总数", "0"]],
    [{ type: "steps", items: [{ title: "复核", body: "保留详情" }] }, ["复核", "保留详情"]],
    [{ type: "timeline", events: [{ date: "周三", text: "到达" }] }, ["周三", "到达"]],
    [{ type: "tabs", tabs: [{ name: "详情", text: "完整正文" }] }, ["详情", "完整正文"]],
    [{ type: "kv", pairs: [["启用", false], ["数量", 0]] }, ["启用", "否", "数量", "0"]],
    [{ type: "kv", items: { 接通: true } }, ["接通", "是"]],
    [{ type: "progress", bars: [{ label: "进度", value: "45%" }] }, ["进度", "45%"]],
    [{ type: "chart", labels: ["甲", "乙"], series: [0, 7] }, ["甲", "乙", "0", "7"]],
    [{ type: "chart", data: [{ label: "甲", value: 0 }, { label: "乙", value: 7 }] }, ["甲", "乙", "0", "7"]],
  ] as const)("normalizes %j through validation and copy", (raw, expected) => {
    expect(validateSpec(raw, false)).toMatchObject({ ok: true, spec: { type: raw.type } });
    const md = uiCodeToMarkdown(JSON.stringify(raw));
    expect(md).not.toContain("```");
    for (const text of expected) expect(md).toContain(text);
  });

  it("does not reinterpret contradictory percentages, swap chart labels or overwrite explicit rows", () => {
    for (const extra of [{ max: 4 }, { unit: "天" }]) {
      expect(validateSpec({ type: "progress", items: [{ label: "量", value: "45%", ...extra }] }, false).ok).toBe(false);
    }
    expect(validateSpec({ type: "chart", labels: ["甲"], data: [{ label: "乙", value: 8 }] }, false).ok).toBe(false);
    expect(validateSpec({ type: "table", columns: ["首选"], rows: [], data: [["忽略"]] }, false))
      .toMatchObject({ ok: true, spec: { rows: [] } });
  });

  it("does not promote invalid control references or nested fences into interactive cards", () => {
    const action = { type: "system_action", proposalId: "b5be0795-e604-45ee-bd8b-a519324b5cf4" };
    const { container } = render(<IuiBlock code={JSON.stringify({ type: "unknown", text: fence(action) })} />);
    expect(container.querySelector(".oc-iui-body")).toHaveTextContent("system_action");
    expect(container.querySelector("button")).toBeNull();
    expect(validateSpec({ type: "tabs", tabs: [{ name: "操作", block: action }] }, false).ok).toBe(false);
    expect(uiCodeToMarkdown('{"type":"next","text":"隐藏"}')).toBe("");
    expect(uiCodeToMarkdown('{"type":"system_action","left":{"title":"无权限"}}')).toContain("```json");
  });

  it("handles malformed inputs across the registry without throwing or losing the raw fallback", () => {
    for (const type of IUI_TYPES) {
      for (const raw of [{ type }, { type, items: [null, {}, []] }]) {
        const validated = validateSpec(raw, false);
        const code = JSON.stringify(raw);
        const text = uiCodeToMarkdown(code);
        if (!validated.ok) expect(text).toContain(code);
        else expect(typeof text).toBe("string");
      }
    }
  });
});
