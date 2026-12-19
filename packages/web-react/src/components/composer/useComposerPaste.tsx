import { useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type RefObject } from "react";
import type { ComposerProps } from "../Composer";
import { clipboardFiles } from "../chat/composerSteeringHelper";
import { Button } from "../ui/Button";

// Excel 会给多行单元格加引号，双写内部引号。逐字段连续匹配，不能跳过坏字段或补齐短行。
function parseTable(text: string) {
  const field = /(?:"((?:[^"]|"")*)"|([^\t\n"]*))(\t|\n|$)/y;
  const rows: string[][] = [];
  let row: string[] = [];
  for (;;) {
    const match = field.exec(text);
    if (!match) return null;
    row.push(match[1]?.replace(/""/g, '"') ?? match[2]);
    if (match[3] === "\t") continue;
    if (row.length < 2 || (rows.length && row.length !== rows[0].length)) return null;
    rows.push(row);
    if (field.lastIndex === text.length) break;
    row = [];
  }
  return rows.length > 1 ? rows : null;
}

function markdown(rows: string[][], before: string, after: string) {
  const escapeCell = (s: string) => s.replace(/[\\|]/g, "\\$&").replace(/\n/g, "<br>");
  const lines = rows.map((row) => `| ${row.map(escapeCell).join(" | ")} |`);
  lines.splice(1, 0, `| ${rows[0].map(() => "---").join(" | ")} |`);
  // 给表格留出块边界，避免 GFM 将后文吞进最后一行。
  const left = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const right = !after || after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
  return left + lines.join("\n") + right;
}

type Paste = { start: number; end: number; text: string };
type Edit =
  | { value: string; undo: false; start: number; end: number; rows: string[][] }
  | { value: string; undo: true; original: string; end: number };

export function useComposerPaste(
  { draftKey, buildModeKey, disabled, onUpload }: Pick<ComposerProps, "draftKey" | "buildModeKey" | "disabled" | "onUpload">,
  ref: RefObject<HTMLTextAreaElement | null>, value: string, setValue: (text: string) => void,
  composing: boolean, onFiles: (files: File[]) => Promise<void>,
) {
  const pending = useRef<Paste | null>(null);
  const caret = useRef<number | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  // 相同正文也可能来自另一份草稿；转换和撤销只属于当时的输入环境。
  const owner = useRef({ draftKey, buildModeKey, composing, disabled });
  useLayoutEffect(() => {
    const prev = owner.current;
    if (prev.draftKey === draftKey && prev.buildModeKey === buildModeKey &&
        prev.composing === composing && prev.disabled === disabled) return;
    owner.current = { draftKey, buildModeKey, composing, disabled };
    pending.current = null;
    caret.current = null;
    setEdit(null);
  }, [draftKey, buildModeKey, composing, disabled]);
  // 正文只由受控草稿写入。直接 setRangeText 会绕过 React 的值追踪，吞掉下一次同文粘贴。
  useLayoutEffect(() => {
    pending.current = null;
    const pos = caret.current;
    caret.current = null;
    if (pos !== null && ref.current?.value === value) ref.current.setSelectionRange(pos, pos);
  }, [ref, value]);
  if (edit && edit.value !== value) setEdit(null);

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    pending.current = null;
    const data = e.clipboardData;
    if (!data || e.defaultPrevented) return;
    const files = onUpload ? clipboardFiles(data) : [];
    if (files.length) {
      e.preventDefault();
      void onFiles(files);
      return;
    }
    if (composing || disabled || e.currentTarget.value !== value || data.files?.length || data.types?.includes("Files")) return;
    if (Array.from(data.items ?? []).some((item) => item.kind === "file")) return;
    const raw = data.getData?.("text/plain");
    // 大段文本只走原生粘贴，不让表格识别阻塞输入。
    if (!raw || raw.length > 65_536 || !raw.includes("\t") || !/[\r\n]/.test(raw) || !raw.trim()) return;
    const { selectionStart: start, selectionEnd: end } = e.currentTarget;
    pending.current = { start, end, text: raw.replace(/\r\n?/g, "\n") };
  };

  // 不接管文本，只认紧随其后的原生粘贴结果，不能按内容搜索同名片段。
  const confirm = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const paste = pending.current;
    pending.current = null;
    if (!paste) return;
    const event = e.nativeEvent as InputEvent;
    if (event.inputType !== "insertFromPaste" || event.isComposing) return;
    const { start, end, text } = paste;
    if (e.target.value !== value.slice(0, start) + text + value.slice(end)) return;
    const rows = parseTable(text);
    if (rows) setEdit({ value: e.target.value, start, end: start + text.length, rows, undo: false });
  };

  const apply = () => {
    const el = ref.current;
    if (!edit || composing || disabled || !el || el.value !== edit.value || value !== edit.value) return;
    if (edit.undo) {
      caret.current = edit.end;
      setEdit(null);
      setValue(edit.original);
    } else {
      const before = value.slice(0, edit.start);
      const after = value.slice(edit.end);
      const table = markdown(edit.rows, before, after);
      const next = before + table + after;
      caret.current = before.length + table.length;
      setEdit({ value: next, original: value, end: edit.end, undo: true });
      setValue(next);
    }
    el.focus({ preventScroll: true });
  };

  const tableAction = edit && (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-meta text-muted" aria-live="polite">
      <span>{edit.undo ? "已转为 Markdown 表格" : "首行作为表头"}</span>
      <Button type="button" variant="link" size="sm" onClick={apply}>
        {edit.undo ? "撤销转换" : "转为表格"}
      </Button>
    </div>
  );
  return { confirm, onPaste, tableAction };
}
