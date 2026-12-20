import { AntigravityFailoverController, type ModelSwitchCostRequest } from "@openclaude/protocol";

// The estimator and the executing lane must observe the same process-local controller.
export const masterCodexFailover = new AntigravityFailoverController();

export function isMasterEngineLocalTurnExempt(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_SELFHOST_ENGINE_LOCAL_TURNS === "1";
}

export function isMasterAntigravityFailoverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.OC_ANTIGRAVITY_FAILOVER ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false") return false;
  if (raw === "1" || raw === "on" || raw === "true") return true;
  return isMasterEngineLocalTurnExempt(env);
}

/** Unlike the global model breaker, a pin is private to one owner, agent and exact peer. */
export function masterFailoverKey(
  uid: string, agentId: string | null, peerId: string, channel: unknown = "webchat", kind: unknown = "dm",
): string {
  return JSON.stringify([uid, agentId ?? "main", channel, kind, peerId]);
}

/** Only ordinary sends can follow a pin. A quote must never claim a probe or create a new pin. */
export function peekCodexContinuation(
  uid: string, input: ModelSwitchCostRequest, env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (input.text === undefined || input.persistent || !isMasterAntigravityFailoverEnabled(env)) return;
  const pin = masterCodexFailover.peekSessionFailoverPin(
    masterFailoverKey(uid, input.agentId, input.sessionId), input.targetModel,
  );
  if (!pin || masterCodexFailover.isModelTripped(pin.failoverModel)) return;
  if (!isMasterEngineLocalTurnExempt(env) && pin.failoverModel.endsWith("-remote")) return;
  return pin.failoverModel;
}
