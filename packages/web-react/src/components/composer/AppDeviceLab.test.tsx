import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import AppWorkbench from "./AppWorkbench";

afterEach(cleanup);

test("工作台真机调试只生成本机命令，不接受命令注入或自动安装", () => {
  const draft = vi.fn();
  render(<AppWorkbench onClose={vi.fn()} onDraft={draft} />);
  fireEvent.click(screen.getByText("真机调试"));
  expect(screen.queryByText("加入对话草稿")).toBeNull();
  expect(screen.getByText(/ open --target android/)).not.toHaveTextContent("--artifact");
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByText(/ open --target android/)).toHaveTextContent('--digest "$SHA256"');
  const input = screen.getByLabelText("应用包名");
  fireEvent.change(input,{ target:{value:"org.unsafe;echo bad"} });
  expect(screen.getByRole("alert")).toBeInTheDocument();
  expect(screen.queryByText(/ open --target/)).toBeNull();
  fireEvent.change(input,{target:{value:"org.app.safe"}});
  fireEvent.click(screen.getByText("鸿蒙调试"));
  expect(screen.getByText(/ open --target harmony/)).toHaveTextContent("--app org.app.safe");
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(screen.getByText("Android 调试"));
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  expect(draft).not.toHaveBeenCalled();
});
