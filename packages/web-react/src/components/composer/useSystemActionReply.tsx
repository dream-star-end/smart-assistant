import { CheckCircle2, ShieldAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useToolCardActions } from "../../lib/chat/tool/context";
import { isConfirmationReply, replyCard, sendSystemActionReply } from "../../lib/systemActionReply";
import type { BuildModeMessageLike } from "../../lib/sessionBuildMode";
import { useChatLiveContext } from "../../hooks/chatLiveContext";
import { useToast } from "../ui";

export function useSystemActionReply(
  session: string | undefined,
  agent: string | undefined,
  rows: readonly BuildModeMessageLike[] | null | undefined,
  value: string,
  enabled: boolean,
) {
  const actions = useToolCardActions().systemActions;
  const chat = useChatLiveContext();
  const toast = useToast();
  const [armed, arm] = useState<ReturnType<typeof replyCard>>(null);
  const [pending, setPending] = useState(false);
  const current = useRef<typeof armed>(null);
  const locked = useRef(false);
  const exact = enabled && armed && isConfirmationReply(value);
  const bound = exact && armed?.detail.replySessionId === session && armed?.detail.replyAgentId === agent ? armed : null;
  // The app shell can lag the socket; check the live thread again before
  // submitting the proof, not just the snapshot at the last React render.
  function activeCard() {
    if (chat && (chat.demo || chat.activeId !== session)) return null;
    return replyCard(actions, session, agent, chat ? chat.source.getMessages(session) : rows);
  }
  useLayoutEffect(() => {
    current.current = bound;
    if (!bound && armed) arm(null);
    return () => { current.current = null; };
  }, [bound, armed, actions, session]);
  useLayoutEffect(() => { arm(null); }, [session, agent, actions]);
  useLayoutEffect(() => {
    if (!bound) return;
    const timer = window.setTimeout(() => arm(old => old === bound ? null : old),
      Math.max(0, bound.detail.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [bound]);

  // Only actual typing or direct keyboard deletion in the foreground can arm
  // the visible alternative send button. History, predictions, paste, composer
  // prefill and restores never constitute an approval gesture.
  function onInput(event: InputEvent, next: string) {
    const inputType = typeof event?.inputType === "string" ? event.inputType : "";
    const allowedInputType =
      ["insertText", "insertCompositionText", "insertFromComposition", "insertReplacementText"].includes(inputType) ||
      inputType.startsWith("delete");
    const candidate = enabled && event.isTrusted && !document.hidden && isConfirmationReply(next) &&
      allowedInputType
      ? activeCard() : null;
    arm(candidate?.available() ? candidate : null);
  }

  const live = useRef<() => boolean>(() => false);
  useLayoutEffect(() => {
    live.current = () => Boolean(bound && !document.hidden && current.current === bound &&
      activeCard() === bound);
    return () => { live.current = () => false; };
  });
  async function send(trusted: boolean, notifyAgent: (id: string, sessionId: string) => unknown) {
    if (!trusted || !session || !actions || !bound || locked.current || !live.current()) return false;
    locked.current = true;
    setPending(true);
    try {
      const received = await sendSystemActionReply(actions, bound, () => current.current === bound && live.current());
      if (!received) return false;
      // The owner's decision is complete. Chat delivery has independent
      // billing/availability checks; never resubmit the action on a send error.
      try {
        if (current.current !== bound || await notifyAgent(bound.detail.id, session) === false) {
          toast("操作已有回执，消息未发给 Agent。请查看卡片，无需再次确认。", "info");
        }
      } catch {
        toast("操作已有回执，消息送达未核实。请查看卡片，无需再次确认。", "info");
      }
      return true;
    } finally {
      locked.current = false;
      setPending(false);
      arm(old => old === bound ? null : old);
    }
  }
  const preview = bound?.detail.preview;
  const high = Boolean(preview && (preview.destructive || preview.riskTier === "high"));
  const price = preview?.price;
  const amount = price?.kind === "fixed" && price.amountFen ? BigInt(price.amountFen) : null;
  const priceText = price
    ? [
        price.label
          ? `${price.label}${amount !== null ? ` · ${amount / 100n}.${String(amount % 100n).padStart(2, "0")} ${price.unit === "credits" ? "积分" : "元"}` : ""}`
          : "",
        ...(price.rates?.map(({ label, value }) => `${label} ${value}`) ?? []),
        price.note ?? "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const banner = preview && (
    <output
      aria-live="polite"
      className={
        high
          ? "block rounded-t-2xl border-b border-border/60 bg-[color-mix(in_srgb,var(--danger)_4.5%,transparent)] px-3.5 py-2.5 sm:px-4 dark:bg-[color-mix(in_srgb,var(--danger)_9%,transparent)]"
          : "block rounded-t-2xl border-b border-border/60 bg-accent-soft/60 px-3.5 py-2.5 sm:px-4"
      }
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {high ? (
            <ShieldAlert size={14} className="shrink-0 text-danger" aria-hidden />
          ) : (
            <CheckCircle2 size={14} className="shrink-0 text-accent" aria-hidden />
          )}
          <strong
            className={
              high
                ? "min-w-0 truncate text-meta font-semibold text-danger"
                : "min-w-0 truncate text-meta font-semibold text-fg"
            }
          >
            {high ? "高风险 · " : ""}发送即确认：{preview.title}
          </strong>
        </div>
        <button
          type="button"
          disabled={pending}
          onClick={() => arm(null)}
          className="shrink-0 rounded-md px-2 py-0.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:min-h-9"
        >
          仅发消息
        </button>
      </div>
      {(preview.scope.trim() || priceText || preview.consequences.length > 0) && (
        <div className="mt-1 max-h-[16dvh] space-y-0.5 overflow-auto text-caption leading-relaxed text-muted">
          {(preview.scope.trim() || priceText) && (
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 break-words">
              {preview.scope.trim() && (
                <span className="font-medium text-fg/90">{preview.scope}</span>
              )}
              {preview.scope.trim() && priceText && (
                <span className="text-faint" aria-hidden>
                  ·
                </span>
              )}
              {priceText && <span>{priceText}</span>}
            </div>
          )}
          {preview.consequences.length > 0 && (
            <p className="break-words text-muted">{preview.consequences.join(" ")}</p>
          )}
        </div>
      )}
      <p className="mt-1 text-micro text-faint">
        确认后将消息发给 Agent 核对结果，按当前模型计费。
      </p>
    </output>
  );
  return { onInput, send, armed: Boolean(bound), high, pending, banner };
}
