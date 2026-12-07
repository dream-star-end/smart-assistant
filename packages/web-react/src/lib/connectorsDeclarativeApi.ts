import { bearerHeaders, callWithRefresh, fetchWithExecutionGuard, jsonOrThrow } from "./api/http";
import type { DeclarativeProbeResult } from "./connectors";
import type { AuthSession } from "./types";

/**
 * 声明式连接器健康探测与自定义改名 API（/api/connectors/declarative/connections/:id*）。
 * 与 remoteMcpApi 同范式直走 api/http 传输底座，保持零冲突边界。
 */
export const declarativeConnectorsApi = {
  renameConnection: (
    a: AuthSession,
    id: string,
    displayName: string,
  ): Promise<{ ok: true; connection: { id: string; displayName: string } }> =>
    jsonOrThrow<{ ok: true; connection: { id: string; displayName: string } }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/connectors/declarative/connections/${encodeURIComponent(id)}`, {
          method: "PATCH",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ displayName }),
        }),
      ),
    ),

  probeConnection: (a: AuthSession, id: string): Promise<DeclarativeProbeResult> =>
    jsonOrThrow<DeclarativeProbeResult>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/connectors/declarative/connections/${encodeURIComponent(id)}/probe`,
          {
            method: "POST",
            credentials: "include",
            headers: bearerHeaders(t),
          },
        ),
      ),
    ),
};
