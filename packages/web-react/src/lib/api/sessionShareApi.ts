import { fetchWithExecutionGuard } from './browserTransport'
import { ApiError, assertAuthResponseCurrent, bearerHeaders, callWithRefresh, jsonOrThrow } from "./http";
import type { AuthSession } from "../types";
import type { ShareRange } from "../chat/shareSelection";

export interface SessionShareMessage {
  role: "user" | "assistant";
  text: string;
  ts?: number;
}

export interface CreatedSessionShare {
  id: string;
  sessionId: string;
  title: string;
  token: string;
  url: string;
  expiresAt: string | null;
  createdAt: string;
}

export interface SessionShareSummary {
  id: string;
  sessionId: string;
  title: string;
  expiresAt: string | null;
  createdAt: string;
  expired: boolean;
}

export interface PublicSessionShare {
  id: string;
  title: string;
  agentName: string;
  messages: SessionShareMessage[];
  createdAt: string;
  expiresAt: string | null;
}

export async function createSessionShare(
  auth: AuthSession,
  sessionId: string,
  input: {
    title?: string | null;
    agentName?: string;
    range?: ShareRange;
    expiresInDays?: number | null;
    messages?: SessionShareMessage[];
  },
): Promise<CreatedSessionShare> {
  const res = await callWithRefresh(auth, (token) =>
    fetchWithExecutionGuard(`/api/me/sessions/${encodeURIComponent(sessionId)}/shares`, {
      method: "POST",
      credentials: "include",
      headers: bearerHeaders(token, true),
      body: JSON.stringify(input),
    }),
  );
  assertAuthResponseCurrent(res);
  const data = await jsonOrThrow<{ share: CreatedSessionShare }>(res);
  return data.share;
}

export async function listSessionShares(
  auth: AuthSession,
  sessionId: string,
): Promise<SessionShareSummary[]> {
  const res = await callWithRefresh(auth, (token) =>
    fetchWithExecutionGuard(`/api/me/sessions/${encodeURIComponent(sessionId)}/shares`, {
      method: "GET",
      credentials: "include",
      headers: bearerHeaders(token, false),
    }),
  );
  assertAuthResponseCurrent(res);
  const data = await jsonOrThrow<{ shares?: SessionShareSummary[] }>(res);
  return Array.isArray(data?.shares) ? data.shares : [];
}

export async function revokeSessionShare(
  auth: AuthSession,
  sessionId: string,
  shareId: string,
): Promise<{ ok: true; id: string; revokedAt: string }> {
  const res = await callWithRefresh(auth, (token) =>
    fetchWithExecutionGuard(
      `/api/me/sessions/${encodeURIComponent(sessionId)}/shares/${encodeURIComponent(shareId)}`,
      {
        method: "DELETE",
        credentials: "include",
        headers: bearerHeaders(token, false),
      },
    ),
  );
  assertAuthResponseCurrent(res);
  return jsonOrThrow<{ ok: true; id: string; revokedAt: string }>(res);
}

export async function getPublicSessionShare(token: string): Promise<PublicSessionShare> {
  const res = await fetchWithExecutionGuard(`/api/public/shares/${encodeURIComponent(token)}`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  const body = (await res.json().catch(() => ({}))) as {
    share?: PublicSessionShare;
    error?: { code?: string; message?: string };
  };
  if (!res.ok || !body.share) {
    throw new ApiError({
      status: res.status,
      message: body.error?.message || `HTTP ${res.status}`,
      code: body.error?.code || `HTTP_${res.status}`,
    });
  }
  return body.share;
}
