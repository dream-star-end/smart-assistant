import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ChatMessage } from "./chat/model";
import { deriveLiveTerminalEndedAt, deriveLiveTerminalFromMessages } from "./sessionStatus";
import type { Session, SessionLastOutcome } from "./types";

export type LiveTerminalEntry = {
  lastOutcome: SessionLastOutcome;
  lastErrorCode: string | null;
  endedAt: number;
};

export type LiveTerminalChatSource = {
  version: number;
  metaVersion?: number;
  isSending: (sessId: string | undefined) => boolean;
  getSession: (sessId: string | undefined) => { messages?: ReadonlyArray<ChatMessage> } | undefined;
};

function sameTerminal(a: LiveTerminalEntry | undefined, b: LiveTerminalEntry): boolean {
  return (
    !!a &&
    a.lastOutcome === b.lastOutcome &&
    a.lastErrorCode === b.lastErrorCode &&
    a.endedAt === b.endedAt
  );
}

/**
 * Tracks sessions transitioning from in-flight to terminal in the current tab.
 *
 * Only allocates a new Map snapshot and enqueues `applySessionTerminal` deltas
 * when an entry actually changes, preventing the `setSessions -> liveTerminals ->
 * useEffect -> setSessions` infinite re-render loop.
 */
export function useLiveTerminals(opts: {
  demo: boolean;
  chat: LiveTerminalChatSource;
  sessions: ReadonlyArray<Pick<Session, "id" | "runState" | "lastOutcome" | "lastAt">>;
  applySessionTerminal: (
    sessId: string,
    terminal: LiveTerminalEntry | null,
  ) => void;
}): {
  liveTerminals: Map<string, LiveTerminalEntry>;
  liveTerminal: (id: string) => LiveTerminalEntry | undefined;
} {
  const { demo, chat, sessions, applySessionTerminal } = opts;
  const sendingIdsRef = useRef(new Set<string>());
  const terminalsRef = useRef(new Map<string, LiveTerminalEntry>());
  const snapshotRef = useRef(new Map<string, LiveTerminalEntry>());
  const pendingDeltasRef = useRef<Array<[string, LiveTerminalEntry]>>([]);
  const metaTick = chat.metaVersion ?? chat.version;
  const lastMetaTick = useRef<number | undefined>(undefined);

  const liveTerminals = useMemo(() => {
    if (demo) return snapshotRef.current;
    const metaChanged = lastMetaTick.current !== metaTick;
    lastMetaTick.current = metaTick;
    const now = new Set<string>();
    let mutated = false;
    for (const s of sessions) {
      const id = s.id;
      if (chat.isSending(id)) {
        now.add(id);
        if (terminalsRef.current.delete(id)) mutated = true;
        continue;
      }
      const prev = terminalsRef.current.get(id);
      if (!prev && !sendingIdsRef.current.has(id)) continue;
      // 重连补齐的终态可能晚于 sending → idle；只复核本页跟踪过的会话，不逐 token 扫历史。
      let entry = prev;
      if (!prev || metaChanged) {
        const msgs = chat.getSession(id)?.messages;
        const t = deriveLiveTerminalFromMessages(msgs);
        if (t) {
          const endedAt = deriveLiveTerminalEndedAt(msgs, prev?.endedAt);
          if (!prev || endedAt >= prev.endedAt) entry = { ...t, endedAt };
        }
      }
      if (!entry) continue;
      // 列表带回了更新的终态（如跨设备续跑），本页缓存不再有权遮挡。
      if (s.runState === "idle" && s.lastOutcome && (s.lastAt ?? 0) > entry.endedAt) {
        if (terminalsRef.current.delete(id)) mutated = true;
        continue;
      }
      if (sameTerminal(prev, entry)) continue;
      terminalsRef.current.set(id, entry);
      pendingDeltasRef.current.push([id, entry]);
      mutated = true;
    }
    sendingIdsRef.current = now;
    if (mutated) {
      snapshotRef.current = new Map(terminalsRef.current);
    }
    return snapshotRef.current;
  }, [demo, chat, metaTick, sessions]);

  useEffect(() => {
    const deltas = pendingDeltasRef.current;
    if (deltas.length === 0) return;
    pendingDeltasRef.current = [];
    for (const [id, t] of deltas) {
      applySessionTerminal(id, t);
    }
  }, [liveTerminals, applySessionTerminal]);

  const liveTerminal = useCallback(
    (id: string) => liveTerminals.get(id),
    [liveTerminals],
  );

  return { liveTerminals, liveTerminal };
}
