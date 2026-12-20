import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createOpenUiSession, OpenUiSession } from "../../../lib/chat/openUiSession";
import OpenUiBlock from "./OpenUiBlock";

afterEach(cleanup);
const base = [
  'root = Col([later,Grid([Slider($q,"件数",1,12),Metric("合计",amount,"元")])])',
  '$q = 3',
  'amount = $q * price',
  '',
].join("\n");
const done = base + 'price = 5\nlater = Title("试算")';

it("keeps ready inline controls, never presents a missing operand as a calculated total", () => {
  const view = render(<OpenUiBlock code={base} live />);
  const qty = screen.getByRole("slider");
  fireEvent.change(qty, { target: { value: "4" } });
  expect(screen.queryByText("合计")).toBeNull();
  expect(view.container.querySelector('[data-frame-version="1"]')).toHaveAttribute("aria-busy", "true");
  view.rerender(<OpenUiBlock code={done} />);
  expect(screen.getByRole("slider")).toBe(qty);
  expect(screen.getByText("20元")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "恢复默认值" }));
  expect(screen.getByText("15元")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

it("does not add a second restore action to a panel with its own reset", () => {
  render(<OpenUiBlock code={done.replace('later,', 'ResetButton("重来"),later,')} />);
  fireEvent.change(screen.getByRole("slider"), { target: { value: "8" } });
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(screen.getByRole("button")).toHaveTextContent("重来");
});

it("does not replay a hydration seed over a newer edit on late declaration", () => {
  const session = createOpenUiSession();
  const panel = (code: string) => (
    <OpenUiSession.Provider value={session}><OpenUiBlock code={code} live blockId="m:0" /></OpenUiSession.Provider>
  );
  const first = render(panel(done));
  fireEvent.change(screen.getByRole("slider"), { target: { value: "5" } });
  first.unmount();
  const second = render(panel(done));
  expect(screen.getByText("25元")).toBeVisible();
  fireEvent.change(screen.getByRole("slider"), { target: { value: "6" } });
  second.rerender(panel(done + "\n$more = 4\n"));
  expect(screen.getByText("30元")).toBeVisible();
});

it("treats a changed final numeric literal as a replacement, not an append", () => {
  const session = createOpenUiSession();
  const code = 'root = Col([Slider($n,"数量",1,12)])\n$n = 1';
  const panel = (source: string) => (
    <OpenUiSession.Provider value={session}><OpenUiBlock code={source} blockId="m:1" /></OpenUiSession.Provider>
  );
  const first = render(panel(code));
  fireEvent.change(screen.getByRole("slider"), { target: { value: "4" } });
  first.rerender(panel(code + "0"));
  expect(screen.getByRole("slider")).toHaveValue("10");
  first.unmount();
  render(panel(code + "0"));
  expect(screen.getByRole("slider")).toHaveValue("10");
});
