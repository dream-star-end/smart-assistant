import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { __resetIntelligentUiForTests } from "../../../lib/intelligentUi";
import { createOpenUiSession, OpenUiSession } from "../../../lib/chat/openUiSession";
import { hasUiFence } from "../../../lib/iuiPlainText";
import { hasStatefulBlock } from "../../chat/liveMarkdownChunks";
import Markdown from "../../MarkdownImpl";
import { uiFencesToMarkdown } from "../toMarkdown";
import OpenUiBlock from "./OpenUiBlock";
import { library } from "./library";
import { localProgram } from "./program";

const guide = readFileSync("../commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/ui.md", "utf8");
it("keeps a distinct registered schema for every component", () => {
  expect(Object.keys(library.toJSONSchema().$defs ?? {}).sort()).toEqual(Object.keys(library.components).sort());
});
const examples = Array.from(guide.matchAll(/^```openui\n([\s\S]*?)\n```$/gm), (m) => m[1]);
const fence = (source: string) => "```openui\n" + source + "\n```";
afterEach(() => {
  cleanup();
  __resetIntelligentUiForTests();
});

it("mounts the actual skill examples; a live control drives later data through final Markdown", async () => {
  expect(examples).toHaveLength(2);
  const [source] = examples;
  const prefix = source.slice(0, source.indexOf("graph ="));
  const view = render(<Markdown live>{"```openui\n" + prefix}</Markdown>);
  const slider = await screen.findByRole("slider", { name: "乘车人数" });
  expect(screen.getByText("40元")).toBeVisible();
  fireEvent.change(slider, { target: { value: "4" } });
  expect(screen.getByText("30元")).toBeVisible();
  view.rerender(<Markdown live>{"```openui\n" + prefix + 'graph = Bars("人均'}</Markdown>);
  expect(screen.getByRole("slider")).toBe(slider);
  view.rerender(<Markdown>{fence(source) + "\n\n完成"}</Markdown>);
  expect(await screen.findByText(/^人均费用/)).toBeVisible();
  expect(screen.getByRole("slider")).toHaveValue("4");
  expect(screen.getAllByText("30元")).toHaveLength(2);
  expect(screen.getByText("完成")).toBeVisible();
});

it("derives a trend from two bindings, supports reset and isolates the next answer", () => {
  const view = render(<OpenUiBlock code={examples[1]} />);
  expect(screen.getAllByText("210页").length).toBeGreaterThan(1);
  fireEvent.click(screen.getByText("加速"));
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByText(/^(?:三周)?总计$/).parentElement).toHaveTextContent("525页");
  expect(screen.getByRole("img")).toHaveAccessibleName("累计阅读");
  fireEvent.click(screen.getByRole("button", { name: "重置" }));
  expect(screen.getByText(/^(?:三周)?总计$/).parentElement).toHaveTextContent("210页");
  fireEvent.click(screen.getByRole("checkbox"));
  view.rerender(<OpenUiBlock code={examples[1].replace("三周阅读计划", "另一个计划")} />);
  expect(screen.getByRole("checkbox")).not.toBeChecked();
});

it("combines layout, inputs and outputs without a host action", () => {
  const source = [
    "root = Col([Row([Badge(\"试算\"),Caption(\"月度\")]), Grid([form,out],2)])",
    "$n = 4", "$active = false", '$unit = "天"',
    'form = Card([NumberInput($n,"数量",1,30,1),Toggle($active,"翻倍"),Select($unit,"单位",["天","周"])])',
    'out = Col([Meter("进度",$active ? $n*2 : $n,60,$unit), Text("单位：" + $unit)])',
  ].join("\n");
  render(<OpenUiBlock code={source} />);
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "5" } });
  fireEvent.click(screen.getByRole("switch"));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "周" } });
  expect(screen.getByRole("meter")).toHaveAttribute("aria-valuetext", "10周 / 60周");
  expect(screen.getByText("单位：周")).toBeVisible();
});

it("keeps read-only, disabled, export and quoted examples inert", async () => {
  const body = "默认 40 元\n\n" + fence(examples[0]);
  expect(hasUiFence(body)).toBe(true);
  expect(hasStatefulBlock(body)).toBe(true);
  expect(uiFencesToMarkdown(body)).not.toContain("$qty");
  expect(uiFencesToMarkdown(body)).toContain("默认 40 元");
  const quoted = "````markdown\n" + body + "\n````";
  expect(uiFencesToMarkdown(quoted)).toBe(quoted);
  const view = render(<Markdown readOnly>{body}</Markdown>);
  expect(screen.queryByRole("slider")).toBeNull();
  expect(view.container).not.toHaveTextContent("$qty");
  cleanup();
  __resetIntelligentUiForTests({ pref: false });
  render(<Markdown>{body}</Markdown>);
  await waitFor(() => expect(screen.getByText("默认 40 元")).toBeVisible());
  expect(screen.queryByRole("slider")).toBeNull();
});

it.each([
  'root = Col([HtmlView("no")])', 'root = Col([Query("net")])',
  'root = Col([Text(@OpenUrl("url"))])', 'root = Col([Text(@Each([1,2],"i",i))])',
  'root = Col([Text("ok")])\n]]>openui:scripts\nignored',
  'root = Col([root])', 'root = Col([bad])', 'root = Col([Text("unclosed',
  'root = Col([missing])\nmissing = constructor', 'x'.repeat(16 * 1024 + 1),
  'root = Col([v0])\n' + Array.from({ length: 14 }, (_, i) => 'v' + i + ' = Row([v' + (i+1) + ',v' + (i+1) + '])').join("\n") + '\nv14 = Text("value")',
])("blocks unsupported programs before rendering (%#)", (source) => {
  expect(localProgram(source, false, library.components).kind).toBe("invalid");
  render(<OpenUiBlock code={source} />);
  expect(screen.getByText(/交互视图暂不可用/)).toBeVisible();
});

it("restores edited values only for the same session, answer, position and program", () => {
  const one = createOpenUiSession();
  const two = createOpenUiSession();
  const mount = (session: typeof one, blockId: string, code = examples[0]) =>
    render(<OpenUiSession.Provider value={session}><OpenUiBlock code={code} blockId={blockId} /></OpenUiSession.Provider>);
  const first = mount(one, "answer:1");
  fireEvent.change(screen.getByRole("slider"), { target: { value: "4" } });
  first.unmount();
  const resumed = mount(one, "answer:1");
  expect(screen.getByRole("slider")).toHaveValue("4");
  resumed.unmount();
  for (const [session, key, code] of [
    [two, "answer:1", examples[0]], [one, "answer:2", examples[0]],
    [one, "answer:1", examples[0].replace("120", "90")],
  ] as const) {
    const other = mount(session, key, code);
    expect(screen.getByRole("slider")).toHaveValue("3");
    other.unmount();
  }
});

it("does not lose the committed prefix while strings, brackets and expressions are in flight", () => {
  const [prefix, graph] = examples[0].split("graph =");
  const tail = "graph =" + graph.replace(/人均费用(?:对比)?/, "票价 (元) ]");
  for (let i = 0; i < tail.length; i++) {
    expect(localProgram(prefix + tail.slice(0, i), true, library.components).kind).toBe("ready");
  }
  expect(localProgram(prefix + tail, false, library.components).kind).toBe("ready");
});

it("renders interactive frames when $state precedes root and statements span multiple lines", () => {
  const source = [
    "// 参数先行 + 跨行 Experiment/Diagram + 行尾分号与 URL",
    "$a = 0;",
    "root = Col([",
    "  layout,",
    "  ref",
    "]);",
    "layout = Experiment(",
    "  [",
    '    Slider($a, "偏转角", 0, 180, 90),',
    '    Metric("水平值", @Round(80 * @CosDeg($a), 1), "米")',
    "  ],",
    "  [",
    "    Diagram(",
    '      "角度示意",',
    "      [",
    '        ["dot", 70 + 80 * @CosDeg($a), 100 - 80 * @SinDeg($a), 4]',
    "      ]",
    "    )",
    "  ]",
    ");",
    'ref = Text("文档：https://example.com/openui//spec"); // 行尾注释',
  ].join("\n");
  render(<OpenUiBlock code={source} />);
  const slider = screen.getByRole("slider", { name: "偏转角" });
  expect(screen.getByText("80米")).toBeVisible();
  expect(screen.getByText("文档：https://example.com/openui//spec")).toBeVisible();
  fireEvent.change(slider, { target: { value: "90" } });
  expect(screen.getByText("0米")).toBeVisible();
});

it("supports glued openui fences and the openui-lang alias in Markdown", async () => {
  const glued = '结论如下。```openui-lang\n$n = 3\nroot = Col([Slider($n,"件数",1,9),Metric("合计",$n * 10,"元")])```补充说明';
  render(<Markdown>{glued}</Markdown>);
  const slider = await screen.findByRole("slider", { name: "件数" });
  expect(screen.getByText("30元")).toBeVisible();
  expect(screen.getByText("结论如下。")).toBeVisible();
  expect(screen.getByText("补充说明")).toBeVisible();
  fireEvent.change(slider, { target: { value: "5" } });
  expect(screen.getByText("50元")).toBeVisible();

  expect(uiFencesToMarkdown(glued)).not.toContain("$n");
  expect(uiFencesToMarkdown(glued)).toContain("结论如下。");
});

it("offers a default-collapsed raw source toggle and retry button when an openui block terminally fails", () => {
  const broken = 'root = Col([HtmlView("blocked")])';
  const { container } = render(<OpenUiBlock code={broken} />);
  expect(screen.getByText(/交互视图暂不可用/)).toBeVisible();
  expect(screen.getByRole("button", { name: "重试" })).toBeVisible();
  const toggle = screen.getByRole("button", { name: "查看原始代码" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(container.querySelector("pre")).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: "收起原始代码" })).toHaveAttribute("aria-expanded", "true");
  expect(container.querySelector("pre")).toHaveTextContent(broken);
  fireEvent.click(screen.getByRole("button", { name: "收起原始代码" }));
  expect(container.querySelector("pre")).toBeNull();
});

it("renders a reserved-height skeleton while streaming program is pending", () => {
  const { container } = render(<OpenUiBlock live code="$n = 1" />);
  const pending = container.querySelector("[data-openui-pending]");
  expect(pending).not.toBeNull();
  expect(pending).toHaveAttribute("aria-busy", "true");
  expect(screen.getByText("正在生成交互视图…")).toBeVisible();
});
