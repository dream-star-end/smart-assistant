import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { ToastFn } from "../ui/Toast";

const COMMAND = /^\/persistent(?:\s+|$)/i;
const UNAVAILABLE = "持续模式仅支持个人版云端容器的本地 Astra、标准速度和非顾问对话。未发送。";

type Selection = { owner: string; model: string; active: boolean };
type Control = {
  active: boolean;
  stale: boolean;
  select: (active: boolean) => void;
};
const PersistentContext = createContext<Control | null>(null);
export const usePersistentControl = () => useContext(PersistentContext);

/** A one-send intent, not a saved effort or a preheat setting. No automatic
 * follow-up, replay, other composer or ordinary next message inherits it. */
export function usePersistentTurn(owner: string, model: string, available: boolean, toast: ToastFn) {
  const [choice, set] = useState<Selection>();
  const selected = choice?.owner === owner ? choice : undefined;
  useEffect(() => { set(prev => prev?.owner === owner ? prev : undefined); }, [owner]);
  const active = selected?.active === true;
  const stale = active && (!available || selected?.model !== model);
  const select = (next: boolean) => set({ owner, model, active: next });
  const control = available || active ? { active, stale, select } : null;

  function prepare(text: string, goal: boolean, hasMedia: boolean, clear: () => void) {
    const slash = COMMAND.test(text);
    if (!slash && !active) return { text };
    if (!available || stale) {
      if (active) select(false);
      toast(stale ? "模型或执行方式已变更，持续模式已取消。请重新选择，消息未发送。" : UNAVAILABLE, "info");
      return;
    }
    const task = text.replace(COMMAND, "").trim();
    if (goal || /^\/(goal|plan|advisor|swarm|team|solo)(?:\s|$)/i.test(task)) {
      toast("持续模式不能同时启动目标、计划或切换协作方式。请先暂停正在运行的目标，或关闭持续模式。", "info");
      return;
    }
    if (!task && !hasMedia) {
      select(true);
      clear();
      toast("已开启下一条消息的持续模式，无时长和额度上限，按实际用量结算，可随时停止。", "info");
      return;
    }
    return { text: task, persistent: true as const };
  }

  return {
    prepare,
    wrap: (slot: ReactNode) => slot ? <PersistentContext.Provider value={control}>{slot}</PersistentContext.Provider> : slot,
    // Only retire the exact accepted choice, not a new selection made while
    // waiting for a fee confirmation or in another session.
    accepted: () => set(prev => prev && prev === selected ? { ...prev, active: false } : prev),
  };
}
