import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Composer } from "../Composer";
import { clearDraft, readDraft, writeDraft } from "../../lib/composerDraft";

const tsv = "品名\t数量\n茶\t2";
const markdown = "| 品名 | 数量 |\n| --- | --- |\n| 茶 | 2 |";
const input = () => screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
const convert = () => screen.getByRole("button", { name: "转为表格" });
const undo = () => screen.getByRole("button", { name: "撤销转换" });

// jsdom 不执行浏览器默认粘贴。先验证 paste 没被消费，再按原选区发真实的 input 类型。
function paste(text: string, actual = text, isComposing = false) {
  const el = input();
  const { value, selectionStart, selectionEnd } = el;
  expect(fireEvent.paste(el, { clipboardData: { getData: (type: string) => type === "text/plain" ? text : "" } })).toBe(true);
  expect(el.value).toBe(value);
  const inserted = actual.replace(/\r\n?/g, "\n");
  const caret = selectionStart + inserted.length;
  fireEvent.input(el, {
    inputType: "insertFromPaste", isComposing,
    target: { value: value.slice(0, selectionStart) + inserted + value.slice(selectionEnd), selectionStart: caret, selectionEnd: caret },
  });
}

afterEach(() => {
  cleanup();
  clearDraft("table-a");
  clearDraft("table-b");
});

describe("Composer · Excel 粘贴", () => {
  test("先原样入稿；显式转换保留首中尾空列、引号内换行、双引号和竖线，撤销恢复原始 TSV", () => {
    const onSend = vi.fn();
    const onFirst = vi.fn();
    render(<Composer draftKey="table-a" onSend={onSend} onInputFirstChar={onFirst} />);
    const raw = '\t标题\t\t备注\t\r\n\t甲|乙\t\t"第一行\r\n""第二行"""\t\r\n';
    const original = raw.replace(/\r\n/g, "\n");
    paste(raw);
    expect(input().value).toBe(original);
    expect(readDraft("table-a")).toBe(original);
    expect(convert()).toHaveAttribute("type", "button");
    fireEvent.click(convert());
    const result = '|  | 标题 |  | 备注 |  |\n| --- | --- | --- | --- | --- |\n|  | 甲\\|乙 |  | 第一行<br>"第二行" |  |';
    expect(input().value).toBe(result);
    expect(readDraft("table-a")).toBe(result);
    fireEvent.click(undo());
    expect(input().value).toBe(original);
    expect(readDraft("table-a")).toBe(original);
    expect(onFirst).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  test("仅替换刚粘贴的那一份；移动光标不影响定位，撤销恢复选区后的正文和插入点", () => {
    const onSend = vi.fn();
    render(<Composer onSend={onSend} />);
    const before = `${tsv}\n📎请比较：`;
    const after = "保留后文";
    fireEvent.change(input(), { target: { value: `${before}删掉${after}` } });
    input().setSelectionRange(before.length, before.length + 2);
    paste(tsv);
    input().setSelectionRange(0, 2);
    fireEvent.click(convert());
    expect(input().value).toBe(`${before}\n\n${markdown}\n\n${after}`);
    expect(input()).toHaveFocus();
    fireEvent.click(undo());
    expect(input().value).toBe(before + tsv + after);
    expect(input().selectionStart).toBe(before.length + tsv.length);
    expect(onSend).not.toHaveBeenCalled();
  });

  test("转换后全选重贴相同 TSV 仍走原生粘贴，手动编辑后不能覆盖新稿", () => {
    render(<Composer onSend={vi.fn()} />);
    paste(tsv);
    fireEvent.click(convert());
    expect(input().value).toBe(markdown);
    input().select();
    paste(tsv);
    expect(input().value).toBe(tsv);
    fireEvent.click(convert());
    fireEvent.change(input(), { target: { value: `${markdown}\n继续写` } });
    expect(screen.queryByText("撤销转换")).toBeNull();
    expect(input().value).toBe(`${markdown}\n继续写`);
  });

  test("不能把手动输入或无上传能力的混合剪贴板识别为纯表格粘贴", () => {
    render(<Composer onSend={vi.fn()} />);
    fireEvent.input(input(), { inputType: "insertText", target: { value: tsv } });
    expect(screen.queryByText("转为表格")).toBeNull();
    const getData = vi.fn(() => tsv);
    expect(fireEvent.paste(input(), { clipboardData: { getData, files: [new File([""], "a.png")] } })).toBe(true);
    fireEvent.input(input(), { inputType: "insertFromPaste", target: { value: tsv + tsv } });
    expect(getData).not.toHaveBeenCalled();
    expect(screen.queryByText("转为表格")).toBeNull();
  });

  test.each(["单行\t两列\n", "普通\n正文", "A,B\n1,2", "a\tb\n1\t2\t3", "a\tb\n\nc\td", 'a\tb\n1\t"未闭合', "\t\n\t"])(
    "不确定则保留原文：%j", (text) => {
      render(<Composer onSend={vi.fn()} />);
      paste(text);
      expect(input().value).toBe(text);
      expect(screen.queryByText("转为表格")).toBeNull();
    },
  );

  test("仅粘贴事件、浏览器改写、改后改回、切换同文草稿均不能复活旧操作", () => {
    const onSend = vi.fn();
    const { rerender } = render(<Composer onSend={onSend} draftKey="table-a" />);
    fireEvent.paste(input(), { clipboardData: { getData: () => tsv } });
    expect(screen.queryByText("转为表格")).toBeNull();
    paste(tsv, `${tsv}0`);
    expect(screen.queryByText("转为表格")).toBeNull();
    input().select();
    paste(tsv);
    expect(convert()).toBeInTheDocument();
    fireEvent.change(input(), { target: { value: `${tsv}!` } });
    fireEvent.change(input(), { target: { value: tsv } });
    expect(screen.queryByText("转为表格")).toBeNull();
    input().select();
    paste(`${tsv}\n`);
    fireEvent.click(convert());
    expect(undo()).toBeInTheDocument();
    writeDraft("table-b", markdown);
    rerender(<Composer onSend={onSend} draftKey="table-b" />);
    expect(input().value).toBe(markdown);
    expect(screen.queryByText("撤销转换")).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  test("输入法组字和候选确认优先，不转换也不发消息", () => {
    const onSend = vi.fn();
    render(<Composer onSend={onSend} />);
    fireEvent.compositionStart(input());
    paste(tsv);
    fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
    fireEvent.compositionEnd(input());
    expect(screen.queryByText("转为表格")).toBeNull();
    paste(tsv, tsv, true);
    expect(screen.queryByText("转为表格")).toBeNull();
    paste(tsv);
    expect(convert()).toBeInTheDocument();
    fireEvent.compositionStart(input());
    expect(screen.queryByText("转为表格")).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  test.each(["image/png", "application/pdf"])("混合 %s 和 TSV 时只走原附件流程", async (type) => {
    const onSend = vi.fn();
    const onUpload = vi.fn(async () => ({ kind: "file" as const, url: "/api/media/table" }));
    render(<Composer onSend={onSend} onUpload={onUpload} />);
    const file = new File(["abc"], "test", { type });
    const getData = vi.fn(() => tsv);
    expect(fireEvent.paste(input(), { clipboardData: { getData, files: [file] } })).toBe(false);
    await waitFor(() => expect(onUpload).toHaveBeenCalledWith(file, expect.any(Function)));
    expect(getData).not.toHaveBeenCalled();
    expect(input().value).toBe("");
    expect(screen.queryByText("转为表格")).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });
});
