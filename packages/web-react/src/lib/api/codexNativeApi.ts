import type {
  CodexNativeAction,
  CodexNativeCatalog,
  CodexNativeConnections,
  CodexNativeDetail,
} from "@openclaude/protocol";
import type { AuthSession } from "../types";
import { bearerHeaders, callWithRefresh, fetchWithExecutionGuard, jsonOrThrow } from "./http";

export interface NativeViews {
  availability: { enabled: boolean };
  catalog: CodexNativeCatalog;
  detail: CodexNativeDetail;
  connections: CodexNativeConnections;
}

function request<T>(
  auth: AuthSession,
  signal: AbortSignal,
  query: string,
  action?: CodexNativeAction,
): Promise<T> {
  return jsonOrThrow<T>(
    callWithRefresh(auth, (token) =>
      fetchWithExecutionGuard(`/api/codex-native${query}`, {
        method: action ? "POST" : "GET",
        credentials: "include",
        headers: bearerHeaders(token, !!action),
        body: action ? JSON.stringify(action) : undefined,
        cache: "no-store",
        signal,
      }),
    ),
  );
}

export const codexNativeApi = {
  read<V extends keyof NativeViews>(
    auth: AuthSession,
    signal: AbortSignal,
    view: V,
    name?: string,
  ): Promise<NativeViews[V]> {
    const query = new URLSearchParams({ view });
    if (view === "detail" && name) query.set("name", name);
    return request(auth, signal, `?${query}`);
  },
  apply(auth: AuthSession, signal: AbortSignal, action: CodexNativeAction) {
    return request<{ ok: true }>(auth, signal, "", action);
  },
};
