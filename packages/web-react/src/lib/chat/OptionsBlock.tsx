import { Check } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { chatInteractionUnavailableText, useChatInteraction } from "./tool/context";
import { OptionsGroupFooter, OptionsGroupProvider, useOptionsGroup, useOptionsGroupSnapshot } from "./optionsGroup";

// ── ```options 选择卡片 ──────────────────────────────────────────────────────
// AI 提问时输出 {"question","multi"?,"options":[{"label","desc"?}]} 的 options 代码块,
// 渲染为可点击选项卡:非流式单选点击即发「我选择:<label>」;多选勾选后点「确认选择」。
// 流式期点选只暂存,由组页脚显式发送。无 ChatInteractionContext(历史/demo)
// 或 JSON 半截时回退纯展示。

import {
  type ParsedOptionsItem,
  parseOptionsBlocks,
} from "../optionsBlock";

function detectFollowingUserAnswer(el: HTMLElement | null): string | null {
  const assistantRow = el?.closest<HTMLElement>('[data-testid="assistant-row"]');
  if (!assistantRow) return null;
  const root =
    assistantRow.closest<HTMLElement>('[data-testid="timeline-short-list"], [data-testid="message-list"]') ??
    assistantRow.parentElement?.parentElement;
  if (!root) return null;
  const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="assistant-row"], [data-testid="user-row"]'));
  const idx = rows.indexOf(assistantRow);
  if (idx < 0) return null;
  for (let i = idx + 1; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.getAttribute("data-testid") === "user-row") {
      const text = row.querySelector<HTMLElement>('[data-testid="message-text"]')?.textContent?.trim() ?? "";
      if (/^我选择[:：]/.test(text)) return text.replace(/^我选择[:：]/, "").trim() || text;
      if (/^我的选择[:：]/.test(text)) return text.replace(/^我的选择[:：]/, "").trim() || "已作答";
      return text ? "已通过后续消息回复" : "已作答";
    }
  }
  return null;
}

function OptionsCardItem({ parsed, readOnly }: { parsed: ParsedOptionsItem; readOnly?: boolean }) {
  const { sendUserText, busy, reason } = useChatInteraction();
  const group = useOptionsGroup();
  const groupSnap = useOptionsGroupSnapshot();
  const blockKey = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [sentLocal, setSentLocal] = useState<string | null>(null);
  const [historyAnswer, setHistoryAnswer] = useState<string | null>(null);
  const [reopenedHistory, setReopenedHistory] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [customNote, setCustomNote] = useState("");
  const composingRef = useRef(false);

  // 刷新或切回历史会话时，若该条助手消息后方已存在用户回复，则默认判定为历史已作答态，防止单选误触重发。
  useEffect(() => {
    if (readOnly || sentLocal !== null) return;
    void busy; // Re-scan the adjacent DOM when sending starts or finishes.
    const found = detectFollowingUserAnswer(cardRef.current);
    setHistoryAnswer(found);
  }, [readOnly, sentLocal, busy]);

  // 注册到消息级分组(多题聚合作答的前提;流式半截时不注册,解析成功即补登)。
  // 用 layout effect:passive effect 在 commit 之后才跑,中间那帧里块已可点、分组还没数到它,
  // 点选会误走「单块点击即发」(t-839 OG-01 实证:三题消息第一题被单独发出)。
  useLayoutEffect(() => {
    if (readOnly || !group) return;
    group.register(blockKey, { question: parsed.question, multi: parsed.multi });
    return () => group.unregister(blockKey);
    // question/multi 变化(流式补全)时重登;blockKey 稳定。
  }, [group, blockKey, parsed, readOnly]);

  // 同消息多题 → 聚合模式:点选只记录,由 GroupFooter 统一发送。
  // 流式(live)期间即使目前只注册到 1 块也不走点击即发——长回合中途就会贴卡,
  // 后继 options 的 JSON 也可能还是半截;点选永远可点,发送必须用户显式点页脚。
  // 流式期点过、流式结束后也留在聚合模式(点选不丢,由页脚显式发出)。
  // 非流式单题(或无分组)保持点击即发/块内确认。口径统一取 snapshot.grouped。
  const streaming = groupSnap?.live === true;
  const grouped = !!group && (groupSnap?.grouped ?? false);
  const groupEntry = groupSnap?.entries.find((e) => e.key === blockKey);
  const lockedByHistory = !streaming && historyAnswer !== null && !reopenedHistory;
  const sent = sentLocal !== null || (groupSnap?.sent ?? false) || lockedByHistory;
  const sentText =
    sentLocal ??
    (groupEntry?.labels.length ? groupEntry.labels.join("、") : null) ??
    (lockedByHistory ? historyAnswer : null);
  const interactive = !readOnly && !!sendUserText && !sent;
  // 生产里 busy===sending===live;流式期忽略 busy,否则长回合选项卡仍不可点。
  // 非流式仍尊重 busy(历史卡在新回合进行中不可点)。
  const blockedByBusy = !!busy && !streaming;

  const report = (labels: string[]) => group?.setAnswer(blockKey, labels);
  // 点击时刻直接读 store:同一 commit 里兄弟块刚注册完、本块还没因快照变化重渲时,
  // 渲染期算出的 grouped 可能还是旧值(单块),读 store 才不会误走「点击即发」。
  const groupedNow = () => !!group && group.getSnapshot().grouped;
  const trimmedNote = customNote.trim();
  const formatPick = (base: string) => (trimmedNote ? `${base}（补充：${trimmedNote}）` : base);

  const choose = (i: number) => {
    if (!interactive || blockedByBusy) return;
    const label = parsed.options[i].label;
    const inGroup = groupedNow();
    if (parsed.multi) {
      setPicked((p) => {
        const n = new Set(p);
        if (n.has(i)) n.delete(i);
        else n.add(i);
        if (inGroup) report([...n].sort((a, b) => a - b).map((x) => parsed.options[x].label));
        return n;
      });
    } else if (inGroup || noteOpen) {
      // 聚合模式或已展开「补充说明后再发」的单选：先选中选项，再显式点击发送防误触直发。
      setPicked(new Set([i]));
      if (inGroup) report([label]);
    } else {
      const display = formatPick(label);
      setSentLocal(display);
      sendUserText?.(`我选择:${display}`);
    }
  };
  const confirmSelection = () => {
    if (!interactive || blockedByBusy || picked.size === 0 || groupedNow()) return;
    const labels = [...picked].sort((a, b) => a - b).map((i) => parsed.options[i].label).join("、");
    const display = formatPick(labels);
    setSentLocal(display);
    sendUserText?.(`我选择:${display}`);
  };
  const sendCustomNote = () => {
    if (!interactive || blockedByBusy || !trimmedNote || groupedNow()) return;
    setSentLocal(trimmedNote);
    sendUserText?.(trimmedNote);
  };
  const deferSingleSend = !parsed.multi && (noteOpen || picked.size > 0);
  return (
    <div ref={cardRef} className="oc-surface-card my-2.5 flex flex-col gap-3 rounded-2xl p-3.5 not-prose">
      {(parsed.question || parsed.options.length > 0) && (
        <div className="flex items-start justify-between gap-3 px-0.5">
          {parsed.question ? (
            <p className="text-section font-semibold leading-snug text-fg">{parsed.question}</p>
          ) : (
            <span />
          )}
          <span className="oc-surface-recessed shrink-0 rounded-full border border-border/70 px-2.5 py-0.5 text-micro font-medium text-muted">
            {parsed.multi ? "可多选" : "单选"}
          </span>
        </div>
      )}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {parsed.options.map((o, i) => {
          const chosen = parsed.multi || grouped || deferSingleSend ? picked.has(i) : sentText === o.label || (trimmedNote ? sentText === formatPick(o.label) : false);
          const canClick = interactive && !blockedByBusy;
          const badgeChar = i < 26 ? String.fromCharCode(65 + i) : String(i + 1);
          return (
            <button
              key={`${i}-${o.label}`}
              type="button"
              disabled={!canClick}
              onClick={() => choose(i)}
              className={
                `group/opt relative flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition-all duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 ${chosen
                  ? "border-accent bg-accent-soft shadow-soft ring-1 ring-accent/20"
                  : canClick
                    ? "oc-surface-card-hover border-border bg-elevated/90 hover:border-accent/45 hover:bg-surface"
                    : "border-border/80 bg-elevated/70"}${!canClick ? " cursor-default opacity-80" : " oc-btn-tactile cursor-pointer"}`
              }
            >
              <span
                aria-hidden="true"
                className={
                  `mt-0.5 flex size-4 shrink-0 items-center justify-center border font-mono text-micro font-semibold transition-all duration-150 ${parsed.multi ? "rounded-xs " : "rounded-full "}${chosen
                    ? "border-accent bg-accent text-accent-fg shadow-soft"
                    : "border-border-strong/70 bg-surface text-faint group-hover/opt:border-accent/50 group-hover/opt:text-accent"}`
                }
              >
                {chosen ? <Check size={11} strokeWidth={2.75} className="oc-check-pop" /> : badgeChar}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium leading-snug text-fg">{o.label}</span>
                {o.desc && <span className="mt-0.5 block text-caption leading-snug text-muted">{o.desc}</span>}
              </span>
            </button>
          );
        })}
      </div>
      {interactive && !grouped && (
        <div className="flex flex-col gap-2 border-t border-border/60 px-0.5 pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={noteOpen}
              disabled={blockedByBusy}
              onClick={() => setNoteOpen((v) => !v)}
              className="rounded-md px-1.5 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40 [@media(hover:none)]:min-h-11"
            >
              {noteOpen ? "收起补充说明" : "补充说明后再发"}
            </button>
            {(parsed.multi || deferSingleSend) && (
              <button
                type="button"
                data-testid={parsed.multi ? undefined : "options-confirm-single"}
                disabled={picked.size === 0 || blockedByBusy}
                onClick={confirmSelection}
                className="oc-btn-tactile oc-btn-accent-craft ml-auto rounded-lg bg-accent px-3.5 py-1.5 text-meta font-medium text-accent-fg transition-opacity disabled:opacity-40 [@media(hover:none)]:min-h-11"
              >
                {parsed.multi ? `确认选择${picked.size > 0 ? `(${picked.size})` : ""}` : "发送选择"}
              </button>
            )}
          </div>
          {noteOpen && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                aria-label="补充说明"
                value={customNote}
                disabled={blockedByBusy}
                onChange={(e) => setCustomNote(e.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    if (picked.size > 0) {
                      e.preventDefault();
                      confirmSelection();
                    } else if (!parsed.multi && trimmedNote) {
                      e.preventDefault();
                      sendCustomNote();
                    }
                  }
                }}
                placeholder="选填：先点选上方选项并输入补充要求，再点击发送"
                className="oc-field-control min-w-0 flex-1 rounded-lg border border-border-control/30 px-3 py-1.5 text-base text-fg outline-none placeholder:text-fg/40 placeholder:text-sm focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/20 md:text-meta"
              />
              {trimmedNote && (
                <button
                  type="button"
                  disabled={blockedByBusy}
                  onClick={sendCustomNote}
                  className="oc-btn-tactile oc-btn-secondary-craft shrink-0 rounded-lg border border-border bg-surface px-3 py-1.5 text-caption font-medium text-fg hover:bg-hover disabled:opacity-40 [@media(hover:none)]:min-h-11"
                >
                  直接发送说明
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {sent && sentText && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-0.5 pt-2 text-caption text-faint">
          <p className="min-w-0 truncate">已选择:{sentText}</p>
          {lockedByHistory && !readOnly && !!sendUserText && !busy && (
            <button
              type="button"
              data-testid="options-reopen-history"
              onClick={() => setReopenedHistory(true)}
              className="oc-btn-tactile shrink-0 rounded-md px-2 py-0.5 font-medium text-accent transition-colors hover:bg-accent-soft [@media(hover:none)]:min-h-11"
            >
              重新选择
            </button>
          )}
        </div>
      )}
      {grouped && !sent && (groupEntry?.labels.length ?? 0) > 0 && (
        <p className="border-t border-border/60 px-0.5 pt-2 text-caption text-faint">已选:{groupEntry?.labels.join("、")}(可在下方发送选择)</p>
      )}
      {/* 没有发送能力时说清原因:demo 是「演示模式仅供浏览」,不再笼统一句「此会话中不可交互」(D-08)。 */}
      {!readOnly && !sendUserText && (
        <p className="px-0.5 text-caption text-faint">{chatInteractionUnavailableText(reason)}</p>
      )}
      {/* 新回合进行中历史选项卡不可点:说明原因,而不是只把选项压成 opacity-80 让人干等。 */}
      {interactive && blockedByBusy && (
        <output className="block px-0.5 text-caption text-faint">等待当前回合结束后可选择</output>
      )}
    </div>
  );
}

export function OptionsBlock({ code, readOnly }: { code: string; readOnly?: boolean }) {
  const outerGroup = useOptionsGroup();
  const parsed = useMemo(() => parseOptionsBlocks(code), [code]);

  if (!parsed) {
    return (
      <pre className="overflow-auto rounded-lg bg-code px-3 py-2 font-mono text-meta text-fg">{code}</pre>
    );
  }

  const content = (
    <>
      {parsed.items.map((item, idx) => (
        <OptionsCardItem key={`${idx}-${item.question ?? ""}`} parsed={item} readOnly={readOnly} />
      ))}
      {parsed.trailing ? (
        <p className="whitespace-pre-wrap text-body leading-relaxed text-fg">{parsed.trailing}</p>
      ) : null}
    </>
  );

  // 未包外层分组（单独挂载测试或无 Provider 上下文）且同块拆出 ≥2 题时，就地补组上下文避免误触即发。
  if (!outerGroup && !readOnly && parsed.items.length >= 2) {
    return (
      <OptionsGroupProvider>
        {content}
        <OptionsGroupFooter />
      </OptionsGroupProvider>
    );
  }
  return content;
}

