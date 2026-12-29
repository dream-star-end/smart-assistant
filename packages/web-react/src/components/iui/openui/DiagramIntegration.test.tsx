import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { __resetIntelligentUiForTests } from "../../../lib/intelligentUi";
import Markdown from "../../MarkdownImpl";
import OpenUiBlock from "./OpenUiBlock";

const prefix = [
  "root = Col([slider,d,total])",
  "$n = 3",
  'slider = Slider($n,"底边",1,6)',
  'total = Metric("斜边",@Round(@Sqrt($n*$n + 16),2),"厘米")',
  "",
].join("\n");
const diagram = 'd = Diagram("三角形",[["line",40,160,40 + $n*30,160,"accent"],["label",90,180,"底边"]],"示意")';
const source = prefix + diagram;
const standaloneDiagram = (title: string, label: string, note: string) =>
  `root = Col([d])\nd = Diagram(${title},[["line",40,160,130,160,"accent"],["label",90,180,${label}]],${note})`;
const slider = () => screen.getByRole("slider", { name: "底边" });
const line = (container: HTMLElement) => container.querySelector("svg line");

afterEach(() => {
  cleanup();
  __resetIntelligentUiForTests();
});

it("updates the native SVG geometry and rounded metric from the same slider binding", () => {
  const { container } = render(<OpenUiBlock code={source} />);
  expect(slider()).toHaveValue("3");
  expect(screen.getByText("5厘米")).toBeVisible();
  expect(line(container)).toHaveAttribute("x2", "130");

  fireEvent.change(slider(), { target: { value: "4" } });

  expect(screen.getByText("5.66厘米")).toBeVisible();
  expect(screen.queryByText("5厘米")).not.toBeInTheDocument();
  expect(line(container)).toHaveAttribute("x2", "160");
});

it("uses the pre-diagram edit when an incomplete live statement arrives and then settles", () => {
  const blockId = "diagram-answer:0";
  const view = render(<OpenUiBlock code={prefix} live blockId={blockId} />);
  expect(line(view.container)).toBeNull();
  expect(screen.getByText("5厘米")).toBeVisible();

  fireEvent.change(slider(), { target: { value: "4" } });
  expect(screen.getByText("5.66厘米")).toBeVisible();

  view.rerender(<OpenUiBlock code={prefix + diagram.slice(0, -1)} live blockId={blockId} />);
  expect(slider()).toHaveValue("4");
  expect(line(view.container)).toBeNull();

  view.rerender(<OpenUiBlock code={source} live blockId={blockId} />);
  expect(line(view.container)).toHaveAttribute("x2", "160");

  view.rerender(<OpenUiBlock code={source} blockId={blockId} />);
  expect(slider()).toHaveValue("4");
  expect(screen.getByText("5.66厘米")).toBeVisible();
  expect(line(view.container)).toHaveAttribute("x2", "160");
});

it.each([
  '@OpenUrl("https://example.invalid/")',
  '@Each([1,2],"i",i)',
])("rejects the non-local expression %s inside a diagram label", (expression) => {
  const code = (label: string) => standaloneDiagram('"三角形"', label, '"示意"');
  const view = render(<OpenUiBlock code={code('"底边"')} />);
  expect(line(view.container)).toHaveAttribute("x2", "130");

  view.rerender(<OpenUiBlock code={code(expression)} />);
  expect(screen.getByText(/交互视图暂不可用/)).toBeVisible();
  expect(view.container.querySelector("svg")).toBeNull();
});

it("does not turn diagram title, label or note markup into elements", () => {
  const text = (value: string) => JSON.stringify(value);
  const safe = standaloneDiagram(text("三角形"), text("底边"), text("示意"));
  const view = render(<OpenUiBlock code={safe} />);
  expect(line(view.container)).toHaveAttribute("x2", "130");

  const title = text("<img data-diagram-probe>");
  const label = text('<script type="application/x-openui-test">inert</script>');
  const note = text("<foreignObject>not an element</foreignObject>");
  view.rerender(<OpenUiBlock code={standaloneDiagram(title, label, note)} />);
  expect(view.container.querySelector("img, script, foreignObject")).toBeNull();
});

it("keeps the program inert when the answer is shown as read-only history", async () => {
  __resetIntelligentUiForTests({ pref: true, available: true });
  const { container, rerender } = render(
    <Markdown readOnly>{`三角形试算记录\n\n\`\`\`openui\n${source}\n\`\`\``}</Markdown>,
  );
  expect(screen.getByText("三角形试算记录")).toBeVisible();
  expect(await screen.findByText("默认参数静态视图")).toBeVisible();
  expect(screen.getByText("5厘米")).toBeVisible();
  expect(screen.getByText("三角形")).toBeVisible();
  expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  expect(container.querySelector("svg")).toBeNull();

  rerender(<Markdown readOnly>{'无效记录\n\n```openui\nroot = Col([HtmlView("blocked")])\n```'}</Markdown>);
  expect(await screen.findByText("交互视图 · 请参考正文")).toBeVisible();
});
