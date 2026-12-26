import { fetchWithExecutionGuard } from './api/browserTransport'
import { bearerHeaders, callWithRefresh, jsonOrThrow } from "./api/http";
import type { AuthSession } from "./types";

export interface WebhookLogEntry {
  id: string;
  timestamp: number;
  status: "ok" | "error";
  durationMs: number;
  payloadSummary: string;
  error?: string;
  sessionId?: string;
  isTest?: boolean;
}

export const webhooksLogsApi = {
  /** 获取单个 Webhook 最近最多 20 条触发日志（GET /api/webhooks/:id/logs）。 */
  listWebhookLogs: (a: AuthSession, id: string): Promise<WebhookLogEntry[]> =>
    jsonOrThrow<{ logs?: WebhookLogEntry[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/webhooks/${encodeURIComponent(id)}/logs`, {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ).then((r) => (Array.isArray(r.logs) ? r.logs : [])),
};
