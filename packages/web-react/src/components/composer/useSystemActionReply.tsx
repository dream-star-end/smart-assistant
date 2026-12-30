import type { SystemActionPreview } from "@openclaude/protocol/browser";
import { ArrowRight, CheckCircle2, ShieldAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useToolCardActions } from "../../lib/chat/tool/context";
import { isConfirmationReply, replyCard, sendSystemActionReply } from "../../lib/systemActionReply";
import type { BuildModeMessageLike } from "../../lib/sessionBuildMode";
import { useChatLiveContext } from "../../hooks/chatLiveContext";
import { Preview, RISK_META, resolveRiskTier } from "../iui/SystemActionPreview";
import { Badge, Button, Modal, useToast } from "../ui";

interface CompactChangeItem {
  label: string;
  before?: string;
  after: string;
}

function extractBannerChanges(preview: SystemActionPreview): {
  items: CompactChangeItem[];
  extraCount: number;
} {
  const all: CompactChangeItem[] = [];
  const usedAfter = new Set<number>();
  for (const b of preview.before) {
    const matchIdx = preview.after.findIndex(
      (a, idx) => !usedAfter.has(idx) && a.label === b.label,
    );
    if (matchIdx >= 0) {
      usedAfter.add(matchIdx);
      const a = preview.after[matchIdx]!;
      if (b.value !== a.value) {
        all.push({
          label: b.label,
          before: b.value || "未设置",
          after: a.value || "清空",
        });
      }
    } else {
      all.push({ label: b.label, after: b.value || "未设置" });
    }
  }
  for (let i = 0; i < preview.after.length; i++) {
    if (usedAfter.has(i)) continue;
    const a = preview.after[i]!;
    all.push({ label: a.label, after: a.value || "清空" });
  }
  return {
    items: all.slice(0, 3),
    extraCount: Math.max(0, all.length - 3),
  };
}

function isHighRiskCard(card: NonNullable<ReturnType<typeof replyCard>>): boolean {
  const detail = card.detail as { riskTier?: string; preview?: SystemActionPreview | null };
  return Boolean(
    detail.preview?.destructive ||
      detail.preview?.riskTier === "high" ||
      detail.riskTier === "high",
  );
}

interface HighRiskPendingConfirm {
  target: NonNullable<ReturnType<typeof replyCard>>;
  notifyAgent: (id: string, sessionId: string) => unknown;
  stillValid: () => boolean;
  resolve: (accepted: boolean) => void;
}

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
  const [dismissedCardId, setDismissedCardId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [highRiskConfirm, setHighRiskConfirm] = useState<HighRiskPendingConfirm | null>(null);
  const current = useRef<typeof armed>(null);
  const locked = useRef(false);
  const highRiskConfirmRef = useRef<HighRiskPendingConfirm | null>(null);
  highRiskConfirmRef.current = highRiskConfirm;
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
  useLayoutEffect(() => {
    arm(null);
    setDismissedCardId(null);
    if (highRiskConfirmRef.current) {
      const pendingModal = highRiskConfirmRef.current;
      highRiskConfirmRef.current = null;
      setHighRiskConfirm(null);
      pendingModal.resolve(false);
    }
  }, [session, agent, actions]);
  useLayoutEffect(() => {
    if (!bound) return;
    const timer = window.setTimeout(() => arm(old => old === bound ? null : old),
      Math.max(0, bound.detail.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [bound]);

  // Allow explicit user gestures (voice transcription, clicking a `next` bubble)
  // to arm the confirmation banner without requiring a keyboard InputEvent.
  function armText(next: string) {
    setDismissedCardId(null);
    const candidate = enabled && !document.hidden && isConfirmationReply(next) ? activeCard() : null;
    arm(candidate?.available() ? candidate : null);
  }

  // Allow any trusted foreground input (typing, IME, paste, dictation, deletion)
  // to arm the confirmation banner; untrusted synthetic input events never arm.
  function onInput(event: InputEvent, next: string) {
    setDismissedCardId(null);
    const candidate = enabled && Boolean(event?.isTrusted) && !document.hidden && isConfirmationReply(next)
      ? activeCard() : null;
    arm(candidate?.available() ? candidate : null);
  }

  function resolveDirect(text?: string) {
    if (bound) return bound;
    if (!enabled || !text || document.hidden || !isConfirmationReply(text)) return null;
    const candidate = activeCard();
    if (!candidate || !candidate.available()) return null;
    if (dismissedCardId && dismissedCardId === candidate.detail.id) return null;
    return candidate;
  }

  function canSendText(text?: string) {
    return Boolean(resolveDirect(text));
  }

  const live = useRef<() => boolean>(() => false);
  useLayoutEffect(() => {
    live.current = () => Boolean(bound && !document.hidden && current.current === bound &&
      activeCard() === bound);
    return () => { live.current = () => false; };
  });

  async function executeConfirmation(
    target: NonNullable<ReturnType<typeof replyCard>>,
    notifyAgent: (id: string, sessionId: string) => unknown,
    stillValid: () => boolean,
  ): Promise<boolean> {
    if (!session || !actions || locked.current) return false;
    if (!stillValid()) return false;
    locked.current = true;
    setPending(true);
    try {
      const received = await sendSystemActionReply(actions, target, stillValid);
      if (!received) return false;
      // The owner's decision is complete. Chat delivery has independent
      // billing/availability checks; never resubmit the action on a send error.
      try {
        if ((bound && current.current !== target) || await notifyAgent(target.detail.id, session) === false) {
          toast("操作已有回执，消息未发给助手。请查看卡片，无需再次确认。", "info");
        }
      } catch {
        toast("操作已有回执，消息送达未核实。请查看卡片，无需再次确认。", "info");
      }
      return true;
    } finally {
      locked.current = false;
      setPending(false);
      arm(old => old === target ? null : old);
    }
  }

  async function send(
    trusted: boolean,
    notifyAgent: (id: string, sessionId: string) => unknown,
    directText?: string,
  ) {
    const target = bound ?? (trusted ? resolveDirect(directText) : null);
    if (!trusted || !session || !actions || !target || locked.current || highRiskConfirmRef.current) return false;
    const stillValid = bound
      ? () => current.current === target && live.current()
      : () => !document.hidden && activeCard() === target;
    if (!stillValid()) return false;
    if (isHighRiskCard(target)) {
      return new Promise<boolean>((resolve) => {
        const entry: HighRiskPendingConfirm = {
          target,
          notifyAgent,
          stillValid: () => !document.hidden && activeCard() === target,
          resolve,
        };
        highRiskConfirmRef.current = entry;
        setHighRiskConfirm(entry);
      });
    }
    return executeConfirmation(target, notifyAgent, stillValid);
  }

  function closeHighRiskConfirm() {
    const entry = highRiskConfirmRef.current;
    if (!entry || pending) return;
    highRiskConfirmRef.current = null;
    setHighRiskConfirm(null);
    entry.resolve(false);
  }

  async function proceedHighRiskConfirm() {
    const entry = highRiskConfirmRef.current;
    if (!entry || pending) return;
    highRiskConfirmRef.current = null;
    setHighRiskConfirm(null);
    const accepted = await executeConfirmation(entry.target, entry.notifyAgent, entry.stillValid);
    entry.resolve(accepted);
  }

  const preview = bound?.detail.preview;
  const high = Boolean(bound && isHighRiskCard(bound));
  const riskTier = preview ? resolveRiskTier(preview) : null;
  const riskMeta = riskTier ? RISK_META[riskTier] : null;
  const bannerChanges = preview ? extractBannerChanges(preview) : null;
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
  const modalPreview = highRiskConfirm?.target.detail.preview ?? null;
  const modalTier = modalPreview ? resolveRiskTier(modalPreview) : "high";
  const modalRiskMeta = RISK_META[modalTier];
  const modalExpired = Boolean(
    highRiskConfirm && highRiskConfirm.target.detail.expiresAt <= Date.now(),
  );
  const banner = (preview || highRiskConfirm) && (
    <>
      {preview && (
        <output
          aria-live="polite"
          className={
            high
              ? "block rounded-t-2xl border-b border-border/60 bg-[color-mix(in_srgb,var(--danger)_4.5%,transparent)] px-3.5 py-2.5 sm:px-4 dark:bg-[color-mix(in_srgb,var(--danger)_9%,transparent)]"
              : "block rounded-t-2xl border-b border-border/60 bg-accent-soft/60 px-3.5 py-2.5 sm:px-4"
          }
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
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
                {high ? "高风险 · 发送后弹出核对：" : "发送即确认："}
                {preview.title}
              </strong>
              {riskMeta && (
                <Badge tone={riskMeta.tone} size="sm" data-risk-tier={riskTier ?? undefined}>
                  {preview.destructive ? "破坏性操作" : riskMeta.label}
                </Badge>
              )}
            </div>
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                if (bound) setDismissedCardId(bound.detail.id);
                arm(null);
              }}
              className="shrink-0 rounded-md px-2 py-0.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:min-h-9"
            >
              仅发消息
            </button>
          </div>
          {(preview.scope.trim() ||
            priceText ||
            (bannerChanges && bannerChanges.items.length > 0) ||
            preview.consequences.length > 0) && (
            <div className="mt-1 max-h-[18dvh] space-y-1 overflow-auto text-caption leading-relaxed text-muted">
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
              {bannerChanges && bannerChanges.items.length > 0 && (
                <ul className="space-y-0.5 rounded-lg border border-border/50 bg-surface/80 px-2.5 py-1.5" aria-label="关键变更摘要">
                  {bannerChanges.items.map((item, idx) => (
                    <li key={`${idx}:${item.label}`} className="flex flex-wrap items-center gap-1 break-words">
                      <span className="font-medium text-fg/90">{item.label}:</span>
                      {item.before !== undefined ? (
                        <>
                          <span className="text-faint line-through">{item.before}</span>
                          <ArrowRight size={11} className="shrink-0 text-faint" aria-hidden />
                          <span className="font-medium text-fg">{item.after}</span>
                        </>
                      ) : (
                        <span className="font-medium text-fg">{item.after}</span>
                      )}
                    </li>
                  ))}
                  {bannerChanges.extraCount > 0 && (
                    <li className="text-micro text-faint">另有 {bannerChanges.extraCount} 项变更</li>
                  )}
                </ul>
              )}
              {preview.consequences.length > 0 && (
                <p className="break-words text-muted">{preview.consequences.join(" ")}</p>
              )}
            </div>
          )}
          <p className="mt-1 text-micro text-faint">
            {high
              ? "高风险操作需在弹窗核对变更明细后二次确认执行，确认后将消息发给助手核对结果。"
              : "确认后将消息发给助手核对结果，按当前模型计费。"}
          </p>
        </output>
      )}
      <Modal
        open={Boolean(highRiskConfirm && modalPreview)}
        onOpenChange={(open) => {
          if (!open) closeHighRiskConfirm();
        }}
        title={modalPreview ? `核对并确认：${modalPreview.title}` : "核对高风险操作"}
        description={modalRiskMeta.modalDescription}
        size="md"
        headerActions={
          <Badge tone={modalRiskMeta.tone} size="sm" data-risk-tier={modalTier}>
            {modalPreview?.destructive ? "破坏性操作" : modalRiskMeta.label}
          </Badge>
        }
        footer={
          <>
            <Button variant="ghost" disabled={pending} onClick={closeHighRiskConfirm}>
              取消
            </Button>
            <Button
              variant="danger"
              loading={pending}
              disabled={modalExpired || !modalPreview}
              onClick={() => void proceedHighRiskConfirm()}
            >
              {modalRiskMeta.confirmLabel}
            </Button>
          </>
        }
      >
        {modalPreview && <Preview value={modalPreview} inModal />}
      </Modal>
    </>
  );
  return { onInput, armText, canSendText, send, armed: Boolean(bound), high, pending, banner };
}
