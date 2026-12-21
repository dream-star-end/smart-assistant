import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../../ui/Button";
import { Textarea } from "../../../ui/Textarea";
import { checkDraft, fileBudget, saveDraft, snapshotDraft, unpackDraft } from "./draft";

type Props = {
  source: string;
  original: string;
  values: () => Record<string, unknown>;
  apply: (source: string) => void;
  validate: (source: string) => boolean;
};

function problem(error: unknown) {
  return error instanceof Error ? error.message : "操作未完成，请检查实验源码。";
}

// The enclosing message owns the revision. Keep only local, bounded undo
// history here; neither the transcript nor the user's account is edited.
export function StudioTools({ source, original, values, apply, validate }: Props) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const file = useRef<HTMLInputElement>(null);
  const pending = useRef(0);
  useLayoutEffect(() => () => { pending.current++; }, [source, original]);

  function edit(text: string | null, note = "") {
    pending.current++;
    setDraft(text);
    setStatus(note);
  }

  function capture() {
    return snapshotDraft(source, values());
  }

  function change(next: string, undo = false) {
    pending.current++;
    try {
      const ready = checkDraft(next, validate);
      // A valid revision may grow beyond the budget after a slider edit.
      // Do not strand the undo stack on an unimportable snapshot.
      let previous = source;
      if (!undo) {
        try {
          previous = checkDraft(capture(), validate);
        } catch {
          // The previously applied source remains the valid rollback target.
        }
      }
      apply(ready);
      setHistory((items) => undo ? items.slice(0, -1) : [...items.slice(-4), previous]);
      edit(null, undo ? "已撤销上一次应用。" : "仅当前视图已更新，原消息不变。");
    } catch (error) {
      setStatus(problem(error));
    }
  }

  async function read(chosen: File) {
    const token = ++pending.current;
    if (!/\.openui$/i.test(chosen.name) || chosen.size > fileBudget) {
      setStatus("请选择不超过 16 KB 的 .openui 文件。");
      return;
    }
    try {
      const text = await chosen.text();
      if (token === pending.current) edit(unpackDraft(text), "文件已读入编辑区，确认内容后再应用。");
    } catch {
      if (token === pending.current) setStatus("请检查文件是否为有效的 OpenUI 文本（最多 80 行）。");
    }
  }

  async function exportDraft(copy: boolean) {
    const token = ++pending.current;
    let ready: string;
    try {
      ready = checkDraft(draft ?? capture(), validate);
    } catch (error) {
      setStatus(problem(error));
      return;
    }
    try {
      if (copy) await navigator.clipboard.writeText("```openui\n" + ready + "\n```");
      else saveDraft(ready);
      if (token === pending.current) {
        setStatus(copy ? "已复制，可粘贴到新消息并说明想修改的地方。" : "已请求下载 experiment.openui。");
      }
    } catch {
      if (token === pending.current) setStatus(copy ? "无法访问剪贴板，请手动复制。" : "无法下载，请改用复制。");
    }
  }

  return (
    <div className="mt-3 border-t border-border pt-1 text-meta" data-oui-studio-tools="">
      <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => {
        pending.current++;
        setOpen(!open);
        setStatus("");
      }}>编辑与复用</Button>
      {open && (
        <div className="grid min-w-0 grid-cols-1 gap-2 pt-1">
          <p className="m-0 text-muted">
            本地修改不写回消息。{draft === null ? "保存或复制时会带上当前参数。" : "保存或复制以编辑区为准。"}
          </p>
          <Textarea aria-label="实验源码" rows={7} spellCheck={false} autoCorrect="off" autoCapitalize="off"
            className="min-w-0 resize-y font-mono" value={draft ?? source}
            onChange={(event) => {
              const next = event.target.value;
              if (next.length > fileBudget + 32) {
                pending.current++;
                setStatus("内容过长，未替换编辑区。");
              } else edit(next);
            }} />
          <div className="flex flex-wrap gap-1.5">
            <Button variant="primary" size="sm" disabled={draft === null} onClick={() => change(draft ?? source)}>应用修改</Button>
            <Button size="sm" disabled={!history.length} onClick={() => change(history[history.length - 1], true)}>撤销</Button>
            <Button size="sm" onClick={() => change(original)}>恢复原版</Button>
            <Button size="sm" onClick={() => {
              try {
                const updated = snapshotDraft(unpackDraft(draft ?? source), values());
                edit(unpackDraft(updated), "已将当前参数写入同名变量，未自动应用。");
              } catch (error) {
                setStatus(problem(error));
              }
            }}>写入当前参数</Button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <input hidden type="file" accept=".openui" ref={file} aria-label="选择实验文件" onChange={(event) => {
              const item = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (item) void read(item);
            }} />
            <Button size="sm" onClick={() => file.current?.click()}>读取文件</Button>
            <Button size="sm" onClick={() => void exportDraft(false)}>保存文件</Button>
            <Button size="sm" onClick={() => void exportDraft(true)}>复制到对话</Button>
          </div>
          <p className="m-0 text-muted" role="status">{status}</p>
        </div>
      )}
    </div>
  );
}
