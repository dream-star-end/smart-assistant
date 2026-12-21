import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { checkDraft, fileBudget, snapshotDraft, unpackDraft } from "./draft";
import { StudioTools } from "./StudioTools";

const source = 'root = Col([Metric("数量",$n)])\n$n = 1';
const changed = source.replace("= 1", "= 7");
const current = source.replace("= 1", "= 4");
const fence = (text: string) => "```openui\n" + text + "\n```";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("imports only a single optional fence, checking bytes and lines after extraction", () => {
  expect(unpackDraft("\uFEFF" + fence(changed).replaceAll("\n", "\r\n"))).toBe(changed);
  expect(unpackDraft("x".repeat(fileBudget))).toHaveLength(fileBudget);
  expect(() => unpackDraft("花".repeat(6000))).toThrow();
  expect(() => unpackDraft("x\n".repeat(81))).toThrow();
  expect(() => unpackDraft("x\0y")).toThrow();
  expect(() => checkDraft("intro\n" + fence(source), text => text === source)).toThrow();
  expect(() => checkDraft('root = Col([MediaCanvas ("secret",[])])', () => true)).toThrow();
});

it("snapshots only matching own typed slots and escapes injected line breaks", () => {
  const raw = source + '\n$label = "示例"\n$test = false\n$bad = 3\n$old = 0';
  const label = 'x"\n$fake = 6';
  const values = Object.assign(Object.create({ $old: 5 }), { $n: 4, $label: label, $test: "true", $bad: Infinity });
  const result = snapshotDraft(raw, values);
  expect(result).toBe(current + '\n$label = ' + JSON.stringify(label) + '\n$test = false\n$bad = 3\n$old = 0');
  expect(snapshotDraft(raw, { $label: "x".repeat(241), $n: undefined })).toBe(raw);
});

function mount() {
  const apply = vi.fn();
  function Demo() {
    const [code, setCode] = useState(source);
    return <StudioTools original={source} source={code} values={() => code === source ? { $n: 4 } : {}}
      validate={text => [source, changed, current].includes(text)} apply={next => { apply(next); setCode(next); }} />;
  }
  render(<Demo />);
  fireEvent.click(screen.getByRole("button", { name: "编辑与复用" }));
  return { apply, area: screen.getByRole("textbox", { name: "实验源码" }), file: screen.getByLabelText("选择实验文件") };
}

it("requires explicit validation and apply, then undoes with the pre-edit live parameters", () => {
  const { apply, area } = mount();
  fireEvent.change(area, { target: { value: "invalid" } });
  fireEvent.click(screen.getByText("应用修改"));
  expect(apply).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("未通过");
  fireEvent.change(area, { target: { value: fence(changed) } });
  expect(apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("应用修改"));
  expect(apply).toHaveBeenLastCalledWith(changed);
  fireEvent.click(screen.getByText("撤销"));
  expect(apply).toHaveBeenLastCalledWith(current);
  fireEvent.click(screen.getByText("恢复原版"));
  expect(apply).toHaveBeenLastCalledWith(source);
});

it("rejects large files before reading, ignores superseded reads and only stages valid imports", async () => {
  const { file, area, apply } = mount();
  const text = vi.fn(async () => changed);
  const select = (size: number) => fireEvent.change(file, { target: { files: [{ name: "test.openui", size, text }] } });
  select(fileBudget + 1);
  expect(text).not.toHaveBeenCalled();
  await act(async () => {
    select(80);
    fireEvent.change(area, { target: { value: current } });
  });
  expect(area).toHaveValue(current);
  await act(async () => { select(80); });
  expect(area).toHaveValue(changed);
  expect(apply).not.toHaveBeenCalled();
});

it("downloads plain text with a fixed suffix, then releases the temporary URL", () => {
  vi.useFakeTimers();
  const { apply } = mount();
  const createObjectURL = vi.fn(() => "blob:local");
  const revokeObjectURL = vi.fn();
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toBe("experiment.openui");
    expect(this.href).toBe("blob:local");
  });
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  try {
    fireEvent.click(screen.getByText("保存文件"));
    expect(click).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: "text/plain;charset=utf-8" }));
    expect(apply).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:local");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("copies a guarded snapshot as one OpenUI fence, without sending or applying it", async () => {
  const { apply, area } = mount();
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    await act(async () => { fireEvent.click(screen.getByText("复制到对话")); });
    expect(writeText).toHaveBeenLastCalledWith(fence(current));
    fireEvent.change(area, { target: { value: "invalid" } });
    fireEvent.click(screen.getByText("复制到对话"));
    expect(writeText).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
