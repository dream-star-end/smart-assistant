import { parsePlatformReasoningEffort } from "@openclaude/protocol/engineModels";
import type { RefObject } from "react";
import { isAntigravityModelForUi } from "../lib/chat/swarmDetect";
import type { ChatMessage } from "../lib/chat/model";
import { canonicalTaskContinuationError, manualTaskContinuationSource, taskContinuationPrompt } from "../lib/chat/manualTaskContinuation";
import { exactUserReplayPayload, interruptedContinuationTarget } from "../lib/chat/socket";
import { identityIsCurrent } from "../lib/resolvedIdentity";
import { readSessionSwarmMode } from "../lib/sessionSwarmMode";
import type { ChatCardActionsInput } from "./useChatCardActions";

type ManualTaskContinuationActionInput = Pick<ChatCardActionsInput,
  "activeId" | "demo" | "identity" | "authRef" | "sockRef" | "send" | "swarmMode" | "swarmAllowCrossFamily"> & {
  error: ChatMessage;
  agentId: string;
  activeSessionRef: RefObject<string | undefined>;
  pendingContinuations: RefObject<Set<string>>;
  loadExactOrToast: ChatCardActionsInput["loadExactUserMessage"];
};

function resolveContinuationSwarmMode(opts: {
  routingModel: string | undefined;
  selectedModel: string | undefined;
  routingSwarmMode: boolean | undefined;
  explicitSessionSwarm: boolean | undefined;
  uiSwarmMode: boolean | undefined;
}): boolean {
  const { routingModel, selectedModel, routingSwarmMode, explicitSessionSwarm, uiSwarmMode } = opts;
  const switchedModel = Boolean(selectedModel && selectedModel !== routingModel);
  if (switchedModel) {
    if (uiSwarmMode !== undefined) return uiSwarmMode;
    if (!isAntigravityModelForUi(selectedModel)) return false;
    return explicitSessionSwarm ?? Boolean(routingSwarmMode);
  }
  if (explicitSessionSwarm !== undefined) {
    return explicitSessionSwarm && uiSwarmMode !== false;
  }
  return Boolean(routingSwarmMode);
}

/** Loaded only after a human click. Recheck entry after the chunk arrives,
 * then preserve the same hydration, checkpoint and normal-admission gates. */
export async function continueManualTask({ activeId, demo, identity, authRef, sockRef, send, swarmMode, swarmAllowCrossFamily,
  error, agentId, activeSessionRef, pendingContinuations, loadExactOrToast }: ManualTaskContinuationActionInput): Promise<void> {
  if (demo || !activeId || activeSessionRef.current !== activeId) return;
  if (!identity || !identityIsCurrent(identity, authRef.current)) return;
  const sock = sockRef.current;
  const rows = sock?.getMessages(activeId) ?? [];
  const canonical = canonicalTaskContinuationError(rows, error);
  const source = canonical && manualTaskContinuationSource(rows, error);
  if (!sock || !source || !canonical) return;
  const key = `${activeId}\0${source.id}`;
  if (pendingContinuations.current.has(key)) return;
  pendingContinuations.current.add(key);
  try {
    if (interruptedContinuationTarget(rows, canonical, activeId)) {
      sock.continueInterruptedTurn({ sessId: activeId, errorMessageId: canonical.id, agentId });
      return;
    }
    const exact = await loadExactOrToast(source);
    if (!exact || !identityIsCurrent(identity, authRef.current) || activeSessionRef.current !== activeId || sockRef.current !== sock ||
      manualTaskContinuationSource(sock.getMessages(activeId), error)?.id !== source.id) return;
    const replay = exactUserReplayPayload(exact);
    // Explicit human follow-up uses the normal admission/credit/auth gates.
    // It neither deletes old content nor resends an executed task.
    const text = taskContinuationPrompt(replay.text);
    const routing = exact._routing;
    const selectedModel = sock.getSession?.(activeId)?._selectedModelId;
    if (routing) {
      const effectiveSwarmMode = resolveContinuationSwarmMode({
        routingModel: routing.model,
        selectedModel,
        routingSwarmMode: routing.swarmMode || routing.collabMode === "swarm",
        explicitSessionSwarm: readSessionSwarmMode(activeId),
        uiSwarmMode: swarmMode,
      });
      const nextCollabMode = effectiveSwarmMode
        ? "swarm"
        : routing.collabMode === "swarm"
          ? "solo"
          : routing.collabMode;
      await sock.send({
        sessId: activeId, agentId, text, media: replay.media, displayText: "继续",
        model: selectedModel || routing.model, teamMode: nextCollabMode ? nextCollabMode === "team" : routing.teamMode,
        ...(effectiveSwarmMode ? { swarmMode: true } : {}),
        ...(effectiveSwarmMode && swarmAllowCrossFamily ? { swarmAllowCrossFamily: true } : {}),
        effortLevel: routing.effortLevel === null ? null : parsePlatformReasoningEffort(routing.effortLevel),
        collabMode: nextCollabMode, advisorModel: routing.advisorModel,
        collabConfigVersion: routing.collabConfigVersion,
        contextTier: routing.contextTier, serviceTier: routing.serviceTier,
      });
    } else {
      await send(text, replay.media, undefined, "继续", undefined, { sessionId: activeId });
    }
  } finally {
    pendingContinuations.current.delete(key);
  }
}
