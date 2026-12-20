import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import OpenUiBlock from "./OpenUiBlock";

const prefix = [
  "root = Col([late,early,metric])",
  "$n = 3",
  'early = NumberInput($n,"数量",1,11,2)',
  'metric = Metric("已提交",$n,"件")',
].join("\n");
const title = "后到的标题";
const complete = prefix + '\nlate = Title("' + title + '")';
const input = () => screen.getByRole<HTMLInputElement>("spinbutton", { name: "数量" });
const committed = (n: number) => expect(screen.getByText(n + "件")).toBeVisible();

afterEach(cleanup);

it("keeps the focused NumberInput and its invalid draft when a late sibling appears before it", () => {
  const view = render(<OpenUiBlock code={prefix} live blockId="answer-one:0" />);
  expect(screen.queryByText(title)).not.toBeInTheDocument();
  const field = input();
  field.focus();
  expect(field).toHaveFocus();
  fireEvent.change(field, { target: { value: "5" } });
  committed(5);
  fireEvent.change(field, { target: { value: "0" } });
  expect(field.validity.rangeUnderflow).toBe(true);
  expect(field.validity.stepMismatch).toBe(true);
  expect(field).toHaveValue(0);
  committed(5);

  view.rerender(<OpenUiBlock code={complete} live blockId="answer-one:0" />);
  const heading = screen.getByText(title);
  const current = input();
  expect(heading.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(current).toBe(field);
  expect(current).toHaveFocus();
  expect(current).toHaveValue(0);
  committed(5);
});

it("keeps the edited binding when only a state declaration is appended to the same block", () => {
  const view = render(<OpenUiBlock code={complete} live blockId="answer-one:0" />);
  const field = input();
  field.focus();
  fireEvent.change(field, { target: { value: "5" } });
  field.blur();
  committed(5);

  // The terminating newline commits the declaration while the block is still live.
  view.rerender(<OpenUiBlock code={complete + "\n$extra = 42\n"} live blockId="answer-one:0" />);
  expect(input()).toHaveValue(5);
  committed(5);
});

it("uses the next answer's default at the same position instead of inheriting the edit", () => {
  const view = render(<OpenUiBlock code={complete} blockId="answer-one:0" />);
  fireEvent.change(input(), { target: { value: "5" } });
  committed(5);

  view.rerender(<OpenUiBlock code={complete.replace("$n = 3", "$n = 7")} blockId="answer-two:0" />);
  expect(input()).toHaveValue(7);
  committed(7);
});
