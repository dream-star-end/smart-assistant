import { useLayoutEffect, useRef, useState } from "react";
import { useToolCardActions } from "../../lib/chat/tool/context";
import { isConfirmationReply, replyCard, sendSystemActionReply } from "../../lib/systemActionReply";
import type { BuildModeMessageLike } from "../../lib/sessionBuildMode";
import { useChatLiveContext } from "../../hooks/chatLiveContext";
import { Alert, useToast } from "../ui";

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

  // Only actual typing in the foreground can arm the visible alternative
  // send button. History, predictions, paste, composer prefill and restores
  // never constitute an approval gesture.
  function onInput(event: InputEvent, next: string) {
    const candidate = enabled && event.isTrusted && !document.hidden && isConfirmationReply(next) &&
      ["insertText", "insertCompositionText", "insertFromComposition", "insertReplacementText"].includes(event.inputType)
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
  const high = preview?.destructive || preview?.riskTier === "high";
  const price = preview?.price;
  const amount = price?.kind === "fixed" && price.amountFen ? BigInt(price.amountFen) : null;
  const banner = preview && (
    <Alert tone={high ? "danger" : "info"} density="compact" live="polite" className="mx-3 mt-2 text-caption">
      <div className="flex items-center justify-between gap-2">
        <strong className={high ? "min-w-0 break-words text-danger" : "min-w-0 break-words text-fg"}>{high ? "高风险 · " : ""}发送即确认：{preview.title}</strong>
        <button type="button" disabled={pending} className="-my-1 min-h-11 shrink-0 px-1 underline" onClick={() => arm(null)}>仅发消息</button>
      </div>
      <div className="my-1 max-h-[22dvh] space-y-1 overflow-auto break-words text-fg">
        <p>{preview.scope}</p>
        <p>{price?.label}
          {amount !== null && ` · ${amount / 100n}.${String(amount % 100n).padStart(2, "0")} ${price?.unit === "credits" ? "积分" : "元"}`}
          {price?.rates?.map(({ label, value }) => " · " + label + " " + value).join("")}
          {price?.note && " · " + price.note}
        </p>
        <p className="text-muted">{preview.consequences.join(" ")}</p>
      </div>
      <p className="text-muted">确认后将消息发给 Agent 核对结果，按当前模型计费。</p>
    </Alert>
  );
  return { onInput, send, armed: Boolean(bound), pending, banner };
}
