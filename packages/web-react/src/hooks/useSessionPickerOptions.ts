import { DEFAULT_CURSOR_CONTEXT_TIER, isCursorContextTier } from "@openclaude/protocol/engineModels";
import { isServiceTier } from "@openclaude/protocol/serviceTiers";
import { useCallback, useMemo, useRef } from "react";
import type { ToastFn } from "../components/ui/Toast";
import { api } from "../lib/api";
import { type SessionEngineOptions as Options, sessionServiceTierFor } from "../lib/modelPreferences";
import { isSessionEffort } from "../lib/sessionEffort";
import type { AuthSession, PublicModel } from "../lib/types";
import type { UseChatSocket } from "./useChatSocket";
import { useSessionEngineOptions } from "./useSessionEngineOptions";
import { useSwarmFamily } from "./useSwarmUi";

type Input = {
  activeId?: string;
  userId?: string;
  auth: AuthSession | null;
  model?: PublicModel;
  draftSessionId: string;
  agentId: string;
  sockRef: React.RefObject<UseChatSocket | null>;
  toast: ToastFn;
};
type Write = { pending: Options; busy: Options };
type Key = keyof Options;

/** Shared GET with collaboration, independent field patches. Never save a whole stale device snapshot. */
export function useSessionPickerOptions({
  activeId, userId, auth, model, draftSessionId, agentId, sockRef, toast,
}: Input) {
  const local = useSessionEngineOptions(activeId, userId);
  const family = useSwarmFamily(userId, activeId, draftSessionId, toast);
  const epoch = auth?.snapshot().epoch;
  const owner = useMemo(() => ({
    auth, epoch, userId, writes: new Map<string, Write>(),
  }), [auth, epoch, userId]);
  const live = useRef(owner);
  live.current = owner;
  const view = useMemo(() => ({
    owner, activeId, read: 0, edited: new Set<Key>(),
  }), [owner, activeId]);
  const current = useRef(view);
  current.current = view;

  const save = useCallback((id: string | undefined, patch: Options, creating = false) => {
    const valid = () => owner === live.current && auth?.snapshot().epoch === owner.epoch;
    if (!id || !auth || !owner.userId || !valid()) return;
    if (current.current.activeId === id) {
      for (const key of Object.keys(patch) as Key[]) current.current.edited.add(key);
    }
    const inflight = owner.writes.get(id);
    if (inflight) {
      Object.assign(inflight.pending, patch);
      return;
    }
    const write: Write = { pending: patch, busy: {} };
    owner.writes.set(id, write);
    void (async () => {
      try {
        if (creating && !(await sockRef.current?.ensureServerSession(id, agentId))) {
          throw new Error("Session not created");
        }
        while (valid() && Object.keys(write.pending).length) {
          write.busy = write.pending;
          write.pending = {};
          try {
            const result = await api.putSessionEngineOptions(auth, id, write.busy);
            if (!result?.engineOptions) throw new Error("Unsupported server");
          } catch {
            // Retry a failed batch only with an already queued newer choice, newest field wins.
            if (!Object.keys(write.pending).length) throw new Error("Option sync failed");
            write.pending = { ...write.busy, ...write.pending };
          }
        }
      } catch {
        if (valid()) toast("对话参数未能同步，换设备前请重新选择。", "info");
      } finally {
        owner.writes.delete(id);
      }
    })();
  }, [auth, owner, sockRef, agentId, toast]);

  const beginOptionsRead = useCallback(() => {
    if (!activeId || !auth || !userId) return;
    const read = ++view.read;
    const write = owner.writes.get(activeId);
    view.edited = new Set(Object.keys({ ...write?.busy, ...write?.pending }) as Key[]);
    return (options?: Options) => {
      if (!options || view !== current.current || view.read !== read || auth.snapshot().epoch !== owner.epoch) return;
      const { effort, serviceTier, contextTier, swarmAllowCrossFamily } = options;
      if (!view.edited.has("effort") && (effort === null || isSessionEffort(effort))) local.setSessionEffort(effort);
      if (!view.edited.has("contextTier") && isCursorContextTier(contextTier)) local.setContextTier(contextTier);
      if (!view.edited.has("serviceTier") && (serviceTier === null || isServiceTier(serviceTier))) local.setServiceTier(serviceTier);
      if (!view.edited.has("swarmAllowCrossFamily") && typeof swarmAllowCrossFamily === "boolean") {
        family.setAllowed(swarmAllowCrossFamily, true);
      }
    };
  }, [activeId, auth, userId, view, owner, local.setSessionEffort, local.setContextTier, local.setServiceTier, family.setAllowed]);

  const setSessionEffort = useCallback((effort: NonNullable<Options["effort"]> | null) => {
    local.setSessionEffort(effort);
    save(activeId, { effort });
  }, [activeId, local.setSessionEffort, save]);
  const setContextTier = useCallback((contextTier: NonNullable<Options["contextTier"]>) => {
    local.setContextTier(contextTier);
    save(activeId, { contextTier });
  }, [activeId, local.setContextTier, save]);
  const setServiceTier = useCallback((serviceTier: NonNullable<Options["serviceTier"]> | null) => {
    local.setServiceTier(serviceTier);
    save(activeId, { serviceTier });
  }, [activeId, local.setServiceTier, save]);
  const setAllowed = useCallback((swarmAllowCrossFamily: boolean) => {
    family.setAllowed(swarmAllowCrossFamily);
    save(activeId, { swarmAllowCrossFamily });
  }, [activeId, family.setAllowed, save]);

  // Called only for an accepted first send or explicit Goal/GitHub session materialization.
  const promoteDraft = useCallback((id: string) => {
    if (activeId || id !== draftSessionId) return;
    family.promoteDraft(id);
    const options: Options = {};
    if (local.sessionEffort !== undefined) options.effort = local.sessionEffort;
    if (local.contextTier !== DEFAULT_CURSOR_CONTEXT_TIER) options.contextTier = local.contextTier;
    const tier = sessionServiceTierFor(model, local.serviceTier, sockRef.current?.execution?.executionEnv);
    if (tier) options.serviceTier = tier;
    if (family.allowed) options.swarmAllowCrossFamily = true;
    if (Object.keys(options).length) save(id, options, true);
  }, [activeId, draftSessionId, model, sockRef, family.promoteDraft, family.allowed, local.sessionEffort, local.contextTier, local.serviceTier, save]);

  return {
    ...local, setSessionEffort, setContextTier, setServiceTier, beginOptionsRead,
    mirrorServiceTier: local.setServiceTier,
    swarmFamily: { allowed: family.allowed, setAllowed, promoteDraft },
  };
}
