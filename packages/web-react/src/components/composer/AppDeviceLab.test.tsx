import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import AppWorkbench from "./AppWorkbench";

afterEach(cleanup);

test("工作台真机调试只生成本机命令，不接受命令注入或自动安装", () => {
  const draft = vi.fn();
  render(<AppWorkbench onClose={vi.fn()} onDraft={draft} />);
  fireEvent.click(screen.getByText("真机调试"));
  fireEvent.click(screen.getByText(/高级选项/));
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

test("Windows 和无线指引不在云端收集设备编号和配对码", () => {
  const draft = vi.fn();
  render(<AppWorkbench onClose={vi.fn()} onDraft={draft} />);
  fireEvent.click(screen.getByText("真机调试"));
  fireEvent.click(screen.getByText("Windows"));
  expect(screen.getByText(/Start-Device-Lab.cmd/)).toBeInTheDocument();
  fireEvent.click(screen.getByText("无线调试"));
  expect(screen.getByText(/六位码/)).toBeInTheDocument();
  expect(document.querySelector('input[type="password"]')).toBeNull();
  fireEvent.click(screen.getByText(/高级选项/));
  const cmd = screen.getByText(/ open --target android/);
  expect(cmd).toHaveTextContent('py -3 -I -B');
  expect(cmd).toHaveTextContent('--connect "$ADDRESS"');
  expect(cmd).not.toHaveTextContent('--device');
  fireEvent.click(screen.getByText("鸿蒙调试"));
  expect(screen.getByText(/已授权的 HDC/)).toBeInTheDocument();
  expect(screen.queryByText(/六位码/)).toBeNull();
  expect(draft).not.toHaveBeenCalled();
});
