import { fetchWithExecutionGuard } from './browserTransport'
import type { AuthSession } from "../types";
import { bearerHeaders, callWithRefresh } from "./http";

export interface ReleaseNotice {
  revision: number;
  id: string;
  phase: string;
  wait?: "runtime_handoff" | "verify_capacity" | "verify_transition" | "no_transport" | "awaiting_start" | null;
  recorded: string;
  policy: "notice" | "verify";
  incident?: string | null;
  ticket?: string | null;
  sha?: string | null;
  pr?: number | null;
  version?: number | null;
  generation?: number | null;
  feature?: string | null;
  scope?: string | null;
  source?: "git" | "runtime" | "flag" | "reverse" | "acceptance" | null;
  seq?: number | null;
  code?: "contained" | "absent" | "unknown" | "policy_required" | null;
  activation?: "active" | "disabled" | "reverted" | "unverified" | null;
  acceptance?: "passed" | "failed" | "unverified" | null;
}

export async function readReleaseNotices(auth: AuthSession, scope: string, after: number, signal: AbortSignal) {
  const response = await callWithRefresh(auth, (token) =>
    fetchWithExecutionGuard(`/api/me/release-notices?${scope}&after=${after}&wait=1`, {
      credentials: "include", headers: bearerHeaders(token, false), cache: "no-store", signal,
    }),
  );
  if ([401, 403, 404].includes(response.status)) return null;
  if (!response.ok) throw new Error("release feed unavailable");
  return ((await response.json()) as { notices: ReleaseNotice[] }).notices;
}
