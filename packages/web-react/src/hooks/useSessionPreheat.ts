import { useCallback, useEffect, useRef } from "react";
import { api, type SessionPreheatReason } from "../lib/api";
import type { AuthSession } from "../lib/types";

/** Cooldown window per (user, session, agent, model, effort) to avoid redundant preheat calls. */
export const SESSION_PREHEAT_COOLDOWN_MS = 50_000;
/** Debounce delay for sidebar session-open preheat so rapid clicks don't fire redundant requests. */
export const SESSION_PREHEAT_OPEN_DEBOUNCE_MS = 350;
const PREHEAT_CACHE_MAX_ENTRIES = 64;

export function buildSessionKeyForPreheat(agentId: string, sessionId: string): string {
  const safeAgent = agentId.trim() || "main";
  return `agent:${safeAgent}:webchat:dm:${sessionId.trim()}`;
}

export function buildSessionPreheatKey(
  userId: string,
  sessionId: string,
  agentId: string,
  modelId: string,
  effortLevel?: string | null,
): string {
  return `${userId}\0${sessionId}\0${agentId}\0${modelId}\0${effortLevel ?? ""}`;
}

export type UseSessionPreheatArgs = {
  auth: AuthSession | null;
  userId: string | null;
  activeId: string | undefined;
  draftSessionId?: string;
  agentId: string;
  modelId: string | undefined;
  effortLevel?: string | null;
  sending: boolean;
  enabled: boolean;
  cooldownMs?: number;
};

/**
 * Triggers best-effort `POST /api/sessions/preheat` when:
 * 1. Opening or switching to an existing active session (`session_open`),
 * 2. Focusing the main composer input (`composer_focus`), or
 * 3. Typing the first non-empty character in the composer (`composer_input`).
 *
 * Deduplicates per `(user, session, agent, model, effort)` within `cooldownMs` (default 50s),
 * skips while a turn is in-flight (`sending`), and silently swallows all failures so input
 * and message submission are never affected.
 */
export function useSessionPreheat(args: UseSessionPreheatArgs): {
  triggerPreheat: (reason: SessionPreheatReason, opts?: { sessionId?: string }) => boolean;
  onComposerFocus: () => void;
  onComposerInputStart: () => void;
} {
  const latestRef = useRef(args);
  latestRef.current = args;

  const lastSentAtRef = useRef(new Map<string, number>());
  const inFlightRef = useRef(new Set<string>());
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openTimerSessionIdRef = useRef<string | null>(null);

  const clearPendingOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    openTimerSessionIdRef.current = null;
  }, []);

  useEffect(() => {
    void args.userId;
    clearPendingOpenTimer();
    lastSentAtRef.current.clear();
    inFlightRef.current.clear();
  }, [args.userId, clearPendingOpenTimer]);

  const triggerPreheat = useCallback(
    (reason: SessionPreheatReason, opts?: { sessionId?: string }): boolean => {
      const cur = latestRef.current;
      if (!cur.enabled || !cur.auth || !cur.userId || cur.sending) return false;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return false;

      const sessionId = (opts?.sessionId ?? cur.activeId ?? cur.draftSessionId)?.trim();
      const modelId = cur.modelId?.trim();
      if (!sessionId || !modelId) return false;

      if (reason !== "session_open" && openTimerSessionIdRef.current === sessionId) {
        clearPendingOpenTimer();
      }

      const agentId = cur.agentId?.trim() || "main";
      const cooldownMs = cur.cooldownMs ?? SESSION_PREHEAT_COOLDOWN_MS;
      const key = buildSessionPreheatKey(cur.userId, sessionId, agentId, modelId, cur.effortLevel);
      const now = Date.now();
      const lastAt = lastSentAtRef.current.get(key);
      if (lastAt !== undefined && now - lastAt < cooldownMs) return false;
      if (cooldownMs <= 0 && inFlightRef.current.has(key)) return false;

      if (lastSentAtRef.current.size >= PREHEAT_CACHE_MAX_ENTRIES) {
        for (const [entryKey, ts] of lastSentAtRef.current) {
          if (now - ts >= cooldownMs) lastSentAtRef.current.delete(entryKey);
        }
        if (lastSentAtRef.current.size >= PREHEAT_CACHE_MAX_ENTRIES) {
          const oldest = lastSentAtRef.current.keys().next().value;
          if (oldest !== undefined) lastSentAtRef.current.delete(oldest);
        }
      }

      lastSentAtRef.current.set(key, now);
      inFlightRef.current.add(key);

      try {
        void Promise.resolve(
          api.preheatSession(cur.auth, {
            sessionId,
            sessionKey: buildSessionKeyForPreheat(agentId, sessionId),
            agentId,
            modelId,
            model: modelId,
            ...(cur.effortLevel !== undefined ? { effortLevel: cur.effortLevel } : {}),
            reason,
          }),
        )
          .catch(() => {})
          .finally(() => {
            inFlightRef.current.delete(key);
          });
      } catch {
        inFlightRef.current.delete(key);
      }
      return true;
    },
    [clearPendingOpenTimer],
  );

  // Opening / switching to an existing active session triggers preheat after a short
  // debounce window so rapidly skimming sessions in the sidebar doesn't burst requests.
  const authenticated = args.auth !== null;
  useEffect(() => {
    void args.agentId;
    void args.effortLevel;
    if (!args.enabled || !authenticated || !args.userId || !args.activeId || !args.modelId || args.sending) {
      clearPendingOpenTimer();
      return;
    }
    const targetSessionId = args.activeId.trim();
    clearPendingOpenTimer();
    openTimerSessionIdRef.current = targetSessionId;
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      openTimerSessionIdRef.current = null;
      triggerPreheat("session_open", { sessionId: targetSessionId });
    }, SESSION_PREHEAT_OPEN_DEBOUNCE_MS);
    return () => {
      clearPendingOpenTimer();
    };
  }, [
    args.enabled,
    authenticated,
    args.userId,
    args.activeId,
    args.agentId,
    args.modelId,
    args.effortLevel,
    args.sending,
    clearPendingOpenTimer,
    triggerPreheat,
  ]);

  const onComposerFocus = useCallback(() => {
    triggerPreheat("composer_focus");
  }, [triggerPreheat]);

  const onComposerInputStart = useCallback(() => {
    triggerPreheat("composer_input");
  }, [triggerPreheat]);

  return { triggerPreheat, onComposerFocus, onComposerInputStart };
}
