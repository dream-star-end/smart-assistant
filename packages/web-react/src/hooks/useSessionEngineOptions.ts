import type { CursorContextTier, ServiceTier } from "@openclaude/protocol/browser";
import { useCallback, useEffect, useState } from "react";
import type { SessionEffort } from "../lib/modelPreferences";
import { readContextTierForSession, writeContextTier } from "../lib/sessionContextTier";
import { readSessionEffort, writeSessionEffort } from "../lib/sessionEffort";
import { readSessionServiceTier, writeSessionServiceTier } from "../lib/sessionServiceTier";

function readCached(id: string | undefined, userId?: string) {
  // Authenticated sessions are server-authoritative. Do not reuse an unscoped
  // localStorage row from another account before the session GET hydrates it.
  if (userId) return { id, userId, sessionEffort: undefined, contextTier: readContextTierForSession(undefined), serviceTier: null };
  return {
    id, userId, sessionEffort: readSessionEffort(id),
    contextTier: readContextTierForSession(id), serviceTier: readSessionServiceTier(id),
  };
}

/** 本地镜像和草稿。同步入口与用户操作分开，水合不能触发远端回写。 */
export function useSessionEngineOptions(activeId: string | undefined, userId?: string) {
  const [cached, setCached] = useState(() => readCached(activeId, userId));
  // Never expose another account/session's local mirror while navigation settles.
  const current = cached.id === activeId && cached.userId === userId ? cached : readCached(activeId, userId);
  useEffect(() => {
    setCached(readCached(activeId, userId));
  }, [activeId, userId]);

  const setSessionEffort = useCallback((sessionEffort: SessionEffort | null) => {
    setCached((prev) => prev.id === activeId && prev.userId === userId ? { ...prev, sessionEffort } : prev);
    writeSessionEffort(activeId, sessionEffort);
  }, [activeId, userId]);
  const setContextTier = useCallback((contextTier: CursorContextTier) => {
    setCached((prev) => prev.id === activeId && prev.userId === userId ? { ...prev, contextTier } : prev);
    writeContextTier(activeId, contextTier);
  }, [activeId, userId]);
  const setServiceTier = useCallback((serviceTier: ServiceTier | null) => {
    setCached((prev) => prev.id === activeId && prev.userId === userId && prev.serviceTier !== serviceTier ? { ...prev, serviceTier } : prev);
    writeSessionServiceTier(activeId, serviceTier);
  }, [activeId, userId]);

  const { sessionEffort, contextTier, serviceTier } = current;
  return { sessionEffort, setSessionEffort, contextTier, setContextTier, serviceTier, setServiceTier };
}
