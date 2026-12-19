import { Copy } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { hasVisibleAssistantContent } from "../../lib/assistantVisibleContent";
import type { ChatMessage } from "../../lib/chat/model";
import { prepareShareMessages, selectShareMessages } from "../../lib/chat/shareCard";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";
import { Textarea } from "../ui/Textarea";

type Snapshot = { messages: readonly ChatMessage[]; sending: boolean };
type Turn = { number: number; question: ChatMessage; answer: ChatMessage };

// 先由分享选择器归轮、筛最终正文，再按真实提问编号。缺答留号，不让下一轮补位。
function relayTurns({ messages, sending }: Snapshot) {
  const rows = selectShareMessages(messages, "all", sending);
  const turns: Turn[] = [];
  let total = 0;
  for (const [i, question] of rows.entries()) {
    if (question.role !== "user") continue;
    total++;
    const answer = rows[i + 1];
    if (
      answer?.role !== "assistant" || question._userPayloadDeferred || question._payloadDeferred ||
      question.status === "sending" || question.status === "error" || answer._payloadDeferred ||
      answer._truncated || answer._partial || answer._completed === false ||
      (answer._dispatchOutcome && answer._dispatchOutcome !== "completed") ||
      !hasVisibleAssistantContent(answer.text)
    ) continue;
    turns.push({ number: total, question, answer });
  }
  return { turns, total };
}

async function relayMarkdown(chosen: readonly Turn[]) {
  const rows = await prepareShareMessages(chosen.flatMap(({ question, answer }) => [question, answer]));
  const blocks = ["# 接力摘录（按已加载的提问编号）"];
  for (const [i, turn] of chosen.entries()) {
    const answer = rows[2 * i + 1].text;
    if (!answer.trim()) return null;
    blocks.push(`## 第 ${turn.number} 轮`, "### 用户", rows[2 * i].text, "### 助手", answer);
  }
  // textarea 的 value 统一使用 LF，剪贴板也必须逐字一致。
  return blocks.join("\n\n").replace(/\r\n?/g, "\n");
}

export function ShareRelay({ snapshot }: { snapshot: Snapshot }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button ref={trigger} size="sm" variant="ghost" className="shrink-0 px-2 text-accent"
        aria-haspopup="dialog" onClick={() => setOpen(true)}>
        接力摘录
      </Button>
      {open && (
        <RelayDialog snapshot={snapshot} onClose={() => setOpen(false)} restoreFocus={() => trigger.current?.focus()} />
      )}
    </>
  );
}

function RelayDialog({ snapshot, onClose, restoreFocus }: {
  snapshot: Snapshot;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const { turns, total } = useMemo(() => relayTurns(snapshot), [snapshot]);
  const [selected, setSelected] = useState<ReadonlySet<number>>(() => new Set());
  const [note, setNote] = useState("");
  const [feedback, setFeedback] = useState("");
  const noteId = useId();
  const previewId = useId();
  const preview = useRef<HTMLTextAreaElement>(null);
  const copyRequest = useRef(0);
  const chosen = useMemo(() => turns.filter((turn) => selected.has(turn.number)), [turns, selected]);
  const [prepared, setPrepared] = useState<{ source: Turn[]; body: string | null } | null>(null);

  // 仅转换勾选的正文；勾选一变立即撤下旧预览，不等异步转换或 effect 清理。
  useEffect(() => {
    if (!chosen.length) return;
    let active = true;
    void relayMarkdown(chosen).then(
      (body) => { if (active) setPrepared({ source: chosen, body }); },
      () => { if (active) setPrepared({ source: chosen, body: null }); },
    );
    return () => { active = false; };
  }, [chosen]);

  // 输入接续要求、异步预览和复制回执均不必重绘整份长列表。
  const options = useMemo(
    () => turns.map(({ number, question }) => (
      <Checkbox
        key={number}
        className="flex min-h-11 w-full items-center rounded-lg px-2 hover:bg-hover"
        label={<span className="block truncate">第 {number} 轮 · {question.text.slice(0, 120)}</span>}
        checked={selected.has(number)}
        onChange={() => {
          const next = new Set(selected);
          if (next.has(number)) next.delete(number);
          else next.add(number);
          copyRequest.current++;
          setSelected(next);
          setFeedback("");
        }}
      />
    )),
    [turns, selected],
  );

  const body = prepared?.source === chosen ? prepared.body : undefined;
  const instruction = note.trim();
  const markdown = body ? body + (instruction ? `\n\n## 接续要求\n\n${instruction}` : "") : "";
  const copy = async () => {
    const field = preview.current;
    if (!field || !markdown || field.value !== markdown) return;
    const request = ++copyRequest.current;
    const current = () => request === copyRequest.current && preview.current === field && field.value === markdown;
    try {
      await navigator.clipboard.writeText(markdown);
      if (current()) setFeedback("摘录已复制，可粘贴到新会话。");
    } catch {
      if (!current()) return;
      field.focus();
      field.select();
      setFeedback("无法自动复制，请在预览框中手动复制。");
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      onCloseAutoFocus={(event) => { event.preventDefault(); restoreFocus(); }}
      title="接力摘录"
      description="仅含打开分享时已加载的完整问答。可跨轮勾选，复制后粘贴到新会话。"
      mobile="fullscreen"
      footer={
        <>
          <output className="self-center text-meta text-muted">
            {body === null ? "无法生成摘录，请重新选择问答。" : feedback}
          </output>
          <Button variant="primary" onClick={() => void copy()} disabled={!markdown}>
            <Copy size={15} strokeWidth={1.75} aria-hidden />
            复制摘录
          </Button>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-3">
        <p className="text-meta text-muted" aria-live="polite">
          已加载 {total} 轮 · 可选 {turns.length} 轮 · 已选 {selected.size} 轮
        </p>
        {turns.length ? (
          <>
            <div className="oc-surface-recessed max-h-48 overflow-y-auto rounded-xl p-1">
              {options}
            </div>
            <label htmlFor={noteId} className="space-y-1 text-body font-medium text-fg">
              <span className="block">接续要求（可选）</span>
              <Input
                id={noteId}
                value={note}
                placeholder="例如：请接着核对第 4 轮的数据"
                onChange={(event) => {
                  copyRequest.current++;
                  setNote(event.target.value);
                  setFeedback("");
                }}
              />
            </label>
            <label htmlFor={previewId} className="space-y-1 text-body font-medium text-fg">
              <span className="block">Markdown 预览</span>
              <Textarea
                id={previewId}
                ref={preview}
                rows={6}
                readOnly
                spellCheck={false}
                className="block font-normal"
                value={markdown}
                placeholder={body === null ? "" : chosen.length ? "正在整理摘录…" : "勾选问答后即可预览和复制"}
              />
            </label>
          </>
        ) : (
          <p className="text-body text-muted">暂无可摘录的完整问答。请等回答完成或加载更多对话后，重新打开分享。</p>
        )}
      </div>
    </Modal>
  );
}
