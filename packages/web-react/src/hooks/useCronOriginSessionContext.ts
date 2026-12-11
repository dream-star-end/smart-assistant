import { createContext, useContext } from "react";

/**
 * Active webchat DM session key (`agent:<agentId>:webchat:dm:<sessionId>`), provided
 * by F4/F5 workspace route shells so Cron forms in Automations / ScheduledTasks / CronPanel
 * can offer `origin-session` continuation when a live webchat conversation exists.
 */
export const ActiveCronOriginSessionContext = createContext<string | null>(null);

export function useActiveCronOriginSessionKey(): string | null {
  return useContext(ActiveCronOriginSessionContext);
}

const WEBCHAT_ORIGIN_SESSION_KEY_RE = /^agent:[^:\s]+:webchat:dm:[A-Za-z0-9._:-]{1,128}$/;

export function isValidWebchatOriginSessionKey(sessionKey?: string | null): boolean {
  if (!sessionKey) return false;
  const trimmed = sessionKey.trim();
  if (!trimmed || !trimmed.startsWith("agent:")) return false;
  const parts = trimmed.split(":");
  if (parts.length < 5 || parts[2] === "cron") return false;
  return WEBCHAT_ORIGIN_SESSION_KEY_RE.test(trimmed);
}
